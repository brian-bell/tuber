import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

// Intent: the parser fix removes the vulnerable domutils path from the production install.
// 4.1.0 is the first fixed release for GHSA-42h4-gpjh-8xhf and GHSA-67qx-9g9r-35qr.
test("the installed production tree has no domutils below the patched release", () => {
  const installed = JSON.parse(execFileSync("npm", ["query", "#domutils:not(:semver(>=4.1.0))", "--omit=dev"], {
    cwd: new URL("../../", import.meta.url),
    encoding: "utf8",
  })) as { version: string; location: string }[];

  assert.deepEqual(installed.map(({ version, location }) => `${location}@${version}`), []);
});
