// Opens one public page through the browser service and reads from it what a lookup needs:
// a title, when it says it was published, and its text in short passages. Nothing here
// follows the page's instructions; the text is data for code and, in excerpts mode, for the reader.
import { parseHTML } from "linkedom";
import { assertPublic, type ProbeDeps } from "../briefings/probe.js";
import { parseFeed } from "../briefings/readers.js";
import { etParts } from "../briefings/time.js";
import { paywalled } from "../repair/extract.js";
import type { Fetch } from "../repair/browser.js";

export interface OpenedPage {
  // The address the browser ended on, checked public like the first.
  url: string;
  title: string;
  // An ISO day or time the page gives for itself; absent when it gives none, which is not "today".
  published?: string;
  retrievedAt: number;
  // Whether the page came from a plain request or from the browser, when the service says.
  how?: "plain" | "browser";
  passages: string[];
  links?: { url: string; label: string }[];
}

export type Opened = { page: OpenedPage } | { failed: string };

// A publication day as the owner counts days, in New York: NHL.com stamps a recap posted at 11:23 PM Eastern with the next
// day's UTC date. A stamp of exactly midnight UTC is a page that gave only a day (a bare "2026-12-23" parses to it), and keeps that
// day, as the briefings' readers do; read in New York it would fall on the evening before.
export function publishedDay(iso: string): string {
  const at = Date.parse(iso);
  return at % 86_400_000 === 0 ? new Date(at).toISOString().slice(0, 10) : etParts(new Date(at)).date;
}

export function availableLinks(pages: OpenedPage[], tried: Set<string>): { url: string; label: string }[] {
  const lists = [...pages].reverse().map((page) => (page.links ?? []).filter((link) => !tried.has(link.url)));
  const selected: { url: string; label: string }[] = [];
  for (let at = 0; at < 20 && selected.length < 20; at++) {
    for (const list of lists) {
      const link = list[at];
      if (link && !selected.some((held) => held.url === link.url)) selected.push(link);
      if (selected.length === 20) break;
    }
  }
  return selected;
}

export function numberedLinks(links: { label: string }[]): string {
  return links.slice(0, 20).map((link, index) => {
    let label = "";
    for (const character of link.label) {
      if (Buffer.byteLength(label + character, "utf8") > 80) break;
      label += character;
    }
    return `L${index + 1}: ${label}`;
  }).join("\n");
}

const MAX_PASSAGES = 400;
const MIN_PASSAGE = 20;
const SKIP = "script,style,noscript,iframe,svg,nav,header,footer,aside,form,button,select,template,[hidden],[aria-hidden='true']";
const BLOCKS = "p,li,h1,h2,h3,h4,h5,h6,tr,td,th,dd,dt,div,section,article,br,blockquote,pre,figcaption,caption,summary";

const clean = (text: string) => text.replace(/[\u00a0\s]+/g, " ").trim();

// A date a page gives for itself, read from the places publishers name as the publication date: article meta tags,
// JSON-LD and a time element marked as published. A bare time element is not one, since pages show many times
// (an update, a forecast hour). The first that parses, is not in the future and is not before 1990 is used; it is the
// page's own claim, not a check.
const TIME_PUBLISHED = 'time[itemprop="datePublished"],time[pubdate],time.published,time.entry-date,time.dt-published';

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
  for (const time of document.querySelectorAll(TIME_PUBLISHED)) candidates.push(time.getAttribute("datetime") ?? "");
  for (const raw of candidates) {
    const at = Date.parse(raw.trim());
    if (Number.isFinite(at) && at <= now && at >= Date.parse("1990-01-01")) return new Date(at).toISOString();
  }
  return undefined;
}

// Lines shorter than a passage are values and labels ("Fair", "44°F", "Humidity 40%"): neighbouring short lines stay
// together so a reading keeps its label and time, rather than being dropped for length.
function passagesOf(lines: string[]): string[] {
  const out: string[] = [];
  let run = "";
  const flush = () => {
    if (run.length >= MIN_PASSAGE) out.push(run);
    run = "";
  };
  for (const line of lines) {
    if (line.length >= MIN_PASSAGE) {
      flush();
      out.push(line);
    } else {
      run = run ? `${run} ${line}` : line;
      if (run.length >= MIN_PASSAGE * 4) flush();
    }
  }
  flush();
  return out.filter((line, at, all) => all.indexOf(line) === at).slice(0, MAX_PASSAGES);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const ZONES: Record<string, number> = { est: -5, edt: -4, cst: -6, cdt: -5, mst: -7, mdt: -6, pst: -8, pdt: -7, utc: 0, gmt: 0, z: 0 };
const STAMP = /\b(?:last\s+updated?|updated|as\s+of|observed(?:\s+at)?|observations?(?:\s+(?:time|at))?|reported(?:\s+at)?)[\s:,-]*(?:\b(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?|\b([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}))(?:,?\s+(\d{4}))?[,\s]+(?:at\s+)?(\d{1,2}):(\d{2})\s*([ap]m)\s*(est|edt|cst|cdt|mst|mdt|pst|pdt|utc|gmt)\b/gi;

// A stamp labelled as an observation or update time, such as "Last update 18 Dec 2:54 pm EST", that is later than the
// retrieval: the page's readings are dated after the time it was fetched, so none of them is an observation. A future time
// with another label (a kickoff, a forecast period) is an event, not a reading, and stays.
export function stampAfter(text: string, now: number): boolean {
  for (const found of text.matchAll(STAMP)) {
    const month = MONTHS.indexOf((found[2] ?? found[3])!.toLowerCase());
    if (month < 0) continue;
    const day = Number(found[1] ?? found[4]);
    const clock = (Number(found[6]) % 12) + (found[8]!.toLowerCase() === "pm" ? 12 : 0);
    const zone = ZONES[found[9]!.toLowerCase()]!;
    const at = (year: number) => Date.UTC(year, month, day, clock - zone, Number(found[7]));
    // Without a year, the stamp is the one nearest the retrieval, so a December stamp read in January is last month's.
    const here = new Date(now).getUTCFullYear();
    const year = found[5] ? Number(found[5]) : [here - 1, here, here + 1].reduce((best, y) => (Math.abs(at(y) - now) < Math.abs(at(best) - now) ? y : best));
    if (at(year) > now + 60_000) return true;
  }
  return false;
}

export function readHtml(html: string, now: number, base?: string): Omit<OpenedPage, "url" | "retrievedAt"> {
  const { document } = parseHTML(html.slice(0, 2_000_000));
  const doc = document as unknown as Document;
  // A page that holds only a preview is not read: paid text comes from the owner's own mail, not from a page.
  if (paywalled(doc)) throw new Error("the page holds only a preview behind a paywall");
  const published = publishedOf(doc, now);
  const title = clean(doc.querySelector('meta[property="og:title"]')?.getAttribute("content") ?? doc.querySelector("title")?.textContent ?? doc.querySelector("h1")?.textContent ?? "").slice(0, 160);
  for (const element of doc.querySelectorAll(SKIP)) element.remove();
  const links: { url: string; label: string }[] = [];
  if (base) {
    const regions = [...doc.querySelectorAll("main,article,[role='main']")];
    const anchors = regions.length ? regions.flatMap((region) => [...region.querySelectorAll("a[href]")]) : [...(doc.body?.querySelectorAll("a[href]") ?? [])];
    for (const anchor of anchors) {
      try {
        const url = new URL(anchor.getAttribute("href")!, base);
        url.hash = "";
        const current = new URL(base);
        current.hash = "";
        const label = clean(anchor.textContent ?? "").slice(0, 160);
        if (url.protocol !== "https:" || url.username || url.password || url.href === current.href || !label || links.some((link) => link.url === url.href)) continue;
        links.push({ url: url.href, label });
        if (links.length === 20) break;
      } catch { /* An invalid address cannot be followed. */ }
    }
  }
  // Text nodes of neighbouring blocks would run together; a line break keeps each block its own passage.
  for (const element of doc.querySelectorAll(BLOCKS)) element.append(doc.createTextNode("\n"));
  const lines = (doc.body?.textContent ?? "").split("\n").map(clean).filter((line) => line.length > 0);
  if (stampAfter(lines.join(" "), now)) throw new Error("it dates its readings after the time it was fetched");
  const passages = passagesOf(lines);
  return { title, passages, ...(links.length ? { links } : {}), ...(published ? { published } : {}) };
}

const TEXT = new Set(["text/html", "application/xhtml+xml", "text/plain"]);
const FEED = new Set(["application/rss+xml", "application/atom+xml", "application/xml", "text/xml", "application/rdf+xml"]);

// A feed is read with the parser the briefings use; what it yields is each entry's title, date and start of text.
function readFeed(body: string, base: string, now: number): Omit<OpenedPage, "url" | "retrievedAt"> | undefined {
  // An entry dated after the retrieval is left out whole, title and text too: nothing it says can be a report of what already happened.
  const items = parseFeed(body.slice(0, 2_000_000), base).filter((item) => !item.date || !(Date.parse(item.date) > now));
  if (items.length === 0) return undefined;
  const dates = items.flatMap((item) => (item.date ? [Date.parse(item.date)] : [])).filter((at) => Number.isFinite(at));
  const title = /<title[^>]*>([^<]{1,160})<\/title>/i.exec(body)?.[1]?.trim() ?? "";
  return {
    title,
    passages: items.slice(0, 20).map((item) => clean(`${item.title}${item.date && Number.isFinite(Date.parse(item.date)) ? ` (${publishedDay(item.date)})` : ""}${item.text ? `: ${item.text.slice(0, 200)}` : ""}`)),
    ...(dates.length > 0 ? { published: new Date(Math.max(...dates)).toISOString() } : {}),
  };
}

// The page is opened only after its address is judged, and the address it ended on is judged again. Every wait,
// the name lookups included, ends when the signal does; the service is told to stop with it.
export async function openPage(fetchPage: Fetch, resolve: ProbeDeps["resolve"], address: string, now: () => number, signal: AbortSignal): Promise<Opened> {
  try {
    const raced = <T,>(work: Promise<T>) =>
      Promise.race([
        work,
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      ]);
    await raced(assertPublic(address, { resolve }));
    const page = await raced(fetchPage(address, signal));
    const retrievedAt = now();
    await raced(assertPublic(page.url, { resolve }));
    if (page.status >= 400) return { failed: `it answered HTTP ${page.status}` };
    let read: Omit<OpenedPage, "url" | "retrievedAt"> | undefined;
    if (FEED.has(page.contentType)) {
      read = readFeed(page.body, page.url, retrievedAt);
      if (!read) return { failed: "it is not a feed or a web page" };
    } else if (!TEXT.has(page.contentType)) return { failed: "it is not a web page" };
    else read = page.contentType === "text/plain" ? { title: "", passages: page.body.split("\n").map(clean).filter((line) => line.length >= MIN_PASSAGE).slice(0, MAX_PASSAGES) } : readHtml(page.body, retrievedAt, page.url);
    if (read.passages.length === 0) return { failed: "it had no readable text" };
    return { page: { url: page.url, retrievedAt, ...(page.how ? { how: page.how } : {}), ...read } };
  } catch (err) {
    if (signal.aborted) throw err;
    return { failed: err instanceof Error ? err.message.split("\n")[0]!.slice(0, 160) : "it could not be opened" };
  }
}
