// A source's text, gathered by code and ready to stage in reading-lite's inbox.

export interface Document {
  title: string;
  markdown: string;
  // One line for the chat reply, taken from the source's own words or facts.
  gist?: string;
  // What the owner should know about this copy, such as a part that is missing.
  notices: string[];
}

// The source was read and holds no transcript. Every other failure to read one
// may pass, so callers must not treat it as this.
export class NoTranscript extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoTranscript";
  }
}

// reading-lite refuses an item whose JSON spelling of these three fields is over
// its queue budget: 128,000 bytes less a 1,024-byte envelope (its
// src/schemas/api.ts, INBOX_STAGE_BUDGET_BYTES). Newlines and quotes cost two.
export const INBOX_BUDGET_BYTES = 128_000 - 1_024;

export function inboxBytes(sourceUrl: string, title: string | undefined, markdown: string): number {
  return Buffer.byteLength(JSON.stringify({ source_url: sourceUrl, title, markdown }));
}

const CUT_NOTICE = "Cut short to fit reading-lite's 128,000-byte inbox limit";

// Cuts at a line where one is near, and says so at the top and the end: a reader
// must not take a part for the whole.
export function fitToInbox<T extends { title?: string; markdown: string; notices: string[] }>(
  sourceUrl: string,
  document: T,
): T {
  if (inboxBytes(sourceUrl, document.title, document.markdown) <= INBOX_BUDGET_BYTES) return document;
  const characters = [...document.markdown];
  const cut = (length: number) => {
    let body = characters.slice(0, length).join("");
    const line = body.lastIndexOf("\n");
    if (line > body.length - 2_000) body = body.slice(0, line);
    const kept = `${Buffer.byteLength(body).toLocaleString("en-US")} of ${Buffer.byteLength(document.markdown).toLocaleString("en-US")} bytes kept`;
    return `> ${CUT_NOTICE}: ${kept}.\n\n${body.trimEnd()}\n\n> ${CUT_NOTICE}. The rest is missing.\n`;
  };
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (inboxBytes(sourceUrl, document.title, cut(middle)) <= INBOX_BUDGET_BYTES) low = middle;
    else high = middle - 1;
  }
  return { ...document, markdown: cut(low), notices: [...document.notices, `${CUT_NOTICE}.`] };
}

export function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  const characters = [...line];
  return characters.length <= max ? line : `${characters.slice(0, max - 1).join("").trimEnd()}…`;
}

export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours ? `${hours}:${pad(minutes)}:${pad(whole % 60)}` : `${minutes}:${pad(whole % 60)}`;
}
