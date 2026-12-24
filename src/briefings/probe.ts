// Decides whether an address the owner gave may become a briefing source. It must
// be an https address that reaches a public host, and it must answer with dated
// items: a page with no dates cannot say what is new, so it is not saved.
import { assertPublic, followPublic, ProbeError, until } from "./public.js";
import { feedTitle, parseFeed, readSource, SEARCH_PAGES, SourceError } from "./readers.js";
import type { SourceDef } from "./types.js";
import { MAX_QUERY_CHARS, MAX_QUERY_WORDS, chosenQuery, privateQueryReason } from "../research/query.js";
import type { CalendarReader } from "../digest/calendar.js";
import { USER_AGENT } from "../sources/web.js";

export { ProbeError, isPrivateAddress, assertPublic, resolveAll } from "./public.js";

export interface ProbeDeps {
  fetch: typeof fetch;
  // Every address a name resolves to.
  resolve: (host: string) => Promise<string[]>;
  // What a feed is fetched through when it is not `fetch`: in production the transport that connects only to public addresses (transport.ts).
  transport?: typeof fetch | undefined;
  // The owner's Google sign-in, which a digest's calendar address is checked with; absent where there is none.
  google?: CalendarReader | undefined;
}

// The same dependencies with every request, name lookup and Google call stopped by `signal`, so a check cannot outlive the turn that asked for it.
export function boundTo(deps: ProbeDeps, signal: AbortSignal | undefined): ProbeDeps {
  if (!signal) return deps;
  const bound = (f: typeof fetch): typeof fetch => (input, init) => f(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
  return {
    ...deps,
    fetch: bound(deps.fetch),
    resolve: (host) => until(signal, deps.resolve(host)),
    ...(deps.transport ? { transport: bound(deps.transport) } : {}),
    ...(deps.google ? { google: { call: (url) => until(signal, deps.google!.call(url)) } as CalendarReader } : {}),
  };
}

export interface Probed {
  source: Omit<SourceDef, "id">;
  // How many of the items it answered with carry a date, and the newest of them.
  dated: number;
  newest: string;
  // What the owner is told in place of the count, for a source that is not read until it runs.
  note?: string;
  // A feed's own title, when it gives one; the label stays its host so a typed address is saved as before.
  title?: string;
}

// A saved search's words, checked as the owner's typed ones are: no link, email, id, key or long number, at most MAX_QUERY_WORDS words.
export function savedSearchOf(raw: string): Probed {
  const words = raw.replace(/\s+/g, " ").trim();
  if (!words) throw new ProbeError("a search needs its words");
  const reason = privateQueryReason(words);
  if (reason) throw new ProbeError(`its words have ${reason} in them, so they are not saved as a search`);
  const asked = chosenQuery(words);
  if ("refused" in asked) throw new ProbeError(`a saved search is at most ${MAX_QUERY_WORDS} words and ${MAX_QUERY_CHARS} characters`);
  return {
    source: { label: `Search: ${asked.query}`, kind: "search", url: `https://search.brave.com/search?${new URLSearchParams({ q: asked.query })}`, official: false, optional: true, params: { q: asked.query } },
    dated: 0,
    newest: "",
    note: `Each run makes this one search for pages Brave first saw since the last briefing, opens up to ${SEARCH_PAGES} of them and keeps only those that give their own publication date in that time.`,
  };
}

// A Brave search address is saved as its words, never as a page to read: each run makes that one search with the search key and keeps
// only result pages that give their own date in the window (readers.ts). Saving it searches nothing.
function savedSearch(url: URL): Probed | undefined {
  if (url.hostname.toLowerCase() !== "search.brave.com" || url.pathname.replace(/\/$/, "") !== "/search") return undefined;
  if (!(url.searchParams.get("q") ?? "").trim()) throw new ProbeError("a search address needs its words after q=");
  return savedSearchOf(url.searchParams.get("q")!);
}

// Every hop of a redirect is checked as the first address was, and the request goes out on the transport that connects only to public addresses.
async function fetchChecked(raw: string, deps: ProbeDeps): Promise<string> {
  let res: Response;
  try {
    res = await followPublic(raw, { fetch: deps.transport ?? deps.fetch, resolve: deps.resolve, headers: { "user-agent": USER_AGENT, accept: "application/atom+xml, application/rss+xml, application/xml, text/xml, */*" }, timeoutMs: 30_000 });
  } catch (err) {
    if (err instanceof ProbeError) throw err;
    throw new ProbeError("it did not answer");
  }
  if (!res.ok) throw new ProbeError(`it answered HTTP ${res.status}`);
  return (await res.text()).slice(0, 4_000_000);
}

const GITHUB_REPO = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/releases)?\/?$/i;

export async function probeSource(raw: string, deps: ProbeDeps, since: Date): Promise<Probed> {
  const url = await assertPublic(raw.trim(), deps);
  const search = savedSearch(url);
  if (search) return search;
  const repo = GITHUB_REPO.exec(url.toString());
  if (repo) {
    const slug = `${repo[1]}/${repo[2]}`;
    const source: SourceDef = {
      id: "probe",
      label: `${slug} releases`,
      kind: "github-releases",
      url: `https://api.github.com/repos/${slug}/releases?per_page=15`,
      official: false,
    };
    let items;
    try {
      items = await readSource(source, { fetch: deps.fetch, resolve: deps.resolve, page: undefined, since });
    } catch (err) {
      throw new ProbeError(err instanceof SourceError ? `${slug} releases: ${err.message}` : `${slug} releases could not be read`);
    }
    return dated(items.flatMap((item) => (item.date ? [item.date] : [])), { label: source.label, kind: source.kind, url: source.url, official: false });
  }
  const body = await fetchChecked(url.toString(), deps);
  const items = parseFeed(body, url.toString());
  if (items.length === 0) throw new ProbeError("it is not a feed with items, and a page with no dates cannot say what is new");
  const probed = dated(items.flatMap((item) => (item.date ? [item.date] : [])), { label: url.hostname, kind: "feed", url: url.toString(), official: false });
  const title = feedTitle(body);
  return title ? { ...probed, title } : probed;
}

function dated(dates: string[], source: Probed["source"]): Probed {
  if (dates.length === 0) throw new ProbeError("it answered, but none of its items carries a date, so it is not saved");
  return { source, dated: dates.length, newest: dates.sort().at(-1)! };
}
