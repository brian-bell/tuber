import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Intent: the remit's rule "never print tokens": the update address is kept
// readable by every account, so one carrying a secret is refused. The script
// checks it before it needs root or writes anything.

const script = fileURLToPath(new URL("../../deploy/setup.sh", import.meta.url));
// Nothing else of this environment is passed on: without SUDO_USER the script
// stops before it installs anything, even when the tests run as root.
const setup = (source: string) =>
  spawnSync("bash", [script, "--source", source], { encoding: "utf8", env: { PATH: process.env.PATH } });

test("an update address carrying a secret is refused without printing it", () => {
  for (const source of [
    "https://ghp_s3cretvalue@github.com/someone/tuber.git",
    "https://someone:s3cretvalue@github.com/someone/tuber.git",
    "ssh://git:s3cretvalue@git.example.com/tuber.git",
    "git:s3cretvalue@git.example.com:tuber.git",
    "https://github.com/someone/tuber.git?token=s3cretvalue",
  ]) {
    const { status, stdout, stderr } = setup(source);
    assert.equal(status, 1, source);
    assert.match(stderr, /--source (must not carry|takes no)/, source);
    assert.doesNotMatch(stdout + stderr, /s3cret/, source);
  }
});

test("addresses without a secret are accepted", () => {
  for (const source of [
    "https://github.com/someone/tuber",
    "git@github.com:someone/tuber.git",
    "ssh://git@git.example.com:22/tuber.git",
    "/srv/tuber/tuber.git",
  ]) {
    // Stops at the next check, which this account does not meet.
    assert.match(setup(source).stderr, /run with sudo/, source);
  }
});

// Intent: a check that must leave the library unchanged hands setup a token that
// may only read. Setup must not go on to start the bot with a kept one instead.
test("a token file without exactly one token is refused without printing it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-setup-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = (name: string, content: string) => {
    writeFileSync(join(dir, name), content);
    return join(dir, name);
  };
  const run = (path: string) =>
    spawnSync("bash", [script, "--reading-token-file", path], { encoding: "utf8", env: { PATH: process.env.PATH } });
  for (const path of [
    join(dir, "missing"),
    file("empty", ""),
    file("two", "rl_s3cretvalue\nrl_s3cretother\n"),
    file("spaced", "rl_s3cretvalue extra\n"),
  ]) {
    const { status, stdout, stderr } = run(path);
    assert.equal(status, 1, path);
    assert.match(stderr, /--reading-token-file (cannot be read|must hold one token)/, path);
    assert.doesNotMatch(stdout + stderr, /s3cret/, path);
  }
  // Stops at the next check, which this account does not meet.
  assert.match(run(file("one", "rl_s3cretvalue\n")).stderr, /run with sudo/);
});

// Intent: a trial checks the keys it was given before it starts anything, and
// ending one removes only the values its caller names. Neither step may be
// skipped without a word because it was asked for in the wrong mode or shape.
test("the trial's check and removal steps are refused outside their mode", (t) => {
  const run = (...args: string[]) =>
    spawnSync("bash", [script, ...args], { encoding: "utf8", env: { PATH: process.env.PATH } }).stderr;
  const entry = `GEMINI_API_KEY:${"0".repeat(64)}`;
  const dir = mkdtempSync(join(tmpdir(), "tuber-check-"));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, "check.sh"), "true\n");
  writeFileSync(join(dir, "empty.sh"), "");

  assert.match(run("--check-settings", "/check.sh"), /--check-settings goes with --trial/);
  assert.match(run("--trial", "--forget", entry), /--forget goes with --end-trial/);
  const bare = run("--end-trial", "--forget", "GEMINI_API_KEY:s3cretvalue");
  assert.match(bare, /--forget takes <name>:<sha256 of its value>/);
  assert.doesNotMatch(bare, /s3cret/);
  // Stops at the next check, which this account does not meet.
  for (const path of [join(dir, "missing.sh"), join(dir, "empty.sh"), dir]) {
    assert.match(run("--trial", "--check-settings", path), /--check-settings cannot be read/, path);
  }
  assert.match(run("--trial", "--check-settings", join(dir, "check.sh")), /run with sudo/);
  assert.match(run("--end-trial", "--forget", entry), /run with sudo/);
});

// Intent: the owner's report that updates stopped after setup kept the branch
// main~, a pasted command's last word with a stray ~. A branch git would refuse
// is refused before anything is kept.
test("a branch name git refuses is refused before anything is kept", () => {
  const run = (branch: string) =>
    spawnSync("bash", [script, "--source", "https://github.com/someone/tuber.git", "--branch", branch], {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    }).stderr;
  for (const branch of ["main~", "main^", "main..next", "main.lock", "@{-1}"]) {
    assert.match(run(branch), /--branch .* is not a branch name/, branch);
  }
  // Stops at the next check, which this account does not meet.
  for (const branch of ["main", "release/0.2"]) {
    assert.match(run(branch), /run with sudo/, branch);
  }
});

// Intent: the agent's spec, "Google client ... your sign-in". A client file that
// cannot be read must stop setup before anything is stored.
test("a Google client file that cannot be read is refused", () => {
  const run = spawnSync("bash", [script, "--google-client-file", "/nonexistent/client.json"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--google-client-file cannot be read/);
});

// Intent: the approved plan for tuber's status panel: setup.sh --status-key
// "refuses a value with options, newlines or more than one key, and writes the
// authorized key line itself with restrict, from= the tailnet ranges and a fixed
// command that starts the reader". The key is a real one made for this test.
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILCWE+GN+wk6PhOD2JqO4+YPVQ2pgEjcqIPpAzYwGifU";
const line = fileURLToPath(new URL("../../deploy/status-line.sh", import.meta.url));
const keyLine = (value: string) => spawnSync("bash", [line, value], { encoding: "utf8", env: { PATH: process.env.PATH } });

test("a status key is written as one restricted line that starts only the reader, from the tailnet", () => {
  // "tuber sweeps panel" is the comment the sweeps panel's key is made with.
  for (const given of [KEY, `${KEY} me@laptop`, `${KEY} tuber sweeps panel`]) {
    const { status, stdout } = keyLine(given);
    assert.equal(status, 0, given);
    assert.equal(
      stdout,
      `restrict,from="100.64.0.0/10,fd7a:115c:a1e0::/48",command="/usr/local/bin/tuber-sweeps" ${KEY} tuber-sweeps\n`,
    );
  }
});

test("a status key with options, a newline, a second key or another type is refused without printing it", () => {
  for (const value of [
    `command="/bin/sh" ${KEY}`,
    `from="0.0.0.0/0" ${KEY}`,
    `${KEY}\n${KEY}`,
    `${KEY}\nrestrict ${KEY}`,
    `${KEY} ${KEY}`,
    `${KEY} me; rm -rf /`,
    `${KEY} $(id)`,
    `${KEY} "quoted"`,
    `${KEY} ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQC7`,
    `${KEY}\n`,
    "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQC7s3cretvalue",
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIs3cretvalue",
    "",
  ]) {
    const { status, stdout, stderr } = keyLine(value);
    assert.equal(status, 1, JSON.stringify(value));
    assert.match(stderr, /--status-key takes one ssh-ed25519 public key/);
    assert.equal(stdout, "");
    assert.doesNotMatch(stderr, /s3cret|AAAA|restrict/);
  }
});

test("setup refuses a bad status key before it needs root", () => {
  const run = (value: string) => spawnSync("bash", [script, "--status-key", value], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.match(run(`command="/bin/sh" ${KEY}`).stderr, /--status-key takes one/);
  assert.match(run(KEY).stderr, /run with sudo/);
});

// Intent: the review settled that the key goes to setup as data, in a file, and
// that a rerun answers no question, so it can change neither the model nor the
// Google sign-in.
test("a status key file is checked like the key, and one key is taken, once, and a file holds exactly one line", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-setup-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = (name: string, content: string) => {
    writeFileSync(join(dir, name), content);
    return join(dir, name);
  };
  const run = (...args: string[]) => spawnSync("bash", [script, ...args], { encoding: "utf8", env: { PATH: process.env.PATH } });

  assert.match(run("--status-key-file", file("good", `${KEY} tuber sweeps panel\n`)).stderr, /run with sudo/);
  for (const path of [file("two", `${KEY}\n${KEY}\n`), file("blank-line", `${KEY}\n\n`), file("crlf", `${KEY}\r\n`), file("options", `command="/bin/sh" ${KEY}\n`), file("big", "x".repeat(2000)), file("nul", `${KEY}\0\n`), file("nul-only-tail", `${KEY}\n\0`), join(dir, "missing")]) {
    const { status, stderr } = run("--status-key-file", path);
    assert.equal(status, 1, path);
    assert.match(stderr, /--status-key(-file)? (takes|must be)/);
    assert.doesNotMatch(stderr, /AAAA|restrict/);
  }
  // A well-formed key whose comment runs past 1000 bytes is refused for its size, not for its shape.
  assert.match(run("--status-key-file", file("long-comment", `${KEY} ${"a".repeat(1000)}\n`)).stderr, /--status-key-file must be a file holding one key/);
  assert.match(run("--status-key", KEY, "--status-key-file", file("good2", KEY)).stderr, /give one key, once/);
  assert.match(run("--status-key", KEY, "--status-key", KEY).stderr, /give one key, once/);
  assert.match(run("--status-key-file", file("a", KEY), "--status-key-file", file("b", KEY)).stderr, /give one key, once/);
  // A file with no final line break is one line as well.
  assert.match(run("--status-key-file", file("no-newline", KEY)).stderr, /run with sudo/);
});

// Intent: the review settled that setup's closing check rejects a well-formed
// answer that leaves out a job, not only a reader that does not answer.
const checkScript = fileURLToPath(new URL("../../deploy/status-answer-check.cjs", import.meta.url));
const job = (name: string, extra: object = {}) => ({ name, systemd: "ok", timer: { loaded: true }, record: "ok", ...extra });
const whole = () => ({ statusDirectory: "ok", jobs: [job("newsletters"), job("videos"), job("repairs"), job("briefings"), job("updater", { release: { commit: "abc" } })] });
const verdictOf = (answer: unknown) => {
  const reply = { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: JSON.stringify(answer) }] } };
  return spawnSync("node", [checkScript], { encoding: "utf8", input: `${JSON.stringify(reply)}\n` }).stdout.trim();
};

test("setup's closing check accepts a whole answer and names what a well-formed one lacks", () => {
  assert.equal(verdictOf(whole()), "ok");
  const noVideos = { ...whole(), jobs: whole().jobs.filter((j) => j.name !== "videos") };
  assert.match(verdictOf(noVideos), /does not hold videos once/);
  assert.match(verdictOf({ ...whole(), jobs: [] }), /does not hold newsletters once.*videos.*repairs.*updater/);
  assert.match(verdictOf({ ...whole(), jobs: [...whole().jobs, job("videos")] }), /does not hold videos once/);
  assert.match(verdictOf({ statusDirectory: "ok" }), /no jobs/);
  assert.match(verdictOf({ ...whole(), jobs: [job("newsletters", { record: "unreadable" }), job("videos"), job("repairs"), job("briefings"), job("updater", { release: { commit: "a" } })] }), /newsletters record is not whole/);
  assert.match(spawnSync("node", [checkScript], { encoding: "utf8", input: "" }).stdout, /no answer to the question/);
});

test("--keep-settings goes with no trial", () => {
  const { status, stderr } = spawnSync("bash", [script, "--keep-settings", "--trial"], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(status, 1);
  assert.match(stderr, /--keep-settings asks nothing/);
});
