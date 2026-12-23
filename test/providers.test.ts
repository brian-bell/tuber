import assert from "node:assert/strict";
import { test } from "node:test";
import { ask } from "../src/model/call.js";
import { DEFAULT_MODEL } from "../src/config.js";
import { runLoop } from "../src/model/loop.js";
import { createModel, parseSpec } from "../src/model/providers.js";
import { INSTRUCTIONS, loopTools, toolDescriptions, type ToolHandlers } from "../src/model/tools.js";
import { config } from "./fakes.js";
import { streamedReply } from "./gateway.js";

const ACCOUNT = "0123456789abcdef0123456789abcdef";

// A recorded chat-completions request, answered as Cloudflare's gateway answers one.
async function record(settings = config(), id = settings.defaultModel) {
  const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const capture: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return streamedReply("ok", { model: id });
  };
  await ask(createModel(settings, parseSpec(id)!, capture), { content: "hello", maxTokens: 16_000 });
  return requests[0]!;
}

// Intent: the spec, "default anthropic/claude-opus-5.5 at low effort", through one gateway.
test("the default model asks Cloudflare's chat-completions address for Claude Opus 5.5 at low effort", async () => {
  const sent = await record();

  assert.equal(DEFAULT_MODEL, "anthropic/claude-opus-5.5");
  assert.equal(sent.url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/v1/chat/completions`);
  assert.equal(sent.body.model, "anthropic/claude-opus-5.5");
  assert.equal(sent.body.reasoning_effort, "low");
  assert.equal(sent.headers.get("authorization"), "Bearer cf-gateway-test-000000");
});

// Intent: the AGENTS.md rule "Cloudflare carries every model request": these headers are on each one.
test("every request names the gateway, the model's own company, one attempt and no logged words", async () => {
  const sent = await record();

  assert.equal(sent.headers.get("cf-aig-gateway-id"), "tuber");
  assert.equal(sent.headers.get("cf-aig-allowed-providers"), "anthropic");
  assert.equal(sent.headers.get("cf-aig-max-attempts"), "1");
  assert.equal(sent.headers.get("cf-aig-collect-log-payload"), "false");
  // Cloudflare credits pay, so no company key is meant to be used.
  assert.equal(sent.headers.get("cf-aig-no-wholesale"), null);
});

test("another company's model names its own company and the configured gateway", async () => {
  const sent = await record(config({ TUBER_CLOUDFLARE_GATEWAY: "elsewhere" }), "openai/gpt-5.6-terra");

  assert.equal(sent.headers.get("cf-aig-gateway-id"), "elsewhere");
  assert.equal(sent.headers.get("cf-aig-allowed-providers"), "openai");
  assert.equal(sent.body.model, "openai/gpt-5.6-terra");
});

// Intent: the spec, "an old setting such as anthropic:claude-opus-5-5 reads as its catalog id".
test("an old provider:model setting reads as its catalog id", () => {
  assert.deepEqual(parseSpec("anthropic:claude-opus-5-5"), { provider: "anthropic", model: "claude-opus-5.5", id: "anthropic/claude-opus-5.5" });
  assert.equal(parseSpec("openai:gpt-5.6-terra")?.id, "openai/gpt-5.6-terra");
  assert.equal(parseSpec("google:gemini-3.8-flash")?.id, "google/gemini-3.8-flash");
  assert.equal(parseSpec("anthropic/claude-opus-5.5")?.id, "anthropic/claude-opus-5.5");
  assert.equal(parseSpec("xai")?.id, "xai/grok-4.7");
  assert.equal(parseSpec("not a model"), null);
  assert.equal(parseSpec("anthropic/"), null);
});

// Intent: the spec, "settings: the account ID, the gateway named tuber and a token".
test("a gateway needs both the account ID and its token", () => {
  const spec = parseSpec(DEFAULT_MODEL)!;

  assert.throws(() => createModel(config({ TUBER_CLOUDFLARE_AI_TOKEN: "" }), spec), /no Cloudflare AI Gateway token/);
  assert.throws(() => config({ CLOUDFLARE_ACCOUNT_ID: "../x" }), /CLOUDFLARE_ACCOUNT_ID/);
  assert.throws(() => config({ TUBER_CLOUDFLARE_GATEWAY: "a/b" }), /TUBER_CLOUDFLARE_GATEWAY/);
});

// Intent: the ask to send every model request through pi's client "with today's body fields and headers apart
// from stream, stream_options, tool_choice and $schema". Today's, read from the client this replaces: a body of
// model, messages, max_tokens, reasoning_effort and, with tools, tools and tool_choice; headers of the token,
// the content type, the four gateway headers and a user agent; no store, no developer role, no client headers.
const GATEWAY = ["cf-aig-allowed-providers", "cf-aig-collect-log-payload", "cf-aig-gateway-id", "cf-aig-max-attempts"];

function names(headers: Headers): string[] {
  return [...headers.keys()].filter((name) => !["accept", "accept-encoding", "content-length", "connection", "host"].includes(name)).sort();
}

test("a one-shot request keeps today's body fields and headers, and only adds streaming", async () => {
  const sent = await record();

  assert.deepEqual(Object.keys(sent.body).sort(), ["max_tokens", "messages", "model", "reasoning_effort", "stream", "stream_options"]);
  assert.equal(sent.body.max_tokens, 16_000);
  assert.equal(sent.body.reasoning_effort, "low");
  assert.deepEqual(sent.body.messages, [{ role: "user", content: "hello" }]);
  assert.deepEqual(names(sent.headers), ["authorization", ...GATEWAY, "content-type", "user-agent"].sort());
  assert.equal(sent.headers.get("user-agent"), "tuber");
  assert.deepEqual([...sent.headers.keys()].filter((name) => name.startsWith("x-stainless-")), []);
});

test("a tool loop request carries the instructions and today's twelve tools and their schemas, without tool_choice", async () => {
  const requests: { headers: Headers; body: Record<string, unknown> }[] = [];
  const capture: typeof fetch = async (_input, init) => {
    requests.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return streamedReply("Fine.", { model: DEFAULT_MODEL });
  };
  const model = createModel(config(), parseSpec(DEFAULT_MODEL)!, capture);
  const never = new Proxy({}, { get: () => async () => ({}) }) as ToolHandlers;

  await runLoop(model, { instructions: INSTRUCTIONS, message: "how are you?", tools: loopTools(never), maxTurns: 4, maxTokens: 1_000, signal: AbortSignal.timeout(10_000) });

  const sent = requests[0]!;
  assert.deepEqual(Object.keys(sent.body).sort(), ["max_tokens", "messages", "model", "reasoning_effort", "stream", "stream_options", "tools"]);
  assert.equal(sent.body.max_tokens, 1_000);
  assert.deepEqual(sent.body.messages, [
    { role: "system", content: INSTRUCTIONS },
    { role: "user", content: "how are you?" },
  ]);
  const tools = sent.body.tools as { type: string; function: { name: string; description: string; parameters: Record<string, unknown> } }[];
  assert.deepEqual(tools.map((tool) => [tool.type, tool.function.name, tool.function.description]), toolDescriptions().map((tool) => ["function", tool.name, tool.description]));
  assert.deepEqual(tools.map((tool) => tool.function.parameters), toolDescriptions().map((tool) => tool.schema));
  assert.deepEqual(names(sent.headers), ["authorization", ...GATEWAY, "content-type", "user-agent"].sort());
});

// Intent: the plan's wire contract "only Tuber's headers": pi's client takes an organization, a project and a key from its
// environment, none of which belongs to the gateway Tuber talks to.
test("headers pi's client takes from its environment never reach the gateway", async () => {
  const before = { ...process.env };
  Object.assign(process.env, { OPENAI_ORG_ID: "org-ambient", OPENAI_PROJECT_ID: "proj-ambient", OPENAI_API_KEY: "sk-ambient-000000" });
  try {
    const sent = await record();

    assert.deepEqual(names(sent.headers), ["authorization", ...GATEWAY, "content-type", "user-agent"].sort());
    assert.equal(sent.headers.get("authorization"), "Bearer cf-gateway-test-000000");
  } finally {
    for (const name of ["OPENAI_ORG_ID", "OPENAI_PROJECT_ID", "OPENAI_API_KEY"]) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
});
