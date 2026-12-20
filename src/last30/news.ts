// News headlines for a 30-day question, from two public feeds that Tuber's own code reads: Google News (limited to 30
// days in its query) and Bing News. Each item keeps its headline, date and, where the feed gives one, a short excerpt;
// whole articles are never opened. A feed that stops answering leaves the other, and both failing is "not reached".
import { parseFeed } from "../briefings/readers.js";
import { USER_AGENT } from "../sources/web.js";
import { DAY_MS, LAST30_LIMITS } from "./limits.js";
import type { Found, SourceNote } from "./types.js";

const FEED_MS = 15_000;
const MAX_FEED_CHARS = 2_000_000;

export const googleNewsUrl = (topic: string) => `https://news.google.com/rss/search?${new URLSearchParams({ q: `"${topic}" when:${LAST30_LIMITS.windowDays}d`, hl: "en-US", gl: "US", ceid: "US:en" })}`;
export const bingNewsUrl = (topic: string) => `https://www.bing.com/news/search?${new URLSearchParams({ q: `"${topic}"`, format: "rss" })}`;

// Bing's feed links to its own click counter, which holds the publisher's address in its url parameter.
export function publisherLink(link: string): string | undefined {
  try {
    const url = new URL(link);
    const target = url.hostname.endsWith("bing.com") ? url.searchParams.get("url") : link;
    if (!target) return undefined;
    const direct = new URL(target);
    return direct.protocol === "https:" ? direct.href : undefined;
  } catch {
    return undefined;
  }
}

// "Headline - Publisher" and the same headline from the other feed are one story.
const storyKey = (title: string) => title.replace(/\s+-\s+[^-]{1,60}$/, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

interface Candidate {
  title: string;
  url: string;
  date: number;
  text: string;
  // The publisher's own link, not a feed's redirect.
  publisher: boolean;
}

async function feed(url: string, send: typeof fetch, signal: AbortSignal): Promise<string> {
  const res = await send(url, { headers: { "user-agent": USER_AGENT, accept: "application/rss+xml, application/xml, text/xml" }, signal: AbortSignal.any([signal, AbortSignal.timeout(FEED_MS)]), redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.text()).slice(0, MAX_FEED_CHARS);
}

function candidates(xml: string, base: string, now: number, google: boolean): Candidate[] {
  return parseFeed(xml, base).flatMap((raw) => {
    const date = raw.date ? Date.parse(raw.date) : NaN;
    if (!Number.isFinite(date) || date > now + DAY_MS || date < now - LAST30_LIMITS.windowDays * DAY_MS) return [];
    const url = publisherLink(raw.url);
    if (!url) return [];
    // Google's description is a list of related headlines, not an excerpt of this one.
    return [{ title: raw.title.replace(/\s+/g, " ").trim().slice(0, 200), url, date, text: google ? "" : raw.text.replace(/\s+/g, " ").trim().slice(0, 300), publisher: !google }];
  });
}

export async function readNews(topic: string, now: number, send: typeof fetch, signal: AbortSignal): Promise<{ found: Found[]; note: SourceNote }> {
  const feeds = [
    { url: googleNewsUrl(topic), google: true },
    { url: bingNewsUrl(topic), google: false },
  ];
  const settled = await Promise.allSettled(feeds.map(async (one) => candidates(await feed(one.url, send, signal), one.url, now, one.google)));
  const answered = settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  if (answered.length === 0) {
    const why = settled.map((result) => (result.status === "rejected" ? (result.reason instanceof Error ? result.reason.message : "no answer") : "")).find(Boolean) ?? "no answer";
    return { found: [], note: { source: "news", state: "not-reached", count: 0, why } };
  }
  const byStory = new Map<string, Candidate>();
  for (const one of answered.flat().sort((a, b) => Number(b.publisher) - Number(a.publisher) || b.date - a.date)) {
    const key = storyKey(one.title);
    if (key && !byStory.has(key)) byStory.set(key, one);
  }
  const newest = [...byStory.values()].sort((a, b) => b.date - a.date).slice(0, LAST30_LIMITS.newsItems);
  const found = newest.map((one, rank): Found => ({ source: "news", title: one.title, url: one.url, date: new Date(one.date).toISOString(), text: one.text, rank: -rank }));
  return { found, note: { source: "news", state: found.length > 0 ? "read" : "empty", count: found.length } };
}
