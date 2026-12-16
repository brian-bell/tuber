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
