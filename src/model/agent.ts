import { generateText, isStepCount, type ModelMessage } from "ai";
import { BriefingChat } from "../briefings/chat.js";
import { ChangeError } from "../briefings/edit.js";
import { LookupError } from "../briefings/lookup.js";
import { ProbeError } from "../briefings/probe.js";
import { deleteTarget } from "../command.js";
import type { DeleteGate } from "../gate.js";
import { formatImport, publicReadingUrl, type Importer } from "../importer.js";
import { advisoryFacts, diagnosisFacts, inboxFacts, inboxItemFacts, notesFacts, readingFacts, savedFacts, versionFacts } from "../chat/facts.js";
import { errorText } from "../log.js";
import type { ReadingLite } from "../readinglite.js";
import type { Model } from "./providers.js";
import { buildTools, INSTRUCTIONS, READING_TOOLS, type ToolHandlers } from "./tools.js";

// A turn is at most this many requests, none retried, each with at most this much
// output. What goes in, tool results included, is not limited, so neither is what
// a message can cost.
const MAX_STEPS = 4;
export const MAX_OUTPUT_TOKENS = 1_000;

export interface AgentDeps {
  client: ReadingLite;
  importer: Importer;
  gate: DeleteGate;
  baseUrl: string;
  status: () => Promise<string>;
  briefings: BriefingChat;
  // False when the message was forwarded or composed by an inline bot: it may be
  // looked up from, but it cannot propose a change, run a routine or ask to
  // delete a reading.
  typed?: boolean;
}

// The model sees titles, sizes and results, never body text.
function withoutText(item: Record<string, unknown>): Record<string, unknown> {
  const { markdown: _markdown, ...rest } = item;
  return rest;
}

function diagnosis(full: Record<string, unknown>): Record<string, unknown> {
  const manifest = (full.manifest ?? {}) as Record<string, unknown>;
  const attempts = Array.isArray(full.attempts) ? (full.attempts as Record<string, unknown>[]) : [];
  return {
    status: manifest.status,
    url: manifest.url,
    error: manifest.error,
    attempts: attempts.slice(0, 5).map(({ status, stage, error, started_at }) => ({ status, stage, error, started_at })),
  };
}

const HOW_TO_DELETE = "To delete a reading, send: delete <its link>. One at a time.";

export function liveHandlers(deps: AgentDeps, outputs: string[], failures: string[], text: string, facts: string[] = []): ToolHandlers {
  const target = deleteTarget(text);
  let asked = false;
  // A tool that fails tells the model why, so it can say so.
  const guard = async (run: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await run();
    } catch (err) {
      failures.push(errorText(err));
      return { error: errorText(err) };
    }
  };
  // What the person is told for a refusal is written by code, never by the model.
  const refusal = async (run: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof ChangeError || err instanceof LookupError || err instanceof ProbeError) {
        outputs.push(err.message);
        return { error: err.message };
      }
      failures.push(errorText(err));
      return { error: errorText(err) };
    }
  };
  const typed = deps.typed !== false;
  // One question at a time: a second would replace the first, which the person was shown.
  let acted = false;
  const once = (run: () => Promise<string>) => async () => {
    if (acted) return { asked: true };
    acted = true;
    try {
      outputs.push(await run());
    } catch (err) {
      acted = false;
      throw err;
    }
    return { done: true, note: "The person has been shown the result. Nothing changes until they say yes." };
  };
  const lookup = (found: { text: string; model: unknown }) => {
    outputs.push(found.text);
    return found.model;
  };
  // What a lookup returned, as facts the chat may recall: written by code from the model-facing result.
  const remember = (model: unknown, factsOf: (model: unknown) => string[]) => {
    facts.push(...factsOf(model));
    return model;
  };
  return {
    propose_routine_change: (input) => refusal(once(() => deps.briefings.propose(input, typed))),
    run_routine: (input) => refusal(once(() => deps.briefings.runRoutine(input, typed))),
    latest_version: ({ subject }) => refusal(async () => remember(lookup(await deps.briefings.latestVersion(subject)), versionFacts)),
    release_notes: ({ subject, version }) => refusal(async () => remember(lookup(await deps.briefings.releaseNotes(subject, version)), notesFacts)),
    advisories: ({ ecosystem, package: name }) => refusal(async () => remember(lookup(await deps.briefings.advisories(ecosystem, name)), (found) => advisoryFacts(found, name))),
    import_url: ({ url }) =>
      guard(async () => {
        const result = await deps.importer.import(url);
        outputs.push(formatImport(result));
        facts.push(...savedFacts(result));
        const { id, status, title, existing } = result;
        return { id, status, title, existing, link: result.publicUrl };
      }),
    get_reading: ({ reading_id }) =>
      guard(async () => {
        const reading = await deps.client.getReading(reading_id);
        if (reading) facts.push(...readingFacts(deps.baseUrl, reading_id, reading));
        return reading ? { ...reading, link: publicReadingUrl(deps.baseUrl, reading_id) } : { error: "no such reading" };
      }),
    list_inbox: () =>
      guard(async () => {
        const items = await deps.client.listInbox();
        facts.push(...inboxFacts(deps.baseUrl, items));
        return items.map((item) => ({ ...item, link: `${deps.baseUrl}/inbox/${item.id}` }));
      }),
    get_inbox_item: ({ item_id }) =>
      guard(async () => {
        const item = await deps.client.getInboxItem(item_id);
        facts.push(...inboxItemFacts(deps.baseUrl, item_id, item));
        return withoutText(item);
      }),
    get_diagnostics: ({ reading_id }) =>
      guard(async () => {
        const found = diagnosis(await deps.client.getDiagnostics(reading_id));
        facts.push(...diagnosisFacts(deps.baseUrl, reading_id, found));
        return found;
      }),
    ask_to_delete_reading: ({ reading_id }) =>
      guard(async () => {
        if (reading_id !== target) {
          if (!outputs.includes(HOW_TO_DELETE)) outputs.push(HOW_TO_DELETE);
          return { error: "The person did not ask to delete this one reading by its link or id." };
        }
        if (asked) return { asked: true };
        // Taken before the reading is fetched: calls in one step run together.
        asked = true;
        const question = await deps.gate.ask(reading_id, typed).catch((err: unknown) => {
          asked = false;
          throw err;
        });
        outputs.push(question);
        if (!typed) return { error: question };
        return { asked: true, note: "The person has been asked. Nothing is deleted yet." };
      }),
    status: () => guard(async () => ({ status: await deps.status() })),
  };
}

// The operational route sees the one message and nothing before it: no earlier
// turn, no briefing text, no question it put to the owner. When it calls no tool the
// message was not a request for one, and the answer is undefined: the caller hands the
// same message to the chat. `facts` collects what the tools looked up or saved.
// `routine` is the name of the routine whose message this one replies to, written by code: the
// model sees that name and the one message, not what the routine said.
export async function runTurn(model: Model, deps: AgentDeps, text: string, facts: string[] = [], readOnly = false, routine?: string): Promise<string | undefined> {
  // What tools produced is sent as code wrote it, not as the model retells it.
  const outputs: string[] = [];
  const failures: string[] = [];
  const messages: ModelMessage[] = [{ role: "user", content: routine ? `(This replies to a message from the routine named ${routine}.)\n${text}` : text }];
  try {
    const result = await generateText({
      model: model.model,
      instructions: INSTRUCTIONS,
      messages,
      tools: buildTools(liveHandlers(deps, outputs, failures, text, facts), readOnly ? READING_TOOLS : undefined),
      stopWhen: isStepCount(MAX_STEPS),
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(8 * 60_000),
      ...(model.reasoning ? { reasoning: model.reasoning } : {}),
    });
    const said = result.text.trim();
    if (!result.steps.some((step) => step.toolCalls.length > 0)) return undefined;
    if (outputs.length === 0) return said || "I have no tool for that.";
    return failures.length > 0 && said ? [...outputs, said].join("\n\n") : outputs.join("\n\n");
  } catch (err) {
    // Tuber tries no other model: the setting the owner chose is the only one asked.
    return [...outputs, `Model unavailable: ${errorText(err)}`].join("\n\n");
  }
}
