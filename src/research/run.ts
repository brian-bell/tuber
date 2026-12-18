// One lookup for one owner message: search with public words, open at most three public pages
// in the browser service, and answer from them with links written by code. Every call spends
// from a budget (two searches and three pages a turn, a hundred searches in thirty days), and
// nothing is retried or sent to another provider.
import { stamp, terms } from "../chat/context.js";
import type { ProbeDeps } from "../briefings/probe.js";
import type { Fetch } from "../repair/browser.js";
import type { Search, SearchResult } from "./brave.js";
import { RESEARCH_LIMITS, TOPIC_MARK } from "./limits.js";
import { openPage, type OpenedPage } from "./pages.js";
import { buildEvidence, parseReaderOutput, verifyReading, type Read, type Read1 } from "./reader.js";
import { publicQuery, withTopic } from "./query.js";

export type Reserve = () => { ok: true } | { ok: false; freeAt: number | undefined };

export interface ResearchDeps {
  search: Search;
  page: Fetch;
  resolve: ProbeDeps["resolve"];
  reserve: Reserve;
  // The reader, in excerpts mode only. Metadata mode gives none, so no model is ever called.
  read: Read1 | undefined;
  now: () => number;
}

export interface Request {
  text: string;
  // The topic of the newest earlier lookup in this conversation, for a follow-up.
  topic?: string | undefined;
  // A source of a briefing that failed, when the question is about replacing it.
  failed?: { label: string; url?: string | undefined } | undefined;
}

export interface Outcome {
  text: string;
  // Titles, dates and links as code wrote them, kept in the conversation; never what a model said.
  facts: string[];
}

const SECOND_LEVEL = /^(?:co|com|org|net|gov|ac|edu)$/;

// The name a site is known by: example.co.uk, not docs.example.co.uk.
export function siteOf(url: string): string {
  const labels = new URL(url).hostname.replace(/^www\./, "").toLowerCase().split(".");
  return labels.slice(labels.length >= 3 && SECOND_LEVEL.test(labels.at(-2)!) && labels.at(-1)!.length === 2 ? -3 : -2).join(".");
}

const TALL = new Set(["reddit.com", "quora.com", "pinterest.com", "facebook.com", "x.com", "twitter.com", "medium.com"]);

// Higher is closer to the source: the site of a failed source, a government or university, a status, docs or blog
// site, a project's own host. A forum or social page is below the rest.
export function primaryScore(url: string, question: string, failedUrl?: string): number {
  const u = new URL(url);
  const host = u.hostname.replace(/^www\./, "").toLowerCase();
  const site = siteOf(url);
  let score = 0;
  if (failedUrl && siteOf(failedUrl) === site) score += 4;
  if (/\.(?:gov|edu)(?:\.[a-z]{2})?$/.test(host) || /(?:^|\.)gov\.[a-z]{2}$/.test(host)) score += 2;
  if (/^(?:status|docs|developer|developers|blog|support|help)\./.test(host)) score += 2;
  const label = site.split(".")[0]!;
  if (terms(question).some((word) => word.length >= 4 && label.includes(word))) score += 2;
  if (TALL.has(site)) score -= 2;
  return score;
}

const PRIMARY_AT = 2;

function usable(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  return results.filter((result) => {
    let url: URL;
    try {
      url = new URL(result.url);
    } catch {
      return false;
    }
    if (url.protocol !== "https:") return false;
    const key = `${url.hostname}${url.pathname}`.replace(/\/$/, "");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const dayOf = (iso: string) => iso.slice(0, 10);

function describe(page: OpenedPage, n: number, now: number): string {
  const when = page.published ? `published ${dayOf(page.published)}${now - Date.parse(page.published) > RESEARCH_LIMITS.staleMs ? ", more than 3 days before this check" : ""}` : "no publication date found";
  return `[${n}] ${page.title || new URL(page.url).hostname} (${new URL(page.url).hostname.replace(/^www\./, "")}; ${when}; retrieved ${stamp(page.retrievedAt)})\n${page.url}`;
}

const refs = (pages: number[]) => pages.map((n) => `[${n}]`).join("");

function render(opened: OpenedPage[], failures: string[], read: Read | undefined, mode: "excerpts" | "metadata", note: string[], now: number): string {
  const lines: string[] = [];
  if (read && read.claims.length + read.conflicts.length > 0) {
    lines.push(...read.claims.map((claim) => `${claim.text} ${refs(claim.pages)}`));
    for (const conflict of read.conflicts) lines.push(`The sources disagree: ${conflict.text} ${refs(conflict.pages)}`);
  } else if (opened.length > 0) {
    lines.push(
      mode === "metadata"
        ? "These pages opened and are public. No model read them and I am not stating an answer from them:"
        : "I could not check an answer against what the pages say, so I am not stating one. These pages opened:",
    );
  }
  if (opened.length === 0) lines.push("I could not open any public page for that, so I have no answer.");
  lines.push("", ...note);
  if (read && read.dropped > 0) lines.push(`${read.dropped} statement${read.dropped === 1 ? " was" : "s were"} left out because the pages did not support it.`);
  lines.push(...failures.map((failure) => `Could not open ${failure}`));
  if (opened.length > 0) lines.push("", "Sources:", ...opened.map((page, at) => describe(page, at + 1, now)));
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export async function research(deps: ResearchDeps, request: Request, signal: AbortSignal): Promise<Outcome> {
  const now = deps.now();
  const named = withTopic(request.text, request.topic);
  // A replacement is looked for by the failed source's own name, which is public: it is one of the sources the briefing lists.
  const asked = publicQuery(request.failed && !named.toLowerCase().includes(request.failed.label.toLowerCase()) ? `${named} ${request.failed.label}` : named);
  if ("refused" in asked) return { text: asked.refused, facts: [] };
  const query = asked.query;
  let searches = 0;
  const answerLimit = (freeAt: number | undefined) => `I have used all ${RESEARCH_LIMITS.searchesPerWindow} searches for this month, so I did not look that up${freeAt ? `; the next one is free after ${stamp(freeAt)}` : ""}.`;

  const run = async (q: string): Promise<SearchResult[] | { stop: string }> => {
    if (searches >= RESEARCH_LIMITS.searchesPerTurn) return { stop: "" };
    const taken = deps.reserve();
    if (!taken.ok) return { stop: answerLimit(taken.freeAt) };
    searches++;
    try {
      return usable(await deps.search(q, signal));
    } catch (err) {
      if (signal.aborted) throw err;
      return { stop: `The search failed: ${err instanceof Error ? err.message : "it did not answer"}. I did not look anything up, and no other search is tried.` };
    }
  };

  const found = await run(query);
  if ("stop" in found) return { text: found.stop, facts: [] };
  const rank = (list: SearchResult[]) => [...list].sort((a, b) => primaryScore(b.url, query, request.failed?.url) - primaryScore(a.url, query, request.failed?.url));
  let ranked = rank(found);
  // The second search goes for the source itself, only when the first found none or nothing at all.
  if (!ranked.some((result) => primaryScore(result.url, query, request.failed?.url) >= PRIMARY_AT)) {
    const more = await run(`${query} official`);
    if (!("stop" in more)) ranked = rank(usable([...ranked, ...more]));
    else if (more.stop && ranked.length === 0) return { text: more.stop, facts: [] };
  }
  if (ranked.length === 0) return { text: `The search found no public page for “${query}”, so I have no answer.`, facts: [`${TOPIC_MARK} "${query}" (searched ${stamp(now)}; no result)`] };

  // The three best-ranked pages are opened together, each once; a failure is reported and none is retried.
  const chosen = ranked.slice(0, RESEARCH_LIMITS.fetchesPerTurn);
  const settled = await Promise.all(chosen.map((result) => openPage(deps.page, deps.resolve, result.url, now, signal)));
  const opened: OpenedPage[] = [];
  const failures: string[] = [];
  settled.forEach((result, at) => {
    if ("page" in result) opened.push(result.page);
    else failures.push(`${new URL(chosen[at]!.url).hostname}: ${result.failed}`);
  });

  const note: string[] = [];
  if (request.failed) note.push(`These are suggestions only: I changed nothing${request.failed.url ? ` about ${request.failed.label}` : ""}. To replace a saved source, say so plainly.`);
  const sameSite = request.failed?.url ? opened.filter((page) => siteOf(page.url) === siteOf(request.failed!.url!)) : [];
  if (request.failed?.url && opened.length > 0) note.push(sameSite.length > 0 ? `${sameSite.length} of these pages are on the same site as the source that failed.` : "None of these pages is on the same site as the source that failed.");

  let read: Read | undefined;
  if (deps.read && opened.length > 0) {
    const evidence = buildEvidence(query, opened, now);
    try {
      read = verifyReading(parseReaderOutput(await deps.read(evidence.text, signal)), evidence);
    } catch (err) {
      if (signal.aborted) throw err;
      note.push(`The reader could not be used (${err instanceof Error ? err.message : "it failed"}), so there is no written answer.`);
    }
  }
  // When no page carries a date, or all are old, the answer says so beside its sources.
  if (opened.length > 0 && opened.every((page) => !page.published)) note.push("No page gives a publication date, so I cannot say how current this is.");
  else if (opened.length > 0 && opened.every((page) => page.published && now - Date.parse(page.published) > RESEARCH_LIMITS.staleMs)) note.push("Every page with a date is more than 3 days old, so this may be out of date.");

  const facts = [`${TOPIC_MARK} "${query}" (retrieved ${stamp(now)})`, ...opened.map((page) => `"${page.title || new URL(page.url).hostname}" (${page.published ? `published ${dayOf(page.published)}` : "undated"}) ${page.url}`)];
  const mode = deps.read ? "excerpts" : "metadata";
  return { text: render(opened, failures, read, mode, note, now), facts };
}
