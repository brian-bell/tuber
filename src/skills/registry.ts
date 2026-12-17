import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatPreview, runSkill, type Skill } from "./runtime.js";
import { describeIssues, EXAMPLES, MANIFEST, type Examples } from "./schema.js";
import { toScript } from "./sandbox.js";

// The skills shipped in the installed release: nothing registers itself while
// Tuber runs, so a skill exists only after a reviewed version carrying it is
// installed. A release is a full checkout, so the folder sits beside dist.
export const SKILLS_DIR = fileURLToPath(new URL("../../../src/skills/generated/", import.meta.url));

const MAX_FILE_BYTES = 64 * 1024;

export interface InstalledSkill extends Skill {
  examples: Examples["examples"];
}

export interface Library {
  skills: InstalledSkill[];
  // A skill that did not load, with why; the others still run.
  problems: { folder: string; reason: string }[];
}

function readBounded(path: string): string {
  if (statSync(path).size > MAX_FILE_BYTES) throw new Error(`${path.split("/").pop()} is larger than ${MAX_FILE_BYTES} bytes`);
  return readFileSync(path, "utf8");
}

export function loadSkill(folder: string, slug: string): InstalledSkill {
  const parsed = MANIFEST.safeParse(JSON.parse(readBounded(join(folder, "manifest.json"))));
  if (!parsed.success) throw new Error(describeIssues(parsed.error));
  const manifest = parsed.data;
  if (manifest.slug !== slug) throw new Error(`the manifest's slug ${manifest.slug} does not match its folder`);

  const examples = EXAMPLES.safeParse(JSON.parse(readBounded(join(folder, manifest.examples))));
  if (!examples.success) throw new Error(`examples: ${describeIssues(examples.error)}`);

  const skill: InstalledSkill = { manifest, examples: examples.data.examples };
  if (manifest.transform) {
    const source = readBounded(join(folder, manifest.transform.file));
    const hash = createHash("sha256").update(source).digest("hex");
    if (hash !== manifest.transform.sha256) throw new Error("the transform file is not the one the manifest names");
    skill.script = toScript(stripTypeScriptTypes(source));
  }
  return skill;
}

export function loadSkills(root: string = SKILLS_DIR): Library {
  const library: Library = { skills: [], problems: [] };
  let folders: string[];
  try {
    folders = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    return library;
  }
  for (const folder of folders) {
    try {
      library.skills.push(loadSkill(join(root, folder), folder));
    } catch (err) {
      library.problems.push({ folder, reason: err instanceof Error ? err.message.slice(0, 300) : "unreadable" });
    }
  }
  return library;
}

// Every example of a skill, run as the owner's /skill run would. Empty when all pass.
export async function checkExamples(skill: InstalledSkill): Promise<string[]> {
  const failures: string[] = [];
  for (const example of skill.examples) {
    try {
      const lines = await runSkill(skill, example.input);
      if (JSON.stringify(lines) !== JSON.stringify(example.output)) {
        failures.push(`${skill.manifest.slug}: "${example.name}" gave ${JSON.stringify(lines)}`);
      }
    } catch (err) {
      failures.push(`${skill.manifest.slug}: "${example.name}" failed: ${err instanceof Error ? err.message : "unknown"}`);
    }
  }
  return failures;
}

export function listSkills(library: Library): string {
  const lines = library.skills.map((skill) => `${skill.manifest.slug} ${skill.manifest.version}: ${skill.manifest.description}`);
  for (const problem of library.problems) lines.push(`${problem.folder}: not available (${problem.reason})`);
  return lines.length ? `Skills (run one with /skill run <name> <text>):\n${lines.join("\n")}` : "No skills are installed.";
}

export async function runNamed(library: Library, slug: string, text: string): Promise<string> {
  const skill = library.skills.find((candidate) => candidate.manifest.slug === slug);
  if (!skill) {
    const broken = library.problems.find((problem) => problem.folder === slug);
    return broken ? `${slug} is not available: ${broken.reason}` : `There is no skill called ${slug}. /skill list shows what is installed.`;
  }
  return formatPreview(skill, await runSkill(skill, text));
}
