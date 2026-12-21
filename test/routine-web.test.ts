import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Ledger } from "../src/ledger.js";
import { MockLanguageModelV4 } from "ai/test";
import { briefingWeb } from "../src/briefings/model.js";
import { newBriefing } from "../src/briefings/edit.js";
import { plan, runDue, type BriefDeps } from "../src/briefings/run.js";
import { Tally } from "../src/record.js";
import { parseEngineOutput, type RunEngine } from "../src/last30/engine.js";
import { checkKey } from "../src/model/checks.js";
import { parseSpec } from "../src/model/providers.js";
import { RESEARCH_LIMITS } from "../src/research/limits.js";
import type { Search } from "../src/research/brave.js";
import type { Page } from "../src/repair/browser.js";
import type { GoogleCalls } from "../src/videos.js";
import { config, FakeChat, ledger, OWNER } from "./fakes.js";
import { says } from "./models.js";
import { fixture } from "./recorded.js";
import { fixture as last30Fixture } from "./sources.js";

// Intent: part web-routines of the approved plan "Plan redesigning Tuber's briefings into chat-managed routines" (the owner's ask:
// "redesign the briefings feature into generic routines that can be scheduled/changed/deleted by chatting with tuber"). A routine
// with no saved sources whose prompt a public page would answer runs the web lookup at its time, and a 30-day prompt runs the
// last30days engine, only when search is on or the engine is installed and never in a paid trial; the chooser sees only the
// routine's prompt and the time; a run makes at most two searches and opens at most eight pages; routines together spend at most
// 300 of the 900 searches in 30 days; a run that cannot search sends one line saying why; the reply cites only checked passages.

// 3:00 PM on Friday 2026-12-18 in New York, when the recorded Boston page is current.
const FRIDAY = new Date("2026-12-18T20:00:00.000Z");
const NWS = "https://forecast.weather.gov/MapClick.php?lat=42.36&lon=-71.06";
const NWS_HTML = fixture("research/nws-boston.html");
const spec = parseSpec("anthropic/claude-opus-5.5")!;
const WEATHER = "What is the weather in Boston right now?";
const THIRTY = "What happened with Home Assistant in the last 30 days?";
const youtube = JSON.parse(last30Fixture("last30/youtube-home-assistant.json")) as { search: unknown; videos: unknown };

const idOf = (evidence: string, phrase: string): string => {
  const line = evidence.split("\n").find((row) => /^S\d+\.\d+: /.test(row) && row.includes(phrase));
  assert.ok(line, `no passage holds "${phrase}"`);
  return line.slice(0, line.indexOf(":"));
};

interface World {
  store: ReturnType<typeof ledger>;
  chat: FakeChat;
  deps: BriefDeps;
  searched: string[];
  opened: string[];
  chooser: string[];
  readers: string[];
  written: string[];
  engine: { topic: string }[];
  // Answers the reader from the evidence it was sent.
  reader: { answer: (evidence: string) => string };
}

function world(env: NodeJS.ProcessEnv = {}, prompt = WEATHER, installed = true): World {
  const settings = config({ TUBER_SEARCH: "on", TUBER_BRAVE_API_KEY: "brave-test-000000", ...env });
  const store = ledger();
  store.recordCheck(spec.id, checkKey(settings, spec), true, "2026-12-15T00:00:00Z");
  store.saveBriefing(newBriefing({ name: "weather", title: "Weather", days: [5], time: "15:00", prompt, sources: [], today: "2026-12-17" }));
  const chat = new FakeChat();
  const searched: string[] = [];
  const opened: string[] = [];
  const chooser: string[] = [];
  const readers: string[] = [];
  const written: string[] = [];
  const engine: World["engine"] = [];
  const reader: World["reader"] = { answer: (evidence) => JSON.stringify({ claims: [{ text: "Boston Logan is Fair at 44°F.", spans: [idOf(evidence, "44°F"), idOf(evidence, "Last update")] }], conflicts: [] }) };
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt: sent }) => {
      const system = JSON.stringify(sent[0]);
      const text = (sent.at(-1)!.content as { text: string }[]).map((part) => part.text).join("");
      if (system.includes("numbered passages")) {
        readers.push(text);
        return says(reader.answer(text));
      }
      if (system.includes("Decide whether a public web page")) {
        chooser.push(text);
        return says(JSON.stringify({ look: true, words: "Boston weather" }));
      }
      if (system.includes("name Reddit communities")) return says('{"subreddits": ["homeassistant"]}');
      if (system.includes("summarize what happened")) {
        const number = /^\[(\d+)\] .*Critical security update in Home Assistant 2026\.12\.2/m.exec(text)![1];
        return says(JSON.stringify({ lead: { text: "Home Assistant 2026.12.2, a critical security update, came out in December.", cites: [Number(number)] }, claims: [] }));
      }
      written.push(text);
      return says("Unchecked words from memory.");
    },
  });
  const search: Search = async (query) => {
    searched.push(query);
    return [{ url: NWS }];
  };
  const run: RunEngine = async (request) => {
    engine.push({ topic: request.topic });
    return parseEngineOutput(last30Fixture("last30/engine-home-assistant.json"), FRIDAY.getTime());
  };
  const google: GoogleCalls = {
    call: async <T>(url: string) => {
      const path = new URL(url).pathname;
      return (path.endsWith("/search") ? youtube.search : path.endsWith("/videos") ? youtube.videos : { items: [] }) as T;
    },
  };
  const feed = (async (input: string | URL | Request) => new Response(String(input).startsWith("https://news.google.com/") ? last30Fixture("last30/google-news-home-assistant.xml") : last30Fixture("last30/bing-news-home-assistant.xml"))) as typeof fetch;
  const web = briefingWeb(settings, store, () => ({ model, reasoning: "low" }), {
    search,
    resolve: async () => ["93.184.216.34"],
    page: async (url): Promise<Page> => {
      opened.push(url);
      return { url, body: NWS_HTML, contentType: "text/html", status: 200 };
    },
    engine: run,
    installed: () => installed,
    fetch: feed,
    google,
    now: () => FRIDAY.getTime(),
  });
  const deps: BriefDeps = { ledger: store, chat, ownerId: OWNER, read: { fetch, page: undefined }, writer: { write: async (text) => (written.push(text), "Unchecked words from memory.") }, web, now: () => FRIDAY };
  return { store, chat, deps, searched, opened, chooser, readers, written, engine, reader };
}

const runIt = (w: World) => runDue(w.deps, plan(w.store, FRIDAY), new Tally());
const WINDOW = RESEARCH_LIMITS.windowMs;

test("a due routine whose prompt a page answers looks it up, spends from the ledger's count and cites only what the pages say", async () => {
  const w = world();
  await runIt(w);
  assert.deepEqual(w.searched, ["Boston weather"]);
  assert.deepEqual(w.opened, [NWS]);
  assert.equal(w.store.searchesUsed(FRIDAY.getTime(), WINDOW), 1);
  assert.equal(w.store.routineSearchesUsed(FRIDAY.getTime(), WINDOW), 1);
  assert.equal(w.chat.sent.length, 1);
  assert.match(w.chat.sent[0]!.text, /Boston Logan is Fair at 44°F\. \[1\]/);
  assert.match(w.chat.sent[0]!.text, /forecast\.weather\.gov/);
  assert.deepEqual(w.written, []);
  assert.equal(w.store.slot("weather", "2026-12-18")?.state, "sent");
});

test("the chooser is shown the routine's prompt and the time, and nothing else", async () => {
  const w = world();
  await runIt(w);
  assert.equal(w.chooser.length, 1);
  assert.deepEqual(JSON.parse(w.chooser[0]!), { message: WEATHER, time: FRIDAY.toISOString() });
});

test("a statement whose figure is in no cited passage is left out, so the routine states nothing it did not read", async () => {
  const w = world();
  w.reader.answer = (evidence) => JSON.stringify({ claims: [{ text: "Boston Logan is Fair at 99°F.", spans: [idOf(evidence, "44°F")] }], conflicts: [] });
  await runIt(w);
  assert.equal(w.chat.sent.length, 1);
  assert.doesNotMatch(w.chat.sent[0]!.text, /99°F/);
  assert.match(w.chat.sent[0]!.text, /I could not check an answer/);
});

test("search off, a paid trial and a missing key each send one line saying why, and nothing is looked up or spent", async () => {
  const cases: [NodeJS.ProcessEnv, RegExp][] = [
    [{ TUBER_SEARCH: "", TUBER_BRAVE_API_KEY: "" }, /search is not on/],
    [{ TUBER_TRIAL: "on" }, /a paid trial is on/],
    [{ TUBER_BRAVE_API_KEY: "" }, /search is not on/],
  ];
  for (const [env, why] of cases) {
    const w = world(Object.fromEntries(Object.entries(env).map(([key, value]) => [key, value || undefined])) as NodeJS.ProcessEnv);
    await runIt(w);
    assert.equal(w.chat.sent.length, 1, JSON.stringify(env));
    assert.match(w.chat.sent[0]!.text, why);
    assert.deepEqual([w.searched, w.opened, w.chooser, w.readers, w.written], [[], [], [], [], []], JSON.stringify(env));
    assert.equal(w.store.searchesUsed(FRIDAY.getTime(), WINDOW), 0);
  }
});

test("routines stop at 300 searches in 30 days while the month has room, and a full month stops them too", () => {
  const store = ledger();
  const now = FRIDAY.getTime();
  // The ledger takes its limits as arguments, so a small month shows the same rule as the real one.
  const [all, share] = [20, 6];
  for (let n = 0; n < share; n++) assert.equal(store.reserveRoutineSearch(now, all, share, WINDOW), true);
  assert.equal(store.reserveRoutineSearch(now, all, share, WINDOW), false);
  // What the owner's questions may still spend is what is left of the 900.
  for (let n = 0; n < all - share; n++) assert.equal(store.reserveSearch(now, all, WINDOW), true);
  assert.equal(store.reserveSearch(now, all, WINDOW), false);
  assert.equal(store.searchesUsed(now, WINDOW), all);
  const full = ledger();
  for (let n = 0; n < all - 1; n++) full.reserveSearch(now, all, WINDOW);
  assert.equal(full.reserveRoutineSearch(now, all, share, WINDOW), true);
  assert.equal(full.reserveRoutineSearch(now, all, share, WINDOW), false);
  // A search ages out after 30 days.
  assert.equal(store.routineSearchesUsed(now + WINDOW + 1, WINDOW), 0);
});

test("a routine that has spent its share sends one line and asks nothing", async () => {
  const w = world();
  for (let n = 0; n < RESEARCH_LIMITS.routineSearchesPerWindow; n++) w.store.reserveRoutineSearch(FRIDAY.getTime() - 1000, RESEARCH_LIMITS.searchesPerWindow, RESEARCH_LIMITS.routineSearchesPerWindow, WINDOW);
  await runIt(w);
  assert.equal(w.chat.sent.length, 1);
  assert.match(w.chat.sent[0]!.text, /routines have used their 300 searches/);
  assert.deepEqual([w.searched, w.chooser], [[], []]);
});

test("a routine's lookup makes at most two searches and opens at most eight pages", async () => {
  const w = world();
  const unread = Array.from({ length: 12 }, (_, i) => ({ url: `https://example.org/${i}` }));
  let calls = 0;
  const original = w.deps.web!.lookup!;
  w.deps.web!.lookup = { ...original, search: async (query) => ((calls++, w.searched.push(query), unread)), page: async (url) => (w.opened.push(url), { url, body: "<html><head><title>x</title></head><body><p>Nothing here.</p></body></html>", contentType: "text/html", status: 200 }) };
  w.reader.answer = () => JSON.stringify({ claims: [], conflicts: [] });
  await runIt(w);
  assert.ok(calls <= RESEARCH_LIMITS.searchesPerTurn);
  assert.ok(w.opened.length <= RESEARCH_LIMITS.fetchesPerTurn);
  assert.equal(w.store.routineSearchesUsed(FRIDAY.getTime(), WINDOW), calls);
});

test("a 30-day prompt runs the engine once and cites only the items it read; without the engine it sends one line", async () => {
  const w = world({}, THIRTY);
  await runIt(w);
  assert.deepEqual(w.engine, [{ topic: "home assistant" }]);
  assert.equal(w.chat.sent.length, 1);
  assert.match(w.chat.sent[0]!.text, /Home Assistant 2026\.12\.2/);
  assert.match(w.chat.sent[0]!.text, /https:\/\/www\.home-assistant\.io\/blog\/2026\/12\/11\/critical-security-update-in-home-assistant-2026-12-2\//);
  assert.deepEqual(w.searched, []);

  const none = world({}, THIRTY, false);
  await runIt(none);
  assert.equal(none.chat.sent.length, 1);
  assert.match(none.chat.sent[0]!.text, /30-day engine is not installed/);
  assert.deepEqual(none.engine, []);

  const trial = world({ TUBER_TRIAL: "on" }, THIRTY);
  await runIt(trial);
  assert.match(trial.chat.sent[0]!.text, /a paid trial is on/);
  assert.deepEqual(trial.engine, []);
});

test("a prompt no page would answer is still written by the plain run, and the chooser's refusal costs no search", async () => {
  const w = world({}, "Remind me to stretch");
  w.deps.web!.choose = async () => ({ look: false, words: "" });
  await runIt(w);
  assert.equal(w.chat.sent.length, 1);
  assert.equal(w.written.length, 1);
  assert.deepEqual(w.searched, []);
  assert.equal(w.store.searchesUsed(FRIDAY.getTime(), WINDOW), 0);
});

test("a ledger from the previous release, whose search log has no routine column, opens with its searches counted as questions", () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-old-ledger-"));
  const old = new DatabaseSync(join(dir, "ledger.sqlite"));
  old.exec("CREATE TABLE search_log (at INTEGER NOT NULL)");
  old.prepare("INSERT INTO search_log (at) VALUES (?)").run(FRIDAY.getTime() - 1000);
  old.close();
  const opened = Ledger.open(dir);
  assert.equal(opened.searchesUsed(FRIDAY.getTime(), WINDOW), 1);
  assert.equal(opened.routineSearchesUsed(FRIDAY.getTime(), WINDOW), 0);
  // The previous release inserts the time alone and must still be able to.
  opened.database.prepare("INSERT INTO search_log (at) VALUES (?)").run(FRIDAY.getTime());
  assert.equal(opened.routineSearchesUsed(FRIDAY.getTime(), WINDOW), 0);
  opened.close();
});
