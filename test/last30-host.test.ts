import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ENGINE_HOSTS } from "../src/last30/limits.js";
import { bridge, ENGINE_DIR, runEngine } from "../src/last30/engine-run.js";
import { startPublicProxy } from "../src/research/proxy.js";

// Intent: the approved plan's isolation rule for the 30-day engine: it runs with a fixed environment that holds no key,
// reaches the network only through a proxy that opens port 443 of five fixed hosts and only to public addresses, and
// is stopped when it runs out of time.

const folder = mkdtempSync(join(tmpdir(), "last30-host-"));

const listening = (server: Server, where: string | number) => new Promise<void>((done) => (typeof where === "string" ? server.listen(where, done) : server.listen(where, "127.0.0.1", done)));

// The first line the proxy answers to a CONNECT, over its unix socket.
function connectVia(path: string, target: string): Promise<string> {
  return new Promise((resolve) => {
    const client: Socket = connect(path);
    client.on("error", () => resolve("error"));
    client.once("data", (chunk) => {
      resolve(chunk.toString().split("\r\n")[0]!);
      client.destroy();
    });
    client.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  });
}

test("the proxy tunnels port 443 of the five engine hosts to a public address and refuses every other name, port and address", async () => {
  const upstream = createServer((socket) => socket.end());
  await listening(upstream, 0);
  const dialed: string[] = [];
  const path = join(folder, "net.sock");
  const proxy = await startPublicProxy(
    async (name) => (name === "api.github.com" ? ["93.184.216.34"] : ["10.0.0.5"]),
    (address, port) => {
      dialed.push(`${address}:${port}`);
      return connect((upstream.address() as { port: number }).port, "127.0.0.1");
    },
    { allow: new Set(ENGINE_HOSTS), listen: { path } },
  );
  try {
    assert.equal(ENGINE_HOSTS.length, 5);
    assert.equal(await connectVia(path, "api.github.com:443"), "HTTP/1.1 200 Connection Established");
    assert.deepEqual(dialed, ["93.184.216.34:443"]);
    for (const target of ["api.github.com:80", "example.com:443", "93.184.216.34:443", "127.0.0.1:443", "[::1]:443", "hn.algolia.com:443"]) {
      assert.equal(await connectVia(path, target), "HTTP/1.1 403 Forbidden", target);
    }
    // The last one is allowed by name but resolves to a private address, which is never dialled.
    assert.deepEqual(dialed, ["93.184.216.34:443"]);
  } finally {
    await proxy.close();
    upstream.close();
  }
});

test("the bridge carries a loopback connection to the proxy's socket and nowhere else", async () => {
  const path = join(folder, "bridge.sock");
  const server = createServer((socket) => socket.on("data", (chunk) => socket.end(`got ${chunk}`)));
  await listening(server, path);
  const link = await bridge(path);
  try {
    const reply = await new Promise<string>((resolve) => {
      const client = connect(link.port, "127.0.0.1");
      client.on("data", (chunk) => resolve(chunk.toString()));
      client.write("hello");
    });
    assert.equal(reply, "got hello");
  } finally {
    link.close();
    server.close();
  }
});

// A stand-in for Python that prints what it was given: its arguments, its whole environment and its standard input.
function stand(body: string): string {
  const file = join(folder, `python-${Math.random().toString(36).slice(2)}`);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

test("the engine is started isolated, with the topic after --, the plan on standard input, and no key in its environment", async () => {
  const leaked = { ANTHROPIC_API_KEY: "sk-ant-api03-leak", OPENAI_API_KEY: "sk-openai-leak", GITHUB_TOKEN: "ghp_leak", TUBER_TELEGRAM_TOKEN: "tg-leak" };
  Object.assign(process.env, leaked);
  const path = join(folder, "engine.sock");
  const server = createServer();
  await listening(server, path);
  try {
    const out = await runEngine({ topic: "home assistant", subreddits: ["homeassistant", "homeautomation"] }, { python: stand('printf "%s\\n" "$@"; echo ---; env | sort; echo ---; cat'), proxySocket: path });
    assert.ok(out.ok);
    const [args, env, plan] = (out as { output: string }).output.split("---\n");
    assert.equal(args, ["-I", `${ENGINE_DIR}/scripts/last30days.py`, "--plan", "-", "--subreddits", "homeassistant,homeautomation", "--emit=json", "--", "home assistant"].join("\n") + "\n");
    for (const secret of Object.values(leaked)) assert.ok(!env!.includes(secret));
    const names = env!.split("\n").filter(Boolean).map((line) => line.split("=")[0]);
    assert.ok(!names.some((name) => /KEY|TOKEN|SECRET/.test(name!)), names.join(","));
    assert.match(env!, /^HTTPS_PROXY=http:\/\/127\.0\.0\.1:\d+$/m);
    assert.match(env!, /^LAST30DAYS_REASONING_PROVIDER=off$/m);
    assert.match(env!, /^EXCLUDE_SOURCES=.*tiktok.*$/m);
    const parsed = JSON.parse(plan!) as { subqueries: { sources: string[] }[] };
    assert.deepEqual(parsed.subqueries[0]!.sources, ["hackernews", "polymarket", "github", "reddit"]);
  } finally {
    for (const name of Object.keys(leaked)) delete process.env[name];
    server.close();
  }
});

test("a request that is not a topic and its communities, an engine that exits badly and one that runs out of time are all refused", async () => {
  const path = join(folder, "refuse.sock");
  const server = createServer();
  await listening(server, path);
  try {
    for (const raw of [{ topic: "-- --emit=x\nrm", subreddits: [] }, { topic: "rust", subreddits: ["a b"] }, { topic: "rust", subreddits: ["abc", "def", "ghi", "jkl", "mno"] }, { topic: 5 }]) {
      assert.deepEqual(await runEngine(raw, { proxySocket: path }), { ok: false, error: "the request is not a topic and its communities" });
    }
    assert.deepEqual(await runEngine({ topic: "rust", subreddits: [] }, { python: stand("exit 3"), proxySocket: path }), { ok: false, error: "the engine failed (exit 3)" });
    assert.deepEqual(await runEngine({ topic: "rust", subreddits: [] }, { python: stand("sleep 30"), proxySocket: path, engineMs: 200 }), { ok: false, error: "the engine ran out of time" });
  } finally {
    server.close();
  }
});
