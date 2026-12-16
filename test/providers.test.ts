import assert from "node:assert/strict";
import { test } from "node:test";
import { generateText } from "ai";
import { createModel, parseSpec } from "../src/model/providers.js";
import { config } from "./fakes.js";

// Intent: the approved plan, "default anthropic:claude-opus-5-5 at low effort"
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
