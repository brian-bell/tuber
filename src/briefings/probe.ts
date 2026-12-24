// Decides whether an address the owner gave may become a briefing source. It must
// be an https address that reaches a public host, and it must answer with dated
// items: a page with no dates cannot say what is new, so it is not saved.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { parseFeed, readSource, SEARCH_PAGES, SourceError } from "./readers.js";
import type { SourceDef } from "./types.js";
import { MAX_QUERY_CHARS, MAX_QUERY_WORDS, chosenQuery, privateQueryReason } from "../research/query.js";
import type { CalendarReader } from "../digest/calendar.js";
import { USER_AGENT } from "../sources/web.js";

export class ProbeError extends Error {}

export interface ProbeDeps {
  fetch: typeof fetch;
  // Every address a name resolves to.
  resolve: (host: string) => Promise<string[]>;
  // The owner's Google sign-in, which a digest's calendar address is checked with; absent where there is none.
  google?: CalendarReader | undefined;
}

export const resolveAll = async (host: string): Promise<string[]> => (await lookup(host, { all: true })).map((entry) => entry.address);

function v4(parts: number[]): boolean {
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && parts[2] === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

// Loopback, private, link-local, shared, multicast and reserved ranges.
export function isPrivateAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(ip) === 4) return v4(ip.split(".").map(Number));
  if (isIP(ip) !== 6) return true;
  const mapped = /^(?:0{0,4}:){0,5}ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip) ?? /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return v4(mapped[1]!.split(".").map(Number));
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (hex) {
    const high = parseInt(hex[1]!, 16);
    const low = parseInt(hex[2]!, 16);
    return v4([high >> 8, high & 255, low >> 8, low & 255]);
  }
  return ip === "::" || ip === "::1" || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || /^ff/.test(ip);
}

const LOCAL_NAME = /(^|\.)(localhost|local|internal|lan|home|corp|intranet|localdomain)$|^[^.]+$/;

// Throws unless the address is an https one with no credentials whose host is a
// public name or address.
export async function assertPublic(raw: string, deps: Pick<ProbeDeps, "resolve">): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProbeError("that is not a web address");
  }
  if (url.protocol !== "https:") throw new ProbeError("only https addresses are accepted");
  if (url.username || url.password) throw new ProbeError("an address with a sign-in in it is refused");
  if (url.port && url.port !== "443") throw new ProbeError("only the standard https port is accepted");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new ProbeError("that address is on a private or loopback network, so it is refused");
    return url;
  }
  if (LOCAL_NAME.test(host)) throw new ProbeError("that name is local, so it is refused");
  let addresses: string[];
  try {
    addresses = await deps.resolve(host);
  } catch {
    throw new ProbeError(`${host} does not resolve`);
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new ProbeError("that name reaches a private or loopback address, so it is refused");
  }
  return url;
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

const MAX_HOPS = 3;

// Every hop of a redirect is checked as the first address was.
async function fetchChecked(raw: string, deps: ProbeDeps): Promise<string> {
  let target = raw;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const url = await assertPublic(target, deps);
    let res: Response;
    try {
      res = await deps.fetch(url.toString(), {
        headers: { "user-agent": USER_AGENT, accept: "application/atom+xml, application/rss+xml, application/xml, text/xml, */*" },
        signal: AbortSignal.timeout(30_000),
        redirect: "manual",
      });
    } catch {
      throw new ProbeError("it did not answer");
    }
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      if (!next) throw new ProbeError("it redirected nowhere");
      target = new URL(next, url).toString();
      continue;
    }
    if (!res.ok) throw new ProbeError(`it answered HTTP ${res.status}`);
    return (await res.text()).slice(0, 4_000_000);
  }
  throw new ProbeError("it redirected too many times");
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
      items = await readSource(source, { fetch: deps.fetch, page: undefined, since });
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

// The feed's own title: the first <title> before its first item or entry.
function feedTitle(xml: string): string | undefined {
  const head = xml.split(/<(?:item|entry)[\s>]/)[0] ?? "";
  const raw = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1];
  const text = raw?.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&lt;|&gt;|&quot;|&#39;/g, "").replace(/[\u0000-\u001f\s]+/g, " ").trim();
  return text ? text.slice(0, 80).trim() : undefined;
}

function dated(dates: string[], source: Probed["source"]): Probed {
  if (dates.length === 0) throw new ProbeError("it answered, but none of its items carries a date, so it is not saved");
  return { source, dated: dates.length, newest: dates.sort().at(-1)! };
}
