// Release and security lookups the owner asks for in the chat. Code reads the
// services and writes the reply; the tool route's model is told only the identifiers,
// titles, versions, dates and links, and never an advisory's or a release's text.
import { markdownLink } from "../importer.js";
import { USER_AGENT } from "../sources/web.js";
import { readSource, SourceError, type RawItem } from "./readers.js";
import { etShort } from "./time.js";
import type { SourceDef } from "./types.js";

export class LookupError extends Error {}

export interface LookupDeps {
  fetch: typeof fetch;
  now: () => Date;
}

const readDeps = (deps: LookupDeps) => ({ fetch: deps.fetch, page: undefined, since: new Date(deps.now().getTime() - 7 * 86_400_000) });

// --- versions --------------------------------------------------------------

interface Subject {
  label: string;
  // The GitHub repository whose releases hold the versions and their notes.
  repo?: string;
  special?: "jdk" | "go" | "rust";
}

const SUBJECTS: Record<string, Subject> = {
  jdk: { label: "JDK", special: "jdk" },
  go: { label: "Go", special: "go" },
  rust: { label: "Rust", special: "rust", repo: "rust-lang/rust" },
  "spring-boot": { label: "Spring Boot", repo: "spring-projects/spring-boot" },
  "spring-framework": { label: "Spring Framework", repo: "spring-projects/spring-framework" },
  "spring-security": { label: "Spring Security", repo: "spring-projects/spring-security" },
  "spring-ai": { label: "Spring AI", repo: "spring-projects/spring-ai" },
  "spring-data": { label: "Spring Data Commons", repo: "spring-projects/spring-data-commons" },
  "spring-cloud": { label: "Spring Cloud", repo: "spring-cloud/spring-cloud-release" },
  "claude-code": { label: "Claude Code", repo: "anthropics/claude-code" },
  codex: { label: "Codex CLI", repo: "openai/codex" },
};
const ALIASES: Record<string, string> = { java: "jdk", openjdk: "jdk", golang: "go", claude: "claude-code", "openai-codex": "codex", spring: "spring-boot" };

export const SUBJECT_NAMES = Object.keys(SUBJECTS);

const REPO = /^[\w.-]+\/[\w.-]+$/;

export function subjectOf(text: string): Subject {
  const key = text.trim().toLowerCase().replace(/[\s_]+/g, "-");
  const known = SUBJECTS[ALIASES[key] ?? key];
  if (known) return known;
  const repo = /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+?)\/?$/i.exec(text.trim())?.[1];
  if (repo && REPO.test(repo)) return { label: repo, repo };
  throw new LookupError(`I do not know ${text}. Name one of ${SUBJECT_NAMES.join(", ")}, or a GitHub project as owner/name.`);
}

export interface VersionRow {
  label: string;
  value: string;
  date?: string;
  url: string;
}

const releases = (repo: string, label?: string): SourceDef => ({
  id: "lookup",
  label: `${repo} releases`,
  kind: "github-releases",
  url: `https://api.github.com/repos/${repo}/releases?per_page=30`,
  official: true,
  ...(label ? { version: label } : {}),
});

async function read(source: SourceDef, deps: LookupDeps): Promise<RawItem[]> {
  try {
    return await readSource(source, readDeps(deps));
  } catch (err) {
    throw new LookupError(`${source.label} could not be read${err instanceof SourceError ? ` (${err.message})` : ""}.`);
  }
}

const row = (item: RawItem, url = item.url): VersionRow => ({ label: item.version!.label, value: item.version!.value, ...(item.date ? { date: item.date } : {}), url });

export async function latestVersions(subjectText: string, deps: LookupDeps): Promise<VersionRow[]> {
  const subject = subjectOf(subjectText);
  switch (subject.special) {
    case "jdk": {
      const items = await read({ id: "lookup", label: "endoflife.date JDK", kind: "eol", url: "https://endoflife.date/api/oracle-jdk.json", official: true }, deps);
      return items.filter((item) => item.version).map((item) => row(item));
    }
    case "go": {
      const [item] = await read({ id: "lookup", label: "go.dev/dl", kind: "go-dl", url: "https://go.dev/dl/?mode=json", official: true, version: "Go" }, deps);
      return item?.version ? [row(item, `https://go.dev/doc/devel/release#go${item.version.value}`)] : [];
    }
    case "rust": {
      const [item] = await read({ id: "lookup", label: "the Rust stable manifest", kind: "rust-manifest", url: "https://static.rust-lang.org/dist/channel-rust-stable.toml", official: true, version: "Rust" }, deps);
      if (!item?.version) return [];
      const release = (await read(releases("rust-lang/rust"), deps).catch(() => [])).find((entry) => entry.url.endsWith(`/${item.version!.value}`));
      return [row(item, release?.url ?? item.url)];
    }
    default: {
      const items = await read(releases(subject.repo!, subject.label), deps);
      const [latest] = items.filter((item) => item.version);
      if (!latest) throw new LookupError(`${subject.label} has no published release.`);
      return [row(latest)];
    }
  }
}

export function renderVersions(rows: VersionRow[]): string {
  return rows.map((entry) => `${entry.label} ${entry.value}${entry.date ? ` (${etShort(entry.date)})` : ""}: ${markdownLink("release page", entry.url)}`).join("\n");
}

// --- release notes ---------------------------------------------------------

export interface ReleaseNotes {
  label: string;
  version: string;
  title: string;
  url: string;
  date?: string;
  text: string;
}

export async function releaseNotes(subjectText: string, version: string | undefined, deps: LookupDeps): Promise<ReleaseNotes> {
  const subject = subjectOf(subjectText);
  if (!subject.repo) throw new LookupError(`${subject.label} does not publish release notes I can read; ask for its latest version for the link.`);
  const items = (await read(releases(subject.repo, subject.label), deps)).filter((item) => item.version || item.text || item.title);
  const wanted = version?.trim().replace(/^v(?=\d)/, "");
  const found = wanted
    ? items.find((item) => item.url.split("/").at(-1)!.replace(/^v(?=\d)/, "") === wanted)
    : items.find((item) => item.version);
  if (!found) throw new LookupError(`I found no ${subject.label} release${wanted ? ` ${wanted}` : ""} among the newest releases.`);
  return {
    label: subject.label,
    version: found.version?.value ?? found.url.split("/").at(-1)!.replace(/^v(?=\d)/, ""),
    title: found.title,
    url: found.url,
    ...(found.date ? { date: found.date } : {}),
    text: found.text,
  };
}

// --- advisories ------------------------------------------------------------

export const ECOSYSTEMS = {
  maven: { ghsa: "maven", osv: "Maven" },
  go: { ghsa: "go", osv: "Go" },
  rust: { ghsa: "rust", osv: "crates.io" },
  npm: { ghsa: "npm", osv: "npm" },
  pip: { ghsa: "pip", osv: "PyPI" },
} as const;
export type Ecosystem = keyof typeof ECOSYSTEMS;

export interface Advisory {
  // Every identifier the services gave it: GHSA, CVE, RUSTSEC, GO.
  ids: string[];
  title: string;
  date?: string;
  url: string;
  from: string[];
}

const LIMIT = 8;
const MAX_ENTRIES_READ = 6;

async function fetchText(url: string, deps: LookupDeps, init: RequestInit = {}): Promise<string> {
  let res: Response;
  try {
    res = await deps.fetch(url, {
      ...init,
      headers: { "user-agent": USER_AGENT, accept: "application/json, text/plain, */*", ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new SourceError("unreachable");
  }
  if (!res.ok) throw new SourceError(`HTTP ${res.status}`, [401, 403, 429].includes(res.status));
  return res.text();
}

async function fetchJson<T>(url: string, deps: LookupDeps, init?: RequestInit): Promise<T> {
  try {
    return JSON.parse(await fetchText(url, deps, init)) as T;
  } catch (err) {
    throw err instanceof SourceError ? err : new SourceError("not readable");
  }
}

async function github(ecosystem: Ecosystem, name: string, deps: LookupDeps): Promise<Advisory[]> {
  const query = new URLSearchParams({ ecosystem: ECOSYSTEMS[ecosystem].ghsa, affects: name, type: "reviewed", per_page: "15" });
  const all = await fetchJson<{ ghsa_id?: string; cve_id?: string | null; summary?: string; html_url?: string; published_at?: string }[]>(`https://api.github.com/advisories?${query}`, deps);
  if (!Array.isArray(all)) throw new SourceError("not readable");
  return all.flatMap((entry) =>
    entry.ghsa_id && entry.html_url && entry.summary
      ? [{ ids: [entry.cve_id, entry.ghsa_id].filter((id): id is string => Boolean(id)), title: entry.summary, ...(entry.published_at ? { date: entry.published_at } : {}), url: entry.html_url, from: ["GitHub advisories"] }]
      : [],
  );
}

async function osv(ecosystem: Ecosystem, name: string, deps: LookupDeps): Promise<Advisory[]> {
  const answer = await fetchJson<{ vulns?: { id?: string; aliases?: string[]; summary?: string; published?: string; modified?: string }[] }>("https://api.osv.dev/v1/query", deps, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ package: { name, ecosystem: ECOSYSTEMS[ecosystem].osv } }),
  });
  return (answer.vulns ?? []).flatMap((entry) =>
    entry.id && entry.summary
      ? [{ ids: [entry.id, ...(entry.aliases ?? [])], title: entry.summary, ...(entry.published ?? entry.modified ? { date: (entry.published ?? entry.modified)! } : {}), url: `https://osv.dev/vulnerability/${entry.id}`, from: ["OSV"] }]
      : [],
  );
}

async function goVulnerabilities(name: string, deps: LookupDeps): Promise<Advisory[]> {
  const modules = await fetchJson<{ path?: string; vulns?: { id?: string }[] }[]>("https://vuln.go.dev/index/modules.json", deps);
  const ids = (modules.find((entry) => entry.path === name)?.vulns ?? []).flatMap((entry) => (entry.id && /^GO-\d{4}-\d+$/.test(entry.id) ? [entry.id] : [])).sort().reverse().slice(0, MAX_ENTRIES_READ);
  const found = await Promise.all(
    ids.map(async (id): Promise<Advisory | undefined> => {
      const entry = await fetchJson<{ id?: string; aliases?: string[]; summary?: string; published?: string }>(`https://vuln.go.dev/ID/${id}.json`, deps).catch(() => undefined);
      return entry?.summary ? { ids: [id, ...(entry.aliases ?? [])], title: entry.summary, ...(entry.published ? { date: entry.published } : {}), url: `https://pkg.go.dev/vuln/${id}`, from: ["Go vulnerability database"] } : undefined;
    }),
  );
  return found.flatMap((entry) => (entry ? [entry] : []));
}

async function rustSec(name: string, deps: LookupDeps): Promise<Advisory[]> {
  if (!/^[\w-]+$/.test(name)) return [];
  let listing: { name?: string }[];
  try {
    listing = await fetchJson<{ name?: string }[]>(`https://api.github.com/repos/rustsec/advisory-db/contents/crates/${name}`, deps);
  } catch (err) {
    // A crate with no advisory has no folder.
    if (err instanceof SourceError && err.message === "HTTP 404") return [];
    throw err;
  }
  const ids = (Array.isArray(listing) ? listing : []).flatMap((entry) => (entry.name && /^RUSTSEC-\d{4}-\d{4}\.md$/.test(entry.name) ? [entry.name.slice(0, -3)] : [])).sort().reverse().slice(0, MAX_ENTRIES_READ);
  const found = await Promise.all(
    ids.map(async (id): Promise<Advisory | undefined> => {
      const text = await fetchText(`https://raw.githubusercontent.com/rustsec/advisory-db/main/crates/${name}/${id}.md`, deps).catch(() => undefined);
      return text ? parseRustSec(id, text) : undefined;
    }),
  );
  return found.flatMap((entry) => (entry ? [entry] : []));
}

export function parseRustSec(id: string, text: string): Advisory | undefined {
  const date = /^date = "(\d{4}-\d\d-\d\d)"/m.exec(text)?.[1];
  const title = /^# (.+)$/m.exec(text.replace(/```toml[\s\S]*?```/, ""))?.[1]?.trim();
  if (!title) return undefined;
  const aliases = [...(/^aliases = \[([^\]]*)\]/m.exec(text)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
  return { ids: [id, ...aliases], title, ...(date ? { date } : {}), url: `https://rustsec.org/advisories/${id}.html`, from: ["RustSec"] };
}

const rank = (id: string) => (id.startsWith("CVE-") ? 0 : id.startsWith("RUSTSEC-") || id.startsWith("GO-") ? 1 : 2);

// One advisory is often in several services under different numbers; the ones
// that share a number are one.
export function mergeAdvisories(all: Advisory[]): Advisory[] {
  const merged: Advisory[] = [];
  for (const entry of all) {
    const same = merged.find((other) => other.ids.some((id) => entry.ids.includes(id)));
    if (!same) {
      merged.push({ ...entry, ids: [...new Set(entry.ids)] });
      continue;
    }
    same.ids = [...new Set([...same.ids, ...entry.ids])];
    same.from = [...new Set([...same.from, ...entry.from])];
    if (entry.date && (!same.date || entry.date < same.date)) same.date = entry.date;
  }
  for (const entry of merged) entry.ids.sort((a, b) => rank(a) - rank(b));
  return merged.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "")).slice(0, LIMIT);
}

export interface Advisories {
  found: Advisory[];
  reached: string[];
  notReached: string[];
}

export async function findAdvisories(ecosystem: Ecosystem, name: string, deps: LookupDeps): Promise<Advisories> {
  const queries: [string, () => Promise<Advisory[]>][] = [
    ["GitHub advisories", () => github(ecosystem, name, deps)],
    ["OSV", () => osv(ecosystem, name, deps)],
    ...(ecosystem === "go" ? [["Go vulnerability database", () => goVulnerabilities(name, deps)] as [string, () => Promise<Advisory[]>]] : []),
    ...(ecosystem === "rust" ? [["RustSec", () => rustSec(name, deps)] as [string, () => Promise<Advisory[]>]] : []),
  ];
  const answers = await Promise.allSettled(queries.map(([, run]) => run()));
  const reached: string[] = [];
  const notReached: string[] = [];
  const all: Advisory[] = [];
  answers.forEach((answer, index) => {
    const label = queries[index]![0];
    if (answer.status === "fulfilled") {
      reached.push(label);
      all.push(...answer.value);
    } else notReached.push(`${label} (${answer.reason instanceof SourceError ? answer.reason.message : "not readable"})`);
  });
  return { found: mergeAdvisories(all), reached, notReached };
}

const full = (iso: string) => `${etShort(iso)}, ${/^\d{4}/.exec(iso)?.[0] ?? ""}`;

export function renderAdvisories(ecosystem: Ecosystem, name: string, result: Advisories): string {
  const head = result.found.length
    ? `Advisories for ${name} (${ecosystem}), newest first:`
    : `No advisories found for ${name} (${ecosystem}) in ${result.reached.join(", ") || "any service I could reach"}.`;
  const lines = result.found.map((entry) => `• ${markdownLink(entry.ids.join(" / "), entry.url)}: ${entry.title}${entry.date ? ` (${full(entry.date)})` : ""}`);
  const missing = result.notReached.length ? [`Not reached: ${result.notReached.join("; ")}`] : [];
  return [head, ...lines, ...missing].join("\n");
}

// What the tool route's model is told: identifiers, titles, dates and links.
export const advisoriesForModel = (result: Advisories) => ({
  advisories: result.found.map((entry) => ({ ids: entry.ids, title: entry.title, date: entry.date, link: entry.url })),
  reached: result.reached,
  notReached: result.notReached,
});
