import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptingServices, world } from "./finder-world.js";
import { compareQuestion } from "./live/compare.js";

// Intent: TUBE-188 review, "use a free fixture to show the check accepts a correct search result and rejects a mismatched name or cost before the
// paid run": the paid proof's question-against-routine comparison, run on a stand-in finder that names every kind of source, one search included.
const NAMED = { projects: ["vllm-project/vllm"], packages: [{ ecosystem: "pip", name: "transformers" }], feeds: ["https://simonwillison.net/atom/everything/"], arxiv: ["retrieval augmented generation"], searches: ["LLM inference serving news"] };

test("the topic-only comparison accepts a question and routine that agree, including one saved search, and rejects a wrong name or search cost", async () => {
  const w = world(() => NAMED, () => ["propose_routine_change", { action: "add_routine", name: "llm", title: "LLM engineering", days: ["mon"], time: "8am", prompt: "A weekly briefing on LLM engineering.", reads: "LLM engineering" }], acceptingServices);
  const question = await w.say("Every Monday at 8 send me a briefing on LLM engineering.");
  await w.say("yes");
  const saved = w.store.briefings().find((def) => def.name === "llm")!.sources;
  assert.ok(saved.some((source) => source.kind === "search"));
  assert.deepEqual(compareQuestion(question, saved), []);

  assert.equal(compareQuestion(question.replace("Projects: vllm-project/vllm releases", "Projects: other/project releases"), saved).length, 1, "a name the routine did not save");
  assert.equal(compareQuestion(question.replace(/spends 1 of/, "spends 2 of"), saved).length, 1, "a wrong search cost");
  assert.equal(compareQuestion(question.replace(/\nSearches: Its [^\n]*/, ""), saved).length, 1, "a missing search cost");
  assert.equal(compareQuestion(question, saved.slice(1)).length >= 1, true, "a source the question named and the routine did not save");
});

test("the comparison also accepts the plural search cost when two searches are saved", async () => {
  const w = world(() => ({ ...NAMED, searches: ["LLM inference serving news", "open weight model releases"] }), () => ["propose_routine_change", { action: "add_routine", name: "llm", title: "LLM engineering", days: ["mon"], time: "8am", prompt: "x", reads: "LLM engineering" }], acceptingServices);
  const question = await w.say("Every Monday at 8 send me a briefing on LLM engineering.");
  await w.say("yes");
  assert.deepEqual(compareQuestion(question, w.store.briefings().find((def) => def.name === "llm")!.sources), []);
  assert.match(question, /Its 2 saved searches spend 2 of/);
});
