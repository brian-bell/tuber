// A routine with no saved sources may look its prompt up on the web at its time: Tuber's public lookup for a prompt a page
// would answer, the 30-day engine for a prompt that asks for the last 30 days. The owner's confirmed prompt is their
// word for each run, so these rules match a typed question's (see AGENTS.md); a run that cannot search says why in one line.
import { asksForCurrent, last30Topic } from "../chat/route.js";
import type { Last30Deps } from "../last30/run.js";
import { lastThirtyDays } from "../last30/run.js";
import { chosenQuery, privateMessageReason, publicTopic, notSearched } from "../research/query.js";
import type { Choice } from "../research/chooser.js";
import { RESEARCH_LIMITS } from "../research/limits.js";
import { research, type ResearchDeps } from "../research/run.js";
import type { Ledger } from "../ledger.js";
import { LAST30_LIMITS } from "../last30/limits.js";
import { errorText, log } from "../log.js";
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

// What a web step made: the words to send, which are always code's own for a lookup, or a single line saying why not.
export interface WebResult {
  text: string;
  // One line, because nothing was looked up.
  line: boolean;
}

const line = (text: string): WebResult => ({ text, line: true });

const wantsLast30 = (prompt: string): string | undefined => last30Topic(prompt);

export async function webStep(web: RoutineWeb | undefined, ledger: Ledger, def: BriefingDef, now: Date): Promise<WebResult | undefined> {
  if (!web) return undefined;
  const prompt = def.prompt;
  const at = now.getTime();
  const name = def.title;
  const topic30 = wantsLast30(prompt);
  if (topic30 !== undefined) {
    if (web.last30Blocked || !web.last30) return line(`The ${name} routine asks for the last 30 days, which I did not look up: ${web.last30Blocked ?? "the 30-day engine is not set up"}.`);
    const asked = publicTopic(topic30);
    if ("refused" in asked) return line(`The ${name} routine was not looked up: ${asked.refused}`);
    const controller = AbortSignal.timeout(LAST30_LIMITS.totalMs);
    try {
      const out = await lastThirtyDays({ ...web.last30, now: () => at, totalMs: LAST30_LIMITS.totalMs }, asked.query, controller);
      return { text: out.text, line: false };
    } catch (err) {
      return line(`The ${name} routine's 30-day look-up failed: ${errorText(err)}.`);
    }
  }
  if (web.searchBlocked || !web.choose || !web.lookup) {
    // Nothing can be asked, so only a prompt that plainly asks about something that changes is held back from the plain run.
    return asksForCurrent(prompt) ? line(`The ${name} routine asks for something to be looked up, which I did not do: ${web.searchBlocked ?? "search is not set up"}.`) : undefined;
  }
  const own = ledger.routineSearchesUsed(at, RESEARCH_LIMITS.windowMs);
  if (own >= RESEARCH_LIMITS.routineSearchesPerWindow) {
    if (!asksForCurrent(prompt)) return undefined;
    return line(`The ${name} routine did not look anything up: routines have used their ${RESEARCH_LIMITS.routineSearchesPerWindow} searches for this month.`);
  }
  let choice: Choice;
  try {
    choice = await web.choose(prompt, at, AbortSignal.timeout(10_000));
  } catch (err) {
    log(`the ${def.name} routine's chooser failed: ${errorText(err)}`);
    return undefined;
  }
  if (!choice.look) return undefined;
  const reason = privateMessageReason(prompt);
  if (reason) return line(`The ${name} routine was not looked up. ${notSearched(reason, prompt)}`);
  const proposed = choice.words ? chosenQuery(choice.words) : undefined;
  if (!proposed || "refused" in proposed) return line(`The ${name} routine was not looked up: ${proposed && "refused" in proposed ? proposed.refused : "I could not make a public search for it."}`);
  const deadline = RESEARCH_LIMITS.deadlineMs;
  try {
    const out = await research(
      {
        ...web.lookup,
        reserve: () =>
          ledger.reserveRoutineSearch(at, RESEARCH_LIMITS.searchesPerWindow, RESEARCH_LIMITS.routineSearchesPerWindow, RESEARCH_LIMITS.windowMs)
            ? { ok: true }
            : { ok: false, freeAt: ledger.nextSearchFree(at, RESEARCH_LIMITS.windowMs), why: "routines have used their share of this month's searches, or every search is used" },
        now: () => at,
        deadlineMs: deadline,
      },
      { text: prompt, question: prompt, query: proposed.query },
      AbortSignal.timeout(deadline),
    );
    return { text: out.text, line: false };
  } catch (err) {
    return line(`The ${name} routine's look-up failed: ${errorText(err)}.`);
  }
}
