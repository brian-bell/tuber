// The morning digest: one plain message of up to three parts, in order: Calendar, Weather, Sports. Code writes Weather, and the Sports lines come from checked web statements; code writes the
// headings and the order. A model, when one is ready, writes only the Calendar part and an opening line, and code keeps a line of it only
// when it cites calendar items and every time and number in it stands in a cited item. Without a model, or when nothing it wrote is
// kept, code's own calendar lines go out. The message has no link and no list of sources, and it is sent whatever the day holds.
import { errorText, log } from "../log.js";
import { etLong, etParts, etShort } from "../briefings/time.js";
import type { BriefingDef, SourceDef } from "../briefings/types.js";
import { parseDigestOutput, withoutAddresses, type Write } from "../briefings/writer.js";
import { calendarLines, clockOf, markLines, overlaps, readCalendar, sorted, timesOf, type CalendarRead, type CalendarReader, type CalItem } from "./calendar.js";
import { teamOf } from "./sources.js";
import { sportsPart, type SportsWeb } from "./sports.js";
import { weatherPart } from "./weather.js";
import { GoogleError } from "../google.js";

export const DIGEST_LIMIT = 4_000;

export interface DigestDeps {
  fetch: typeof fetch;
  google: CalendarReader | undefined;
  writer: { write: Write } | { unavailable: string };
  // How the games may be searched for, or why they may not.
  sports: { web: SportsWeb } | { unavailable: string };
  now: () => Date;
}

export interface Digest {
  // The whole message, as plain text.
  text: string;
  parts: { calendar?: string[]; weather?: string[]; sports?: string[] };
  // How many events the calendars held and how many calendars were read, never what the events were called.
  events: number;
  calendars: number;
  // The Calendar part was written by the model.
  written: boolean;
  note?: string;
}

const MONTH_DAY = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d{1,2}\b/gi;
const CLOCK = /\b(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?m\b\.?/gi;
const NUMBER = /\d+(?:[.,:]\d+)*/g;
// "one" is left out because it is ordinary prose; the rest are counts a model could invent.
const NUMBER_WORD = /\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|dozen|twice|thrice)\b/gi;

const normalClock = (hour: string, minute: string | undefined, half: string): string => `${Number(hour)}:${minute ?? "00"} ${half.toUpperCase()}M`;

// True when every time, date and number in `text` stands in the cited items (or is today's own date).
export function grounded(text: string, cited: CalItem[], today: string): boolean {
  const times = new Set(cited.flatMap((item) => (item.allDay ? [] : [clockOf(item.start), clockOf(item.end)])));
  const haystack = cited.map((item) => `${item.title} ${item.calendar}`).join("\n");
  for (const match of text.matchAll(CLOCK)) if (!times.has(normalClock(match[1]!, match[2], match[3]!))) return false;
  let rest = text.replace(CLOCK, " ").replace(new RegExp(etShort(today), "g"), " ");
  rest = rest.replace(MONTH_DAY, (day) => (day === etShort(today) ? " " : day));
  for (const number of rest.match(NUMBER) ?? []) if (!haystack.includes(number)) return false;
  const lower = haystack.toLowerCase();
  for (const word of rest.match(NUMBER_WORD) ?? []) if (!lower.includes(word.toLowerCase())) return false;
  return true;
}

export interface Written {
  lead: string;
  lines: string[];
}

export function digestPrompt(def: BriefingDef, items: CalItem[], now: Date): string {
  const ordered = sorted(items);
  const clash = new Map<CalItem, number[]>();
  for (const [a, b] of overlaps(ordered)) {
    clash.set(a, [...(clash.get(a) ?? []), ordered.indexOf(b) + 1]);
    clash.set(b, [...(clash.get(b) ?? []), ordered.indexOf(a) + 1]);
  }
  return [
    `Morning message: ${def.title}`,
    `Today: ${etLong(etParts(now).date)} (America/New_York)`,
    `Prompt: ${def.prompt}`,
    "",
    "Calendar items:",
    ...ordered.map((item, at) => `[${at + 1}] ${timesOf(item)} · ${item.title} · calendar: ${item.calendar}${item.pending ? " · RSVP pending" : ""}${clash.has(item) ? ` · overlaps [${clash.get(item)!.join(", ")}]` : ""}`),
  ].join("\n");
}

// What the model wrote, kept only where it holds up. Undefined when nothing does.
export function keepWritten(raw: string, items: CalItem[], today: string): Written | undefined {
  const ordered = sorted(items);
  const output = parseDigestOutput(raw);
  const all = (text: string) => grounded(text, ordered, today);
  const lines = output.lines.flatMap((line) => {
    const text = withoutAddresses(line.text.replace(/\s+/g, " ").trim());
    const cites = [...new Set(line.cites)];
    if (!text || cites.length === 0 || cites.some((n) => !Number.isInteger(n) || n < 1 || n > ordered.length)) return [];
    return grounded(text, cites.map((n) => ordered[n - 1]!), today) ? [text] : [];
  });
  const lead = withoutAddresses(output.lead.replace(/\s+/g, " ").trim());
  const leadText = lead && all(lead) ? lead : "";
  return lines.length > 0 ? { lead: leadText, lines } : undefined;
}

const reasonOf = (err: unknown): string =>
  err instanceof GoogleError
    ? err.status === 401 || err.status === 403
      ? "its permission is missing, so sign in to Google again with setup"
      : err.status === 404
        ? "Google has no calendar by that id or title"
        : `Google answered HTTP ${err.status}`
    : "it did not answer";

const sources = (def: BriefingDef, kind: SourceDef["kind"]) => def.sources.filter((source) => source.kind === kind);

async function calendarPart(def: BriefingDef, deps: DigestDeps, now: Date): Promise<{ lines: string[]; opening: string; events: number; calendars: number; written: boolean; note?: string }> {
  const calendars = sources(def, "calendar");
  if (!deps.google) {
    return { lines: ["I cannot read the calendars yet: sign in to Google again with setup and allow the two calendar permissions."], opening: "", events: 0, calendars: 0, written: false };
  }
  const reads: CalendarRead[] = [];
  const failed: string[] = [];
  for (const source of calendars) {
    try {
      reads.push(await readCalendar(deps.google, { id: source.params?.calendarId ?? "", title: source.params?.title, label: source.label }, now));
    } catch (err) {
      log(`the ${def.name} digest could not read a calendar: ${errorText(err)}`);
      failed.push(`I could not read the ${source.label} calendar (${reasonOf(err)}).`);
    }
  }
  const items = reads.flatMap((read) => read.items);
  const found = reads.filter((read) => read.byTitle).map((read) => `I read the calendar named ${read.label} because its saved id no longer resolved.`);
  const base = { events: items.length, calendars: reads.length };
  const tail = [...markLines(items), ...found, ...failed];
  const own = (): string[] => [...calendarLines(items, reads.length > 1), ...tail];
  // A day with nothing on it is said in one line, with no model asked.
  if (items.length === 0) return { ...base, lines: failed.length > 0 ? [...failed, ...found] : own(), opening: "", written: false };
  if ("unavailable" in deps.writer) return { ...base, lines: own(), opening: "", written: false, note: deps.writer.unavailable };
  try {
    const kept = keepWritten(await deps.writer.write(digestPrompt(def, items, now), "digest"), items, etParts(now).date);
    if (kept) return { ...base, lines: [...kept.lines.map((line) => `• ${line}`), ...tail], opening: kept.lead, written: true };
    return { ...base, lines: own(), opening: "", written: false, note: "nothing the model wrote could be checked against the calendar" };
  } catch (err) {
    log(`the ${def.name} digest writer failed: ${errorText(err)}`);
    return { ...base, lines: own(), opening: "", written: false, note: "the model did not answer" };
  }
}

const heading = (def: BriefingDef, now: Date): string => `${def.title} — ${etLong(etParts(now).date)}`;

// The message, shortened from the end of the calendar and sports lists until it fits one Telegram message.
function assemble(head: string, opening: string, sections: { name: string; lines: string[] }[]): string {
  const build = (cut: number): string => {
    const body = sections.map((section) => {
      const room = section.lines.length - (cut > 0 && section.name !== "Weather" ? Math.min(cut, Math.max(0, section.lines.length - 2)) : 0);
      const lines = section.lines.slice(0, room);
      const left = section.lines.length - lines.length;
      return [section.name, ...lines, ...(left > 0 ? [`…and ${left} more.`] : [])].join("\n");
    });
    return [head, ...(opening ? ["", opening] : []), ...body.flatMap((part) => ["", part])].join("\n");
  };
  let cut = 0;
  let text = build(cut);
  while (text.length > DIGEST_LIMIT && cut < 200) text = build(++cut);
  return text;
}

export async function composeDigest(def: BriefingDef, deps: DigestDeps): Promise<Digest> {
  const now = deps.now();
  const hasCalendar = sources(def, "calendar").length > 0;
  const forecast = sources(def, "forecast")[0];
  const teams = sources(def, "team").flatMap((source) => teamOf(source) ?? []);
  const [calendar, weather, sports] = await Promise.all([
    hasCalendar ? calendarPart(def, deps, now) : undefined,
    forecast
      ? weatherPart({ lat: Number(forecast.params?.lat), lon: Number(forecast.params?.lon) }, deps.fetch, now)
      : undefined,
    teams.length ? sportsPart(teams, "web" in deps.sports ? deps.sports.web : undefined, "unavailable" in deps.sports ? deps.sports.unavailable : undefined, now) : undefined,
  ]);
  const sections = [
    ...(calendar ? [{ name: "Calendar", lines: calendar.lines }] : []),
    ...(weather ? [{ name: "Weather", lines: weather.lines }] : []),
    ...(sports ? [{ name: "Sports", lines: sports }] : []),
  ];
  const opening = calendar?.opening ?? "";
  return {
    text: assemble(heading(def, now), opening, sections),
    parts: { ...(calendar ? { calendar: calendar.lines } : {}), ...(weather ? { weather: weather.lines } : {}), ...(sports ? { sports } : {}) },
    events: calendar?.events ?? 0,
    calendars: calendar?.calendars ?? 0,
    written: calendar?.written ?? false,
    ...(calendar?.note ? { note: calendar.note } : {}),
  };
}
