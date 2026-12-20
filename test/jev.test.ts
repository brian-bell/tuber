// The Jev runs use the same synthetic inputs, questions and scoring as Clef.
// Only the Cloudflare endpoint, model selector and request envelope differ.
import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, examples, keys, score, workersAI } from "./clef.js";
import { heldOut } from "./clef2-cases.js";
import { experiment2, runSet } from "./clef2.js";

const account = "a".repeat(32);
const token = "test-token";
const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run`;

function transport(model: "jev" | "clef", inputs: unknown[], answers: object): typeof fetch {
  return async (endpoint, init) => {
    assert.equal(endpoint, model === "jev" ? url : url + "/@cf/cloudflare/clef-flash");
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    const { model: id, ...rest } = JSON.parse(String(init?.body));
    assert.equal(id, model === "jev" ? "typesafe/jev-1.14.0" : "clef-flash");
    const input = model === "jev" ? rest.input : rest;
    assert.deepEqual(Object.keys(input).sort(), ["questions", "state"]);
    assert.deepEqual(Object.keys(input.state).sort(), ["briefingNames", "message", "priorTopic", "replying"]);
    inputs.push(input);
    const output = { model: model === "jev" ? "jev-1.14.0" : "clef-flash", answers };
    return Response.json(model === "jev" ? output : { success: true, result: output });
  };
}

test("Jev experiment 1 preserves all four probabilities and score thresholds", async () => {
  const answers = Object.fromEntries(keys.map(key => [key, { type: "noul", noul: 0.93 }]));
  const jev: unknown[] = [], clef: unknown[] = [];
  const a = await evaluate(examples, workersAI(account, token, transport("jev", jev, answers), "jev"));
  const b = await evaluate(examples, workersAI(account, token, transport("clef", clef, answers)));
  assert.equal(jev.length, examples.length);
  assert.deepEqual(jev, clef);
  for (const key of keys) for (const t of [0.5, 0.9, 0.98]) assert.deepEqual(score(a, key, t), score(b, key, t));
});

test("Jev experiment 2 labels its own results and uses the unchanged Clef decision logic", async () => {
  const answers = {
    subject: { choice: "reading", confidence: 0.5, probabilities: { reading: 0.8, briefing: 0.2, release: 0, public: 0, other: 0 } },
    goal: { choice: "save", confidence: 1, probabilities: { save: 1, remove: 0, configure: 0, run: 0, inspect: 0, lookup: 0, discuss: 0 } },
    change: 1, negated: 0, hypothetical: 0, external: 0, month: 0, followup: 0,
  };
  const jev: unknown[] = [], clef: unknown[] = [];
  for (const cases of [examples, heldOut]) {
    const a = await runSet(cases, experiment2(account, token, transport("jev", jev, answers), "jev"), "jev");
    const b = await runSet(cases, experiment2(account, token, transport("clef", clef, answers)));
    assert.deepEqual(a.rows.map(r => r.jev), b.rows.map(r => r.clef));
    assert.ok(a.rows.every(r => r.jev?.acts && !r.clef));
    assert.deepEqual(a.scores, b.scores.map(s => ({ ...s, model: s.model === "clef" ? "jev" : "rules" })));
  }
  assert.equal(jev.length, examples.length + heldOut.length);
  assert.deepEqual(jev, clef);
});

test("a failed Jev request stops without fallback or exposing the response", async () => {
  let calls = 0;
  const predict = workersAI(account, token, async () => {
    calls++;
    return new Response("private", { status: 403 });
  }, "jev");
  await assert.rejects(evaluate(examples, predict), { message: `Example 1/${examples.length}. HTTP 403` });
  assert.equal(calls, 1);
});

test("Jev distinguishes insufficient credits from other billing failures without exposing response data", async () => {
  for (const [error, expected] of [
    [{ code: 2052, message: "private" }, /Insufficient Cloudflare/],
    [{ code: 2021, message: "Insufficient balance; private" }, /Insufficient Cloudflare/],
    [{ code: 2021, message: "private" }, /payment failed/],
  ] as const) {
    const predict = workersAI(account, token, async () => Response.json({ errors: [error] }, { status: 402 }), "jev");
    await assert.rejects(predict({ message: "test" }), (err: Error) => {
      assert.match(err.message, expected);
      assert.doesNotMatch(err.message, /private/);
      return true;
    });
  }
});

test("Jev accepts nested or serialized model output but rejects failures and ambiguous results", async () => {
  const answers = { operational: 0.6, acts: 0.1, research: 0.2, last30: 0 };
  const predict = (result: unknown) => workersAI(account, token,
    async () => Response.json({ success: true, result }), "jev")({ message: "test" });
  for (const output of [{ answers }, { output: { answers } }, { response: JSON.stringify({ answers }) },
    { data: [{ answers }] }, { result: { answers } }]) {
    assert.deepEqual(await predict(output), answers);
  }
  await assert.rejects(predict({ success: false, answers }), /unsuccessful/);
  await assert.rejects(predict({ output: { answers }, data: { answers } }), /Missing answers/);
  await assert.rejects(predict({ output: { answers: { ...answers, acts: 2 } } }), /result.output.answers.acts/);
  await assert.rejects(predict({ model: "sensitive", privateKey: "sensitive" }), (error: Error) => {
    assert.match(error.message, /Recognized fields \[model\], other fields 1/);
    assert.doesNotMatch(error.message, /privateKey|sensitive/);
    return true;
  });
});
