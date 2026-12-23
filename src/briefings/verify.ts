// What the writer wrote is checked against what was fetched. A claim stays only
// if it cites real items and every version, advisory number and date in it is
// found in the items it cites. Links are never the writer's: they come from the
// cited items.
import { etParts, etShort } from "./time.js";
import type { WriterOutput } from "./writer.js";
import type { Item } from "./types.js";

export interface Claim {
  text: string;
  cites: number[];
  // The addresses of the cited items, first cited first.
  links: { label: string; url: string }[];
}

export interface Verified {
  lead?: Claim;
  sections: { heading: string; items: Claim[] }[];
  quiet: boolean;
  dropped: number;
}

const VERSION = /(?<![\w.])v?\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.]*[0-9A-Za-z])?/g;
const ADVISORY = /\b(?:CVE-\d{4}-\d{4,}|GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}|RUSTSEC-\d{4}-\d{4}|GO-\d{4}-\d{4}|JDK-\d{6,8})\b/gi;
const ISO_DATE = /\b\d{4}-\d\d-\d\d\b/g;
const MONTH_DAY = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? (\d{1,2})\b/g;

export function advisoryIds(text: string): string[] {
  return [...new Set((text.match(ADVISORY) ?? []).map((id) => id.toUpperCase()))];
}

const haystack = (item: Item) => `${item.title}\n${item.text}\n${item.url}\n${item.version?.value ?? ""}`;

function grounded(text: string, cited: Item[]): boolean {
  const source = cited.map(haystack).join("\n");
  const lower = source.toLowerCase();
  for (const version of text.match(VERSION) ?? []) {
    const bare = version.replace(/^v/, "");
    if (!source.includes(bare)) return false;
  }
  for (const id of text.match(ADVISORY) ?? []) if (!lower.includes(id.toLowerCase())) return false;
  const days = new Set(cited.flatMap((item) => (item.date ? [etParts(new Date(item.date)).date] : [])));
  const shorts = new Set([...days].map(etShort));
  for (const date of text.match(ISO_DATE) ?? []) if (!days.has(date) && !source.includes(date)) return false;
  for (const match of text.matchAll(MONTH_DAY)) {
    const short = `${match[1]} ${Number(match[2])}`;
    if (!shorts.has(short) && !source.includes(match[0]!)) return false;
  }
  return true;
}

const LABEL_CHARS = 70;

function check(raw: { text: string; cites: number[] }, items: Item[]): Claim | undefined {
  const text = raw.text.replace(/\s+/g, " ").trim();
  const cites = [...new Set(raw.cites)];
  // One number that names no item makes the whole claim unsupported.
  if (!text || cites.length === 0 || cites.some((n) => !Number.isInteger(n) || n < 1 || n > items.length)) return undefined;
  const cited = cites.map((n) => items[n - 1]!);
  if (!grounded(text, cited)) return undefined;
  return {
    text,
    cites,
    links: cited.slice(0, 2).map((item) => ({
      label: item.title.length > LABEL_CHARS ? `${item.title.slice(0, LABEL_CHARS - 1)}…` : item.title,
      url: item.url,
    })),
  };
}

export function verify(output: WriterOutput, items: Item[]): Verified {
  let dropped = 0;
  const lead = output.lead && check(output.lead, items);
  if (output.lead && !lead) dropped++;
  const sections = output.sections.flatMap((section) => {
    const kept = section.items.flatMap((entry) => {
      const claim = check(entry, items);
      if (!claim) dropped++;
      return claim ? [claim] : [];
    });
    // An empty heading is a section the prompt asked to show without one.
    const heading = section.heading.replace(/\s+/g, " ").trim();
    return kept.length ? [{ heading, items: kept }] : [];
  });
  return { ...(lead ? { lead } : {}), sections, quiet: output.quiet, dropped };
}
