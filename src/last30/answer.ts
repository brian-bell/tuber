// From what was fetched to what is sent. The writer is shown at most 60 numbered items in 32 KiB and writes JSON that
// cites item numbers. Code keeps a claim only when it cites real items and every version, advisory number, date and
// figure in it stands in those items (the briefings' verify, then the reader's rule on figures), and writes every link
// from the cited items. When the writer fails or nothing passes, the newest dated items go out as a plain list.
import { etParts, etShort } from "../briefings/time.js";
import type { Item } from "../briefings/types.js";
import { verify } from "../briefings/verify.js";
import { NO_FIT, leftOut } from "../research/fit.js";
import { grounded } from "../research/reader.js";
import { LAST30_LIMITS } from "./limits.js";
import type { Written } from "./model.js";
import { SOURCE_NAMES, SOURCE_ORDER, type Found, type SourceId, type SourceNote } from "./types.js";

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const GROUP_LIMIT: Record<SourceId, number> = { reddit: LAST30_LIMITS.perEngineSource, hackernews: LAST30_LIMITS.perEngineSource, github: LAST30_LIMITS.perEngineSource, polymarket: LAST30_LIMITS.perEngineSource, news: LAST30_LIMITS.newsItems, youtube: LAST30_LIMITS.youtubeItems, x: LAST30_LIMITS.xItems };

// Each source keeps its own best, so one chatty source cannot crowd the others out of the writer's room.
export function chooseItems(found: Found[]): Found[] {
  const picked = SOURCE_ORDER.flatMap((source) => found.filter((one) => one.source === source).sort((a, b) => b.rank - a.rank).slice(0, GROUP_LIMIT[source]));
  return picked.slice(0, LAST30_LIMITS.writerItems);
}

function describe(item: Found, n: number, textMax: number): string {
  return `[${n}] (${SOURCE_NAMES[item.source]} · ${etParts(new Date(item.date)).date}) ${item.title}${item.text ? `\n${cut(item.text, textMax)}` : ""}`;
}

export interface Prepared {
  items: Found[];
  prompt: string;
}

export function prepare(topic: string, found: Found[], now: number): Prepared {
  let items = chooseItems(found);
  const head = `Topic: ${topic}\nToday: ${etParts(new Date(now)).date} (America/New_York)\nCovers: the last ${LAST30_LIMITS.windowDays} days\n\nItems:`;
  // Over the room, each item's text is cut shorter before any item is dropped.
  for (const textMax of [400, 240, 140, 60, 0]) {
    const prompt = [head, ...items.map((item, at) => describe(item, at + 1, textMax))].join("\n");
    if (bytes(prompt) <= LAST30_LIMITS.writerBytes) return { items, prompt };
  }
  while (items.length > 0 && bytes([head, ...items.map((item, at) => describe(item, at + 1, 0))].join("\n")) > LAST30_LIMITS.writerBytes) items = items.slice(0, -1);
  return { items, prompt: [head, ...items.map((item, at) => describe(item, at + 1, 0))].join("\n") };
}

export interface Checked {
  text: string;
  links: { label: string; url: string }[];
  cites: number[];
}

export interface Reading {
  lead?: Checked;
  claims: Checked[];
  dropped: number;
}

const toItem = (found: Found, n: number): Item => ({ n, source: found.source, official: false, title: found.title, url: found.url, date: found.date, text: found.text });

// A figure that is a day of the month is held by the item's own date, written the way a claim would write it.
const held = (found: Found) => `${found.title}\n${found.text}\n${found.date.slice(0, 10)} ${etShort(etParts(new Date(found.date)).date)}`;

export function check(written: Written, shown: Found[]): Reading {
  const items = shown.map((one, at) => toItem(one, at + 1));
  const verified = verify({ ...(written.lead ? { lead: written.lead } : {}), sections: [{ heading: "claims", items: written.claims.slice(0, LAST30_LIMITS.writerClaims) }], quiet: false }, items);
  let dropped = verified.dropped + Math.max(0, written.claims.length - LAST30_LIMITS.writerClaims);
  const figures = <T extends { text: string; cites: number[] }>(claim: T | undefined): T | undefined => {
    if (!claim) return undefined;
    if (grounded(claim.text, claim.cites.map((n) => held(shown[n - 1]!)).join("\n"))) return claim;
    dropped++;
    return undefined;
  };
  const lead = figures(verified.lead);
  const claims = (verified.sections[0]?.items ?? []).flatMap((claim) => {
    const kept = figures(claim);
    return kept ? [kept] : [];
  });
  return { ...(lead ? { lead } : {}), claims, dropped };
}

// What was read, empty, skipped or not reached, in one line each kind.
export function sourceLine(notes: SourceNote[]): string {
  const by = (state: SourceNote["state"]) => SOURCE_ORDER.flatMap((source) => notes.filter((note) => note.source === source && note.state === state));
  const read = by("read");
  const parts: string[] = [];
  const items = read.filter((note) => note.source !== "x");
  const posts = read.find((note) => note.source === "x");
  if (items.length > 0) parts.push(`Read ${items.map((note) => `${note.count} ${SOURCE_NAMES[note.source]}`).join(", ")} items.`);
  if (posts) parts.push(`Read ${posts.count} X post${posts.count === 1 ? "" : "s"}.`);
  if (read.length === 0) parts.push("Nothing was read.");
  const empty = by("empty");
  if (empty.length > 0) parts.push(`${empty.map((note) => SOURCE_NAMES[note.source]).join(" and ")} had nothing.`);
  for (const note of by("skipped")) parts.push(`${SOURCE_NAMES[note.source]} was left out${note.why ? `: ${note.why}` : ""}.`);
  for (const note of by("not-reached")) parts.push(`${SOURCE_NAMES[note.source]} was not reached${note.why ? ` (${note.why})` : ""}.`);
  return parts.join(" ");
}

const link = (one: { label: string; url: string }) => `${one.label}: ${one.url}`;

// With a room, whole bullets are left out from the end, then the notice if even the lead and title do not fit; never a cut word.
export function fitAnswer(topic: string, reading: Reading, notes: SourceNote[], room?: number): { text: string; fit: boolean } {
  const build = (kept: number): string => {
    const lines = [`Last 30 days: ${topic}`, ""];
    if (reading.lead) lines.push(reading.lead.text, ...reading.lead.links.map(link), "");
    for (const claim of reading.claims.slice(0, kept)) lines.push(`• ${claim.text}`, ...claim.links.map((one) => `  ${link(one)}`));
    lines.push("", sourceLine(notes));
    if (reading.claims.length > kept) lines.push(leftOut(reading.claims.length - kept, "statement"));
    if (reading.dropped > 0) lines.push(`${reading.dropped} statement${reading.dropped === 1 ? " was" : "s were"} left out because the items did not support ${reading.dropped === 1 ? "it" : "them"}.`);
    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  };
  for (let kept = reading.claims.length; kept >= (reading.lead ? 0 : 1); kept--) {
    const text = build(kept);
    if (room === undefined || text.length <= room) return { text, fit: true };
  }
  return { text: NO_FIT, fit: false };
}

export const renderAnswer = (topic: string, reading: Reading, notes: SourceNote[]): string => fitAnswer(topic, reading, notes).text;

// The newest dated items, as fetched: no sentence of ours stands between the owner and the sources. With a room, whole entries are left out from the end.
export function fitList(topic: string, found: Found[], notes: SourceNote[], why: string, room?: number): { text: string; fit: boolean } {
  const newest = [...found].sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).slice(0, LAST30_LIMITS.fallbackItems);
  const build = (kept: number): string => {
    const lines = [`Last 30 days: ${topic}`, "", found.length > 0 ? `${why} These are the newest items I found, not summarized:` : `${why} I found no items to list.`, ""];
    for (const one of newest.slice(0, kept)) lines.push(`${etShort(etParts(new Date(one.date)).date)} · ${SOURCE_NAMES[one.source]} · ${cut(one.title, 120)}`, one.url);
    if (newest.length > kept) lines.push("", leftOut(newest.length - kept, "item"));
    lines.push("", sourceLine(notes));
    return lines.join("\n").trim();
  };
  for (let kept = newest.length; kept >= Math.min(1, newest.length); kept--) {
    const text = build(kept);
    if (room === undefined || text.length <= room) return { text, fit: true };
  }
  return { text: NO_FIT, fit: false };
}

export const renderList = (topic: string, found: Found[], notes: SourceNote[], why: string): string => fitList(topic, found, notes, why).text;
