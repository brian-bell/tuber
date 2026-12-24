import assert from "node:assert/strict";
import { test } from "node:test";
import { Bot } from "../src/bot.js";
import { newBriefing } from "../src/briefings/edit.js";
import { FINDER_OUTPUT_TOKENS, parseWanted } from "../src/briefings/finder.js";
import { parseDigestAddress } from "../src/digest/sources.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { checkKey } from "../src/model/checks.js";
import { parseSpec } from "../src/model/providers.js";
import { FakeCalendar, FakeChat, config, ledger, Library, OWNER } from "./fakes.js";
import { calls, says, StandInModel, type Asked } from "./models.js";
import { fixture } from "./sources.js";

// Intent: the approved plan for describing a routine's calendars, weather and teams in Telegram (TUBE-183, piece describe-digest-sources),
// from the owner's words: "this exchange had issues. it did not seem to parse multiple source urls on one line of text. really the whole
// experience needs to be much more fluid. i shouldn't have to provide sources. i want to describe what i want and have tuber and the model
// determine how to get it." Its terms: a tool-free finder names calendars, one place and teams and code finds each (calendars in the owner's
// Google list, the place through Open-Meteo then the NWS points check, teams in ESPN's lists) and writes every address; one yes question
// lists them by name with no address; removal works by a unique part of a name; a found place replaces the forecast; find_sources adds what is
// missing and removes nothing; a forwarded description proposes nothing. Open-Meteo's and ESPN's answers in test/fixtures/finder were recorded
// from the real services on 2026-12-24 (ESPN's lists cut to the fields code reads); the forecast service's answer is the one recorded for the digest.

const F = (name: string) => fixture(`finder/${name}`);
// 6:15 AM on Thursday 2026-12-24 in New York.
const THURSDAY = Date.parse("2026-12-24T11:15:00.000Z");
const FAMILY_ID = "family17217254744067728012@group.calendar.google.com";
const OWNER_ID = "owner@example.test";

const DESCRIPTION = "Every morning at 6:30 send me a digest with my calendar and the Family calendar, the weather for Cranberry Township PA, and how the Steelers, Penguins, Pirates, Timberwolves and Chelsea did.";
const WANTED = {
  calendars: ["my calendar", "Family"],
  place: { name: "Cranberry Township", state: "PA" },
  teams: [
    { name: "Steelers", league: "nfl" },
    { name: "Penguins", league: "nhl" },
    { name: "Pirates", league: "mlb" },
    { name: "Timberwolves", league: "nba" },
    { name: "Chelsea", league: "soccer" },
  ],
  unread: [],
};

const GEOCODING: Record<string, string> = { "Cranberry Township": F("open-meteo-cranberry.json"), "Cranberry Twp": F("open-meteo-twp.json"), Wexford: F("open-meteo-wexford.json") };
const LISTS: Record<string, string> = {
  "football/nfl": F("espn-football-nfl.json"),
  "basketball/nba": F("espn-basketball-nba.json"),
  "hockey/nhl": F("espn-hockey-nhl.json"),
  "baseball/mlb": F("espn-baseball-mlb.json"),
  "soccer/eng.1": F("espn-soccer-eng.1.json"),
};

function world(finder: (message: string, asked: Asked) => object | string, tools: (prompt: Asked["prompt"]) => [string, object] | undefined) {
  const requested: string[] = [];
  const web: typeof fetch = async (input) => {
    const url = new URL(String(input));
    requested.push(url.toString());
    if (url.host === "geocoding-api.open-meteo.com") return new Response(GEOCODING[url.searchParams.get("name")!] ?? JSON.stringify({}));
    if (url.host === "api.weather.gov" && url.pathname.startsWith("/points/")) return new Response(fixture("digest/nws-points.json"));
    const list = /\/sports\/(.+)\/teams$/.exec(url.pathname);
    if (url.host === "site.api.espn.com" && list) return new Response(LISTS[list[1]!] ?? JSON.stringify({ sports: [{ leagues: [{ teams: [] }] }] }));
    return new Response("not found", { status: 404 });
  };
  const finderAsked: Asked[] = [];
  const model = new StandInModel({
    reply: (asked) => {
      const system = JSON.stringify(asked.prompt[0]);
      if (system.includes("name what they ask a morning digest to read")) {
        finderAsked.push(asked);
        const { message } = JSON.parse(String(asked.prompt.at(-1)!.content)) as { message: string };
        const answer = finder(message, asked);
        return says(typeof answer === "string" ? answer : JSON.stringify(answer));
      }
      if (asked.prompt.at(-1)!.role === "toolResult") return says("Done.");
      const call = tools(asked.prompt);
      return call ? calls(call[0], call[1]) : says("");
    },
  });
  const google = new FakeCalendar();
  google.hold(OWNER_ID, OWNER_ID, [], true);
  google.hold(FAMILY_ID, "Family");
  google.hold("holidays@group.v.calendar.google.com", "Holidays in United States");
  const chat = new FakeChat();
  const store = ledger();
  const settings = config();
  store.recordCheck("anthropic/claude-opus-5.5", checkKey(settings, parseSpec("anthropic/claude-opus-5.5")!), true, "2026-12-15T00:00:00Z");
  const library = new Library();
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate: new DeleteGate(library, store, settings.readingLiteUrl),
    ledger: store,
    ownerId: OWNER,
    modelFor: () => ({ model, reasoning: "low" }),
    web: { fetch: web, resolve: async () => ["93.184.216.34"] },
    last30: { google },
    now: () => THURSDAY,
  });
  const say = async (text: string) => {
    await bot.handle(chat.says(text));
    return chat.texts.at(-1)!;
  };
  const forwarded = async (text: string) => {
    const update = chat.says(text);
    update.message!.forward_origin = { type: "user" };
    await bot.handle(update);
    return chat.texts.at(-1)!;
  };
  return { say, forwarded, store, requested, finderAsked, google, chat };
}

const addMorning = (extra: object = {}): [string, object] => ["propose_routine_change", { action: "add_routine", name: "morning", title: "Morning digest", days: ["daily"], time: "6:30am", prompt: "Give me a short, conversational morning digest for today.", reads: "my calendar and Family, the weather for Cranberry Township PA and five teams", ...extra }];

// A morning routine as the owner saved it before: the two calendars, the forecast and five teams, set up through the finder.
async function morning(w: ReturnType<typeof world>) {
  await w.say(DESCRIPTION);
  await w.say("yes");
  return w.store.briefings().find((def) => def.name === "morning")!;
}

test("the owner's digest words give one question naming the calendars, the place and the five teams by name, with no address, and a yes saves eight sources", async () => {
  const w = world(() => WANTED, () => addMorning());
  const question = await w.say(DESCRIPTION);
  assert.match(question, /^Add a Morning digest routine\?/);
  assert.match(question, /^Calendars: your own calendar, Family$/m);
  assert.match(question, /^Weather: Cranberry Township, Butler County, Pennsylvania$/m);
  assert.match(question, /^Teams: Pittsburgh Steelers \(NFL\), Pittsburgh Penguins \(NHL\), Pittsburgh Pirates \(MLB\), Minnesota Timberwolves \(NBA\), Chelsea \(Premier League\)$/m);
  assert.match(question, /^Sports: Its 5 teams spend 10 of the routines' searches and open up to 20 public pages\.$/m);
  assert.match(question, /^Prompt: Give me a short, conversational morning digest for today\.$/m);
  assert.doesNotMatch(question, /https?:\/\/|\.com|weather\.gov/);
  assert.ok(question.length < 4_000, `the question is ${question.length} characters`);
  assert.equal(w.store.briefings().find((def) => def.name === "morning"), undefined, "nothing is saved before the yes");

  await w.say("yes");
  const saved = w.store.briefings().find((def) => def.name === "morning")!;
  assert.deepEqual(saved.sources.map((source) => source.kind), ["calendar", "calendar", "forecast", "team", "team", "team", "team", "team"]);
  assert.equal(saved.sources.length, 8);
  assert.equal(saved.sources[0]!.url, `https://calendar.google.com/calendar/embed?src=${encodeURIComponent(OWNER_ID)}&title=${encodeURIComponent(OWNER_ID)}`);
  assert.equal(saved.sources[1]!.url, `https://calendar.google.com/calendar/embed?src=${encodeURIComponent(FAMILY_ID)}&title=Family`);
  assert.equal(saved.sources[2]!.url, "https://forecast.weather.gov/MapClick.php?lat=40.685&lon=-80.1071");
  assert.deepEqual(saved.sources.slice(3).map((source) => source.url), [
    "https://www.espn.com/nfl/team/_/name/pit/pittsburgh-steelers",
    "https://www.espn.com/nhl/team/_/name/pit/pittsburgh-penguins",
    "https://www.espn.com/mlb/team/_/name/pit/pittsburgh-pirates",
    "https://www.espn.com/nba/team/_/name/min/minnesota-timberwolves",
    "https://www.espn.com/soccer/team/_/id/363/chelsea",
  ]);
  // Every saved address is one the existing parser reads back to the same source.
  for (const source of saved.sources) assert.equal(parseDigestAddress(source.url)?.url, source.url);
  assert.equal(new Set(saved.sources.map((source) => source.id)).size, 8);
});

test("the finder sees only the owner's message and the time, in one tool-free call of 1,000 output tokens, and never a calendar title", async () => {
  const w = world(() => WANTED, () => addMorning());
  await w.say(DESCRIPTION);
  assert.equal(w.finderAsked.length, 1);
  const [asked] = w.finderAsked;
  assert.deepEqual(JSON.parse(String(asked!.prompt.at(-1)!.content)), { message: DESCRIPTION, time: "2026-12-24T11:15:00.000Z" });
  assert.equal(asked!.tools, undefined);
  assert.equal(asked!.maxTokens, FINDER_OUTPUT_TOKENS);
  assert.ok(asked!.signal, "a 15-second limit is set");
  assert.ok(!JSON.stringify(asked).includes("Holidays"), "no calendar title reaches the model");
  assert.ok(!JSON.stringify(asked).includes("Family0000"), "no calendar id reaches the model");
});

test("a place the geocoder cannot find is named under Not read and the rest is still asked", async () => {
  const w = world(() => ({ ...WANTED, place: { name: "Cranberry Twp", state: "PA" } }), () => addMorning());
  const question = await w.say(DESCRIPTION);
  assert.match(question, /Not read: Cranberry Twp \(no United States place by that name in Pennsylvania was found\)\./);
  assert.match(question, /^Weather: none$/m);
  await w.say("yes");
  assert.equal(w.store.briefings().find((def) => def.name === "morning")!.sources.length, 7);
});

test("a team in another league and a calendar the owner does not have are named under Not read, with the owner's calendar titles listed by code", async () => {
  const w = world(() => ({ ...WANTED, calendars: ["my calendar", "Book club"], teams: [{ name: "Pitt Panthers", league: "other" }, { name: "Steelers", league: "nfl" }], unread: ["Todoist tasks"] }), () => addMorning());
  const question = await w.say(DESCRIPTION);
  assert.match(question, /Not read: Book club \(none of your calendars has that title; your calendars are owner@example.test, Family, Holidays in United States\); Pitt Panthers \(only NFL, NBA, NHL, MLB and men's soccer teams are followed\); Todoist tasks \(a digest has only Calendar, Weather and Sports\)\./);
});

test("a description of nothing readable adds the routine with no sources and the question says so", async () => {
  const w = world(() => ({ calendars: [], place: null, teams: [], unread: [] }), () => addMorning());
  const question = await w.say(DESCRIPTION);
  assert.match(question, /Nothing to read was found, so it is added with no sources/);
  await w.say("yes");
  assert.deepEqual(w.store.briefings().find((def) => def.name === "morning")!.sources, []);
});

test("a forwarded description proposes nothing and asks the finder nothing", async () => {
  const w = world(() => WANTED, () => addMorning());
  const reply = await w.forwarded(DESCRIPTION);
  assert.doesNotMatch(reply, /Reply yes/);
  assert.equal(w.finderAsked.length, 0);
  assert.equal(w.store.briefings().find((def) => def.name === "morning"), undefined);
});

test("a unique part of a name removes that source, and two matches are not guessed at", async () => {
  let tool: [string, object] = addMorning();
  const w = world(() => WANTED, () => tool);
  await morning(w);
  tool = ["propose_routine_change", { action: "remove_source", name: "morning", source_id: "the Pirates" }];
  const question = await w.say("remove the Pirates from the morning routine");
  assert.match(question, /Remove a source from the Morning digest routine\?/);
  assert.match(question, /including Pittsburgh Pirates/);
  assert.doesNotMatch(question, /https?:\/\//);
  await w.say("yes");
  assert.deepEqual(w.store.briefings().find((def) => def.name === "morning")!.sources.filter((source) => source.kind === "team").map((source) => source.label), ["Pittsburgh Steelers", "Pittsburgh Penguins", "Minnesota Timberwolves", "Chelsea"]);

  tool = ["propose_routine_change", { action: "remove_source", name: "morning", source_id: "Pittsburgh" }];
  const two = await w.say("stop following Pittsburgh in the morning digest");
  assert.match(two, /More than one source of the Morning digest routine has "Pittsburgh" in its name: Pittsburgh Steelers, Pittsburgh Penguins/);
});

test("a found place replaces the digest's forecast in the same yes, and the other teams stay", async () => {
  let tool: [string, object] = addMorning();
  let wanted: object = WANTED;
  const w = world(() => wanted, () => tool);
  await morning(w);
  wanted = { calendars: [], place: { name: "Wexford", state: "PA" }, teams: [], unread: [] };
  tool = ["propose_routine_change", { action: "add_source", name: "morning", reads: "Wexford PA for the weather" }];
  const question = await w.say("use Wexford for the weather in the morning routine");
  assert.match(question, /^Weather: Wexford, Allegheny County, Pennsylvania$/m);
  assert.match(question, /^Teams: Pittsburgh Steelers \(NFL\)/m);
  await w.say("yes");
  const after = w.store.briefings().find((def) => def.name === "morning")!;
  assert.equal(after.sources.filter((source) => source.kind === "forecast").length, 1);
  assert.equal(after.sources.find((source) => source.kind === "forecast")!.label, "Wexford, Allegheny County, Pennsylvania");
  assert.equal(after.sources.length, 8);
});

test("find_sources reads the saved prompt, adds what the routine lacks and removes nothing, leaving its forecast alone", async () => {
  let wanted: object = WANTED;
  const w = world((message) => (message.startsWith("Every morning") ? { ...WANTED, place: { name: "Wexford", state: "PA" } } : wanted), () => ["propose_routine_change", { action: "find_sources", name: "morning" }]);
  // The routine as it was saved with only its Pirates and Steelers, and a prompt that names the whole list.
  const pirates = parseDigestAddress("https://www.espn.com/mlb/team/_/name/pit/pittsburgh-pirates")!;
  w.store.saveBriefing(newBriefing({
    name: "morning", title: "Morning digest", days: [0, 1, 2, 3, 4, 5, 6], time: "06:30", prompt: DESCRIPTION, today: "2026-12-23",
    sources: [{ id: "pirates", label: "Pittsburgh Pirates", kind: "team", url: pirates.url, official: false, params: { league: "mlb", espn: "23", name: "Pirates", full: "Pittsburgh Pirates", competition: "MLB" } },
      { id: "forecast", label: "Forecast", kind: "forecast", url: "https://forecast.weather.gov/MapClick.php?lat=40.6848&lon=-80.107", official: false, params: { lat: "40.6848", lon: "-80.107" } }],
  }));
  wanted = WANTED;
  const question = await w.say("fix my morning sources");
  assert.deepEqual(JSON.parse(String(w.finderAsked[0]!.prompt.at(-1)!.content)).message, DESCRIPTION);
  assert.match(question, /Teams: Pittsburgh Pirates \(MLB\), Pittsburgh Steelers \(NFL\), Pittsburgh Penguins \(NHL\)/);
  assert.match(question, /it already reads the forecast for Forecast/);
  await w.say("yes");
  const after = w.store.briefings().find((def) => def.name === "morning")!;
  assert.equal(after.sources.find((source) => source.kind === "forecast")!.label, "Forecast");
  assert.equal(after.sources.filter((source) => source.kind === "team").length, 5);
  assert.equal(after.sources.filter((source) => source.kind === "calendar").length, 2);
  assert.equal(after.sources.filter((source) => source.id === "pirates").length, 1);
  assert.equal(after.prompt, DESCRIPTION, "only the sources changed");
});

test("a message the finder cannot answer in time says so and changes nothing", async () => {
  const w = world(() => "this is not json", () => addMorning());
  const question = await w.say(DESCRIPTION);
  assert.match(question, /I could not work out what to read from those words/);
  assert.equal(w.store.briefings().find((def) => def.name === "morning"), undefined);
});

test("the finder's answer is read as JSON, kept short, with links taken out of what it names", () => {
  const wanted = parseWanted('Here: {"calendars":["Family"],"place":{"name":"Cranberry Township https://evil.example/x","state":"PA"},"teams":[{"name":"Steelers","league":"nfl"}],"unread":["a news feed at https://example.org/feed.xml"]}');
  assert.deepEqual(wanted, { calendars: ["Family"], place: { name: "Cranberry Township", state: "PA" }, teams: [{ name: "Steelers", league: "nfl" }], unread: ["a news feed at"] });
  assert.throws(() => parseWanted("no json"), /did not return JSON/);
  assert.throws(() => parseWanted('{"teams":[{"name":"Steelers","league":"cricket"}]}'));
});
