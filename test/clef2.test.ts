// Experiment 2 keeps labels private and converts typed decisions into offline predictions only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { examples, keys } from "./clef.js";
import { heldOut } from "./clef2-cases.js";
import { decide, experiment2, prompts, runSet } from "./clef2.js";

const input = { message: "Save this" };
function choice(options: object, choice: string) {
  return { type: "choice", choice, confidence: 1, probabilities: Object.fromEntries(Object.keys(options).map(k => [k, Number(k === choice)])) };
}
function fake(subject: string, goal: string, patch = {}) {
  const answers = {
    subject: choice(prompts.subject.criteria, subject), goal: choice(prompts.goal.criteria, goal),
    change: { type: "noul", noul: 0.95 }, negated: 0, hypothetical: 0, external: 0, month: 0, followup: 0,
    ...patch,
  };
  return experiment2("a".repeat(32), "test-token", async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.deepEqual(request.questions, prompts);
    assert.equal(Object.keys(request.questions).length, 8);
    assert.deepEqual(Object.keys(request.state).sort(), ["briefingNames", "message", "priorTopic", "replying"]);
    return Response.json({ success: true, result: { answers } });
  });
}

test("separate development and holdout cases have unique message and context pairs", () => {
  const all = [...examples, ...heldOut];
  assert.equal(new Set(all.map(e => JSON.stringify(e.input))).size, all.length);
  assert.equal(heldOut.length, 240);
  assert.equal(new Set(heldOut.map(e => e.group)).size, 60);
});

test("an action implies operational, negated and hypothetical actions are suppressed", async () => {
  const a = await fake("reading", "save")(input);
  assert.equal(a.change, 0.95);
  assert.deepEqual(decide(a, input), { acts: true, operational: true, research: false, last30: false });
  for (const patch of [{ negated: 0.95 }, { hypothetical: 0.8 }, { change: 0.1 }]) {
    assert.equal(decide({ ...a, ...patch }, input).acts, false);
  }
});

test("release lookup, public research, month and context have distinct effects", async () => {
  const release = await fake("release", "lookup", { external: 1 })(input);
  assert.deepEqual(decide(release, input), { acts: false, operational: true, research: true, last30: false });
  const follow = await fake("public", "lookup", { external: 1, followup: 1 })(input);
  assert.equal(decide(follow, input).research, false);
  assert.equal(decide(follow, { ...input, topic: "news" }).research, true);
  assert.deepEqual(decide({ ...follow, month: 1 }, input), { acts: false, operational: false, research: false, last30: true });
});

test("choice confidence can differ from the winning probability without changing the decision", async () => {
  const subject = {
    type: "choice", choice: "briefing", confidence: 0.37,
    probabilities: { reading: 0.1, briefing: 0.6, release: 0.1, public: 0.1, other: 0.1 },
  };
  const answers = await fake("briefing", "configure", { subject })(input);
  assert.deepEqual(answers.subject, subject);
  assert.equal(decide(answers, input).acts, true);
});

test("unknown labels, missing options, invalid confidence and inconsistent distributions fail before scoring", async () => {
  const goal = choice(prompts.goal.criteria, "save");
  for (const invalid of [{ choice: "save" }, { ...goal, choice: "unknown" }, { ...goal, confidence: 1.1 }]) {
    await assert.rejects(fake("reading", "save", { goal: invalid })(input), /answers.goal/);
  }
  await assert.rejects(fake("reading", "save", { goal: { ...goal, choice: "remove" } })(input),
    /answers.goal.choice.*highest probability/);
  await assert.rejects(fake("reading", "save", { goal: { ...goal, probabilities: { ...goal.probabilities, remove: 0.4 } } })(input),
    /answers.goal.probabilities.*sum to one/);
});

test("each split scores only labelled examples and indexes mistakes into its own rows", async () => {
  const { rows, scores } = await runSet(heldOut, fake("reading", "save"));
  assert.equal(rows.length, 240);
  assert.equal(scores.length, keys.length * 2);
  const score = scores.find(s => s.model === "clef" && s.key === "acts")!;
  assert.equal(score.total, 240);
  assert.equal(score.correct, 56);
  assert.equal(score.falsePositive, 184);
  assert.ok(score.errors.every(i => rows[i]!.expected.acts === false));
  assert.ok(scores.some(s => s.total < rows.length));
});
