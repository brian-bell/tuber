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
import { runLoop, type RunStore, type Sink } from "./loop.js";
import type { Model } from "./providers.js";
import { findWanted, type Wanted } from "../briefings/finder.js";
import { loopTools, INSTRUCTIONS, READING_TOOLS, type ToolHandlers } from "./tools.js";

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
  // The tool-free call that names what a routine should read from the owner's words (briefings/finder.ts), made with the model that runs the tools.
  find?: (message: string, now: Date, signal?: AbortSignal) => Promise<Wanted>;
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

export function liveHandlers(deps: AgentDeps, text: string, signal?: AbortSignal): ToolHandlers {
  const target = deleteTarget(text);
  let asked = false;
  // A tool that fails tells the model why, so it can say so.
  const guard = async (sink: Sink, run: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await run();
    } catch (err) {
      sink.failures.push(errorText(err));
      return { error: errorText(err) };
    }
  };
  // What the person is told for a refusal is written by code, never by the model.
  const refusal = async (sink: Sink, run: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof ChangeError || err instanceof LookupError || err instanceof ProbeError) {
        sink.outputs.push(err.message);
        return { error: err.message };
      }
      sink.failures.push(errorText(err));
      return { error: errorText(err) };
    }
  };
  const typed = deps.typed !== false;
  // One question at a time: a second would replace the first, which the person was shown.
  let acted = false;
  const once = (sink: Sink, run: () => Promise<string>) => async () => {
    if (acted) return { asked: true };
    acted = true;
    try {
      sink.outputs.push(await run());
    } catch (err) {
      acted = false;
      throw err;
    }
    return { done: true, note: "The person has been shown the result. Nothing changes until they say yes." };
  };
  const lookup = (sink: Sink, found: { text: string; model: unknown }) => {
    sink.outputs.push(found.text);
    return found.model;
  };
  // What a lookup returned, as facts the chat may recall: written by code from the model-facing result.
  const remember = (sink: Sink, model: unknown, factsOf: (model: unknown) => string[]) => {
    sink.facts.push(...factsOf(model));
    return model;
  };
  return {
    propose_routine_change: (input, sink) => refusal(sink, once(sink, () => deps.briefings.propose(input, typed, { text, find: deps.find, signal }))),
    run_routine: (input, sink) => refusal(sink, once(sink, () => deps.briefings.runRoutine(input, typed))),
    latest_version: ({ subject }, sink) => refusal(sink, async () => remember(sink, lookup(sink, await deps.briefings.latestVersion(subject)), versionFacts)),
    release_notes: ({ subject, version }, sink) => refusal(sink, async () => remember(sink, lookup(sink, await deps.briefings.releaseNotes(subject, version)), notesFacts)),
    advisories: ({ ecosystem, package: name }, sink) => refusal(sink, async () => remember(sink, lookup(sink, await deps.briefings.advisories(ecosystem, name)), (found) => advisoryFacts(found, name))),
    import_url: ({ url }, sink) =>
      guard(sink, async () => {
        const result = await deps.importer.import(url);
        sink.outputs.push(formatImport(result));
        sink.facts.push(...savedFacts(result));
        const { id, status, title, existing } = result;
        return { id, status, title, existing, link: result.publicUrl };
      }),
    get_reading: ({ reading_id }, sink) =>
      guard(sink, async () => {
        const reading = await deps.client.getReading(reading_id);
        if (reading) sink.facts.push(...readingFacts(deps.baseUrl, reading_id, reading));
        return reading ? { ...reading, link: publicReadingUrl(deps.baseUrl, reading_id) } : { error: "no such reading" };
      }),
    list_inbox: (_input, sink) =>
      guard(sink, async () => {
        const items = await deps.client.listInbox();
        sink.facts.push(...inboxFacts(deps.baseUrl, items));
        return items.map((item) => ({ ...item, link: `${deps.baseUrl}/inbox/${item.id}` }));
      }),
    get_inbox_item: ({ item_id }, sink) =>
      guard(sink, async () => {
        const item = await deps.client.getInboxItem(item_id);
        sink.facts.push(...inboxItemFacts(deps.baseUrl, item_id, item));
        return withoutText(item);
      }),
    get_diagnostics: ({ reading_id }, sink) =>
      guard(sink, async () => {
        const found = diagnosis(await deps.client.getDiagnostics(reading_id));
        sink.facts.push(...diagnosisFacts(deps.baseUrl, reading_id, found));
        return found;
      }),
    ask_to_delete_reading: ({ reading_id }, sink) =>
      guard(sink, async () => {
        if (reading_id !== target) {
          sink.outputs.push(HOW_TO_DELETE);
          return { error: "The person did not ask to delete this one reading by its link or id." };
        }
        if (asked) return { asked: true };
        // Taken before the reading is fetched: calls in one step run together.
        asked = true;
        const question = await deps.gate.ask(reading_id, typed).catch((err: unknown) => {
          asked = false;
          throw err;
        });
        sink.outputs.push(question);
        if (!typed) return { error: question };
        return { asked: true, note: "The person has been asked. Nothing is deleted yet." };
      }),
    status: (_input, sink) => guard(sink, async () => ({ status: await deps.status() })),
  };
}

// The operational route sees the one message and nothing before it: no earlier
// turn, no briefing text, no question it put to the owner. When it calls no tool the
// message was not a request for one, and the answer is undefined: the caller hands the
// same message to the chat. `facts` collects what the tools looked up or saved.
// `routine` is the name of the routine whose message this one replies to, written by code: the
// model sees that name and the one message, not what the routine said.
export async function runTurn(model: Model, deps: AgentDeps, text: string, facts: string[] = [], readOnly = false, routine?: string, store?: RunStore): Promise<string | undefined> {
  // What the tools produced is sent as code wrote it, not as the model retells it. It is read from the tool results' details, which a run's
  // file keeps, so a run a restart finished or cut off is answered from the words it already has.
  let sinks: Sink[] = [];
  // The run's own limit; the tools that make requests stop with it.
  const deadline = AbortSignal.timeout(8 * 60_000);
  const message = routine ? `(This replies to a message from the routine named ${routine}.)\n${text}` : text;
  const words = () => {
    const outputs: string[] = [];
    for (const sink of sinks) for (const line of sink.outputs) if (line !== HOW_TO_DELETE || !outputs.includes(line)) outputs.push(line);
    return { outputs, failures: sinks.flatMap((sink) => sink.failures) };
  };
  try {
    const result = await runLoop(model, {
      instructions: INSTRUCTIONS,
      message,
      tools: loopTools(liveHandlers({ find: (message, now, signal) => findWanted(model, message, now, signal), ...deps }, text, deadline), readOnly ? READING_TOOLS : undefined),
      maxTurns: MAX_STEPS,
      maxTokens: MAX_OUTPUT_TOKENS,
      signal: deadline,
      onSinks: (found) => (sinks = found),
      ...(store ? { store } : {}),
    });
    const said = result.text.trim();
    if (!result.called) return undefined;
    const { outputs, failures } = words();
    if (outputs.length === 0) return said || "I have no tool for that.";
    return failures.length > 0 && said ? [...outputs, said].join("\n\n") : outputs.join("\n\n");
  } catch (err) {
    // Tuber tries no other model: the setting the owner chose is the only one asked.
    return [...words().outputs, `Model unavailable: ${errorText(err)}`].join("\n\n");
  } finally {
    facts.push(...sinks.flatMap((sink) => sink.facts));
  }
}
