import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { claudeArgs, claudeEnv, OVERAGE_MARK, REQUEST, runClaude, StreamJudge, type LauncherReply } from "../src/build/claude.js";
import { editsDigest } from "../src/build/check.js";
import { socketChecker, socketLauncher } from "../src/build/clients.js";
import { EDITS_JSON_SCHEMA } from "../src/build/edits.js";
import { readRequestLine } from "../src/build/stdio.js";
import { CLAUDE_VERSION } from "../src/build/limits.js";
import { checkInVm, parseSerial, qemuArgs } from "../src/build/vm.js";

// Intent: the task's launcher rules: pinned Claude Code in restricted print
// mode with tools and inherited settings off, no API key and no fallback to
// one, authentication kept from Tuber, stop on quota, paid overage or a lost
// sign-in; and its service artifacts prepared, with the offline check given no
// network.

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DIST = fileURLToPath(new URL("../src/build/launcher.js", import.meta.url));
const CHECK_DIST = fileURLToPath(new URL("../src/build/vm-check.js", import.meta.url));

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
// A home where the owner has verified paid overage off for the pinned version.
const home = () => {
  const dir = mkdtempSync(join(tmpdir(), "launcher-home-"));
  writeFileSync(join(dir, OVERAGE_MARK), `${CLAUDE_VERSION}\n`);
  return dir;
};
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
function listen(env: NodeJS.ProcessEnv, program = DIST): Promise<{ path: string; server: Server }> {
  const path = join(mkdtempSync(join(tmpdir(), "launcher-sock-")), "claude.sock");
  const server = createServer((socket) => {
    const child = spawn(process.execPath, [program], { env, stdio: [socket, socket, "ignore"] });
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

test("no call is made until paid overage is verified off for this version, and a result needs a stated sign-in", async () => {
  for (const mark of [undefined, "2.1.350\n", ""]) {
    const fake = fakeClaude();
    const dir = mkdtempSync(join(tmpdir(), "launcher-home-"));
    if (mark !== undefined) writeFileSync(join(dir, OVERAGE_MARK), mark);

    const outcome = await runClaude(request("ok"), { bin: fake.bin, home: dir, environment: clean, signal: new AbortController().signal });

    assert.equal((outcome as { stop: string }).stop, "overage", String(mark));
    assert.equal(fake.record(), undefined, "Claude Code was not started");
  }
  const judge = new StreamJudge();
  judge.push('{"type":"result","subtype":"success","is_error":false,"structured_output":{"slug":"x"}}');
  assert.equal((judge.verdict as { stop: string }).stop, "apikey");
});

// A stand-in for qemu: it records how it was started, reads the edits through
// the firmware entry as a guest would, and answers as its mode says.
function fakeQemu(mode: string): { bin: string; dir: string; read: (name: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), "fake-qemu-"));
  writeFileSync(join(dir, "mode"), mode);
  const bin = join(dir, "qemu");
  writeFileSync(
    bin,
    `#!/bin/sh
dir="$(dirname "$0")"
printf '%s\n' "$@" > "$dir/argv.txt"
env > "$dir/env.txt"
for a in "$@"; do case "$a" in name=opt/tuber/edits,file=*) f="\${a#*file=}";; esac; done
echo "$f" > "$dir/file.txt"
echo $$ > "$dir/pid.txt"
d="$(sha256sum "$f" | cut -d' ' -f1)"
base=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
say() { printf 'TUBER-RESULT {"passed":%s,"diagnostics":"%s","base":"%s","editsDigest":"%s"}\\n' "$1" "$2" "$base" "$3"; }
case "$(cat "$dir/mode")" in
  pass) say true ok "$d";;
  fail) say false "one example failed" "$d";;
  badexit) say true ok "$d"; exit 3;;
  other) say true ok 0000000000000000000000000000000000000000000000000000000000000000;;
  noisy) head -c 2000000 /dev/zero | tr '\\0' 'x'; echo; sleep 30;;
  hang) exec sleep 60;;
esac
`,
  );
  chmodSync(bin, 0o755);
  return { bin, dir, read: (name) => readFileSync(join(dir, name), "utf8") };
}

const EDITS = { slug: "demo", files: [{ path: "manifest.json" as const, content: "{}\n" }, { path: "examples.json" as const, content: "{}\n" }] };
const options = (qemu: string, signal = new AbortController().signal, timeoutMs = 10_000) => ({ qemu, image: "/nonexistent.qcow2", timeoutMs, signal });

test("the guest is started with no network and an empty environment, and only a whole, clean, matching result is a check", async () => {
  const pass = fakeQemu("pass");
  const reply = await checkInVm(EDITS, options(pass.bin));

  assert.deepEqual(reply, { ok: true, passed: true, diagnostics: "ok", base: "a".repeat(40), editsDigest: editsDigest(EDITS) });
  const argv = pass.read("argv.txt").split("\n");
  assert.deepEqual(argv.slice(argv.indexOf("-nic"), argv.indexOf("-nic") + 2), ["-nic", "none"]);
  assert.ok(argv.includes("-snapshot") && argv.includes("-nodefaults"));
  assert.equal(argv.some((arg) => /netdev|virtfs|fsdev|hostfwd|virtio-net/.test(arg)), false);
  assert.doesNotMatch(pass.read("env.txt"), /TUBER|ANTHROPIC|HOME=|TOKEN/);
  assert.equal(existsSync(pass.read("file.txt").trim()), false, "the guest's input is removed");

  const failed = await checkInVm(EDITS, options(fakeQemu("fail").bin));
  assert.equal(failed.ok && !failed.passed && failed.diagnostics, "one example failed");
  for (const mode of ["badexit", "other"]) {
    const refused = await checkInVm(EDITS, options(fakeQemu(mode).bin));
    assert.equal(refused.ok, false, mode);
  }
  assert.equal((await checkInVm(EDITS, options(fakeQemu("noisy").bin))).ok, false, "output past the cap");
  assert.equal((await checkInVm(EDITS, options(fakeQemu("hang").bin, undefined, 400))).ok, false, "past its time");
  assert.equal((await checkInVm(EDITS, options(join(tmpdir(), "no-such-qemu")))).ok, false);
  assert.equal(parseSerial('TUBER-RESULT {"passed":true}', "0".repeat(64)).ok, false);
});

test("over the check service's socket, cancelling ends the guest and removes its input before the service exits", async () => {
  const qemu = fakeQemu("pass");
  const { path, server } = await listen({ TUBER_BUILD_QEMU: qemu.bin, TUBER_BUILD_IMAGE: "/nonexistent.qcow2" }, CHECK_DIST);
  try {
    const answered = await socketChecker(path, 20_000)(EDITS, new AbortController().signal);
    assert.deepEqual(answered, { ok: true, passed: true, diagnostics: "ok", base: "a".repeat(40), editsDigest: editsDigest(EDITS) });

    writeFileSync(join(qemu.dir, "mode"), "hang");
    const abort = new AbortController();
    const pending = socketChecker(path, 20_000)(EDITS, abort.signal);
    while (qemu.read("mode") !== "hang" || !existsSync(join(qemu.dir, "pid.txt")) || qemu.read("pid.txt") === "") await new Promise((resolve) => setTimeout(resolve, 20));
    const before = qemu.read("pid.txt").trim();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const input = qemu.read("file.txt").trim();
    abort.abort();
    assert.equal((await pending).ok, false);
    for (let wait = 0; wait < 50 && (existsSync(input) || isAlive(Number(qemu.read("pid.txt").trim()))); wait++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(existsSync(input), false, "the input is gone");
    assert.equal(isAlive(Number(qemu.read("pid.txt").trim())), false, `the guest ${before} is gone`);
  } finally {
    server.close();
  }
  assert.equal((await socketChecker(join(tmpdir(), "no-such-check.sock"), 1_000)(EDITS, new AbortController().signal)).ok, false);
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// What a unit says, by section, so a missing line is a failure and a line in the
// wrong section is not taken for one in the right.
function unit(path: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current = "";
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const header = /^\[(\w+)\]$/.exec(line);
    if (header) sections.set((current = header[1]!), []);
    else if (current && line.trim() && !line.startsWith("#")) sections.get(current)!.push(line.trim());
  }
  return sections;
}

test("the units verify, each service runs as an account of its own, and each socket is the bot's alone", () => {
  const dir = join(ROOT, "deploy", "systemd");
  const verify = spawnSync("systemd-analyze", ["verify", join(dir, "tuber-claude.socket"), join(dir, "tuber-claude@.service"), join(dir, "tuber-build-check.socket"), join(dir, "tuber-build-check@.service")], { encoding: "utf8" });
  if (!verify.error) assert.equal(verify.status, 0, verify.stderr);

  for (const name of ["tuber-claude.socket", "tuber-build-check.socket"]) {
    const socket = unit(join(dir, name)).get("Socket")!;
    for (const line of ["SocketGroup=tuber", "SocketMode=0660", "SocketUser=root", "Accept=yes", "MaxConnections=1"]) assert.ok(socket.includes(line), `${name}: ${line}`);
  }
  const launcher = unit(join(dir, "tuber-claude@.service")).get("Service")!;
  const check = unit(join(dir, "tuber-build-check@.service")).get("Service")!;
  assert.ok(launcher.includes("User=tuber-claude"));
  assert.ok(check.includes("User=tuber-check"));
  assert.ok(check.includes("PrivateNetwork=yes") && check.includes("DeviceAllow=/dev/kvm rw"));
  assert.ok(launcher.includes("TemporaryFileSystem=/:ro") && check.includes("TemporaryFileSystem=/:ro"));
  assert.equal(launcher.some((line) => /kvm/.test(line)), false, "the launcher is given no devices");
  assert.equal(check.some((line) => /claude|CLAUDE|tuber-claude/.test(line)), false, "the check service names no Claude sign-in");
});

test("a request line is decoded as a stream, so a character split between chunks is not changed", async () => {
  const stream = new PassThrough();
  const line = readRequestLine(stream, 1_000);
  const bytes = Buffer.from('{"ask":"café ☕"}\n', "utf8");
  const cut = bytes.indexOf(0xe2) + 1;

  stream.write(bytes.subarray(0, cut));
  stream.write(bytes.subarray(cut));

  assert.equal(await line, '{"ask":"café ☕"}');
});
