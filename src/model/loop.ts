import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { AssistantMessage, TextContent, ToolCall } from "@earendil-works/pi-ai";
import { type Cursor, type EntryId, createRegistry, defineExtension, defineTool, Harness, MemoryStorage, section } from "@earendil-works/pi-durable";
import { z } from "zod";
import { usageOf, type Tally } from "./call.js";
import type { Model } from "./providers.js";

// One tool of a loop: its schema as zod, and what it does with an input that passed it.
export interface LoopTool {
  name: string;
  description: string;
  schema: z.ZodType;
  run(input: unknown): Promise<unknown>;
}

export interface LoopRequest {
  instructions: string;
  message: string;
  tools: LoopTool[];
  // Tool rounds a run takes at most: the round that reaches it still runs its tools, then the run ends.
  maxTurns: number;
  maxTokens: number;
  signal: AbortSignal;
}

export interface LoopResult {
  // The words of the last answer, empty when the run ended on a tool round.
  text: string;
  // Whether the model called at least one tool, a call that failed its schema included.
  called: boolean;
  // The output limit stopped an answer.
  cutOff: boolean;
  usage: Tally;
}

const context = BACKGROUND_CONTEXT;

// A model that calls tools, run in a pi durable Harness on memory storage: nothing of it outlives the
// call. No retry and no compaction, so one request is one request, and every request goes through
// the model's own client with its output limit.
export async function runLoop(model: Model, request: LoopRequest): Promise<LoopResult> {
  // A deadline that has passed stops the run before it can reach the model.
  if (request.signal.aborted) throw request.signal.reason ?? new Error("the request was aborted");
  const client = model.model.capped(request.maxTokens);
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "tuber",
      // Untagged, so the model reads the instructions as written and not wrapped in the Harness's own tags.
      sections: [section("preamble", () => request.instructions, { tag: false })],
      tools: request.tools.map((tool) =>
        defineTool({
          name: tool.name,
          description: tool.description,
          parameters: z.toJSONSchema(tool.schema) as never,
          // The Harness coerces arguments to the schema's types before it runs a tool, so the check that
          // a call is well-formed happens on what the model wrote; a failure is the call's error result.
          prepareArguments: (args: unknown) => {
            const input = tool.schema.safeParse(args);
            if (!input.success) throw new Error(input.error.message);
            return input.data as never;
          },
          // The Harness cuts a tool's text at 50 KiB by default; a result is read whole, as it always was.
          outputLimits: { maxBytes: Number.MAX_SAFE_INTEGER, maxLines: Number.MAX_SAFE_INTEGER },
          execute: async (args: unknown) => {
            const result = await tool.run(args);
            return { output: [{ type: "text", text: JSON.stringify(result ?? null) }] };
          },
        }),
      ),
    }),
  );
  const harness = await Harness.open(new MemoryStorage(), { models: client.models, registry, settings: { retry: { maxRetries: 0 }, compaction: { enabled: false } } }, context);
  try {
    const conversation = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider: client.definition.provider, modelId: client.definition.id }, thinkingLevel: model.reasoning, maxTurns: request.maxTurns },
      },
      context,
    );
    const stop = () => void conversation.abort(context).catch(() => undefined);
    request.signal.addEventListener("abort", stop, { once: true });
    let settled;
    try {
      // A deadline that passed while the Harness was being set up fires no event for a listener added after it.
      if (request.signal.aborted) throw request.signal.reason ?? new Error("the request was aborted");
      // Admission waits in pi's own queue; bound to the deadline, work that waited past it is never admitted.
      const live = withAbortSignal(request.signal, context);
      settled = await (await conversation.submit({ type: "input", content: request.message }, live)).wait(live);
    } catch (error) {
      if (request.signal.aborted) throw request.signal.reason ?? error;
      throw error;
    } finally {
      request.signal.removeEventListener("abort", stop);
    }
    // Every answer counts toward the tokens, and only the one the settlement names is the final answer.
    const answers: { id: EntryId; message: AssistantMessage }[] = [];
    for (let cursor: Cursor | undefined; ; ) {
      const page = await conversation.entries({ order: "ascending" }, 100, cursor, context);
      for (const entry of page.items) {
        if (entry.kind !== "pi.assistant") continue;
        for (const message of (entry.model ?? []) as AssistantMessage[]) answers.push({ id: entry.id, message });
      }
      if (!page.next) break;
      cursor = page.next;
    }
    const usage = answers.reduce<Tally>((sum, { message }) => ({ input: sum.input + usageOf(message.usage).input, output: sum.output + usageOf(message.usage).output }), { input: 0, output: 0 });
    if (settled.status === "unanswered" && settled.reason !== "turn_limit") {
      if (request.signal.aborted) throw request.signal.reason ?? new Error("the request was aborted");
      throw new Error(typeof settled.detail === "string" ? settled.detail : `the model did not answer (${settled.reason})`);
    }
    const called = answers.some(({ message }) => message.content.some((block): block is ToolCall => block.type === "toolCall"));
    const last = settled.status === "done" ? answers.find(({ id }) => id === settled.answer)?.message : undefined;
    return {
      text: last ? last.content.filter((block): block is TextContent => block.type === "text").map((block) => block.text).join("") : "",
      called,
      cutOff: last?.stopReason === "length",
      usage,
    };
  } finally {
    await harness.close(context);
  }
}
