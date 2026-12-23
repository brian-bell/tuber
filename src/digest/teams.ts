// The Sports part, written by code from the leagues' own schedule JSON. The Penguins and the Pirates come from the NHL's and MLB's
// services because ESPN leaves out their local channel; the rest come from ESPN's schedule for the team. A page is never opened.
import { addDays, etParts } from "../briefings/time.js";
import { USER_AGENT } from "../sources/web.js";
import { clockET } from "./weather.js";

export type League = "nfl" | "nba" | "nhl" | "mlb" | "soccer";

export interface Team {
  league: League;
  // ESPN's id for the team, which is also what its schedule is asked for.
  espn: string;
  // What the lines call the team: "Penguins", "Chelsea".
  name: string;
  // The NHL's three-letter code and MLB's team number, for the two leagues read from their own services.
  nhl?: string;
  mlb?: number;
}

export interface Game {
  start: Date;
  opponent: string;
  home: boolean;
  state: "final" | "live" | "scheduled" | "postponed";
  own?: number;
  other?: number;
  // How it ended when not in regulation: "OT", "SO", "extra innings", "extra time", "penalties".
  ended?: string;
  tv: string[];
}

export class TeamError extends Error {}

const ESPN = "https://site.api.espn.com/apis/site/v2/sports";
export const ESPN_PATH: Record<Exclude<League, "nhl" | "mlb">, string> = { nfl: "football/nfl", nba: "basketball/nba", soccer: "soccer/all" };

async function getJson(url: string, send: typeof fetch): Promise<unknown> {
  let res: Response;
  try {
    res = await send(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new TeamError("it did not answer");
  }
  if (!res.ok) throw new TeamError(`it answered HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new TeamError("it sent something unreadable");
  }
}

const num = (value: unknown): number | undefined => {
  const n = typeof value === "object" && value !== null ? ((value as { value?: unknown; displayValue?: unknown }).value ?? (value as { displayValue?: unknown }).displayValue) : value;
  const parsed = typeof n === "string" ? Number(n) : n;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined;
};

const TV_NAMES: Record<string, string> = { "USA Net": "USA Network", "SN-PIT": "SportsNet Pittsburgh", "ESPN+": "ESPN+", NBCSN: "NBCSN" };
const tvName = (name: string): string => TV_NAMES[name] ?? name;
// ESPN marks some Spanish-language channels as English; the owner reads English.
const SPANISH = /^(Tele|Telemundo|Universo|Univision|UniM[aá]s|TUDN|ESPN Deportes|Peacock en Espa)/i;
const unique = (names: string[]): string[] => [...new Set(names.filter((name) => !SPANISH.test(name)).map(tvName))].slice(0, 3);

// --- ESPN ------------------------------------------------------------------

interface EspnCompetitor {
  homeAway?: string;
  score?: unknown;
  team?: { id?: string; displayName?: string; shortDisplayName?: string };
}
interface EspnEvent {
  id?: string;
  date?: string;
  competitions?: {
    competitors?: EspnCompetitor[];
    broadcasts?: { type?: { shortName?: string }; market?: { type?: string }; media?: { shortName?: string }; lang?: string; region?: string }[];
    status?: { type?: { name?: string; state?: string; completed?: boolean; detail?: string } };
  }[];
}

const ENDED: [RegExp, string][] = [
  [/\bSO\b|shootout/i, "SO"],
  [/pens/i, "penalties"],
  [/AET/i, "extra time"],
  [/\bOT\b/i, "OT"],
];

export function espnGame(event: EspnEvent, team: Team): Game | undefined {
  const comp = event.competitions?.[0];
  const own = comp?.competitors?.find((c) => c.team?.id === team.espn);
  const other = comp?.competitors?.find((c) => c.team?.id !== team.espn);
  if (!event.date || !comp || !own || !other) return undefined;
  const type = comp.status?.type;
  const state: Game["state"] = /POSTPONED|CANCEL|SUSPENDED/i.test(type?.name ?? "") ? "postponed" : type?.completed ? "final" : type?.state === "in" ? "live" : "scheduled";
  const home = own.homeAway === "home";
  const english = (comp.broadcasts ?? []).filter((b) => b.lang === "en" && b.region === "us" && b.type?.shortName !== "Subscription Package");
  const national = english.filter((b) => b.market?.type === "National");
  // Soccer broadcasts carry no market: every English-language US one counts.
  const side = english.filter((b) => b.market === undefined || b.market.type === (home ? "Home" : "Away"));
  const tv = unique((national.length ? national : side).flatMap((b) => (b.media?.shortName ? [b.media.shortName] : [])));
  const ended = state === "final" ? ENDED.find(([pattern]) => pattern.test(type?.detail ?? ""))?.[1] : undefined;
  const ownScore = num(own.score);
  const otherScore = num(other.score);
  return {
    start: new Date(event.date),
    opponent: other.team?.displayName ?? other.team?.shortDisplayName ?? "an opponent",
    home,
    state,
    ...(ownScore !== undefined ? { own: ownScore } : {}),
    ...(otherScore !== undefined ? { other: otherScore } : {}),
    ...(ended ? { ended } : {}),
    tv,
  };
}

async function espnGames(team: Team, send: typeof fetch): Promise<Game[]> {
  const base = `${ESPN}/${ESPN_PATH[team.league as keyof typeof ESPN_PATH]}/teams/${team.espn}/schedule`;
  // Results and upcoming games are separate reads for soccer; the playoffs are a season type of their own for the US leagues.
  const urls = team.league === "soccer" ? [base, `${base}?fixture=true`] : [base, `${base}?seasontype=3`];
  const events = new Map<string, EspnEvent>();
  let failure: TeamError | undefined;
  let answered = 0;
  for (const url of urls) {
    try {
      const body = (await getJson(url, send)) as { events?: EspnEvent[] };
      answered++;
      for (const event of body.events ?? []) events.set(event.id ?? `${event.date}`, event);
    } catch (err) {
      failure ??= err instanceof TeamError ? err : new TeamError("it could not be read");
    }
  }
  // The first read is the schedule; a missing second one only leaves out the playoffs or the fixtures.
  if (answered === 0 || (failure && team.league === "soccer")) throw failure ?? new TeamError("it could not be read");
  return [...events.values()].flatMap((event) => espnGame(event, team) ?? []);
}

// --- NHL -------------------------------------------------------------------

interface NhlGame {
  startTimeUTC?: string;
  gameState?: string;
  gameScheduleState?: string;
  tvBroadcasts?: { market?: string; countryCode?: string; network?: string }[];
  homeTeam?: { abbrev?: string; score?: number; placeName?: { default?: string }; commonName?: { default?: string } };
  awayTeam?: { abbrev?: string; score?: number; placeName?: { default?: string }; commonName?: { default?: string } };
  gameOutcome?: { lastPeriodType?: string };
}

export function nhlGame(game: NhlGame, team: Team): Game | undefined {
  const home = game.homeTeam?.abbrev === team.nhl;
  const own = home ? game.homeTeam : game.awayTeam;
  const other = home ? game.awayTeam : game.homeTeam;
  if (!game.startTimeUTC || !own || !other || (!home && game.awayTeam?.abbrev !== team.nhl)) return undefined;
  const state: Game["state"] = game.gameScheduleState === "PPD" ? "postponed" : game.gameState === "FINAL" || game.gameState === "OFF" ? "final" : game.gameState === "LIVE" || game.gameState === "CRIT" ? "live" : "scheduled";
  const us = (game.tvBroadcasts ?? []).filter((b) => b.countryCode === "US" && b.network);
  const national = us.filter((b) => b.market === "N");
  const side = us.filter((b) => b.market === (home ? "H" : "A"));
  const last = game.gameOutcome?.lastPeriodType;
  return {
    start: new Date(game.startTimeUTC),
    opponent: `${other.placeName?.default ?? ""} ${other.commonName?.default ?? other.abbrev ?? ""}`.trim(),
    home,
    state,
    ...(own.score !== undefined ? { own: own.score } : {}),
    ...(other.score !== undefined ? { other: other.score } : {}),
    ...(state === "final" && (last === "OT" || last === "SO") ? { ended: last } : {}),
    tv: unique((national.length ? national : side).map((b) => b.network!)),
  };
}

async function nhlGames(team: Team, send: typeof fetch, yesterday: string): Promise<Game[]> {
  const body = (await getJson(`https://api-web.nhle.com/v1/club-schedule/${team.nhl}/week/${yesterday}`, send)) as { games?: NhlGame[] };
  return (body.games ?? []).flatMap((game) => nhlGame(game, team) ?? []);
}

// --- MLB -------------------------------------------------------------------

interface MlbGame {
  gameDate?: string;
  status?: { abstractGameState?: string; detailedState?: string };
  teams?: { home?: { team?: { id?: number; name?: string }; score?: number }; away?: { team?: { id?: number; name?: string }; score?: number } };
  linescore?: { currentInning?: number; scheduledInnings?: number };
  broadcasts?: { name?: string; type?: string; homeAway?: string; isNational?: boolean; language?: string }[];
}

export function mlbGame(game: MlbGame, team: Team): Game | undefined {
  const home = game.teams?.home?.team?.id === team.mlb;
  const own = home ? game.teams?.home : game.teams?.away;
  const other = home ? game.teams?.away : game.teams?.home;
  if (!game.gameDate || !own || !other || (!home && game.teams?.away?.team?.id !== team.mlb)) return undefined;
  const detailed = game.status?.detailedState ?? "";
  const abstract = game.status?.abstractGameState;
  const state: Game["state"] = /postponed|cancel|suspended/i.test(detailed) ? "postponed" : abstract === "Final" ? "final" : abstract === "Live" ? "live" : "scheduled";
  const tvs = (game.broadcasts ?? []).filter((b) => b.type === "TV" && (b.language ?? "en") === "en" && b.name);
  const national = tvs.filter((b) => b.isNational);
  const side = tvs.filter((b) => b.homeAway === (home ? "home" : "away"));
  const innings = game.linescore?.currentInning ?? 0;
  const regulation = game.linescore?.scheduledInnings ?? 9;
  return {
    start: new Date(game.gameDate),
    opponent: other.team?.name ?? "an opponent",
    home,
    state,
    ...(own.score !== undefined ? { own: own.score } : {}),
    ...(other.score !== undefined ? { other: other.score } : {}),
    ...(state === "final" && innings > regulation ? { ended: "extra innings" } : {}),
    tv: unique((national.length ? national : side).map((b) => b.name!)),
  };
}

async function mlbGames(team: Team, send: typeof fetch, yesterday: string, today: string): Promise<Game[]> {
  const query = new URLSearchParams({ sportId: "1", teamId: String(team.mlb), startDate: yesterday, endDate: addDays(today, 1), hydrate: "broadcasts(all),linescore" });
  const body = (await getJson(`https://statsapi.mlb.com/api/v1/schedule?${query}`, send)) as { dates?: { games?: MlbGame[] }[] };
  return (body.dates ?? []).flatMap((date) => date.games ?? []).flatMap((game) => mlbGame(game, team) ?? []);
}

// --- the part --------------------------------------------------------------

export interface Day {
  yesterday: Game[];
  today: Game[];
}

export async function readTeam(team: Team, send: typeof fetch, now: Date): Promise<Day> {
  const today = etParts(now).date;
  const yesterday = addDays(today, -1);
  const games =
    team.league === "nhl" ? await nhlGames(team, send, yesterday) : team.league === "mlb" ? await mlbGames(team, send, yesterday, today) : await espnGames(team, send);
  const on = (date: string) => games.filter((game) => etParts(game.start).date === date).sort((a, b) => a.start.getTime() - b.start.getTime());
  return { yesterday: on(yesterday), today: on(today) };
}

const ended = (game: Game) => (game.ended ? `, ${game.ended}` : "");
const side = (game: Game) => (game.home ? "home" : "away");

export function yesterdayLine(team: Team, game: Game): string {
  const score = game.own !== undefined && game.other !== undefined ? `${game.own}-${game.other}` : undefined;
  if (game.state === "postponed") return `${team.name} vs ${game.opponent} (${side(game)}) was postponed.`;
  if (game.state !== "final" || !score) return `${team.name} ${game.home ? "vs" : "at"} ${game.opponent} (${side(game)}) is not final yet${score ? `, ${score} so far` : ""}.`;
  const verb = game.own! > game.other! ? "beat" : game.own! < game.other! ? "lost to" : "tied";
  return `${team.name} ${verb} ${game.opponent} ${score} (${side(game)}${ended(game)}).`;
}

export function todayLine(team: Team, game: Game): string {
  const where = `${team.name} ${game.home ? "vs" : "at"} ${game.opponent} (${side(game)})`;
  if (game.state === "postponed") return `${where} is postponed.`;
  if (game.state === "live") return `${where} is under way${game.own !== undefined && game.other !== undefined ? `, ${game.own}-${game.other}` : ""}.`;
  return `${where}, ${clockET(game.start)} ET${game.tv.length ? `, ${game.tv.join(", ")}` : ""}.`;
}

export interface TeamRead {
  team: Team;
  day?: Day;
  // Why it could not be read.
  failed?: string;
}

// The part's lines. Teams that are off are left out, and with no game at all it says so.
export function sportsLines(reads: TeamRead[]): string[] {
  const lines: string[] = [];
  const section = (heading: string, rows: string[]) => {
    if (rows.length) lines.push(`${heading}:`, ...rows.map((row) => `• ${row}`));
  };
  section("Yesterday", reads.flatMap((read) => (read.day?.yesterday ?? []).map((game) => yesterdayLine(read.team, game))));
  section("Today", reads.flatMap((read) => (read.day?.today ?? []).map((game) => todayLine(read.team, game))));
  if (lines.length === 0 && reads.every((read) => !read.failed)) lines.push("Nobody plays.");
  for (const read of reads) if (read.failed) lines.push(`I could not read the ${read.team.name} schedule (${read.failed}).`);
  return lines;
}

export async function sportsPart(teams: Team[], send: typeof fetch, now: Date): Promise<string[]> {
  const reads = await Promise.all(
    teams.map(async (team): Promise<TeamRead> => {
      try {
        return { team, day: await readTeam(team, send, now) };
      } catch (err) {
        return { team, failed: err instanceof TeamError ? err.message : "it could not be read" };
      }
    }),
  );
  return sportsLines(reads);
}
