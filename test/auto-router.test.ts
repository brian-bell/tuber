import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { generateText } from "ai";
import { parseCommand } from "../src/command.js";
import { checkKey, checkResult, checkedPool, runPoolChecks } from "../src/model/checks.js";
import { makeModel } from "../src/model/make.js";
import { AUTO_POOL, parseSpec, poolOf } from "../src/model/providers.js";
import { modelLine } from "../src/status.js";
import { config, ledger } from "./fakes.js";
import { MockLanguageModelV4 } from "ai/test";
import { says } from "./models.js";

// Intent: the captain's ask to add Cloudflare's Auto Router as a model setting: `company/auto` or `auto`,
// sending only checked pool models, a random session id per conversation, and refusing an unchecked model's reply.

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const PASSED = (store: ReturnType<typeof ledger>, id: string, passed: boolean) =>
  store.recordCheck(id, checkKey(config(), parseSpec(id)!), passed, "2026-12-20T00:00:00Z");

// Cloudflare's chat-completions answer, with the routing header it adds for cloudflare/auto.
function gateway(routed: string | null) {
  const requests: { headers: Headers; body: Record<string, unknown> }[] = [];
  globalThis.fetch = async (_input, init) => {
    requests.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return Response.json(
      {
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1,
        model: routed ?? "unknown",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
      { headers: routed ? { "cf-aig-routed-model": routed } : {} },
    );
  };
  return requests;
}

const ask = (settings: ReturnType<typeof config>, store: ReturnType<typeof ledger>, setting: string) => {
  const { model, reasoning } = makeModel(settings, store, parseSpec(setting)!);
  return generateText({ model, prompt: "hello", maxOutputTokens: 16_000, reasoning, maxRetries: 0 });
};

test("a setting is auto or company/auto, and a company outside Auto Router's list is not a setting", () => {
  assert.deepEqual(parseSpec("auto"), { provider: "any", model: "auto", id: "auto", auto: true });
  assert.deepEqual(parseSpec("anthropic/auto"), { provider: "anthropic", model: "auto", id: "anthropic/auto", auto: true });
  assert.equal(parseSpec("acme/auto"), null);
  assert.deepEqual(poolOf(parseSpec("anthropic/auto")!).map((spec) => spec.id), ["anthropic/claude-haiku-5.5", "anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"]);
  assert.equal(poolOf(parseSpec("auto")!).length, Object.values(AUTO_POOL).flat().length);
});

test("a request names cloudflare/auto, only the pool models that passed, their company, and a session id", async () => {
  const store = ledger();
  PASSED(store, "anthropic/claude-haiku-5.5", true);
  PASSED(store, "anthropic/claude-sonnet-5.5", true);
  PASSED(store, "anthropic/claude-opus-5.5", false);
  const requests = gateway("anthropic/claude-sonnet-5.5");

  await ask(config(), store, "anthropic/auto");

  const sent = requests[0]!;
  assert.equal(sent.body.model, "cloudflare/auto");
  assert.equal(sent.headers.get("cf-aig-allowed-models"), "anthropic/claude-haiku-5.5,anthropic/claude-sonnet-5.5");
  assert.equal(sent.headers.get("cf-aig-allowed-providers"), "anthropic");
  assert.match(sent.headers.get("cf-aig-session-id")!, /^[0-9a-f-]{36}$/);
  assert.equal(sent.headers.get("cf-aig-max-attempts"), "1");
});

test("auto names every checked company, and Google by the name the gateway uses", async () => {
  const store = ledger();
  PASSED(store, "anthropic/claude-haiku-5.5", true);
  PASSED(store, "google/gemini-4-neon", true);
  PASSED(store, "openai/gpt-6-luna", false);
  const requests = gateway("google/gemini-4-neon");

  await ask(config(), store, "auto");

  assert.equal(requests[0]!.headers.get("cf-aig-allowed-models"), "anthropic/claude-haiku-5.5,google/gemini-4-neon");
  assert.equal(requests[0]!.headers.get("cf-aig-allowed-providers"), "anthropic,google-ai-studio");
});

test("nothing is sent while no pool model has passed its check", async () => {
  const requests = gateway("anthropic/claude-haiku-5.5");

  await assert.rejects(ask(config(), ledger(), "anthropic/auto"), /no model in the Auto Router pool has passed its check/);

  assert.equal(requests.length, 0);
});

test("a reply from a model outside the checked pool is refused, naming it, and status says who answered last", async () => {
  const store = ledger();
  PASSED(store, "anthropic/claude-haiku-5.5", true);
  PASSED(store, "anthropic/claude-opus-5.5", false);
  gateway("anthropic/claude-opus-5.5");

  await assert.rejects(ask(config(), store, "anthropic/auto"), /anthropic\/claude-opus-5\.5 answered, which has not passed its check/);
  store.setSetting("model", "anthropic/auto");
  assert.match(modelLine(config(), store), /pool: anthropic\/claude-haiku-5\.5; last answered by anthropic\/claude-opus-5\.5/);

  gateway("anthropic/claude-haiku-5.5");
  const reply = await ask(config(), store, "anthropic/auto");
  assert.equal(reply.text, "ok");
  assert.match(modelLine(config(), store), /last answered by anthropic\/claude-haiku-5\.5/);
});

test("a reply that does not say which model answered is refused", async () => {
  const store = ledger();
  PASSED(store, "anthropic/claude-haiku-5.5", true);
  gateway(null);

  await assert.rejects(ask(config(), store, "anthropic/auto"), /did not say which model answered/);
});

test("a session id stays through a conversation, differs between conversations, and holds no chat or person id", () => {
  const store = ledger();
  const first = store.chatSession();

  assert.equal(store.chatSession(), first);
  assert.notEqual(store.renewChatSession(), first);
  assert.notEqual(store.chatSession(), first);
  assert.doesNotMatch(store.chatSession(), /1001|\b\d{6,}\b/);
});

test("a paid trial refuses Auto Router before any request", async () => {
  const requests = gateway("anthropic/claude-haiku-5.5");

  assert.throws(() => makeModel(config({ TUBER_TRIAL: "on" }), ledger(), parseSpec("anthropic/auto")!), /not used in a paid trial/);
  assert.equal(requests.length, 0);
});

test("checking a setting checks each pool model alone and records each result", async () => {
  const store = ledger();
  const settings = config();
  const spec = parseSpec("anthropic/auto")!;
  const asked: string[] = [];
  const down = new MockLanguageModelV4({ doGenerate: async () => says("I cannot help.") });

  const result = await runPoolChecks(settings, store, spec, (member) => (asked.push(member.id), { model: down, reasoning: "low" }), true);

  assert.deepEqual(asked, ["anthropic/claude-haiku-5.5", "anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"]);
  assert.deepEqual(result.members.map((member) => member.id), asked);
  assert.equal(result.passed, false);
  for (const member of poolOf(spec)) assert.equal(checkResult(settings, store, member), false);
  assert.equal(checkResult(settings, store, spec), false);
  assert.deepEqual(checkedPool(settings, store, spec), []);
});

test("a setting is unchecked until a pool model has a result, usable when one passed, failed when all failed", () => {
  const store = ledger();
  const spec = parseSpec("anthropic/auto")!;

  assert.equal(checkResult(config(), store, spec), undefined);
  PASSED(store, "anthropic/claude-haiku-5.5", false);
  assert.equal(checkResult(config(), store, spec), undefined);
  PASSED(store, "anthropic/claude-sonnet-5.5", true);
  assert.equal(checkResult(config(), store, spec), true);
});

test("model auto and model company/auto are model commands", () => {
  assert.deepEqual(parseCommand("model auto"), { kind: "model", spec: "auto" });
  assert.deepEqual(parseCommand("model anthropic/auto"), { kind: "model", spec: "anthropic/auto" });
});
