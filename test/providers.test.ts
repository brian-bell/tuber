import assert from "node:assert/strict";
import { test } from "node:test";
import { generateText } from "ai";
import { DEFAULT_MODEL } from "../src/config.js";
import { createModel, parseSpec } from "../src/model/providers.js";
import { config } from "./fakes.js";

const ACCOUNT = "0123456789abcdef0123456789abcdef";

// A recorded chat-completions request, answered as Cloudflare's gateway answers one.
async function record(settings = config(), id = settings.defaultModel) {
  const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const capture: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return Response.json({
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1,
      model: id,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  };
  const { model, reasoning } = createModel(settings, parseSpec(id)!, capture);
  await generateText({ model, prompt: "hello", maxOutputTokens: 16_000, reasoning, maxRetries: 0 });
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
