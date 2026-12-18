// Rule: a web page is opened only by the browser service, and for a public lookup it reaches only public https
// hosts. These tests use the real proxy and the real Chromium; the pages are disposable local servers.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer as http, type Server } from "node:http";
import { connect, createServer as tcp, type AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { proxiedLaunch, render } from "../src/repair/render.js";
import { startPublicProxy } from "../src/research/proxy.js";

const CHROMIUM = process.env.TUBER_CHROMIUM ?? "/usr/bin/chromium";
const skip = existsSync(CHROMIUM) ? false : "no Chromium on this computer";

async function disposable(): Promise<{ server: Server; port: number; hits: { count: number; held: Set<() => void> } }> {
  const hits = { count: 0, held: new Set<() => void>() };
  const server = http((req, res) => {
    hits.count++;
    if (req.url === "/hang") {
      hits.held.add(() => res.end());
      return;
    }
    res.setHeader("content-type", "text/html").end("<p>a page served from this machine's own network</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port, hits };
}

const connectLine = (proxyPort: number, target: string) =>
  new Promise<string>((resolve) => {
    const socket = connect(proxyPort, "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    socket.once("data", (data) => {
      resolve(String(data).split("\r\n")[0]!);
      socket.destroy();
    });
    socket.on("error", () => resolve("error"));
  });

test("the proxy tunnels only to port 443 of a public host, and connects to the address it judged", async () => {
  const dialed: string[] = [];
  const answers = new Map([["public.example.com", ["93.184.216.34"]], ["inside.example.com", ["10.1.2.3"]], ["mixed.example.com", ["93.184.216.34", "127.0.0.1"]]]);
  const echo = tcp((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  const proxy = await startPublicProxy(
    async (host) => answers.get(host) ?? [],
    (address, port) => {
      dialed.push(`${address}:${port}`);
      return connect((echo.address() as AddressInfo).port, "127.0.0.1");
    },
  );
  try {
    assert.equal(await connectLine(proxy.port, "public.example.com:443"), "HTTP/1.1 200 Connection Established");
    assert.deepEqual(dialed, ["93.184.216.34:443"]);
    for (const target of ["public.example.com:80", "inside.example.com:443", "mixed.example.com:443", "127.0.0.1:443", "[::1]:443", "localhost:443", "unknown.example.com:443", "10.0.0.1:443"]) {
      assert.equal(await connectLine(proxy.port, target), "HTTP/1.1 403 Forbidden", target);
    }
    assert.equal(dialed.length, 1);
  } finally {
    await proxy.close();
    echo.close();
  }
});

test("a real Chromium with only the proxy's route out cannot reach this machine's network by page, script or WebSocket", { skip }, async () => {
  const { server, port, hits } = await disposable();
  const proxy = await startPublicProxy(async () => ["93.184.216.34"]);
  const browser = await chromium.launch({ executablePath: CHROMIUM, chromiumSandbox: true, ...proxiedLaunch(proxy.port) });
  try {
    // No route hook is set: what stops these is the network boundary alone.
    const context = await browser.newContext({ serviceWorkers: "block" });
    const page = await context.newPage();
    await assert.rejects(page.goto(`https://127.0.0.1:${port}/`, { timeout: 15_000 }), /ERR_/);
    await assert.rejects(page.goto(`http://127.0.0.1:${port}/`, { timeout: 15_000 }), /ERR_/);
    const probe = await context.newPage();
    const outcome = await probe.evaluate(
      (target) =>
        new Promise<string>((resolve) => {
          const socket = new WebSocket(`ws://127.0.0.1:${target}/`);
          socket.onopen = () => resolve("open");
          socket.onerror = () => resolve("error");
        }),
      port,
    );
    // The proxy answers a plain http request itself, with a refusal, so the script may see an answer; the local server must see nothing.
    await probe.evaluate((target) => fetch(`http://127.0.0.1:${target}/`, { mode: "no-cors" }).then(() => "answered", () => "failed"), port);

    assert.equal(outcome, "error");
    assert.equal(hits.count, 0);
    assert.ok(proxy.refused.some((line) => line.startsWith("http ")) && proxy.refused.length >= 3, proxy.refused.join(", "));
  } finally {
    await browser.close();
    await proxy.close();
    server.close();
  }
});

test("the same Chromium without the proxy reaches the local page, so the refusals above are the proxy's", { skip }, async () => {
  const { server, port, hits } = await disposable();
  try {
    const page = await render(`http://127.0.0.1:${port}/`, CHROMIUM);
    assert.equal(page.status, 200);
    assert.ok(hits.count >= 1);
  } finally {
    server.close();
  }
});

test("a public-only render refuses an address on this machine, plain http and a name it cannot judge public", { skip }, async () => {
  const { server, port, hits } = await disposable();
  try {
    await assert.rejects(render(`https://127.0.0.1:${port}/`, CHROMIUM, { publicOnly: true }), /could not open|blocked/i);
    await assert.rejects(render(`http://127.0.0.1:${port}/`, CHROMIUM, { publicOnly: true }), /only https/);
    await assert.rejects(render("https://page.example.com/", CHROMIUM, { publicOnly: true, resolve: async () => ["127.0.0.1"] }), /could not open/);
    assert.equal(hits.count, 0);
  } finally {
    server.close();
  }
});

const chromiumPids = (): Set<string> => {
  try {
    return new Set(execFileSync("pgrep", ["-f", "playwright_chromiumdev_profile"], { encoding: "utf8" }).split("\n").filter(Boolean));
  } catch {
    return new Set();
  }
};
const gone = async (pids: Set<string>) => {
  for (let i = 0; i < 50; i++) {
    const now = chromiumPids();
    if (![...now].some((pid) => !pids.has(pid))) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};

test("a render stops when its signal does, with its browser closed", { skip }, async () => {
  const { server, port, hits } = await disposable();
  const before = chromiumPids();
  try {
    const controller = new AbortController();
    const pending = render(`http://127.0.0.1:${port}/hang`, CHROMIUM, { signal: controller.signal });
    while (hits.count === 0) await new Promise((resolve) => setTimeout(resolve, 50));
    const stopped = Date.now();
    controller.abort(new Error("stopped"));
    await assert.rejects(pending, /stopped/);
    assert.ok(Date.now() - stopped < 5_000);
    assert.equal(await gone(before), true);
  } finally {
    for (const release of hits.held) release();
    server.close();
  }
});

test("the browser service process stops rendering when its client closes the connection", { skip }, async () => {
  const { server, port, hits } = await disposable();
  const before = chromiumPids();
  const host = spawn(process.execPath, [fileURLToPath(new URL("../src/repair/browser-host.js", import.meta.url))], { env: { ...process.env, TUBER_CHROMIUM: CHROMIUM }, stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise<number | null>((resolve) => host.once("exit", resolve));
  let answer = "";
  host.stdout.on("data", (chunk) => (answer += chunk));
  try {
    host.stdin.write(`http://127.0.0.1:${port}/hang\n`);
    while (hits.count === 0) await new Promise((resolve) => setTimeout(resolve, 50));
    host.stdin.destroy();
    const code = await Promise.race([exited, new Promise<string>((resolve) => setTimeout(() => resolve("still running"), 10_000))]);
    assert.equal(code, 0, answer);
    assert.match(answer, /closed the connection/);
    assert.equal(await gone(before), true);
  } finally {
    host.kill();
    for (const release of hits.held) release();
    server.close();
  }
});
