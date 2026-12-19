import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Intent: TUBE-44 guard-proof, "a refresh that rebuilds the guest image and TUBER_BUILD_BASE for each new main
// commit ... keep it off until publication": with the build route or publication off, the refresh touches nothing.

const script = new URL("../../deploy/base-refresh.sh", import.meta.url).pathname;
const run = (env: string) => {
  const etc = mkdtempSync(join(tmpdir(), "refresh-"));
  writeFileSync(join(etc, "tuber.env"), env);
  return spawnSync("bash", [script], { env: { PATH: process.env.PATH, TUBER_ETC: etc }, encoding: "utf8" });
};

test("the base refresh does nothing while publication or the build route is off", () => {
  for (const env of ["", "TUBER_BUILD=on\n", "TUBER_PUBLISH=confirm-diff\n", "TUBER_BUILD=pilot\nTUBER_PUBLISH=confirm-diff\n", "TUBER_BUILD=on\nTUBER_PUBLISH=on\n"]) {
    const done = run(env);
    assert.equal(done.status, 0, env);
    assert.match(done.stdout, /nothing to do/, env);
  }
});

test("with the build route on and publication confirm-diff the refresh is only for root", () => {
  const done = run("TUBER_BUILD=on\nTUBER_PUBLISH=confirm-diff\nTUBER_BUILD_BASE=" + "a".repeat(40) + "\n");
  if (process.getuid?.() === 0) return;
  assert.equal(done.status, 2);
  assert.match(done.stderr, /run as root/);
});
