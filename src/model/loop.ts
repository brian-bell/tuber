import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { AssistantMessage, TextContent, ToolCall } from "@earendil-works/pi-ai";
import { type Cursor, type EntryId, createRegistry, defineExtension, defineTool, Harness, MemoryStorage, section, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { z } from "zod";
import { refused } from "../kernel/kernel.js";
import { usageOf, type Tally } from "./call.js";
import type { Model } from "./providers.js";

// The words code writes for the reply while one tool call runs. They ride in the call's result details, which pi
// stores in the run's file and never sends to the model, so a reply can be composed again after a restart.
export interface Sink {
  outputs: string[];
  failures: string[];
  facts: string[];
}

// One tool of a loop: its schema as zod, and what it does with an input that passed it.
export interface LoopTool {
  name: string;
  description: string;
  schema: z.ZodType;
  // A tool that only reads may run again when a restart cut it off; any other is not run again, and the model is told it was interrupted.
  replaySafe?: boolean;
  run(input: unknown, sink: Sink): Promise<unknown>;
}

// Where a run is kept: its own SQLite file, and the id the run is submitted under, which finds the same submission after a restart.
export interface RunStore {
  file: string;
  requestId: string;
}

export interface LoopRequest {
  instructions: string;
  message: string;
  tools: LoopTool[];
  // Tool rounds a run takes at most: the round that reaches it still runs its tools, then the run ends.
  maxTurns: number;
  maxTokens: number;
  signal: AbortSignal;
  // Without a store the run lives in memory and nothing of it outlives the call.
  store?: RunStore;
  // The input's own entry, so the file carries what code needs of it (its Telegram number, when it was said) beside the words the model reads.
  entry?: { kind: string; data?: Record<string, string | number | boolean | null> };
  // A file that holds a conversation which goes on after this run: the model setting now applies to it, and what the result reads is only
  // the answers after this run's input, never the ones before it.
  living?: boolean;
  // Called with what the tool calls wrote, also when the run ends unanswered or fails: what code already told the owner is not lost with the answer.
  onSinks?: (sinks: Sink[]) => void;
}

export interface LoopResult {
  // The words of the last answer, empty when the run ended on a tool round.
  text: string;
  // Whether the model called at least one tool, a call that failed its schema included.
  called: boolean;
  // The output limit stopped an answer.
  cutOff: boolean;
  usage: Tally;
  // What each tool call put in its result details, in the order the results were written.
  sinks: Sink[];
}

const context = BACKGROUND_CONTEXT;

// Opens the run's file, owner-only: SQLite gives the -wal and -shm files the mode of the database file. A file the library
// refuses is deleted and made again, since a run holds nothing the ledger cannot start over.
export async function openStore(store: RunStore): Promise<Storage> {
  mkdirSync(dirname(store.file), { recursive: true, mode: 0o700 });
  const attempt = async () => {
    if (!existsSync(store.file)) closeSync(openSync(store.file, "a", 0o600));
    chmodSync(store.file, 0o600);
    return openNodeSqliteStorage(store.file);
  };
  try {
    return await attempt();
  } catch (err) {
    if (!refused(err)) throw err;
    for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(store.file + suffix, { force: true });
    return attempt();
  }
}

// A model that calls tools, run in a pi durable Harness. With a store the run is a conversation in its own file:
// a restart finds it again, a finished run is answered from the file without a request, and a run a restart cut off is
// continued once. Without one the Harness is on memory storage and nothing outlives the call. No retry and no
// compaction, so one request is one request, and every request goes through the model's own client with its output limit.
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
          ...(tool.replaySafe ? { replay: "safe" as const } : {}),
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
            const sink: Sink = { outputs: [], failures: [], facts: [] };
            const result = await tool.run(args, sink);
            return { output: [{ type: "text", text: JSON.stringify(result ?? null) }], details: sink as never };
          },
        }),
      ),
    }),
  );
  const harness = await Harness.open(request.store ? await openStore(request.store) : new MemoryStorage(), { models: client.models, registry, settings: { retry: { maxRetries: 0 }, compaction: { enabled: false } } }, context);
  try {
    const agent = { model: { provider: client.definition.provider, modelId: client.definition.id }, thinkingLevel: model.reasoning, maxTurns: request.maxTurns } as const;
    const conversation = await harness.root(context, { agent });
    // The root keeps the agent it was made with; a conversation that lives across messages follows the model setting of each one.
    if (request.living) await conversation.configure(agent, context);
    const stop = () => void conversation.abort(context).catch(() => undefined);
    request.signal.addEventListener("abort", stop, { once: true });
    // Every answer counts toward the tokens, and only the one the settlement names is the final answer.
    const read = async () => {
      const answers: { id: EntryId; message: AssistantMessage }[] = [];
      const sinks: Sink[] = [];
      for (let cursor: Cursor | undefined; ; ) {
        const page = await conversation.entries({ order: "ascending" }, 100, cursor, context);
        for (const entry of page.items) {
          if (request.living && entry.kind === (request.entry?.kind ?? "pi.user")) {
            answers.length = 0;
            sinks.length = 0;
          }
          if (entry.kind === "pi.tool-result") {
            for (const message of (entry.model ?? []) as unknown as { role: string; details?: Sink }[]) if (message.role === "toolResult" && message.details) sinks.push(message.details);
            continue;
          }
          if (entry.kind !== "pi.assistant") continue;
          for (const message of (entry.model ?? []) as AssistantMessage[]) answers.push({ id: entry.id, message });
        }
        if (!page.next) break;
        cursor = page.next;
      }
      return { answers, sinks };
    };
    let settled;
    try {
      // A deadline that passed while the Harness was being set up fires no event for a listener added after it.
      if (request.signal.aborted) throw request.signal.reason ?? new Error("the request was aborted");
      // Admission waits in pi's own queue; bound to the deadline, work that waited past it is never admitted.
      const live = withAbortSignal(request.signal, context);
      // The same request id finds the submission an earlier process made, so a reopened file is never given the message twice.
      settled = await (await conversation.submit({ type: "input", content: request.message, ...(request.entry ? { entry: request.entry } : {}), ...(request.store ? { requestId: request.store.requestId } : {}) }, live)).wait(live);
      // A restart cut the model's request off: the one continue a run has, which the caller allows only for a run cut off once.
      if (request.store && settled.status === "unanswered" && settled.reason === "interrupted") settled = await (await conversation.submit({ type: "continue" }, live)).wait(live);
    } catch (error) {
      await read().then(({ sinks }) => request.onSinks?.(sinks), () => undefined);
      if (request.signal.aborted) throw request.signal.reason ?? error;
      throw error;
    } finally {
      request.signal.removeEventListener("abort", stop);
    }
    const { answers, sinks } = await read();
    request.onSinks?.(sinks);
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
      sinks,
    };
  } finally {
    await harness.close(context);
  }
}
