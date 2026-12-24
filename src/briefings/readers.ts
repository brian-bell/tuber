// Reads one listed source into items. Feeds, JSON services and plain files are
// fetched here; a web page is opened only by the browser service, so nothing a
// page runs is in the process that holds the tokens. Nothing here asks a model,
// and nothing invents a date, a version or an address: what a source did not say
// is left out of the item.
import type { Page } from "../repair/browser.js";
import { extractArticle, htmlToMarkdown } from "../repair/extract.js";
import type { Search } from "../research/brave.js";
import type { Opened } from "../research/pages.js";
import { chosenQuery } from "../research/query.js";
import { USER_AGENT } from "../sources/web.js";
import { followPublic, ProbeError } from "./public.js";
import type { SourceDef } from "./types.js";

export const SOURCE_TIMEOUT_MS = 30_000;
const MAX_BODY_CHARS = 8_000_000;
// The newest of each source are read; older ones are past any window.
const MAX_PER_SOURCE = 20;

export interface RawItem {
  title: string;
  url: string;
  date?: string;
  text: string;
  version?: { label: string; value: string };
}

// Why a source gave nothing. "refused" is a site that turns this machine away.
export class SourceError extends Error {
  constructor(
    message: string,
    readonly refused = false,
  ) {
    super(message);
  }
}

export interface ReadDeps {
  fetch: typeof fetch;
  // Opens a web page in the browser service. Absent where it is not installed.
  page: ((url: string) => Promise<Page>) | undefined;
  // Every address a name resolves to; each hop of a feed's redirects is checked with it. Without it the name itself is judged but not what it resolves to.
  resolve?: (host: string) => Promise<string[]>;
  // What a feed is read through when it is not `fetch`: the transport that connects only to public addresses (transport.ts).
  transport?: typeof fetch;
  // The start of the window, for sources that take a date in their address.
  since: Date;
  // The clock the observation time of each source is taken from.
  now?: () => Date;
  // What a saved search needs, or why none may run (a preview, search off, a paid trial). Absent, a saved search is not reached.
  search?: SearchDeps | { blocked: string };
  // Links an earlier briefing of this routine gave, which a saved search does not open again.
  given?: ReadonlySet<string>;
}

export interface SearchDeps {
  // Brave, the one search provider.
  search: Search;
  // Opens one result through the browser service's public-only unit, judging the address and the one it ends on (research/pages.ts).
  open: (url: string, signal: AbortSignal) => Promise<Opened>;
  // Takes one search from the routines' share of the month's searches; false when that share or the month is spent.
  reserve: () => boolean;
  now: () => number;
}

// A saved search opens this many of its results, two at a time because the public browser takes no more at once.
export const SEARCH_PAGES = 4;
const SEARCH_PAGES_AT_ONCE = 2;
const SEARCH_PAGE_MS = 8_000;

const REFUSED = [401, 403, 429, 451];

async function get(url: string, deps: ReadDeps): Promise<string> {
  if (!url.startsWith("https://")) throw new SourceError("not an https address");
  let res: Response;
  try {
    res = await deps.fetch(url, {
      headers: { "user-agent": USER_AGENT, accept: "application/json, application/xml, text/xml, text/plain, */*" },
      signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
      redirect: "follow",
    });
  } catch (err) {
    throw new SourceError(/timeout|abort/i.test(String(err)) ? "timed out" : "unreachable");
  }
  if (!res.ok) throw new SourceError(`HTTP ${res.status}`, REFUSED.includes(res.status));
  try {
    return (await res.text()).slice(0, MAX_BODY_CHARS);
  } catch {
    throw new SourceError("timed out");
  }
}

// A feed's address is the owner's or a model's, so it is read through the checked request: every hop public https, and the connection itself
// public-only. Other sources are fixed services and are read as they always were.
async function getFeed(url: string, deps: ReadDeps): Promise<string> {
  if (!url.startsWith("https://")) throw new SourceError("not an https address");
  let res: Response;
  try {
    res = await followPublic(url, { fetch: deps.transport ?? deps.fetch, resolve: deps.resolve, headers: { "user-agent": USER_AGENT, accept: "application/atom+xml, application/rss+xml, application/xml, text/xml, */*" }, timeoutMs: SOURCE_TIMEOUT_MS });
  } catch (err) {
    if (err instanceof ProbeError) throw new SourceError(`refused: ${err.message}`, true);
    throw new SourceError(/timeout|abort/i.test(String(err)) ? "timed out" : "unreachable");
  }
  if (!res.ok) throw new SourceError(`HTTP ${res.status}`, REFUSED.includes(res.status));
  try {
    return (await res.text()).slice(0, MAX_BODY_CHARS);
  } catch {
    throw new SourceError("timed out");
  }
}

async function json<T>(url: string, deps: ReadDeps): Promise<T> {
  try {
    return JSON.parse(await get(url, deps)) as T;
  } catch (err) {
    throw err instanceof SourceError ? err : new SourceError("not readable");
  }
}

// A source that gives a day, or a time of exactly midnight UTC, means the day and
// not the minute; read at midnight UTC it would fall on the evening before in New York.
const isoOf = (value: unknown): string | undefined => {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const time = typeof value === "number" ? value * 1000 : Date.parse(value);
  if (Number.isNaN(time)) return undefined;
  return new Date(time % 86_400_000 === 0 ? time + 12 * 3_600_000 : time).toISOString();
};

const clean = (value: unknown): string => (typeof value === "string" ? value : "");

// --- feeds -----------------------------------------------------------------

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

// A feed element's text: CDATA as written, otherwise with its entities decoded.
function inner(block: string, name: string): string | undefined {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i").exec(block);
  if (!match) return undefined;
  const value = match[1]!.trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(value);
  return cdata ? cdata[1]! : decodeEntities(value);
}

// A name is shown in a chat that links addresses and formats markup, and a feed chooses its own title, so what could become a link, a mention or
// formatting is taken out: addresses, bare domain names and markup characters. An ordinary name is left as it is.
const LINKABLE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)\]>]*|\bwww\.[^\s)\]>]*|\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|ai|app|co|edu|gov|info|me|xyz|ly|us|uk|de|fr|ru|cn|jp|in|tv|gg|sh|to)\b[^\s)\]>]*/gi;
export function plainName(text: string): string {
  return text
    .replace(LINKABLE, " ")
    .replace(/[\[\]<>`]/g, " ")
    // Emphasis written around a word, but not the underscore inside snake_case or the # in C#.
    .replace(/(?<!\w)([*_~])(?=\S)([^*_~]*?\S)\1(?!\w)/g, "$2")
    .replace(/\(\s*\)/g, " ")
    .replace(/(^|\s)[@#](?=\w)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

// A feed's own title, as displayed before the owner's yes: the first title before its first item or entry, decoded as item titles are.
// The feed is remote and can be megabytes, and cleaning a title scans all of it, so only the start of the document is read and a title longer than
// any real one gets no name; the caller then shows the host, which the approved question allows.
const TITLE_HEAD = 20_000;
const TITLE_MOST = 400;
export function feedTitle(xml: string): string | undefined {
  const text = inner(xml.slice(0, TITLE_HEAD).split(/<(?:item|entry)[\s>]/)[0] ?? "", "title")?.replace(/<[^>]*>/g, "").replace(/[\u0000-\u001f\s]+/g, " ").trim();
  if (!text || text.length > TITLE_MOST) return undefined;
  return plainName(text).slice(0, 80).trim() || undefined;
}

function feedLink(block: string, base: string): string | undefined {
  const links = [...block.matchAll(/<link\b([^>]*?)\/?>/gi)].map((match) => match[1]!);
  const href = (attrs: string) => /\bhref="([^"]+)"/.exec(attrs)?.[1];
  const chosen = links.find((attrs) => /rel="alternate"/.test(attrs) && href(attrs)) ?? links.find((attrs) => !/rel=/.test(attrs) && href(attrs));
  const raw = (chosen && href(chosen)) ?? inner(block, "link") ?? inner(block, "guid");
  if (!raw) return undefined;
  try {
    return new URL(decodeEntities(raw.trim()), base).toString();
  } catch {
    return undefined;
  }
}

const textOf = (html: string): string => (/[<>]/.test(html) ? htmlToMarkdown(html) : html);

export function parseFeed(xml: string, base: string): RawItem[] {
  const items: RawItem[] = [];
  for (const [block] of xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/g)) {
    const url = feedLink(block, base);
    const title = inner(block, "title");
    if (!url || !title) continue;
    const date = isoOf(inner(block, "pubDate") ?? inner(block, "published") ?? inner(block, "updated") ?? inner(block, "dc:date"));
    const body = inner(block, "content:encoded") ?? inner(block, "content") ?? inner(block, "description") ?? inner(block, "summary") ?? "";
    items.push({ title: textOf(title).trim(), url, ...(date ? { date } : {}), text: textOf(body).trim() });
  }
  return items;
}

// --- services --------------------------------------------------------------

interface Release {
  tag_name?: string;
  name?: string;
  html_url?: string;
  published_at?: string;
  body?: string;
  prerelease?: boolean;
  draft?: boolean;
}

async function githubReleases(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  const all = await json<Release[]>(source.url, deps);
  if (!Array.isArray(all)) throw new SourceError("not readable");
  // A prerelease is noise for a briefing and never the version a person is on.
  const stable = all.filter((release) => !release.draft && !release.prerelease && release.tag_name && release.html_url);
  return stable.map((release, index) => {
    const value = release.tag_name!.replace(/^v(?=\d)/, "");
    const date = isoOf(release.published_at);
    return {
      title: release.name?.trim() || release.tag_name!,
      url: release.html_url!,
      ...(date ? { date } : {}),
      text: clean(release.body),
      ...(source.version && index === 0 ? { version: { label: source.version, value } } : {}),
    };
  });
}

interface Issue {
  number?: number;
  title?: string;
  html_url?: string;
  updated_at?: string;
  state?: string;
  body?: string;
}

async function githubIssues(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  const all = await json<Issue[]>(source.url, deps);
  if (!Array.isArray(all)) throw new SourceError("not readable");
  return all.flatMap((issue) => {
    if (!issue.title || !issue.html_url) return [];
    const date = isoOf(issue.updated_at);
    return [{ title: `#${issue.number} ${issue.title}`, url: issue.html_url, ...(date ? { date } : {}), text: `${clean(issue.state)}. ${clean(issue.body)}` }];
  });
}

async function githubSearch(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  const since = deps.since.toISOString().slice(0, 10);
  const answer = await json<{ items?: { full_name?: string; html_url?: string; description?: string | null; stargazers_count?: number; created_at?: string }[] }>(
    source.url.replace("{since}", since),
    deps,
  );
  return (answer.items ?? []).flatMap((repo) => {
    if (!repo.full_name || !repo.html_url) return [];
    const date = isoOf(repo.created_at);
    return [{ title: repo.full_name, url: repo.html_url, ...(date ? { date } : {}), text: `${repo.stargazers_count ?? 0} stars. ${clean(repo.description)}` }];
  });
}

async function hackerNews(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  const after = Math.floor(deps.since.getTime() / 1000);
  const query = new URLSearchParams({
    query: source.params?.query ?? "",
    tags: "story",
    numericFilters: `created_at_i>${after},points>20`,
    hitsPerPage: "15",
  });
  const answer = await json<{ hits?: { objectID?: string; title?: string | null; url?: string | null; points?: number; num_comments?: number; created_at?: string }[] }>(
    `${source.url}?${query}`,
    deps,
  );
  return (answer.hits ?? []).flatMap((hit) => {
    if (!hit.objectID || !hit.title) return [];
    const date = isoOf(hit.created_at);
    return [
      {
        title: hit.title,
        url: `https://news.ycombinator.com/item?id=${hit.objectID}`,
        ...(date ? { date } : {}),
        text: `${hit.points ?? 0} points, ${hit.num_comments ?? 0} comments.${hit.url ? ` Links to ${hit.url}` : ""}`,
      },
    ];
  });
}

async function reddit(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  const answer = await json<{ data?: { children?: { data?: { title?: string; permalink?: string; created_utc?: number; score?: number; selftext?: string } }[] } }>(source.url, deps);
  return (answer.data?.children ?? []).flatMap(({ data: post }) => {
    if (!post?.title || !post.permalink) return [];
    const date = isoOf(post.created_utc);
    return [{ title: post.title, url: `https://www.reddit.com${post.permalink}`, ...(date ? { date } : {}), text: `${post.score ?? 0} points. ${clean(post.selftext)}` }];
  });
}

async function discourse(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  const origin = new URL(source.url).origin;
  const answer = await json<{ topic_list?: { topics?: { id?: number; slug?: string; title?: string; bumped_at?: string; posts_count?: number }[] } }>(source.url, deps);
  return (answer.topic_list?.topics ?? []).flatMap((topic) => {
    if (!topic.id || !topic.slug || !topic.title) return [];
    const date = isoOf(topic.bumped_at);
    return [{ title: topic.title, url: `${origin}/t/${topic.slug}/${topic.id}`, ...(date ? { date } : {}), text: `${topic.posts_count ?? 1} posts.` }];
  });
}

async function cask(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  const answer = await json<{ token?: string; name?: string[]; version?: string }>(source.url, deps);
  if (!answer.token || !answer.version) throw new SourceError("not readable");
  const label = source.version ?? answer.name?.[0] ?? answer.token;
  return [
    {
      title: `${label} ${answer.version} (Homebrew cask ${answer.token})`,
      url: `https://formulae.brew.sh/cask/${answer.token}`,
      text: `Homebrew lists ${label} at version ${answer.version}.`,
      version: { label, value: answer.version },
    },
  ];
}

interface Cycle {
  cycle?: string;
  latest?: string;
  latestReleaseDate?: string;
  releaseDate?: string;
  lts?: boolean;
  link?: string;
}

// The newest cycle is the latest generally available release; the newest one
// marked long-term support is the LTS.
async function endOfLife(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  const cycles = await json<Cycle[]>(source.url, deps);
  if (!Array.isArray(cycles)) throw new SourceError("not readable");
  const page = source.url.replace("/api/", "/").replace(/\.json$/, "");
  const fact = (label: string, cycle: Cycle | undefined): RawItem[] => {
    if (!cycle?.cycle) return [];
    const date = isoOf(cycle.latestReleaseDate ?? cycle.releaseDate);
    return [
      {
        title: `${label} ${cycle.cycle}`,
        url: cycle.link ?? page,
        ...(date ? { date } : {}),
        text: `${label} is ${cycle.cycle}; its latest update is ${cycle.latest ?? "unknown"}${cycle.latestReleaseDate ? `, released ${cycle.latestReleaseDate}` : ""}.`,
        version: { label, value: cycle.cycle },
      },
    ];
  };
  return [...fact("JDK GA", cycles[0]), ...fact("JDK LTS", cycles.find((cycle) => cycle.lts === true))];
}

async function goDownloads(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  const releases = await json<{ version?: string; stable?: boolean }[]>(source.url, deps);
  const latest = Array.isArray(releases) ? releases.find((release) => release.stable && release.version?.startsWith("go")) : undefined;
  if (!latest?.version) throw new SourceError("not readable");
  const value = latest.version.slice(2);
  return [
    {
      title: `Go ${value} is the latest stable release`,
      url: "https://go.dev/dl/",
      text: `go.dev/dl lists ${latest.version} as the newest stable release.`,
      version: { label: source.version ?? "Go stable", value },
    },
  ];
}

async function rustManifest(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  const toml = await get(source.url, deps);
  const version = /\[pkg\.rust\]\s*\nversion = "(\d+\.\d+\.\d+)[^"]*"/.exec(toml)?.[1];
  const date = /^date = "(\d{4}-\d\d-\d\d)"/m.exec(toml)?.[1];
  if (!version) throw new SourceError("not readable");
  const published = isoOf(date);
  return [
    {
      title: `Rust ${version} is the stable channel`,
      url: source.url,
      ...(published ? { date: published } : {}),
      text: `The stable channel manifest dated ${date ?? "unknown"} names rust ${version}.`,
      version: { label: source.version ?? "Rust stable", value: version },
    },
  ];
}

interface Advisory {
  ghsa_id?: string;
  cve_id?: string | null;
  summary?: string;
  html_url?: string;
  published_at?: string;
  severity?: string;
  vulnerabilities?: { package?: { name?: string } | null }[];
}

async function advisories(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  const all = await json<Advisory[]>(source.url, deps);
  if (!Array.isArray(all)) throw new SourceError("not readable");
  const match = source.params?.match ? new RegExp(source.params.match, "i") : undefined;
  return all.flatMap((advisory) => {
    if (!advisory.ghsa_id || !advisory.html_url || !advisory.summary) return [];
    const packages = (advisory.vulnerabilities ?? []).flatMap((entry) => (entry.package?.name ? [entry.package.name] : []));
    if (match && !match.test(`${advisory.summary} ${packages.join(" ")}`)) return [];
    const date = isoOf(advisory.published_at);
    const ids = [advisory.cve_id, advisory.ghsa_id].filter(Boolean).join(" / ");
    return [
      {
        title: `${advisory.cve_id ?? advisory.ghsa_id}: ${advisory.summary}`,
        url: advisory.html_url,
        ...(date ? { date } : {}),
        text: `${ids}. Severity ${advisory.severity ?? "unknown"}. Packages: ${packages.join(", ") || "unknown"}.`,
      },
    ];
  });
}

async function webPage(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  if (!deps.page) throw new SourceError("the browser service is not installed");
  let page: Page;
  try {
    page = await Promise.race([
      deps.page(source.url),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), SOURCE_TIMEOUT_MS).unref()),
    ]);
  } catch (err) {
    throw new SourceError(/timed out/.test(String(err)) ? "timed out" : "unreachable");
  }
  if (page.status >= 400) throw new SourceError(`HTTP ${page.status}`, REFUSED.includes(page.status));
  try {
    const article = extractArticle(page.body, page.url);
    return [{ title: article.title ?? source.label, url: source.url, text: article.markdown }];
  } catch {
    throw new SourceError("not readable");
  }
}

const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

// One search of the owner's saved words, for results Brave first saw in the window, and its first results opened. A page is kept only
// when it gives its own publication date and that date is in the window: Brave's filter is by when it saw a page, which is not the same.
async function savedSearch(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  const web = deps.search;
  if (!web || "blocked" in web) throw new SourceError(web?.blocked ?? "no search may run here");
  // The words were checked when they were saved; checked again, since a row may have been written by another release.
  const asked = chosenQuery(source.params?.q ?? "");
  if ("refused" in asked) throw new SourceError("its words are not a short public search");
  if (!web.reserve()) throw new SourceError("routines have used their share of this month's searches");
  const since = deps.since.getTime();
  const now = web.now();
  let results: { url: string }[];
  try {
    // From the day before the window opens, since Brave's days are UTC and the window may open late in a New York day.
    results = await web.search(asked.query, AbortSignal.timeout(SOURCE_TIMEOUT_MS), { freshness: `${utcDay(since - 86_400_000)}to${utcDay(now)}` });
  } catch (err) {
    throw new SourceError(err instanceof Error && !/abort|timeout/i.test(err.name) ? err.message : "the search did not answer");
  }
  const picked: string[] = [];
  for (const result of results) {
    if (picked.length === SEARCH_PAGES) break;
    if (!result.url.startsWith("https://") || deps.given?.has(result.url) || picked.includes(result.url)) continue;
    picked.push(result.url);
  }
  const items: RawItem[] = [];
  let failed = 0;
  for (let at = 0; at < picked.length; at += SEARCH_PAGES_AT_ONCE) {
    const opened = await Promise.all(picked.slice(at, at + SEARCH_PAGES_AT_ONCE).map((url) => web.open(url, AbortSignal.timeout(SEARCH_PAGE_MS)).catch((): Opened => ({ failed: "it took too long to open" }))));
    for (const one of opened) {
      if ("failed" in one) {
        failed++;
        continue;
      }
      const { page } = one;
      const published = page.published ? Date.parse(page.published) : Number.NaN;
      // The window reads the stamp as the page gave it: moved to noon UTC, a page dated today would fall after the clock for a briefing
      // sent before 7 AM in New York (8 AM in summer). The item's date is the one a feed item would get, so a page that gave only its day
      // is that day in the briefing.
      const date = isoOf(page.published);
      if (date === undefined || !(published >= since && published <= now) || deps.given?.has(page.url) || items.some((item) => item.url === page.url)) continue;
      items.push({ title: page.title || new URL(page.url).hostname, url: page.url, date, text: page.passages.join("\n") });
    }
  }
  if (picked.length > 0 && failed === picked.length) throw new SourceError(`none of its ${picked.length} result pages opened`);
  return items;
}

export async function readSource(source: SourceDef, deps: ReadDeps): Promise<RawItem[]> {
  switch (source.kind) {
    case "feed":
      return parseFeed(await getFeed(source.url, deps), source.url).slice(0, MAX_PER_SOURCE);
    case "github-releases":
      return githubReleases(source, deps);
    case "github-issues":
      return githubIssues(source, deps);
    case "github-search":
      return githubSearch(source, deps);
    case "hn":
      return hackerNews(source, deps);
    case "reddit":
      return reddit(source, deps);
    case "discourse":
      return discourse(source, deps);
    case "cask":
      return cask(source, deps);
    case "eol":
      return endOfLife(source, deps);
    case "go-dl":
      return goDownloads(source, deps);
    case "rust-manifest":
      return rustManifest(source, deps);
    case "ghsa":
      return advisories(source, deps);
    case "html":
      return webPage(source, deps);
    case "search":
      return savedSearch(source, deps);
    case "calendar":
    case "forecast":
    case "team":
      // The digest reads these itself (src/digest); as a window source they would be fetched as a page.
      throw new SourceError("a digest source is not read as a feed");
  }
}
