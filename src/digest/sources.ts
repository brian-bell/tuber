// The three source kinds of a morning digest. Each is an address the owner pastes that code maps to a JSON service: the address is
// parsed and never opened as a page, and nothing on it can be read as an instruction.
import { gridOf, ForecastError } from "./weather.js";
import { ESPN_PATH, type League, type Team } from "./teams.js";
import { findCalendar, type CalendarReader } from "./calendar.js";
import { GoogleError } from "../google.js";
import { USER_AGENT } from "../sources/web.js";
import type { SourceDef } from "../briefings/types.js";

export const DIGEST_KINDS = ["calendar", "forecast", "team"] as const;
export type DigestKind = (typeof DIGEST_KINDS)[number];

export class DigestSourceError extends Error {}

export const isDigestKind = (kind: string): kind is DigestKind => (DIGEST_KINDS as readonly string[]).includes(kind);
// A routine whose sources are all digest kinds sends the digest; a routine with none of them is an ordinary one.
export const isDigest = (def: { sources: Pick<SourceDef, "kind">[] }): boolean => def.sources.length > 0 && def.sources.every((source) => isDigestKind(source.kind));
export const mixesKinds = (sources: Pick<SourceDef, "kind">[]): boolean => sources.some((source) => isDigestKind(source.kind)) && sources.some((source) => !isDigestKind(source.kind));

export interface Parsed {
  kind: DigestKind;
  // The address with its parts in a fixed order, so the same source is always the same text.
  url: string;
  params: Record<string, string>;
}

const ESPN_HOSTS = new Set(["www.espn.com", "espn.com"]);

export function parseDigestAddress(raw: string): Parsed | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password) return undefined;
  const host = url.hostname.toLowerCase();
  if (host === "calendar.google.com" && url.pathname === "/calendar/embed") {
    const id = url.searchParams.get("src")?.trim();
    if (!id) throw new DigestSourceError("that calendar address has no src= calendar id");
    const title = url.searchParams.get("title")?.trim();
    const canonical = new URL("https://calendar.google.com/calendar/embed");
    canonical.searchParams.set("src", id);
    if (title) canonical.searchParams.set("title", title);
    return { kind: "calendar", url: canonical.toString(), params: { calendarId: id, ...(title ? { title } : {}) } };
  }
  if (host === "forecast.weather.gov" && url.pathname === "/MapClick.php") {
    const lat = Number(url.searchParams.get("lat"));
    const lon = Number(url.searchParams.get("lon"));
    if (!url.searchParams.get("lat") || !url.searchParams.get("lon") || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      throw new DigestSourceError("that forecast address needs lat= and lon= as numbers");
    }
    return { kind: "forecast", url: `https://forecast.weather.gov/MapClick.php?lat=${lat}&lon=${lon}`, params: { lat: String(lat), lon: String(lon) } };
  }
  if (ESPN_HOSTS.has(host)) {
    const us = /^\/(nfl|nba|nhl|mlb)\/team\/_\/name\/([a-z]{2,4})(?:\/|$)/i.exec(url.pathname);
    if (us) return { kind: "team", url: url.toString(), params: { league: us[1]!.toLowerCase(), key: us[2]!.toLowerCase() } };
    const soccer = /^\/soccer\/(?:team|club)\/_\/id\/(\d+)(?:\/|$)/i.exec(url.pathname);
    if (soccer) return { kind: "team", url: url.toString(), params: { league: "soccer", key: soccer[1]! } };
    throw new DigestSourceError("that ESPN address is not a team page for the NFL, NBA, NHL, MLB or a soccer club");
  }
  return undefined;
}

export const isDigestAddress = (raw: string): boolean => {
  try {
    return parseDigestAddress(raw) !== undefined;
  } catch {
    return true;
  }
};

export interface DigestProbeDeps {
  fetch: typeof fetch;
  // The owner's Google sign-in; absent where there is none.
  google?: CalendarReader | undefined;
}

const NHL_CODES: Record<string, string> = { TB: "TBL", NJ: "NJD", LA: "LAK", SJ: "SJS" };

async function json(url: string, send: typeof fetch): Promise<unknown> {
  try {
    const res = await send(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new DigestSourceError(`it answered HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    throw err instanceof DigestSourceError ? err : new DigestSourceError("it did not answer");
  }
}

// Checks that the service answers for this address, and keeps what code needs later: the calendar's own title, the team's ids.
export async function probeDigest(parsed: Parsed, deps: DigestProbeDeps): Promise<Omit<SourceDef, "id">> {
  if (parsed.kind === "calendar") {
    if (!deps.google) throw new DigestSourceError("there is no Google sign-in yet; run setup's Google sign-in and allow the calendar permissions");
    try {
      const found = await findCalendar(deps.google, parsed.params.calendarId!, parsed.params.title);
      return { label: found.label, kind: "calendar", url: parsed.url, official: false, params: parsed.params };
    } catch (err) {
      if (err instanceof GoogleError && (err.status === 401 || err.status === 403)) throw new DigestSourceError("Google refused the calendar read; sign in to Google again with setup and allow the two calendar permissions");
      if (err instanceof GoogleError && err.status === 404) throw new DigestSourceError("Google has no such calendar for the signed-in account");
      throw new DigestSourceError(err instanceof GoogleError ? `Google answered HTTP ${err.status}` : "Google did not answer");
    }
  }
  if (parsed.kind === "forecast") {
    try {
      await gridOf({ lat: Number(parsed.params.lat), lon: Number(parsed.params.lon) }, deps.fetch);
    } catch (err) {
      throw new DigestSourceError(err instanceof ForecastError ? err.message : "the forecast service did not answer");
    }
    return { label: "Forecast", kind: "forecast", url: parsed.url, official: false, params: parsed.params };
  }
  const league = parsed.params.league as League;
  const path = league === "nhl" ? "hockey/nhl" : league === "mlb" ? "baseball/mlb" : ESPN_PATH[league];
  const body = (await json(`https://site.api.espn.com/apis/site/v2/sports/${path}/teams/${encodeURIComponent(parsed.params.key!)}`, deps.fetch)) as { team?: { id?: string; abbreviation?: string; displayName?: string; name?: string; shortDisplayName?: string } };
  const team = body.team;
  if (!team?.id || !team.displayName) throw new DigestSourceError("ESPN has no such team");
  const params: Record<string, string> = { league, espn: team.id, name: team.name ?? team.shortDisplayName ?? team.displayName };
  if (league === "nhl") {
    const abbr = (team.abbreviation ?? parsed.params.key!).toUpperCase();
    const code = NHL_CODES[abbr] ?? abbr;
    await json(`https://api-web.nhle.com/v1/club-schedule/${code}/week/now`, deps.fetch).catch(() => {
      throw new DigestSourceError("the NHL's schedule has no such team");
    });
    params.nhl = code;
  }
  if (league === "mlb") {
    const list = (await json("https://statsapi.mlb.com/api/v1/teams?sportId=1", deps.fetch)) as { teams?: { id?: number; name?: string }[] };
    const found = list.teams?.find((entry) => entry.name === team.displayName);
    if (!found?.id) throw new DigestSourceError("MLB's schedule has no such team");
    params.mlb = String(found.id);
  }
  return { label: team.displayName, kind: "team", url: parsed.url, official: false, params };
}

export function teamOf(source: SourceDef): Team | undefined {
  const p = source.params ?? {};
  if (source.kind !== "team" || !p.league || !p.espn || !p.name) return undefined;
  return { league: p.league as League, espn: p.espn, name: p.name, ...(p.nhl ? { nhl: p.nhl } : {}), ...(p.mlb ? { mlb: Number(p.mlb) } : {}) };
}
