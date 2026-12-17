import { extractUrls } from "../links.js";
import { runTransform, SandboxError, toScript } from "./sandbox.js";
import { LINES, LIST, type Manifest } from "./schema.js";

// Runs an installed skill. Every step is one of a fixed set of pure operations
// on text or lists, or the skill's own transform in the sandbox. Nothing here
// reaches the library, a model, the network or the file system, and the result is
// a list of lines for the owner to read; the one effect a skill has is that preview.

export interface Skill {
  manifest: Manifest;
  // The transform's JavaScript, its types stripped, when the skill has one.
  script?: string;
}

export type SkillErrorCode = "input-too-long" | "invalid-output" | "timeout" | "failed";

export class SkillError extends Error {
  constructor(
    readonly code: SkillErrorCode,
    message: string,
  ) {
    super(message);
  }
}

type Value = string | string[];

export async function runSkill(skill: Skill, text: string): Promise<string[]> {
  const { manifest } = skill;
  if (text.length > manifest.input.maxChars) {
    throw new SkillError("input-too-long", `${manifest.slug} reads at most ${manifest.input.maxChars} characters; this is ${text.length}.`);
  }
  let value: Value = text;
  for (const [index, step] of manifest.steps.entries()) {
    const label = `step ${index + 1} (${step.op})`;
    switch (step.op) {
      case "extract-links":
        value = extractUrls(text);
        break;
      case "split-lines":
        value = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        break;
      case "unique":
        value = [...new Set(list(value))];
        break;
      case "take":
        value = list(value).slice(0, step.count);
        break;
      case "number":
        value = list(value).map((item, at) => `${at + 1}. ${item}`);
        break;
      case "transform":
        value = await transform(skill, value, label);
        break;
    }
    const checked = LIST.safeParse(value);
    if (!checked.success) throw new SkillError("invalid-output", `${label} gave more than the limits allow.`);
  }
  const lines = LINES.safeParse(value);
  if (!lines.success) {
    throw new SkillError("invalid-output", `${manifest.slug} gave output that is not a short list of plain lines, so nothing is shown.`);
  }
  return lines.data;
}

function list(value: Value): string[] {
  return Array.isArray(value) ? value : [value];
}

async function transform(skill: Skill, value: Value, label: string): Promise<Value> {
  if (skill.script === undefined) throw new SkillError("failed", `${label} has no transform to run.`);
  let output: unknown;
  try {
    output = await runTransform(skill.script, value);
  } catch (err) {
    if (err instanceof SandboxError) throw new SkillError(err.code === "output-too-large" ? "invalid-output" : err.code, `${label}: ${err.message}.`);
    throw err;
  }
  const checked = LIST.safeParse(output);
  if (!checked.success) throw new SkillError("invalid-output", `${label} did not give a list of text, so nothing is shown.`);
  return checked.data;
}

// What the owner is sent. A skill's words are shown as typed: the one thing the
// chat turns into formatting is [text](link), which is broken so that a skill
// cannot dress up a link.
export function formatPreview(skill: Skill, lines: string[]): string {
  const body = lines.map((line) => line.replace(/\]\(/g, "] (")).join("\n");
  return `${skill.manifest.title} (preview, nothing saved)\n${body || "Nothing to show."}`;
}
