import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { renderPatch, type Edits } from "../src/build/edits.js";
import { readPatch } from "../src/publish/patch.js";
import { goodEdits, goodPatch, MANIFEST, EXAMPLES } from "./skill-fixture.js";
import { checkPermit, mintPermit, PERMIT_TTL_MS } from "../src/publish/permit.js";

// Intent: TUBE-40 part 3's "checked immutable patch, independent permit check":
// the publisher accepts only the exact canonical patch a build writes for one new
// skill, and only on a permit of Tuber's making for that patch.

test("the patch a build writes is read back to the same files and digest", () => {
  const patch = goodPatch();
  const read = readPatch(patch);
  assert.equal(read.ok, true);
  assert.deepEqual((read as { edits: Edits }).edits, goodEdits());
  assert.equal((read as { digest: string }).digest, createHash("sha256").update(patch).digest("hex"));
});

test("a patch outside the shape of one new skill is refused, each for its own reason", () => {
  const patch = goodPatch();
  const manifestPath = "src/skills/generated/first-links/manifest.json";
  const cases: [string, string, RegExp][] = [
    ["a path in core code", patch.replaceAll("src/skills/generated/first-links/examples.json", "src/bot.ts"), /not the start of a new skill file/],
    ["a path outside the skill folder", patch.replaceAll("src/skills/generated/first-links/examples.json", "src/skills/generated/first-links/../../../bot.ts"), /not the start of a new skill file/],
    ["a CI workflow", patch.replaceAll("src/skills/generated/first-links/examples.json", ".github/workflows/ci.yml"), /not the start of a new skill file/],
    ["a second skill folder", patch.replaceAll("src/skills/generated/first-links/examples.json", "src/skills/generated/other-skill/examples.json"), /more than one skill folder/],
    ["a symlink mode", patch.replace("new file mode 100644", "new file mode 120000"), /expected "new file mode 100644"/],
    ["an executable bit", patch.replace("new file mode 100644", "new file mode 100755"), /expected "new file mode 100644"/],
    ["a deletion of an existing file", patch.replace("--- /dev/null", `--- a/${manifestPath}`), /expected "--- \/dev\/null"/],
    ["a line that is not an added line", patch.replace("\n+{", "\n {"), /not an added line/],
    ["a hunk that claims more lines", patch.replace(/@@ -0,0 \+1,(\d+) @@/, (_all, n) => `@@ -0,0 +1,${Number(n) + 5} @@`), /not an added line/],
    ["trailing text after the files", `${patch}extra\n`, /not the start of a new skill file/],
    ["a missing final line break", patch.slice(0, -1), /no final line break/],
    ["an empty patch", "\n", /not the start of a new skill file/],
    ["a credential-shaped string", patch.replace('"First links"', '"ghp_abcdefghijklmnopqrstuvwxyz0123456789"'), /credential/],
    ["a bidirectional control character", patch.replace("First links", "First\u202elinks"), /control or invalid character/],
  ];
  for (const [name, bad, reason] of cases) {
    const read = readPatch(bad);
    assert.equal(read.ok, false, name);
    assert.match((read as { reason: string }).reason, reason, name);
  }
});

test("a patch whose files are valid but not canonically written is refused", () => {
  // The manifest's own spacing differs from what a build writes.
  const manifestPath = "src/skills/generated/first-links/manifest.json";
  const lines = goodPatch().split("\n");
  const at = lines.indexOf(`+++ b/${manifestPath}`) + 2;
  const compact = JSON.stringify(JSON.parse(lines.slice(at, at + lines.slice(at).findIndex((l) => l.startsWith("diff ") || l === "")).map((l) => l.slice(1)).join("\n")));
  const count = lines.slice(at).findIndex((l) => l.startsWith("diff ") || l === "");
  lines.splice(at, count, `+${compact}`);
  lines[at - 1] = "@@ -0,0 +1,1 @@";
  const read = readPatch(lines.join("\n"));
  assert.equal(read.ok, false);
  assert.match((read as { reason: string }).reason, /canonical/);
});

test("a transform whose hash the manifest does not carry is refused", () => {
  const manifest = { ...MANIFEST, steps: [{ op: "transform", from: "text", to: "lines" }], transform: { file: "transform.ts", sha256: "0".repeat(64) } };
  const edits = {
    slug: "first-links",
    files: [
      { path: "manifest.json" as const, content: `${JSON.stringify(manifest, null, 2)}\n` },
      { path: "transform.ts" as const, content: "export default (text: string) => text.split('\\n');\n" },
      { path: "examples.json" as const, content: `${JSON.stringify(EXAMPLES)}\n` },
    ],
  };
  // The build would rewrite the hash; a patch that carries a wrong one is not canonical.
  const read = readPatch(renderPatch(edits));
  assert.equal(read.ok, false);
  assert.match((read as { reason: string }).reason, /canonical/);
});

const KEY = "k".repeat(40);
const fields = (digest: string) => ({ job: "bj_0123456789ab", digest, base: "a".repeat(40), slug: "first-links", repo: "brian-bell/tuber", owner: 1 });

test("a permit made with Tuber's key for this patch and repository is accepted until it expires", () => {
  const digest = "d".repeat(64);
  const token = mintPermit(KEY, fields(digest), 1_000_000);
  const ok = checkPermit(KEY, token, { digest, repo: "brian-bell/tuber" }, 1_000_000 + PERMIT_TTL_MS - 1);
  assert.equal(ok.ok, true);
  assert.deepEqual(
    [digest, "a".repeat(40)],
    [(ok as { permit: { digest: string } }).permit.digest, (ok as { permit: { base: string } }).permit.base],
  );
});

test("a forged, expired, altered or mismatched permit is refused", () => {
  const digest = "d".repeat(64);
  const token = mintPermit(KEY, fields(digest), 1_000_000);
  const expect = { digest, repo: "brian-bell/tuber" };
  const refused = (token: string, want = expect, key = KEY, now = 1_000_000) => (checkPermit(key, token, want, now) as { reason: string }).reason;

  assert.match(refused(token, expect, "x".repeat(40)), /not signed by Tuber/);
  assert.match(refused(token, expect, "short"), /no permit key/);
  assert.match(refused(token, expect, KEY, 1_000_000 + PERMIT_TTL_MS), /expired/);
  assert.match(refused(token, expect, KEY, 1_000_000 - 120_000), /expired/);
  assert.match(refused(token, { ...expect, digest: "e".repeat(64) }), /different patch/);
  assert.match(refused(token, { ...expect, repo: "someone/else" }), /different repository/);
  const [body, tag] = token.split(".");
  const widened = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString()), expires: 9_999_999_999_999 })).toString("base64url");
  assert.match(refused(`${widened}.${tag}`), /not signed by Tuber/);
  assert.match(refused("garbage"), /malformed/);
  assert.match(refused(`${body}.${tag}.x`), /malformed/);
});
