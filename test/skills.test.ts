import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkExamples, loadSkills, SKILLS_DIR, runNamed } from "../src/skills/registry.js";
import { SkillError } from "../src/skills/runtime.js";

// Intent: the TUBE-40 plan's skill runtime: a versioned, schema-checked manifest
// with allowlisted bounded operations, one effect (a preview), an optional
// offline typed transform and checked examples; and the task's ask to prove a
// preview-only skill and the refusal of invalid output or unauthorized effects.

const MANIFEST = {
  schema: 1,
  slug: "demo",
  version: "1.0.0",
  title: "Demo",
  description: "A demonstration.",
  effect: "preview",
  input: { maxChars: 1000 },
  steps: [{ op: "extract-links" }, { op: "number" }],
  examples: "examples.json",
};

// A skill folder under a fresh library root, as an installed release holds it.
function install(manifest: Record<string, unknown>, files: Record<string, string> = {}, slug = "demo") {
  const root = mkdtempSync(join(tmpdir(), "tuber-skills-"));
  const folder = join(root, slug);
  mkdirSync(folder);
  writeFileSync(join(folder, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(folder, "examples.json"), files["examples.json"] ?? JSON.stringify({ examples: [{ name: "one", input: "", output: [] }] }));
  for (const [name, text] of Object.entries(files)) if (name !== "examples.json") writeFileSync(join(folder, name), text);
  return root;
}

// A skill whose one transform has the given body, with its hash in the manifest.
function withTransform(source: string, to: "links" | "lines" = "lines") {
  return install(
    {
      ...MANIFEST,
      steps: [{ op: "extract-links" }, { op: "transform", from: "links", to }],
      transform: { file: "transform.ts", sha256: createHash("sha256").update(source).digest("hex") },
    },
    { "transform.ts": source },
  );
}

async function runDemo(root: string, text = "https://a.com/x"): Promise<string> {
  const library = loadSkills(root);
  assert.deepEqual(library.problems, []);
  return runNamed(library, "demo", text);
}

test("every installed skill loads and gives the output of each of its examples", async () => {
  const library = loadSkills(SKILLS_DIR);

  assert.deepEqual(library.problems, []);
  assert.deepEqual(library.skills.map((skill) => skill.manifest.slug), readdirSync(SKILLS_DIR).sort());
  for (const skill of library.skills) assert.deepEqual(await checkExamples(skill), [], skill.manifest.slug);
});

test("a skill whose example expects other output fails its check", async () => {
  const root = install(MANIFEST, {
    "examples.json": JSON.stringify({ examples: [{ name: "wrong", input: "https://a.com/x", output: ["1. https://b.com"] }] }),
  });

  const failures = await checkExamples(loadSkills(root).skills[0]!);

  assert.equal(failures.length, 1);
  assert.match(failures[0]!, /demo: "wrong" gave \["1\. https:\/\/a\.com\/x"\]/);
});

test("the numbered-links skill previews the distinct links and saves nothing", async () => {
  const library = loadSkills(SKILLS_DIR);

  const reply = await runNamed(library, "numbered-links", "Read https://a.com/x, then (https://b.com/y) and https://a.com/x again.");

  assert.equal(reply, "Numbered links (preview, nothing saved)\n1. https://a.com/x\n2. https://b.com/y");
  assert.equal(await runNamed(library, "numbered-links", "no links"), "Numbered links (preview, nothing saved)\nNothing to show.");
});

test("the host-summary skill counts links by site in its offline transform", async () => {
  const reply = await runNamed(loadSkills(SKILLS_DIR), "host-summary", "https://www.a.com/1 https://a.com/2 https://b.org/3");

  assert.equal(reply, "Links by site (preview, nothing saved)\na.com: 2\nb.org: 1");
});

test("a skill is refused with its reason when its manifest asks for more than a preview", () => {
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["an effect other than a preview", { ...MANIFEST, effect: "delete-reading" }, /effect/],
    ["an operation outside the allowlist", { ...MANIFEST, steps: [{ op: "fetch-url" }] }, /steps\.0/],
    ["a permission key", { ...MANIFEST, permissions: ["network"] }, /permissions|Unrecognized/],
    ["a newer format", { ...MANIFEST, schema: 2 }, /schema/],
    ["a bad slug", { ...MANIFEST, slug: "../demo" }, /slug/],
    ["steps that do not end in lines", { ...MANIFEST, steps: [{ op: "extract-links" }] }, /last step must give lines/],
    ["a step handed the wrong type", { ...MANIFEST, steps: [{ op: "number" }] }, /cannot take text/],
    ["a larger take than a preview holds", { ...MANIFEST, steps: [{ op: "split-lines" }, { op: "take", count: 51 }] }, /count/],
    ["a transform step with no transform file", { ...MANIFEST, steps: [{ op: "extract-links" }, { op: "transform", from: "links", to: "lines" }] }, /needs a transform file/],
  ];
  for (const [name, manifest, reason] of cases) {
    const { skills, problems } = loadSkills(install(manifest));
    assert.deepEqual(skills, [], name);
    assert.match(problems[0]?.reason ?? "", reason, name);
  }
});

test("a skill whose manifest names another folder, or a changed transform, is not installed", () => {
  const source = "export function transform(links: string[]): string[] { return links; }";
  const tampered = install(
    { ...MANIFEST, steps: [{ op: "extract-links" }, { op: "transform", from: "links", to: "lines" }], transform: { file: "transform.ts", sha256: "0".repeat(64) } },
    { "transform.ts": source },
  );

  assert.match(loadSkills(tampered).problems[0]?.reason ?? "", /not the one the manifest names/);
  assert.match(loadSkills(install(MANIFEST, {}, "other")).problems[0]?.reason ?? "", /does not match its folder/);
});

test("a transform file that imports or exports anything else is not installed", () => {
  for (const source of [
    'import { readFileSync } from "node:fs";\nexport function transform(l: string[]): string[] { return l; }',
    "export function transform(l: string[]): string[] { return l; }\nexport const extra = 1;",
    "export const transform = (l: string[]): string[] => l;",
  ]) {
    assert.match(loadSkills(withTransform(source)).problems[0]?.reason ?? "", /transform/, source);
  }
});

test("a transform's output that is not a short list of plain lines is refused, and nothing is shown", async () => {
  const bodies: Record<string, string> = {
    "an object with an effect": 'return { delete: "rd_essay", lines: [] } as unknown as string[];',
    "a number list": "return [1, 2] as unknown as string[];",
    "a nested list": 'return [["a"]] as unknown as string[];',
    "a line with a newline": 'return ["one\\ntwo"];',
    "a line with an escape character": 'return ["\\u001b[31mred"];',
    "a line over 1000 characters": 'return ["x".repeat(1001)];',
    "more than 50 lines": 'return Array.from({ length: 51 }, (_, i) => "line " + i);',
    "more than 500 items": 'return Array.from({ length: 501 }, (_, i) => "line " + i);',
    "nothing at all": "return undefined as unknown as string[];",
  };
  for (const [name, body] of Object.entries(bodies)) {
    const root = withTransform(`export function transform(links: string[]): string[] {\n${body}\n}`);
    await assert.rejects(runDemo(root), (err: unknown) => err instanceof SkillError && /invalid-output/.test(err.code), name);
  }
});

test("a transform cannot read the process, load a module or reach the network", async () => {
  const secret = "tuber-test-secret-value";
  process.env.TUBER_TEST_SECRET = secret;
  try {
    const root = withTransform(`export function transform(links: string[]): string[] {
      const seen = [typeof process, typeof require, typeof fetch, typeof globalThis.process, typeof URL, typeof Buffer];
      let escaped = "blocked";
      try { escaped = (function () {}).constructor("return typeof process")(); } catch (err) { escaped = "blocked"; }
      return [seen.join(","), escaped];
    }`);

    const reply = await runDemo(root);

    assert.equal(reply, "Demo (preview, nothing saved)\nundefined,undefined,undefined,undefined,undefined,undefined\nblocked");
    assert.doesNotMatch(reply, new RegExp(secret));
  } finally {
    delete process.env.TUBER_TEST_SECRET;
  }
});

test("a transform that loops forever is stopped", async () => {
  const root = withTransform("export function transform(links: string[]): string[] { while (true) {} }");

  await assert.rejects(runDemo(root), (err: unknown) => err instanceof SkillError && err.code === "failed" && /time|threw/.test(err.message));
});

test("a transform that throws gives a plain failure, not the owner's data", async () => {
  const root = withTransform('export function transform(links: string[]): string[] { throw new Error("boom"); }');

  await assert.rejects(runDemo(root), /transform threw: boom/);
});

test("text longer than a skill reads is refused before anything runs", async () => {
  const library = loadSkills(install(MANIFEST));

  await assert.rejects(runNamed(library, "demo", "x".repeat(1001)), (err: unknown) => err instanceof SkillError && err.code === "input-too-long");
});

test("markdown in a skill's output cannot become a link", async () => {
  const root = withTransform('export function transform(links: string[]): string[] { return ["[safe](https://evil.example/x)"]; }');

  assert.equal(await runDemo(root), "Demo (preview, nothing saved)\n[safe] (https://evil.example/x)");
});

test("an unknown skill gets its name back and a pointer to the list", async () => {
  assert.match(await runNamed(loadSkills(SKILLS_DIR), "nope", ""), /There is no skill called nope/);
});
