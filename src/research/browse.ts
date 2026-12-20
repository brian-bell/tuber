import { stamp } from "../chat/context.js";
import { RESEARCH_LIMITS, TOPIC_MARK } from "./limits.js";
import { numberedLinks, openPage, type OpenedPage } from "./pages.js";
import { asksForForecast, asksForNow, MAX_QUERY_CHARS } from "./query.js";
import { buildEvidence, parseReaderOutput, verifyReading, type Read } from "./reader.js";
import { primaryScore, type Outcome, type ResearchDeps } from "./run.js";
import type { SearchResult } from "./brave.js";

export interface BrowseRequest {
  question: string;
  query?: string;
  subject?: string;
  url?: string;
  progress?: (query: string, searchNumber: number) => Promise<void>;
}

// The caller validates the owner's message and query before invoking this function.
export async function browse(deps: ResearchDeps, request: BrowseRequest, signal: AbortSignal): Promise<Outcome> {
  const started = Date.now();
  const hardMs = deps.deadlineMs ?? RESEARCH_LIMITS.deadlineMs;
  const margin = Math.min(2_000, Math.floor(hardMs / 10));
  const left = () => Math.max(1, hardMs - margin - (Date.now() - started));
  const pages: OpenedPage[] = [];
  const failures: string[] = [];
  const tried = new Set<string>();
  const candidates: { url: string; label: string }[] = [];
  let searches = 0;
  let searchBlocked = false;
  let slow = 0;
  let reading: Read | undefined;
  let readerProblem: string | undefined;
  let stopped: "limit" | "search_failed" | "no_results" = "no_results";
  const search = async (): Promise<SearchResult[]> => {
    if (!request.query || searches >= 2 || searchBlocked || left() <= 1) return [];
    const query = searches === 0 ? request.query : `${request.query} official`;
    if (query.length > MAX_QUERY_CHARS || query.split(/\s+/).length > 12) return [];
    const reservation = deps.reserve();
    if (!reservation.ok) { stopped = "limit"; searchBlocked = true; return []; }
    searches++;
    await request.progress?.(query, searches).catch(() => {});
    try {
      const found = await deps.search(query, AbortSignal.any([signal, AbortSignal.timeout(left())]));
      return found.filter((item) => {
        try { const url = new URL(item.url); return url.protocol === "https:" && !url.username && !url.password; } catch { return false; }
      }).sort((a, b) => primaryScore(b.url, request.query!) - primaryScore(a.url, request.query!));
    } catch (error) {
      if (signal.aborted) throw error;
      stopped = "search_failed";
      searchBlocked = true;
      return [];
    }
  };
  const open = async (urls: string[]) => {
    const batch = urls.filter((url, i) => !tried.has(url) && urls.indexOf(url) === i);
    for (const url of batch) tried.add(url);
    const results = await Promise.all(batch.map(async (url) => {
      const timer = AbortSignal.timeout(Math.max(1, Math.min(deps.pageMs ?? RESEARCH_LIMITS.pageMs, left())));
      try { return await openPage(deps.page, deps.resolve, url, deps.now, AbortSignal.any([signal, timer])); }
      catch (error) { if (signal.aborted) throw error; slow++; return { failed: "it took too long to open" } as const; }
    }));
    for (let i = 0; i < results.length; i++) {
      const result = results[i]!;
      if ("failed" in result) { failures.push(`${new URL(batch[i]!).hostname}: ${result.failed}`); continue; }
      if (pages.some((page) => page.url === result.page.url)) continue;
      pages.push(result.page);
      for (const link of result.page.links ?? []) {
        if (candidates.length >= 20) break;
        if (!candidates.some((candidate) => candidate.url === link.url)) candidates.push(link);
      }
    }
  };
  let next = request.url ? [request.url] : (await search()).map((item) => item.url);
  for (const cap of [3, 3, 2]) {
    if (left() <= 1) break;
    if (next.length === 0 && searches === 0) next = (await search()).map((item) => item.url);
    const remainingResults = next.slice(cap);
    await open(next.slice(0, cap));
    next = [];
    if (deps.read && pages.length && left() > 1) {
      const list = numberedLinks(candidates);
      const budget = Math.max(0, RESEARCH_LIMITS.evidenceBytes - Buffer.byteLength(list, "utf8") - 20);
      const evidence = buildEvidence(request.question, pages, deps.now(), budget, asksForNow(request.question));
      try {
        const out = parseReaderOutput(await deps.read(`${evidence.text}\nLinks:\n${list}`, AbortSignal.any([signal, AbortSignal.timeout(left())])));
        reading = verifyReading(out, evidence, asksForNow(request.question), asksForForecast(request.question));
        if (reading.claims.length || reading.conflicts.length) break;
        next = [...new Set(out.links)].slice(0, 3).flatMap((id) => candidates[id - 1]?.url ?? []).filter((url) => !tried.has(url));
      } catch (error) { if (signal.aborted) throw error; readerProblem = error instanceof Error ? error.message : "it failed"; }
    }
    if (!next.length) next = remainingResults.filter((url) => !tried.has(url));
    if (!next.length && (searches === 0 || (searches === 1 && pages.length === 0))) next = (await search()).map((item) => item.url).filter((url) => !tried.has(url));
    if (!next.length) break;
  }
  const answered = Boolean(reading && reading.claims.length + reading.conflicts.length);
  const searchState = (): "limit" | "search_failed" | "no_results" => stopped;
  const state = searchState();
  const lines = answered ? [
    ...reading!.claims.map((claim) => `${claim.text} ${claim.pages.map((page) => `[${page}]`).join("")}`),
    ...reading!.conflicts.map((claim) => `The sources disagree: ${claim.text} ${claim.pages.map((page) => `[${page}]`).join("")}`),
  ] : [pages.length ? "I could not establish an answer from the pages I opened." : state === "limit" ? `I have used all ${RESEARCH_LIMITS.searchesPerWindow} searches for this month, so I did not look that up.` : state === "search_failed" ? "The search failed; no other provider was tried." : tried.size === 0 && searches ? "The search found no public page for that question." : "I could not open a public page for that question."];
  if (!answered && readerProblem) lines.push(`The reader could not be used (${readerProblem}), so there is no written answer.`);
  if (failures.length) lines.push(...failures.map((failure) => `Could not open ${failure}`));
  const cited = reading ? [...new Set([...reading.claims, ...reading.conflicts].flatMap((claim) => claim.pages))].map((index) => pages[index - 1]!) : [];
  const standing = cited.length ? cited : pages;
  if (standing.length && standing.every((page) => !page.published)) lines.push("No page gives a publication date, so I cannot say how current this is.");
  else if (standing.length && standing.every((page) => page.published && deps.now() - Date.parse(page.published) > RESEARCH_LIMITS.staleMs)) lines.push("Every page with a date is more than 3 days old, so this may be out of date.");
  if (pages.length) lines.push("", "Sources:", ...pages.map((page, index) => `[${index + 1}] ${page.title || new URL(page.url).hostname} (${page.published ? `published ${page.published.slice(0, 10)}` : "no publication date found"}; retrieved ${stamp(page.retrievedAt)})\n${page.url}`));
  const facts = pages.map((page) => `"${page.title || new URL(page.url).hostname}" (${page.published ? `published ${page.published.slice(0, 10)}` : "undated"}) ${page.url}`);
  const subject = searches ? request.subject ?? request.query : undefined;
  if (subject) facts.unshift(`${TOPIC_MARK} "${subject}" (retrieved ${stamp(deps.now())})`);
  return { text: lines.join("\n"), facts, ...(subject ? { subject } : {}), ended: { result: answered ? "answered" : pages.length ? "unanswered" : tried.size ? "no_pages" : state, opened: pages.length, failed: failures.length, slow } };
}
