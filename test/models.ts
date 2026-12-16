import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

type Reply = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

export function says(text: string): Reply {
  return { content: [{ type: "text", text }], finishReason: { unified: "stop", raw: "end_turn" }, usage, warnings: [] };
}

export function calls(toolName: string, input: object): Reply {
  return {
    content: [{ type: "tool-call", toolCallId: `call-${toolName}`, toolName, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls", raw: "tool_use" },
    usage,
    warnings: [],
  };
}

// Calls one tool, then answers once it has the result.
export function callsThenSays(toolName: string, input: object, text: string): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => (prompt.at(-1)!.role === "tool" ? says(text) : calls(toolName, input)),
  });
}

// What a provider's adapter throws for a failure the AI SDK would try again.
export function overloaded(): APICallError {
  return new APICallError({ message: "overloaded", url: "https://api.example.com", requestBodyValues: {}, statusCode: 529, isRetryable: true });
}
