// Code checks what the source finder named for a technical or news briefing, each as a typed source is checked: a GitHub project needs releases
// with dates, a package needs a dated advisory from the very endpoint the routine will read, a feed goes through the feed probe (public https,
// every redirect hop checked, dated items), arXiv terms become an export.arxiv.org query that code writes, and search words get the saved-search
// word checks. What fails is named, never saved, and never echoed when it may be private. The model writes only a feed's address, and that is
// probed before anything is saved; every other address is written here.
import { sameSource } from "./edit.js";
import { ECOSYSTEMS } from "./lookup.js";
import { ProbeError, until } from "./public.js";
import { privateQueryReason } from "../research/query.js";
import { probeSource, savedSearchOf, type ProbeDeps } from "./probe.js";
import { readSource, SourceError } from "./readers.js";
import type { Wanted } from "./finder.js";
import type { SourceDef } from "./types.js";

export interface FoundBriefing {
  sources: SourceDef[];
  // One line each: what was named and why it was not found.
  notFound: string[];
}

// Each saved search spends one of the routines' monthly searches every run, unattended, so a description saves at most this many new ones.
export const MOST_SEARCHES = 3;
const MOST_ARXIV = 5;
const ARXIV_WORDS = 6;
const MOST_FEED_CHARS = 2_000;
const PROJECT = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
const PACKAGE = /^[\w@][\w@./:+-]{0,118}$/;
const WINDOW_DAYS = 14;

// A host alone: an address the owner never typed may hold a sign-in or private words, so a refused feed is named by where it points.
const hostOf = (address: string): string => {
  try {
    const url = new URL(address);
    return url.username || url.password ? "a feed address" : url.hostname.slice(0, 60);
  } catch {
    return "a feed address";
  }
};

export interface FindOptions {
  // What the routine already reads: a source it has is neither probed again nor counted against the search limit.
  existing?: SourceDef[];
  // The tool turn's own deadline: every request stops with it.
  signal?: AbortSignal | undefined;
}

export async function findBriefing(wanted: Wanted, deps: ProbeDeps & { now: () => Date }, options: FindOptions = {}): Promise<FoundBriefing> {
  const { signal } = options;
  const bound = (f: typeof fetch): typeof fetch => (signal ? (input, init) => f(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal }) : f);
  const send = bound(deps.fetch);
  const probing: ProbeDeps = { ...deps, fetch: send, ...(deps.resolve ? { resolve: (host: string) => until(signal, deps.resolve!(host)) } : {}), ...(deps.transport ? { transport: bound(deps.transport) } : {}) };
  const found: FoundBriefing = { sources: [], notFound: [] };
  const now = deps.now();
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000);
  const have = (source: Pick<SourceDef, "kind" | "url" | "params">) => [...(options.existing ?? []), ...found.sources].some((entry) => sameSource(entry as SourceDef, source as SourceDef));

  // `skip` is the source's identity, known before anything is requested, so one already read or already found costs no request.
  const attempt = async (what: string, skip: Pick<SourceDef, "kind" | "url" | "params"> | undefined, make: () => Promise<SourceDef>) => {
    signal?.throwIfAborted();
    if (skip && have(skip)) return;
    try {
      const source = await make();
      if (!have(source)) found.sources.push(source);
    } catch (err) {
      signal?.throwIfAborted();
      found.notFound.push(`${what} (${err instanceof ProbeError ? err.message : "it could not be checked"})`);
    }
  };

  for (const name of wanted.projects) {
    const slug = name.replace(/^https:\/\/github\.com\//i, "").replace(/\/+$/, "");
    if (!PROJECT.test(slug) || slug.split("/").length !== 2) {
      found.notFound.push("a project name (it is not a GitHub project written as owner/name)");
      continue;
    }
    const url = `https://api.github.com/repos/${slug}/releases?per_page=15`;
    await attempt(slug, { kind: "github-releases", url }, async () => ({ ...(await probeSource(`https://github.com/${slug}`, probing, since)).source, id: "", official: false }));
  }

  for (const entry of wanted.packages) {
    const name = entry.name.trim();
    if (!PACKAGE.test(name) || !(entry.ecosystem in ECOSYSTEMS)) {
      found.notFound.push("a package name (it is not a package name I can read advisories for)");
      continue;
    }
    const query = new URLSearchParams({ ecosystem: ECOSYSTEMS[entry.ecosystem].ghsa, affects: name, type: "reviewed", per_page: "15" });
    const source: SourceDef = { id: "", label: `${name} advisories (${entry.ecosystem})`, kind: "ghsa", url: `https://api.github.com/advisories?${query}`, official: false };
    await attempt(`${name} (${entry.ecosystem})`, source, async () => {
      // The routine reads this endpoint and no other, so a dated advisory from it is the only evidence that counts: a package that only another
      // service knows would be saved as a source that never has an item.
      let items;
      try {
        items = await readSource(source, { fetch: send, transport: probing.transport, resolve: probing.resolve, page: undefined, since });
      } catch (err) {
        throw new ProbeError(err instanceof SourceError ? `GitHub's advisories: ${err.message}` : "GitHub's advisories could not be read");
      }
      if (!items.some((item) => item.date)) throw new ProbeError("GitHub has no dated advisory on record for it, so I could not tell the package exists");
      return source;
    });
  }

  for (const address of wanted.feeds) {
    if (address.length > MOST_FEED_CHARS) {
      found.notFound.push(`a feed address (longer than ${MOST_FEED_CHARS} characters)`);
      continue;
    }
    await attempt(hostOf(address), { kind: "feed", url: address.trim() }, async () => {
      const probed = await probeSource(address, probing, since);
      // A search address or a repository is another kind of source; here a feed is a feed.
      if (probed.source.kind !== "feed") throw new ProbeError("that is not a feed");
      return { ...probed.source, id: "", label: probed.title ?? probed.source.label, official: false };
    });
  }

  const phrases: string[] = [];
  for (const phrase of wanted.arxiv) {
    const said = phrase.replace(/\s+/g, " ").trim();
    const reason = privateQueryReason(said);
    if (said.length > 100 || !/^[A-Za-z0-9][A-Za-z0-9 .+#-]*$/.test(said) || said.split(" ").length > ARXIV_WORDS) found.notFound.push(`an arXiv term (arXiv terms are at most ${ARXIV_WORDS} plain words)`);
    else if (reason) found.notFound.push(`an arXiv term (its words have ${reason} in them)`);
    else if (phrases.some((have) => have.toLowerCase() === said.toLowerCase())) continue;
    else if (phrases.length >= MOST_ARXIV) found.notFound.push(`arXiv: ${said} (an arXiv search holds at most ${MOST_ARXIV} terms)`);
    else phrases.push(said);
  }
  if (phrases.length > 0) {
    const label = `arXiv: ${phrases.join("; ")}`;
    const query = phrases.map((phrase) => `all:%22${encodeURIComponent(phrase).replace(/%20/g, "+")}%22`).join("+OR+");
    const url = `https://export.arxiv.org/api/query?search_query=${query}&sortBy=submittedDate&sortOrder=descending&max_results=15`;
    await attempt(label, { kind: "feed", url }, async () => ({ ...(await probeSource(url, probing, since)).source, id: "", label, official: false }));
  }

  let added = 0;
  for (const words of wanted.searches) {
    signal?.throwIfAborted();
    let probed;
    try {
      probed = savedSearchOf(words);
    } catch (err) {
      // A search that failed for what is in it is not repeated back; one that was only too long or too wordy is shortened.
      const text = words.replace(/\s+/g, " ").trim();
      found.notFound.push(`${privateQueryReason(text) ? "a search" : `Search: ${text.slice(0, 60)}`} (${err instanceof ProbeError ? err.message : "it could not be checked"})`);
      continue;
    }
    // Identity first: a repeat, in any case, or one the routine already saves takes no slot and spends no search.
    if (have(probed.source)) continue;
    if (added >= MOST_SEARCHES) {
      found.notFound.push(`${probed.source.label} (a description saves at most ${MOST_SEARCHES} new searches, since each run spends one of the routines' searches for each)`);
      continue;
    }
    found.sources.push({ ...probed.source, id: "" });
    added++;
  }
  return found;
}
