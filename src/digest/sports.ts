// The Sports part, looked up on the web. Each team costs two searches: one for yesterday's final, one for today's game, with words
// code writes from the team's name and the date. Public pages are opened only by the browser service, a tool-free reader may be sent
// short passages of them, and code keeps a statement only when every figure in it stands in a passage it cites (the lookup's own
// check). The message has no link and no list of pages, so nothing here writes an address.
import { addDays, etLong, etParts } from "../briefings/time.js";
import { errorText, log } from "../log.js";
import type { Fetch } from "../repair/browser.js";
import type { ProbeDeps } from "../briefings/probe.js";
import type { Search, SearchResult } from "../research/brave.js";
import { RESEARCH_LIMITS } from "../research/limits.js";
import { openPage, type OpenedPage } from "../research/pages.js";
import { buildEvidence, parseReaderOutput, verifyReading, type Evidence, type Read1 } from "../research/reader.js";
import type { Reserve } from "../research/run.js";

export type League = "nfl" | "nba" | "nhl" | "mlb" | "soccer";

export interface Team {
  league: League;
  // ESPN's id for the team, kept so the saved address stays the team's page.
  espn: string;
  // What the lines call the team: "Penguins", "Chelsea".
  name: string;
  // What the search is written with: "Pittsburgh Penguins".
  full: string;
}

export interface SportsWeb {
  search: Search;
  page: Fetch;
  resolve: ProbeDeps["resolve"];
  // Absent when no model may read pages; then nothing is stated and the part says so.
  read: Read1 | undefined;
  reserve: Reserve;
  now: () => number;
}

const PAGES_PER_SEARCH = 2;
// The whole Sports part ends inside the browser hold (admission.ts HOLD_MS, four minutes), and spends at most two searches for each of five teams.
export const SPORTS_MS = 200_000;
export const MAX_TEAMS = 5;

// Soccer clubs share names with other sports and with women's and youth sides.
const subject = (team: Team): string => (team.league === "soccer" ? `${team.full} FC men's` : team.full);

const day = (date: string): string => etLong(date).replace(/^\w{3}, /, "");
const WEEKDAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const longDay = (date: string): string => `${WEEKDAY[new Date(`${date}T12:00:00Z`).getUTCDay()]}, ${new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })}`;

export interface Ask {
  // The team's own names; a passage that names neither is about no game of theirs.
  names: string[];
  query: string;
  question: string;
  // The New York day of the game asked about, which a statement's passages must name.
  date: string;
  kind: "final" | "game";
}

export function asks(team: Team, now: Date): { yesterday: Ask; today: Ask } {
  const today = etParts(now).date;
  const yesterday = addDays(today, -1);
  const name = subject(team);
  return {
    yesterday: {
      names: [team.name, team.full],
      query: `${name} final score ${day(yesterday)} ${yesterday.slice(0, 4)}`,
      date: yesterday,
      kind: "final",
      question: `What was the final score of the ${team.full} game played on ${longDay(yesterday)}, ${yesterday.slice(0, 4)} (Eastern time), and was it home or away? Only the men's team counts. Write one sentence: who won or lost, the opponent, the score and home or away. Answer only if a passage gives that day's game; if the team did not play that day, return no claims.`,
    },
    today: {
      names: [team.name, team.full],
      query: `${name} game today ${day(today)} ${today.slice(0, 4)} start time TV`,
      date: today,
      kind: "game",
      question: `Do the ${team.full} play on ${longDay(today)}, ${today.slice(0, 4)} (Eastern time)? Write one sentence: the opponent, home or away, the start time in Eastern time and the TV or streaming channel in English. Only the men's team counts. Answer only if a passage gives that day's game; if the team does not play that day, return no claims.`,
    },
  };
}

export type Outcome = { lines: { text: string; urls: string[] }[] } | { stopped: string };

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
// Every date a passage writes, in the three forms it recognizes: "December 22, 2026" or "Dec 22", "12/22/2026" or "12/22", and 2026-12-22.
function writtenDates(cited: string): { month: number; day: number; year: number | undefined }[] {
  const name = `(${MONTHS.map((month) => `${month}|${month.slice(0, 3)}`).join("|")})`;
  const form = new RegExp(`\\b${name}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4})\\b)?|\\b(\\d{1,2})/(\\d{1,2})(?:/(\\d{4}|\\d{2}))?\\b|\\b(\\d{4})-(\\d{1,2})-(\\d{1,2})\\b`, "gi");
  return [...cited.matchAll(form)].flatMap((m) => {
    if (m[1]) return [{ month: MONTHS.findIndex((month) => month.toLowerCase().startsWith(m[1]!.toLowerCase().slice(0, 3))) + 1, day: Number(m[2]), year: m[3] ? Number(m[3]) : undefined }];
    if (m[4]) return [{ month: Number(m[4]), day: Number(m[5]), year: m[6] ? (m[6].length === 2 ? 2000 + Number(m[6]) : Number(m[6])) : undefined }];
    return [{ month: Number(m[8]), day: Number(m[9]), year: Number(m[7]) }];
  });
}
// True when a passage writes the game's own day, with no other year beside it.
function namesDay(date: string, cited: string): boolean {
  const [year, month, dayOfMonth] = date.split("-").map(Number) as [number, number, number];
  const same = writtenDates(cited).filter((one) => one.month === month && one.day === dayOfMonth);
  return same.length > 0 && same.every((one) => one.year === undefined || one.year === year);
}
// True when a passage writes any date that is not the game's own: another day, or its day in another year.
function namesOtherDate(date: string, cited: string): boolean {
  const [year, month, dayOfMonth] = date.split("-").map(Number) as [number, number, number];
  return writtenDates(cited).some((one) => one.month !== month || one.day !== dayOfMonth || (one.year !== undefined && one.year !== year));
}
// Another side of the club, or a Spanish-language broadcast, is not the game the owner follows.
const OTHER_SIDE = /\b(?:women'?s|nwsl|wsl|u-?\d{2}|under-?\d{2}|academy|reserves?|youth)\b/i;
const SPANISH_TV = /\b(?:telemundo|universo|univision|tudn|espn deportes|en espa[nñ]ol)\b/i;
const EASTERN_START = /\b\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?\s*(?:ET|EST|EDT)\b/i;
const SCORE = /\d+\s*[-–]\s*\d+/;

const namesTeam = (cited: string, ask: Ask): boolean => ask.names.some((name) => cited.toLowerCase().includes(name.toLowerCase()));
// What a statement is for: a score for a final, an Eastern start for a game.
const mark = (ask: Ask): RegExp => (ask.kind === "final" ? SCORE : EASTERN_START);
const scores = (text: string): string[] => [...text.replace(/[\u2212\u2013]/g, "-").matchAll(/(\d+)\s*-\s*(\d+)/g)].map((m) => `${Number(m[1])}-${Number(m[2])}`);
// "7 p.m. ET" and "7:00 PM EST" are one start.
const starts = (text: string): string[] =>
  [...text.matchAll(new RegExp(EASTERN_START.source, "gi"))].map((m) => {
    const [, hour, minute, half] = /(\d{1,2})(?::(\d{2}))?\s*([ap])/i.exec(m[0])!;
    return `${Number(hour)}:${minute ?? "00"}${half!.toLowerCase()}`;
  });
const marks = (ask: Ask, text: string): string[] => (ask.kind === "final" ? scores(text) : starts(text));
const WEEKDAY_WORD = new RegExp(`\\b(?:${WEEKDAY.join("|")})\\b`, "gi");
function namesWeekday(date: string, passage: string): boolean {
  const day = WEEKDAY[new Date(`${date}T12:00:00Z`).getUTCDay()]!.toLowerCase();
  return [...passage.matchAll(WEEKDAY_WORD)].some((m) => m[0].toLowerCase() === day);
}

// Cited passages are read with the titles of their pages because an ESPN preview names its game's date only in its title, "Thunder vs.
// Timberwolves (Dec 25, 2026) Pregame - ESPN", which the reader is shown in the page's header but cannot cite, while its game strip gives
// the start's UTC day and its start line only the weekday.
function withTitles(spans: { page: number; text: string }[], title: (page: number) => string): string {
  return [...spans.map((span) => span.text), ...[...new Set(spans.map((span) => span.page))].map(title)].join("\n");
}

// A statement stands only when the passages it cites, with their pages' titles, name the game's day, the team and the men's side, and it
// carries what it is for. What it is for, a final's score or a game's Eastern start, must stand in a passage that names the day itself, by
// its date or its weekday: a date in another passage may be when something was posted, and nhl.com writes each of its times as the UTC day,
// so without this a Tuesday night recap's score cited beside a "Dec 23" video stamp reads as Wednesday's final, and Tuesday's start from a
// lineups page that names no day reads as Wednesday's game.
function tied(text: string, spans: { page: number; text: string }[], ask: Ask, title: (page: number) => string): boolean {
  const cited = withTitles(spans, title);
  if (!namesDay(ask.date, cited) || OTHER_SIDE.test(cited) || !namesTeam(cited, ask) || !mark(ask).test(text)) return false;
  const given = marks(ask, text);
  return spans.some((span) => marks(ask, span.text).some((one) => given.includes(one)) && (namesDay(ask.date, span.text) || namesWeekday(ask.date, span.text)));
}

// True when a passage writes a date or a weekday and none of them is the game's. "Today" and "tonight" may be the game's day, so a passage
// that says either is not counted as naming only another one.
function namesOnlyOtherDay(date: string, passage: string): boolean {
  if (namesDay(date, passage) || namesWeekday(date, passage) || /\b(?:today|tonight)\b/i.test(passage)) return false;
  return namesOtherDate(date, passage) || [...passage.matchAll(WEEKDAY_WORD)].length > 0;
}

// A statement code could not keep leaves the game unconfirmed only when it still points at this team's game on the day asked about. On a
// day a team is off, a reader asked about that day tends to answer with the nearest game on another, and that is no game found. The day
// may stand anywhere on a cited page, its title included, because a reader often cites a recap's score without the separate line that
// dates it. But when every cited passage that gives a score or start names only another day, the statement is about that day's game,
// whatever else its page dates: ESPN's preview of a Friday night game reads "Minneapolis; Friday, 8 p.m. EST" while its game strip gives
// the start's UTC day, Saturday's date.
function pointsAtGame(spans: string[], ask: Ask, evidence: Evidence, title: (page: number) => string): boolean {
  const cited = spans.map((id) => evidence.spans.get(id.trim())).filter((span) => span !== undefined);
  const text = withTitles(cited, title);
  const page = (n: number) => [title(n), ...[...evidence.spans.values()].filter((span) => span.page === n).map((span) => span.text)].join("\n");
  const marked = cited.filter((span) => mark(ask).test(span.text));
  if (marked.length > 0 && marked.every((span) => namesOnlyOtherDay(ask.date, span.text))) return false;
  return namesTeam(text, ask) && !OTHER_SIDE.test(text) && mark(ask).test(text) && cited.some((span) => namesDay(ask.date, page(span.page)));
}

// A page is named by its address without a query or fragment: those can carry a tracking or access value, and the path names the page.
function publicPage(address: string): string {
  const url = new URL(address);
  return `${url.origin}${url.pathname}`;
}

// The game's sentence and its channel are kept apart: code cuts the sentence at the first mention of a broadcast and writes the channel
// itself, only when it is a United States English-language channel from this list that a passage tied to the same game names whole.
const CHANNELS = ["ESPN2", "ESPN", "ABC", "NBC", "CBS Sports Network", "CBS", "FOX", "FS1", "FS2", "TNT", "TBS", "truTV", "USA Network", "Peacock", "Paramount+", "NBCSN", "NESN", "SportsNet Pittsburgh", "FanDuel Sports Network North", "FanDuel Sports Network", "MLB Network", "NHL Network", "NBA TV", "Victory+", "Apple TV", "Prime Video", "Netflix", "ESPN+"];
const channelPattern = (name: string) => new RegExp(`(?<![\\w+])${name.replace(/[+]/g, "\\+")}(?![\\w+]|\\s+deportes)`, "i");
// Where a sentence turns to how the game is shown: a broadcast word, "on" or "via" before something that is not a day or a date, or a channel.
const BROADCAST = /\b(?:will\s+(?:air|be (?:shown|broadcast|televised|streamed))|airs?|broadcast|televised|streams?|streaming|watch|TV|channel|network)\b|\b(?:on|via)\s+(?!(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tonight|tomorrow|the)\b|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d|\d)/i;
// A passage that denies a channel ("not on ESPN") does not confirm it.
const denied = (pattern: RegExp, passage: string): boolean => new RegExp(`\\b(?:not|never|no longer|isn't|won't|aren't|unavailable)\\b[^.;]{0,30}${pattern.source}`, "i").test(passage);
// A passage that names two sides ("Boston at New York", "A vs B", "A @ B", "A – B") is a listing of a fixture, not a channel for this one.
const FIXTURE = /(?:\s|^)(?:@|at|vs\.?|v\.?|versus)\s*[A-Z]|\S\s[–—-]\s\S/;
interface Cited {
  id: string;
  text: string;
}
// `spans` are the passages the statement cites. A channel is confirmed only by the passage that gave the game's start and names the team,
// or by another passage from that same page that lists no other fixture; the game's own fields never depend on it.
function channelChecked(text: string, spans: Cited[], ask: Ask, page: Cited[]): string | undefined {
  const said = text.replace(/\bUSA Net\b/gi, "USA Network");
  const found = [BROADCAST, SPANISH_TV, ...CHANNELS.map(channelPattern)].map((pattern) => new RegExp(pattern.source, "i").exec(said)?.index).filter((at): at is number => at !== undefined);
  const cut = found.length ? Math.min(...found) : said.length;
  const clean = (value: string) => value.replace(/[,;\s]*(?:(?:and|is|will be|to be)\s*)*$/i, "").replace(/[.\s]+$/, "");
  const tail = said.slice(cut);
  // What follows the broadcast words, with the channel and those words taken out, is kept only where it goes on with the game (an
  // opponent, a venue or the start); words about the broadcast itself are not.
  const rest = clean(CHANNELS.reduce((value, name) => value.replace(new RegExp(channelPattern(name).source, "gi"), ""), tail).replace(/^[\s,;]*(?:(?:will\s+)?(?:air|be (?:shown|broadcast|televised|streamed)|stream|watch|broadcast|televised)\s*)?(?:on|via)?\s*/i, ""));
  const goesOn = /^(?:at|in|against|vs\.?|versus|away|home|from)\b/i.test(rest) && !BROADCAST.test(rest) && !SPANISH_TV.test(rest);
  let base = clean(said.slice(0, cut));
  if (!EASTERN_START.test(base)) {
    const start = EASTERN_START.exec(said)?.[0];
    if (!start || !/[a-z]{3}/i.test(base)) return undefined;
    base = goesOn && EASTERN_START.test(rest) ? `${base} ${rest}` : `${base} at ${start}`;
  } else if (goesOn) base = `${base} ${rest}`;
  const start = (EASTERN_START.exec(base)?.[0] ?? "").replace(/\s+/g, "").toLowerCase();
  const names = (value: string) => ask.names.some((name) => value.toLowerCase().includes(name.toLowerCase()));
  const pageOf = (id: string) => id.trim().split(".")[0];
  // Words of the statement that name the other side; a passage that lists two sides must carry them as well.
  const others = (base.match(/\b[A-Z][a-z]+\b/g) ?? []).filter((word) => word !== "The" && !ask.names.some((name) => name.toLowerCase().includes(word.toLowerCase())));
  const startsHere = (passage: string) => [...passage.matchAll(new RegExp(EASTERN_START.source, "gi"))].some((match) => match[0].replace(/\s+/g, "").toLowerCase() === start);
  // The game's date belongs to the evidence behind the channel: the start passage names no other date, and its own page names this one.
  const datedHere = (span: Cited) => !namesOtherDate(ask.date, span.text) && page.some((one) => pageOf(one.id) === pageOf(span.id) && namesDay(ask.date, one.text));
  const starts = spans.filter((span) => names(span.text) && startsHere(span.text) && datedHere(span) && (!FIXTURE.test(span.text) || others.every((word) => span.text.includes(word))));
  const channel = CHANNELS.find((name) => {
    const pattern = channelPattern(name);
    return pattern.test(tail) && spans.some((span) => {
      const passage = span.text.replace(/\bUSA Net\b/gi, "USA Network");
      const ties = starts.includes(span) || (starts.some((one) => pageOf(one.id) === pageOf(span.id)) && !FIXTURE.test(passage) && !namesOtherDate(ask.date, passage));
      return ties && pattern.test(passage) && !denied(pattern, passage);
    });
  });
  return channel ? `${base} on ${channel}.` : `${base}; TV channel not confirmed.`;
}

const usable = (results: SearchResult[]): string[] => {
  const seen = new Set<string>();
  return results.flatMap((result) => {
    try {
      const url = new URL(result.url);
      const key = `${url.hostname}${url.pathname}`.replace(/\/$/, "");
      if (url.protocol !== "https:" || seen.has(key)) return [];
      seen.add(key);
      return [result.url];
    } catch {
      return [];
    }
  });
};

// One search, the first pages it found, one reader call. A refusal to search is a stop that ends the whole part; anything else that
// goes wrong leaves this game unconfirmed.
async function lookup(web: SportsWeb, ask: Ask, signal: AbortSignal): Promise<Outcome | "unconfirmed"> {
  // A request that has run out of time reserves nothing: an unsent search would still count against the month.
  if (signal.aborted) return "unconfirmed";
  const taken = web.reserve();
  if (!taken.ok) return { stopped: taken.why ?? `all ${RESEARCH_LIMITS.searchesPerWindow} searches for this month are used` };
  let found: string[];
  try {
    found = usable(await web.search(ask.query, signal));
  } catch (err) {
    if (signal.aborted) return "unconfirmed";
    log(`a digest sports search failed: ${errorText(err)}`);
    return "unconfirmed";
  }
  const opened: OpenedPage[] = [];
  const slow = () => AbortSignal.any([signal, AbortSignal.timeout(RESEARCH_LIMITS.pageMs)]);
  const settled = await Promise.all(found.slice(0, PAGES_PER_SEARCH).map((url) => openPage(web.page, web.resolve, url, web.now, slow()).catch(() => ({ failed: "it took too long to open" }))));
  for (const result of settled) if ("page" in result && !opened.some((page) => page.url === result.page.url)) opened.push(result.page);
  if (opened.length === 0 || !web.read) return "unconfirmed";
  const evidence = buildEvidence(ask.question, opened, web.now(), RESEARCH_LIMITS.evidenceBytes);
  try {
    const raw = parseReaderOutput(await web.read(evidence.text, signal));
    const cited = (spans: string[]) => spans.map((id) => evidence.spans.get(id.trim())).filter((span) => span !== undefined);
    const title = (n: number) => opened[n - 1]?.title ?? "";
    const standing = raw.claims.filter((claim) => tied(claim.text, cited(claim.spans), ask, title)).flatMap((claim) => {
      if (ask.kind !== "game") return [claim];
      const text = channelChecked(claim.text, claim.spans.map((id) => ({ id: id.trim(), text: evidence.spans.get(id.trim())?.text ?? "" })), ask, [...evidence.spans].map(([id, span]) => ({ id, text: span.text })));
      return text ? [{ ...claim, text }] : [];
    });
    const kept = verifyReading({ claims: standing, conflicts: [] }, evidence).claims.slice(0, 2);
    if (kept.length === 0 && raw.claims.some((claim) => pointsAtGame(claim.spans, ask, evidence, title))) return "unconfirmed";
    return { lines: kept.map((claim) => ({ text: claim.text, urls: claim.pages.map((n) => publicPage(opened[n - 1]!.url)) })) };
  } catch (err) {
    if (signal.aborted) return "unconfirmed";
    log(`a digest sports reader failed: ${errorText(err)}`);
    return "unconfirmed";
  }
}

export interface TeamResult {
  team: Team;
  yesterday: { text: string; urls: string[] }[];
  today: { text: string; urls: string[] }[];
  // A game that could not be confirmed, in words.
  unconfirmed: boolean;
}

// The part's lines. A team that nothing was found for is left out, as one that is off: a page not found is a game missed, and the
// part says when any team could not be confirmed.
export function sportsLines(results: TeamResult[], stopped?: string): string[] {
  const lines: string[] = [];
  const section = (heading: string, rows: string[]) => {
    if (rows.length) lines.push(`${heading}:`, ...rows.map((row) => `• ${row}`));
  };
  section("Yesterday", results.flatMap((result) => result.yesterday.map((line) => line.text)));
  section("Today", results.flatMap((result) => result.today.map((line) => line.text)));
  const missed = results.filter((result) => result.unconfirmed).map((result) => result.team.name);
  if (lines.length === 0 && missed.length === 0 && !stopped) lines.push("Nobody plays.");
  if (stopped) lines.push(`I did not look up all the games: ${stopped}${stopped.endsWith(".") ? "" : "."}`);
  else if (missed.length) lines.push(`I could not confirm the games for ${missed.join(", ")}.`);
  return lines;
}

export interface SportsPart {
  lines: string[];
  // The public pages each sent row stands on, kept for a reply that asks where it came from and never put in the message.
  citations: { text: string; urls: string[] }[];
}

// Each lookup must end by the end of its own slot: the part's time cut into one equal slot for each lookup, every slot timed from the
// part's start. A slow lookup then takes nothing from the slots after it, its team's other lookup included, and one that begins early,
// after quicker ones, may also use the time they left. The deadlines are setTimeout timers because they are cleared when the part ends
// and node:test's mock clock drives them; AbortSignal.timeout's timer is neither.
function slotEnds(count: number): { ends: AbortSignal[]; release: () => void } {
  const timers: ReturnType<typeof setTimeout>[] = [];
  const ends = Array.from({ length: count }, (_, at) => {
    const end = new AbortController();
    timers.push(setTimeout(() => end.abort(new DOMException("The Sports lookup's time ran out.", "TimeoutError")), ((at + 1) * SPORTS_MS) / count));
    return end.signal;
  });
  return { ends, release: () => timers.forEach((timer) => clearTimeout(timer)) };
}

export async function sportsPart(teams: Team[], web: SportsWeb | undefined, why: string | undefined, now: Date): Promise<SportsPart> {
  if (!web) return { lines: [`I did not look up the games: ${why ?? "search is not set up"}.`], citations: [] };
  const results: TeamResult[] = [];
  let stopped: string | undefined;
  // The same team named twice is read once, and no more than five are read, so a morning never spends more than ten searches.
  const distinct = teams.filter((team, at) => teams.findIndex((other) => other.league === team.league && other.espn === team.espn) === at).slice(0, MAX_TEAMS);
  const slots = slotEnds(distinct.length * 2);
  try {
    // One team after another: the browser service takes two pages at a time.
    for (const [n, team] of distinct.entries()) {
      if (stopped) break;
      const ask = asks(team, now);
      const result: TeamResult = { team, yesterday: [], today: [], unconfirmed: false };
      for (const [half, when] of (["yesterday", "today"] as const).entries()) {
        if (stopped) break;
        const out = await lookup(web, ask[when], slots.ends[2 * n + half]!);
        if (out === "unconfirmed") result.unconfirmed = true;
        else if ("stopped" in out) stopped = out.stopped;
        else result[when] = out.lines;
      }
      results.push(result);
    }
  } finally {
    slots.release();
  }
  return { lines: sportsLines(results, stopped), citations: results.flatMap((result) => [...result.yesterday, ...result.today]).map((row) => ({ ...row, text: `• ${row.text}` })) };
}
