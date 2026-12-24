import assert from "node:assert/strict";
import { test } from "node:test";
import { Bot } from "../src/bot.js";
import { MAX_PROMPT, newBriefing } from "../src/briefings/edit.js";
import { briefingWeb } from "../src/briefings/model.js";
import { plan, runDue, type BriefDeps } from "../src/briefings/run.js";
import type { BriefingDef, SourceDef } from "../src/briefings/types.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { checkKey } from "../src/model/checks.js";
import { parseSpec } from "../src/model/providers.js";
import { Tally } from "../src/record.js";
import { braveSearch, type Search } from "../src/research/brave.js";
import { RESEARCH_LIMITS } from "../src/research/limits.js";
import type { Page } from "../src/repair/browser.js";
import { config, FakeChat, Library, ledger, OWNER } from "./fakes.js";
import { fixture } from "./sources.js";
import { says, StandInModel } from "./models.js";

// Intent: a weekly digest routine whose prompt runs past 1,500 characters, asks for no headers and no repeats, and wants web
// results beside its feeds. A routine's prompt keeps its line breaks and may be 4,000 characters. A Brave search address saved as a source keeps only its words, after the
// typed question's checks, and searches nothing when saved. At each run it makes one search for the window, from the routines' share,
// under the lookup's own gates, waiting while a question holds the browser; it opens at most four result pages, never one an earlier
// briefing gave, and keeps a page only when the page dates itself inside the window. The writer sees the titles earlier briefings gave,
// a prompt that asks for no headings gets none, and one /routine source add message may list several sources.

// 8:00 AM on Monday 2026-12-28 in New York; the routine last went out the Monday before.
const MONDAY = new Date("2026-12-28T13:00:00.000Z");
const LAST_SENT = "2026-12-21T13:05:00.000Z";
const spec = parseSpec("anthropic/claude-opus-5.5")!;
const WINDOW = RESEARCH_LIMITS.windowMs;
const SEARCH_ON = { TUBER_SEARCH: "on", TUBER_BRAVE_API_KEY: "brave-test-000000" };

const FEED_URL = "https://feeds.example.org/llm.xml";
const FEED = `<rss><channel><title>LLM notes</title>
<item><title>Agent orchestration patterns that held up in production</title><link>https://blog.example.org/agents</link><pubDate>Wed, 23 Dec 2026 15:00:00 GMT</pubDate><description>Retries, timeouts and checkpoints for long agent runs, written up by the team that runs them.</description></item>
</channel></rss>`;

const GIVEN = "https://eng.example.org/given";
const PAGES: Record<string, { title: string; published?: string }> = {
  "https://eng.example.org/judges": { title: "How we calibrate LLM judges against human labels", published: "2026-12-24T10:00:00Z" },
  "https://eng.example.org/undated": { title: "An undated note on evals" },
  "https://eng.example.org/old": { title: "Evals from early December", published: "2026-12-10T10:00:00Z" },
  "https://eng.example.org/traces": { title: "Tracing agent failures in production", published: "2026-12-26T10:00:00Z" },
  "https://eng.example.org/fifth": { title: "A fifth result", published: "2026-12-27T10:00:00Z" },
  [GIVEN]: { title: "Old eval harness post", published: "2026-12-22T10:00:00Z" },
};
const RESULTS = [GIVEN, "http://eng.example.org/plain", "https://eng.example.org/judges", "https://eng.example.org/undated", "https://eng.example.org/old", "https://eng.example.org/traces", "https://eng.example.org/fifth"];
const html = ({ title, published }: { title: string; published?: string }) =>
  `<html><head><title>${title}</title>${published ? `<meta property="article:published_time" content="${published}">` : ""}</head><body><article><h1>${title}</h1><p>${title}: what the team measured, what broke and what they changed afterwards.</p></article></body></html>`;

const SEARCH_SOURCE: SourceDef = { id: "search-evals", label: "Search: LLM evaluation methodology", kind: "search", url: "https://search.brave.com/search?q=LLM+evaluation+methodology", official: false, optional: true, params: { q: "LLM evaluation methodology" } };
const FEED_SOURCE: SourceDef = { id: "llm-notes", label: "LLM notes", kind: "feed", url: FEED_URL, official: false };
const PROMPT = ["Give me a weekly digest of LLM engineering.", "", "Focus on:", "1. evaluation", "2. agent orchestration", "", "Write plainly, no headers."].join("\n");

const numberOf = (prompt: string, title: string) => {
  const found = new RegExp(`^\\[(\\d+)\\] .*${title}`, "m").exec(prompt);
  assert.ok(found, `the writer was not given "${title}"`);
  return Number(found[1]);
};

function world(env: NodeJS.ProcessEnv = SEARCH_ON) {
  const settings = config(env);
  const store = ledger();
  store.recordCheck(spec.id, checkKey(settings, spec), true, "2026-12-15T00:00:00Z");
  const def: BriefingDef = { ...newBriefing({ name: "llm", title: "LLM engineering", days: [1], time: "08:00", prompt: PROMPT, sources: [], today: "2026-12-14" }), sources: [FEED_SOURCE, SEARCH_SOURCE] };
  store.saveBriefing(def);
  store.addBriefingLog({ name: "llm", day: "2026-12-21", sentAt: LAST_SENT, kind: "briefing", entry: { lead: "Last week.", versions: [], links: [GIVEN], ids: [], titles: ["Old eval harness post"] } });
  // A row the previous release wrote has no titles, and is read all the same.
  store.addBriefingLog({ name: "llm", day: "2026-12-14", sentAt: "2026-12-14T13:05:00.000Z", kind: "briefing", entry: { lead: "The week before.", versions: [], links: [], ids: [] } });
  const chat = new FakeChat();
  const searched: { query: string; freshness: string | undefined }[] = [];
  const opened: string[] = [];
  const prompts: string[] = [];
  const search: Search = async (query, _signal, options) => {
    searched.push({ query, freshness: options?.freshness });
    return RESULTS.map((url) => ({ url }));
  };
  const page = async (url: string): Promise<Page> => {
    opened.push(url);
    return { url, body: html(PAGES[url]!), contentType: "text/html", status: 200 };
  };
  const web = briefingWeb(settings, store, () => ({ model: new StandInModel(), reasoning: "low" }), { search, page, resolve: async () => ["93.184.216.34"], now: () => MONDAY.getTime() });
  const write = async (prompt: string) => {
    prompts.push(prompt);
    return JSON.stringify({
      lead: { text: "Calibrate your LLM judges against human labels before you trust their scores.", cites: [numberOf(prompt, "How we calibrate")] },
      sections: [{ heading: "", items: [{ text: "Tracing agent failures in production shows where long runs break.", cites: [numberOf(prompt, "Tracing agent failures")] }, { text: "Orchestration patterns for long agent runs, from the team that runs them.", cites: [numberOf(prompt, "Agent orchestration patterns")] }] }],
      quiet: false,
    });
  };
  const fetchFeed = (async (input: string | URL | Request) => (String(input) === FEED_URL ? new Response(FEED) : new Response("not found", { status: 404 }))) as typeof fetch;
  const deps: BriefDeps = { ledger: store, chat, ownerId: OWNER, read: { fetch: fetchFeed, page: undefined }, writer: { write }, web, now: () => MONDAY };
  return { store, chat, deps, searched, opened, prompts };
}

const runIt = (w: ReturnType<typeof world>) => runDue(w.deps, plan(w.store, MONDAY), new Tally());

test("a saved search makes one search for the window and keeps only result pages dated inside it, never one already given", async () => {
  const w = world();
  await runIt(w);

  assert.deepEqual(w.searched, [{ query: "LLM evaluation methodology", freshness: "2026-12-20to2026-12-28" }]);
  // The link an earlier briefing gave and the http result are not opened, and no more than four pages are.
  assert.deepEqual(w.opened, ["https://eng.example.org/judges", "https://eng.example.org/undated", "https://eng.example.org/old", "https://eng.example.org/traces"]);
  assert.equal(w.store.routineSearchesUsed(MONDAY.getTime(), WINDOW), 1);
  assert.equal(w.store.searchesUsed(MONDAY.getTime(), WINDOW), 1);

  const prompt = w.prompts[0]!;
  assert.match(prompt, /How we calibrate LLM judges/);
  assert.match(prompt, /Tracing agent failures in production/);
  assert.doesNotMatch(prompt.slice(prompt.indexOf("\nItems:")), /An undated note on evals|Evals from early December|A fifth result|Old eval harness post/);

  assert.equal(w.chat.sent.length, 1);
  const sent = w.chat.sent[0]!.text;
  assert.match(sent, /href="https:\/\/eng\.example\.org\/judges"/);
  assert.match(sent, /href="https:\/\/eng\.example\.org\/traces"/);
  assert.match(sent, /href="https:\/\/blog\.example\.org\/agents"/);
  assert.equal(w.store.slot("llm", "2026-12-28")?.state, "sent");
});

test("the writer sees the titles earlier briefings cited, and the log keeps this briefing's titles for the next one", async () => {
  const w = world();
  await runIt(w);

  assert.match(w.prompts[0]!, /Given in earlier briefings:\n- Dec 21: Old eval harness post\n/);
  const [latest] = w.store.briefingLog("llm", "2026-12-28T00:00:00.000Z");
  assert.deepEqual(new Set(latest!.entry.titles), new Set(["How we calibrate LLM judges against human labels", "Tracing agent failures in production", "Agent orchestration patterns that held up in production"]));
});

test("a prompt that asks for no headings gets its items under no heading line", async () => {
  const w = world();
  await runIt(w);
  const sent = w.chat.sent[0]!.text;
  assert.doesNotMatch(sent, /<b>\s*<\/b>/);
  assert.match(sent, /\n\n• Tracing agent failures in production shows where long runs break\./);
});

test("with search off or in a paid trial, the saved search is not reached and says why, and the feeds still go out", async () => {
  for (const [env, why] of [[{}, /search is not on/], [{ ...SEARCH_ON, TUBER_TRIAL: "on" }, /a paid trial is on/]] as const) {
    const w = world(env);
    await runIt(w);
    assert.deepEqual([w.searched, w.opened], [[], []]);
    assert.equal(w.store.searchesUsed(MONDAY.getTime(), WINDOW), 0);
    assert.equal(w.chat.sent.length, 1, JSON.stringify(env));
    assert.match(w.chat.sent[0]!.text, new RegExp(`Not reached:</i> Search: LLM evaluation methodology \\(${why.source}\\)`));
  }
});

test("a saved search waits while a question holds the browser, using no attempt and nothing of the month's searches", async () => {
  const w = world();
  w.store.holdWeb("browser", "chat", MONDAY.getTime(), 240_000);
  await runIt(w);
  assert.deepEqual([w.searched, w.opened, w.chat.sent], [[], [], []]);
  assert.equal(w.store.searchesUsed(MONDAY.getTime(), WINDOW), 0);
  assert.deepEqual([w.store.slot("llm", "2026-12-28")?.state, w.store.slot("llm", "2026-12-28")?.attempts], ["trying", 0]);
});

test("when routines have spent their share of the month's searches, the saved search is not made and says so", async () => {
  const w = world();
  for (let n = 0; n < RESEARCH_LIMITS.routineSearchesPerWindow; n++) assert.ok(w.store.reserveRoutineSearch(MONDAY.getTime() - 1000 - n, RESEARCH_LIMITS.searchesPerWindow, RESEARCH_LIMITS.routineSearchesPerWindow, WINDOW));
  await runIt(w);
  assert.deepEqual([w.searched, w.opened], [[], []]);
  assert.match(w.chat.sent[0]!.text, /Search: LLM evaluation methodology \(routines have used their share of this month's searches\)/);
});

// Intent: the owner's "Raise the routines share to 350": the weekly routine's three saved searches run on 300 spent, where the old share refused them.
test("with 300 routine searches already spent, a weekly routine's three saved searches are all made, and a fourth would be refused at 350", async () => {
  const w = world();
  const extra = (n: number): SourceDef => ({ ...SEARCH_SOURCE, id: `search-${n}`, label: `Search: topic ${n}`, url: `https://search.brave.com/search?q=topic+${n}`, params: { q: `topic ${n}` } });
  const def = { ...w.store.briefings().find((entry) => entry.name === "llm")!, sources: [FEED_SOURCE, SEARCH_SOURCE, extra(2), extra(3)] };
  w.store.saveBriefing(def);
  for (let n = 0; n < 300; n++) assert.ok(w.store.reserveRoutineSearch(MONDAY.getTime() - 1000 - n, 900, 350, WINDOW));
  await runIt(w);
  assert.deepEqual(w.searched.map((entry) => entry.query).sort(), ["LLM evaluation methodology", "topic 2", "topic 3"]);
  assert.equal(w.store.routineSearchesUsed(MONDAY.getTime(), WINDOW), 303);
  for (let n = 0; n < 47; n++) assert.ok(w.store.reserveRoutineSearch(MONDAY.getTime() + n, 900, 350, WINDOW));
  assert.equal(w.store.reserveRoutineSearch(MONDAY.getTime() + 99, 900, 350, WINDOW), false);
});

// Intent: the approved 350-of-900 allowance is one: the weekly routine's three saved searches and the morning digest's Sports run through their own real paths against one near-cap ledger.
test("a weekly routine's three saved searches and the digest's Sports share the routines' allowance, and the next search is refused", async () => {
  const w = world();
  const extra = (n: number): SourceDef => ({ ...SEARCH_SOURCE, id: `search-${n}`, label: `Search: topic ${n}`, url: `https://search.brave.com/search?q=topic+${n}`, params: { q: `topic ${n}` } });
  w.store.saveBriefing({ ...w.store.briefings().find((entry) => entry.name === "llm")!, sources: [FEED_SOURCE, SEARCH_SOURCE, extra(2), extra(3)] });
  const team: SourceDef = { id: "penguins", label: "Pittsburgh Penguins", kind: "team", url: "https://www.espn.com/nhl/team/_/name/pit/pittsburgh-penguins", official: false, params: { league: "nhl", espn: "16", name: "Penguins", full: "Pittsburgh Penguins" } };
  w.store.saveBriefing({ ...newBriefing({ name: "morning", title: "Morning digest", days: [0, 1, 2, 3, 4, 5, 6], time: "06:30", prompt: "Give me a short morning digest.", sources: [team], today: "2026-12-14" }) });
  const share = RESEARCH_LIMITS.routineSearchesPerWindow;
  // Five searches are left of the share: three for the weekly routine and the two a single team costs the digest.
  for (let n = 0; n < share - 5; n++) assert.ok(w.store.reserveRoutineSearch(MONDAY.getTime() - 1000 - n, RESEARCH_LIMITS.searchesPerWindow, share, WINDOW));
  await runIt(w);
  const queries = w.searched.map((entry) => entry.query);
  assert.equal(queries.filter((query) => /^topic \d$|^LLM evaluation methodology$/.test(query)).length, 3);
  assert.equal(queries.length, 5);
  assert.equal(w.store.routineSearchesUsed(MONDAY.getTime(), WINDOW), share);
  assert.equal(w.store.reserveRoutineSearch(MONDAY.getTime() + 1, RESEARCH_LIMITS.searchesPerWindow, share, WINDOW), false);
});

test("Brave is asked for results it first saw in the window only when a window is given", async () => {
  const asked: string[] = [];
  const send = (async (input: string | URL | Request) => (asked.push(String(input)), new Response(JSON.stringify({ web: { results: [{ url: "https://eng.example.org/judges" }] } })))) as typeof fetch;
  const search = braveSearch("brave-test-000000", send);
  assert.deepEqual(await search("LLM evaluation methodology", AbortSignal.timeout(1000), { freshness: "2026-12-20to2026-12-28" }), [{ url: "https://eng.example.org/judges" }]);
  await search("Boston weather", AbortSignal.timeout(1000));
  assert.equal(new URL(asked[0]!).searchParams.get("freshness"), "2026-12-20to2026-12-28");
  assert.equal(new URL(asked[1]!).searchParams.get("freshness"), null);
});

// Intent: a saved-search page that gives only its publication day is that day in the briefing, as it is in a lookup's answer and in a
// recalled citation: in the writer's item line, in the date check of what the writer wrote and in the dated list. Hamel Husain's "Your AI
// Product Needs Evals" (recorded from hamel.dev on 2026-12-24) gives only 2024-03-29, which the page reader keeps as midnight UTC, the
// evening of Mar 28 in New York.
const EVALS = "https://hamel.dev/blog/posts/evals/";
// 8:00 AM on Monday 2024-04-01 in New York; the routine last went out the Monday before.
const APRIL = new Date("2024-04-01T12:00:00.000Z");

function evalsWorld(writer: BriefDeps["writer"]) {
  const settings = config(SEARCH_ON);
  const store = ledger();
  store.recordCheck(spec.id, checkKey(settings, spec), true, "2024-03-20T00:00:00Z");
  store.saveBriefing({ ...newBriefing({ name: "llm", title: "LLM engineering", days: [1], time: "08:00", prompt: PROMPT, sources: [], today: "2024-03-18" }), sources: [SEARCH_SOURCE] });
  store.addBriefingLog({ name: "llm", day: "2024-03-25", sentAt: "2024-03-25T12:05:00.000Z", kind: "briefing", entry: { lead: "Last week.", versions: [], links: [], ids: [], titles: [] } });
  const chat = new FakeChat();
  const web = briefingWeb(settings, store, () => ({ model: new StandInModel(), reasoning: "low" }), {
    search: async () => [{ url: EVALS }],
    page: async (url) => ({ url, body: fixture("briefings/hamel-evals.html"), contentType: "text/html", status: 200 }),
    resolve: async () => ["93.184.216.34"],
    now: () => APRIL.getTime(),
  });
  const deps: BriefDeps = { ledger: store, chat, ownerId: OWNER, read: { fetch: (async () => new Response("not found", { status: 404 })) as typeof fetch, page: undefined }, writer, web, now: () => APRIL };
  return { chat, run: () => runDue(deps, plan(store, APRIL), new Tally()) };
}

test("a saved-search page that gives only its day is that day to the writer, in what the writer may say and in the dated list", async () => {
  const prompts: string[] = [];
  const written = evalsWorld({
    write: async (prompt) => {
      prompts.push(prompt);
      return JSON.stringify({ lead: { text: "Hamel Husain wrote on Mar 29 that an AI product needs evals built for its own users' tasks.", cites: [numberOf(prompt, "Your AI Product Needs Evals")] }, sections: [], quiet: false });
    },
  });
  await written.run();

  assert.match(prompts[0]!, /^\[1\] \(community · Search: LLM evaluation methodology · 2024-03-29\) Your AI Product Needs Evals/m);
  assert.match(written.chat.sent[0]!.text, /Hamel Husain wrote on Mar 29 that an AI product needs evals/);

  const listed = evalsWorld({ unavailable: "no model is ready" });
  await listed.run();

  assert.match(listed.chat.sent[0]!.text, /• Mar 29 — <a href="https:\/\/hamel\.dev\/blog\/posts\/evals\/">Your AI Product Needs Evals/);
});

// --- from Telegram ------------------------------------------------------------

function chatSetup() {
  const requested: string[] = [];
  const web: typeof fetch = async (input) => {
    const url = String(input);
    requested.push(url);
    return url === FEED_URL ? new Response(FEED) : new Response("not found", { status: 404 });
  };
  const searched: string[] = [];
  const search: Search = async (query) => (searched.push(query), RESULTS.map((url) => ({ url })));
  const opened: string[] = [];
  const researchPage = async (url: string): Promise<Page> => (opened.push(url), { url, body: html(PAGES[url]!), contentType: "text/html", status: 200 });
  const writer = (prompt: string) =>
    JSON.stringify({ lead: { text: "Calibrate your LLM judges against human labels.", cites: [numberOf(prompt, "How we calibrate")] }, sections: [], quiet: false });
  const model = new StandInModel({
    reply: async ({ prompt }) => {
      const system = JSON.stringify(prompt[0]);
      const user = JSON.stringify(prompt.at(-1)).replace(/\\n/g, "\n").replace(/\\"/g, '"');
      return says(system.includes("You write one scheduled briefing") ? writer(user) : "Done.");
    },
  });
  const chat = new FakeChat();
  const store = ledger();
  const settings = config(SEARCH_ON);
  store.recordCheck(spec.id, checkKey(settings, spec), true, "2026-12-15T00:00:00Z");
  store.saveBriefing(newBriefing({ name: "llm", title: "LLM engineering", days: [1], time: "08:00", prompt: "A weekly LLM engineering digest.", sources: [], today: "2026-12-23" }));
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
    web: { fetch: web, resolve: async () => ["93.184.216.34"], search, researchPage },
    now: () => MONDAY.getTime(),
  });
  const say = async (text: string) => {
    await bot.handle(chat.says(text));
    return chat.texts.at(-1)!;
  };
  const llm = () => store.briefings().find((def) => def.name === "llm")!;
  return { bot, chat, store, say, llm, requested, searched, opened, model };
}

test("/routine prompt keeps a long prompt's words and line breaks as typed, up to 4,000 characters", async () => {
  const { say, llm, model } = chatSetup();
  const prompt = `${PROMPT}\n\n${"Rank what an engineer would act on first, and say what each item's evidence cannot show. ".repeat(20).trim()}`;
  assert.ok(prompt.length > 1_500 && prompt.length < MAX_PROMPT);

  const answer = await say(`/routine prompt llm ${prompt}`);
  assert.match(answer, /The LLM engineering routine has a new prompt\./);
  assert.equal(llm().prompt, prompt);
  assert.match(llm().prompt, /\nFocus on:\n1\. evaluation\n2\. agent orchestration\n/);

  // The prompt may start on the line after the name.
  await say("/routine prompt llm\nFirst line.\nSecond line.");
  assert.equal(llm().prompt, "First line.\nSecond line.");

  // Runs of spaces and of blank lines are made one; nothing else changes.
  await say("/routine prompt llm Line one   has\tspaces.\n\n\n\nLine two.");
  assert.equal(llm().prompt, "Line one has spaces.\n\nLine two.");

  const long = "word ".repeat(801).trim();
  assert.match(await say(`/routine prompt llm ${long}`), /Keep the prompt to 4,000 characters; this one has 4,004\./);
  assert.equal(llm().prompt, "Line one has spaces.\n\nLine two.");
  assert.equal(model.asked.length, 0);
});

test("a Brave search address is saved as its words, after the typed question's checks, and saving it searches nothing", async () => {
  const { say, llm, requested, searched } = chatSetup();

  const added = await say("/routine source add llm https://search.brave.com/search?q=LLM+evaluation+methodology");
  assert.match(added, /Added Search: LLM evaluation methodology to the LLM engineering routine/);
  assert.match(added, /Each run makes this one search[^\n]*opens up to 4 of them/);
  const saved = llm().sources.at(-1)!;
  assert.deepEqual([saved.kind, saved.params?.q, saved.optional, saved.url], ["search", "LLM evaluation methodology", true, "https://search.brave.com/search?q=LLM+evaluation+methodology"]);

  assert.match(await say("/routine source add llm https://search.brave.com/search?q=mail+me+at+someone@example.org"), /not saved as a search/);
  assert.match(await say(`/routine source add llm https://search.brave.com/search?q=${"word+".repeat(13)}end`), /at most 12 words/);
  assert.match(await say("/routine source add llm https://search.brave.com/search?q="), /needs its words after q=/);
  assert.equal(llm().sources.length, 1);
  assert.deepEqual([requested, searched], [[], []]);
});

test("one /routine source add message may list several sources, one to a line, and a refused line leaves the others added", async () => {
  const { say, llm } = chatSetup();
  const answer = await say(["/routine source add llm", `${FEED_URL} LLM notes`, "http://feeds.example.org/plain.xml", "https://search.brave.com/search?q=LLM+reliability+and+observability"].join("\n"));

  const lines = answer.split("\n");
  assert.match(lines[0]!, /^Added LLM notes to the LLM engineering routine.* It answered with 1 dated item/);
  assert.match(lines[1]!, /only https/);
  assert.match(lines[2]!, /^Added Search: LLM reliability and observability/);
  assert.equal(lines.at(-1), "The LLM engineering routine now has 2 sources.");
  assert.deepEqual(llm().sources.map((source) => source.label), ["LLM notes", "Search: LLM reliability and observability"]);
});

test("/routine run of a routine with a saved search goes on beside the queue and sends the digest when it is done", async () => {
  const { say, bot, chat, store, llm, searched, opened } = chatSetup();
  store.saveBriefing({ ...llm(), sources: [FEED_SOURCE, SEARCH_SOURCE] });

  assert.match(await say("/routine run llm"), /Running the LLM engineering routine; it arrives here when it is done\./);
  await bot.idle();
  assert.deepEqual(searched, ["LLM evaluation methodology"]);
  assert.ok(opened.length > 0 && opened.length <= 4);
  assert.match(chat.texts.at(-1)!, /Calibrate your LLM judges against human labels\./);
  assert.equal(store.routineSearchesUsed(MONDAY.getTime(), WINDOW), 1);
});
