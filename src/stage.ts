// Puts one email's post in reading-lite's inbox. The text goes from Gmail to
// reading-lite in this code; no model sees or writes it.
import { cutOff, mailHeaders, mailMarkdown, webAddress } from "./email.js";
import type { Message } from "./gmail.js";
import { parseLink } from "./links.js";
import { isPaywalled } from "./paywalled.js";
import type { ReadingLite } from "./readinglite.js";

export interface StageDeps {
  client: ReadingLite;
  // For the two web requests staging makes: a forwarding link and a post's page.
  send?: typeof fetch;
}

// reading-lite measures the JSON of these three fields: 128,000 bytes, less
// 1,024 it keeps for itself.
export const INBOX_BUDGET = 126_976;
// Its cap on a title, in characters.
const TITLE_LIMIT = 1_000;
export const TRUNCATION_NOTE = "*Cut short by Tuber: the email is longer than the reading-lite inbox holds. The rest is in Gmail.*";

const cost = (source_url: string, title: string, markdown: string) =>
  Buffer.byteLength(JSON.stringify({ source_url, title, markdown }));

// The longest run of whole paragraphs that fits, followed by the note.
function cutToFit(url: string, title: string, markdown: string): string {
  let kept = "";
  for (const paragraph of markdown.split("\n\n")) {
    const next = kept ? `${kept}\n\n${paragraph}` : paragraph;
    if (cost(url, title, `${next}\n\n${TRUNCATION_NOTE}`) > INBOX_BUDGET) {
      // One paragraph can be the whole email, so it is cut within.
      if (!kept) {
        kept = paragraph;
        while (cost(url, title, `${kept}\n\n${TRUNCATION_NOTE}`) > INBOX_BUDGET) kept = kept.slice(0, Math.floor(kept.length * 0.9));
      }
      break;
    }
    kept = next;
  }
  return `${kept}\n\n${TRUNCATION_NOTE}`;
}

export type Staged =
  // The email stops at a paywall, so it is not the post's full text.
  | { kind: "cut-off" }
  | { kind: "empty" }
  | { kind: "staged" | "truncated" | "in-inbox"; itemId: string; title: string }
  | { kind: "exists"; readingId: string; title: string };

// A reading the caller already knows holds the post, and what is wrong with it.
export interface Known {
  url: string;
  state: "failed" | "preview";
}

// reading-lite gives a URL one owner, so a full copy beside a preview reading
// needs an address of its own that still opens the post.
const beside = (url: string) => `${url.split("#")[0]}#from-email`;

export async function stageEmail(deps: StageDeps, message: Message, known?: Known): Promise<Staged> {
  const headers = mailHeaders(message);
  const whole = mailMarkdown(message);
  if (!whole) return { kind: "empty" };
  if (cutOff(whole)) return { kind: "cut-off" };

  const title = (headers.subject || "(no subject)").slice(0, TITLE_LIMIT);
  const address = await webAddress(message, deps.send);
  const variants = address.web ? parseLink(address.url)!.variants : [address.url];

  let target = address.url;
  let spellings = variants;
  if (known) {
    target = known.state === "preview" ? beside(known.url) : known.url;
    spellings = [target];
  } else {
    for (const variant of variants) {
      const readingId = await deps.client.lookup(variant);
      const reading = readingId ? await deps.client.getReading(readingId) : null;
      if (!reading) continue;
      if (reading.status === "failed") {
        target = variant;
        spellings = [variant];
      } else if (address.web && reading.status === "ready" && (await isPaywalled(variant, deps.send))) {
        target = beside(variant);
        spellings = [target];
      } else {
        return { kind: "exists", readingId: reading.id, title: reading.title ?? title };
      }
      break;
    }
  }

  const held = (await deps.client.listInbox()).find((item) => spellings.includes(item.url));
  if (held) return { kind: "in-inbox", itemId: held.id, title: held.title ?? title };

  let markdown = whole;
  let truncated = false;
  if (cost(target, title, markdown) > INBOX_BUDGET) markdown = mailMarkdown(message, false);
  if (cost(target, title, markdown) > INBOX_BUDGET) {
    markdown = cutToFit(target, title, markdown);
    truncated = true;
  }
  const out = await deps.client.importMarkdown(target, markdown, title);
  if (out.existing === true) {
    const reading = (out.reading ?? {}) as { id?: unknown; title?: unknown };
    return { kind: "exists", readingId: String(reading.id), title: typeof reading.title === "string" ? reading.title : title };
  }
  if (typeof out.inbox_item_id !== "string") throw new Error("reading-lite staged nothing and named no reading");
  return { kind: truncated ? "truncated" : "staged", itemId: out.inbox_item_id, title };
}
