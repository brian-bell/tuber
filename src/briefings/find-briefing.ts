// Code checks what the source finder named for a technical or news briefing, each as a typed source is checked: a GitHub project needs releases
// with dates, a package needs advisories the existing reader finds, a feed goes through the feed probe (public https, every redirect checked,
// dated items), arXiv terms become an export.arxiv.org query that code writes, and search words get the saved-search word checks. What fails
// is named, never saved. A model writes no address except a feed's, and that one is probed.
import { findAdvisories, ECOSYSTEMS, type LookupDeps } from "./lookup.js";
import { privateQueryReason } from "../research/query.js";
import { probeSource, ProbeError, savedSearchOf, type ProbeDeps } from "./probe.js";
import type { Wanted } from "./finder.js";
import type { SourceDef } from "./types.js";

export interface FoundBriefing {
  sources: SourceDef[];
  // One line each: what was named and why it was not found.
  notFound: string[];
}

// Each saved search spends one of the routines' monthly searches every run, unattended, so a description saves at most this many.
export const MOST_SEARCHES = 3;
const MOST_ARXIV = 5;
const ARXIV_WORDS = 6;
const PROJECT = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
const PACKAGE = /^[\w@][\w@./:+-]{0,118}$/;

const WINDOW_DAYS = 14;

async function project(name: string, deps: ProbeDeps, now: Date): Promise<SourceDef> {
  const slug = name.replace(/^https:\/\/github\.com\//i, "").replace(/\/+$/, "");
  if (!PROJECT.test(slug) || slug.split("/").length !== 2) throw new ProbeError("that is not a GitHub project written as owner/name");
  const probed = await probeSource(`https://github.com/${slug}`, deps, new Date(now.getTime() - WINDOW_DAYS * 86_400_000));
  return { ...probed.source, id: "", official: false };
}

async function advisories(entry: Wanted["packages"][number], deps: LookupDeps): Promise<SourceDef> {
  const name = entry.name.trim();
  if (!(entry.ecosystem in ECOSYSTEMS)) throw new ProbeError(`I read advisories for ${Object.keys(ECOSYSTEMS).join(", ")}`);
  if (!PACKAGE.test(name)) throw new ProbeError("that is not a package name");
  let result;
  try {
    result = await findAdvisories(entry.ecosystem, name, deps);
  } catch {
    throw new ProbeError("the advisory services did not answer");
  }
  if (result.reached.length === 0) throw new ProbeError("the advisory services did not answer");
  // A package with no advisory on record cannot be told from a misspelled name, and a source with no dated item is not saved.
  if (!result.found.some((advisory) => advisory.date)) throw new ProbeError("no dated advisory is on record for it, so I could not tell the package exists");
  const query = new URLSearchParams({ ecosystem: ECOSYSTEMS[entry.ecosystem].ghsa, affects: name, type: "reviewed", per_page: "15" });
  return { id: "", label: `${name} advisories (${entry.ecosystem})`, kind: "ghsa", url: `https://api.github.com/advisories?${query}`, official: false };
}

async function feed(address: string, deps: ProbeDeps, now: Date): Promise<SourceDef> {
  const probed = await probeSource(address, deps, new Date(now.getTime() - WINDOW_DAYS * 86_400_000));
  // A search address or a repository is another kind of source, named on its own line; here a feed is a feed.
  if (probed.source.kind !== "feed") throw new ProbeError("that is not a feed");
  return { ...probed.source, id: "", label: probed.title ?? probed.source.label, official: false };
}

function arxivQuery(phrases: string[]): { label: string; url: string } {
  const clean = phrases.map((phrase) => phrase.replace(/\s+/g, " ").trim());
  const label = `arXiv: ${clean.join("; ")}`;
  const query = clean.map((phrase) => `all:%22${encodeURIComponent(phrase).replace(/%20/g, "+")}%22`).join("+OR+");
  return { label, url: `https://export.arxiv.org/api/query?search_query=${query}&sortBy=submittedDate&sortOrder=descending&max_results=15` };
}

// Everything the finder named for a briefing, checked.
export async function findBriefing(wanted: Wanted, deps: ProbeDeps & { now: () => Date }): Promise<FoundBriefing> {
  const found: FoundBriefing = { sources: [], notFound: [] };
  const now = deps.now();
  const attempt = async (what: string, make: () => Promise<SourceDef>) => {
    try {
      const source = await make();
      if (!found.sources.some((have) => have.url === source.url)) found.sources.push(source);
    } catch (err) {
      found.notFound.push(`${what} (${err instanceof ProbeError ? err.message : "it could not be checked"})`);
    }
  };
  for (const name of wanted.projects) await attempt(name, () => project(name, deps, now));
  for (const entry of wanted.packages) await attempt(`${entry.name} (${entry.ecosystem})`, () => advisories(entry, { fetch: deps.fetch, now: deps.now }));
  for (const address of wanted.feeds) await attempt(address, () => feed(address, deps, now));

  const phrases: string[] = [];
  for (const phrase of wanted.arxiv) {
    const said = phrase.replace(/\s+/g, " ").trim();
    const reason = privateQueryReason(said);
    if (!/^[A-Za-z0-9][A-Za-z0-9 .+#-]*$/.test(said) || said.split(" ").length > ARXIV_WORDS) found.notFound.push(`arXiv: ${said} (arXiv terms are at most ${ARXIV_WORDS} plain words)`);
    else if (reason) found.notFound.push(`arXiv: ${said} (its words have ${reason} in them)`);
    else if (phrases.length >= MOST_ARXIV) found.notFound.push(`arXiv: ${said} (an arXiv search holds at most ${MOST_ARXIV} terms)`);
    else phrases.push(said);
  }
  if (phrases.length > 0) {
    const query = arxivQuery(phrases);
    await attempt(query.label, async () => {
      const probed = await probeSource(query.url, deps, new Date(now.getTime() - WINDOW_DAYS * 86_400_000));
      return { ...probed.source, id: "", label: query.label, official: false };
    });
  }

  let searches = 0;
  for (const words of wanted.searches) {
    if (searches >= MOST_SEARCHES) {
      found.notFound.push(`Search: ${words} (a description saves at most ${MOST_SEARCHES} searches, since each run spends one of the routines' searches for each)`);
      continue;
    }
    try {
      const probed = savedSearchOf(words);
      if (found.sources.some((have) => have.url === probed.source.url)) continue;
      found.sources.push({ ...probed.source, id: "" });
      searches++;
    } catch (err) {
      found.notFound.push(`Search: ${words.slice(0, 80)} (${err instanceof ProbeError ? err.message : "it could not be checked"})`);
    }
  }
  return found;
}
