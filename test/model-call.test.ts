import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { ask } from "../src/model/call.js";
import { runLoop } from "../src/model/loop.js";
import { createModel, parseSpec } from "../src/model/providers.js";
import { unknownPicker } from "../src/repair/model-pick.js";
import { INSTRUCTIONS, loopTools, type ToolHandlers } from "../src/model/tools.js";
import { streamedReply } from "./gateway.js";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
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
// A time limit that is not handed to the request leaves it waiting; the gateway then gives up on its own so the test fails by its assertion.
const hung: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    setTimeout(() => reject(new Error("the time limit never reached the request")), 3_000).unref();
  });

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

test("a gateway failure is one request, never retried by the client", async () => {
  let sent = 0;
  const gateway: typeof fetch = async () => (sent++, Response.json({ error: { message: "busy" } }, { status: 503 }));

  await assert.rejects(ask(createModel(config(), spec, gateway), { content: "hi", maxTokens: 100 }));

  assert.equal(sent, 1);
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

test("the answer of a loop is the words after the last tool result, not those of the first round", async () => {
  const model = new StandInModel({
    reply: [
      fauxAssistantMessage([fauxText("Let me look."), fauxToolCall("status", {}, { id: "call-1" })], { stopReason: "toolUse" }),
      says("Nothing is waiting in the inbox."),
    ],
  });

  const result = await runLoop({ model, reasoning }, { instructions: INSTRUCTIONS, message: "what is waiting?", tools: loopTools(everything([])), maxTurns: 4, maxTokens: 1_000, signal: AbortSignal.timeout(10_000) });

  assert.equal(result.text, "Nothing is waiting in the inbox.");
  assert.equal(result.cutOff, false);
  assert.equal(result.called, true);
});

test("a loop whose last answer runs out of tokens after a tool round says it was cut off", async () => {
  const model = new StandInModel({ reply: [calls("status", {}), fauxAssistantMessage([fauxText("Part of an")], { stopReason: "length" })] });

  const result = await runLoop({ model, reasoning }, { instructions: INSTRUCTIONS, message: "again", tools: loopTools(everything([])), maxTurns: 4, maxTokens: 1_000, signal: AbortSignal.timeout(10_000) });

  assert.equal(result.cutOff, true);
  assert.equal(result.text, "Part of an");
});

test("a tool's whole result reaches the model, however large", async () => {
  const big = "x".repeat(200_000);
  const model = new StandInModel({ reply: ({ prompt }) => (prompt.at(-1)!.role === "toolResult" ? says("ok") : calls("status", {})) });
  const handlers = new Proxy({}, { get: () => async () => ({ text: big }) }) as ToolHandlers;

  await runLoop({ model, reasoning }, { instructions: INSTRUCTIONS, message: "go", tools: loopTools(handlers), maxTurns: 4, maxTokens: 1_000, signal: AbortSignal.timeout(10_000) });

  const result = model.asked.at(-1)!.prompt.at(-1)!;
  assert.ok(JSON.stringify(result).includes(big));
});

test("a tool call whose input the schema refuses is not run, even where the Harness could coerce it", async () => {
  const ran: string[] = [];
  const model = new StandInModel({ reply: ({ prompt }) => (prompt.at(-1)!.role === "toolResult" ? says("ok") : calls("propose_routine_change", { action: "set_time", name: "go", days: "mon", time: "08:00" })) });

  await runLoop({ model, reasoning }, { instructions: INSTRUCTIONS, message: "go", tools: loopTools(everything(ran)), maxTurns: 4, maxTokens: 1_000, signal: AbortSignal.timeout(10_000) });

  assert.deepEqual(ran, []);
});

test("a loop whose time limit has already passed never reaches the model", async () => {
  const model = new StandInModel({ reply: says("late") });
  const expired = AbortSignal.abort(new DOMException("limit", "TimeoutError"));

  await assert.rejects(runLoop({ model, reasoning }, { instructions: INSTRUCTIONS, message: "hi", tools: [], maxTurns: 4, maxTokens: 1_000, signal: expired }), { name: "TimeoutError" });
  assert.equal(model.asked.length, 0);
});

// Intent: the repair pick keeps "the last valid choice" of its one request, as it did before the client changed.
test("a repair pick that makes an invalid call and then a valid one takes the valid one, and none means no fix", async () => {
  const failure = { url: "https://example.com/a", code: "unknown", message: "failed", httpStatus: 500 } as never;
  const pick = (reply: StandInModel) => unknownPicker(() => spec, () => ({ model: reply, reasoning }))(failure);
  const twice = (first: object, second: object) => fauxAssistantMessage([fauxToolCall("choose_fix", first as never, { id: "a" }), fauxToolCall("choose_fix", second as never, { id: "b" })], { stopReason: "toolUse" });

  assert.equal(await pick(new StandInModel({ reply: twice({ fix: "nonsense" }, { fix: "discourse" }) })), "discourse");
  assert.equal(await pick(new StandInModel({ reply: twice({ fix: "hn" }, { fix: "none" }) })), null);
  assert.equal(await pick(new StandInModel({ reply: twice({ fix: "nonsense" }, { fix: 3 }) })), null);
});

test("a loop whose time limit passes while it is being set up never reaches the model", async () => {
  const model = new StandInModel({ reply: says("late") });
  const controller = new AbortController();
  // The limit is not passed at the start and has passed by the second look, as when it fires during setup.
  let looks = 0;
  Object.defineProperty(controller.signal, "aborted", { get: () => ++looks > 1 });
  Object.defineProperty(controller.signal, "reason", { get: () => new DOMException("limit", "TimeoutError") });

  await assert.rejects(runLoop({ model, reasoning }, { instructions: INSTRUCTIONS, message: "hi", tools: [], maxTurns: 4, maxTokens: 1_000, signal: controller.signal }), { name: "TimeoutError" });
  assert.equal(model.asked.length, 0);
});

// Intent: the time limit "preserved" by the migration: work still waiting for pi to admit it when the limit passes is never run.
test("a loop whose time limit passes after its last check, before pi admits the submission, never reaches the model", async () => {
  const model = new StandInModel({ reply: says("late") });
  const controller = new AbortController();
  // Not passed at the two checks of the loop, passed for whatever looks next: pi's own admission, which no event announces.
  let looks = 0;
  Object.defineProperty(controller.signal, "aborted", { get: () => ++looks > 2 });
  Object.defineProperty(controller.signal, "reason", { get: () => new DOMException("limit", "TimeoutError") });

  await assert.rejects(runLoop({ model, reasoning }, { instructions: INSTRUCTIONS, message: "hi", tools: [], maxTurns: 4, maxTokens: 1_000, signal: controller.signal }), { name: "TimeoutError" });
  assert.equal(model.asked.length, 0);
});
