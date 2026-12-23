// Telegram HTML for a briefing. The version line and the line of what could not
// be read are made here from what was fetched, never by the writer; every link
// is a fetched item's own address.
import { NO_FIT, ONE_MESSAGE } from "../research/fit.js";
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

// Rows are dropped from the end until the message fits; `kept` says how many stayed,
// so what is remembered of the message is only what was sent.
function fit(head: string[], body: string[], footer: string[]): { html: string; kept: number } {
  const rows = [...body];
  const build = () => [...head, ...rows, ...(footer.length ? ["", ...footer] : [])].join("\n");
  while (build().length > LIMIT && rows.length > 0) rows.pop();
  return { html: build(), kept: rows.length };
}

// What a claim cites, from the items it cited.
export interface Cited {
  source: string;
  title: string;
  date?: string;
}

export interface Rendered {
  html: string;
  entry: BriefingLogEntry;
  // What the message says, as plain text with where each claim came from.
  claims: { text: string; from: string[]; cited?: { title: string; date?: string }[] }[];
}

const entryOf = (lead: string, urls: string[], text: string, footer: Footer, titles: string[] = []): BriefingLogEntry => ({
  lead,
  versions: footer.versions.map((v) => versionKey(v.label, v.value)),
  links: [...new Set(urls)],
  ids: advisoryIds(text),
  ...(titles.length ? { titles: [...new Set(titles)] } : {}),
});

// The footer's facts as sent, for what is remembered of the message.
const footerClaims = (footer: Footer) => [
  ...footer.versions.map((v) => ({ text: `Latest ${v.label} ${v.value}${v.date ? ` (${etShort(v.date)})` : ""}`, from: [] as string[] })),
  ...(footer.notReached.length ? [{ text: `Not reached: ${footer.notReached.join("; ")}`, from: [] as string[] }] : []),
];

const claimOf = (claim: Claim, citing: (claim: Claim) => Cited[]) => {
  const cited = citing(claim);
  return {
    text: claim.text,
    from: [...new Set(cited.map((c) => c.source))],
    cited: cited.map((c) => ({ title: c.title, ...(c.date ? { date: c.date } : {}) })),
  };
};

function title(def: BriefingDef, now: Date): string {
  return `<b>${escapeHtml(def.title)} — ${escapeHtml(etLong(etParts(now).date))}</b>`;
}

export function renderBriefing(def: BriefingDef, verified: Verified, since: Date, footer: Footer, now: Date, citing: (claim: Claim) => Cited[] = () => []): Rendered {
  const head = [title(def, now)];
  const body: string[] = [];
  // The claim each body row carries, so the rows that were cut take their claims with them.
  const rowClaims: (Claim | undefined)[] = [];
  const quiet = verified.sections.length === 0;
  const leadText = verified.lead?.text ?? (quiet ? `Quiet — nothing new in ${def.title} since ${etShort(since)}.` : "");
  if (verified.lead) head.push("", withLinks(verified.lead));
  else if (leadText) head.push("", escapeHtml(leadText));
  for (const section of verified.sections) {
    if (section.heading) {
      body.push("", `<b>${escapeHtml(section.heading)}</b>`);
      rowClaims.push(undefined, undefined);
    } else {
      body.push("");
      rowClaims.push(undefined);
    }
    for (const item of section.items) {
      body.push(`• ${withLinks(item)}`);
      rowClaims.push(item);
    }
  }
  const fitted = fit(head, body, footerLines(footer));
  const sent = rowClaims.slice(0, fitted.kept).filter((claim): claim is Claim => claim !== undefined);
  const claims = [...(verified.lead ? [verified.lead] : []), ...sent];
  // The log of what was covered keeps what it always did: every verified claim, cut or not.
  const every = [...(verified.lead ? [verified.lead] : []), ...verified.sections.flatMap((s) => s.items)];
  const text = every.map((c) => c.text).join("\n");
  const urls = every.flatMap((c) => c.links.map((l) => l.url));
  const said = leadText && !verified.lead ? [{ text: leadText, from: [] as string[] }] : [];
  return {
    html: fitted.html,
    entry: entryOf(leadText, urls, text, footer, every.flatMap((claim) => citing(claim).map((cited) => cited.title))),
    claims: [...said, ...claims.map((claim) => claimOf(claim, citing)), ...footerClaims(footer)],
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
  const fitted = fit(head, body, footerLines(footer));
  const sent = dated.slice(0, fitted.kept);
  const lead = dated.length ? "The newest items from the sources." : "Nothing new.";
  return {
    html: fitted.html,
    entry: entryOf(lead, dated.map((i) => i.url), dated.map((i) => i.title).join("\n"), footer, dated.map((i) => i.title)),
    claims: [
      ...sent.map((item) => ({ text: `${etShort(item.date!)}: ${item.title}`, from: [item.source], cited: [{ title: item.title, date: item.date! }] })),
      ...footerClaims(footer),
    ],
  };
}

// A routine without sources: the model's own words, with no link and nothing checked against a source.
export function renderPlain(def: BriefingDef, text: string, now: Date): Rendered {
  const paragraphs = text.split(/\n{2,}/).map((part) => part.trim().slice(0, LIMIT - 400)).filter(Boolean);
  const fitted = fit([title(def, now), ""], paragraphs.map((part) => escapeHtml(part)), []);
  const sent = paragraphs.slice(0, Math.max(fitted.kept, 1));
  const first = text.split("\n").find((line) => line.trim())?.trim() ?? "";
  return {
    html: fitted.html,
    entry: entryOf(first, [], "", { versions: [], notReached: [] }),
    claims: sent.map((part) => ({ text: part, from: [] as string[] })),
  };
}

// A web run's words, as plain text, in one message that stands alone: the lookup itself fits whole statements and entries to `room`
// (research/fit.ts), so nothing here cuts or re-reads them. What is kept for later questions is only what code wrote from the run
// (`facts`: query, titles, dates, links); the model's own sentences are never kept, and a one-line refusal, which code wrote, is.
const headOf = (def: BriefingDef, now: Date): string => `${def.title} — ${etLong(etParts(now).date)}`;

// The room a lookup has for its own words under the heading, with a margin for the date reading differently by the time it is sent.
export const roomFor = (def: BriefingDef, now: Date): number => ONE_MESSAGE - headOf(def, now).length - 2 - 16;

export function renderLookup(def: BriefingDef, text: string, now: Date, facts: string[], line: boolean, fit = true): Rendered & { plain: string } {
  const plain = `${headOf(def, now)}\n\n${text}`;
  const kept = line ? [text] : fit ? facts : [NO_FIT];
  return {
    plain,
    html: escapeHtml(plain),
    entry: entryOf(kept[0] ?? "", kept.join("\n").match(/https:\/\/[^\s<>"']+/g) ?? [], kept.join("\n"), { versions: [], notReached: [] }),
    claims: kept.map((part) => ({ text: part, from: [] as string[] })),
  };
}
