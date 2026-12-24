import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Ledger } from "../src/ledger.js";
import { stamp } from "../src/chat/context.js";
import { fitAnswer, fitList } from "../src/last30/answer.js";
import { NO_FIT } from "../src/research/fit.js";
import { research } from "../src/research/run.js";
import { said, StandInModel } from "./models.js";
import { briefingWeb } from "../src/briefings/model.js";
import { newBriefing } from "../src/briefings/edit.js";
import { BriefingChat } from "../src/briefings/chat.js";
import { ChangeGate } from "../src/briefings/gate.js";
import { renderLookup } from "../src/briefings/render.js";
import { plan, runDue, type BriefDeps } from "../src/briefings/run.js";
import { spawn } from "node:child_process";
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
// 350 of the 900 searches in 30 days; a run that cannot search sends one line saying why; the reply cites only checked passages.

// 3:00 PM on Friday 2026-12-18 in New York, when the recorded Boston page is current.
const FRIDAY = new Date("2026-12-18T20:00:00.000Z");
const NWS = "https://forecast.weather.gov/MapClick.php?lat=42.36&lon=-71.06";
const NWS_HTML = fixture("research/nws-boston.html");
const spec = parseSpec("anthropic/claude-opus-5.5")!;
const WEATHER = "What is the weather in Boston right now?";
const THIRTY = "What happened with Home Assistant in the last 30 days?";
const youtube = JSON.parse(last30Fixture("last30/youtube-home-assistant.json")) as { search: unknown; videos: unknown };

const chooserFails = { on: false };
const longLead = { text: "" };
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
  // Calls to the news feeds and to YouTube, and the moment the run is at, which a test may move.
  fetched: string[];
  youtubeCalls: string[];
  clock: { at: number };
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
  const fetched: string[] = [];
  const youtubeCalls: string[] = [];
  const clock = { at: FRIDAY.getTime() };
  const reader: World["reader"] = { answer: (evidence) => JSON.stringify({ claims: [{ text: "Boston Logan is Fair at 44°F.", spans: [idOf(evidence, "44°F"), idOf(evidence, "Last update")] }], conflicts: [] }) };
  const model = new StandInModel({
    reply: async ({ prompt: sent }) => {
      const system = JSON.stringify(sent[0]);
      const text = said(sent.at(-1)!);
      if (system.includes("numbered passages")) {
        readers.push(text);
        return says(reader.answer(text));
      }
      if (system.includes("Decide whether a public web page")) {
        chooser.push(text);
        // Time passes while the chooser answers.
        clock.at += 60_000;
        if (chooserFails.on) throw new Error("the chooser is down");
        return says(JSON.stringify({ look: true, words: "Boston weather" }));
      }
      if (system.includes("name Reddit communities")) return says('{"subreddits": ["homeassistant"]}');
      if (system.includes("summarize what happened")) {
        const number = /^\[(\d+)\] .*Critical security update in Home Assistant 2026\.12\.2/m.exec(text)![1];
        return says(JSON.stringify({ lead: { text: `Home Assistant 2026.12.2, a critical security update, came out in December. ${longLead.text}`, cites: [Number(number)] }, claims: [] }));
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
      youtubeCalls.push(url);
      const path = new URL(url).pathname;
      return (path.endsWith("/search") ? youtube.search : path.endsWith("/videos") ? youtube.videos : { items: [] }) as T;
    },
  };
  const feed = (async (input: string | URL | Request) => (fetched.push(String(input)), new Response(String(input).startsWith("https://news.google.com/") ? last30Fixture("last30/google-news-home-assistant.xml") : last30Fixture("last30/bing-news-home-assistant.xml")))) as typeof fetch;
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
    now: () => clock.at,
  });
  const deps: BriefDeps = { ledger: store, chat, ownerId: OWNER, read: { fetch, page: undefined }, writer: { write: async (text) => (written.push(text), "Unchecked words from memory.") }, web, now: () => new Date(clock.at) };
  chooserFails.on = false;
  return { store, chat, deps, searched, opened, chooser, readers, written, engine, fetched, youtubeCalls, clock, reader };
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

test("routines stop at their share of the 900 searches in 30 days while the month has room, and a full month stops them too", () => {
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
  // The routines' share of the 900.
  const share = RESEARCH_LIMITS.routineSearchesPerWindow;
  for (let n = 0; n < share; n++) assert.equal(w.store.reserveRoutineSearch(FRIDAY.getTime() - 1000, RESEARCH_LIMITS.searchesPerWindow, share, WINDOW), true);
  await runIt(w);
  assert.equal(w.chat.sent.length, 1);
  assert.match(w.chat.sent[0]!.text, new RegExp(`routines have used their ${RESEARCH_LIMITS.routineSearchesPerWindow} searches`));
  assert.deepEqual([w.searched, w.chooser, w.opened], [[], [], []]);
  assert.equal(w.store.routineSearchesUsed(FRIDAY.getTime(), WINDOW), share);
});

test("a routine's lookup makes two searches and opens at most eight pages, and the ledger counts exactly those searches", async () => {
  const w = world();
  const unread = Array.from({ length: 12 }, (_, i) => ({ url: `https://example.org/${i}` }));
  const original = w.deps.web!.lookup!;
  w.deps.web!.lookup = { ...original, search: async (query) => (w.searched.push(query), unread), page: async (url) => (w.opened.push(url), { url, body: "<html><head><title>x</title></head><body><p>Nothing here.</p></body></html>", contentType: "text/html", status: 200 }) };
  w.reader.answer = () => JSON.stringify({ claims: [], conflicts: [] });
  await runIt(w);
  assert.equal(w.searched.length, 2);
  assert.ok(w.opened.length >= 1 && w.opened.length <= 8, `${w.opened.length} pages`);
  assert.equal(w.store.routineSearchesUsed(FRIDAY.getTime(), WINDOW), 2);
  assert.equal(w.store.searchesUsed(FRIDAY.getTime(), WINDOW), 2);
});

test("a lookup that was refused or found nothing is recorded as not checked, and promises no retry date", async () => {
  const w = world();
  w.store.reserveSearch(FRIDAY.getTime() - 29 * 86_400_000, 900, WINDOW);
  // Another run takes the last routine search between the check and the reservation.
  w.store.reserveRoutineSearch = () => false;
  await runIt(w);
  assert.equal(w.chat.sent.length, 1);
  assert.match(w.chat.sent[0]!.text, /did not look that up/);
  assert.doesNotMatch(w.chat.sent[0]!.text, /next one is free/);
  const held = w.store.snapshots(OWNER, "", "2026-12-01T00:00:00Z");
  assert.equal(held.length, 1);
  assert.doesNotMatch(held[0]!.note ?? "", /checked against/);
  assert.match(held[0]!.note ?? "", /^not looked up/);

  const good = world();
  await runIt(good);
  assert.match(good.store.snapshots(OWNER, "", "2026-12-01T00:00:00Z")[0]!.note ?? "", /every statement checked/);
});

test("an answer whose first statement alone is longer than one Telegram message sends one short notice, never a cut statement", async () => {
  // Decision of the captain on the multipart card: the first message is a complete reply, so no later part exists to fail.
  const w = world({}, THIRTY);
  longLead.text = "Home Assistant keeps shipping careful fixes for the people who run it at home. ".repeat(70);
  await runIt(w);
  longLead.text = "";
  assert.equal(w.chat.sent.length, 1);
  const message = w.chat.sent[0]!;
  assert.match(message.text, /^Weather — [^\n]+\n\nThe checked answer was too long to send in one message, so I sent none of it\.$/);
  assert.doesNotMatch(message.text, /…|keeps shipping/);
  assert.match(w.store.snapshots(OWNER, "", "2026-12-01T00:00:00Z")[0]!.note ?? "", /^not looked up/);
  assert.deepEqual(w.store.snapshots(OWNER, "", "2026-12-01T00:00:00Z")[0]!.ids, [message.messageId]);
});

test("a public answer that must fit one message leaves out whole statements from the end with only the sources the kept ones cite, or whole page entries when none is stated, or sends a notice", async () => {
  const ask = async (w: World, room: number | undefined) => {
    const lookup = w.deps.web!.lookup!;
    return research({ ...lookup, reserve: () => ({ ok: true }), now: () => FRIDAY.getTime(), ...(room === undefined ? {} : { room }) }, { text: WEATHER, query: "Boston weather" }, AbortSignal.timeout(5_000));
  };
  const checked = world();
  const base = checked.deps.web!.lookup!;
  const SECOND = "https://site1.example.org/pressure";
  checked.deps.web!.lookup = {
    ...base,
    search: async () => [{ url: NWS }, { url: SECOND }],
    page: async (url) => (url === NWS ? base.page(url, AbortSignal.timeout(1000)) : { url, body: `<html><head><title>Pressure</title></head><body><p>${"The Boston weather station reports a barometric pressure of 30.12 inches today, and the Boston weather is fair. ".repeat(6)}</p></body></html>`, contentType: "text/html", status: 200 }),
  };
  checked.reader.answer = (evidence) =>
    JSON.stringify({
      claims: [
        { text: "Boston Logan is Fair at 44°F.", spans: [idOf(evidence, "44°F"), idOf(evidence, "Last update")] },
        { text: `The harbor station also reads 44°F with ${"clear skies and a light wind over the water ".repeat(8)}`, spans: [idOf(evidence, "44°F"), idOf(evidence, "Last update")] },
        { text: `The airport station reads a pressure of 30.12 inches with ${"high thin cloud over the harbor today ".repeat(8)}`, spans: [idOf(evidence, "30.12"), idOf(evidence, "Last update")] },
      ],
      conflicts: [],
    });
  const whole = (await ask(checked, undefined)).text;
  assert.match(whole, /airport station/);
  const trimmed = await ask(checked, whole.length - 100);
  assert.equal(trimmed.fit, true);
  assert.ok(trimmed.text.length <= whole.length - 100);
  assert.match(trimmed.text, /Boston Logan is Fair at 44°F\. \[1\]/);
  assert.match(trimmed.text, /harbor station/);
  assert.doesNotMatch(trimmed.text, /airport station/);
  assert.match(trimmed.text, /1 more statement was left out to fit one message\./);
  assert.match(trimmed.text, /\[1\] National Weather Service/);
  assert.match(whole, /\[2\] Pressure/);
  assert.doesNotMatch(trimmed.text, /Pressure|\[2\]/);
  assert.deepEqual(await ask(checked, 60).then((out) => [out.fit, out.text]), [false, NO_FIT]);

  // One statement, and a second page it does not cite whose long address alone makes the whole too long: the statement and its own link stay.
  const lone = world();
  const loneBase = lone.deps.web!.lookup!;
  const LONG = `https://site1.example.org/${"p".repeat(900)}`;
  lone.deps.web!.lookup = {
    ...loneBase,
    search: async () => [{ url: NWS }, { url: LONG }],
    page: async (url) => (url === NWS ? loneBase.page(url, AbortSignal.timeout(1000)) : { url, body: "<html><head><title>Other</title></head><body><p>Boston weather page with nothing the answer uses today.</p></body></html>", contentType: "text/html", status: 200 }),
  };
  lone.reader.answer = (evidence) => JSON.stringify({ claims: [{ text: "Boston Logan is Fair at 44°F.", spans: [idOf(evidence, "44°F"), idOf(evidence, "Last update")] }], conflicts: [] });
  const loneWhole = (await ask(lone, undefined)).text;
  assert.match(loneWhole, /\[2\] Other/);
  const loneFit = await ask(lone, loneWhole.length - 400);
  assert.equal(loneFit.fit, true);
  assert.match(loneFit.text, /Boston Logan is Fair at 44°F\. \[1\]/);
  assert.doesNotMatch(loneFit.text, /Other|site1\.example\.org/);

  const metadata = world({ TUBER_SEARCH_EVIDENCE: "metadata" });
  const lookup = metadata.deps.web!.lookup!;
  const urls = [NWS, "https://site1.example.org/forecast", "https://site2.example.org/forecast"];
  metadata.deps.web!.lookup = {
    ...lookup,
    search: async () => urls.map((url) => ({ url })),
    page: async (url) => ({ url, body: `<html><head><title>Boston forecast for ${url.length}</title></head><body><p>${"The forecast for Boston today is fair with light winds and no rain expected. ".repeat(8)}</p></body></html>`, contentType: "text/html", status: 200 }),
  };
  const listed = (await ask(metadata, undefined)).text;
  assert.deepEqual([...listed.matchAll(/^\[(\d+)\] /gm)].map((one) => one[1]), ["1", "2", "3"]);
  const fewer = await ask(metadata, listed.length - 60);
  assert.deepEqual([...fewer.text.matchAll(/^\[(\d+)\] /gm)].map((one) => one[1]), ["1", "2"]);
  assert.match(fewer.text, /1 more page was left out to fit one message\./);
  assert.equal((await ask(metadata, 80)).fit, false);
});

test("a run that began before the owner deleted or edited its routine does not bring back its history or undo the edit", async () => {
  for (const change of ["delete", "edit"] as const) {
    const w = world();
    const original = w.deps.web!.lookup!;
    w.deps.web!.lookup = {
      ...original,
      search: async (query, signal) => {
        if (change === "delete") w.store.deleteBriefing("weather");
        else w.store.saveBriefing({ ...w.store.briefings().find((def) => def.name === "weather")!, title: "Edited" });
        return original.search(query, signal);
      },
    };
    await runIt(w);
    assert.equal(w.chat.sent.length, 1, change);
    const log = w.store.briefingLog("weather", "2026-12-01T00:00:00Z");
    const held = w.store.snapshots(OWNER, "", "2026-12-01T00:00:00Z");
    if (change === "delete") assert.deepEqual([log.length, held.length, w.store.briefings().some((def) => def.name === "weather")], [0, 0, false]);
    else assert.deepEqual([log.length, w.store.briefings().find((def) => def.name === "weather")!.title], [0, "Edited"]);
  }
});

test("a routine the owner deleted, edited or already had sent while an earlier one was running is not started from the stale plan", async () => {
  for (const change of ["delete", "edit", "served"] as const) {
    const w = world();
    const first = w.store.briefings().find((def) => def.name === "weather")!;
    w.store.saveBriefing({ ...first, name: "second", title: "Second" });
    const original = w.deps.web!.lookup!;
    let calls = 0;
    w.deps.web!.lookup = {
      ...original,
      search: async (query, signal) => {
        if (++calls === 1) {
          if (change === "delete") w.store.deleteBriefing("second");
          else if (change === "edit") w.store.saveBriefing({ ...w.store.briefings().find((def) => def.name === "second")!, prompt: "Remind me to bring an umbrella", scope: "Remind me to bring an umbrella" });
          else w.store.setSlot("second", "2026-12-18", "sent", 1, FRIDAY.toISOString());
        }
        return original.search(query, signal);
      },
    };
    const tally = new Tally();
    await runDue(w.deps, plan(w.store, FRIDAY), tally);
    assert.equal(w.chat.sent.length, 1, change);
    assert.deepEqual([calls, w.searched.length, w.written], [1, 1, []], change);
    assert.equal(w.store.slot("weather", "2026-12-18")?.state, "sent", change);
    assert.equal(w.store.slot("second", "2026-12-18")?.state, change === "served" ? "sent" : undefined, change);
    assert.equal(w.store.slot("second", "2026-12-18")?.attempts, change === "served" ? 1 : undefined, change);
  }
});

test("a write for a routine is made only while the routine is the one the run began with, even when another connection replaced it", () => {
  // The bot and the timer are separate processes: the check and the write are one transaction on the shared file.
  const dir = mkdtempSync(join(tmpdir(), "tuber-ledger-"));
  const mine = new Ledger(join(dir, "ledger.db"));
  const theirs = new Ledger(join(dir, "ledger.db"));
  const def = newBriefing({ name: "once", days: [5], time: "15:00", date: "2026-12-18", prompt: "Remind me to bring an umbrella", sources: [], today: "2026-12-17" });
  mine.saveBriefing(def);
  const began = mine.briefings().find((one) => one.name === "once")!;
  let written = 0;
  assert.equal(mine.whileUnchanged(began, () => written++), true);
  // Each of these makes a different save of the routine, even the identical recreation and the edit that is changed back.
  theirs.deleteBriefing("once");
  theirs.saveBriefing({ ...def });
  assert.equal(mine.whileUnchanged(began, () => written++), false);
  theirs.saveBriefing({ ...def, prompt: "Remind me to bring a coat", scope: "Remind me to bring a coat" });
  theirs.saveBriefing({ ...def });
  assert.equal(mine.whileUnchanged(began, () => written++), false);
  theirs.deleteBriefing("once");
  assert.equal(mine.whileUnchanged(began, () => written++), false);
  assert.equal(written, 1);
});

test("a 30-day answer that must fit one message leaves out whole bullets and list entries from the end, and sends a notice when not even the first fits", () => {
  const link = (n: number) => ({ label: `Item ${n}`, url: `https://example.org/item-${n}` });
  const claim = (n: number) => ({ text: `Claim ${n} is stated here. ${"x".repeat(100)}`, links: [link(n)], cites: [n] });
  const reading = { lead: { text: "Home Assistant 2026.12.2 came out.", links: [link(0)], cites: [1] }, claims: [claim(1), claim(2), claim(3)], dropped: 0 };
  const notes = [{ source: "news" as const, state: "read" as const, count: 3 }];
  const whole = fitAnswer("home assistant", reading, notes);
  assert.equal(whole.fit, true);
  const trimmed = fitAnswer("home assistant", reading, notes, whole.text.length - 60);
  assert.equal(trimmed.fit, true);
  assert.match(trimmed.text, /Claim 2 is stated here\.[^\n]*\n {2}Item 2: https:\/\/example\.org\/item-2/);
  assert.doesNotMatch(trimmed.text, /Claim 3|item-3/);
  assert.match(trimmed.text, /1 more statement was left out to fit one message\./);
  assert.deepEqual(fitAnswer("home assistant", reading, notes, 30), { text: NO_FIT, fit: false });

  const found = [1, 2, 3, 4].map((n) => ({ source: "news" as const, title: `Item ${n} ${"y".repeat(100)}`, url: `https://example.org/item-${n}`, date: `2026-12-0${n}T00:00:00Z`, text: "", rank: 1 }));
  const full = fitList("home assistant", found, notes, "Nothing held up.");
  const fewer = fitList("home assistant", found, notes, "Nothing held up.", full.text.length - 150);
  assert.equal(fewer.fit, true);
  assert.match(fewer.text, /item-4\n/);
  assert.doesNotMatch(fewer.text, /item-1\b/);
  assert.match(fewer.text, /\d more items? (?:was|were) left out to fit one message\./);
  assert.deepEqual(fitList("home assistant", found, notes, "Nothing held up.", 40), { text: NO_FIT, fit: false });
});

test("a delivered public lookup whose opened pages overflow the real one-message room keeps its checked statement with its own link in checked mode, and whole page entries in metadata mode, never cut", async () => {
  const urls = Array.from({ length: 8 }, (_, i) => (i === 0 ? NWS : `https://site${i}.example.org/forecast?${"q".repeat(2200)}`));
  const eight = (w: World) => {
    const lookup = w.deps.web!.lookup!;
    w.deps.web!.lookup = {
      ...lookup,
      search: async (query) => (w.searched.push(query), urls.map((url) => ({ url }))),
      page: async (url) => (w.opened.push(url), { url, body: url === NWS ? NWS_HTML : `<html><head><title>Boston forecast</title></head><body><p>${"The forecast for Boston today is fair with light winds and no rain expected. ".repeat(8)}</p></body></html>`, contentType: "text/html", status: 200 }),
    };
  };
  // Checked mode: the statement cites only the first page; the uncited long addresses alone pass the room, and cost it its answer.
  const checked = world();
  eight(checked);
  await runIt(checked);
  assert.equal(checked.chat.sent.length, 1);
  const text = checked.chat.sent[0]!.text;
  assert.ok(text.length <= 4096, String(text.length));
  assert.match(text, /Boston Logan is Fair at 44°F\. \[1\]/);
  assert.match(text, /\[1\] .*forecast\.weather\.gov/);
  assert.doesNotMatch(text, /site1\.example\.org|not enough room/);

  // Metadata mode: every opened page is a link-only entry; whole entries are kept from the front and the rest are counted.
  const metadata = world({ TUBER_SEARCH_EVIDENCE: "metadata" });
  eight(metadata);
  await runIt(metadata);
  assert.equal(metadata.chat.sent.length, 1);
  const listed = metadata.chat.sent[0]!.text;
  assert.ok(listed.length <= 4096, String(listed.length));
  const numbers = [...listed.matchAll(/^\[(\d+)\] /gm)].map((one) => Number(one[1]));
  assert.ok(numbers.length >= 2 && numbers.length < metadata.opened.length, String(numbers));
  assert.deepEqual(numbers, numbers.map((_, at) => at + 1));
  assert.match(listed, new RegExp(`${metadata.opened.length - numbers.length} more pages? (?:was|were) left out to fit one message\\.`));
  assert.equal(metadata.store.slot("weather", "2026-12-18")?.state, "sent");
});

test("a failure to take the routine's service hold is retried like any failed send and is not recorded as a sent failure line", async () => {
  const w = world();
  const original = w.store.holdWeb.bind(w.store);
  let failing = true;
  (w.store as { holdWeb: unknown }).holdWeb = (...args: Parameters<typeof original>) => {
    if (failing) throw new Error("database is locked");
    return original(...args);
  };
  await runIt(w).catch(() => undefined);
  assert.deepEqual([w.chat.sent.length, w.searched], [0, []]);
  assert.notEqual(w.store.slot("weather", "2026-12-18")?.state, "sent");
  failing = false;
  await runIt(w);
  assert.equal(w.chat.sent.length, 1);
  assert.match(w.chat.sent[0]!.text, /\[1\]/);
  assert.equal(w.store.slot("weather", "2026-12-18")?.state, "sent");
});

test("a hold that cannot be let go after the lookup finished does not replace the checked answer, in the public lookup or the 30-day answer", async () => {
  for (const prompt of [WEATHER, THIRTY]) {
    const w = world({}, prompt);
    const release = w.store.releaseWeb.bind(w.store);
    (w.store as { releaseWeb: unknown }).releaseWeb = (...args: Parameters<typeof release>) => {
      if ((args[1] as string) === "routine") throw new Error("database is locked");
      return release(...args);
    };
    await runIt(w);
    assert.equal(w.chat.sent.length, 1, prompt);
    assert.doesNotMatch(w.chat.sent[0]!.text, /failed|database is locked/, prompt);
    assert.equal(w.store.slot("weather", "2026-12-18")?.state, "sent", prompt);
  }
});

test("a one-off routine replaced while its run is in progress is neither marked sent nor switched off by the run it replaced", async () => {
  const w = world();
  w.store.saveBriefing({ ...w.store.briefings().find((def) => def.name === "weather")!, date: "2026-12-18" });
  const original = w.deps.web!.lookup!;
  w.deps.web!.lookup = {
    ...original,
    search: async (query, signal) => {
      w.store.deleteBriefing("weather");
      w.store.saveBriefing(newBriefing({ name: "weather", title: "Weather again", days: [5], time: "15:00", date: "2026-12-18", prompt: "Remind me to bring an umbrella", sources: [], today: "2026-12-18" }));
      return original.search(query, signal);
    },
  };
  await runIt(w);
  assert.equal(w.chat.sent.length, 1);
  const replacement = w.store.briefings().find((def) => def.name === "weather")!;
  assert.equal(replacement.title, "Weather again");
  assert.equal(replacement.enabled, true);
  assert.notEqual(w.store.slot("weather", "2026-12-18")?.state, "sent");
  assert.equal(w.store.briefingLog("weather", "2026-12-01T00:00:00Z").length, 0);
});

test("a one-off routine deleted and saved again unchanged, or edited and changed back, while its run is in progress is not marked sent or switched off by that run; a row saved before revisions still completes", async () => {
  for (const change of ["recreate", "edit-and-back"] as const) {
    const w = world();
    w.store.saveBriefing({ ...w.store.briefings().find((def) => def.name === "weather")!, date: "2026-12-18" });
    const saved = w.store.briefings().find((def) => def.name === "weather")!;
    const original = w.deps.web!.lookup!;
    w.deps.web!.lookup = {
      ...original,
      search: async (query, signal) => {
        if (change === "recreate") w.store.deleteBriefing("weather");
        else w.store.saveBriefing({ ...saved, title: "Weather changed" });
        w.store.saveBriefing({ ...saved });
        return original.search(query, signal);
      },
    };
    await runIt(w);
    assert.notEqual(w.store.slot("weather", "2026-12-18")?.state, "sent", change);
    assert.equal(w.store.briefings().find((def) => def.name === "weather")!.enabled, true, change);
    assert.equal(w.store.briefingLog("weather", "2026-12-01T00:00:00Z").length, 0, change);
  }
  const legacy = world();
  legacy.store.saveBriefing({ ...legacy.store.briefings().find((def) => def.name === "weather")!, date: "2026-12-18" });
  legacy.store.database.prepare("UPDATE briefings SET definition = json_remove(definition, '$.rev') WHERE name = 'weather'").run();
  await runIt(legacy);
  assert.equal(legacy.store.slot("weather", "2026-12-18")?.state, "sent");
  assert.equal(legacy.store.briefings().find((def) => def.name === "weather")!.enabled, false);
});

test("the live clock stamps the search, and the page's retrieval time in the answer is the moment it was opened", async () => {
  const w = world();
  await runIt(w);
  const rows = w.store.database.prepare("SELECT at FROM search_log").all().map((row) => Number(row.at));
  assert.deepEqual(rows, [FRIDAY.getTime() + 60_000]);
  assert.ok(w.chat.sent[0]!.text.includes(`retrieved ${stamp(FRIDAY.getTime() + 60_000)}`), w.chat.sent[0]!.text);
  assert.ok(!w.chat.sent[0]!.text.includes(`retrieved ${stamp(FRIDAY.getTime())}`));
});

test("only what code wrote from the run is kept for later questions: no sentence the model wrote is in the log or the reply index", async () => {
  const w = world();
  await runIt(w);
  const held = w.store.snapshots(OWNER, "", "2026-12-01T00:00:00Z")[0]!;
  assert.ok(held.claims.length > 0);
  assert.ok(held.claims.every((claim) => !/Fair at 44/.test(claim.text)), JSON.stringify(held.claims));
  const lead = w.store.briefingLog("weather", "2026-12-01T00:00:00Z")[0]!.entry.lead;
  assert.doesNotMatch(lead, /Fair at 44/);
});

test("a prompt that says not to open its link is not looked up at all, even when the chooser would search and a result could be that page", async () => {
  const w = world({}, "Look up the opening hours of the Louvre. Do not open https://example.org/guide.");
  w.deps.web!.choose = async () => ({ look: true, words: "Louvre opening hours" });
  await runIt(w);
  assert.deepEqual([w.opened, w.searched], [[], []]);
  assert.match(w.chat.sent[0]!.text, /did not do: the prompt says not to open its link/);
});

test("a link mentioned in a reminder, or one the prompt says not to open, is not opened", async () => {
  for (const prompt of ["Remind me to read https://example.org/long-article this weekend", "Remind me about https://example.org/x but do not open it", "Can you remind me to read https://example.org/guide this weekend?", "What is on my list? Remind me to read https://example.org/guide this weekend", "What time does the Louvre open today? My notes are at https://example.org/guide", "What time does the Louvre open today (my notes are at https://example.org/guide)?", "What does https://example.org/guide say about the Louvre? Do not open it.", "What time does the Louvre open today — unrelated notes: https://example.org/guide?"]) {
    const w = world({}, prompt);
    w.deps.web!.choose = async () => ({ look: false, words: "" });
    await runIt(w);
    assert.deepEqual([w.opened, w.searched], [[], []], prompt);
    assert.equal(w.written.length, 1, prompt);
  }
  const off = world({ TUBER_SEARCH: "", TUBER_BRAVE_API_KEY: "" }, "Remind me to read https://example.org/long-article this weekend");
  await runIt(off);
  assert.equal(off.written.length, 1);
});

test("chat comes first: a routine's web run waits while a question is being looked up, keeps its attempts, and runs when it ends", async () => {
  const w = world();
  const chatHold = w.store.holdWeb("browser", "chat", FRIDAY.getTime(), 3_600_000);
  for (let poll = 0; poll < 5; poll++) await runIt(w).catch(() => undefined);
  assert.deepEqual([w.chat.sent.length, w.searched], [0, []]);
  assert.equal(w.store.slot("weather", "2026-12-18")?.attempts, 0);
  assert.equal(w.store.slot("weather", "2026-12-18")?.state, "trying");
  w.store.releaseWeb("browser", "chat", chatHold.token);
  await runIt(w);
  assert.equal(w.chat.sent.length, 1);
  assert.equal(w.store.slot("weather", "2026-12-18")?.state, "sent");
  // The routine's own hold is let go when it ends, so the next run is not kept waiting.
  assert.ok("token" in w.store.holdWeb("browser", "routine", FRIDAY.getTime(), 1000));
});

test("a question being looked up in the browser does not hold back a 30-day routine, and a 30-day question does not hold back a lookup routine", async () => {
  const thirty = world({}, THIRTY);
  const browserHold = thirty.store.holdWeb("browser", "chat", FRIDAY.getTime(), 3_600_000);
  await runIt(thirty);
  assert.deepEqual([thirty.chat.sent.length, thirty.engine.length], [1, 1]);
  thirty.store.releaseWeb("browser", "chat", browserHold.token);

  const lookup = world();
  const engineHold = lookup.store.holdWeb("engine", "chat", FRIDAY.getTime(), 3_600_000);
  await runIt(lookup);
  assert.deepEqual([lookup.chat.sent.length, lookup.searched], [1, ["Boston weather"]]);
  lookup.store.releaseWeb("engine", "chat", engineHold.token);
  // Each service has its own place: one routine on the engine and another on the browser run together, two on one service do not.
  assert.ok("token" in lookup.store.holdWeb("engine", "routine", FRIDAY.getTime(), 1000));
  assert.ok("token" in lookup.store.holdWeb("browser", "routine", FRIDAY.getTime(), 1000));
  assert.deepEqual(lookup.store.holdWeb("engine", "routine", FRIDAY.getTime() + 1, 1000), { blocker: "routine" });
});

test("a second routine waits for the first, a question typed in chat takes the place, and a hold is let go only by the run that took it", () => {
  const store = ledger();
  const at = FRIDAY.getTime();
  const first = store.holdWeb("browser", "routine", at, 240_000);
  assert.ok("token" in first);
  assert.deepEqual(store.holdWeb("browser", "routine", at + 1, 240_000), { blocker: "routine" });
  store.releaseWeb("browser", "routine", first.token);
  const older = store.holdWeb("browser", "chat", at + 1, 240_000);
  assert.deepEqual(store.holdWeb("browser", "routine", at + 2, 240_000), { blocker: "chat" });
  // A newer question's hold, made while the older one was still ending, is not cleared by the older one's release.
  const newer = store.holdWeb("browser", "chat", at + 2, 240_000);
  store.releaseWeb("browser", "chat", older.token);
  assert.deepEqual(store.holdWeb("browser", "routine", at + 3, 240_000), { blocker: "chat" });
  store.releaseWeb("browser", "chat", newer.token);
  const later = store.holdWeb("browser", "routine", at + 4, 240_000);
  assert.ok("token" in later);
  // A hold whose process died lapses, and its late release does not clear the hold that replaced it.
  const replaced = store.holdWeb("browser", "routine", at + 241_000, 240_000);
  assert.ok("token" in replaced);
  store.releaseWeb("browser", "routine", later.token);
  assert.deepEqual(store.holdWeb("browser", "routine", at + 241_001, 240_000), { blocker: "routine" });
});

test("a run asked for in chat goes on beside the queue, and one that meets a question in progress says so and sends nothing", async () => {
  const jobs: Promise<unknown>[] = [];
  const busy = chatWorld(false, (job) => jobs.push(job));
  busy.w.store.holdWeb("browser", "chat", FRIDAY.getTime(), 3_600_000);
  const said = await busy.routines.run("weather");
  assert.match(said, /Running the Weather routine/);
  await Promise.all(jobs);
  assert.equal(busy.w.chat.sent.length, 1);
  assert.match(busy.w.chat.sent[0]!.text, /not run: a lookup of yours is in progress/);
  assert.deepEqual([busy.w.searched, busy.w.opened], [[], []]);

  const free = chatWorld(false, (job) => jobs.push(job));
  assert.match(await free.routines.run("weather"), /Running the Weather routine/);
  await Promise.all(jobs);
  assert.deepEqual(free.w.searched, ["Boston weather"]);
  assert.match(free.w.chat.sent[0]!.text, /Boston Logan is Fair at 44°F/);

  // Another routine, not a question, is the blocker: the run says so, and the status record shows a wait, not a failure.
  const other = chatWorld(false, (job) => jobs.push(job));
  other.w.store.holdWeb("browser", "routine", FRIDAY.getTime(), 3_600_000);
  await other.routines.run("weather");
  await Promise.all(jobs);
  assert.match(other.w.chat.sent[0]!.text, /another routine's lookup is in progress/);
  assert.doesNotMatch(other.w.chat.sent[0]!.text, /of yours/);
  const recorded = JSON.parse(readFileSync(join(other.statusDir, "briefings.json"), "utf8")) as { last: { outcome: string; error?: string } };
  assert.notEqual(recorded.last.outcome, "failed");
  assert.equal(recorded.last.error, undefined);
});

test("a link in the prompt is opened as a typed link is, with no search and no chooser", async () => {
  const w = world({}, "What does https://forecast.weather.gov/MapClick.php?lat=42.36&lon=-71.06 say about Boston right now?");
  await runIt(w);
  assert.deepEqual(w.opened, [NWS]);
  assert.deepEqual([w.searched, w.chooser], [[], []]);
  assert.equal(w.store.searchesUsed(FRIDAY.getTime(), WINDOW), 0);
  assert.match(w.chat.sent[0]!.text, /44°F/);
});

test("an explicit lookup the run cannot make is said in one line, never answered from memory", async () => {
  const ask = "Look up the opening hours of the Louvre";
  const off = world({ TUBER_SEARCH: "", TUBER_BRAVE_API_KEY: "" }, ask);
  await runIt(off);
  assert.equal(off.chat.sent.length, 1);
  assert.match(off.chat.sent[0]!.text, /did not do: search is not on/);
  assert.deepEqual(off.written, []);

  const spent = world({}, ask);
  for (let n = 0; n < RESEARCH_LIMITS.routineSearchesPerWindow; n++) spent.store.reserveRoutineSearch(FRIDAY.getTime() - 1000, RESEARCH_LIMITS.searchesPerWindow, RESEARCH_LIMITS.routineSearchesPerWindow, WINDOW);
  await runIt(spent);
  assert.match(spent.chat.sent[0]!.text, new RegExp(`did not do: routines have used their ${RESEARCH_LIMITS.routineSearchesPerWindow} searches`));
  assert.deepEqual(spent.written, []);

  const down = world();
  chooserFails.on = true;
  await runIt(down);
  chooserFails.on = false;
  assert.equal(down.chat.sent.length, 1);
  assert.match(down.chat.sent[0]!.text, /did not do: the model could not decide/);
  assert.deepEqual(down.written, []);
});

test("a 30-day prompt runs the engine once and cites only the items it read; without the engine it sends one line", async () => {
  const w = world({}, THIRTY);
  await runIt(w);
  assert.deepEqual(w.engine, [{ topic: "home assistant" }]);
  assert.equal(w.chat.sent.length, 1);
  assert.match(w.chat.sent[0]!.text, /Home Assistant 2026\.12\.2/);
  assert.match(w.chat.sent[0]!.text, /https:\/\/www\.home-assistant\.io\/blog\/2026\/12\/11\/critical-security-update-in-home-assistant-2026-12-2\//);
  assert.deepEqual(w.searched, []);
  assert.equal(w.fetched.length, 2);
  assert.equal(w.youtubeCalls.length > 0, true);

  const private30 = world({}, "What happened with ada@example.com in the last 30 days?");
  await runIt(private30);
  assert.equal(private30.chat.sent.length, 1);
  assert.match(private30.chat.sent[0]!.text, /email address/);
  assert.deepEqual([private30.engine, private30.fetched, private30.youtubeCalls], [[], [], []]);

  const none = world({}, THIRTY, false);
  await runIt(none);
  assert.equal(none.chat.sent.length, 1);
  assert.match(none.chat.sent[0]!.text, /30-day engine is not installed/);
  assert.deepEqual([none.engine, none.fetched, none.youtubeCalls], [[], [], []]);

  const trial = world({ TUBER_TRIAL: "on" }, THIRTY);
  await runIt(trial);
  assert.match(trial.chat.sent[0]!.text, /a paid trial is on/);
  assert.deepEqual([trial.engine, trial.fetched, trial.youtubeCalls], [[], [], []]);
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

// What reaches the web: only a source-less routine, and only through the owner's own typed yes.
function chatWorld(sources: boolean, background?: (job: Promise<unknown>) => void) {
  const w = world();
  const statusDir = mkdtempSync(join(tmpdir(), "tuber-status-"));
  if (sources) w.store.saveBriefing({ ...w.store.briefings()[0]!, name: "feed", title: "Feed", sources: [{ id: "f", label: "Feed", kind: "feed", url: "https://feeds.example.org/rust.xml", official: true }] });
  const gate = new ChangeGate(w.store, () => FRIDAY.getTime());
  const routines = new BriefingChat({
    ledger: w.store,
    chat: w.chat,
    ownerId: OWNER,
    statusDir,
    read: { fetch: async () => new Response("<rss><channel></channel></rss>"), page: undefined },
    writer: () => w.deps.writer,
    web: () => w.deps.web!,
    ...(background ? { background } : {}),
    fetch,
    now: () => FRIDAY,
    gate,
    scope: () => "",
  });
  return { w, gate, routines, statusDir };
}

test("a routine run from chat reaches the web only after the owner's typed yes, and a forwarded run or yes reaches nothing", async () => {
  const forwarded = chatWorld(false);
  await assert.rejects(forwarded.routines.runRoutine({ name: "weather" }, false), /yourself|typed/i);

  const asked = chatWorld(false);
  const question = await asked.routines.runRoutine({ name: "weather" }, true);
  assert.match(question, /web lookup/);
  asked.gate.asked(10);
  assert.match((await asked.gate.answer("yes", 11, false))!, /forwarded or inline-bot yes does not count/);
  assert.deepEqual([asked.w.searched, asked.w.chooser, asked.w.chat.sent], [[], [], []]);

  const typed = chatWorld(false);
  await typed.routines.runRoutine({ name: "weather" }, true);
  typed.gate.asked(10);
  await typed.gate.answer("yes", 11, true);
  assert.deepEqual(typed.w.searched, ["Boston weather"]);
  assert.equal(typed.w.chat.sent.length, 1);
});

test("a routine with saved sources reads only its sources: no chooser, no search, no engine", async () => {
  const { w, routines, gate } = chatWorld(true);
  await routines.runRoutine({ name: "feed" }, true);
  gate.asked(10);
  await gate.answer("yes", 11, true);
  assert.deepEqual([w.chooser, w.searched, w.engine, w.opened], [[], [], [], []]);
});

test("a ledger opened at once by several processes, each seeing the old search log, ends with one routine column and no failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-race-"));
  const old = new DatabaseSync(join(dir, "ledger.sqlite"));
  // WAL is already set, as in a running install: switching a file's journal mode is a separate, older race that is not under test.
  old.exec("PRAGMA journal_mode = WAL; CREATE TABLE search_log (at INTEGER NOT NULL)");
  old.close();
  const script = `import { Ledger } from ${JSON.stringify(new URL("../src/ledger.js", import.meta.url).href)}; Ledger.open(process.argv[1]).close();`;
  const codes = await Promise.all(Array.from({ length: 12 }, () => new Promise<number | null>((resolve) => spawn(process.execPath, ["--input-type=module", "-e", script, dir], { stdio: "ignore" }).on("exit", resolve))));
  assert.deepEqual(codes, Array(12).fill(0));
  const again = Ledger.open(dir);
  assert.equal(again.routineSearchesUsed(FRIDAY.getTime(), WINDOW), 0);
  again.close();
});

test("a lookup's words are kept whole however long: the sources at the end and every link stay", () => {
  const body = Array.from({ length: 40 }, (_, i) => `Statement ${i} about Boston weather with a figure of ${i} degrees. [1]`).join("\n\n");
  const text = `${body}\n\nSources:\n[1] Boston (weather.gov; published 2026-12-18)\n${NWS}`;
  const out = renderLookup(newBriefing({ name: "w", days: [5], time: "15:00", prompt: WEATHER, sources: [], today: "2026-12-17" }), text, FRIDAY, ["Public search: \"Boston weather\"", `"Boston" (published 2026-12-18) ${NWS}`], false);
  assert.ok(out.plain.length > 2_000);
  assert.ok(out.plain.endsWith(NWS));
  assert.deepEqual(out.entry.links, [NWS]);
});
