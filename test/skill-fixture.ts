import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseEdits, renderPatch, type Edits } from "../src/build/edits.js";

// One valid new skill, as a build would write it, for the publisher's tests.
export const MANIFEST = {
  schema: 1,
  slug: "first-links",
  version: "1.0.0",
  title: "First links",
  description: "Lists the first three distinct links in your text. Saves nothing.",
  effect: "preview",
  input: { maxChars: 20000 },
  steps: [{ op: "extract-links" }, { op: "unique" }, { op: "take", count: 3 }, { op: "number" }],
  examples: "examples.json",
};
export const EXAMPLES = { examples: [{ name: "lists", input: "https://a.com/1", output: ["1. https://a.com/1"] }] };

export function goodEdits(): Edits {
  const parsed = parseEdits(
    { slug: "first-links", files: [{ path: "manifest.json", content: JSON.stringify(MANIFEST) }, { path: "examples.json", content: JSON.stringify(EXAMPLES) }] },
    new Set(),
  );
  assert.equal(parsed.ok, true);
  return (parsed as { edits: Edits }).edits;
}

export const goodPatch = () => renderPatch(goodEdits());


// A skill with a transform, as the installed host-summary one is, under another name.
export function transformEdits(): Edits {
  const folder = new URL("../../src/skills/generated/host-summary/", import.meta.url);
  const text = (name: string) => readFileSync(new URL(name, folder), "utf8");
  const manifest = JSON.parse(text("manifest.json"));
  manifest.slug = "host-count";
  const parsed = parseEdits(
    {
      slug: "host-count",
      files: [
        { path: "manifest.json", content: JSON.stringify(manifest) },
        { path: "transform.ts", content: text("transform.ts") },
        { path: "examples.json", content: text("examples.json") },
      ],
    },
    new Set(),
  );
  assert.equal(parsed.ok, true);
  return (parsed as { edits: Edits }).edits;
}
