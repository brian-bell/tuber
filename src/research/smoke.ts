// `tuber-run search-check`: shows on the installed machine that the search provider and the public browser service
// answer, before the owner turns search on. It runs with TUBER_SEARCH unset and changes no setting. The queries and the
// pages are fixed and public, no model or chat is involved, and the searches are spent from a lookup's own allowance.
import { resolveAll, type ProbeDeps } from "../briefings/probe.js";
import type { Config } from "../config.js";
import type { Ledger } from "../ledger.js";
import { errorText, redact } from "../log.js";
import { browserFetch } from "../repair/browser.js";
import { braveSearch } from "./brave.js";
import { RESEARCH_LIMITS } from "./limits.js";
import { openPage } from "./pages.js";

const QUERIES = ["Boston weather", "GitHub status", "Rust release"];
const PAGE = "https://example.com/";
// A page that keeps loading after its text is there, so the check shows that the browser service reads what has loaded
// by its time budget, not only a page that settles at once.
const BUSY_PAGE = "https://www.theverge.com/";
// Brave counts a plan's pace over a sliding second, and its refusal for pace reads here as a used-up plan.
const PAUSE_MS = 1_100;

export interface Outside {
  send?: typeof fetch;
  resolve?: ProbeDeps["resolve"];
  pauseMs?: number;
}

export async function searchSmoke(config: Config, ledger: Ledger, print: (line: string) => void, outside: Outside = {}): Promise<boolean> {
  if (config.trial) throw new Error("a paid trial never searches, so there is nothing to check");
  let passed = true;
  const say = (ok: boolean, what: string, detail: string) => {
    if (!ok) passed = false;
    print(redact(`${ok ? "pass" : "FAIL"}  ${what}  ->  ${detail}`));
  };

  const search = config.braveKey ? braveSearch(config.braveKey, outside.send) : undefined;
  if (!search) say(false, "search", "TUBER_BRAVE_API_KEY is not set");
  for (const [at, query] of search ? QUERIES.entries() : []) {
    const what = `search ${at + 1} of ${QUERIES.length} (${query})`;
    if (at > 0) await new Promise((resolve) => setTimeout(resolve, outside.pauseMs ?? PAUSE_MS));
    let links = 0;
    let trouble = "the search provider answered with no links";
    if (ledger.reserveSearch(Date.now(), RESEARCH_LIMITS.searchesPerWindow, RESEARCH_LIMITS.windowMs)) {
      try {
        links = (await search!(query, AbortSignal.timeout(RESEARCH_LIMITS.deadlineMs))).length;
      } catch (err) {
        trouble = errorText(err);
      }
    } else trouble = `all ${RESEARCH_LIMITS.searchesPerWindow} searches allowed in 30 days are used, so it was not sent`;
    say(links > 0, what, links > 0 ? `links found: ${links}` : trouble);
    // What stopped one search would stop the next, which would only spend more of the allowance.
    if (links === 0) break;
  }

  for (const page of [PAGE, BUSY_PAGE]) {
    const what = `${page} through the public browser service`;
    try {
      // A lookup's own time for one page: a service too slow for a lookup fails here too.
      const opened = await openPage(browserFetch(config.browserPublicSocket), outside.resolve ?? resolveAll, page, Date.now, AbortSignal.timeout(RESEARCH_LIMITS.pageMs));
      if ("page" in opened) say(true, what, "opened and read");
      else say(false, what, opened.failed);
    } catch (err) {
      say(false, what, errorText(err));
    }
  }
  print(`search-check: ${passed ? "passed" : "FAILED"} (no setting was changed)`);
  return passed;
}
