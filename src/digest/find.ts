// Code finds what the source finder named, each in its own service, and writes every address. A model never writes one: it names a calendar,
// a place and teams, and what code cannot find is said as "not read", never guessed. Setup spends no search; every request here is a GET
// to a service the digest already uses, except Open-Meteo's geocoding, which is asked only when a place is set up or changed, never at a run.
import type { Wanted } from "../briefings/finder.js";
import type { SourceDef } from "../briefings/types.js";
import { GoogleError } from "../google.js";
import { USER_AGENT } from "../sources/web.js";
import { unlinked, type CalendarReader } from "./calendar.js";
import { until } from "../briefings/public.js";
import { parseDigestAddress } from "./sources.js";
import { ForecastError, gridOf } from "./weather.js";

const API = "https://www.googleapis.com/calendar/v3";
const GEOCODER = "https://geocoding-api.open-meteo.com/v1/search";
const ESPN = "https://site.api.espn.com/apis/site/v2/sports";

export interface Found {
  sources: SourceDef[];
  // One line each, for what could not be found or is not followed.
  notRead: string[];
  // Other places the name could mean, for the question.
  otherPlaces: string[];
}

interface Entry {
  id?: string;
  summary?: string;
  summaryOverride?: string;
  primary?: boolean;
}

const titleOf = (entry: Entry): string => unlinked(entry.summaryOverride ?? entry.summary ?? entry.id ?? "");
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const PRIMARY = /^(?:my|my own|my main|my personal|the|your)?\s*(?:own\s+|main\s+|personal\s+)?(?:primary\s+)?calendar$|^primary$|^my calendar$|^me$/i;

async function calendarList(google: CalendarReader): Promise<Entry[]> {
  const entries: Entry[] = [];
  let page: string | undefined;
  for (let n = 0; n < 3; n++) {
    const list = await google.call<{ items?: Entry[]; nextPageToken?: string }>(`${API}/users/me/calendarList?fields=nextPageToken,items(id,summary,summaryOverride,primary)&maxResults=250${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
    entries.push(...(list.items ?? []));
    page = list.nextPageToken;
    if (!page) break;
  }
  return entries;
}

// The owner's calendars named in words: "my calendar" and the account's own address pick the primary one; otherwise an exact id, then an exact title,
// ignoring case, with "the" and a trailing "calendar" taken off. A title two calendars share is not guessed at.
export async function findCalendars(google: CalendarReader | undefined, names: string[]): Promise<Found> {
  const found: Found = { sources: [], notRead: [], otherPlaces: [] };
  if (names.length === 0) return found;
  if (!google) {
    found.notRead.push(...names.map((name) => `${name} (there is no Google sign-in yet; run setup's Google sign-in)`));
    return found;
  }
  let entries: Entry[];
  try {
    entries = await calendarList(google);
  } catch (err) {
    const why = err instanceof GoogleError && (err.status === 401 || err.status === 403) ? "Google refused the calendar read; sign in to Google again with setup" : "Google did not answer";
    found.notRead.push(...names.map((name) => `${name} (${why})`));
    return found;
  }
  const taken = new Set<string>();
  for (const name of names) {
    const bare = name.replace(/^(?:the|my)\s+/i, "").replace(/\s+calendar$/i, "").trim();
    const primary = entries.find((entry) => entry.primary);
    let entry: Entry | undefined;
    if (PRIMARY.test(name.trim()) || (primary && primary.id && same(name, primary.id))) entry = primary;
    if (!entry) entry = entries.find((candidate) => candidate.id !== undefined && same(candidate.id, name));
    if (!entry) {
      const titled = (wanted: string) => entries.filter((candidate) => [candidate.summary, candidate.summaryOverride].some((title) => title !== undefined && same(title, wanted)));
      const exact = titled(name);
      const loose = exact.length > 0 || !bare ? exact : titled(bare);
      if (loose.length > 1) {
        found.notRead.push(`${name} (more than one of your calendars has that title)`);
        continue;
      }
      entry = loose[0];
    }
    if (!entry?.id) {
      const titles = entries.map(titleOf).filter(Boolean).slice(0, 12);
      found.notRead.push(`${name} (none of your calendars has that title${titles.length ? `; your calendars are ${titles.join(", ")}` : ""})`);
      continue;
    }
    if (taken.has(entry.id)) continue;
    taken.add(entry.id);
    const title = titleOf(entry) || entry.id;
    const parsed = parseDigestAddress(`https://calendar.google.com/calendar/embed?src=${encodeURIComponent(entry.id)}&title=${encodeURIComponent(title)}`);
    if (!parsed) continue;
    found.sources.push({ id: "", label: title, kind: "calendar", url: parsed.url, official: false, params: { ...parsed.params, ...(entry.primary ? { primary: "1" } : {}) } });
  }
  return found;
}

const STATES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia",
  HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan",
  MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York",
  NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota",
  TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
};
const stateName = (said: string): string | undefined => {
  const text = said.trim().replace(/\./g, "");
  if (!text) return undefined;
  const byCode = STATES[text.toUpperCase()];
  if (byCode) return byCode;
  return Object.values(STATES).find((name) => same(name, text));
};

interface Place {
  name: string;
  latitude: number;
  longitude: number;
  admin1?: string;
  admin2?: string;
  population?: number;
  country_code?: string;
}

async function getJson(url: string, send: typeof fetch): Promise<unknown> {
  const res = await send(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// The place's coordinates from Open-Meteo's geocoding (GeoNames data, CC BY 4.0), in the United States, in the named state, the most populous first;
// then the National Weather Service must have a forecast for the point. The other places the name could mean are named, never chosen.
export async function findPlace(place: { name: string; state: string } | null, send: typeof fetch): Promise<Found> {
  const found: Found = { sources: [], notRead: [], otherPlaces: [] };
  if (!place) return found;
  const name = place.name.replace(/,.*$/, "").trim();
  const state = stateName(place.state) ?? stateName(place.name.replace(/^.*,/, ""));
  let results: Place[];
  try {
    const query = new URLSearchParams({ name, count: "20", language: "en", countryCode: "US" });
    const body = (await getJson(`${GEOCODER}?${query}`, send)) as { results?: Place[] };
    results = body.results ?? [];
  } catch {
    found.notRead.push(`${place.name} (the place search did not answer)`);
    return found;
  }
  const inState = results.filter((entry) => entry.country_code === "US" && same(entry.name, name) && (!state || entry.admin1 === state));
  inState.sort((a, b) => (b.population ?? 0) - (a.population ?? 0));
  const best = inState[0];
  if (!best) {
    found.notRead.push(`${place.name} (no United States place by that name${state ? ` in ${state}` : ""} was found)`);
    return found;
  }
  const lat = Number(best.latitude.toFixed(4));
  const lon = Number(best.longitude.toFixed(4));
  try {
    await gridOf({ lat, lon }, send);
  } catch (err) {
    found.notRead.push(`${place.name} (${err instanceof ForecastError ? err.message : "the forecast service did not answer"})`);
    return found;
  }
  const label = [best.name, best.admin2, best.admin1].filter(Boolean).join(", ");
  const parsed = parseDigestAddress(`https://forecast.weather.gov/MapClick.php?lat=${lat}&lon=${lon}`);
  if (!parsed) return found;
  found.sources.push({ id: "", label, kind: "forecast", url: parsed.url, official: false, params: { ...parsed.params, place: best.name } });
  found.otherPlaces = inState.slice(1, 4).map((entry) => [entry.name, entry.admin2, entry.admin1].filter(Boolean).join(", "));
  return found;
}

interface ListedTeam {
  id: string;
  slug: string;
  abbreviation: string;
  displayName: string;
  shortDisplayName: string;
  name: string;
  location: string;
}

// ESPN's own names for the leagues Sports reads; a soccer club is looked for in each of the men's leagues listed here.
export const LEAGUES = {
  nfl: { path: "football/nfl", label: "NFL" },
  nba: { path: "basketball/nba", label: "NBA" },
  nhl: { path: "hockey/nhl", label: "NHL" },
  mlb: { path: "baseball/mlb", label: "MLB" },
} as const;
export const SOCCER = {
  "eng.1": "Premier League",
  "esp.1": "La Liga",
  "ger.1": "Bundesliga",
  "ita.1": "Serie A",
  "fra.1": "Ligue 1",
  "usa.1": "MLS",
} as const;

type Pick = { league: "nfl" | "nba" | "nhl" | "mlb"; competition?: undefined } | { league: "soccer"; competition: keyof typeof SOCCER };
const listPath = (pick: Pick): string => (pick.league === "soccer" ? `soccer/${pick.competition}` : LEAGUES[pick.league].path);

async function teamList(pick: Pick, send: typeof fetch, cache: Map<string, Promise<ListedTeam[]>>): Promise<ListedTeam[]> {
  const path = listPath(pick);
  let list = cache.get(path);
  if (!list) {
    list = (async () => {
      const body = (await getJson(`${ESPN}/${path}/teams`, send)) as { sports?: { leagues?: { teams?: { team: ListedTeam }[] }[] }[] };
      return (body.sports?.[0]?.leagues?.[0]?.teams ?? []).map((entry) => entry.team).filter((team) => team?.id && team.displayName);
    })();
    cache.set(path, list);
  }
  return list;
}

const lower = (text: string | undefined) => (text ?? "").trim().toLowerCase();

// The teams in one list that the words name: a display name, short name, name, location and name, or abbreviation, ignoring case; a location alone
// when only one team has it.
function matches(list: ListedTeam[], said: string): ListedTeam[] {
  const wanted = lower(said.replace(/^the\s+/i, ""));
  const named = list.filter((team) => [team.displayName, team.shortDisplayName, team.name, `${team.location} ${team.name}`, team.abbreviation].some((alias) => lower(alias) === wanted));
  if (named.length > 0) return named;
  const there = list.filter((team) => lower(team.location) === wanted);
  return there.length === 1 ? there : [];
}

const ALL: Pick[] = [
  ...(Object.keys(LEAGUES) as (keyof typeof LEAGUES)[]).map((league): Pick => ({ league })),
  ...(Object.keys(SOCCER) as (keyof typeof SOCCER)[]).map((competition): Pick => ({ league: "soccer", competition })),
];

export async function findTeams(teams: Wanted["teams"], send: typeof fetch): Promise<Found> {
  const found: Found = { sources: [], notRead: [], otherPlaces: [] };
  const cache = new Map<string, Promise<ListedTeam[]>>();
  const seen = new Set<string>();
  for (const wanted of teams) {
    if (wanted.league === "other") {
      found.notRead.push(`${wanted.name} (only NFL, NBA, NHL, MLB and men's soccer teams are followed)`);
      continue;
    }
    // The league the finder named breaks ties; the others are looked in only when it has no such team.
    const first = ALL.filter((pick) => pick.league === wanted.league);
    const hits: { pick: Pick; team: ListedTeam }[] = [];
    try {
      for (const group of [first, ALL.filter((pick) => !first.includes(pick))]) {
        for (const pick of group) for (const team of matches(await teamList(pick, send, cache), wanted.name)) hits.push({ pick, team });
        if (hits.length > 0) break;
      }
    } catch {
      found.notRead.push(`${wanted.name} (ESPN's team list did not answer)`);
      continue;
    }
    if (hits.length === 0) {
      found.notRead.push(`${wanted.name} (no team by that name in the NFL, NBA, NHL, MLB or the listed men's soccer leagues)`);
      continue;
    }
    if (hits.length > 1) {
      found.notRead.push(`${wanted.name} (more than one team matches: ${hits.slice(0, 4).map((hit) => hit.team.displayName).join(", ")})`);
      continue;
    }
    const { pick, team } = hits[0]!;
    const key = `${pick.league}:${team.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const address = pick.league === "soccer" ? `https://www.espn.com/soccer/team/_/id/${team.id}/${team.slug.replace(/^[a-z]{2,4}\./, "")}` : `https://www.espn.com/${pick.league}/team/_/name/${team.abbreviation.toLowerCase()}/${team.slug}`;
    const parsed = parseDigestAddress(address);
    if (!parsed) continue;
    const competition = pick.league === "soccer" ? SOCCER[pick.competition] : LEAGUES[pick.league].label;
    found.sources.push({ id: "", label: team.displayName, kind: "team", url: parsed.url, official: false, params: { league: pick.league, espn: team.id, name: team.name ?? team.shortDisplayName ?? team.displayName, full: team.displayName, competition } });
  }
  return found;
}

export interface Described {
  sources: SourceDef[];
  notRead: string[];
  otherPlaces: string[];
}

// Everything the finder named, found: calendars through the owner's list, the place through Open-Meteo and the forecast service, teams through ESPN's lists.
export async function describeFound(wanted: Wanted, deps: { google?: CalendarReader | undefined; fetch: typeof fetch }, signal?: AbortSignal): Promise<Described> {
  // A description of a briefing's projects or feeds is not told that a digest has three parts.
  const briefing = wanted.projects.length + wanted.packages.length + wanted.feeds.length + wanted.arxiv.length + wanted.searches.length > 0;
  const digest = wanted.calendars.length > 0 || wanted.place !== null || wanted.teams.length > 0;
  // Each part checks the turn's deadline before it starts and cannot outlive it: its requests carry the signal and its Google call is abandoned at it.
  const send: typeof fetch = signal ? (input, init) => deps.fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal }) : deps.fetch;
  const google = deps.google && signal ? ({ ...deps.google, call: (...args: Parameters<CalendarReader["call"]>) => until(signal, deps.google!.call(...args)) } as CalendarReader) : deps.google;
  signal?.throwIfAborted();
  const calendars = await findCalendars(google, wanted.calendars);
  signal?.throwIfAborted();
  const place = await findPlace(wanted.place, send);
  signal?.throwIfAborted();
  const teams = await findTeams(wanted.teams, send);
  const parts = [calendars, place, teams];
  return {
    sources: parts.flatMap((part) => part.sources),
    notRead: [...parts.flatMap((part) => part.notRead), ...wanted.unread.map((entry) => `${entry} (${briefing && !digest ? "not something a briefing can read" : "a digest has only Calendar, Weather and Sports"})`)],
    otherPlaces: parts.flatMap((part) => part.otherPlaces),
  };
}
