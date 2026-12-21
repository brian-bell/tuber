import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SERVICE_HOLD_MS } from "../src/build/limits.js";
import { exchange, TeardownHold } from "../src/build/wire.js";
import { claudeArgs, claudeEnv, OVERAGE_LONG_MS, OVERAGE_VALID_MS, overageMark, REQUEST, runClaude, StreamJudge, type LauncherReply } from "../src/build/claude.js";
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
  else if (scenario === "proven") { init("oauth"); out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: false, overageStatus: "rejected", overageDisabledReason: "org_level_disabled" } }); out(ok); }
  else if (scenario === "allowed") { init("oauth"); out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: false, overageStatus: "allowed" } }); setTimeout(() => out(ok), 30000); }
  else if (scenario === "noreason") { init("oauth"); out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: false, overageStatus: "rejected" } }); out(ok); }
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
// The default token of these runs, and the file where the rollout has verified
// paid overage off for the pinned version and that token.
const TOKEN = "sub-token-for-claude-only";
const markFor = (token: string, text = overageMark(token, Date.now(), Date.now() + 60_000)) => {
  const file = join(mkdtempSync(join(tmpdir(), "overage-mark-")), "no-overage");
  writeFileSync(file, `${text}\n`);
  return file;
};
const home = () => mkdtempSync(join(tmpdir(), "launcher-home-"));
const clean = { PATH: process.env.PATH ?? "" };
const run = (fake: ReturnType<typeof fakeClaude>, scenario: string, options: { environment?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal; token?: string } = {}) =>
  runClaude(request(scenario, options.timeoutMs), { bin: fake.bin, home: home(), markFile: markFor(options.token ?? TOKEN), token: options.token ?? TOKEN, environment: options.environment ?? clean, signal: options.signal ?? new AbortController().signal });

// A reply without what the provider said, which a test of its own covers.
const decision = ({ provider: _, ...reply }: LauncherReply) => reply;

test("a call runs Claude Code in restricted print mode, tools and settings off, with only its own environment", async () => {
  const fake = fakeClaude();
  const outcome = await run(fake, "ok", { token: "sub-token-for-claude-only" });

  assert.deepEqual(decision(outcome), { ok: true, output: { slug: "x", files: [] } });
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

// The Claude Code builds on this machine, each with the version it reports: the one the launcher's unit
// runs (its TUBER_CLAUDE_BIN), then the one on PATH. A person's own Claude Code updates itself, so the one
// on PATH is often not the pinned build even where the launcher's is.
function installedClaudes(): { bin: string; version: string }[] {
  const service = unit(join(ROOT, "deploy", "systemd", "tuber-claude@.service")).get("Service")!;
  const setting = service.flatMap((line) => (line.startsWith("Environment=") ? line.slice("Environment=".length).split(/\s+/) : [])).find((pair) => pair.startsWith("TUBER_CLAUDE_BIN="))!;
  const home = mkdtempSync(join(tmpdir(), "help-home-"));
  try {
    return [setting.slice("TUBER_CLAUDE_BIN=".length), "claude"].flatMap((bin) => {
      const probe = spawnSync(bin, ["--version"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: home } });
      return probe.status === 0 ? [{ bin, version: probe.stdout.trim() }] : [];
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
const installed = installedClaudes();

test("the flags exist in the installed Claude Code, when there is one", { skip: installed.length === 0 && "claude is not installed here" }, () => {
  const pinned = installed.find((build) => build.version.startsWith(`${CLAUDE_VERSION} `));
  assert.ok(pinned, `the installed version is the pinned one: ${installed.map((build) => `${build.bin} reports ${build.version}`).join("; ")}`);
  const home = mkdtempSync(join(tmpdir(), "help-home-"));
  try {
    const help = spawnSync(pinned.bin, ["--help"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: home } }).stdout;
    for (const flag of claudeArgs({}).filter((arg) => arg.startsWith("--"))) assert.ok(help.includes(flag), flag);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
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

// The environment systemd gives the launcher: the sign-in token in its credentials
// folder and the root-owned mark verifying paid overage off for that token.
function launcherEnv(bin: string): NodeJS.ProcessEnv {
  const credentials = mkdtempSync(join(tmpdir(), "launcher-credentials-"));
  writeFileSync(join(credentials, "claude-token"), TOKEN);
  return { ...clean, TUBER_CLAUDE_BIN: bin, TUBER_CLAUDE_HOME: home(), CREDENTIALS_DIRECTORY: credentials, TUBER_CLAUDE_OVERAGE_MARK: markFor(TOKEN) };
}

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
  const { path, server } = await listen(launcherEnv(fake.bin));
  try {
    const call = socketLauncher(path);
    const answered: LauncherReply = await call(request("ok"), new AbortController().signal);
    assert.deepEqual(decision(answered), { ok: true, output: { slug: "x", files: [] } });

    const hung = fakeClaude();
    server.close();
    const second = await listen(launcherEnv(hung.bin));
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

test("no call is made until paid overage is verified off for this version and this token, and a result needs a stated sign-in", async () => {
  const cases: [string, string, string | undefined][] = [
    ["no file", join(tmpdir(), "no-such-overage-mark"), TOKEN],
    ["another version", markFor(TOKEN, overageMark(TOKEN, Date.now(), Date.now() + 60_000).replace(CLAUDE_VERSION, "2.1.350")), TOKEN],
    ["another token", markFor(TOKEN), "a-replaced-token"],
    ["empty file", markFor(TOKEN, ""), TOKEN],
    ["lapsed", markFor(TOKEN, overageMark(TOKEN, Date.now() - 60_000, Date.now() - 1)), TOKEN],
    ["valid for longer than 30 days", markFor(TOKEN, overageMark(TOKEN, Date.now(), Date.now() + OVERAGE_LONG_MS + 60_000)), TOKEN],
    ["confirmed in the future", markFor(TOKEN, overageMark(TOKEN, Date.now() + 3_600_000, Date.now() + 7_200_000)), TOKEN],
    ["an old three-field mark", markFor(TOKEN, overageMark(TOKEN, 0, 0).split(" ").slice(0, 2).join(" ") + ` ${Date.now() + 60_000}`), TOKEN],
    ["no token to name", markFor(TOKEN), undefined],
  ];
  for (const [name, markFile, token] of cases) {
    const fake = fakeClaude();

    const outcome = await runClaude(request("ok"), { bin: fake.bin, home: home(), markFile, ...(token ? { token } : {}), environment: clean, signal: new AbortController().signal });

    assert.equal((outcome as { stop: string }).stop, "overage", name);
    assert.equal(fake.record(), undefined, `${name}: Claude Code was not started`);
  }
  const judge = new StreamJudge({ unprovenUntil: Number.MAX_SAFE_INTEGER });
  judge.push('{"type":"result","subtype":"success","is_error":false,"structured_output":{"slug":"x"}}');
  assert.equal((judge.verdict as { stop: string }).stop, "apikey");
});

// Intent: the captain's answer that one no-overage confirmation lasts 30 days with every Claude reply checked,
// the 24-hour life staying wherever a reply does not show paid use off.
test("a 30-day confirmation holds only while each reply shows paid use off; a reply with neither field falls back to the first 24 hours", async () => {
  const day = 86_400_000;
  const confirmedDaysAgo = (days: number) => markFor(TOKEN, overageMark(TOKEN, Date.now() - days * day, Date.now() - days * day + OVERAGE_LONG_MS));
  const call = (scenario: string, markFile: string) => {
    const fake = fakeClaude();
    return runClaude(request(scenario), { bin: fake.bin, home: home(), markFile, token: TOKEN, environment: clean, signal: new AbortController().signal });
  };

  assert.deepEqual(decision(await call("proven", confirmedDaysAgo(20))), { ok: true, output: { slug: "x", files: [] } });
  assert.equal(((await call("ok", confirmedDaysAgo(20))) as { stop: string }).stop, "overage", "no field on day 20");
  assert.equal(((await call("noreason", confirmedDaysAgo(20))) as { stop: string }).stop, "overage", "a refusal with no reason on day 20");
  assert.equal((await call("ok", confirmedDaysAgo(0)) as { ok: boolean }).ok, true, "no field within the first 24 hours");
  assert.equal((await call("ok", markFor(TOKEN, overageMark(TOKEN, Date.now() - OVERAGE_VALID_MS + 60_000, Date.now() + day))) as { ok: boolean }).ok, true, "a minute before the 24 hours end");
  assert.equal(((await call("ok", markFor(TOKEN, overageMark(TOKEN, Date.now() - OVERAGE_VALID_MS - 1, Date.now() + day)))) as { stop: string }).stop, "overage", "just after the 24 hours");
  for (const markFile of [confirmedDaysAgo(0), confirmedDaysAgo(20)]) {
    const started = Date.now();
    assert.equal(((await call("allowed", markFile)) as { stop: string }).stop, "overage", "paid use allowed");
    assert.ok(Date.now() - started < 8_000, "the call was ended at once");
  }
  assert.equal((await call("proven", confirmedDaysAgo(31)) as { ok: boolean }).ok, false, "past its 30 days");
});

// Intent: the rollout's pilot must show the provider's own words about paid use, not
// the launcher's reading of them. The fields are the ones the real service sent on this route.
test("a reply carries the provider's own fields as it sent them, also when the call was stopped, and says when nothing was sent", async () => {
  const said = async (scenario: string, options: Parameters<typeof run>[2] = {}) => {
    const { provider } = await run(fakeClaude(), scenario, options);
    const { ms, ...rest } = provider!;
    assert.ok(Number.isInteger(ms) && ms >= 0);
    return rest;
  };

  assert.deepEqual(await said("proven"), {
    sent: true,
    signIn: "oauth",
    limits: [{ status: "allowed", isUsingOverage: false, overageStatus: "rejected", overageDisabledReason: "org_level_disabled" }],
  });
  assert.deepEqual(await said("allowed"), { sent: true, signIn: "oauth", limits: [{ status: "allowed", isUsingOverage: false, overageStatus: "allowed" }] });
  assert.deepEqual(await said("ok"), { sent: true, signIn: "oauth", limits: [{ status: "allowed", isUsingOverage: false }] }, "a field not sent is left out, not filled in");
  assert.deepEqual(await said("key"), { sent: true, signIn: "user", limits: [] });
  assert.deepEqual(await said("ok", { environment: { ...clean, ANTHROPIC_API_KEY: "x" } }), { sent: false, limits: [] });
});

test("nothing but short plain words is kept of what the provider sent, and the newest of many answers stay", () => {
  const judge = new StreamJudge();
  const event = (rate_limit_info: unknown) => judge.push(JSON.stringify({ type: "rate_limit_event", rate_limit_info, session_id: "5d0c1c1e-session", uuid: "u-1" }));
  event({ status: "allowed", rateLimitType: "five_hour", resetsAt: 1766000000, overageStatus: "rejected", overageDisabledReason: "see https://example.com/account/42" });
  assert.deepEqual(judge.limits, [{ status: "allowed", rateLimitType: "five_hour", overageStatus: "rejected", overageDisabledReason: "(other)" }]);

  for (let at = 0; at < 10; at++) event({ status: "allowed", rateLimitType: `window_${at}` });
  event({ status: "allowed", rateLimitType: "window_9" });
  assert.deepEqual(judge.limits.map((limit) => limit.rateLimitType), ["window_2", "window_3", "window_4", "window_5", "window_6", "window_7", "window_8", "window_9"]);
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
    rmSync(join(qemu.dir, "pid.txt"), { force: true });
    const pending = socketChecker(path, 20_000)(EDITS, abort.signal);
    while (qemu.read("mode") !== "hang" || !existsSync(join(qemu.dir, "pid.txt")) || qemu.read("pid.txt") === "") await new Promise((resolve) => setTimeout(resolve, 20));
    const before = qemu.read("pid.txt").trim();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const input = qemu.read("file.txt").trim();
    abort.abort();
    assert.equal((await pending).ok, false);
    // No waiting: the caller is told only once the service has torn the guest down.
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
  // verify refuses a unit whose ExecStart program is missing, and the installed node is not on every
  // machine that runs this test, so it reads copies whose ExecStart names a node of this machine. That
  // node is reached through a folder with a space and quoted, so the copy also shows that systemd
  // reads a spaced program path as one word.
  const copies = mkdtempSync(join(tmpdir(), "tuber-units-"));
  try {
    mkdirSync(join(copies, "node dir"));
    symlinkSync(process.execPath, join(copies, "node dir", "node"));
    const quoted = `"${join(copies, "node dir", "node").replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
    const names = ["tuber-claude.socket", "tuber-claude@.service", "tuber-build-check.socket", "tuber-build-check@.service"];
    for (const name of names) writeFileSync(join(copies, name), readFileSync(join(dir, name), "utf8").replaceAll("ExecStart=/opt/tuber/node/bin/node", `ExecStart=${quoted}`));
    const verify = spawnSync("systemd-analyze", ["verify", ...names.map((name) => join(copies, name))], { encoding: "utf8" });
    if (!verify.error) assert.equal(verify.status, 0, verify.stderr);
  } finally {
    rmSync(copies, { recursive: true, force: true });
  }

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

// A service on a socket that answers as `behave` says, and records when its
// client's half-close arrived and when it finished closing.
function wireServer(behave: (socket: import("node:net").Socket, log: { left?: number; closed?: number }) => void): Promise<{ path: string; server: Server; log: { left?: number; closed?: number } }> {
  const path = join(mkdtempSync(join(tmpdir(), "wire-sock-")), "s.sock");
  const log: { left?: number; closed?: number } = {};
  // As systemd gives a service its connection: a caller's half-close is not the end of the service's side.
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => {});
    socket.resume();
    behave(socket, log);
  });
  return new Promise((resolve) => server.listen(path, () => resolve({ path, server, log })));
}

test("a cancelled call is over for the caller only after the service has finished tearing down", async () => {
  const wire = await wireServer((socket, log) => {
    socket.on("end", () => {
      log.left = Date.now();
      setTimeout(() => {
        log.closed = Date.now();
        socket.end('{"ok":false,"stop":"cancelled","message":"cancelled"}\n');
      }, 300);
    });
  });
  try {
    const abort = new AbortController();
    const pending = socketLauncher(wire.path)(request("hang"), abort.signal);
    await new Promise((resolve) => setTimeout(resolve, 100));
    abort.abort();

    const reply = await pending;
    const returned = Date.now();

    assert.equal((reply as { stop: string }).stop, "cancelled");
    assert.ok(wire.log.closed !== undefined && returned >= wire.log.closed, "the caller waited for the service's teardown");
  } finally {
    wire.server.close();
  }
});

test("an answer is one whole line within the cap: cut-short, doubled and oversized answers are not answers", async () => {
  const answers: [string, string][] = [
    ["cut short", '{"ok":true,"passed":true'],
    ["two lines", '{"ok":false,"message":"a"}\n{"ok":false,"message":"b"}\n'],
    ["oversized", `${"x".repeat(300_000)}\n`],
  ];
  for (const [name, text] of answers) {
    const wire = await wireServer((socket) => socket.end(text));
    try {
      const checked = await socketChecker(wire.path, 5_000)(EDITS, new AbortController().signal);
      assert.equal(checked.ok, false, `check: ${name}`);
      const launched = await socketLauncher(wire.path)(request("ok"), new AbortController().signal);
      assert.equal(launched.ok, false, `launcher: ${name}`);
    } finally {
      wire.server.close();
    }
  }
});

test("a request line over the limit is refused even when its newline arrives in the same chunk", async () => {
  const stream = new PassThrough();
  const line = readRequestLine(stream, 10);

  stream.write(`${"x".repeat(50)}\n`);

  await assert.rejects(line, /too large/);
});

test("a guest's result counts only when its line was finished", () => {
  const result = `TUBER-RESULT ${JSON.stringify({ passed: true, diagnostics: "", base: "a".repeat(40), editsDigest: "b".repeat(64) })}`;
  assert.equal(parseSerial(`${result}\n`, "b".repeat(64)).ok, true);
  assert.equal(parseSerial(result, "b".repeat(64)).ok, false);
});

test("a service lost without being seen to close holds the next job; one seen to close does not", async () => {
  const silent = await wireServer((socket) => socket.on("end", () => {}));
  const closing = await wireServer((socket) => socket.on("end", () => socket.end('{"ok":false,"message":"cancelled"}\n')));
  try {
    for (const [wire, held] of [[silent, true], [closing, false]] as const) {
      const hold = new TeardownHold();
      const abort = new AbortController();
      const pending = exchange(wire.path, "{}", { limit: 1_000, timeoutMs: 5_000, signal: abort.signal, teardownMs: 200, hold: { on: hold, ms: 60_000 } });
      await new Promise((resolve) => setTimeout(resolve, 100));
      abort.abort();
      assert.equal((await pending).kind, "cancelled");
      assert.equal(hold.active(), held);
    }
  } finally {
    silent.server.close();
    closing.server.close();
  }
});

test("the hold is saved before a request is sent, released only when the service is seen to close, and a hold that cannot be saved sends nothing", async () => {
  let saved = 0;
  const store = { read: () => saved, write: (until: number) => void (saved = until) };
  let seen: number | undefined;
  const closing = await wireServer((socket) => {
    seen = saved;
    socket.end('{"ok":true}\n');
  });
  const silent = await wireServer((socket) => socket.on("end", () => {}));
  try {
    await exchange(closing.path, "{}", { limit: 1_000, timeoutMs: 5_000, signal: new AbortController().signal, hold: { on: new TeardownHold(store), ms: 60_000 } });
    assert.ok(seen! > Date.now(), "armed and saved before the service had the request");
    assert.equal(saved, 0, "released once it was seen to close");

    const abort = new AbortController();
    const lost = exchange(silent.path, "{}", { limit: 1_000, timeoutMs: 5_000, signal: abort.signal, teardownMs: 100, hold: { on: new TeardownHold(store), ms: 60_000 } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    abort.abort();
    await lost;
    // The local socket's own close arrives after the wait is over and is not the service's.
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(new TeardownHold(store).active(), true, "a service not seen to close stays held, for a restarted process too");

    let connections = 0;
    const counting = await wireServer(() => void connections++);
    try {
      const refused = await exchange(counting.path, "{}", { limit: 1_000, timeoutMs: 1_000, signal: new AbortController().signal, hold: { on: new TeardownHold({ read: () => 0, write: () => { throw new Error("database is locked"); } }), ms: 60_000 } });
      assert.equal(refused.kind, "failed");
      assert.equal(connections, 0);
    } finally {
      counting.server.close();
    }
  } finally {
    closing.server.close();
    silent.server.close();
  }
});

test("the hold the bot keeps for a lost service covers the unit's runtime, start and stop limits and a minute", () => {
  const dir = join(ROOT, "deploy", "systemd");
  const seconds = (unitFile: string) => {
    const service = unit(join(dir, unitFile)).get("Service")!;
    const value = (name: string) => Number(service.find((line) => line.startsWith(`${name}=`))!.split("=")[1]);
    return value("RuntimeMaxSec") + value("TimeoutStartSec") + value("TimeoutStopSec") + 60;
  };

  assert.equal(SERVICE_HOLD_MS.launcher, seconds("tuber-claude@.service") * 1000);
  assert.equal(SERVICE_HOLD_MS.check, seconds("tuber-build-check@.service") * 1000);
});
