import { extractUrls } from "../links.js";
import { SandboxError, type Transform } from "./sandbox.js";
import { LINES, LIST, type Manifest } from "./schema.js";

// Runs an installed skill. Every step is one of a fixed set of pure operations
// on text or lists, or the skill's own transform in the sandbox. Nothing here
// reaches the library, a model, the network or the file system, and the result is
// a list of lines for the owner to read; the one effect a skill has is that preview.

export interface Skill {
  manifest: Manifest;
  // The transform file with its types stripped, when the skill has one.
  code?: string;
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

export async function runSkill(skill: Skill, text: string, run: Transform): Promise<string[]> {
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
      case "hostnames":
        value = hostnames(list(value));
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
        value = await transform(skill, value, label, run);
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

// The host of each link as the URL standard reads it: user names and ports are not
// part of it and an IPv6 address keeps its brackets. A link that is not a URL is
// left out.
function hostnames(links: string[]): string[] {
  return links.flatMap((link) => {
    try {
      return [new URL(link).hostname];
    } catch {
      return [];
    }
  });
}

function list(value: Value): string[] {
  return Array.isArray(value) ? value : [value];
}

async function transform(skill: Skill, value: Value, label: string, run: Transform): Promise<Value> {
  if (skill.code === undefined) throw new SkillError("failed", `${label} has no transform to run.`);
  let output: unknown;
  try {
    output = await run(skill.code, value);
  } catch (err) {
    if (err instanceof SandboxError) throw new SkillError(err.code === "output-too-large" ? "invalid-output" : err.code, `${label}: ${err.message}.`);
    throw err;
  }
  const checked = LIST.safeParse(output);
  if (!checked.success) throw new SkillError("invalid-output", `${label} did not give a list of text, so nothing is shown.`);
  return checked.data;
}

// What the owner is sent, as plain text: a skill's words reach the chat exactly as
// they are, so a title or line cannot dress up a link.
export function formatPreview(skill: Skill, lines: string[]): string {
  return `${skill.manifest.title} (preview, nothing saved)\n${lines.join("\n") || "Nothing to show."}`;
}
