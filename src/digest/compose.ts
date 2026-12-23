// The morning digest: one plain message of up to three parts, in order: Calendar, Weather, Sports. Code writes Weather, and the Sports lines come from checked web statements; code writes the
// headings and the order. A model, when one is ready, writes only the Calendar part and an opening line, and code keeps a line of it only
// when it cites calendar items and every time and number in it stands in a cited item. Without a model, or when nothing it wrote is
// kept, code's own calendar lines go out. The message has no link and no list of sources, and it is sent whatever the day holds.
import { errorText, log } from "../log.js";
import { etLong, etParts, etShort } from "../briefings/time.js";
import type { BriefingDef, SourceDef } from "../briefings/types.js";
import { parseDigestOutput, withoutAddresses, type Write } from "../briefings/writer.js";
import { calendarLines, clockOf, markLines, overlaps, readCalendar, sorted, timesOf, unlinked, type CalendarRead, type CalendarReader, type CalItem } from "./calendar.js";
import { teamOf } from "./sources.js";
import { sportsPart, type SportsPart, type SportsWeb } from "./sports.js";
import { weatherPart } from "./weather.js";
import { GoogleError } from "../google.js";

export const DIGEST_LIMIT = 4_000;

export interface DigestDeps {
  fetch: typeof fetch;
  google: CalendarReader | undefined;
  writer: { write: Write } | { unavailable: string };
  // How the games may be searched for, or why they may not.
  sports: { web: SportsWeb } | { unavailable: string };
  // Holds the public browser for the Sports part alone; absent where nothing else shares it.
  hold?: <T>(run: () => Promise<T>) => Promise<T>;
  // What this morning's Sports lookup already found, so a send that is retried reads and spends nothing more.
  memo?: { get: () => SportsPart | undefined; set: (part: SportsPart) => void };
  now: () => Date;
}

export interface Digest {
  // The whole message, as plain text.
  text: string;
  // The lines each part sent, never lines left out to fit the message.
  parts: { calendar: string[]; weather: string[]; sports: string[] };
  // The public pages the sent Sports rows stand on, for a reply that asks where one came from; never in the message.
  citations: { text: string; urls: string[] }[];
  // How many events the calendars held and how many calendars were read, never what the events were called.
  events: number;
  calendars: number;
  // The Calendar part was written by the model.
  written: boolean;
  note?: string;
}

const MONTH_DAY = /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?\b/gi;
const CLOCK = /\b(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?m\b\.?/gi;
const NOON = /\b(noon|midnight)\b/gi;
// A remark is emphasis, not a fact: every word of it that says something (three letters or more) must be one of the event's own words or a plain
// word about the day, so prose cannot add what an event is ("virtual school day"), reverse it or ask the owner to act. Words that act or negate
// are refused even where a title has them: code's row already says what the event is.
const ACTS = /\b(?:off|no|not|never|none|cancel\w*|closed|free|skip\w*|instead|delay\w*|postpone\w*|moved?|reschedul\w*|early|late|optional|ignore|disregard|must|should|please|call|pay|bring|send|reply|accept|decline|confirm)\b/i;
// Words that say when or how an event relates to another ("ends", "until", "before") are left out: code's row owns the times and the order.
const PLAIN = new Set("the and for are has was its you our but can now today this that then with your have will here there when they them their tonight morning afternoon evening heads busy quiet ahead plan time day days long short also just only first next last both each same".split(" "));
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[a-z']{3,}/g) ?? [];
const NUMERIC_DATE = /\b\d{1,4}[/-]\d{1,2}(?:[/-]\d{1,4})?\b/g;
const NUMBER = /\d+(?:[.,:]\d+)*/g;
// "one" is left out because it is ordinary prose; the rest are counts a model could invent.
const NUMBER_WORD = /\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|dozen|twice|thrice)\b/gi;

const normalClock = (hour: string, minute: string | undefined, half: string): string => `${Number(hour)}:${minute ?? "00"} ${half.toUpperCase()}M`;

// True when every time, date, number and spelled-out count in `text` is whole in the cited items (or is today's own date).
export function grounded(text: string, cited: CalItem[], today: string): boolean {
  // A time a sentence gives is when an item starts, so "ends at 4 PM" cannot pass for an event that begins at 4 PM.
  const times = new Set(cited.flatMap((item) => (item.allDay ? [] : [clockOf(item.start)])));
  for (const match of text.matchAll(CLOCK)) if (!times.has(normalClock(match[1]!, match[2], match[3]!))) return false;
  for (const match of text.matchAll(NOON)) if (!times.has(match[1]!.toLowerCase() === "noon" ? "12:00 PM" : "12:00 AM")) return false;
  let rest = text.replace(CLOCK, " ").replace(NOON, " ");
  const haystack = cited.map((item) => `${item.title} ${item.calendar}`).join("\n");
  // The whole date, year included when one is written, is one value: today's own, or the same date written in a cited item.
  const dayKey = (day: string): string => {
    const [, name, number, year] = /^([a-z]{3})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$/i.exec(day.trim())!;
    return `${name!.toLowerCase()} ${Number(number)}${year ? ` ${year}` : ""}`;
  };
  const todayKey = dayKey(etShort(today));
  const heldDays = new Set((haystack.match(MONTH_DAY) ?? []).map(dayKey));
  for (const day of rest.match(MONTH_DAY) ?? []) {
    const key = dayKey(day);
    const isToday = key.split(" ").slice(0, 2).join(" ") === todayKey && (key.split(" ")[2] === undefined || key.split(" ")[2] === today.slice(0, 4));
    if (!isToday && !heldDays.has(key)) return false;
  }
  rest = rest.replace(MONTH_DAY, " ");
  // A numeric date is one value too: today's own, or the same date written in a cited item, never two title numbers read apart.
  const [todayYear, todayMonth, todayDay] = today.split("-").map(Number) as [number, number, number];
  const todayForms = new Set([`${todayMonth}/${todayDay}`, `${todayMonth}/${todayDay}/${todayYear}`, `${todayMonth}/${todayDay}/${todayYear % 100}`, today]);
  const plainDate = (date: string) => date.replace(/\/0(\d)/g, "/$1").replace(/^0(\d)/, "$1");
  const heldDates = new Set((haystack.match(NUMERIC_DATE) ?? []).map(plainDate));
  for (const date of rest.match(NUMERIC_DATE) ?? []) if (!todayForms.has(plainDate(date)) && !heldDates.has(plainDate(date))) return false;
  rest = rest.replace(NUMERIC_DATE, " ");
  // A year that stands apart from a date ("Dec 23 of 2025") must be this year, whatever a title says.
  for (const year of rest.match(/\b(?:19|20)\d{2}\b/g) ?? []) if (year !== today.slice(0, 4)) return false;
  const held = new Set(haystack.match(NUMBER) ?? []);
  for (const number of rest.match(NUMBER) ?? []) if (!held.has(number) && number !== today.slice(0, 4)) return false;
  for (const word of rest.match(NUMBER_WORD) ?? []) if (!new RegExp(`\\b${word}\\b`, "i").test(haystack)) return false;
  return true;
}

export interface Written {
  lead: string;
  // A remark for the event it is about, shown beside code's own row for it.
  remarks: Map<CalItem, string>;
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

// What the model wrote, kept only where it holds up: the opening and each remark must cite items, and every time and number in them must
// stand in what they cite. Undefined when nothing does.
export function keepWritten(raw: string, items: CalItem[], today: string): Written | undefined {
  const ordered = sorted(items);
  const output = parseDigestOutput(raw);
  const valid = (cites: number[]) => cites.length > 0 && cites.every((n) => Number.isInteger(n) && n >= 1 && n <= ordered.length);
  // A sentence that held an address is dropped, not mended: what is left of it would say something the model did not.
  const clean = (text: string) => {
    const plain = text.replace(/\s+/g, " ").trim();
    return unlinked(withoutAddresses(plain)) === plain ? plain : "";
  };
  const owned = (text: string, cited: CalItem[]) => {
    if (ACTS.test(text)) return false;
    // Whether an event fills the day is its row's to say: only an all-day item may be called one.
    if (cited.some((item) => !item.allDay) && /\b(?:all|whole|entire|every)\b/i.test(text)) return false;
    // A plain School event is for the boys; that is the one context a remark may name beyond the title.
    const own = new Set(cited.flatMap((item) => [...wordsOf(`${item.title} ${item.calendar}`), ...(/\bschool\b/i.test(item.title) ? ["both", "boys", "kids"] : [])]));
    return wordsOf(text).every((word) => own.has(word) || PLAIN.has(word));
  };
  const remarks = new Map<CalItem, string>();
  for (const line of output.lines) {
    const text = clean(line.text);
    const cites = [...new Set(line.cites)];
    if (!text || cites.length !== 1 || !valid(cites)) continue;
    const item = ordered[cites[0]! - 1]!;
    if (!remarks.has(item) && grounded(text, [item], today) && owned(text, [item])) remarks.set(item, text);
  }
  const lead = clean(output.lead);
  const leadCites = [...new Set(output.leadCites)];
  const leadItems = leadCites.map((n) => ordered[n - 1]!);
  // A clause that gives a time, date or count stands on one cited item alone: pooling the citations would let one event's time sit beside
  // another's name. A clause with no such fact may use all of them.
  const clauses = lead.replace(/\b([ap])\.m\./gi, "$1m").split(/[;!?]|\.(?=\s|$)/).map((part) => part.trim()).filter(Boolean);
  const factual = (clause: string) => /\d|\b(?:noon|midnight)\b/i.test(clause) || (clause.match(NUMBER_WORD) ?? []).length > 0;
  const standing = (clause: string) => factual(clause) ? leadItems.some((item) => grounded(clause, [item], today) && owned(clause, [item])) : grounded(clause, leadItems, today) && owned(clause, leadItems);
  const leadText = lead && valid(leadCites) && grounded(lead, leadItems, today) && owned(lead, leadItems) && clauses.every(standing) ? lead : "";
  return leadText || remarks.size > 0 ? { lead: leadText, remarks } : undefined;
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

async function calendarPart(def: BriefingDef, deps: DigestDeps, now: Date): Promise<{ lines: string[]; opening: string; events: number; calendars: number; written: boolean; note?: string; compact?: Map<string, string> }> {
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
      failed.push(`I could not read the ${unlinked(source.label) || "calendar"} calendar (${reasonOf(err)}).`);
    }
  }
  const items = reads.flatMap((read) => read.items);
  const found = reads.filter((read) => read.byTitle).map((read) => `I read the calendar named ${read.label} because its saved id no longer resolved.`);
  const marks = markLines(items);
  const tail = [...marks, ...found, ...failed];
  const compact = new Map<string, string>(failed.map((line) => [line, "I could not read a calendar."] as const));
  const waiting = marks.find((line) => line.startsWith("Waiting on your answer"));
  if (waiting) compact.set(waiting, `Waiting on your answer: ${items.filter((item) => item.pending).length} events.`);
  const base = { events: items.length, calendars: reads.length, compact };
  const own = (): string[] => [...calendarLines(items, reads.length > 1), ...tail];
  // A day with nothing on it is said in one line, with no model asked.
  if (items.length === 0) return { ...base, lines: failed.length > 0 ? [...failed, ...found] : own(), opening: "", written: false };
  if ("unavailable" in deps.writer) return { ...base, lines: own(), opening: "", written: false, note: deps.writer.unavailable };
  try {
    const kept = keepWritten(await deps.writer.write(digestPrompt(def, items, now), "digest"), items, etParts(now).date);
    if (kept) return { ...base, lines: [...calendarLines(items, reads.length > 1, kept.remarks), ...tail], opening: kept.lead, written: true };
    return { ...base, lines: own(), opening: "", written: false, note: "nothing the model wrote could be checked against the calendar" };
  } catch (err) {
    log(`the ${def.name} digest writer failed: ${errorText(err)}`);
    return { ...base, lines: own(), opening: "", written: false, note: "the model did not answer" };
  }
}

const heading = (def: BriefingDef, now: Date): string => `${def.title} — ${etLong(etParts(now).date)}`;

const NO_PART = {
  Calendar: "No calendar is set up for this digest.",
  Weather: "No forecast is set up for this digest.",
  Sports: "No teams are set up for this digest.",
} as const;

interface Section {
  name: keyof typeof NO_PART;
  lines: string[];
  // Whether a line may be left out to fit; notices (overlaps, answers waiting, failures) never are, until nothing else is left.
  row: (line: string) => boolean;
  // A short form of a notice that must not vanish (a failed read, answers waiting), used where its full words cannot fit.
  compact?: Map<string, string>;
}

const NOTICE = 240;
const MOST_OVERLAPS = DIGEST_LIMIT / 40;

// One message of at most DIGEST_LIMIT characters. It leaves out rows from the end of whichever of Calendar and Sports holds most, then
// the opening, then shortens notices; the headings and every notice stay for as long as they can. `shown` is what was kept, so nothing
// left out is indexed for a reply.
function fit(head: string, opening: string, sections: Section[]): { text: string; shown: Record<string, string[]> } {
  const kept = sections.map((section) => ({ ...section, lines: section.lines.length ? [...section.lines] : [NO_PART[section.name]], left: 0, notices: 0, clashes: 0 }));
  let lead = opening;
  // A crowded day holds tens of thousands of overlap pairs, and no message can show more than MOST_OVERLAPS of them (each line is longer than
  // 40 characters): the rest are counted at once, so the message is never rebuilt around them.
  const crowded = kept.find((part) => part.name === "Calendar")!;
  const clashing = crowded.lines.filter((line) => line.startsWith("Overlap: "));
  if (clashing.length > MOST_OVERLAPS) {
    let shown = 0;
    crowded.lines = crowded.lines.filter((line) => !line.startsWith("Overlap: ") || ++shown <= MOST_OVERLAPS);
    crowded.clashes = clashing.length - MOST_OVERLAPS;
  }
  const build = (): string =>
    [head, ...(lead ? ["", lead] : []), ...kept.flatMap((part) => ["", [part.name, ...part.lines, ...(part.left > 0 ? [`…and ${part.left} more.`] : []), ...(part.clashes > 0 ? [`…and ${part.clashes} more overlaps.`] : []), ...(part.notices > 0 ? [`…and ${part.notices} more notices.`] : [])].join("\n")])].join("\n");
  const rowsOf = (part: (typeof kept)[number]) => part.lines.filter(part.row).length;
  // A heading such as "Yesterday:" with no row under it goes with its rows.
  const tidy = (part: (typeof kept)[number]) => {
    part.lines = part.lines.filter((line, at) => !(part.name === "Sports" && line.endsWith(":") && !part.row(part.lines[at + 1] ?? "")));
  };
  let text = build();
  while (text.length > DIGEST_LIMIT) {
    const room = kept.filter((part) => part.name !== "Weather" && rowsOf(part) > 0).sort((x, y) => rowsOf(y) - rowsOf(x))[0];
    if (room) {
      room.lines.splice(room.lines.map(room.row).lastIndexOf(true), 1);
      room.left += 1;
      tidy(room);
    } else if (lead) lead = "";
    else if (kept.some((part) => part.lines.some((line) => line.length > NOTICE))) {
      for (const part of kept) part.lines = part.lines.map((line) => (line.length > NOTICE ? (part.compact?.get(line) ?? `${line.slice(0, NOTICE - 1)}…`) : line));
    } else {
      // Only notices are left: the last of the Calendar's go, counted, so Weather and Sports are never what gives way.
      const calendar = kept.find((part) => part.name === "Calendar")!;
      // Excess overlaps go first and are counted, so a failed read or an answer still pending is the last notice to give way.
      const clash = calendar.lines.findLastIndex((line) => line.startsWith("Overlap: "));
      if (clash >= 0) {
        calendar.lines.splice(clash, 1);
        calendar.clashes += 1;
        text = build();
        continue;
      }
      // Then recovered-calendar notices, counted; then the pending and failed notices shrink to their short forms; only then does one go, counted.
      const recovered = calendar.lines.findLastIndex((line) => line.startsWith("I read the calendar named "));
      const full = calendar.lines.findIndex((line) => calendar.compact?.has(line));
      if (recovered >= 0 || full >= 0) {
        if (recovered >= 0) {
          calendar.lines.splice(recovered, 1);
          calendar.notices += 1;
        } else calendar.lines[full] = calendar.compact!.get(calendar.lines[full]!)!;
        text = build();
        continue;
      }
      if (calendar.lines.length <= 1) break;
      const rank = (line: string) => (line.startsWith("Waiting on your answer") ? 2 : line.startsWith("I could not read") ? 3 : 1);
      const low = Math.min(...calendar.lines.map(rank));
      calendar.lines.splice(calendar.lines.findLastIndex((line) => rank(line) === low), 1);
      calendar.notices += 1;
    }
    text = build();
  }
  if (text.length > DIGEST_LIMIT) text = text.slice(0, DIGEST_LIMIT - 1) + "…";
  return { text, shown: Object.fromEntries(kept.map((part) => [part.name, part.lines.filter((line, at) => !(part.lines.length === 1 && at === 0 && line === NO_PART[part.name]) )])) };
}


export async function composeDigest(def: BriefingDef, deps: DigestDeps): Promise<Digest> {
  const now = deps.now();
  const hasCalendar = sources(def, "calendar").length > 0;
  const forecast = sources(def, "forecast")[0];
  const teams = sources(def, "team").flatMap((source) => teamOf(source) ?? []);
  const web = "web" in deps.sports ? deps.sports.web : undefined;
  const why = "unavailable" in deps.sports ? deps.sports.unavailable : undefined;
  const remembered = teams.length ? deps.memo?.get() : undefined;
  const lookUp = async () => {
    const part = await sportsPart(teams, web, why, now);
    if (web) deps.memo?.set(part);
    return part;
  };
  const calendarAndWeather = () =>
    Promise.all([
      hasCalendar ? calendarPart(def, deps, now) : undefined,
      forecast ? weatherPart({ lat: Number(forecast.params?.lat), lon: Number(forecast.params?.lon) }, deps.fetch, now) : undefined,
    ]);
  let others: ReturnType<typeof calendarAndWeather> | undefined;
  let sports: SportsPart | undefined;
  if (teams.length && !remembered && web && deps.hold) {
    // Calendar and Weather start only once the browser is admitted, so a deferred run has read and asked nothing; the browser is let go when
    // Sports ends, while they may still be running.
    // The morning's spend is read again once admitted: another process may have searched while this one waited for the browser.
    sports = await deps.hold(async () => {
      const again = deps.memo?.get();
      others = calendarAndWeather();
      return again ?? lookUp();
    });
  } else {
    others = calendarAndWeather();
    sports = teams.length ? (remembered ?? (await lookUp())) : undefined;
  }
  const [calendar, weather] = await others!;
  const { text, shown } = fit(heading(def, now), calendar?.opening ?? "", [
    { name: "Calendar", lines: calendar?.lines ?? [], row: (line) => line.startsWith("• "), ...(calendar?.compact ? { compact: calendar.compact } : {}) },
    { name: "Weather", lines: weather?.lines ?? [], row: () => false },
    { name: "Sports", lines: sports?.lines ?? [], row: (line) => line.startsWith("• ") },
  ]);
  return {
    text,
    parts: { calendar: shown.Calendar ?? [], weather: shown.Weather ?? [], sports: shown.Sports ?? [] },
    citations: (sports?.citations ?? []).filter((cite) => (shown.Sports ?? []).includes(cite.text)),
    events: calendar?.events ?? 0,
    calendars: calendar?.calendars ?? 0,
    written: calendar?.written ?? false,
    ...(calendar?.note ? { note: calendar.note } : {}),
  };
}
