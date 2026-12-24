// The observations the paid topic-only run makes once the owner's words are sent, apart from the script that holds the gateway credential so a
// free test can drive them with a failing bot. The only text it passes to `note` is its own fixed line and the checked source lines; the
// bot's first reply is checked, never written.
import assert from "node:assert/strict";
import { compareQuestion } from "./compare.js";
import { sourceLines } from "./paid-guard.js";

export interface ProofWorld {
  say(text: string): Promise<string>;
  chat: { texts: string[] };
  store: { briefings(): { sources: Parameters<typeof compareQuestion>[1] }[] };
}

export async function checkProof(w: ProofWorld, words: string, gateway: { finder: string[]; route: number }, note: (line: string) => void): Promise<void> {
  const question = await w.say(words);
  const asked = w.chat.texts.filter((text) => /Reply yes to do it/.test(text));
  assert.equal(asked.length, 1, "exactly one complete question went to the owner");
  assert.equal(w.store.briefings().length, 0, "nothing is saved before the yes");
  assert.ok(gateway.route >= 1, "the real tool route was asked");
  assert.ok(gateway.finder.length >= 1 && gateway.finder.every((body) => body.includes(words)), "the real finder was asked, with the owner's own words");
  await w.say("yes");
  const [saved] = w.store.briefings();
  assert.ok(w.store.briefings().length === 1 && saved && saved.sources.length >= 1, "the yes saved one routine with sources");

  const problems = compareQuestion(question, saved.sources);
  assert.deepEqual(problems, [], "the question and the saved routine agree");
  const expected = sourceLines(question);
  note(`the model's two steps ran (${gateway.finder.length} finder, ${gateway.route} tool route requests); the question and the saved routine agree on:`);
  for (const line of expected) note(`  ${line}`);
}
