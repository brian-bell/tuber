import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { ask } from "../src/model/call.js";
import { runLoop } from "../src/model/loop.js";
import { createModel, parseSpec } from "../src/model/providers.js";
import { INSTRUCTIONS, loopTools, type ToolHandlers } from "../src/model/tools.js";
import { streamedReply } from "./gateway.js";
import { calls, overloaded, says, StandInModel } from "./models.js";

// Intent: the ask that the seven one-shot calls and the repair pick go through "one helper that throws on error
// and aborted stop reasons", with "token counts, time limits and the cut-off test" still working, and that the
// tool route and the check's tool cases run their loop with "turn limits 4 and 2, today's output caps, no retry".

const reasoning = "low" as const;

test("a failed reply is thrown with its message, never read as an answer", async () => {
  const model = new StandInModel({ reply: overloaded() });

  await assert.rejects(ask({ model, reasoning }, { content: "hi", maxTokens: 100 }), /overloaded/);
  assert.equal(model.asked.length, 1);
});

const config = () => loadConfig({ CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", TUBER_CLOUDFLARE_AI_TOKEN: "cf-gateway-test-000000" });
const spec = parseSpec("anthropic/claude-opus-5.5")!;

// A gateway that never answers until the request is abandoned, as a hung connection behaves.
const hung: typeof fetch = (_input, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));

test("what went in counts the cached tokens too, and a cut-off reply says it stopped at the limit", async () => {
  const gateway: typeof fetch = async () => streamedReply("The first", { model: spec.id, usage: { prompt_tokens: 30, completion_tokens: 5, cached: 7 } });

  const reply = await ask(createModel(config(), spec, gateway), { content: "hi", maxTokens: 100 });

  assert.deepEqual(reply.usage, { input: 30, output: 5 });
  assert.equal(reply.cutOff, false);
  const cut = await ask(createModel(config(), spec, async () => streamedReply("The first", { model: spec.id, finish: "length" })), { content: "hi", maxTokens: 100 });
  assert.equal(cut.cutOff, true);
  assert.equal(cut.text, "The first");
});

test("a request still running when its time limit passes is thrown as the limit, not as an answer", async () => {
  await assert.rejects(ask(createModel(config(), spec, hung), { content: "hi", maxTokens: 100, signal: AbortSignal.timeout(50) }), { name: "TimeoutError" });
});

const everything = (ran: string[]): ToolHandlers => new Proxy({}, { get: (_target, name) => async () => (ran.push(String(name)), { ok: true }) }) as ToolHandlers;

test("a loop that keeps calling tools makes four requests and no fifth, and each carries the output limit", async () => {
  const ran: string[] = [];
  const model = new StandInModel({ reply: () => calls("status", {}) });

  const result = await runLoop({ model, reasoning }, { instructions: INSTRUCTIONS, message: "again", tools: loopTools(everything(ran)), maxTurns: 4, maxTokens: 1_000, signal: AbortSignal.timeout(10_000) });

  assert.equal(model.asked.length, 4);
  assert.deepEqual(ran, ["status", "status", "status", "status"]);
  assert.deepEqual(model.asked.map((request) => request.maxTokens), [1_000, 1_000, 1_000, 1_000]);
  assert.equal(result.called, true);
  assert.equal(result.text, "");
});

test("a loop with a limit of two stops after two requests", async () => {
  const model = new StandInModel({ reply: () => calls("status", {}) });

  await runLoop({ model, reasoning }, { instructions: INSTRUCTIONS, message: "again", tools: loopTools(everything([])), maxTurns: 2, maxTokens: 800, signal: AbortSignal.timeout(10_000) });

  assert.equal(model.asked.length, 2);
});

test("a loop that fails is not asked again", async () => {
  const model = new StandInModel({ reply: overloaded() });

  await assert.rejects(runLoop({ model, reasoning }, { instructions: INSTRUCTIONS, message: "hi", tools: [], maxTurns: 4, maxTokens: 1_000, signal: AbortSignal.timeout(10_000) }), /overloaded/);
  assert.equal(model.asked.length, 1);
});

test("a loop past its time limit ends with the limit as the error", async () => {
  await assert.rejects(runLoop(createModel(config(), spec, hung), { instructions: INSTRUCTIONS, message: "hi", tools: [], maxTurns: 4, maxTokens: 1_000, signal: AbortSignal.timeout(100) }), { name: "TimeoutError" });
});

test("a loop that is not given a tool, or answers in words, reports no call", async () => {
  const model = new StandInModel({ reply: says("Hello.") });

  const result = await runLoop({ model, reasoning }, { instructions: INSTRUCTIONS, message: "hi", tools: [], maxTurns: 4, maxTokens: 1_000, signal: AbortSignal.timeout(10_000) });

  assert.deepEqual({ text: result.text, called: result.called, cutOff: result.cutOff }, { text: "Hello.", called: false, cutOff: false });
  assert.equal(model.asked[0]!.prompt[0]!.content, INSTRUCTIONS);
});
