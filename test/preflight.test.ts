import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Intent: the review of the status reader's setup settled that a reused
// tuber-status account and home are judged before anything is installed: a file
// of root's that another account can write, or that the reader cannot read, is
// refused; a kept key is compared by its exact bytes; and the account's groups
// are checked there too. The script's own check runs here as an ordinary user
// standing in for root, with stand-ins for id, getent and passwd.

const deploy = fileURLToPath(new URL("../../deploy/", import.meta.url));
const root = fileURLToPath(new URL("../../", import.meta.url));
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILCWE+GN+wk6PhOD2JqO4+YPVQ2pgEjcqIPpAzYwGifU";

function scene(t: { after: (fn: () => void) => void }, groups = "tuber-status") {
  const dir = mkdtempSync(join(tmpdir(), "tuber-preflight-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const home = join(dir, "home");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  chmodSync(home, 0o755);
  chmodSync(join(home, ".ssh"), 0o755);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("id", `case "$1" in -nG) echo "${groups}" ;; *) exit 0 ;; esac`);
  stub("getent", `echo "tuber-status:x:999:999::$STATUS_HOME:/bin/sh"`);
  stub("passwd", `echo "tuber-status L 2026-12-17 0 99999 7 -1"`);
  const line = spawnSync("bash", [join(deploy, "status-line.sh"), KEY], { encoding: "utf8" }).stdout;
  const write = (path: string, content: string | Buffer, mode: number) => {
    writeFileSync(path, content);
    chmodSync(path, mode);
  };
  const run = () => {
    const { status, stderr } = spawnSync(
      "bash",
      ["-c", `die() { echo "setup: $*" >&2; exit 1; }; . "${deploy}status-preflight.sh"; status_preflight`],
      { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, STATUS_HOME: home, HERE: root } },
    );
    return { status, stderr };
  };
  return { home, line, write, run, keys: join(home, ".ssh", "authorized_keys"), marker: join(home, "updater-failed.json") };
}

test("a home with a managed key and a marker passes, and so does one with nothing in it", (t) => {
  const s = scene(t);
  assert.equal(s.run().status, 0);
  s.write(s.keys, s.line, 0o644);
  s.write(s.marker, '{"commit":"abc","at":"2026-12-17T08:50:00Z"}\n', 0o644);
  assert.deepEqual(s.run(), { status: 0, stderr: "" });
});

test("a key file or marker that another account can write, or the reader cannot read, is refused", (t) => {
  const s = scene(t);
  for (const [file, content] of [[s.keys, s.line], [s.marker, "{}\n"]] as const) {
    for (const mode of [0o664, 0o646, 0o666, 0o600, 0o640]) {
      s.write(file, content, mode);
      const { status, stderr } = s.run();
      assert.equal(status, 1, `${file} ${mode.toString(8)}`);
      assert.match(stderr, /only root can write and the reader can read/);
    }
    s.write(file, content, 0o644);
    assert.equal(s.run().status, 0, file);
    rmSync(file);
  }
});

test("a kept key is compared by its exact bytes, so a null byte the shell would drop is refused", (t) => {
  const s = scene(t);
  const withNull = Buffer.concat([Buffer.from(s.line.trimEnd()), Buffer.from([0]), Buffer.from("\n")]);
  s.write(s.keys, withNull, 0o644);
  const { status, stderr } = s.run();
  assert.equal(status, 1);
  assert.match(stderr, /is not the key line this script writes/);
  s.write(s.keys, s.line.replace("tuber-sweeps", "tuber-sweeps "), 0o644);
  assert.equal(s.run().status, 1);
  s.write(s.keys, s.line, 0o644);
  assert.equal(s.run().status, 0);
});

test("a reused account that belongs to another group is refused before anything is installed", (t) => {
  const s = scene(t, "tuber-status docker");
  const { status, stderr } = s.run();
  assert.equal(status, 1);
  assert.match(stderr, /belongs to other groups/);
  assert.equal(scene(t).run().status, 0);
});

test("a link where the key file or marker belongs is refused even when its target would pass", (t) => {
  const s = scene(t);
  s.write(join(s.home, "..", "target-key"), s.line, 0o644);
  s.write(join(s.home, "..", "target-marker"), "{}\n", 0o644);
  for (const [link, target] of [[s.keys, "target-key"], [s.marker, "target-marker"]] as const) {
    symlinkSync(join(s.home, "..", target), link);
    assert.equal(s.run().status, 1, link);
    rmSync(link);
  }
});
