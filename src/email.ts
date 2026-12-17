// Reads one Gmail message: its headers, its text as Markdown and the web address
// of the post it carries. Every word of the Markdown comes from the email.
import TurndownService from "turndown";
import type { Message, MessagePart } from "./gmail.js";
import { parseLink } from "./links.js";

export interface MailHeaders {
  id: string;
  from: string;
  fromName: string;
  fromAddress: string;
  subject: string;
  messageId: string;
  listId: string;
  // The web address in List-Post, which Substack and others set to the post itself.
  listPost: string | undefined;
  unsubscribe: boolean;
  beehiivType: string | undefined;
}

// RFC 2047 words, for a header Gmail hands over still encoded.
function decodeWords(value: string): string {
  return value.replace(/(=\?[^?]+\?[bq]\?[^?]*\?=)\s+(?==\?)/gi, "$1").replace(
    /=\?([^?]+)\?([bq])\?([^?]*)\?=/gi,
    (word, charset: string, kind: string, text: string) => {
      const bytes =
        kind.toLowerCase() === "b"
          ? Buffer.from(text, "base64")
          : Buffer.from(
              text.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))),
              "latin1",
            );
      try {
        return new TextDecoder(charset).decode(bytes);
      } catch {
        return word;
      }
    },
  );
}

function header(part: MessagePart | undefined, name: string): string {
  const found = part?.headers?.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
  return found ? decodeWords(found.value).trim() : "";
}

export function mailHeaders(message: Message): MailHeaders {
  const get = (name: string) => header(message.payload, name);
  const from = get("From");
  const angle = /^(.*?)<([^<>]*)>\s*$/.exec(from);
  const listPost = /<(https:\/\/[^<>\s]+)>/.exec(get("List-Post"))?.[1];
  return {
    id: message.id,
    from,
    fromName: (angle?.[1] ?? "").replace(/^\s*"|"\s*$/g, "").trim(),
    fromAddress: (angle?.[2] ?? from).trim().toLowerCase(),
    subject: get("Subject"),
    messageId: get("Message-ID").replace(/^<|>$/g, ""),
    listId: get("List-Id"),
    listPost,
    unsubscribe: get("List-Unsubscribe") !== "",
    beehiivType: get("X-Beehiiv-Type") || undefined,
  };
}

function partText(part: MessagePart): string {
  const charset = /charset="?([^";\s]+)/i.exec(header(part, "Content-Type"))?.[1] ?? "utf-8";
  const bytes = Buffer.from(part.body?.data ?? "", "base64url");
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

// The first part of that type that is the message's own text, not an attachment.
function bodyOf(part: MessagePart | undefined, type: string): string | undefined {
  if (!part) return undefined;
  if (part.mimeType === type && part.body?.data && !/^attachment/i.test(header(part, "Content-Disposition"))) {
    return partText(part);
  }
  for (const child of part.parts ?? []) {
    const found = bodyOf(child, type);
    if (found !== undefined) return found;
  }
  return undefined;
}

interface Element {
  nodeName: string;
  getAttribute(name: string): string | null;
  textContent: string | null;
}

function hidden(node: Element): boolean {
  const style = (node.getAttribute("style") ?? "").replace(/\s+/g, "").toLowerCase();
  return /display:none|visibility:hidden|max-height:0(px)?[;!]|max-height:0(px)?$|mso-hide:all/.test(style);
}

// A tracking pixel, or an icon too small to be a picture of anything.
function tiny(node: Element): boolean {
  return ["width", "height"].some((side) => {
    const size = node.getAttribute(side);
    return size !== null && /^\d+(px)?$/.test(size) && parseInt(size, 10) <= 40;
  });
}

// Substack sends links through its own redirect, which carries the address it
// leads to beside a token naming the subscriber.
function plainHref(href: string): string {
  const packed = /^https:\/\/substack\.com\/redirect\/2\/([A-Za-z0-9_-]+)/.exec(href)?.[1];
  if (!packed) return href;
  try {
    const target = (JSON.parse(Buffer.from(packed, "base64url").toString("utf8")) as { e?: unknown }).e;
    return typeof target === "string" && /^https?:\/\//.test(target) ? target : href;
  } catch {
    return href;
  }
}

// Characters that pad a mail client's preview line and show nothing.
const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;

const LAYOUT = /^(TABLE|TBODY|THEAD|TFOOT|TR|TD|TH|CENTER)$/;

function converter(links: boolean): TurndownService {
  const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
  turndown.remove(["head", "style", "script", "title", "noscript"]);
  turndown.addRule("hidden", { filter: (node) => hidden(node as unknown as Element), replacement: () => "" });
  turndown.addRule("images", {
    filter: "img",
    replacement: (_content, node) => {
      const img = node as unknown as Element;
      const src = img.getAttribute("src") ?? "";
      if (!links || tiny(img) || !/^https?:\/\//i.test(src)) return "";
      const alt = (img.getAttribute("alt") ?? "").replace(/[[\]\n]/g, " ").trim();
      return `![${alt}](${src})`;
    },
  });
  turndown.addRule("links", {
    filter: "a",
    replacement: (content, node) => {
      const text = content.trim();
      const href = plainHref((node as unknown as Element).getAttribute("href") ?? "");
      if (!text) return "";
      if (!links || !/^(https?:|mailto:)/i.test(href)) return text;
      return `[${text.replace(/\s*\n\s*/g, " ")}](${href.replace(/\(/g, "%28").replace(/\)/g, "%29")})`;
    },
  });
  // Email lays itself out with tables, so their cells are read as blocks of text.
  turndown.addRule("tables", {
    filter: (node) => LAYOUT.test(node.nodeName),
    replacement: (content) => (content.trim() ? `\n\n${content.trim()}\n\n` : ""),
  });
  return turndown;
}

function tidy(markdown: string): string {
  return markdown
    .replace(INVISIBLE, "")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+$/gm, "")
    .replace(/^[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// links: false leaves out addresses and pictures, which can outweigh the words.
export function mailMarkdown(message: Message, links = true): string {
  const html = bodyOf(message.payload, "text/html");
  if (html !== undefined) return tidy(converter(links).turndown(html));
  return tidy((bodyOf(message.payload, "text/plain") ?? "").replace(/\r\n/g, "\n"));
}

// What publishing services put where a post stops for readers who do not pay.
const CUT_OFF = [
  /this (post|episode|article|content) is (only )?for (paid|paying|premium) (subscribers|members)/i,
  /keep reading with a \d+-day free trial/i,
  /listen (to this (post|episode) )?with a \d+-day free trial/i,
  /subscribe to .{1,80} to (keep reading|unlock the rest|continue reading)/i,
  /become a paying subscriber .{0,120}to get access to (this post|the rest)/i,
  /upgrade to (paid to )?(keep|continue) reading/i,
];
// The notice follows the last readable line, so only the end is searched: a post
// may quote one of these sentences on its way.
const TAIL = 2_500;

export function cutOff(markdown: string): boolean {
  // Link addresses would push the notice out of the tail.
  const words = markdown.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ");
  return CUT_OFF.some((pattern) => pattern.test(words.slice(-TAIL)));
}

// Services whose "view in browser" link only forwards to the page.
const TRACKERS = /(^|\.)(beehiiv\.com|list-manage\.com|convertkit-mail\d*\.com|kit-mail\d*\.com|substack\.com|hubspotlinks\.com|sendgrid\.net|mjt\.lu)$/i;
const WEB_VERSION = /^\W*(view|read|open)\b.{0,30}\b(in (your |a )?browser|online|on the web)\W*$/i;

function tracker(url: URL): boolean {
  if (url.hostname === "substack.com") return /^\/(redirect|app-link)\b/.test(url.pathname);
  // A publication's own post address on one of these hosts is the address wanted.
  if (/(^|\.)substack\.com$|(^|\.)beehiiv\.com$/i.test(url.hostname)) {
    return url.hostname.startsWith("link.");
  }
  return TRACKERS.test(url.hostname);
}

function browserLink(message: Message): string | undefined {
  const html = bodyOf(message.payload, "text/html");
  if (!html) return undefined;
  for (const match of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(["'])(https:\/\/.*?)\1[^>]*>([\s\S]*?)<\/a>/gi)) {
    const text = match[3]!.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
    if (WEB_VERSION.test(text)) return match[2]!.replace(/&amp;/g, "&");
  }
  return undefined;
}

// Follows a forwarding service to the page, and never requests the page itself.
async function unwrap(address: string, send: typeof fetch): Promise<string | undefined> {
  let url = new URL(address);
  for (let hop = 0; hop < 5 && tracker(url); hop++) {
    let location: string | null;
    try {
      const res = await send(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(15_000) });
      location = res.headers.get("location");
    } catch {
      return undefined;
    }
    if (!location) return undefined;
    url = new URL(location, url);
  }
  return url.protocol === "https:" && !tracker(url) ? url.toString() : undefined;
}

// The post's web address, which names its reading. Mail with none is named by a
// link that opens the message in Gmail, the same every time it is read.
export async function webAddress(message: Message, send: typeof fetch = fetch): Promise<{ url: string; web: boolean }> {
  const headers = mailHeaders(message);
  const found = headers.listPost ?? browserLink(message);
  const address = found ? await unwrap(found, send) : undefined;
  const link = address ? parseLink(address) : null;
  if (link) {
    // Campaign archives name the subscriber in "e", which is no part of the page.
    const clean = new URL(link.submitUrl);
    if (clean.hostname.endsWith("campaign-archive.com")) clean.searchParams.delete("e");
    return { url: clean.toString(), web: true };
  }
  const name = headers.messageId ? `rfc822msgid%3A${encodeURIComponent(headers.messageId)}` : `id%3A${message.id}`;
  return { url: `https://mail.google.com/mail/u/0/#search/${name}`, web: false };
}
