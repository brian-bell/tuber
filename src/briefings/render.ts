// Telegram HTML for a briefing. The version line and the line of what could not
// be read are made here from what was fetched, never by the writer; every link
// is a fetched item's own address.
import { advisoryIds, type Claim, type Verified } from "./verify.js";
import { etLong, etParts, etShort } from "./time.js";
import type { BriefingLogEntry } from "../ledger.js";
import { versionKey } from "./collect.js";
import type { BriefingDef, Item } from "./types.js";

// Telegram refuses more than 4096 characters; the rest is cut at a line.
const LIMIT = 3_900;

export const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const link = (label: string, url: string) => `<a href="${escapeHtml(url).replace(/"/g, "&quot;")}">${escapeHtml(label)}</a>`;

export interface Footer {
  versions: { label: string; value: string; date?: string }[];
  notReached: string[];
}

export function footerLines(footer: Footer): string[] {
  const lines: string[] = [];
  if (footer.versions.length) {
    lines.push(`<b>Latest:</b> ${footer.versions.map((v) => escapeHtml(`${v.label} ${v.value}${v.date ? ` (${etShort(v.date)})` : ""}`)).join(" · ")}`);
  }
  if (footer.notReached.length) lines.push(`<i>Not reached:</i> ${footer.notReached.map(escapeHtml).join("; ")}`);
  return lines;
}

const withLinks = (claim: Claim) => `${escapeHtml(claim.text)} (${claim.links.map((l) => link(l.label, l.url)).join(" · ")})`;

function fit(head: string[], body: string[], footer: string[]): string {
  const rows = [...body];
  const build = () => [...head, ...rows, ...(footer.length ? ["", ...footer] : [])].join("\n");
  while (build().length > LIMIT && rows.length > 0) rows.pop();
  return build();
}

export interface Rendered {
  html: string;
  entry: BriefingLogEntry;
  // What the message says, as plain text with where each claim came from.
  claims: { text: string; from: string[] }[];
}

const entryOf = (lead: string, urls: string[], text: string, footer: Footer): BriefingLogEntry => ({
  lead,
  versions: footer.versions.map((v) => versionKey(v.label, v.value)),
  links: [...new Set(urls)],
  ids: advisoryIds(text),
});

function title(def: BriefingDef, now: Date): string {
  return `<b>${escapeHtml(def.title)} — ${escapeHtml(etLong(etParts(now).date))}</b>`;
}

export function renderBriefing(def: BriefingDef, verified: Verified, since: Date, footer: Footer, now: Date, sourcesOf: (claim: Claim) => string[] = () => []): Rendered {
  const head = [title(def, now)];
  const body: string[] = [];
  const quiet = verified.sections.length === 0;
  const leadText = verified.lead?.text ?? (quiet ? `Quiet — nothing new in ${def.title} since ${etShort(since)}.` : "");
  if (verified.lead) head.push("", withLinks(verified.lead));
  else if (leadText) head.push("", escapeHtml(leadText));
  for (const section of verified.sections) {
    body.push("", `<b>${escapeHtml(section.heading)}</b>`);
    for (const item of section.items) body.push(`• ${withLinks(item)}`);
  }
  const claims = [...(verified.lead ? [verified.lead] : []), ...verified.sections.flatMap((s) => s.items)];
  const text = claims.map((c) => c.text).join("\n");
  const urls = claims.flatMap((c) => c.links.map((l) => l.url));
  const said = leadText && !verified.lead ? [{ text: leadText, from: [] as string[] }] : [];
  return {
    html: fit(head, body, footerLines(footer)),
    entry: entryOf(leadText, urls, text, footer),
    claims: [...said, ...claims.map((claim) => ({ text: claim.text, from: sourcesOf(claim) }))],
  };
}

// What goes out when no write-up can be trusted: the newest dated items as the
// sources gave them.
export function renderList(def: BriefingDef, items: Item[], reason: string, footer: Footer, now: Date): Rendered {
  const dated = items
    .filter((item) => item.date && !item.version)
    .sort((a, b) => b.date!.localeCompare(a.date!))
    .slice(0, 15);
  const head = [title(def, now), "", dated.length ? `I could not write this one up (${escapeHtml(reason)}), so here is what the sources listed:` : `Nothing new turned up in the sources I could read (${escapeHtml(reason)}).`];
  const body = dated.map((item) => `• ${escapeHtml(etShort(item.date!))} — ${link(item.title.length > 90 ? `${item.title.slice(0, 89)}…` : item.title, item.url)} (${escapeHtml(item.source)})`);
  const lead = dated.length ? "The newest items from the sources." : "Nothing new.";
  return {
    html: fit(head, body, footerLines(footer)),
    entry: entryOf(lead, dated.map((i) => i.url), dated.map((i) => i.title).join("\n"), footer),
    claims: dated.map((item) => ({ text: `${etShort(item.date!)}: ${item.title}`, from: [item.source] })),
  };
}
