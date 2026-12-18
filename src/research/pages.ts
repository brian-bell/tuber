// Opens one public page through the browser service and reads from it what a lookup needs:
// a title, when it says it was published, and its text in short passages. Nothing here
// follows the page's instructions; the text is data for code and, in excerpts mode, for the reader.
import { parseHTML } from "linkedom";
import { assertPublic, type ProbeDeps } from "../briefings/probe.js";
import type { Fetch } from "../repair/browser.js";

export interface OpenedPage {
  // The address the browser ended on, checked public like the first.
  url: string;
  title: string;
  // An ISO day or time the page gives for itself; absent when it gives none, which is not "today".
  published?: string;
  retrievedAt: number;
  passages: string[];
}

export type Opened = { page: OpenedPage } | { failed: string };

const MAX_PASSAGES = 400;
const MIN_PASSAGE = 20;
const SKIP = "script,style,noscript,iframe,svg,nav,header,footer,aside,form,button,select,template,[hidden],[aria-hidden='true']";
const BLOCKS = "p,li,h1,h2,h3,h4,h5,h6,tr,td,th,dd,dt,div,section,article,br,blockquote,pre,figcaption,caption,summary";

const clean = (text: string) => text.replace(/[\u00a0\s]+/g, " ").trim();

// A date a page gives for itself, read from the places publishers put it. The first that parses, is not in the future and is
// not before 1990 is used; the page's own claim, not a check.
function publishedOf(document: Document, now: number): string | undefined {
  const candidates: string[] = [];
  for (const name of ["article:published_time", "og:article:published_time", "datePublished", "date", "dc.date", "dcterms.created", "pubdate", "publish-date", "parsely-pub-date"]) {
    for (const meta of document.querySelectorAll("meta")) {
      if ((meta.getAttribute("property") ?? meta.getAttribute("name") ?? meta.getAttribute("itemprop") ?? "").toLowerCase() === name) candidates.push(meta.getAttribute("content") ?? "");
    }
  }
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    for (const match of (script.textContent ?? "").matchAll(/"datePublished"\s*:\s*"([^"]+)"/g)) candidates.push(match[1]!);
  }
  for (const time of document.querySelectorAll("time[datetime]")) candidates.push(time.getAttribute("datetime") ?? "");
  for (const raw of candidates) {
    const at = Date.parse(raw.trim());
    if (Number.isFinite(at) && at <= now + 86_400_000 && at >= Date.parse("1990-01-01")) return new Date(at).toISOString();
  }
  return undefined;
}

export function readHtml(html: string, now: number): Omit<OpenedPage, "url" | "retrievedAt"> {
  const { document } = parseHTML(html.slice(0, 2_000_000));
  const doc = document as unknown as Document;
  const published = publishedOf(doc, now);
  const title = clean(doc.querySelector('meta[property="og:title"]')?.getAttribute("content") ?? doc.querySelector("title")?.textContent ?? doc.querySelector("h1")?.textContent ?? "").slice(0, 160);
  for (const element of doc.querySelectorAll(SKIP)) element.remove();
  // Text nodes of neighbouring blocks would run together; a line break keeps each block its own passage.
  for (const element of doc.querySelectorAll(BLOCKS)) element.append(doc.createTextNode("\n"));
  const passages = (doc.body?.textContent ?? "")
    .split("\n")
    .map(clean)
    .filter((line) => line.length >= MIN_PASSAGE)
    .filter((line, at, all) => all.indexOf(line) === at)
    .slice(0, MAX_PASSAGES);
  return { title, passages, ...(published ? { published } : {}) };
}

const TEXT = new Set(["text/html", "application/xhtml+xml", "text/plain"]);

// The page is opened only after its address is judged, and the address it ended on is judged again.
export async function openPage(fetchPage: Fetch, resolve: ProbeDeps["resolve"], address: string, now: number, signal: AbortSignal): Promise<Opened> {
  try {
    await assertPublic(address, { resolve });
    const raced = <T,>(work: Promise<T>) =>
      Promise.race([
        work,
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      ]);
    const page = await raced(fetchPage(address));
    await assertPublic(page.url, { resolve });
    if (page.status >= 400) return { failed: `it answered HTTP ${page.status}` };
    if (!TEXT.has(page.contentType)) return { failed: "it is not a web page" };
    const read = page.contentType === "text/plain" ? { title: "", passages: page.body.split("\n").map(clean).filter((line) => line.length >= MIN_PASSAGE).slice(0, MAX_PASSAGES) } : readHtml(page.body, now);
    if (read.passages.length === 0) return { failed: "it had no readable text" };
    return { page: { url: page.url, retrievedAt: now, ...read } };
  } catch (err) {
    if (signal.aborted) throw err;
    return { failed: err instanceof Error ? err.message.split("\n")[0]!.slice(0, 160) : "it could not be opened" };
  }
}
