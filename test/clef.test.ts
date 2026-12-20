// The experiment sends only synthetic inputs and scores only labelled decisions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, examples, score, workersAI } from "./clef.js";

const account = "a".repeat(32);
const answers = { operational: 0.91, acts: 0.95, research: 0, last30: 1 };

test("one Clef Flash call per fixture without expected labels or baseline predictions", async () => {
  let calls = 0;
  const predict = workersAI(account, "test-token", async (url, init) => {
    calls++;
    assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/@cf/cloudflare/clef-flash`);
    assert.equal(init?.redirect, "error");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "clef-flash");
    assert.deepEqual(body.state, { message: "is it fixed now?", briefingNames: [], replying: false, priorTopic: "is GitHub down?" });
    assert.deepEqual(Object.keys(body.questions), Object.keys(answers));
    for (const q of Object.values(body.questions)) assert.equal((q as { type: string }).type, "noul");
    return Response.json({ success: true, result: { answers } });
  });
  const rows = await evaluate(examples.filter(e => e.input.topic && e.input.message === "is it fixed now?"), predict);
  assert.equal(calls, 1);
  assert.deepEqual(rows[0]?.probabilities, answers);
  assert.equal(score(rows, "research", 0.5).falseNegative, 1);
  assert.equal(score(rows, "acts", 0.5).total, 0);
});

test("changing the action threshold trades false positives for missed requests", async () => {
  const rows = await evaluate(examples.filter(e => ["action", "no-action"].includes(e.group)), async () => answers);
  assert.equal(score(rows, "acts", 0.9).falsePositive, 12);
  assert.equal(score(rows, "acts", 0.98).falseNegative, 8);
});

test("invalid and failed requests cannot silently count as predictions", async () => {
  for (const invalid of [{}, { ...answers, acts: -1 }, { ...answers, acts: "yes" }, { ...answers, research: 1.1 }]) {
    const predict = workersAI(account, "test-token", async () => Response.json({ success: true, result: { answers: invalid } }));
    await assert.rejects(predict({ message: "test" }));
  }
  const failed = workersAI(account, "test-token", async () => new Response("private detail", { status: 429 }));
  await assert.rejects(failed({ message: "test" }), { message: "HTTP 429" });
});

test("direct model output and an explicit unsuccessful envelope are distinguished", async () => {
  const direct = workersAI(account, "test-token", async () => Response.json({ model: "clef-flash", answers }));
  assert.deepEqual(await direct({ message: "test" }), answers);
  const failed = workersAI(account, "test-token", async () => Response.json({ success: false, answers }));
  await assert.rejects(failed({ message: "test" }), /unsuccessful/);
});

test("diagnostics identify the example and failure without printing private details", async () => {
  assert.throws(() => workersAI("private", "test-token"), /CLOUDFLARE_ACCOUNT_ID/);
  const responses = [
    async () => new Response("private"),
    async () => Response.json({ result: { answers: { ...answers, acts: "private" } }, success: true }),
    async () => { throw new TypeError("private", { cause: { code: "ENOTFOUND" } }); },
    async () => { throw new DOMException("private", "TimeoutError"); },
  ];
  const patterns = [/valid JSON/, /result.answers.acts/, /ENOTFOUND/, /timed out/];
  for (const [i, send] of responses.entries()) {
    await assert.rejects(evaluate(examples.slice(0, 2), workersAI(account, "test-token", send)), (error: Error) => {
      assert.match(error.message, /^Example 1\/2/);
      assert.match(error.message, patterns[i]!);
      assert.doesNotMatch(error.message, /private|test-token/);
      return true;
    });
  }
});

test("Clef Flash SystemOne noul answers are scored as numeric probabilities, including zero", async () => {
  const typed = Object.fromEntries(Object.entries(answers).map(([key, noul]) => [key, { type: "noul", noul }]));
  const predict = workersAI(account, "test-token", async () => Response.json({ success: true, result: { answers: typed } }));
  assert.deepEqual(await predict({ message: "test" }), answers);
  for (const invalid of [{ type: "choice", noul: 0.5 }, { type: "noul", noul: 2 }, { type: "noul", noul: "0.9" }]) {
    Object.assign(typed, { operational: invalid });
    await assert.rejects(predict({ message: "test" }), /result.answers.operational/);
  }
});
