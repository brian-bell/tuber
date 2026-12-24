// The changes the owner can make to the routines, whether by a fixed /routine
// command or by plain words through propose_routine_change. Code checks a
// change, shows it before and after, and applies it; a model never edits the
// ledger. A change is a plain value so that what is shown is what is applied.
import type { Ledger } from "../ledger.js";
import { probeSource, ProbeError, type ProbeDeps } from "./probe.js";
import { addDays, etParts, WEEKDAYS, weekdayOf } from "./time.js";
import type { BriefingDef, SourceDef } from "./types.js";
import { SEARCH_PAGES } from "./readers.js";
import { DigestSourceError, isDigest, isDigestKind, mixesKinds, parseDigestAddress, probeDigest } from "../digest/sources.js";

export class ChangeError extends Error {}

export type Change =
  // With a date the routine goes out once, on that date; without, on its weekdays.
  | { kind: "time"; name: string; days: number[]; time: string; date?: string }
  | { kind: "enabled"; name: string; enabled: boolean }
  | { kind: "add_source"; name: string; source: SourceDef }
  | { kind: "remove_source"; name: string; id: string }
  | { kind: "prompt"; name: string; prompt: string }
  | { kind: "remove"; name: string }
  // What the owner's words named, found by code: sources added in one yes, a found place replacing the digest's forecast. `notRead` is what could not be found.
  | { kind: "find_sources"; name: string; add: SourceDef[]; notRead: string[]; otherPlaces?: string[]; heading?: Heading }
  | { kind: "add"; def: BriefingDef; notRead?: string[]; otherPlaces?: string[]; heading?: Heading };

// What the line naming what failed is headed: a digest's parts are "read", a briefing's sources are "found".
export type Heading = "Not read" | "Not found";

// About what one typed Telegram message can carry after "/routine prompt <name>", since Telegram cuts a message at 4,096 characters.
export const MAX_PROMPT = 4_000;
export const MIXED = "A routine reads either calendars, a forecast and teams for a morning digest, or feeds and pages for a briefing, not both. Make a separate routine for the other kind.";
export const MAX_SOURCES = 25;
export const MAX_ROUTINES = 20;
export const NAME = /^[a-z][a-z0-9-]{0,23}$/;

// A prompt as it is saved: its words and line breaks as typed, with runs of spaces and of blank lines made one, so a list
// in the prompt stays a list.
export function cleanPrompt(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
const RESERVED = ["list", "show", "run", "log", "time", "on", "off", "source", "prompt", "remove", "add"];

const DAY_NAMES: Record<string, number[]> = {
  sun: [0], sunday: [0], mon: [1], monday: [1], tue: [2], tues: [2], tuesday: [2], wed: [3], wednesday: [3],
  thu: [4], thur: [4], thurs: [4], thursday: [4], fri: [5], friday: [5], sat: [6], saturday: [6],
  daily: [0, 1, 2, 3, 4, 5, 6], everyday: [0, 1, 2, 3, 4, 5, 6], weekdays: [1, 2, 3, 4, 5], weekends: [0, 6],
};

// "mon", "Monday", "mon,wed", "weekdays". Null when any word is not a day.
export function parseDays(text: string): number[] | null {
  const words = text.toLowerCase().split(/[\s,]+|\band\b/).filter(Boolean);
  if (words.length === 0) return null;
  const days = new Set<number>();
  for (const word of words) {
    const found = DAY_NAMES[word] ?? DAY_NAMES[word.replace(/s$/, "")];
    if (!found) return null;
    for (const day of found) days.add(day);
  }
  return [...days].sort();
}

// "8am", "8:30 pm", "7:05 AM" or 24-hour "19:30", as HH:MM. Null when it is none.
export function parseTime(text: string): string | null {
  const twelve = /^(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?m\.?$/i.exec(text.trim());
  if (twelve) {
    const hour = Number(twelve[1]);
    if (hour < 1 || hour > 12) return null;
    const pm = twelve[3]!.toLowerCase() === "p";
    return `${String((hour % 12) + (pm ? 12 : 0)).padStart(2, "0")}:${twelve[2] ?? "00"}`;
  }
  const full = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text.trim());
  return full ? `${full[1]!.padStart(2, "0")}:${full[2]}` : null;
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// A day for a one-off routine, as YYYY-MM-DD in New York: "2026-12-25", "today", "tomorrow", "dec 25"
// (the next one) or a weekday name (the next one, a week ahead when it is today). Null when it is none.
export function parseDate(text: string, now: Date): string | null {
  const said = text.trim().toLowerCase().replace(/[,.]/g, "").replace(/\s+/g, " ");
  const today = etParts(now).date;
  if (/^\d{4}-\d\d-\d\d$/.test(said)) {
    const real = new Date(`${said}T12:00:00Z`);
    return Number.isNaN(real.getTime()) || real.toISOString().slice(0, 10) !== said ? null : said;
  }
  if (said === "today") return today;
  if (said === "tomorrow") return addDays(today, 1);
  const named = /^(?:on )?([a-z]+) (\d{1,2})(?:st|nd|rd|th)?$/.exec(said);
  const month = named ? MONTH_NAMES.indexOf(named[1]!.slice(0, 3)) : -1;
  if (named && month >= 0) {
    for (const year of [Number(today.slice(0, 4)), Number(today.slice(0, 4)) + 1]) {
      const date = `${year}-${String(month + 1).padStart(2, "0")}-${named[2]!.padStart(2, "0")}`;
      if (parseDate(date, now) === date && date >= today) return date;
    }
    return null;
  }
  const day = parseDays(said.replace(/^(?:on|next) /, ""));
  if (day && day.length === 1) {
    for (let ahead = 1; ahead <= 7; ahead++) if (weekdayOf(addDays(today, ahead)) === day[0]) return addDays(today, ahead);
  }
  return null;
}

export function clock(time: string): string {
  const hour = Number(time.slice(0, 2));
  return `${hour % 12 === 0 ? 12 : hour % 12}:${time.slice(3)} ${hour < 12 ? "am" : "pm"}`;
}

export function dayList(days: number[]): string {
  if (days.length === 7) return "every day";
  return days.map((day) => WEEKDAYS[day]).join(", ");
}

export const when = (def: Pick<BriefingDef, "days" | "time"> & { date?: string | undefined }) =>
  def.date ? `once, ${WEEKDAYS[weekdayOf(def.date)]} ${def.date} at ${clock(def.time)} ET` : `${dayList(def.days)} ${clock(def.time)} ET`;

export function find(ledger: Ledger, name: string): BriefingDef {
  const def = ledger.briefings().find((entry) => entry.name === name.trim().toLowerCase());
  if (!def) {
    const names = ledger.briefings().map((entry) => entry.name);
    throw new ChangeError(`There is no routine named ${name}.${names.length ? ` The routines are ${names.join(", ")}.` : ""}`);
  }
  return def;
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "source";

function sourceId(def: Pick<BriefingDef, "sources">, label: string): string {
  const base = slug(label);
  let id = base;
  for (let n = 2; def.sources.some((source) => source.id === id); n++) id = `${base}-${n}`;
  return id;
}

export interface Preview {
  change: Change;
  // What the question shows: the line before and the line after.
  before: string;
  after: string;
  title: string;
}


// A digest's sources by part, by name and never by address: "your own calendar" for the owner's primary calendar, a place with its county and
// state, a team with its league.
export function digestParts(sources: SourceDef[]): string {
  const of = (kind: string) => sources.filter((source) => source.kind === kind);
  const calendars = of("calendar").map((source) => (source.params?.primary ? "your own calendar" : source.label));
  const teams = of("team").map((source) => `${source.label} (${source.params?.competition ?? (source.params?.league ?? "").toUpperCase()})`);
  return [
    `Calendars: ${calendars.join(", ") || "none"}`,
    `Weather: ${of("forecast").map((source) => source.label).join("; ") || "none"}`,
    `Teams: ${teams.join(", ") || "none"}`,
  ].join("\n");
}

// A briefing's sources by name and never by address, grouped by what they are.
export function briefingParts(sources: SourceDef[]): string {
  const named = (heading: string, list: SourceDef[]) => (list.length ? [`${heading}: ${list.map((source) => source.label.replace(/^(?:arXiv|Search): /, "")).join(", ")}`] : []);
  const of = (...kinds: string[]) => sources.filter((source) => kinds.includes(source.kind));
  const arxiv = sources.filter((source) => source.kind === "feed" && source.url.startsWith("https://export.arxiv.org/"));
  const other = sources.filter((source) => !["github-releases", "ghsa", "search"].includes(source.kind) && !arxiv.includes(source));
  return [...named("Projects", of("github-releases")), ...named("Advisories", of("ghsa")), ...named("Feeds and pages", other), ...named("arXiv", arxiv), ...named("Searches", of("search"))].join("\n") || "none";
}

// One name for what a routine reads, whichever kind it is.
export const partsOf = (sources: SourceDef[]): string => (sources.some((source) => isDigestKind(source.kind)) ? digestParts(sources) : briefingParts(sources));

// What a run of a routine with saved searches spends, said before the owner's yes.
export function searchNote(def: Pick<BriefingDef, "sources">): string {
  const all = def.sources.filter((source) => source.kind === "team").length;
  const teams = Math.min(all, 5);
  if (teams) return ` Its ${teams} team${teams === 1 ? "" : "s"} spend ${teams * 2} of the routines' searches and open up to ${teams * 4} public pages.${all > teams ? ` Only the first five of its ${all} teams are read.` : ""}`;
  const count = def.sources.filter((source) => source.kind === "search").length;
  return count ? ` Its ${count} saved search${count === 1 ? "" : "es"} spend${count === 1 ? "s" : ""} ${count} of the routines' searches and open${count === 1 ? "s" : ""} up to ${count * SEARCH_PAGES} public pages.` : "";
}

const notReadLine = (notRead: string[] | undefined, otherPlaces: string[] | undefined, heading: Heading = "Not read"): string =>
  [...(notRead?.length ? [`${heading}: ${notRead.join("; ")}.`] : []), ...(otherPlaces?.length ? [`Other places with that name: ${otherPlaces.join("; ")}.`] : [])].join("\n");

// The ids a found source is saved under, made one after another so two never share one.
export function withIds(sources: SourceDef[], existing: Pick<BriefingDef, "sources">): SourceDef[] {
  const made: SourceDef[] = [];
  for (const source of sources) made.push({ ...source, id: sourceId({ sources: [...existing.sources, ...made] }, source.label) });
  return made;
}

// The same thing already read: a calendar by its id, a place by its point, a team by its ESPN id.
export function sameSource(a: SourceDef, b: SourceDef): boolean {
  if (a.kind !== b.kind) return false;
  const [p, q] = [a.params ?? {}, b.params ?? {}];
  if (a.kind === "calendar") return p.calendarId === q.calendarId;
  if (a.kind === "forecast") return p.lat === q.lat && p.lon === q.lon;
  if (a.kind === "team") return p.league === q.league && p.espn === q.espn;
  // The same project, package or search however its address was written; a feed by its address.
  if (a.kind === "github-releases") return repoOf(a.url) === repoOf(b.url);
  if (a.kind === "ghsa") return a.url === b.url;
  if (a.kind === "search") return (p.q ?? "").toLowerCase() === (q.q ?? "").toLowerCase();
  return a.url === b.url;
}

const repoOf = (url: string): string => (/api\.github\.com\/repos\/([^/]+\/[^/?]+)/i.exec(url)?.[1] ?? url).toLowerCase();

// What a found set of sources leaves the routine reading: a found place replaces the forecast, and what is already read is not added again.
function afterFinding(sources: SourceDef[], add: SourceDef[]): SourceDef[] {
  const kept = add.some((source) => source.kind === "forecast") ? sources.filter((source) => source.kind !== "forecast") : sources;
  return [...kept, ...add.filter((source, at) => !kept.some((have) => sameSource(have, source)) && add.findIndex((other) => sameSource(other, source)) === at)];
}

function sourceLine(source: SourceDef): string {
  return `${source.label} (${source.url})`;
}

// Checks a change against the ledger as it is now; throws a ChangeError saying
// what is wrong. Used to show a change and again, when the owner says yes, to
// apply it, since the briefings may have changed in between.
export function preview(ledger: Ledger, change: Change, now: Date): Preview {
  switch (change.kind) {
    case "time": {
      const def = find(ledger, change.name);
      if (change.date !== undefined && change.date < etParts(now).date) throw new ChangeError(`${change.date} has already passed. Give a date from today on.`);
      if (change.days.length === 0) throw new ChangeError("Give at least one day.");
      return {
        change,
        title: `Change when the ${def.title} routine goes out?`,
        before: when(def),
        after: when({ days: change.days, time: change.time, ...(change.date ? { date: change.date } : {}) }),
      };
    }
    case "enabled": {
      const def = find(ledger, change.name);
      if (def.enabled === change.enabled) throw new ChangeError(`The ${def.title} routine is already ${def.enabled ? "on" : "off"}.`);
      return {
        change,
        title: `Turn the ${def.title} routine ${change.enabled ? "on" : "off"}?`,
        before: `${def.enabled ? "on" : "off"}, ${when(def)}`,
        after: `${change.enabled ? "on" : "off"}, ${when(def)}`,
      };
    }
    case "add_source": {
      const def = find(ledger, change.name);
      if (def.sources.length >= MAX_SOURCES) throw new ChangeError(`The ${def.title} routine already has ${MAX_SOURCES} sources.`);
      if (def.sources.some((source) => source.url === change.source.url)) throw new ChangeError(`${def.title} already reads ${change.source.url}.`);
      if (mixesKinds([...def.sources, change.source])) throw new ChangeError(MIXED);
      return {
        change,
        title: `Add a source to the ${def.title} routine?`,
        before: `${def.sources.length} sources`,
        after: `${def.sources.length + 1} sources, adding ${sourceLine(change.source)}`,
      };
    }
    case "find_sources": {
      const def = find(ledger, change.name);
      if (mixesKinds([...afterFinding([], change.add), ...def.sources])) throw new ChangeError(MIXED);
      const after = afterFinding(def.sources, change.add);
      if (after.length > MAX_SOURCES) throw new ChangeError(`The ${def.title} routine would have more than ${MAX_SOURCES} sources.`);
      if (change.add.length === 0) throw new ChangeError(`${notReadLine(change.notRead, change.otherPlaces, change.heading) || "Nothing was found to add."} The ${def.title} routine already reads everything found.`);
      const note = searchNote({ sources: after });
      return {
        change,
        title: `Change what the ${def.title} routine reads?`,
        before: def.sources.length ? partsOf(def.sources) : "no sources",
        after: [partsOf(after), ...(note ? [`${after.some((source) => source.kind === "team") ? "Sports" : "Searches"}:${note}`] : []), ...(notReadLine(change.notRead, change.otherPlaces, change.heading) ? [notReadLine(change.notRead, change.otherPlaces, change.heading)] : [])].join("\n"),
      };
    }
    case "remove_source": {
      const def = find(ledger, change.name);
      const source = def.sources.find((entry) => entry.id === change.id);
      if (!source) throw new ChangeError(`The ${def.title} routine has no source ${change.id}. Its sources are ${def.sources.map((entry) => entry.id).join(", ")}.`);
      return {
        change,
        title: `Remove a source from the ${def.title} routine?`,
        before: `${def.sources.length} sources, including ${isDigestKind(source.kind) ? source.label : sourceLine(source)}`,
        after: `${def.sources.length - 1} sources`,
      };
    }
    case "prompt": {
      const def = find(ledger, change.name);
      const prompt = cleanPrompt(change.prompt);
      if (!prompt) throw new ChangeError("Give the new prompt in words.");
      if (prompt.length > MAX_PROMPT) throw new ChangeError(`Keep the prompt to ${MAX_PROMPT.toLocaleString("en-US")} characters; this one has ${prompt.length.toLocaleString("en-US")}.`);
      return { change: { ...change, prompt }, title: `Change what the ${def.title} routine does?`, before: def.prompt, after: prompt };
    }
    case "remove": {
      const def = find(ledger, change.name);
      return {
        change,
        title: `Remove the ${def.title} routine?`,
        before: `${def.title}: ${when(def)}, ${def.sources.length} sources, ${def.enabled ? "on" : "off"}. Prompt: ${def.prompt}`,
        after: "removed, with its log of what it covered",
      };
    }
    case "add": {
      const { def } = change;
      if (!NAME.test(def.name) || RESERVED.includes(def.name)) throw new ChangeError(`${def.name} is not a name I can use. Use one lower-case word, such as python.`);
      if (ledger.briefings().some((entry) => entry.name === def.name)) throw new ChangeError(`There is already a routine named ${def.name}.`);
      if (ledger.briefings().length >= MAX_ROUTINES) throw new ChangeError(`There are already ${MAX_ROUTINES} routines, the most there can be. Remove one first.`);
      if (def.days.length === 0) throw new ChangeError("Give at least one day.");
      if (def.date !== undefined && def.date < etParts(now).date) throw new ChangeError(`${def.date} has already passed. Give a date from today on.`);
      const prompt = cleanPrompt(def.prompt);
      if (!prompt) throw new ChangeError("Give the routine a prompt.");
      if (prompt.length > MAX_PROMPT) throw new ChangeError(`Keep the prompt to ${MAX_PROMPT.toLocaleString("en-US")} characters; this one has ${prompt.length.toLocaleString("en-US")}.`);
      if (def.sources.length > MAX_SOURCES) throw new ChangeError(`A routine has at most ${MAX_SOURCES} sources.`);
      if (mixesKinds(def.sources)) throw new ChangeError(MIXED);
      const unfound = notReadLine(change.notRead, change.otherPlaces, change.heading);
      const reads = isDigest(def)
        ? `a digest that sends one message every run, with no list of sources.\n${digestParts(def.sources)}${searchNote(def) ? `\nSports:${searchNote(def)}` : ""}${unfound ? `\n${unfound}` : ""}\n`
        : def.sources.length
          ? `${def.sources.length} source${def.sources.length === 1 ? "" : "s"}.\n${briefingParts(def.sources)}${searchNote(def) ? `\nSearches:${searchNote(def)}` : ""}${unfound ? `\n${unfound}` : ""}\n`
          : `no sources, so it writes from its prompt alone, with nothing checked against a source${unfound ? `.\n${unfound}\n` : ""}`;
      return {
        change: { ...change, def: { ...def, prompt, scope: prompt } },
        title: `Add a ${def.title} routine?`,
        before: "no such routine",
        after: reads.endsWith("\n") ? `${def.name}: ${when(def)}, ${reads}Prompt: ${prompt}` : `${def.name}: ${when(def)}, ${reads}. Prompt: ${prompt}`,
      };
    }
  }
}

export function apply(ledger: Ledger, change: Change, now: Date): string {
  const shown = preview(ledger, change, now);
  change = shown.change;
  switch (change.kind) {
    case "time": {
      const def = find(ledger, change.name);
      const { date: _old, ...rest } = def;
      ledger.saveBriefing({ ...rest, days: change.days, time: change.time, created: etParts(now).date, ...(change.date ? { date: change.date } : {}), enabled: change.date ? true : def.enabled });
      return `The ${def.title} routine is now ${when(change)}.`;
    }
    case "enabled": {
      const def = find(ledger, change.name);
      // Turned on, it owes nothing for the days it was off.
      ledger.saveBriefing({ ...def, enabled: change.enabled, ...(change.enabled ? { created: etParts(now).date } : {}) });
      return `The ${def.title} routine is ${change.enabled ? "on" : "off"}.`;
    }
    case "add_source": {
      const def = find(ledger, change.name);
      ledger.saveBriefing({ ...def, sources: [...def.sources, { ...change.source, id: sourceId(def, change.source.label) }] });
      return `Added ${change.source.label} to the ${def.title} routine.`;
    }
    case "find_sources": {
      const def = find(ledger, change.name);
      const kept = afterFinding(def.sources, change.add);
      const added = kept.filter((source) => !def.sources.includes(source));
      ledger.saveBriefing({ ...def, sources: [...kept.filter((source) => def.sources.includes(source)), ...withIds(added, { sources: kept.filter((source) => def.sources.includes(source)) })] });
      return `The ${def.title} routine now reads:\n${partsOf(kept)}`;
    }
    case "remove_source": {
      const def = find(ledger, change.name);
      ledger.saveBriefing({ ...def, sources: def.sources.filter((source) => source.id !== change.id) });
      return `Removed ${change.id} from the ${def.title} routine.`;
    }
    case "prompt": {
      const def = find(ledger, change.name);
      ledger.saveBriefing({ ...def, prompt: change.prompt, scope: change.prompt });
      // The reply's Before and After already show both prompts whole.
      return `The ${def.title} routine has a new prompt.`;
    }
    case "remove": {
      const def = find(ledger, change.name);
      ledger.deleteBriefing(def.name);
      return `Removed the ${def.title} routine.`;
    }
    case "add": {
      ledger.saveBriefing(change.def);
      return `Added the ${change.def.title} routine: ${when(change.def)}.`;
    }
  }
}

// A source for the owner's address, saved only if it answers with dated items.
export async function probedSource(address: string, label: string | undefined, deps: ProbeDeps, now: Date, def?: Pick<BriefingDef, "sources">): Promise<{ source: SourceDef; note: string }> {
  let digest;
  try {
    digest = parseDigestAddress(address);
  } catch (err) {
    if (err instanceof DigestSourceError) throw new ChangeError(`I did not add ${address}: ${err.message}.`);
    throw err;
  }
  if (digest) {
    let source;
    try {
      source = await probeDigest(digest, deps);
    } catch (err) {
      if (err instanceof DigestSourceError) throw new ChangeError(`I did not add ${address}: ${err.message}.`);
      throw err;
    }
    const name = label?.trim() || source.label;
    return { source: { ...source, id: sourceId(def ?? { sources: [] }, name), label: name }, note: `It answered as ${source.label}; a digest reads it through its service and never opens it as a page.` };
  }
  let found;
  try {
    found = await probeSource(address, deps, new Date(now.getTime() - 14 * 86_400_000));
  } catch (err) {
    if (err instanceof ProbeError) throw new ChangeError(`I did not add ${address}: ${err.message}.`);
    throw err;
  }
  const name = label?.trim() || found.source.label;
  return {
    source: { ...found.source, id: sourceId(def ?? { sources: [] }, name), label: name },
    note: found.note ?? `It answered with ${found.dated} dated item${found.dated === 1 ? "" : "s"}, the newest on ${found.newest.slice(0, 10)}.`,
  };
}

export function newBriefing(input: { name: string; title?: string | undefined; days: number[]; time: string; date?: string | undefined; prompt: string; sources: SourceDef[]; today: string }): BriefingDef {
  const name = input.name.trim().toLowerCase();
  const prompt = cleanPrompt(input.prompt);
  return {
    name,
    title: input.title?.trim() || name.charAt(0).toUpperCase() + name.slice(1),
    days: input.date ? [weekdayOf(input.date)] : input.days,
    time: input.time,
    enabled: true,
    prompt,
    scope: prompt,
    ...(input.date ? { date: input.date } : {}),
    created: input.today,
    sources: input.sources,
  };
}
