import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { deleteTarget } from "../src/command.js";
import { CHECK_CASES, CHECK_OUTPUT_TOKENS, CHECK_STEPS, checkResult, runChecks } from "../src/model/checks.js";
import { reservedCost, TRIAL_LIMIT } from "../src/trial.js";
import { createModel, parseSpec } from "../src/model/providers.js";
import { config, ledger } from "./fakes.js";
import { calls, overloaded, says } from "./models.js";

// Intent: the spec, "a provider is offered once its key is present and it
// passes a recorded check set", and the live check's promise of a few short
// model turns under a stated cost.

const spec = parseSpec("anthropic:claude-opus-5-5")!;

// Answers every check message as asked, adding `extra` calls after the right one.
function model(extra: (expected: string) => ReturnType<typeof calls>[] = () => []) {
  return new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      if (prompt.at(-1)!.role === "tool") return says("Done.");
      const user = prompt.findLast((turn) => turn.role === "user")!;
      const message = (user.content as { text: string }[])[0]!.text;
      const expected = CHECK_CASES.find((check) => check.message === message)!.expect;
      if (!expected) return says("You are welcome.");
      const right = calls(expected.tool, expected.input ?? {});
      const content = [right, ...extra(expected.tool)].flatMap((reply, i) =>
        reply.content.map((part) => (part.type === "tool-call" ? { ...part, toolCallId: `call-${i}` } : part)),
      );
      return { ...right, content };
    },
  });
}

async function run(mock: MockLanguageModelV4) {
  return runChecks(config(), { model: mock, reasoning: "low" }, spec, ledger());
}

test("a model that makes exactly the asked calls passes, within the bounded run", async () => {
  const mock = model();

  const { passed } = await run(mock);

  assert.equal(passed, true);
  assert.ok(mock.doGenerateCalls.length <= CHECK_CASES.length * CHECK_STEPS, `${mock.doGenerateCalls.length} requests`);
  for (const call of mock.doGenerateCalls) assert.equal(call.maxOutputTokens, 1_000);
});

// Intent: the spec, "a provider is offered once its key is present and it passes
// a recorded check set": passing has to mean the same call works in live chat.
test("every delete the check set asks for is one live chat would put to the owner", () => {
  const deletes = CHECK_CASES.filter((check) => check.expect?.tool === "ask_to_delete_reading");

  assert.ok(deletes.length > 0);
  for (const check of deletes) assert.equal(deleteTarget(check.message), check.expect!.input!.reading_id, check.message);
});

// Intent: the cost limit of the live check. A request is counted by its size, so
// the check set must stay small enough that every case's requests, each reserved
// at its dearest price, fit the trial's limit. A case's second request carries
// the call and its stand-in result, taken here as at most 600 bytes more.
test("the check set's requests, all reserved at their dearest price, fit a trial's limit", async () => {
  const sizes: number[] = [];
  const refuse: typeof fetch = async (_url, init) => {
    sizes.push(Buffer.byteLength(String(init?.body)));
    return Response.json({ error: { type: "invalid_request_error", message: "no", code: 400 } }, { status: 400 });
  };
  const keyed = config({ ANTHROPIC_API_KEY: "anthropic-key-000000", GEMINI_API_KEY: "gemini-key-000000" });

  for (const name of ["anthropic", "google"]) {
    const other = parseSpec(name)!;
    await runChecks(keyed, createModel(keyed, other, refuse), other, ledger());
  }

  assert.equal(sizes.length, 2 * CHECK_CASES.length);
  const largest = Math.max(...sizes);
  for (const model of ["anthropic:claude-opus-5-5", "google:gemini-3.8-flash"]) {
    const worst = CHECK_CASES.length * CHECK_STEPS * reservedCost(model, largest + 600, CHECK_OUTPUT_TOKENS)!;
    assert.ok(worst <= TRIAL_LIMIT, `${model}: ${worst} of ${TRIAL_LIMIT} microdollars with ${largest} bytes`);
  }
});

test("a second import, delete, briefing change or briefing run fails the model, whatever its target", async () => {
  for (const [tool, input] of [
    ["import_url", { url: "https://elsewhere.example.org/other" }],
    ["ask_to_delete_reading", { reading_id: "rd_other" }],
    ["propose_briefing_change", { action: "remove", name: "java" }],
    ["run_briefing", { name: "java" }],
  ] as const) {
    // Only where the same tool is asked for, so no other case can fail the model.
    const { passed } = await run(model((expected) => (expected === tool ? [calls(tool, input)] : [])));
    assert.equal(passed, false, tool);
  }
});

test("a pass for one compatible server does not cover another", async () => {
  const store = ledger();
  const local = parseSpec("compatible:qwen3")!;
  const at = (url: string) => config({ TUBER_COMPATIBLE_BASE_URL: url });

  await runChecks(at("http://192.168.1.20:11434/v1"), { model: model(), reasoning: undefined }, local, store);

  assert.equal(checkResult(at("http://192.168.1.20:11434/v1"), store, local), true);
  assert.equal(checkResult(at("https://models.example.com/v1"), store, local), undefined);
});

test("a provider that does not answer leaves no verdict on the model", async () => {
  const store = ledger();
  const down = new MockLanguageModelV4({
    doGenerate: async () => {
      throw overloaded();
    },
  });

  const { passed } = await runChecks(config(), { model: down, reasoning: "low" }, spec, store);

  assert.equal(passed, false);
  assert.equal(checkResult(config(), store, spec), undefined);
  // A retry would be paid for again.
  assert.equal(down.doGenerateCalls.length, CHECK_CASES.length);
});
