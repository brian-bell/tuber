import type { ImageContent, StopReason, TextContent, Tool, ToolCall } from "@earendil-works/pi-ai";
import type { Model } from "./providers.js";

export interface Tally {
  input: number;
  output: number;
}

export interface Reply {
  text: string;
  stopReason: StopReason;
  // The output limit stopped the answer, so it may be only the start of one.
  cutOff: boolean;
  usage: Tally;
  toolCalls: ToolCall[];
}

export interface Request {
  system?: string;
  content: string | (TextContent | ImageContent)[];
  maxTokens: number;
  signal?: AbortSignal;
  tools?: Tool[];
}

// The tokens a request cost: what went in counts the cached part too, as the gateway bills it.
export function usageOf(usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number }): Tally {
  return { input: usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0), output: usage.output };
}

// One request, no tools, one attempt, streamed. pi's client returns a failure as a message with the
// stop reason error or aborted, never throws it, so this throws it: a caller never reads the words of a
// failed reply as an answer.
export async function ask(model: Model, request: Request): Promise<Reply> {
  const message = await model.model.models.completeSimple(
    model.model.definition,
    {
      ...(request.system === undefined ? {} : { systemPrompt: request.system }),
      ...(request.tools ? { tools: request.tools } : {}),
      messages: [{ role: "user", content: request.content, timestamp: Date.now() }],
    },
    { maxTokens: request.maxTokens, reasoning: model.reasoning, ...(request.signal ? { signal: request.signal } : {}) },
  );
  if (message.stopReason === "error") throw new Error(message.errorMessage || "the model failed");
  if (message.stopReason === "aborted") throw request.signal?.aborted ? (request.signal.reason ?? new Error("the request was aborted")) : new Error(message.errorMessage || "the request was aborted");
  const text = message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("");
  return { text, stopReason: message.stopReason, cutOff: message.stopReason === "length", usage: usageOf(message.usage), toolCalls: message.content.filter((block): block is ToolCall => block.type === "toolCall") };
}
