// What the chat remembers of a request that Tuber acted on or looked up: titles, versions,
// dates, advisory numbers and links, written by code from what a tool returned. Release-note
// summaries, article text and any question waiting for a yes are never in it.
import { publicReadingUrl } from "../importer.js";

const text = (value: unknown): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 200) : "");
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const field = (value: unknown, name: string): unknown => (value && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined);
const day = (value: unknown): string => text(value).slice(0, 10);

export function versionFacts(rows: unknown): string[] {
  return list(rows).map((row) => `${text(field(row, "label"))} ${text(field(row, "value"))}${day(field(row, "date")) ? ` (${day(field(row, "date"))})` : ""} ${text(field(row, "url"))}`.trim());
}

export function notesFacts(notes: unknown): string[] {
  const date = day(field(notes, "date"));
  return [`${text(field(notes, "label"))} ${text(field(notes, "version"))}: ${text(field(notes, "title"))}${date ? ` (${date})` : ""} ${text(field(notes, "link"))}`.trim()];
}

// An empty lookup is a fact too, so "and for hyper?" has a subject; it says when a source was not reached.
export function advisoryFacts(result: unknown, name = ""): string[] {
  const found = list(field(result, "advisories"));
  if (found.length === 0) {
    const subject = text(name) || "the package";
    const missed = list(field(result, "notReached")).map(text).filter(Boolean);
    const reached = list(field(result, "reached")).map(text).filter(Boolean);
    // Nothing answered is not "none found": the lookup was not done.
    if (reached.length === 0 && missed.length > 0) return [`Advisory lookup for ${subject} could not be done: no source was reached (${missed.join("; ")})`];
    return [`No advisories found for ${subject}${reached.length ? ` in ${reached.join(", ")}` : ""}${missed.length ? `; not reached: ${missed.join("; ")}` : ""}`];
  }
  return found.slice(0, 5).map((entry) => `${list(field(entry, "ids")).map(text).filter(Boolean).join(", ")}: ${text(field(entry, "title"))}${day(field(entry, "date")) ? ` (${day(field(entry, "date"))})` : ""} ${text(field(entry, "link"))}`.trim());
}

// "Saved" only for what was kept: a link that failed, or that waits in the inbox, is not a saved reading.
export function savedFacts(result: { title?: string | undefined; status: string; publicUrl: string }): string[] {
  const kept = result.status !== "failed" && result.status !== "staged";
  return [`${kept ? "Saved" : "Link"}${result.title ? ` "${text(result.title)}"` : ""} (${result.status}) ${result.publicUrl}`];
}

export function inboxFacts(baseUrl: string, items: unknown): string[] {
  return list(items).slice(0, 10).map((item) => `Inbox item "${text(field(item, "title")) || "untitled"}" ${baseUrl}/inbox/${text(field(item, "id"))}`);
}

export function inboxItemFacts(baseUrl: string, id: string, item: unknown): string[] {
  return [`Inbox item "${text(field(item, "title")) || "untitled"}" ${baseUrl}/inbox/${text(id)}`];
}

export function diagnosisFacts(baseUrl: string, id: string, diagnosis: unknown): string[] {
  return [`Reading ${id} import status: ${text(field(diagnosis, "status")) || "unknown"} ${publicReadingUrl(baseUrl, id)}`];
}

export function readingFacts(baseUrl: string, id: string, reading: unknown): string[] {
  return [`Reading${text(field(reading, "title")) ? ` "${text(field(reading, "title"))}"` : ""} (${text(field(reading, "status"))}) ${publicReadingUrl(baseUrl, id)}`];
}

// The line a remembered exchange carries as Tuber's side.
export const FACTS_HEADER = "(Tuber ran a tool for this and recorded only these facts)";
export const factsReply = (facts: string[]): string => `${FACTS_HEADER}\n${facts.slice(0, 8).join("\n")}`.slice(0, 1500);
