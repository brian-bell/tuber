import assert from "node:assert/strict";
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

