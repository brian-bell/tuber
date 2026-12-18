import { createHash } from "node:crypto";
import { z } from "zod";
import { describeIssues, EXAMPLES, MANIFEST } from "../skills/schema.js";

// What Claude may hand back: the files of one new skill, and nothing else. A
// file is named by one of three fixed names, never by a path, so no edit can
// reach outside src/skills/generated/<slug>/. Anything past this shape is
// refused here, before the files go to the offline check.

export const SKILL_FILES = ["manifest.json", "transform.ts", "examples.json"] as const;
export type SkillFile = (typeof SKILL_FILES)[number];

const FILE_BYTES = 64 * 1024;
export const TOTAL_BYTES = 128 * 1024;

export const EDITS = z.strictObject({
  slug: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
  files: z
    .array(z.strictObject({ path: z.enum(SKILL_FILES), content: z.string().min(1) }))
    .min(2)
    .max(SKILL_FILES.length),
});
export type Edits = z.infer<typeof EDITS>;

// The JSON Schema Claude Code is asked to answer in. The checks below still
// run: what comes back is data from a model, not a promise.
export const EDITS_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["slug", "files"],
  properties: {
    slug: { type: "string", pattern: "^[a-z][a-z0-9-]{1,39}$" },
    files: {
      type: "array",
      minItems: 2,
      maxItems: SKILL_FILES.length,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "content"],
        properties: { path: { enum: [...SKILL_FILES] }, content: { type: "string", maxLength: FILE_BYTES } },
      },
    },
  },
} as const;

// Shapes of credentials; a skill has no use for one, and a patch is made public.
const SECRET_SHAPES = [
  /sk-ant-[A-Za-z0-9_-]{8,}/,
  /\bsk-[A-Za-z0-9]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

export function hasSecretShape(text: string): boolean {
  return SECRET_SHAPES.some((shape) => shape.test(text));
}

// Any control character other than line break, tab and carriage return, which
// would let a diff hide or rewrite what a reviewer reads.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;

export type Parsed = { ok: true; edits: Edits } | { ok: false; reason: string };

// existing: the slugs already in the release, which a build never replaces.
export function parseEdits(value: unknown, existing: ReadonlySet<string>): Parsed {
  const shaped = EDITS.safeParse(value);
  if (!shaped.success) return { ok: false, reason: `the answer is not the file set asked for: ${describeIssues(shaped.error)}` };
  const { slug } = shaped.data;
  if (existing.has(slug)) return { ok: false, reason: `a skill named ${slug} already exists; a build only adds a new skill, so choose another slug` };

  const files = new Map<SkillFile, string>();
  let total = 0;
  for (const file of shaped.data.files) {
    if (files.has(file.path)) return { ok: false, reason: `${file.path} is given twice` };
    // Line endings are the repository's: one kind, and a final break.
    const unified = file.content.replace(/\r\n?/g, "\n");
    // Not a regular expression: /\n*$/ takes quadratic time on a long run of line breaks.
    let end = unified.length;
    while (end > 0 && unified[end - 1] === "\n") end -= 1;
    const content = `${unified.slice(0, end)}\n`;
    const bytes = Buffer.byteLength(content);
    if (bytes > FILE_BYTES) return { ok: false, reason: `${file.path} is larger than ${FILE_BYTES} bytes` };
    if (CONTROL.test(content) || content.includes("\ufffd")) return { ok: false, reason: `${file.path} holds a control or invalid character` };
    if (hasSecretShape(content)) return { ok: false, reason: `${file.path} holds something shaped like a credential` };
    total += bytes;
    files.set(file.path, content);
  }
  if (total > TOTAL_BYTES) return { ok: false, reason: "the files are larger than 128 KiB together" };

  const manifestText = files.get("manifest.json");
  const examplesText = files.get("examples.json");
  if (manifestText === undefined || examplesText === undefined) return { ok: false, reason: "a skill needs manifest.json and examples.json" };

  let manifestJson: unknown;
  let examplesJson: unknown;
  try {
    manifestJson = JSON.parse(manifestText);
    examplesJson = JSON.parse(examplesText);
  } catch {
    return { ok: false, reason: "manifest.json and examples.json must be JSON" };
  }
  const manifest = MANIFEST.safeParse(manifestJson);
  if (!manifest.success) return { ok: false, reason: `manifest.json: ${describeIssues(manifest.error)}` };
  if (manifest.data.slug !== slug) return { ok: false, reason: `the manifest's slug ${manifest.data.slug} is not ${slug}` };
  const examples = EXAMPLES.safeParse(examplesJson);
  if (!examples.success) return { ok: false, reason: `examples.json: ${describeIssues(examples.error)}` };

  const transform = files.get("transform.ts");
  if (manifest.data.transform && transform === undefined) return { ok: false, reason: "the manifest names transform.ts, which was not given" };
  if (!manifest.data.transform && transform !== undefined) return { ok: false, reason: "transform.ts was given but the manifest has no transform step" };

  // The hash is computed here: a model cannot count a file's hash, and the loader
  // runs only the file whose hash the manifest names.
  if (manifest.data.transform && transform !== undefined) {
    manifest.data.transform.sha256 = createHash("sha256").update(transform).digest("hex");
  }
  files.set("manifest.json", `${JSON.stringify(manifest.data, null, 2)}\n`);

  return {
    ok: true,
    edits: { slug, files: SKILL_FILES.flatMap((path) => (files.has(path) ? [{ path, content: files.get(path)! }] : [])) },
  };
}

export function skillPath(slug: string, file: SkillFile): string {
  return `src/skills/generated/${slug}/${file}`;
}

// A git patch that adds the files, which `git apply` takes on a clean checkout.
// Every file is new, regular (mode 100644) and text, so the patch holds no link,
// binary or executable bit by construction.
export function renderPatch(edits: Edits): string {
  return edits.files
    .map((file) => {
      const path = skillPath(edits.slug, file.path);
      const lines = file.content.replace(/\n$/, "").split("\n");
      return [
        `diff --git a/${path} b/${path}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${path}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((line) => `+${line}`),
        "",
      ].join("\n");
    })
    .join("");
}

export function patchDigest(patch: string): string {
  return createHash("sha256").update(patch).digest("hex");
}
