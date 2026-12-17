import { z } from "zod";

// The skill format. A skill is a folder under src/skills/generated/<slug>/ with a
// manifest, its checked examples and, optionally, one TypeScript transform.
// Anything outside this schema is refused when the skill loads, so a skill can
// say only what a reviewer can read in one screen.

// Bounds on every value that moves between steps and on what is finally shown.
export const LIMITS = {
  inputChars: 20_000,
  items: 500,
  itemChars: 2_000,
  previewLines: 50,
  previewLineChars: 1_000,
  transformMs: 2_000,
  transformMemoryMb: 96,
  transformOutputBytes: 256 * 1024,
} as const;

// A value is text, a list of links or a list of preview lines. The type of the
// last step is what the owner is shown, so it must be lines.
export const VALUE_TYPES = ["text", "links", "lines"] as const;
export type ValueType = (typeof VALUE_TYPES)[number];
type ListType = "links" | "lines";

const list = z.enum(["links", "lines"]);

const STEP = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("extract-links") }),
  z.strictObject({ op: z.literal("split-lines") }),
  z.strictObject({ op: z.literal("hostnames") }),
  z.strictObject({ op: z.literal("unique") }),
  z.strictObject({ op: z.literal("take"), count: z.number().int().min(1).max(LIMITS.previewLines) }),
  z.strictObject({ op: z.literal("number") }),
  z.strictObject({ op: z.literal("transform"), from: z.enum(VALUE_TYPES), to: list }),
]);
export type Step = z.infer<typeof STEP>;

const SLUG = /^[a-z][a-z0-9-]{1,39}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export const MANIFEST = z
  .strictObject({
    // The version of this format; a manifest from a newer format is refused.
    schema: z.literal(1),
    slug: z.string().regex(SLUG),
    version: z.string().regex(SEMVER),
    title: z.string().min(1).max(60),
    description: z.string().min(1).max(200),
    // The only effect a skill can have is a preview shown to the owner.
    effect: z.literal("preview"),
    input: z.strictObject({ maxChars: z.number().int().min(1).max(LIMITS.inputChars) }),
    steps: z.array(STEP).min(1).max(8),
    // The transform file's hash, so a skill runs only the file that was reviewed.
    transform: z.strictObject({ file: z.literal("transform.ts"), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).optional(),
    examples: z.literal("examples.json"),
  })
  .superRefine((manifest, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    const transforms = manifest.steps.filter((step) => step.op === "transform").length;
    if (transforms > 1) issue("a skill has at most one transform step");
    if (transforms === 1 && !manifest.transform) issue("a transform step needs a transform file");
    if (transforms === 0 && manifest.transform) issue("a transform file needs a transform step");

    let type: ValueType = "text";
    for (const [index, step] of manifest.steps.entries()) {
      const next = nextType(type, step);
      if (!next) {
        issue(`step ${index + 1} (${step.op}) cannot take ${type}`);
        return;
      }
      type = next;
    }
    if (type !== "lines") issue(`the last step must give lines, not ${type}`);
  });
export type Manifest = z.infer<typeof MANIFEST>;

// The type a step gives when it is handed one of `type`, or null if it cannot take it.
export function nextType(type: ValueType, step: Step): ValueType | null {
  switch (step.op) {
    case "extract-links":
      return type === "text" ? "links" : null;
    case "split-lines":
      return type === "text" ? "lines" : null;
    case "hostnames":
      return type === "links" ? "lines" : null;
    case "unique":
    case "take":
      return type === "text" ? null : (type satisfies ListType);
    case "number":
      return type === "text" ? null : "lines";
    case "transform":
      return step.from === type ? step.to : null;
  }
}

export const EXAMPLES = z.strictObject({
  examples: z
    .array(z.strictObject({ name: z.string().min(1).max(80), input: z.string().max(LIMITS.inputChars), output: z.array(z.string()) }))
    .min(1)
    .max(10),
});
export type Examples = z.infer<typeof EXAMPLES>;

// Control characters could rewrite what the owner reads; markdown is escaped at
// display time.
export const LINES = z
  .array(z.string().max(LIMITS.previewLineChars).regex(/^[^\p{Cc}]*$/u))
  .max(LIMITS.previewLines);
export const LIST = z.array(z.string().max(LIMITS.itemChars)).max(LIMITS.items);

export function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.join(".") || "manifest"}: ${issue.message}`)
    .join("; ")
    .slice(0, 300);
}
