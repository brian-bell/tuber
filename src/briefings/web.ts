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
import { assertPublic } from "./probe.js";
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
  // Whether the words are statements checked against pages or items the run read, and not a refusal, a failure or a bare list.
  checked: boolean;
}

const line = (text: string): WebResult => ({ text, line: true, checked: false });

// A prompt that asks in words for a lookup, which a run that cannot search must say it did not do, not answer from memory.
const EXPLICIT = /^\s*(?:please\s+)?(?:look\s*up|search(?:\s+the\s+web)?\s+for|google|find\s+out)\b/i;
const asksToLook = (prompt: string): boolean => asksForCurrent(prompt) || EXPLICIT.test(prompt) || extractUrls(prompt).length > 0;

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
    try {
      const out = await lastThirtyDays({ ...web.last30, now: live, totalMs: LAST30_LIMITS.totalMs }, asked.query, AbortSignal.timeout(LAST30_LIMITS.totalMs));
      return { text: out.text, line: false, checked: out.answered };
    } catch (err) {
      return line(`The ${name} routine's 30-day look-up failed: ${errorText(err)}.`);
    }
  }
  if (web.searchBlocked || !web.choose || !web.lookup) return cannot(web.searchBlocked ?? "search is not set up");

  const url = extractUrls(prompt)[0];
  let request: { text: string; question: string; query?: string; url?: string };
  if (url) {
    try {
      await assertPublic(url, { resolve: web.lookup.resolve });
    } catch (err) {
      return line(`The ${name} routine could not open the link in its prompt: ${errorText(err)}.`);
    }
    const question = prompt.replace(url, "").trim() || prompt;
    // A link needs no search, so what it or the words beside it hold keeps nothing from being opened, as for a typed question.
    request = { text: prompt, question, url };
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
    return { text: out.text, line: false, checked: out.ended.result === "answered" };
  } catch (err) {
    return line(`The ${name} routine's look-up failed: ${errorText(err)}.`);
  }
}
