import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { claudeArgs, claudeEnv, REQUEST, runClaude, StreamJudge, type LauncherReply } from "../src/build/claude.js";
import { commandChecker, socketLauncher } from "../src/build/clients.js";
import { EDITS_JSON_SCHEMA } from "../src/build/edits.js";
import { CLAUDE_VERSION } from "../src/build/limits.js";
import { parseSerial, qemuArgs } from "../src/build/vm.js";

// Intent: the task's launcher rules: pinned Claude Code in restricted print
// mode with tools and inherited settings off, no API key and no fallback to
// one, authentication kept from Tuber, stop on quota, paid overage or a lost
// sign-in; and its service artifacts prepared, with the offline check given no
// network.

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DIST = fileURLToPath(new URL("../src/build/launcher.js", import.meta.url));

// A stand-in for the claude executable: it records what it was started with
// and plays the stream-json events a prompt names on its first line. The shapes
// are Claude Code's documented ones; it proves the launcher's handling, not a
// real session.
function fakeClaude(version = `${CLAUDE_VERSION} (Claude Code)`): { bin: string; record: () => { argv: string[]; env: NodeJS.ProcessEnv; cwd: string; prompt: string; pid: number } | undefined; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
  writeFileSync(
    join(dir, "fake.js"),
    `
const fs = require("node:fs");
const path = require("node:path");
if (process.argv[2] === "--version") { console.log(${JSON.stringify(version)}); process.exit(0); }
let prompt = "";
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  fs.writeFileSync(path.join(__dirname, "record.json"), JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), prompt, pid: process.pid }));
  const scenario = /SCENARIO: (\\w+)/.exec(prompt)?.[1];
  const out = (e) => console.log(JSON.stringify(e));
  const init = (source) => out({ type: "system", subtype: "init", apiKeySource: source });
  const ok = { type: "result", subtype: "success", is_error: false, result: "done", structured_output: { slug: "x", files: [] } };
  if (scenario === "ok") { init("oauth"); out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: false } }); out(ok); }
  else if (scenario === "key") { init("user"); out(ok); setTimeout(() => {}, 30000); }
  else if (scenario === "overage") { init("oauth"); out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: true } }); setTimeout(() => out(ok), 30000); }
  else if (scenario === "rejected") { init("oauth"); out({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } }); setTimeout(() => out(ok), 30000); }
  else if (scenario === "quota") { init("oauth"); out({ type: "result", subtype: "success", is_error: true, result: "Claude AI usage limit reached|1766000000" }); }
  else if (scenario === "auth") { init("none"); out({ type: "result", subtype: "success", is_error: true, result: "Invalid API key · Please run /login" }); }
  else if (scenario === "plain") { init("oauth"); out({ type: "result", subtype: "success", is_error: false, result: "text only" }); }
  else if (scenario === "hang") { init("oauth"); setTimeout(() => {}, 30000); }
  else { init("oauth"); }
});
`,
  );
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, "fake.js"))} "$@"\n`);
  chmodSync(bin, 0o755);
  return { bin, dir, record: () => (existsSync(join(dir, "record.json")) ? JSON.parse(readFileSync(join(dir, "record.json"), "utf8")) : undefined) };
}

const request = (scenario: string, timeoutMs = 10_000) => ({ prompt: `SCENARIO: ${scenario}\nwrite a skill`, schema: EDITS_JSON_SCHEMA as Record<string, unknown>, timeoutMs });
const home = () => mkdtempSync(join(tmpdir(), "launcher-home-"));
const clean = { PATH: process.env.PATH ?? "" };
const run = (fake: ReturnType<typeof fakeClaude>, scenario: string, options: { environment?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal; token?: string } = {}) =>
  runClaude(request(scenario, options.timeoutMs), { bin: fake.bin, home: home(), environment: options.environment ?? clean, signal: options.signal ?? new AbortController().signal, ...(options.token ? { token: options.token } : {}) });

test("a call runs Claude Code in restricted print mode, tools and settings off, with only its own environment", async () => {
  const fake = fakeClaude();
  const outcome = await run(fake, "ok", { token: "sub-token-for-claude-only" });

  assert.deepEqual(outcome, { ok: true, output: { slug: "x", files: [] } });
  const seen = fake.record()!;
  for (const flag of ["--print", "--restricted", "--safe-mode", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands"]) {
    assert.ok(seen.argv.includes(flag), flag);
  }
  assert.equal(seen.argv[seen.argv.indexOf("--tools") + 1], "");
  assert.equal(seen.argv[seen.argv.indexOf("--setting-sources") + 1], "");
  assert.equal(seen.argv[seen.argv.indexOf("--mcp-config") + 1], '{"mcpServers":{}}');
  assert.equal(seen.argv.includes("--bare"), false);
  assert.equal(seen.argv.some((arg) => arg.includes("write a skill")), false, "the prompt is not in the argument list");
  assert.match(seen.prompt, /write a skill/);
  assert.notEqual(seen.cwd, process.cwd());
  assert.equal(existsSync(seen.cwd), false, "the working folder is removed");
  // PWD is added by the shell that starts the stand-in.
  assert.deepEqual(Object.keys(seen.env).filter((name) => name !== "PWD").sort(), ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "DISABLE_AUTOUPDATER", "HOME", "LANG", "PATH"].sort());
});

test("the flags exist in the installed Claude Code, when there is one", { skip: spawnSync("claude", ["--version"]).status !== 0 && "claude is not installed here" }, () => {
  const help = spawnSync("claude", ["--help"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: mkdtempSync(join(tmpdir(), "help-home-")) } }).stdout;
  for (const flag of claudeArgs({}).filter((arg) => arg.startsWith("--"))) assert.ok(help.includes(flag), flag);
  assert.equal(spawnSync("claude", ["--version"], { encoding: "utf8" }).stdout.startsWith(`${CLAUDE_VERSION} `), true, "the installed version is the pinned one");
});

test("an API key, a provider variable or a token of Tuber's in the launcher's environment refuses the call before Claude Code starts", async () => {
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_OAUTH_TOKEN", "AWS_ACCESS_KEY_ID", "TUBER_TELEGRAM_TOKEN", "GITHUB_TOKEN"]) {
    const fake = fakeClaude();
    const outcome = await run(fake, "ok", { environment: { ...clean, [name]: "value-that-must-not-reach-claude" } });

    assert.equal(outcome.ok, false, name);
    assert.equal((outcome as { stop: string }).stop, "apikey", name);
    assert.doesNotMatch(JSON.stringify(outcome), /must-not-reach/);
    assert.equal(fake.record(), undefined, `${name}: Claude Code was not started`);
  }
});

test("only the pinned Claude Code version runs", async () => {
  const fake = fakeClaude("2.1.352 (Claude Code)");

  const outcome = await run(fake, "ok");

  assert.equal((outcome as { stop: string }).stop, "version");
  assert.equal(fake.record(), undefined);
});

test("quota, paid overage, a rejected allowance, a lost sign-in and a key source each stop the call, and the process is ended", async () => {
  const expected: Record<string, string> = { quota: "quota", rejected: "quota", overage: "overage", auth: "auth", key: "apikey" };
  for (const [scenario, stop] of Object.entries(expected)) {
    const fake = fakeClaude();
    const started = Date.now();

    const outcome = await run(fake, scenario);

    assert.equal((outcome as { stop: string }).stop, stop, scenario);
    assert.ok(Date.now() - started < 8_000, `${scenario} did not wait for Claude Code to end by itself`);
    const pid = fake.record()?.pid;
    assert.ok(pid);
    assert.throws(() => process.kill(pid, 0), `${scenario}: Claude Code is gone`);
  }
});

test("a reply without the structured answer, or a call that never ends, is not an answer", async () => {
  assert.equal((await run(fakeClaude(), "plain") as { stop: string }).stop, "failed");
  assert.equal((await run(fakeClaude(), "silent") as { stop: string }).stop, "failed");
  const hung = fakeClaude();
  const started = Date.now();
  assert.equal((await run(hung, "hang", { timeoutMs: 400 }) as { stop: string }).stop, "timeout");
  assert.ok(Date.now() - started < 8_000);
  assert.throws(() => process.kill(hung.record()!.pid, 0));
});

test("an abort ends a running call", async () => {
  const fake = fakeClaude();
  const abort = new AbortController();
  const outcome = run(fake, "hang", { signal: abort.signal });
  while (!fake.record()) await new Promise((resolve) => setTimeout(resolve, 20));
  abort.abort();

  assert.equal(((await outcome) as { stop: string }).stop, "cancelled");
  assert.throws(() => process.kill(fake.record()!.pid, 0));
});

// The launcher as systemd runs it: a connection becomes its standard input and output.
function listen(env: NodeJS.ProcessEnv): Promise<{ path: string; server: Server }> {
  const path = join(mkdtempSync(join(tmpdir(), "launcher-sock-")), "claude.sock");
  const server = createServer((socket) => {
    const child = spawn(process.execPath, [DIST], { env, stdio: [socket, socket, "ignore"] });
    child.on("close", () => socket.destroy());
  });
  return new Promise((resolve) => server.listen(path, () => resolve({ path, server })));
}

test("over the socket: an answer comes back, and closing the connection ends the call", async () => {
  const fake = fakeClaude();
  const { path, server } = await listen({ ...clean, TUBER_CLAUDE_BIN: fake.bin, TUBER_CLAUDE_HOME: home() });
  try {
    const call = socketLauncher(path);
    const answered: LauncherReply = await call(request("ok"), new AbortController().signal);
    assert.deepEqual(answered, { ok: true, output: { slug: "x", files: [] } });

    const hung = fakeClaude();
    server.close();
    const second = await listen({ ...clean, TUBER_CLAUDE_BIN: hung.bin, TUBER_CLAUDE_HOME: home() });
    try {
      const abort = new AbortController();
      const pending = socketLauncher(second.path)(request("hang"), abort.signal);
      while (!hung.record()) await new Promise((resolve) => setTimeout(resolve, 20));
      abort.abort();
      assert.equal(((await pending) as { stop: string }).stop, "cancelled");
      for (let wait = 0; wait < 50; wait++) {
        try {
          process.kill(hung.record()!.pid, 0);
        } catch {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.fail("Claude Code was left running after the connection closed");
    } finally {
      second.server.close();
    }
  } finally {
    server.close();
  }
});

test("a launcher that is not there, or answers with anything else, is a failed call and never an answer", async () => {
  const missing = await socketLauncher(join(tmpdir(), "no-such-launcher.sock"))(request("ok"), new AbortController().signal);
  assert.equal((missing as { stop: string }).stop, "failed");

  const path = join(mkdtempSync(join(tmpdir(), "launcher-sock-")), "bad.sock");
  const server = createServer((socket) => socket.end('{"ok":true,"output":1,"extra":"yes"}\n'));
  await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    const odd = await socketLauncher(path)(request("ok"), new AbortController().signal);
    assert.equal((odd as { stop: string }).stop, "failed");
  } finally {
    server.close();
  }
});

test("the stream judge keeps a subscription session and nothing else", () => {
  const judge = new StreamJudge();
  judge.push('{"type":"system","subtype":"init","apiKeySource":"oauth"}');
  judge.push('{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","isUsingOverage":false}}');
  judge.push("not json");
  assert.equal(judge.verdict, undefined);
  for (const source of ["user", "project", "org", "temporary", undefined]) {
    const other = new StreamJudge();
    other.push(JSON.stringify({ type: "system", subtype: "init", ...(source ? { apiKeySource: source } : {}) }));
    assert.equal((other.verdict as { stop: string }).stop, "apikey", String(source));
  }
  for (const [error, stop] of [["authentication_failed", "auth"], ["rate_limit", "quota"], ["billing_error", "overage"]] as const) {
    const other = new StreamJudge();
    other.push(JSON.stringify({ type: "assistant", error }));
    assert.equal((other.verdict as { stop: string }).stop, stop, error);
  }
});

test("the launcher request is bounded and the call is given a minimal environment", () => {
  assert.equal(REQUEST.safeParse({ prompt: "x".repeat(60_000), schema: {}, timeoutMs: 5000 }).success, false);
  assert.equal(REQUEST.safeParse({ prompt: "x", schema: {}, timeoutMs: 60 * 60_000 }).success, false);
  assert.equal(REQUEST.safeParse({ prompt: "x", schema: {}, timeoutMs: 5000, model: "other" }).success, false);
  assert.equal(claudeEnv("/h", undefined).CLAUDE_CODE_OAUTH_TOKEN, undefined);
});

test("the offline check starts with an empty environment, and a check that does not answer fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "checker-"));
  const edits = { slug: "demo", files: [] } as never;
  const script = (body: string) => {
    const path = join(dir, `c${Math.random().toString(16).slice(2)}`);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const signal = new AbortController().signal;
  process.env.TUBER_TELEGRAM_TOKEN = "123456:abcdef";
  try {
    const printsEnv = script(`printf '{"passed":true,"diagnostics":"%s"}\\n' "token=\${TUBER_TELEGRAM_TOKEN:-none} home=\${HOME:-none}"`);
    assert.deepEqual(await commandChecker(printsEnv, 5_000)(edits, signal), { passed: true, diagnostics: "token=none home=none" });
    assert.equal((await commandChecker(script("echo nonsense"), 5_000)(edits, signal)).passed, false);
    assert.equal((await commandChecker(script("sleep 30"), 300)(edits, signal)).passed, false);
    assert.equal((await commandChecker(join(dir, "missing"), 300)(edits, signal)).passed, false);
  } finally {
    delete process.env.TUBER_TELEGRAM_TOKEN;
  }
});

test("the guest gets no network, no shared folder and no lasting disk, and its answer is read from its serial line", () => {
  const args = qemuArgs("/var/lib/image.qcow2", "/tmp/e.json").join(" ");

  assert.match(args, /-nic none/);
  assert.match(args, /-nodefaults/);
  assert.match(args, /-snapshot/);
  assert.doesNotMatch(args, /netdev|virtfs|fsdev|-net |hostfwd|-device virtio-net|9p/);
  assert.deepEqual(parseSerial('boot...\nTUBER-RESULT {"passed":true,"diagnostics":"ok"}\npoweroff'), { passed: true, diagnostics: "ok" });
  assert.equal(parseSerial("boot...\nTUBER-RESULT {oops").passed, false);
  assert.equal(parseSerial('TUBER-RESULT {"passed":true,"diagnostics":"","extra":1}').passed, false);
});

test("the launcher's unit and socket verify, and run as an account of their own", () => {
  const unit = join(ROOT, "deploy", "systemd", "tuber-claude@.service");
  const socket = join(ROOT, "deploy", "systemd", "tuber-claude.socket");
  const verify = spawnSync("systemd-analyze", ["verify", socket, unit], { encoding: "utf8" });
  if (verify.error) return;
  assert.equal(verify.status, 0, verify.stderr);
  const text = readFileSync(unit, "utf8");
  assert.match(text, /^User=tuber-claude$/m);
  assert.doesNotMatch(text, /^User=tuber$/m);
  assert.doesNotMatch(readFileSync(socket, "utf8"), /^SocketGroup=(?!tuber$)/m);
});
