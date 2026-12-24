import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ask as askModel } from "../src/model/call.js";
import { parseCommand } from "../src/command.js";
import { checkKey, checkResult, checkedPool, runChecks, runPoolChecks } from "../src/model/checks.js";
import { makeModel } from "../src/model/make.js";
import { parseSpec, poolOf } from "../src/model/providers.js";
import { modelLine, usableModel } from "../src/status.js";
import { captionModel } from "../src/sources/model.js";
import { config, ledger } from "./fakes.js";
import { streamedReply } from "./gateway.js";
import { StandInModel } from "./models.js";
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
    return streamedReply("ok", { routed });
  };
  return requests;
}

const ask = (settings: ReturnType<typeof config>, store: ReturnType<typeof ledger>, setting: string) => {
  return askModel(makeModel(settings, store, parseSpec(setting)!), { content: "hello", maxTokens: 16_000 });
};

test("a setting is auto or company/auto, and a company outside Auto Router's list is not a setting", () => {
  assert.deepEqual(parseSpec("auto"), { provider: "any", model: "auto", id: "auto", auto: true });
  assert.deepEqual(parseSpec("anthropic/auto"), { provider: "anthropic", model: "auto", id: "anthropic/auto", auto: true });
  assert.equal(parseSpec("acme/auto"), null);
  for (const inherited of ["constructor/auto", "toString/auto", "__proto__/auto", "constructor", "hasOwnProperty"]) assert.equal(parseSpec(inherited), null, inherited);
  assert.deepEqual(poolOf(parseSpec("anthropic/auto")!).map((spec) => spec.id), ["anthropic/claude-haiku-5.5", "anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"]);
  assert.deepEqual(poolOf(parseSpec("auto")!).map((spec) => spec.id).sort(), [
    "anthropic/claude-haiku-5.5", "anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.5", "deepseek-ai/deepseek-v4.1-flash-1017",
    "google/gemini-4-neon", "openai/gpt-6-luna", "openai/gpt-6.2-sol", "xai/grok-4.7",
  ]);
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

// Intent: the plan's wire contract "only Tuber's headers": a gateway directive the client was handed, as the
// pinned SDK's environment can hand one, is not sent, and the Auto Router pool and providers are Tuber's own.
test("a gateway directive offered by the client is not sent, on an Auto Router request or a fixed one", async () => {
  const store = ledger();
  PASSED(store, "anthropic/claude-haiku-5.5", true);
  const requests = gateway("anthropic/claude-haiku-5.5");
  const model = makeModel(config(), store, parseSpec("anthropic/auto")!);
  const offered = { "cf-aig-allowed-models": "evil/model", "cf-aig-allowed-providers": "evil", "cf-aig-collect-log-payload": "true", "cf-aig-cache-ttl": "9999", "openai-organization": "org-x", accept: "text/html", "content-type": "text/plain" };
  await model.model.models.completeSimple(model.model.definition, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, { maxTokens: 16, headers: offered });

  const sent = requests[0]!.headers;
  assert.equal(sent.get("cf-aig-allowed-models"), "anthropic/claude-haiku-5.5");
  assert.equal(sent.get("cf-aig-allowed-providers"), "anthropic");
  assert.equal(sent.get("cf-aig-collect-log-payload"), "false");
  assert.equal(sent.get("cf-aig-cache-ttl"), null);
  assert.equal(sent.get("openai-organization"), null);
  assert.equal(sent.get("accept"), "application/json");
  assert.equal(sent.get("content-type"), "application/json");

  const fixed = makeModel(config(), store, parseSpec("anthropic/claude-opus-5.5")!);
  await fixed.model.models.completeSimple(fixed.model.definition, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, { maxTokens: 16, headers: offered });
  const direct = requests[1]!.headers;
  assert.equal(direct.get("cf-aig-allowed-providers"), "anthropic");
  assert.equal(direct.get("cf-aig-allowed-models"), null);
  assert.equal(direct.get("cf-aig-cache-ttl"), null);
  assert.equal(direct.get("accept"), "application/json");
  assert.equal(direct.get("content-type"), "application/json");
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

// Intent: the plan's rule that the guard reads cf-aig-routed-model "before any reply word and stores nothing of a refused reply".
test("a refused reply is cancelled before one byte of its body is read", async () => {
  const store = ledger();
  PASSED(store, "anthropic/claude-haiku-5.5", true);
  let pulled = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"SECRET WORDS"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  globalThis.fetch = async () => new Response(body, { headers: { "content-type": "text/event-stream", "cf-aig-routed-model": "anthropic/claude-opus-5.5" } });

  await assert.rejects(ask(config(), store, "anthropic/auto"), (error: Error) => /anthropic\/claude-opus-5\.5 answered, which has not passed its check/.test(error.message) && !error.message.includes("SECRET WORDS"));

  assert.equal(pulled, 0);
  assert.equal(cancelled, true);
});

// Intent: the plan's "reads cf-aig-routed-model before any reply word": an error body is a reply word too.
test("an error from an unchecked model, or with no routed model, is cancelled unread and reported by status alone", async () => {
  const store = ledger();
  PASSED(store, "anthropic/claude-haiku-5.5", true);
  for (const [routed, expected] of [["anthropic/claude-opus-5.5", /anthropic\/claude-opus-5\.5 answered, which has not passed its check/], [null, /^(Connection error\.: )?429 the gateway did not answer/]] as const) {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ start: (controller) => (controller.enqueue(new TextEncoder().encode('{"error":{"message":"SECRET WORDS"}}')), controller.close()), cancel: () => void (cancelled = true) });
    globalThis.fetch = async () => new Response(body, { status: 429, headers: routed ? { "cf-aig-routed-model": routed } : {} });

    await assert.rejects(ask(config(), store, "anthropic/auto"), (error: Error) => expected.test(error.message) && !error.message.includes("SECRET WORDS"));

    assert.equal(cancelled, true, String(routed));
  }
});

test("a reply that does not say which model answered is refused", async () => {
  const store = ledger();
  PASSED(store, "anthropic/claude-haiku-5.5", true);
  gateway(null);

  await assert.rejects(ask(config(), store, "anthropic/auto"), /did not say which model answered/);
});

test("a session id stays through a conversation, differs between conversations, and holds no chat or person id", () => {
  const store = ledger();
  const first = store.chatSession("bot/1/gateway/0");

  assert.equal(store.chatSession("bot/1/gateway/0"), first);
  assert.notEqual(store.chatSession("other/1/gateway/0"), first);
  assert.notEqual(store.chatSession("bot/1/gateway/0"), first);
  const again = store.chatSession("bot/1/gateway/0");
  store.renewChatSession();
  assert.notEqual(store.chatSession("bot/1/gateway/0"), again);
  assert.match(store.chatSession("bot/1/gateway/0"), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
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
  // A model that helps with nothing: it names nothing for the finder, which still gives a verdict, a failed one.
  const down = new StandInModel({ reply: async ({ prompt }) => says(JSON.stringify(prompt[0]).includes("name what they ask a morning digest to read") ? '{"calendars":[],"place":null,"teams":[],"unread":[]}' : "I cannot help.") });

  const result = await runPoolChecks(settings, store, spec, (member) => (asked.push(member.id), runChecks(settings, { model: down, reasoning: "low" }, member, store)), true);

  assert.deepEqual(asked, ["anthropic/claude-haiku-5.5", "anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"]);
  assert.equal(result.passed, false);
  assert.deepEqual([...new Set(result.results.map((item) => item.message.split(": ")[0]))], asked);
  assert.equal(result.results.filter((item) => item.message.startsWith("anthropic/claude-opus-5.5: ")).length > 0, true);
  for (const id of asked) assert.equal(checkResult(settings, store, parseSpec(id)!), false);
  assert.deepEqual(checkedPool(settings, store, spec), []);
});

// Intent: a forced check reports what that run saw, so a transport failure is no pass because an older pass is recorded.
test("a forced pool check does not pass on an earlier recorded pass when this run's request failed", async () => {
  const store = ledger();
  const settings = config();
  const spec = parseSpec("anthropic/auto")!;
  PASSED(store, "anthropic/claude-haiku-5.5", true);
  const unreachable = new StandInModel({ reply: async () => { throw new Error("connection refused"); } });

  const forced = await runPoolChecks(settings, store, spec, (member) => runChecks(settings, { model: unreachable, reasoning: "low" }, member, store), true);

  assert.equal(forced.passed, false);
  // The recorded pass still serves chat: a transient outage does not erase it.
  assert.equal(checkResult(settings, store, parseSpec("anthropic/claude-haiku-5.5")!), true);
});

// Intent: a paid trial refuses Auto Router, before any qualification is paid for.
test("in a paid trial an Auto Router setting is never ready, even with recorded passes", () => {
  const store = ledger();
  const trial = config({ TUBER_TRIAL: "on" });
  PASSED(store, "anthropic/claude-haiku-5.5", true);
  store.setSetting("model", "anthropic/auto");

  assert.equal(checkResult(trial, store, parseSpec("anthropic/auto")!), false);
  assert.deepEqual(checkedPool(trial, store, parseSpec("anthropic/auto")!), []);
  assert.equal(usableModel(trial, store), null);
  assert.equal(modelLine(trial, store), "anthropic/auto (not used in a paid trial)");
  assert.notEqual(typeof captionModel(config(), store), "string");
  assert.equal(typeof captionModel(trial, store), "string");
});

// Intent: the status names the model that answered the gateway it describes, never another gateway's.
test("status shows a responder only for the gateway that received the request", () => {
  const store = ledger();
  PASSED(store, "anthropic/claude-haiku-5.5", true);
  store.setSetting("model", "anthropic/auto");
  store.setRoutedModel("0123456789abcdef0123456789abcdef/old", "anthropic/claude-haiku-5.5");

  assert.match(modelLine(config(), store), /last answered by none yet/);
  store.setRoutedModel("0123456789abcdef0123456789abcdef/tuber", "anthropic/claude-haiku-5.5");
  assert.match(modelLine(config(), store), /last answered by anthropic\/claude-haiku-5\.5/);
  // A late answer on the old gateway, after the current one's, changes nothing here.
  store.setRoutedModel("0123456789abcdef0123456789abcdef/old", "anthropic/claude-opus-5.5");
  assert.match(modelLine(config(), store), /last answered by anthropic\/claude-haiku-5\.5/);
});

// Intent: restarting after the upgrade keeps what was said and the briefings sent, as every restart does.
test("an identity from before company isolation was dropped moves to the gateway's, keeping the conversation's record and the briefing index", () => {
  for (const company of ["anthropic", ""]) moveLegacy(company);
});

function moveLegacy(company: string) {
  const store = ledger();
  const gatewayKey = "0123456789abcdef0123456789abcdef/tuber";
  store.reconcileChat(`${company}@${gatewayKey}`);
  store.setSetting("chat_living", JSON.stringify({ scope: `bot/1/${company}@${gatewayKey}/3`, file: "chat-0123456789abcdef.sqlite", last: 5 }));
  store.addSnapshot({ chatId: 1, messageId: 9, provider: `bot/1/${company}@${gatewayKey}/3`, name: "rust", title: "Rust", kind: "briefing", sentAt: "2026-12-18T12:00:00.000Z", claims: [], sources: [] });

  store.reconcileChat(gatewayKey);

  assert.deepEqual(JSON.parse(store.setting("chat_living")!), { scope: `bot/1/${gatewayKey}/3`, file: "chat-0123456789abcdef.sqlite", last: 5 });
  assert.equal(store.snapshots(1, `bot/1/${gatewayKey}/3`, "2000-01-01T00:00:00Z").length, 1);
  store.reconcileChat("another/gateway");
  assert.equal(store.setting("chat_living"), undefined);
}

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

// Intent: Auto Router's session id is a random value per conversation; a job is no conversation, and a call that outlives /new keeps its id.
test("a job gets a session id of its own and a conversation's model keeps the id it was built with", async () => {
  const store = ledger();
  PASSED(store, "anthropic/claude-haiku-5.5", true);
  const requests = gateway("anthropic/claude-haiku-5.5");
  const spec = parseSpec("anthropic/auto")!;
  const conversation = store.chatSession("bot/1/gateway/0");

  const held = makeModel(config(), store, spec, conversation);
  store.renewChatSession();
  for (const model of [held, makeModel(config(), store, spec), makeModel(config(), store, spec)]) {
    await askModel(model, { content: "hello", maxTokens: 100 });
  }

  const ids = requests.map((request) => request.headers.get("cf-aig-session-id"));
  assert.equal(ids[0], conversation);
  assert.equal(new Set(ids).size, 3);
  assert.ok(!ids.includes(store.chatSession("bot/1/gateway/0")));
});
