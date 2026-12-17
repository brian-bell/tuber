import { createHash } from "node:crypto";
import { parseEdits, renderPatch, SKILL_FILES, skillPath, type Edits } from "../build/edits.js";

// The publisher's own reading of a checked patch. It never trusts the bot's
// parse: the bytes it was given must be exactly what renderPatch makes of a
// valid new skill, so no path, mode, hunk or line outside that shape can pass.

export type ReadPatch = { ok: true; edits: Edits; digest: string } | { ok: false; reason: string };

const HEADER = /^diff --git a\/(src\/skills\/generated\/([a-z][a-z0-9-]{1,39})\/(manifest\.json|transform\.ts|examples\.json)) b\/\1$/;
const HUNK = /^@@ -0,0 \+1,(\d+) @@$/;

export function patchSha256(patch: string): string {
  return createHash("sha256").update(patch).digest("hex");
}

export function readPatch(patch: string): ReadPatch {
  if (Buffer.byteLength(patch) > 256 * 1024) return { ok: false, reason: "the patch is too large" };
  if (!patch.endsWith("\n")) return { ok: false, reason: "the patch has no final line break" };
  const lines = patch.slice(0, -1).split("\n");
  const files: { path: (typeof SKILL_FILES)[number]; content: string }[] = [];
  let slug: string | undefined;
  let at = 0;
  while (at < lines.length) {
    const header = HEADER.exec(lines[at] ?? "");
    if (!header) return { ok: false, reason: `line ${at + 1} is not the start of a new skill file` };
    const path = header[1]!;
    if (slug !== undefined && slug !== header[2]) return { ok: false, reason: "the patch touches more than one skill folder" };
    slug = header[2]!;
    const name = header[3] as (typeof SKILL_FILES)[number];
    const fixed = ["new file mode 100644", "--- /dev/null", `+++ b/${path}`];
    for (const [i, want] of fixed.entries()) {
      if (lines[at + 1 + i] !== want) return { ok: false, reason: `${path}: expected "${want}"` };
    }
    const hunk = HUNK.exec(lines[at + 4] ?? "");
    if (!hunk) return { ok: false, reason: `${path}: expected a single hunk that adds the whole file` };
    const count = Number(hunk[1]);
    const body = lines.slice(at + 5, at + 5 + count);
    if (body.length !== count || count === 0) return { ok: false, reason: `${path}: the hunk is shorter than it says` };
    if (!body.every((line) => line.startsWith("+"))) return { ok: false, reason: `${path}: a line in the hunk is not an added line` };
    files.push({ path: name, content: `${body.map((line) => line.slice(1)).join("\n")}\n` });
    at += 5 + count;
  }
  if (slug === undefined) return { ok: false, reason: "the patch is empty" };

  // The same checks a build applies to Claude's answer, applied again here.
  const parsed = parseEdits({ slug, files }, new Set());
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  if (renderPatch(parsed.edits) !== patch) return { ok: false, reason: "the patch is not in the canonical form a build writes" };
  return { ok: true, edits: parsed.edits, digest: patchSha256(patch) };
}

export function expectedPaths(edits: Edits): string[] {
  return edits.files.map((file) => skillPath(edits.slug, file.path));
}
