// The changes the owner can make to the briefings, whether by a fixed /brief
// command or by plain words through propose_briefing_change. Code checks a
// change, shows it before and after, and applies it; a model never edits the
// ledger. A change is a plain value so that what is shown is what is applied.
import type { Ledger } from "../ledger.js";
import { probeSource, ProbeError, type ProbeDeps } from "./probe.js";
import { WEEKDAYS } from "./time.js";
import type { BriefingDef, SourceDef } from "./types.js";

export class ChangeError extends Error {}

export type Change =
  | { kind: "time"; name: string; days: number[]; time: string }
  | { kind: "enabled"; name: string; enabled: boolean }
  | { kind: "add_source"; name: string; source: SourceDef }
  | { kind: "remove_source"; name: string; id: string }
  | { kind: "scope"; name: string; scope: string }
  | { kind: "remove"; name: string }
  | { kind: "add"; def: BriefingDef };

export const MAX_SCOPE = 1_500;
export const MAX_SOURCES = 25;
export const NAME = /^[a-z][a-z0-9-]{0,23}$/;
const RESERVED = ["list", "show", "run", "log", "time", "on", "off", "source", "scope", "remove", "add"];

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

export function clock(time: string): string {
  const hour = Number(time.slice(0, 2));
  return `${hour % 12 === 0 ? 12 : hour % 12}:${time.slice(3)} ${hour < 12 ? "am" : "pm"}`;
}

export function dayList(days: number[]): string {
  if (days.length === 7) return "every day";
  return days.map((day) => WEEKDAYS[day]).join(", ");
}

export const when = (def: Pick<BriefingDef, "days" | "time">) => `${dayList(def.days)} ${clock(def.time)} ET`;

export function find(ledger: Ledger, name: string): BriefingDef {
  const def = ledger.briefings().find((entry) => entry.name === name.trim().toLowerCase());
  if (!def) {
    const names = ledger.briefings().map((entry) => entry.name);
    throw new ChangeError(`There is no briefing named ${name}.${names.length ? ` The briefings are ${names.join(", ")}.` : ""}`);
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

function sourceLine(source: SourceDef): string {
  return `${source.label} (${source.url})`;
}

// Checks a change against the ledger as it is now; throws a ChangeError saying
// what is wrong. Used to show a change and again, when the owner says yes, to
// apply it, since the briefings may have changed in between.
export function preview(ledger: Ledger, change: Change): Preview {
  switch (change.kind) {
    case "time": {
      const def = find(ledger, change.name);
      if (change.days.length === 0) throw new ChangeError("Give at least one day.");
      return {
        change,
        title: `Change when the ${def.title} briefing goes out?`,
        before: when(def),
        after: when({ days: change.days, time: change.time }),
      };
    }
    case "enabled": {
      const def = find(ledger, change.name);
      if (def.enabled === change.enabled) throw new ChangeError(`The ${def.title} briefing is already ${def.enabled ? "on" : "off"}.`);
      return {
        change,
        title: `Turn the ${def.title} briefing ${change.enabled ? "on" : "off"}?`,
        before: `${def.enabled ? "on" : "off"}, ${when(def)}`,
        after: `${change.enabled ? "on" : "off"}, ${when(def)}`,
      };
    }
    case "add_source": {
      const def = find(ledger, change.name);
      if (def.sources.length >= MAX_SOURCES) throw new ChangeError(`The ${def.title} briefing already has ${MAX_SOURCES} sources.`);
      if (def.sources.some((source) => source.url === change.source.url)) throw new ChangeError(`${def.title} already reads ${change.source.url}.`);
      return {
        change,
        title: `Add a source to the ${def.title} briefing?`,
        before: `${def.sources.length} sources`,
        after: `${def.sources.length + 1} sources, adding ${sourceLine(change.source)}`,
      };
    }
    case "remove_source": {
      const def = find(ledger, change.name);
      const source = def.sources.find((entry) => entry.id === change.id);
      if (!source) throw new ChangeError(`The ${def.title} briefing has no source ${change.id}. Its sources are ${def.sources.map((entry) => entry.id).join(", ")}.`);
      return {
        change,
        title: `Remove a source from the ${def.title} briefing?`,
        before: `${def.sources.length} sources, including ${sourceLine(source)}`,
        after: `${def.sources.length - 1} sources`,
      };
    }
    case "scope": {
      const def = find(ledger, change.name);
      const scope = change.scope.replace(/\s+/g, " ").trim();
      if (!scope) throw new ChangeError("Give the new scope in words.");
      if (scope.length > MAX_SCOPE) throw new ChangeError(`Keep the scope to ${MAX_SCOPE} characters.`);
      return { change: { ...change, scope }, title: `Change what the ${def.title} briefing covers?`, before: def.scope, after: scope };
    }
    case "remove": {
      const def = find(ledger, change.name);
      return {
        change,
        title: `Remove the ${def.title} briefing?`,
        before: `${def.title}: ${when(def)}, ${def.sources.length} sources, ${def.enabled ? "on" : "off"}`,
        after: "removed, with its log of what it covered",
      };
    }
    case "add": {
      const { def } = change;
      if (!NAME.test(def.name) || RESERVED.includes(def.name)) throw new ChangeError(`${def.name} is not a name I can use. Use one lower-case word, such as python.`);
      if (ledger.briefings().some((entry) => entry.name === def.name)) throw new ChangeError(`There is already a briefing named ${def.name}.`);
      if (def.days.length === 0) throw new ChangeError("Give at least one day.");
      if (def.sources.length === 0) throw new ChangeError("A briefing needs at least one source that answers with dated items.");
      return {
        change,
        title: `Add a ${def.title} briefing?`,
        before: "no such briefing",
        after: `${def.name}: ${when(def)}, ${def.sources.length} source${def.sources.length === 1 ? "" : "s"}: ${def.sources.map((source) => source.label).join(", ")}. Covers: ${def.scope}`,
      };
    }
  }
}

export function apply(ledger: Ledger, change: Change): string {
  const shown = preview(ledger, change);
  change = shown.change;
  switch (change.kind) {
    case "time": {
      const def = find(ledger, change.name);
      ledger.saveBriefing({ ...def, days: change.days, time: change.time });
      return `The ${def.title} briefing is now ${when(change)}.`;
    }
    case "enabled": {
      const def = find(ledger, change.name);
      ledger.saveBriefing({ ...def, enabled: change.enabled });
      return `The ${def.title} briefing is ${change.enabled ? "on" : "off"}.`;
    }
    case "add_source": {
      const def = find(ledger, change.name);
      ledger.saveBriefing({ ...def, sources: [...def.sources, { ...change.source, id: sourceId(def, change.source.label) }] });
      return `Added ${change.source.label} to the ${def.title} briefing.`;
    }
    case "remove_source": {
      const def = find(ledger, change.name);
      ledger.saveBriefing({ ...def, sources: def.sources.filter((source) => source.id !== change.id) });
      return `Removed ${change.id} from the ${def.title} briefing.`;
    }
    case "scope": {
      const def = find(ledger, change.name);
      ledger.saveBriefing({ ...def, scope: change.scope });
      return `The ${def.title} briefing now covers: ${change.scope}`;
    }
    case "remove": {
      const def = find(ledger, change.name);
      ledger.deleteBriefing(def.name);
      return `Removed the ${def.title} briefing.`;
    }
    case "add": {
      ledger.saveBriefing(change.def);
      return `Added the ${change.def.title} briefing: ${when(change.def)}.`;
    }
  }
}

// A source for the owner's address, saved only if it answers with dated items.
export async function probedSource(address: string, label: string | undefined, deps: ProbeDeps, now: Date, def?: Pick<BriefingDef, "sources">): Promise<{ source: SourceDef; note: string }> {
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
    note: `It answered with ${found.dated} dated item${found.dated === 1 ? "" : "s"}, the newest on ${found.newest.slice(0, 10)}.`,
  };
}

export function newBriefing(input: { name: string; title?: string | undefined; days: number[]; time: string; scope?: string | undefined; sources: SourceDef[] }): BriefingDef {
  const name = input.name.trim().toLowerCase();
  return {
    name,
    title: input.title?.trim() || name.charAt(0).toUpperCase() + name.slice(1),
    days: input.days,
    time: input.time,
    enabled: true,
    scope: input.scope?.replace(/\s+/g, " ").trim() || `What is new in ${input.title?.trim() || name} since the last briefing: releases, security advisories, engineering posts and notable discussions.`,
    sources: input.sources,
  };
}
