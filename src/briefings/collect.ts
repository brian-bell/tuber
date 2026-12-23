// Reads every listed source of a briefing and puts what they said in order: the
// window applied, what an earlier briefing already gave dropped, official sources
// first, and the whole held to a budget of about 60,000 tokens of excerpts.
import type { BriefingLogRow } from "../ledger.js";
import { readSource, SourceError, type RawItem, type ReadDeps } from "./readers.js";
import type { BriefingDef, Item, SourceDef } from "./types.js";

const DAY_MS = 86_400_000;
// A story from just before the window may still be the big one.
export const BEFORE_DAYS = 3;
export const MAX_WINDOW_DAYS = 8;
// Four characters to a token.
export const EXCERPT_CHARS = 60_000 * 4;
const ITEM_CHARS = 5_000;
const PER_SOURCE = 20;
const PARALLEL = 6;

export interface SourceOutcome {
  source: SourceDef;
  items: RawItem[];
  // Set when the source gave nothing.
  error?: SourceError;
  // When this source's own read finished, not when the whole collection did.
  at?: string;
}

async function pool<T, R>(list: T[], size: number, work: (entry: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(list.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, list.length) }, async () => {
      while (next < list.length) {
        const index = next++;
        results[index] = await work(list[index]!);
      }
    }),
  );
  return results;
}

export async function collect(def: BriefingDef, deps: ReadDeps): Promise<SourceOutcome[]> {
  const read = async (source: SourceDef): Promise<SourceOutcome> => {
    const stamp = () => (deps.now?.() ?? new Date()).toISOString();
    try {
      const items = await readSource(source, deps);
      return { source, items, at: stamp() };
    } catch (err) {
      return { source, items: [], error: err instanceof SourceError ? err : new SourceError("not readable"), at: stamp() };
    }
  };
  // Saved searches open their pages through the public browser, which refuses more than two at once, so they go one after another
  // beside the other sources.
  const searches = def.sources.filter((source) => source.kind === "search");
  const [others, searched] = await Promise.all([pool(def.sources.filter((source) => source.kind !== "search"), PARALLEL, read), pool(searches, 1, read)]);
  return def.sources.map((source) => (source.kind === "search" ? searched : others).find((outcome) => outcome.source === source)!);
}

// Since the last briefing, but never more than eight days back; a first one
// looks back a week.
export function windowStart(lastSent: string | null, now: Date): Date {
  const earliest = now.getTime() - MAX_WINDOW_DAYS * DAY_MS;
  const from = lastSent ? Date.parse(lastSent) : now.getTime() - 7 * DAY_MS;
  return new Date(Math.max(earliest, from));
}

export const versionKey = (label: string, value: string) => `${label} ${value}`;

export interface Assembled {
  items: Item[];
  // Every source that gave nothing, as the line for it reads.
  notReached: string[];
  // The ones among them that should have answered.
  failed: string[];
}

// What the version line is made from, in the order the sources are listed.
export function versionsOf(items: Item[]): { label: string; value: string; date?: string }[] {
  return items.flatMap((item) => (item.version ? [{ ...item.version, ...(item.date ? { date: item.date } : {}) }] : []));
}

export function assemble(outcomes: SourceOutcome[], since: Date, log: BriefingLogRow[]): Assembled {
  const logged = new Set(log.flatMap((row) => row.entry.links));
  const lastVersions = new Set(log[0]?.entry.versions ?? []);
  const floor = since.getTime() - BEFORE_DAYS * DAY_MS;
  const notReached: string[] = [];
  const failed: string[] = [];
  const kept: (Omit<Item, "n"> & { rank: number })[] = [];
  for (const { source, items, error } of outcomes) {
    if (error) {
      notReached.push(`${source.label} (${error.refused ? "refused" : error.message})`);
      if (!source.optional) failed.push(source.label);
      continue;
    }
    const fresh = items
      .filter((item) => {
        if (item.version) return true;
        const time = item.date ? Date.parse(item.date) : undefined;
        if (time !== undefined && time < floor) return false;
        // A dated item that was already given is not news again. A page without
        // dates is a snapshot, and stays.
        return !(item.date && logged.has(item.url));
      })
      .sort((a, b) => Number(Boolean(b.version)) - Number(Boolean(a.version)) || (b.date ?? "").localeCompare(a.date ?? ""))
      .slice(0, PER_SOURCE);
    for (const item of fresh) {
      const unchanged = item.version && lastVersions.has(versionKey(item.version.label, item.version.value));
      const text = `${item.text.length > ITEM_CHARS ? `${item.text.slice(0, ITEM_CHARS)} […]` : item.text}${unchanged ? "\n(Unchanged since the last briefing.)" : ""}`;
      kept.push({
        source: source.label,
        official: source.official,
        title: item.title,
        url: item.url,
        ...(item.date ? { date: item.date } : {}),
        text,
        ...(item.date && !item.version && Date.parse(item.date) < since.getTime() ? { before: true } : {}),
        ...(item.version ? { version: item.version } : {}),
        rank: (source.official ? 0 : 2) + (item.version ? 0 : 1),
      });
    }
  }
  // Stable: official first, version facts ahead of the rest of their kind.
  kept.sort((a, b) => a.rank - b.rank);
  const items: Item[] = [];
  let budget = EXCERPT_CHARS;
  for (const { rank: _rank, ...item } of kept) {
    const size = item.title.length + item.text.length + 100;
    if (size > budget) continue;
    budget -= size;
    items.push({ n: items.length + 1, ...item });
  }
  return { items, notReached, failed };
}
