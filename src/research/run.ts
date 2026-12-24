// Every lookup opens public pages through the browser service, spends from one shared budget and never tries another provider.
import { stamp, terms } from "../chat/context.js";
import type { ProbeDeps } from "../briefings/probe.js";
import { publishedDay } from "../briefings/time.js";
import type { Fetch } from "../repair/browser.js";
import type { Search, SearchResult } from "./brave.js";
import { NO_FIT, leftOut } from "./fit.js";
import { RESEARCH_LIMITS, TOPIC_MARK } from "./limits.js";
import { availableLinks, numberedLinks, openPage, type OpenedPage } from "./pages.js";
import { buildEvidence, parseReaderOutput, verifyReading, type Read, type Read1 } from "./reader.js";
import { asksForForecast, asksForNow, isFollowUp, MAX_QUERY_CHARS, MAX_QUERY_WORDS, publicQuery } from "./query.js";

// A refusal may say why in its own words, for a caller whose share of the searches is smaller than the month's.
export type Reserve = () => { ok: true } | { ok: false; freeAt: number | undefined; why?: string };

export interface ResearchDeps {
  search: Search;
  page: Fetch;
  resolve: ProbeDeps["resolve"];
  reserve: Reserve;
  // The reader, in excerpts mode only. Metadata mode gives none, so no model is ever called.
  read: Read1 | undefined;
  now: () => number;
  // How long one page may take; the limit unless a test sets it.
  pageMs?: number;
  // The turn's own deadline, which optional steps are cut short before; the limit unless a test sets it.
  deadlineMs?: number;
  progress?: (query: string, searchNumber: number) => Promise<void>;
  // Characters the answer may take when it must go out as one message; absent, it is whole.
  room?: number;
  // What an earlier run of the same lookup, cut off by a restart, left: its limits count across both runs.
  resume?: Progress;
  // Called as the run goes (after each search, and as pages and reader calls are used) with what code wrote of it, so a restart can pick it up.
  checkpoint?: (progress: Progress) => void;
}

// A lookup's progress as code wrote it: counts, and the query and links of each search. Never a passage, a page's text or a reader's words.
export interface Progress {
  searches: number;
  pages: number;
  reads: number;
  found: { query: string; urls: string[] }[];
}

export const NO_PROGRESS: Progress = { searches: 0, pages: 0, reads: 0, found: [] };

export interface Request {
  text: string;
  question?: string;
  query?: string;
  url?: string;
  subject?: string;
  // The topic of the newest earlier lookup in this conversation, for a follow-up.
  topic?: string | undefined;
  // A source of a briefing that failed, when the question is about replacing it.
  failed?: { label: string; url?: string | undefined } | undefined;
}

// What the chooser and code settled about a message before its lookup starts.
export type BrowseRequest = { question: string } & Pick<Request, "query" | "url" | "subject">;

// How a lookup ended, in the fixed words of its journal receipt: counts of pages, never what was asked or read.
export interface Ended {
  result: "answered" | "unanswered" | "no_pages" | "no_results" | "refused" | "limit" | "search_failed";
  opened: number;
  failed: number;
  // Pages that were still loading when their own time ran out.
  slow: number;
  // Pages read by a plain request, and the rest of those opened, read by the browser.
  plain: number;
}

export interface Outcome {
  text: string;
  // False only when the answer could not be made to fit its room and the text is the notice saying so.
  fit?: boolean;
  ended: Ended;
  // The public subject this lookup was about, for a follow-up to search under; set only by code from a query that was sent.
  subject?: string;
  // Titles, dates and links as code wrote them, kept in the conversation; never what a model said.
  facts: string[];
}

const none = (result: Ended["result"]): Ended => ({ result, opened: 0, failed: 0, slow: 0, plain: 0 });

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

// Where a page ended, without the scheme, a leading www or a closing slash.
const sourceKey = (url: string) => {
  const u = new URL(url);
  return `${u.hostname.replace(/^www\./, "")}${u.pathname.replace(/\/$/, "")}${u.search}`;
};

function describe(page: OpenedPage, n: number, now: number): string {
  const when = page.published ? `published ${publishedDay(page.published)}${now - Date.parse(page.published) > RESEARCH_LIMITS.staleMs ? ", more than 3 days before this check" : ""}` : "no publication date found";
  return `[${n}] ${page.title || new URL(page.url).hostname} (${new URL(page.url).hostname.replace(/^www\./, "")}; ${when}; retrieved ${stamp(page.retrievedAt)})\n${page.url}`;
}

const refs = (pages: number[]) => pages.map((n) => `[${n}]`).join("");

interface Statement {
  line: string;
  pages: number[];
}

function render(opened: OpenedPage[], failures: string[], read: Read | undefined, mode: "excerpts" | "metadata", note: string[], now: number, room?: number): { text: string; fit: boolean } {
  const statements: Statement[] = read
    ? [
        ...read.claims.map((claim) => ({ line: `${claim.text} ${refs(claim.pages)}`, pages: claim.pages })),
        ...read.conflicts.map((conflict) => ({ line: `The sources disagree: ${conflict.text} ${refs(conflict.pages)}`, pages: conflict.pages })),
      ]
    : [];
  // `kept` statements and the first `listed` opened pages (or, with statements, the pages they cite); the rest are named as left out.
  const build = (kept: number, listed: number[]): string => {
    const lines: string[] = [];
    if (statements.length > 0) lines.push(...statements.slice(0, kept).map((one) => one.line));
    else if (opened.length > 0) {
      lines.push(
        mode === "metadata"
          ? "These pages opened and are public. No model read them and I am not stating an answer from them:"
          : "I could not check an answer against what the pages say, so I am not stating one. These pages opened:",
      );
    }
    if (opened.length === 0) lines.push("I could not open any public page for that, so I have no answer.");
    lines.push("", ...note);
    if (statements.length > kept) lines.push(leftOut(statements.length - kept, "statement"));
    else if (statements.length === 0 && opened.length > listed.length) lines.push(leftOut(opened.length - listed.length, "page"));
    if (read && read.dropped > 0) lines.push(`${read.dropped} statement${read.dropped === 1 ? " was" : "s were"} left out because the pages did not support it.`);
    lines.push(...failures.map((failure) => `Could not open ${failure}`));
    if (listed.length > 0) lines.push("", "Sources:", ...listed.map((n) => describe(opened[n - 1]!, n, now)));
    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  };
  const all = opened.map((_, at) => at + 1);
  const whole = build(statements.length, all);
  if (room === undefined || whole.length <= room) return { text: whole, fit: true };
  // Whole statements from the end, then the pages only they cited; or, with no statements, whole page entries from the end. Never a cut word.
  if (statements.length > 0) {
    // All checked statements are tried first with only the pages they cite, since an uncited link may be what made the whole too long.
    for (let kept = statements.length; kept >= 1; kept--) {
      const text = build(kept, all.filter((n) => statements.slice(0, kept).some((one) => one.pages.includes(n))));
      if (text.length <= room) return { text, fit: true };
    }
  } else {
    for (let listed = opened.length - 1; listed >= 1; listed--) {
      const text = build(0, all.slice(0, listed));
      if (text.length <= room) return { text, fit: true };
    }
  }
  return { text: NO_FIT, fit: false };
}

export async function research(deps: ResearchDeps, request: Request, signal: AbortSignal): Promise<Outcome> {
  const now = deps.now();
  const started = Date.now();
  // Optional steps (the official-alternative search and the reader) stop at this point, leaving a tenth of the turn to
  // render and send the pages already checked with a notice instead of losing them to the deadline.
  const hardMs = deps.deadlineMs ?? RESEARCH_LIMITS.deadlineMs;
  const softMs = hardMs - Math.floor(hardMs / 10);
  const remaining = () => Math.max(0, softMs - (Date.now() - started));
  const optionalSignal = () => AbortSignal.any([signal, AbortSignal.timeout(remaining())]);
  const note: string[] = [];
  const follows = request.topic !== undefined && isFollowUp(request.text);
  // A replacement is looked for by the failed source's site, which was saved only as a public https address;
  // its label is whatever the owner chose to call it, so it is never sent.
  const host = request.failed?.url ? siteOf(request.failed.url) : undefined;
  // Naming a source to replace sends only its site and fixed words: what the owner typed may hold their own label for it.
  const asked = request.query !== undefined ? { query: request.query } : request.url ? { query: "" } : host ? publicQuery(`${host} official feed`, []) : publicQuery(request.text, follows ? [request.topic!] : []);
  if ("refused" in asked) return { text: asked.refused, facts: [], ended: none("refused") };
  const query = asked.query;
  const question = request.question ?? query;
  const requestedNow = asksForNow(request.question ?? request.text);
  const requestedForecast = asksForForecast(request.question ?? request.text);
  const subject = request.subject ?? (follows ? request.topic! : query);
  const prior = deps.resume ?? NO_PROGRESS;
  const progress: Progress = { searches: prior.searches, pages: prior.pages, reads: prior.reads, found: [...prior.found] };
  const save = () => deps.checkpoint?.(progress);
  // The searches an earlier run made are counted already and are not made again: their links are used as they were.
  const replay = new Map(prior.found.map((one) => [one.query, one.urls]));
  let searches = prior.searches;
  let stopped: Ended["result"] = "search_failed";
  const answerLimit = (freeAt: number | undefined, why?: string) => `${why ? `I did not look that up: ${why}` : `I have used all ${RESEARCH_LIMITS.searchesPerWindow} searches for this month, so I did not look that up`}${freeAt ? `; the next one is free after ${stamp(freeAt)}` : ""}.`;

  const run = async (q: string, via: AbortSignal = signal): Promise<SearchResult[] | { stop: string }> => {
    const kept = replay.get(q);
    if (kept) {
      replay.delete(q);
      return usable(kept.map((url) => ({ url })));
    }
    if (searches >= RESEARCH_LIMITS.searchesPerTurn || q.length > MAX_QUERY_CHARS || q.trim().split(/\s+/).length > MAX_QUERY_WORDS) return { stop: "" };
    const taken = deps.reserve();
    if (!taken.ok) {
      stopped = "limit";
      return { stop: answerLimit(taken.freeAt, taken.why) };
    }
    searches++;
    progress.searches = searches;
    save();
    await deps.progress?.(q, searches).catch(() => {});
    try {
      const results = usable(await deps.search(q, via));
      progress.found.push({ query: q, urls: results.map((result) => result.url) });
      save();
      return results;
    } catch (err) {
      if (signal.aborted) throw err;
      if (via !== signal && via.aborted) return { stop: "" };
      stopped = "search_failed";
      return { stop: `The search failed: ${err instanceof Error ? err.message : "it did not answer"}. I did not look anything up, and no other search is tried.` };
    }
  };

  const found = request.url ? [{ url: request.url }] : await run(query);
  if ("stop" in found) return found.stop ? { text: found.stop, facts: [], ended: none(stopped) } : { text: "I could not make a short public search for that, so I did not look it up.", facts: [], ended: none("refused") };
  const rank = (list: SearchResult[]) => [...list].sort((a, b) => primaryScore(b.url, query, request.failed?.url) - primaryScore(a.url, query, request.failed?.url));
  let ranked = rank(found);
  // The second search goes for the source itself, only when the first found none or nothing at all.
  if (!request.url && !ranked.some((result) => primaryScore(result.url, query, request.failed?.url) >= PRIMARY_AT)) {
    const soft = optionalSignal();
    const more = await run(`${query} official`, soft);
    if (!("stop" in more)) ranked = rank(usable([...ranked, ...more]));
    else if (more.stop && ranked.length === 0) return { text: more.stop, facts: [], ended: none(stopped) };
    if (soft.aborted && !signal.aborted) note.push("The search for an official page took too long, so I stopped it.");
  }
  if (ranked.length === 0) return { text: `The search found no public page for “${query}”, so I have no answer.`, subject, facts: [`${TOPIC_MARK} "${subject}" (searched ${stamp(now)}; no result)`], ended: none("no_results") };

  // Two pages are opened first, together. The third is kept back: after a failure it goes to an official alternative the
  // second search finds, and with no failure it is the next-best page. A failure is reported and nothing is retried.
  const opened: OpenedPage[] = [];
  const failures: string[] = [];
  let slowPages = 0;
  const tried = new Set<string>();
  const openTogether = async (list: SearchResult[]) => {
    for (const result of list) tried.add(result.url);
    progress.pages = prior.pages + tried.size;
    save();
    const settled = await Promise.all(
      list.map(async (result): Promise<Awaited<ReturnType<typeof openPage>>> => {
        // A page opened late in the turn gets only the time left before the optional steps are cut, never more than its own limit.
        const slow = AbortSignal.timeout(Math.max(1, Math.min(deps.pageMs ?? RESEARCH_LIMITS.pageMs, remaining() + Math.floor(hardMs / 20))));
        try {
          return await openPage(deps.page, deps.resolve, result.url, deps.now, AbortSignal.any([signal, slow]));
        } catch (err) {
          if (signal.aborted || !slow.aborted) throw err;
          slowPages++;
          return { failed: "it took too long to open" };
        }
      }),
    );
    let failed = 0;
    settled.forEach((result, at) => {
      if ("page" in result) {
        // Two addresses that end on one page are one source, not two that agree.
        const key = sourceKey(result.page.url);
        if (opened.some((page) => sourceKey(page.url) === key)) return;
        opened.push(result.page);
      } else {
        failed++;
        failures.push(`${new URL(list[at]!.url).hostname}: ${result.failed}`);
      }
    });
    return failed;
  };
  const openBatch = async (list: SearchResult[]) => {
    let failed = 0;
    for (let at = 0; at < list.length; at += RESEARCH_LIMITS.pagesAtOnce) {
      // The turn's first pages open even after a search used up the time: they get the last of it, and the answer has its sources.
      if (prior.pages + tried.size >= RESEARCH_LIMITS.fetchesPerTurn) break;
      if (remaining() === 0 && tried.size > 0) {
        note.push("I ran out of time before opening every page I had picked.");
        break;
      }
      failed += await openTogether(list.slice(at, at + RESEARCH_LIMITS.pagesAtOnce));
    }
    return failed;
  };
  const firstRoundCap = Math.min(3, RESEARCH_LIMITS.fetchesPerTurn);
  const pagesLeft = () => RESEARCH_LIMITS.fetchesPerTurn - prior.pages - tried.size;
  const failedFirst = await openBatch(ranked.slice(0, Math.min(2, firstRoundCap)));
  if (failedFirst > 0 && query && searches < RESEARCH_LIMITS.searchesPerTurn) {
    const soft = optionalSignal();
    const more = await run(searches ? `${query} official` : query, soft);
    if (!("stop" in more)) ranked = rank(usable([...ranked, ...more]));
    else if (more.stop) note.push(more.stop);
    if (soft.aborted && !signal.aborted) note.push("The search for an official alternative took too long, so I stopped it.");
  }
  const rest = ranked.filter((result) => !tried.has(result.url)).slice(0, firstRoundCap - tried.size);
  await openBatch(rest);

  const done = deps.now();
  if (request.failed) note.push(`These are suggestions only: I changed nothing${request.failed.url ? ` about ${request.failed.label}` : ""}. To replace a saved source, say so plainly.`);
  const sameSite = request.failed?.url ? opened.filter((page) => siteOf(page.url) === siteOf(request.failed!.url!)) : [];
  if (request.failed?.url && opened.length > 0) note.push(sameSite.length > 0 ? `${sameSite.length} of these pages are on the same site as the source that failed.` : "None of these pages is on the same site as the source that failed.");

  let read: Read | undefined;
  if (deps.read && opened.length > 0) {
    for (let round = prior.reads; round < 3 && remaining() > 0; round++) {
      const candidates = availableLinks(opened, tried);
      const list = numberedLinks(candidates);
      const budget = Math.max(0, RESEARCH_LIMITS.evidenceBytes - Buffer.byteLength(list, "utf8") - 20);
      const evidence = buildEvidence(question, opened, done, budget, requestedNow);
      const soft = optionalSignal();
      // Counted before the call, so a call a restart cut off still uses one of the three.
      progress.reads = round + 1;
      save();
      try {
        const raw = parseReaderOutput(await deps.read(`${evidence.text}\nLinks:\n${list}`, soft));
        read = verifyReading(raw, evidence, requestedNow, requestedForecast);
        if (read.claims.length + read.conflicts.length || round === 2) break;
        let next = [...new Set(raw.links)].flatMap((id) => candidates[id - 1]?.url ?? []).filter((url) => !tried.has(url));
        if (!next.length) next = ranked.map((result) => result.url).filter((url) => !tried.has(url));
        if (!next.length && query && searches === 0) {
          const more = await run(query, soft);
          if (!("stop" in more)) next = rank(more).map((result) => result.url).filter((url) => !tried.has(url));
          else if (more.stop) note.push(more.stop);
        }
        next = next.slice(0, Math.min(round === 0 ? 3 : 2, pagesLeft()));
        if (!next.length) break;
        await openBatch(next.map((url) => ({ url })));
      } catch (err) {
        if (signal.aborted) throw err;
        if (soft.aborted) note.push("I ran out of time before the pages were summarized, so there is no written answer; these are the pages already checked.");
        else note.push(`The reader could not be used (${err instanceof Error ? err.message : "it failed"}), so there is no written answer.`);
        break;
      }
    }
  }
  // The freshness note is about the pages the answer stands on: those it cites, or all that opened when it states nothing.
  const cited = read ? [...new Set([...read.claims, ...read.conflicts].flatMap((claim) => claim.pages))].map((n) => opened[n - 1]!) : [];
  const standing = cited.length > 0 ? cited : opened;
  if (standing.length > 0 && standing.every((page) => !page.published)) note.push("No page gives a publication date, so I cannot say how current this is.");
  else if (standing.length > 0 && standing.every((page) => page.published && done - Date.parse(page.published) > RESEARCH_LIMITS.staleMs)) note.push("Every page with a date is more than 3 days old, so this may be out of date.");

  const facts = [...(searches && subject ? [`${TOPIC_MARK} "${subject}" (retrieved ${stamp(done)})`] : []), ...opened.map((page) => `"${page.title || new URL(page.url).hostname}" (${page.published ? `published ${publishedDay(page.published)}` : "undated"}) ${page.url}`)];
  const mode = deps.read ? "excerpts" : "metadata";
  const answered = read !== undefined && read.claims.length + read.conflicts.length > 0;
  const ended: Ended = { result: answered ? "answered" : opened.length > 0 ? "unanswered" : "no_pages", opened: opened.length, failed: failures.length, slow: slowPages, plain: opened.filter((page) => page.how === "plain").length };
  const rendered = render(opened, failures, read, mode, note, done, deps.room);
  return { text: rendered.text, fit: rendered.fit, ...(searches && subject ? { subject } : {}), facts, ended };
}
