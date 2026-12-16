import assert from "node:assert/strict";
import { test } from "node:test";
import { generateText } from "ai";
import { createModel, parseSpec } from "../src/model/providers.js";
import { config } from "./fakes.js";

// Intent: the spec, "default anthropic:claude-opus-5-5 at low effort"
// and "no gateway".

test("the default model asks Anthropic directly for Claude Opus 5.5 at low effort", async () => {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const capture: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return Response.json({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  };
  const settings = config();
  const { model, reasoning } = createModel(settings, parseSpec(settings.defaultModel)!, capture);

  await generateText({ model, prompt: "hello", maxOutputTokens: 16_000, ...(reasoning ? { reasoning } : {}) });

  assert.equal(requests[0]!.url, "https://api.anthropic.com/v1/messages");
  assert.equal(requests[0]!.body.model, "claude-opus-5-5");
  assert.deepEqual(requests[0]!.body.output_config, { effort: "low" });
  // This model refuses a request that turns thinking off or sets a budget.
  assert.notEqual((requests[0]!.body.thinking as { type?: string } | undefined)?.type, "disabled");
  assert.doesNotMatch(JSON.stringify(requests[0]!.body), /budget_tokens/);
});

// Intent: the remit's rule "never print tokens": a key crosses the network only
// encrypted.
test("a compatible server's key is not sent over a plain network address", () => {
  const spec = parseSpec("compatible:qwen3")!;
  const env = { TUBER_COMPATIBLE_BASE_URL: "http://192.168.1.20:11434/v1" };

  assert.throws(() => createModel(config({ ...env, TUBER_COMPATIBLE_API_KEY: "compatible-key-000000" }), spec), /must be https/);
  assert.doesNotThrow(() => createModel(config(env), spec));
  assert.doesNotThrow(() =>
    createModel(config({ TUBER_COMPATIBLE_BASE_URL: "http://localhost:11434/v1", TUBER_COMPATIBLE_API_KEY: "compatible-key-000000" }), spec),
  );
});
