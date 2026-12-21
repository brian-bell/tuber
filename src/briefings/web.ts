// A routine with no saved sources may look its prompt up on the web at its time: Tuber's public lookup for a prompt a page
// would answer, the 30-day engine for a prompt that asks for the last 30 days. The owner's confirmed prompt is their
// word for each run, so these rules match a typed question's (see AGENTS.md); a run that cannot search says why in one line.
import { asksForCurrent, last30Topic } from "../chat/route.js";
import { extractUrls } from "../links.js";
import type { Last30Deps } from "../last30/run.js";
import { lastThirtyDays } from "../last30/run.js";
import { LAST30_LIMITS } from "../last30/limits.js";
import { errorText, log } from "../log.js";
import { chosenQuery, notSearched, privateMessageReason, publicTopic } from "../research/query.js";
import type { Choice } from "../research/chooser.js";
import { RESEARCH_LIMITS } from "../research/limits.js";
import { research, type ResearchDeps } from "../research/run.js";
import type { Ledger } from "../ledger.js";
import type { BriefingDef } from "./types.js";

export interface RoutineWeb {
  // Why no public lookup can start: a paid trial, search not on, or no model. Absent when one can.
  searchBlocked?: string;
  // Why no 30-day answer can start. Absent when one can.
  last30Blocked?: string;
  // The chooser: sees the prompt and the time, nothing else.
  choose?: (prompt: string, now: number, signal: AbortSignal) => Promise<Choice>;
  lookup?: Omit<ResearchDeps, "reserve" | "now" | "progress" | "deadlineMs">;
  last30?: Omit<Last30Deps, "now" | "totalMs">;
}

export interface WebResult {
  // The words to send, all code's own for a lookup.
  text: string;
  // One line, because nothing was looked up.
  line: boolean;
  // What the log and the reply index say of this run: only what it showed.
  note: string;
  // The titles, dates and links code wrote from what the run read: all that is kept of it for later questions. The answer's own words never are.
  facts: string[];
}

const line = (text: string): WebResult => ({ text, line: true, note: "not looked up", facts: [] });

// A routine's web run waits when a question typed in chat holds the browser and engine, or another routine does: chat comes first
// and a scheduled start can wait for the next poll.
export class Deferred extends Error {
  readonly blocker: "chat" | "routine";
  constructor(blocker: "chat" | "routine") {
    super(blocker === "chat" ? "a lookup of the owner's is in progress" : "another routine's lookup is in progress");
    this.blocker = blocker;
  }
}
const HOLD_MS = 4 * 60_000;

const NOTE_CHECKED = "looked up on the web; every statement checked against the pages or items it read";
const NOTE_UNCHECKED = "looked up on the web; nothing was checked, so no answer is stated";
const NOTE_NONE = "not looked up: no search or page answered";

// A prompt that asks in words for a lookup, which a run that cannot search must say it did not do, not answer from memory.
const EXPLICIT = /^\s*(?:please\s+)?(?:look\s*up|search(?:\s+the\s+web)?\s+for|google|find\s+out)\b/i;
// A link counts only when the prompt begins by asking about the page or to read or summarize it; a reminder or a question that only
// mentions one, or says not to open it, does not.
const PAGE_ASK = /^\s*(?:please\s+)?(?:what|who|when|where|why|how|is|are|does|did|has|have|summari[sz]e|read|check|tell|show|give)\b/i;
const REMINDER = /\b(?:remind|reminder|remember)\b/i;
const NOT_OPEN = /\b(?:don'?t|do not|never|without|no need to)\b[^.?!]*\b(?:open|read|visit|fetch|follow|click|look)/i;
export function pageAsked(prompt: string): string | undefined {
  const link = extractUrls(prompt)[0];
  if (!link) return undefined;
  // Only the sentence that holds the link can ask about it: another sentence's question is about something else.
  const sentence = prompt.split(/(?<=[.?!])\s+/).find((one) => one.includes(link)) ?? prompt;
  // Within it, the clause (cut at a dash, semicolon or comma) that holds the link must itself ask about it: a question before an aside
  // such as "— my notes: <link>" is about something else.
  const clause = sentence.split(/\s[—–-]\s|[;,—–]\s*/).find((one) => one.includes(link)) ?? sentence;
  const beside = clause.replace(link, " ").replace(/\s+/g, " ").trim();
  // A link in brackets is an aside, and an instruction not to open it holds wherever in the prompt it stands.
  const at = sentence.indexOf(link);
  const aside = sentence.lastIndexOf("(", at) > sentence.lastIndexOf(")", at);
  return PAGE_ASK.test(beside) && !aside && !REMINDER.test(beside) && !NOT_OPEN.test(prompt) ? link : undefined;
}
const asksToLook = (prompt: string): boolean => asksForCurrent(prompt) || EXPLICIT.test(prompt) || pageAsked(prompt) !== undefined;

export async function webStep(web: RoutineWeb | undefined, ledger: Ledger, def: BriefingDef, clock: () => Date): Promise<WebResult | undefined> {
  if (!web) return undefined;
  const prompt = def.prompt;
  // Only the chooser is given this moment; every stamp and reservation below reads the clock again.
  const began = clock().getTime();
  const live = () => clock().getTime();
  const name = def.title;
  const cannot = (why: string): WebResult | undefined => (asksToLook(prompt) ? line(`The ${name} routine asks for something to be looked up, which I did not do: ${why}.`) : undefined);

  const topic30 = last30Topic(prompt);
  if (topic30 !== undefined) {
    if (web.last30Blocked || !web.last30) return line(`The ${name} routine asks for the last 30 days, which I did not look up: ${web.last30Blocked ?? "the 30-day engine is not set up"}.`);
    const asked = publicTopic(topic30);
    if ("refused" in asked) return line(`The ${name} routine was not looked up: ${asked.refused}`);
    const held = ledger.holdWeb("engine", "routine", live(), HOLD_MS);
    if ("blocker" in held) throw new Deferred(held.blocker);
    try {
      const out = await lastThirtyDays({ ...web.last30, now: live, totalMs: LAST30_LIMITS.totalMs }, asked.query, AbortSignal.timeout(LAST30_LIMITS.totalMs));
      return { text: out.text, line: false, note: out.answered ? NOTE_CHECKED : NOTE_UNCHECKED, facts: out.facts };
    } catch (err) {
      return line(`The ${name} routine's 30-day look-up failed: ${errorText(err)}.`);
    } finally {
      ledger.releaseWeb("engine", "routine", held.token);
    }
  }
  // An instruction not to open the link also keeps a search from opening it as a result: nothing is looked up.
  if (extractUrls(prompt).length > 0 && NOT_OPEN.test(prompt)) return cannot("the prompt says not to open its link");
  if (web.searchBlocked || !web.choose || !web.lookup) return cannot(web.searchBlocked ?? "search is not set up");

  const url = pageAsked(prompt);
  let request: { text: string; question: string; query?: string; url?: string };
  if (url) {
    // Research's own public-address check runs when the page is opened, inside the lookup's deadline. A link needs no search, so what it or
    // the words beside it hold keeps nothing from being opened, as for a typed question.
    request = { text: prompt, question: prompt.replace(url, "").trim() || prompt, url };
  } else {
    if (ledger.routineSearchesUsed(began, RESEARCH_LIMITS.windowMs) >= RESEARCH_LIMITS.routineSearchesPerWindow) {
      return cannot(`routines have used their ${RESEARCH_LIMITS.routineSearchesPerWindow} searches for this month`);
    }
    let choice: Choice;
    try {
      choice = await web.choose(prompt, began, AbortSignal.timeout(10_000));
    } catch (err) {
      log(`the ${def.name} routine's chooser failed: ${errorText(err)}`);
      return cannot("the model could not decide whether a page would answer it");
    }
    if (!choice.look) return undefined;
    const reason = privateMessageReason(prompt);
    if (reason) return line(`The ${name} routine was not looked up. ${notSearched(reason, prompt)}`);
    const proposed = choice.words ? chosenQuery(choice.words) : undefined;
    if (!proposed || "refused" in proposed) return line(`The ${name} routine was not looked up: ${proposed && "refused" in proposed ? proposed.refused : "I could not make a public search for it."}`);
    request = { text: prompt, question: prompt, query: proposed.query };
  }
  const held = ledger.holdWeb("browser", "routine", live(), HOLD_MS);
  if ("blocker" in held) throw new Deferred(held.blocker);
  try {
    const out = await research(
      {
        ...web.lookup,
        // No retry date: the oldest search in the month frees nothing of the routines' own share.
        reserve: () =>
          ledger.reserveRoutineSearch(live(), RESEARCH_LIMITS.searchesPerWindow, RESEARCH_LIMITS.routineSearchesPerWindow, RESEARCH_LIMITS.windowMs)
            ? { ok: true }
            : { ok: false, freeAt: undefined, why: "routines have used their share of this month's searches, or every search is used" },
        now: live,
        deadlineMs: RESEARCH_LIMITS.deadlineMs,
      },
      request,
      AbortSignal.timeout(RESEARCH_LIMITS.deadlineMs),
    );
    const note = out.ended.result === "answered" ? NOTE_CHECKED : out.ended.opened > 0 ? NOTE_UNCHECKED : NOTE_NONE;
    return { text: out.text, line: false, note, facts: out.facts };
  } catch (err) {
    return line(`The ${name} routine's look-up failed: ${errorText(err)}.`);
  } finally {
    ledger.releaseWeb("browser", "routine", held.token);
  }
}
