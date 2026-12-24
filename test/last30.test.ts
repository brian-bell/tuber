import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseCommand } from "../src/command.js";
import { last30Topic } from "../src/chat/route.js";
import { GoogleError } from "../src/google.js";
import { check, chooseItems, prepare, renderAnswer, renderList, sourceLine } from "../src/last30/answer.js";
import { engineClient, parseEngineOutput } from "../src/last30/engine.js";
import { LAST30_LIMITS } from "../src/last30/limits.js";
import { communitiesFrom } from "../src/last30/model.js";
import { bingNewsUrl, googleNewsUrl, publisherLink, readNews } from "../src/last30/news.js";
import { lastThirtyDays, type Last30Deps } from "../src/last30/run.js";
import type { Found, SourceNote } from "../src/last30/types.js";
import { readYouTube } from "../src/last30/youtube.js";
import { publicTopic } from "../src/research/query.js";
import type { GoogleCalls } from "../src/videos.js";
import { fixture } from "./sources.js";

// Intent: the approved plan's part "Answer what happened in the last 30 days from Telegram" (the owner's ask:
// "Integrate the last 30 days skill into tuber"): /last30days <topic>, or the same asked in words, is answered with a
// short summary whose every link is an item that code fetched from Reddit (through the engine), Hacker News, GitHub,
// Polymarket, news feeds or YouTube; one tool-free call names Reddit communities from the topic alone, one tool-free call
// writes from numbered items, code checks every figure and date and writes every link, and the dated list goes out when
// nothing passes. Engine, news and YouTube results are the ones recorded on 2026-12-19 and 2026-12-20.

// The recordings were taken late on Dec 19, New York time.
const NOW = Date.parse("2026-12-20T01:00:00.000Z");
const engineFile = (name: string) => fixture(`last30/engine-${name}.json`);
const HOME_ASSISTANT = parseEngineOutput(engineFile("home-assistant"), NOW);
const youtubeFile = JSON.parse(fixture("last30/youtube-home-assistant.json")) as { search: unknown; videos: unknown; comments: Record<string, unknown> };

const feeds = (answers: { google?: string | Error; bing?: string | Error } = {}): { send: typeof fetch; asked: string[] } => {
  const asked: string[] = [];
  const bodies = { google: answers.google ?? fixture("last30/google-news-home-assistant.xml"), bing: answers.bing ?? fixture("last30/bing-news-home-assistant.xml") };
  return {
    asked,
    send: (async (input: string | URL | Request) => {
      const url = String(input);
      asked.push(url);
      const body = url.startsWith("https://news.google.com/") ? bodies.google : url.startsWith("https://www.bing.com/news/") ? bodies.bing : new Error("an address no feed owns");
      if (body instanceof Error) throw body;
      return new Response(body);
    }) as typeof fetch,
  };
};

// YouTube's Data API as it answers for the recorded videos: one search, then statistics, then comments by video.
class FakeApi implements GoogleCalls {
  readonly asked: URL[] = [];
  refuse: GoogleError | undefined;
  noComments = new Set<string>();
  async call<T>(url: string): Promise<T> {
    const address = new URL(url);
    this.asked.push(address);
    if (this.refuse) throw this.refuse;
    if (address.pathname.endsWith("/search")) return youtubeFile.search as T;
    if (address.pathname.endsWith("/videos")) return youtubeFile.videos as T;
    const id = address.searchParams.get("videoId")!;
    if (this.noComments.has(id)) throw new GoogleError(403, "Google answered HTTP 403: comments are disabled");
    return (youtubeFile.comments[id] ?? { items: [] }) as T;
  }
}

test("the command and the plain-words question both give the topic, and a message about the owner is refused", () => {
  assert.deepEqual(parseCommand("/last30days home assistant"), { kind: "last30", text: "home assistant" });
  assert.deepEqual(parseCommand("/last30days"), { kind: "last30", text: "" });
  assert.deepEqual(parseCommand("/last30days@TuberBot   async   rust "), { kind: "last30", text: "async rust" });
  const topic = (text: string) => publicTopic(last30Topic(text) ?? "");
  assert.deepEqual(topic("What happened with async Rust in the last 30 days?"), { query: "async rust" });
  assert.deepEqual(topic("what happened with Home Assistant in the past month?"), { query: "home assistant" });
  assert.deepEqual(topic("What's new with Rust in the last 30 days"), { query: "rust" });
  assert.deepEqual(topic("Tell me about the Boston Celtics over the last thirty days"), { query: "boston celtics" });
  // A question that does not name the period is not this one, and neither is a statement.
  assert.equal(last30Topic("what happened with Home Assistant?"), undefined);
  assert.equal(last30Topic("the last month was busy for me"), undefined);
  assert.equal(last30Topic("what's the weather in Boston?"), undefined);
  assert.equal(last30Topic("what happened in the last 30 days?"), "");
  assert.match((topic("what happened with my startup in the last 30 days?") as { refused: string }).refused, /something about you/);
});

test("a topic is cut to six content words, and one that holds a link, an email address or a key is refused whole", () => {
  assert.deepEqual(publicTopic("the 2026 Boston Celtics season playoffs chances and trades rumors"), { query: "2026 boston celtics season playoffs chances" });
  for (const [text, what] of [
    ["dana@example.com", "an email address"],
    ["https://example.com/private", "a web address"],
    ["sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWx", "something that looks like a key"],
    ["rd_ABC123", "a reading or inbox id"],
  ] as const) {
    const out = publicTopic(`rust ${text}`);
    assert.ok("refused" in out, text);
    assert.ok(out.refused.includes(what), `${text}: ${out.refused}`);
  }
  assert.ok("refused" in publicTopic("the of and"));
});

test("only valid Reddit names the model gives reach the engine, four at most", () => {
  assert.deepEqual(communitiesFrom('Sure: {"subreddits": ["homeassistant", "r/HomeAutomation", "/r/homeassistant", "not a name", "a", "smart_home", "esphome", "extra_one"]}'), ["homeassistant", "HomeAutomation", "smart_home", "esphome"]);
  assert.deepEqual(communitiesFrom('{"subreddits": []}'), []);
  assert.throws(() => communitiesFrom("no json here"), /did not return JSON/);
  assert.throws(() => communitiesFrom('{"subreddits": "homeassistant"}'), /agreed shape/);
});

test("the engine's recorded answer keeps only https items dated inside the 30 days, and says which sources answered", () => {
  const counts = (result: ReturnType<typeof parseEngineOutput>) => Object.fromEntries(result.notes.map((note) => [note.source, `${note.state}:${note.count}`]));
  assert.deepEqual(counts(HOME_ASSISTANT), { reddit: "read:12", hackernews: "read:12", github: "read:10", polymarket: "empty:0" });
  const hn = HOME_ASSISTANT.found.find((one) => one.url === "https://www.home-assistant.io/blog/2026/12/11/critical-security-update-in-home-assistant-2026-12-2/")!;
  assert.equal(hn.title, "Critical security update in Home Assistant 2026.12.2");
  assert.equal(hn.date, "2026-12-12T12:00:00.000Z");
  assert.match(hn.text, /286 points, 182 comments$/);
  const celtics = parseEngineOutput(engineFile("celtics"), NOW);
  assert.equal(counts(celtics).polymarket, "read:3");
  assert.equal(celtics.found.find((one) => one.source === "polymarket")!.url.startsWith("https://polymarket.com/event/"), true);

  const edited = JSON.parse(engineFile("home-assistant")) as { results: Record<string, unknown>[]; schema_version: string };
  edited.results[0]!.url = "http://insecure.example.com/a";
  edited.results[1]!.published_at = "2026-10-01";
  delete edited.results[2]!.published_at;
  edited.results[3]!.source = "tiktok";
  assert.equal(parseEngineOutput(JSON.stringify(edited), NOW).found.length, HOME_ASSISTANT.found.length - 4);
  // A later schema is not read at all.
  assert.throws(() => parseEngineOutput(JSON.stringify({ ...edited, schema_version: "2.0" }), NOW), /schema version/);
  assert.throws(() => parseEngineOutput("Traceback (most recent call last)", NOW), /not JSON/);
});

test("a source the engine could not reach is named with its reason, and one that answered with nothing is not", () => {
  const edited = JSON.parse(engineFile("async-rust")) as { source_status: Record<string, string> };
  edited.source_status.polymarket = "unreachable";
  const notes = parseEngineOutput(JSON.stringify({ ...edited, results: [] }), NOW).notes;
  assert.deepEqual(notes.find((note) => note.source === "polymarket"), { source: "polymarket", state: "not-reached", count: 0, why: "unreachable" });
  assert.equal(notes.find((note) => note.source === "github")!.state, "empty");
});

test("news asks both feeds for the topic, keeps the ten newest stories inside 30 days once each, and links the publisher where the feed gives it", async () => {
  const { send, asked } = feeds();
  const { found, note } = await readNews("home assistant", NOW, send, new AbortController().signal);
  assert.deepEqual(asked, [googleNewsUrl("home assistant"), bingNewsUrl("home assistant")]);
  assert.match(asked[0]!, /q=%22home\+assistant%22\+when%3A30d/);
  assert.equal(found.length, LAST30_LIMITS.newsItems);
  assert.deepEqual(note, { source: "news", state: "read", count: 10 });
  const dates = found.map((one) => Date.parse(one.date));
  assert.deepEqual([...dates].sort((a, b) => b - a), dates);
  for (const one of found) {
    assert.ok(one.url.startsWith("https://"), one.url);
    assert.ok(Date.parse(one.date) >= NOW - 30 * 86_400_000 && Date.parse(one.date) <= NOW, one.date);
    assert.doesNotMatch(one.url, /bing\.com/);
  }
  assert.equal(new Set(found.map((one) => one.title.toLowerCase())).size, found.length);
  // Bing's own click-counter address is replaced by the article it counts.
  assert.equal(publisherLink("http://www.bing.com/news/apiclick.aspx?ref=FexRss&url=https%3a%2f%2fwww.xda-developers.com%2fa%2f&c=1"), "https://www.xda-developers.com/a/");
  assert.equal(publisherLink("http://www.bing.com/news/apiclick.aspx?url=http%3a%2f%2fexample.com%2fa"), undefined);
});

test("news still answers when one feed does not, says so when both fail, and leaves out stories older than the window", async () => {
  const one = await readNews("home assistant", NOW, feeds({ google: new Error("HTTP 503") }).send, new AbortController().signal);
  assert.equal(one.note.state, "read");
  assert.ok(one.found.length > 0 && one.found.length <= 10);
  const none = await readNews("home assistant", NOW, feeds({ google: new Error("HTTP 503"), bing: new Error("HTTP 429") }).send, new AbortController().signal);
  assert.deepEqual(none, { found: [], note: { source: "news", state: "not-reached", count: 0, why: "HTTP 503" } });
  const later = await readNews("home assistant", NOW + 40 * 86_400_000, feeds().send, new AbortController().signal);
  assert.deepEqual(later, { found: [], note: { source: "news", state: "empty", count: 0 } });
});

test("YouTube is one search, one statistics call and comments for the three most viewed, as the signed-in owner", async () => {
  const api = new FakeApi();
  const { found, note } = await readYouTube("home assistant", NOW, api);
  assert.deepEqual(api.asked.map((url) => url.pathname.replace("/youtube/v3/", "")), ["search", "videos", "commentThreads", "commentThreads", "commentThreads"]);
  const search = api.asked[0]!.searchParams;
  assert.equal(search.get("q"), "home assistant");
  assert.equal(search.get("type"), "video");
  assert.equal(search.get("maxResults"), "10");
  assert.equal(search.get("publishedAfter"), "2026-11-20T01:00:00.000Z");
  assert.deepEqual(api.asked.slice(2).map((url) => url.searchParams.get("videoId")), ["LQX_jlc-IbA", "h7uWdRZ4ouc", "jsO_e11mXGA"]);
  assert.deepEqual(note, { source: "youtube", state: "read", count: 10 });
  const top = found[0]!;
  assert.equal(top.title, "The New Era of Home Assistant");
  assert.equal(top.url, "https://www.youtube.com/watch?v=LQX_jlc-IbA");
  assert.match(top.text, /^Channel: Teach Me Smart Life\. 274,611 views\. Top comments: "Finally someone explains/);
  assert.equal(found[1]!.text.includes("Top comments"), false);
});

test("YouTube without a sign-in, with its quota used or with comments off still says what happened and keeps what it has", async () => {
  assert.deepEqual(await readYouTube("home assistant", NOW, undefined), { found: [], note: { source: "youtube", state: "not-reached", count: 0, why: "no Google sign-in" } });
  const spent = new FakeApi();
  spent.refuse = new GoogleError(403, "Google answered HTTP 403: The request cannot be completed because you have exceeded your quota.");
  assert.deepEqual((await readYouTube("home assistant", NOW, spent)).note, { source: "youtube", state: "not-reached", count: 0, why: "its daily quota is used" });
  const quiet = new FakeApi();
  quiet.noComments.add("LQX_jlc-IbA");
  const { found } = await readYouTube("home assistant", NOW, quiet);
  assert.equal(found.length, 10);
  assert.doesNotMatch(found[0]!.text, /Top comments/);
});

const everything = async (): Promise<Found[]> => [...HOME_ASSISTANT.found, ...(await readNews("home assistant", NOW, feeds().send, new AbortController().signal)).found, ...(await readYouTube("home assistant", NOW, new FakeApi())).found];

test("the writer is shown at most 60 items and 32 KiB, each source keeping its own best", async () => {
  const found = await everything();
  const chosen = chooseItems(found);
  assert.equal(found.length, 54);
  assert.equal(chosen.length, 54);
  assert.equal(chosen.filter((one) => one.source === "youtube").length, 10);
  const long: Found[] = Array.from({ length: 200 }, (_, i) => ({ source: i % 2 ? "reddit" : "hackernews", title: `Thread ${i}`, url: `https://example.com/${i}`, date: "2026-12-10T12:00:00.000Z", text: "x".repeat(400), rank: -i }));
  const prepared = prepare("home assistant", [...found, ...long], NOW);
  assert.ok(prepared.items.length <= LAST30_LIMITS.writerItems);
  assert.ok(Buffer.byteLength(prepared.prompt) <= LAST30_LIMITS.writerBytes, `${Buffer.byteLength(prepared.prompt)} bytes`);
  assert.match(prepared.prompt, /^Topic: home assistant\nToday: 2026-12-19 \(America\/New_York\)\nCovers: the last 30 days\n\nItems:\n\[1\] \(Reddit · /);
});

test("a claim stays only when its items hold every figure and date in it, and its links are the cited items' own", async () => {
  const found = await everything();
  const { items } = prepare("home assistant", found, NOW);
  const at = (url: string) => items.findIndex((one) => one.url === url) + 1;
  const blog = at("https://www.home-assistant.io/blog/2026/12/11/critical-security-update-in-home-assistant-2026-12-2/");
  const video = at("https://www.youtube.com/watch?v=LQX_jlc-IbA");
  assert.ok(blog > 0 && video > 0);
  const reading = check(
    {
      lead: { text: "Home Assistant 2026.12.2 is a critical security update.", cites: [blog] },
      claims: [
        { text: "The security update drew 286 points on Hacker News.", cites: [blog] },
        { text: "The security update drew 300 points on Hacker News.", cites: [blog] },
        { text: "Version 2026.12.9 fixes it.", cites: [blog] },
        { text: "It was written about on Dec 12.", cites: [blog] },
        { text: "It was written about on Dec 3.", cites: [blog] },
        { text: "The most watched video has 274,611 views.", cites: [video] },
        { text: "The most watched video has 274,611 views.", cites: [999] },
        { text: "Something nobody cited.", cites: [] },
      ],
    },
    items,
  );
  assert.deepEqual(reading.claims.map((claim) => claim.text), ["The security update drew 286 points on Hacker News.", "It was written about on Dec 12.", "The most watched video has 274,611 views."]);
  assert.equal(reading.lead?.text, "Home Assistant 2026.12.2 is a critical security update.");
  assert.equal(reading.dropped, 5);
  assert.deepEqual(reading.claims[2]!.links, [{ label: "The New Era of Home Assistant", url: "https://www.youtube.com/watch?v=LQX_jlc-IbA" }]);
  const sent = renderAnswer("home assistant", reading, [...HOME_ASSISTANT.notes, { source: "news", state: "read", count: 10 }, { source: "youtube", state: "not-reached", count: 0, why: "no Google sign-in" }]);
  assert.match(sent, /^Last 30 days: home assistant\n\nHome Assistant 2026\.12\.2 is a critical security update\.\nCritical security update in Home Assistant 2026\.12\.2: https:\/\/www\.home-assistant\.io/);
  assert.match(sent, /Read 12 Reddit, 12 Hacker News, 10 GitHub, 10 news items\. Polymarket had nothing\. YouTube was not reached \(no Google sign-in\)\.\n5 statements were left out because the items did not support them\.$/);
});

test("the dated list is the newest items as fetched, with the sources that were not reached", async () => {
  const found = await everything();
  const notes: SourceNote[] = [{ source: "reddit", state: "skipped", count: 0, why: "no community was named for the topic" }, { source: "polymarket", state: "empty", count: 0 }];
  const text = renderList("home assistant", found, notes, "The writer could not be used (it failed).");
  const lines = text.split("\n");
  assert.equal(lines[2], "The writer could not be used (it failed). These are the newest items I found, not summarized:");
  assert.match(lines[4]!, /^Dec 19 · /);
  assert.match(lines[5]!, /^https:\/\//);
  assert.equal(lines.filter((line) => line.startsWith("https://")).length, LAST30_LIMITS.fallbackItems);
  assert.equal(sourceLine(notes), "Nothing was read. Polymarket had nothing. Reddit was left out: no community was named for the topic.");
});

// The pipeline, with the model replaced by a writer that cites what it is shown.
function deps(over: Partial<Last30Deps> & { writer?: (prompt: string) => string; communities?: string | Error } = {}): { deps: Last30Deps; asked: { instructions: string; prompt: string }[]; engine: { topic: string; subreddits: string[] }[]; fetched: string[] } {
  const asked: { instructions: string; prompt: string }[] = [];
  const engine: { topic: string; subreddits: string[] }[] = [];
  const web = feeds();
  const writer =
    over.writer ??
    ((prompt: string) => {
      const number = (title: string) => Number(new RegExp(`^\\[(\\d+)\\] .*${title.replace(/[|+]/g, ".")}`, "m").exec(prompt)![1]);
      return JSON.stringify({
        lead: { text: "Home Assistant 2026.12.2, a critical security update, came out in the middle of December.", cites: [number("Critical security update in Home Assistant 2026.12.2")] },
        claims: [{ text: "The most watched video, with 274,611 views, is about using Claude Code with Home Assistant.", cites: [number("The New Era of Home Assistant")] }],
      });
    });
  return {
    asked,
    engine,
    fetched: web.asked,
    deps: {
      engine: async (request) => {
        engine.push(request);
        return HOME_ASSISTANT;
      },
      ask: async (instructions, prompt) => {
        asked.push({ instructions, prompt });
        if (instructions.includes("name Reddit communities")) {
          if (over.communities instanceof Error) throw over.communities;
          return over.communities ?? '{"subreddits": ["homeassistant", "r/homeautomation"]}';
        }
        return writer(prompt);
      },
      fetch: web.send,
      google: new FakeApi(),
      now: () => NOW,
      ...over,
    },
  };
}
const urlsIn = (text: string) => [...text.matchAll(/https?:\/\/\S+/g)].map((match) => match[0]);

test("a 30-day question names communities from the topic alone, reads all sources, and answers with links that were all fetched", async () => {
  const w = deps();
  const out = await lastThirtyDays(w.deps, "Home Assistant", new AbortController().signal);
  assert.deepEqual(w.engine, [{ topic: "home assistant", subreddits: ["homeassistant", "homeautomation"] }]);
  // The community call sees the topic and nothing else; the writer sees numbered items from every source.
  assert.equal(w.asked[0]!.prompt, "Topic: home assistant");
  assert.match(w.asked[1]!.prompt, /\(Reddit · /);
  assert.match(w.asked[1]!.prompt, /\(news · /);
  assert.match(w.asked[1]!.prompt, /\(YouTube · .*\) The New Era of Home Assistant\nChannel: Teach Me Smart Life\. 274,611 views/);
  assert.equal(w.asked.length, 2);
  assert.match(out.text, /^Last 30 days: home assistant\n\nHome Assistant 2026\.12\.2, a critical security update, came out in the middle of December\./);
  const known = new Set((await everything()).map((one) => one.url));
  const links = urlsIn(out.text);
  assert.equal(links.length, 2);
  for (const link of links) assert.ok(known.has(link), link);
  assert.match(out.text, /Read 12 Reddit, 12 Hacker News, 10 GitHub, 10 news, 10 YouTube items\. Polymarket had nothing\.$/);
  assert.match(out.facts[0]!, /^30-day research: "home assistant" \(retrieved Dec 19, 8:00 PM ET\)$/);
  assert.deepEqual(out.facts.slice(1).map((line) => line.replace(/^.*\) /, "")), links);
});

// Intent: the facts a 30-day answer keeps for later questions give each item's publication day in New York, as the writer and the
// dated list are given it. Bing's recorded item "How I use Home Assistant to control my iPhone and Mac with a notification trick" is
// stamped Sun, 13 Dec 2026 03:00:14 GMT, 10:00 PM Eastern on Saturday Dec 12, and was kept as 2026-12-13.
test("a 30-day answer keeps a news item posted late on Saturday evening as Saturday's", async () => {
  const TRICK = "How I use Home Assistant to control my iPhone and Mac with a notification trick";
  const w = deps({
    writer: (prompt) => JSON.stringify({ claims: [{ text: "One article shows Home Assistant controlling an iPhone and a Mac with a notification trick.", cites: [Number(new RegExp(`^\\[(\\d+)\\] .*${TRICK}`, "m").exec(prompt)![1])] }] }),
  });

  const out = await lastThirtyDays(w.deps, "Home Assistant", new AbortController().signal);

  assert.equal(out.answered, true);
  assert.deepEqual(out.facts.slice(1), [`"${TRICK}" (2026-12-12) https://www.msn.com/en-us/technology/hardware-and-devices/how-i-use-home-assistant-to-control-my-iphone-and-mac-with-a-notification-trick/ar-AA2jtwQA`]);
});

test("a topic with an email address is refused, and nothing is asked of a model, an engine, a feed or Google", async () => {
  const w = deps();
  const out = await lastThirtyDays(w.deps, "home assistant for dana@example.com", new AbortController().signal);
  assert.match(out.text, /^Your topic has an email address in it, so I did not send it anywhere\./);
  assert.deepEqual([w.asked, w.engine, w.fetched, (w.deps.google as FakeApi).asked], [[], [], [], []]);
});

test("with no community named, Reddit is left out and the reply says so, and a failed community call does the same", async () => {
  for (const communities of ['{"subreddits": []}', new Error("overloaded")]) {
    const w = deps({ communities });
    const out = await lastThirtyDays(w.deps, "home assistant", new AbortController().signal);
    assert.deepEqual(w.engine, [{ topic: "home assistant", subreddits: [] }]);
    assert.match(out.text, /Reddit was left out: no community /);
  }
});

test("an engine that fails, an unreachable feed and no sign-in leave the other sources answering, each named", async () => {
  const w = deps({
    engine: async () => {
      throw new Error("the engine ran out of time");
    },
    google: undefined,
    writer: (prompt) => {
      const n = Number(/^\[(\d+)\] \(news · /m.exec(prompt)![1]);
      const title = new RegExp(`^\\[${n}\\] \\(news · [^)]*\\) (.*)$`, "m").exec(prompt)![1]!;
      return JSON.stringify({ lead: { text: `News included: ${title}`, cites: [n] }, claims: [] });
    },
  });
  const out = await lastThirtyDays(w.deps, "home assistant", new AbortController().signal);
  assert.match(out.text, /Read 10 news items\. Reddit was not reached \(the engine failed: the engine ran out of time\)\. Hacker News was not reached/);
  assert.match(out.text, /YouTube was not reached \(no Google sign-in\)\. X was not reached \(the engine failed: the engine ran out of time\)\.$/);
});

test("when the writer fails, or nothing it wrote holds up, the newest dated items go out, marked as not summarized", async () => {
  const bad = deps({ writer: () => JSON.stringify({ lead: { text: "Home Assistant 9.9.9 is out.", cites: [1] }, claims: [{ text: "It has 5000 points.", cites: [1] }] }) });
  const first = await lastThirtyDays(bad.deps, "home assistant", new AbortController().signal);
  assert.match(first.text, /Nothing the writer said held up against the items\. These are the newest items I found, not summarized:/);
  assert.equal(urlsIn(first.text).length, LAST30_LIMITS.fallbackItems);
  const broken = deps({
    writer: () => {
      throw new Error("overloaded");
    },
  });
  const second = await lastThirtyDays(broken.deps, "home assistant", new AbortController().signal);
  assert.match(second.text, /The writer could not be used \(overloaded\)\. These are the newest items I found, not summarized:/);
  const garbage = deps({ writer: () => "I would be glad to help." });
  assert.match((await lastThirtyDays(garbage.deps, "home assistant", new AbortController().signal)).text, /did not return JSON/);
});

test("with nothing found in any source the reply says so and calls no writer", async () => {
  const w = deps({
    engine: async () => ({ found: [], notes: [{ source: "hackernews", state: "empty", count: 0 }] }),
    google: undefined,
  });
  w.deps.fetch = feeds({ google: "<rss><channel></channel></rss>", bing: "<rss><channel></channel></rss>" }).send;
  const out = await lastThirtyDays(w.deps, "zzyzx quuxlet", new AbortController().signal);
  assert.match(out.text, /^Last 30 days: zzyzx quuxlet\n\nNothing came back for that topic\. I found no items to list\./);
  assert.equal(w.asked.filter((call) => call.instructions.includes("summarize")).length, 0);
});

test("a stopped question throws and sends nothing", async () => {
  const w = deps();
  const stop = new AbortController();
  w.deps.engine = async (_request, signal) => {
    stop.abort();
    if (signal.aborted) throw signal.reason;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  await assert.rejects(lastThirtyDays(w.deps, "home assistant", stop.signal));
});

// Intent: the approved plan's part "X posts" (spec, part 2): with the owner's xAI key the 30-day answer also cites X
// posts by link and says how many it read; without the key, or when xAI refuses, the other sources still answer and the
// reply says X was not reached. The engine's X answer is the one it gave on 2026-12-19 for "boston celtics" with xAI's
// reply stood in by a local server, since no xAI key was available to record a live one.
const X_POSTS = parseEngineOutput(engineFile("x-celtics"), NOW, ["x"]);

test("the engine's X answer keeps each post by its x.com link and its likes, and the line says how many posts were read", () => {
  assert.deepEqual(X_POSTS.notes, [{ source: "x", state: "read", count: 3 }]);
  assert.deepEqual(X_POSTS.found.map((one) => one.url.replace(/\/status\/\d+$/, "")).sort(), ["https://x.com/celtfan0", "https://x.com/celtfan1", "https://x.com/celtfan2"]);
  assert.match(X_POSTS.found.find((one) => one.url.includes("/celtfan0/"))!.text, /100 likes, 5 reposts, 2 replies, 1 quotes$/);
  assert.equal(sourceLine(X_POSTS.notes), "Read 3 X posts.");
  assert.equal(sourceLine([{ source: "x", state: "read", count: 1 }, { source: "news", state: "read", count: 4 }]), "Read 4 news items. Read 1 X post.");
  // The engine's answer for the other sources never admits an X post.
  assert.equal(parseEngineOutput(engineFile("x-celtics"), NOW).found.length, 0);
});

test("an X search that xAI refused is named as refused, and a source that is only empty is not", () => {
  const edited = JSON.parse(engineFile("x-celtics")) as { source_status: Record<string, string> };
  edited.source_status.x = "auth-failed";
  assert.deepEqual(parseEngineOutput(JSON.stringify({ ...edited, results: [] }), NOW, ["x"]).notes, [{ source: "x", state: "not-reached", count: 0, why: "xAI refused the key" }]);
  edited.source_status.x = "no-results";
  assert.equal(parseEngineOutput(JSON.stringify({ ...edited, results: [] }), NOW, ["x"]).notes[0]!.state, "empty");
});

// The engine's own unit, as the client meets it: one request in, one reply out.
async function askHost(reply: object) {
  const path = join(mkdtempSync(join(tmpdir(), "last30-client-")), "engine.sock");
  const server = createServer((socket) => socket.on("data", () => socket.end(JSON.stringify(reply))));
  await new Promise<void>((done) => server.listen(path, done));
  try {
    return await engineClient(path, () => NOW)({ topic: "boston celtics", subreddits: [] }, new AbortController().signal);
  } finally {
    server.close();
  }
}

test("the client adds the X posts to the other sources, and names X as not reached without a key or after a failed search", async () => {
  const main = engineFile("celtics");
  const withKey = await askHost({ ok: true, output: main, x: { state: "ok", output: engineFile("x-celtics") } });
  assert.equal(withKey.found.filter((one) => one.source === "x").length, 3);
  assert.equal(withKey.found.filter((one) => one.source === "polymarket").length, 3);
  assert.deepEqual(withKey.notes.find((note) => note.source === "x"), { source: "x", state: "read", count: 3 });

  const quiet = async (x: object | undefined) => {
    const result = await askHost({ ok: true, output: main, ...(x ? { x } : {}) });
    assert.equal(result.found.filter((one) => one.source === "x").length, 0);
    assert.equal(result.found.filter((one) => one.source === "polymarket").length, 3);
    return result.notes.find((note) => note.source === "x");
  };
  assert.deepEqual(await quiet({ state: "no-key" }), { source: "x", state: "not-reached", count: 0, why: "no xAI key is set" });
  assert.deepEqual(await quiet(undefined), { source: "x", state: "not-reached", count: 0, why: "no xAI key is set" });
  assert.deepEqual(await quiet({ state: "failed", error: "the engine ran out of time" }), { source: "x", state: "not-reached", count: 0, why: "the search failed: the engine ran out of time" });
  assert.equal((await quiet({ state: "ok", output: "Traceback" }))!.state, "not-reached");
});

test("an answer cites an X post by its link when the search found one, and says X was not reached when it did not", async () => {
  const withX = deps({
    engine: async () => ({ found: [...HOME_ASSISTANT.found, ...X_POSTS.found], notes: [...HOME_ASSISTANT.notes, ...X_POSTS.notes] }),
    writer: (prompt) => {
      const n = Number(/^\[(\d+)\] \(X · .*\) Celtics beat the Knicks/m.exec(prompt)![1]);
      return JSON.stringify({ lead: { text: "People on X said the Celtics beat the Knicks 118-104, with Jayson Tatum scoring 31 points.", cites: [n] }, claims: [] });
    },
  });
  const out = await lastThirtyDays(withX.deps, "home assistant", new AbortController().signal);
  const post = X_POSTS.found.find((one) => one.title.startsWith("Celtics beat the Knicks"))!;
  assert.deepEqual(urlsIn(out.text).filter((link) => link.includes("x.com")), [post.url]);
  assert.match(out.text, /Read 3 X posts\. Polymarket had nothing\.$/);

  const without = deps({ engine: async () => ({ found: HOME_ASSISTANT.found, notes: [...HOME_ASSISTANT.notes, { source: "x", state: "not-reached", count: 0, why: "no xAI key is set" }] }) });
  const plain = await lastThirtyDays(without.deps, "home assistant", new AbortController().signal);
  assert.equal(urlsIn(plain.text).filter((link) => link.includes("x.com")).length, 0);
  assert.match(plain.text, /X was not reached \(no xAI key is set\)\.$/);
});
