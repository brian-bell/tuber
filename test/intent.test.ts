// Intent evaluation replays labelled decisions. A shadow prediction has no
// authority, no history, no access to tools and no effect on the bot's reply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { MockLanguageModelV4 } from "ai/test";
import { Bot } from "../src/bot.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { checkKey } from "../src/model/checks.js";
import { parseSpec } from "../src/model/providers.js";
import { features, original, policySchema, predict, shadowPolicy } from "../src/intent/policy.js";
import { JevShadow, prefix, shadowFromEnv } from "../src/intent/shadow.js";
import type { Answers } from "../src/intent/questions.js";
import { config, FakeChat, ledger, Library, OWNER } from "./fakes.js";
import { examples } from "./clef.js";
import { heldOut } from "./clef2-cases.js";
import { prompts } from "../src/intent/questions.js";
import { says } from "./models.js";
import { blockers, climb, evaluate, replay, review, type Case } from "./intent-eval.js";

const result: Answers = {
  subject: { choice: "briefing", confidence: 1, probabilities: { reading: 0, briefing: 1, release: 0, public: 0, other: 0 } },
  goal: { choice: "run", confidence: 1, probabilities: { save: 0, remove: 0, configure: 0, run: 1, inspect: 0, lookup: 0, discuss: 0 } },
  change: 0.6, month: 0.95, external: 1, followup: 0, negated: 0, hypothetical: 0,
};
const month = features(result, { message: "Round up the last thirty days" });

test("deterministic hill climbing improves labelled decisions and vetoes new false actions", () => {
  const cases: Case[] = [
    { id: "month", signals: month, expected: { last30: true, acts: false } },
    { id: "release", signals: { ...month, explicitMonth: false, goal: "lookup", subject: "release" }, expected: { operational: true } },
  ];
  const best = climb(cases);
  assert.deepEqual(best, climb(cases));
  assert.equal(best.policy.explicitMonthFirst, true);
  assert.equal(evaluate(cases, best.policy).loss, 0);
  assert.equal(predict(month, original).acts, true);
  assert.equal(predict(month, best.policy).acts, false);
  assert.equal(policySchema.safeParse({ ...original, negated: 0.9 }).success, false);
  const ambiguous = { ...month, explicitMonth: false, change: 0.44, month: 0 };
  const conflicts = [true, true, false].map((acts, i) => ({ id: String(i), signals: ambiguous, expected: { acts } }));
  assert.deepEqual(climb(conflicts).policy, original);
});

test("observations are text-free, unlabelled by default, and join to human labels only once", async () => {
  const lines: string[] = [];
  const shadow = new JevShadow(async () => result, line => lines.push(line));
  shadow.observe(302, "What is a platypus?", false, "chat", false);
  await tick();
  assert.equal(lines.length, 1);
  const journal = lines[0]!;
  assert.ok(!journal.includes("platypus"));
  assert.equal(review(journal).training.length, 0);
  assert.equal(review(journal).compare(shadowPolicy).differences.length, 1);
  const label = { update: 302, expected: { acts: false } };
  assert.deepEqual(review(journal, [label]).validation[0]!.expected, label.expected);
  assert.equal(review(journal, [label]).training.length, 0);
  assert.deepEqual(review(journal, [{ ...label, split: "train" }]).training[0]!.expected, label.expected);
  assert.throws(() => review(journal, [label, label]));
  assert.throws(() => review(journal, [{ ...label, update: 101 }]));
  assert.throws(() => review(journal, [{ ...label, expected: { acts: "no" } }]));
});

test("only explicit non-trial opt-in sends one current question with no stored topic or names", async () => {
  const env = { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "test-secret-123" };
  assert.equal(shadowFromEnv(env), undefined);
  const on = { ...env, TUBER_JEV_SHADOW: "on" };
  assert.equal(shadowFromEnv({ ...on, TUBER_TRIAL: "on" }), undefined);
  assert.equal(shadowFromEnv({ ...on, TUBER_JEV_SHADOW_POLICY: "{}" }), undefined);
  const requests: unknown[] = [];
  const shadow = shadowFromEnv(on, async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)).input.state);
    return Response.json({ answers: result });
  })!;
  for (const s of ["yes!", "no", "/start", "https://example.org", "read rd_1", "test-secret-123", "first\nsecond", "a@b.com", "x".repeat(501)]) {
    shadow.observe(1, s, false, "chat", false);
  }
  shadow.observe(2, "Is it ready?", true, "chat", false);
  shadow.observe(3, "overflow", false, "chat", false);
  await tick();
  assert.deepEqual(requests, [{ message: "Is it ready?", replying: true, priorTopic: null, briefingNames: [] }]);
});

function world(shadow: JevShadow) {
  const settings = config();
  const spec = parseSpec(settings.defaultModel)!;
  const store = ledger();
  store.recordCheck(spec.id, checkKey(settings, spec), true, new Date().toISOString());
  const chat = new FakeChat();
  const client = new Library();
  const model = new MockLanguageModelV4({ doGenerate: async () => says("Normal reply.") });
  const bot = new Bot({ config: settings, chat, client, ledger: store, ownerId: OWNER, shadow,
    gate: new DeleteGate(client, store, settings.readingLiteUrl),
    importer: new Importer(client, store, { baseUrl: settings.readingLiteUrl }),
    modelFor: () => ({ model, reasoning: "low" }),
  });
  return { settings, bot, chat, client };
}

test("a pending shadow never blocks replies or commands and /new discards the result", async () => {
  const lines: string[] = [];
  let signal: AbortSignal | undefined;
  let resolve!: (answer: Answers) => void;
  const pending = new Promise<Answers>(done => { resolve = done; });
  const { bot, chat, client } = world(new JevShadow(async (_text, _reply, s) => {
    signal = s;
    return pending;
  }, line => lines.push(line)));
  await bot.handle(chat.says("Tell me a joke"));
  await tick();
  assert.deepEqual(chat.texts, ["Normal reply."]);
  assert.ok(signal && !signal.aborted);
  await bot.handle(chat.says("/new"));
  assert.equal(signal.aborted, true);
  resolve(result);
  await tick();
  assert.equal(lines.length, 0);
  assert.equal(chat.sent.length, 2);
  assert.deepEqual(client.deleted, []);
});

test("shadow skips commands, non-owner inputs, forwards, inline bots, captions and trial; failures stay private", async () => {
  const sent: string[] = [], logs: string[] = [];
  const { bot, chat, settings } = world(new JevShadow(async text => {
    sent.push(text);
    throw new Error("sensitive provider details");
  }, line => logs.push(line)));
  await bot.handle(chat.says("/help"));
  await bot.handle(chat.says("Hi", 22));
  await bot.handle(chat.says("Hi", OWNER, "group"));
  for (const extra of [{ forward_origin: {} }, { via_bot: {} }, { text: undefined, caption: "hello" }]) {
    const update = chat.says("hello");
    Object.assign(update.message!, extra);
    await bot.handle(update);
  }
  settings.trial = true;
  await bot.handle(chat.says("Hello"));
  settings.trial = false;
  await tick();
  assert.deepEqual(sent, []);
  await bot.handle(chat.says("Tell me a joke"));
  await tick();
  assert.deepEqual(sent, ["Tell me a joke"]);
  assert.equal(chat.texts.at(-1), "Normal reply.");
  assert.equal(logs.length, 1);
  assert.ok(logs[0]!.startsWith(prefix));
  assert.doesNotMatch(logs[0]!, /sensitive|joke/);
});

test("replay validates prompts and fixtures, recomputes predictions, and rejects incomplete reports", () => {
  const rows = (cases: typeof examples) => cases.map(x => ({ ...x, answers: result, jev: { acts: false } }));
  const report = { experiment: 2, model: "typesafe/jev-1.14.0", prompts,
    sets: { development: { rows: rows(examples) }, holdout: { rows: rows(heldOut) } } };
  const data = replay(JSON.stringify(report));
  assert.equal(data.holdout.length, 240);
  assert.equal(predict(data.development[0]!.signals, original).acts, true);
  assert.throws(() => replay(JSON.stringify({ ...report, prompts: {} })), /prompts/);
  report.sets.holdout.rows.pop();
  assert.throws(() => replay(JSON.stringify(report)), /Incomplete/);
});

test("screening flags new false actions even when overall errors decrease", () => {
  const rows = [false, true, true].map((acts, i) => ({
    id: String(i), signals: { ...month, month: 0, change: 0.45 }, expected: { acts },
  }));
  const warnings = blockers(evaluate(rows, original), evaluate(rows, { ...original, change: 0.4 }));
  assert.deepEqual(warnings, ["0/acts/fp"]);
});
