import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type AssistantMessage, type Models, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ModelClient, Watch } from "../src/model/providers.js";

// The stand-in model of every test that is not about the gateway: pi's own faux provider, scripted, and a
// record of what the model was asked. It stands where the client of src/model/providers.ts stands, so what a
// test sends through it passes the same helpers, the same Harness and the same stream handling.

export type Reply = AssistantMessage;

export function says(text: string): Reply {
  return fauxAssistantMessage([fauxText(text)]);
}

export function calls(toolName: string, input: object): Reply {
  return fauxAssistantMessage([fauxToolCall(toolName, input as never, { id: `call-${toolName}` })], { stopReason: "toolUse" });
}

// What pi's client reports for a failure: a reply with the stop reason error, which the callers throw.
export function overloaded(): Reply {
  return fauxAssistantMessage([], { stopReason: "error", errorMessage: "overloaded" });
}

// One request as the model received it: the system message first, then the conversation, as pi names the roles.
export interface Asked {
  prompt: ({ role: string; content?: unknown } & Record<string, unknown>)[];
  tools: { name: string }[] | undefined;
  maxTokens: number | undefined;
  reasoning: string | undefined;
  signal: AbortSignal | undefined;
}

export type Script = Reply | Reply[] | ((asked: Asked) => Reply | Promise<Reply>);

const NOT_SCRIPTED = "the stand-in model was asked without a script";

function asked(context: TranscriptContext, options: { maxTokens?: number; reasoning?: string; signal?: AbortSignal } | undefined, cap: number): Asked {
  const [first, ...rest] = context.messages as unknown as ({ role: string; content?: unknown; sections?: Record<string, string>; toolsAdded?: { name: string }[] } & Record<string, unknown>)[];
  const system = first?.role === "system" ? first : undefined;
  const text = system ? [typeof system.content === "string" ? system.content : "", ...Object.values(system.sections ?? {})].filter(Boolean).join("\n") : "";
  return {
    prompt: [{ role: "system", content: text }, ...(system ? rest : first ? [first, ...rest] : rest)],
    tools: system?.toolsAdded,
    maxTokens: options?.maxTokens ?? cap,
    reasoning: options?.reasoning,
    signal: options?.signal,
  };
}

// The script and the record are shared by every client made from one stand-in, so a test reads one list
// however the code under test capped or watched its copy.
interface Shared {
  script: Script;
  next: number;
  asked: Asked[];
}

export class StandInModel implements ModelClient {
  readonly models: Models;
  readonly definition: ModelClient["definition"];
  private readonly shared: Shared;
  private readonly cap: number;
  private readonly watch: Watch | undefined;

  constructor(options: { reply?: Script } = {}, derived?: { shared: Shared; cap: number; watch: Watch | undefined }) {
    this.shared = derived?.shared ?? { script: options.reply ?? (() => Promise.reject(new Error(NOT_SCRIPTED))), next: 0, asked: [] };
    this.cap = derived?.cap ?? 4_096;
    this.watch = derived?.watch;
    const faux = fauxProvider({ provider: "stand-in" });
    const answer = async (context: TranscriptContext, options?: { maxTokens?: number; reasoning?: string; signal?: AbortSignal }) => {
      const request = asked(context, options, this.cap);
      this.shared.asked.push(request);
      this.watch?.start();
      try {
        return await this.reply(request);
      } catch (error) {
        return fauxAssistantMessage([], { stopReason: "error", errorMessage: error instanceof Error ? error.message : String(error) });
      } finally {
        this.watch?.end();
      }
    };
    faux.setResponses(Array.from({ length: 200 }, () => answer));
    const models = createModels();
    models.setProvider(faux.provider);
    this.models = models;
    this.definition = faux.getModel();
  }

  get asked(): Asked[] {
    return this.shared.asked;
  }

  capped(maxTokens: number): ModelClient {
    return new StandInModel({}, { shared: this.shared, cap: maxTokens, watch: this.watch });
  }

  watched(watch: Watch): ModelClient {
    return new StandInModel({}, { shared: this.shared, cap: this.cap, watch });
  }

  // What the script says to one request, as a function of what was asked.
  async reply(request: Asked): Promise<Reply> {
    const { script } = this.shared;
    if (typeof script === "function") return script(request);
    if (!Array.isArray(script)) return script;
    const one = script[this.shared.next++];
    if (!one) throw new Error("the stand-in model has no more scripted replies");
    return one;
  }
}

// Calls one tool, then answers once it has the result.
export function callsThenSays(toolName: string, input: object, text: string): StandInModel {
  return new StandInModel({ reply: ({ prompt }) => (prompt.at(-1)!.role === "toolResult" ? says(text) : calls(toolName, input)) });
}

// The words of one message of a request, whether it is a string or a list of parts.
export function said(message: { content?: unknown }): string {
  const { content } = message;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part) => (part as { text?: string }).text ?? "").join("") : "";
}
