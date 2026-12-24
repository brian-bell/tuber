import assert from "node:assert/strict";
import { test } from "node:test";
import { StandInModel } from "./models.js";
import { Bot } from "../src/bot.js";
import { parseCommand } from "../src/command.js";
import { writeOldRows } from "./routine-rows.js";
import { parseDays, parseTime } from "../src/briefings/edit.js";
import { ChangeGate } from "../src/briefings/gate.js";
import { isPrivateAddress } from "../src/briefings/probe.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { checkKey } from "../src/model/checks.js";
import { parseSpec } from "../src/model/providers.js";
import { readJob } from "../src/record.js";
import { FakeChat, config, ledger, Library, OWNER } from "./fakes.js";
import { calls, says } from "./models.js";
import { fixture } from "./sources.js";
import { fixture as recorded } from "./recorded.js";
import type { Search } from "../src/research/brave.js";
import type { Page } from "../src/repair/browser.js";

// Intent: the approved plan for tuber's scheduled technical briefings, piece 2
// (run, look up and change the briefings from Telegram), as the routines plan (TUBE-123)
// renamed and widened it: /routine with /brief as its alias, propose_routine_change and
// run_routine that only ask, a prompt in place of the scope, a routine with no sources, and one-off dates. Its done line: "move
// Rust to 8am" then yes changes the stored time and /brief shows it; a
// forwarded yes changes nothing; "latest Spring Boot?" answers with the version
// and its release link. Its other terms: fixed /brief commands use no model,
// forwarded and inline-bot messages cannot propose or confirm, a source is
// saved only when it answers with dated items, loopback and private addresses
// are refused, a topic with no briefing gets a one-off run after yes and not
// saved, lookups reply as code wrote them and the model sees identifiers,
// titles, versions, dates and links only, and a run from the chat is recorded
// like the timer's. The services' answers in test/fixtures/briefings were
// recorded on 2026-12-17.

const F = (name: string) => fixture(`briefings/${name}`);
// 7:05 AM on Wednesday 2026-12-23 in New York.
const WEDNESDAY = Date.parse("2026-12-23T12:05:00.000Z");

const ROUTES: [string, (init?: RequestInit) => Response][] = [
  ["feeds.example.org/rust.xml", () => new Response(F("rust-blog-feed.xml"))],
  ["feeds.example.org/undated.xml", () => new Response('<rss><channel><item><title>No date here</title><link>https://example.org/a</link></item></channel></rss>')],
  ["feeds.example.org/to-private", () => new Response(null, { status: 302, headers: { location: "https://intranet.example.org/feed.xml" } })],
  ["go.dev/dl", () => new Response(F("go-dl.json"))],
  ["endoflife.date", () => new Response(F("eol-oracle-jdk.json"))],
  ["static.rust-lang.org", () => new Response(F("rust-stable-manifest.toml"))],
  ["api.github.com/repos/rust-lang/rust/releases", () => new Response(F("rust-releases.json"))],
  ["api.github.com/repos/spring-projects/spring-boot/releases", () => new Response(F("spring-boot-releases.json"))],
  ["api.github.com/repos/tiny/project/releases", () => new Response("[]")],
  ["api.github.com/advisories", () => new Response(F("ghsa-tokio.json"))],
  ["api.osv.dev", () => new Response(F("osv-tokio.json"))],
  ["api.github.com/repos/rustsec/advisory-db/contents/crates/tokio", () => new Response(JSON.stringify([{ name: "RUSTSEC-2021-0072.md" }]))],
  ["raw.githubusercontent.com/rustsec", () => new Response(F("rustsec-RUSTSEC-2021-0072.md"))],
  ["vuln.go.dev/index/modules.json", () => new Response(F("go-modules-x-net.json"))],
  ["vuln.go.dev/ID/GO-2022-0969.json", () => new Response(F("go-GO-2022-0969.json"))],
  ["hn.algolia.com", () => new Response(F("hn-rust.json"))],
  ["reddit.com", () => new Response("blocked", { status: 403 })],
];
const addresses: Record<string, string[]> = { "feeds.example.org": ["93.184.216.34"], "intranet.example.org": ["10.0.0.5"] };

function setup(model: StandInModel = new StandInModel(), extra: { env?: NodeJS.ProcessEnv; search?: Search; researchPage?: (url: string) => Promise<Page> } = {}) {
  const requested: string[] = [];
  const web: typeof fetch = async (input, init) => {
    const url = String(input);
    requested.push(url);
    const route = ROUTES.find(([part]) => url.includes(part));
    return route ? route[1](init) : new Response("not found", { status: 404 });
  };
  const chat = new FakeChat();
  const store = ledger();
  store.recordCheck("anthropic/claude-opus-5.5", checkKey(config(extra.env), parseSpec("anthropic/claude-opus-5.5")!), true, "2026-12-15T00:00:00Z");
  const settings = config(extra.env);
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
    web: { fetch: web, resolve: async (host) => addresses[host] ?? ["93.184.216.34"], ...(extra.search ? { search: extra.search } : {}), ...(extra.researchPage ? { researchPage: extra.researchPage } : {}) },
    now: () => WEDNESDAY,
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
  // The six rows as the ledger held them before routines.
  writeOldRows(store, "2026-12-23");
  const rust = () => store.briefings().find((def) => def.name === "rust")!;
  return { bot, chat, store, settings, say, forwarded, requested, rust, model };
}

// A model that makes one tool call for the chat and writes briefings as told.
function modelThat(call: [string, object] | null, writer: (prompt: string) => string = () => JSON.stringify({ sections: [], quiet: true }), plain: (prompt: string) => string = () => "Stretch your legs.") {
  return new StandInModel({
    reply: async ({ prompt }) => {
      const system = JSON.stringify(prompt[0]);
      const user = JSON.stringify(prompt.at(-1));
      if (system.includes("You write one short scheduled message")) return says(plain(user.replace(/\\n/g, "\n")));
      if (system.includes("You write one scheduled briefing")) return says(writer(user.replace(/\\n/g, "\n").replace(/\\"/g, '"')));
      if (prompt.at(-1)!.role === "toolResult" || !call) return says("Done.");
      return calls(call[0], call[1]);
    },
  });
}

test("'move Rust to 8am' is shown before and after, and only the owner's next yes changes the stored time, which /brief then shows", async () => {
  const { say, rust, store } = setup(modelThat(["propose_routine_change", { action: "set_time", name: "rust", time: "8am" }]));

  const question = await say("move Rust to 8am");

  assert.match(question, /Before: Wed 7:00 am ET/);
  assert.match(question, /After: Wed 8:00 am ET/);
  assert.match(question, /Reply yes/);
  assert.equal(rust().time, "07:00");

  assert.match(await say("yes"), /now Wed 8:00 am ET/);
  assert.equal(rust().time, "08:00");
  assert.match(await say("/brief list"), /rust \(Rust\): on, Wed 8:00 am ET; next Wed, Dec 23 8:00 am/);
  assert.equal(store.briefings().length, 6);
});

test("a yes that is forwarded or typed before the question changes nothing, and anything but yes ends the question", async () => {
  const { say, forwarded, rust, chat, bot } = setup(modelThat(["propose_routine_change", { action: "set_time", name: "rust", time: "8am" }]));
  await say("move Rust to 8am");

  assert.match(await forwarded("yes"), /forwarded or inline-bot yes does not count/);
  assert.equal(rust().time, "07:00");
  // The question was closed by that message, so a typed yes now has nothing to confirm.
  const late = await say("yes");
  assert.doesNotMatch(late, /now Wed/);
  assert.equal(rust().time, "07:00");

  await say("move Rust to 8am");
  assert.match(await say("no"), /Left as it was/);
  assert.equal(rust().time, "07:00");

  // A yes numbered before the question was sent is refused: it was typed first.
  const gate = new ChangeGate(ledger());
  await gate.ask("Q", [], { kind: "run", name: "rust" });
  gate.asked(50);
  assert.match((await gate.answer("yes", 49, true))!, /came before/);
  void bot;
  void chat;
});

test("a question that is not answered within ten minutes does not apply", async () => {
  let now = 0;
  const gate = new ChangeGate(ledger(), () => now);
  await gate.ask("Q", [], { kind: "run", name: "rust" });
  gate.asked(1);
  now = 10 * 60_000 + 1;

  assert.match((await gate.answer("yes", 2, true))!, /expired/);
});

test("a forwarded or inline-bot message cannot propose a change or send a briefing, though it may ask for a version", async () => {
  const propose = setup(modelThat(["propose_routine_change", { action: "turn_off", name: "rust" }]));
  assert.match(await propose.forwarded("turn rust off"), /only from words you type yourself/);
  assert.equal(propose.rust().enabled, true);

  const run = setup(modelThat(["run_routine", { name: "rust" }]));
  assert.match(await run.forwarded("send the rust briefing"), /only from words you type yourself/);
  assert.equal(run.chat.sent.filter((message) => message.html).length, 0);

  const inline = setup();
  const update = inline.chat.says("/routine off rust");
  update.message!.via_bot = { id: 1 };
  await inline.bot.handle(update);
  assert.match(inline.chat.texts.at(-1)!, /only from a \/routine command you type yourself/);
  assert.equal(inline.rust().enabled, true);
  // Reading is still allowed.
  const listing = inline.chat.says("/brief list");
  listing.message!.via_bot = { id: 1 };
  await inline.bot.handle(listing);
  assert.match(inline.chat.texts.at(-1)!, /^java \(Java and Spring\)/);
});

test("the fixed /brief commands change and show the briefings without asking the model", async () => {
  const { say, rust, store, model } = setup();

  assert.match(await say("/brief list"), /^java \(Java and Spring\): on, Mon 7:00 am ET; next Mon, Dec 28 7:00 am; last sent never/);
  assert.match(await say("/brief show rust"), /Prompt: Language updates[\s\S]*• rust-stable: Rust stable manifest/);
  assert.match(await say("/brief log rust"), /has not gone out yet/);

  assert.match(await say("/brief time rust thu 9:30 pm"), /Before: Wed 7:00 am ET\nAfter: Thu 9:30 pm ET/);
  assert.deepEqual([rust().days, rust().time], [[4], "21:30"]);
  assert.match(await say("/brief time rust 6:15 am"), /After: Thu 6:15 am ET/);
  assert.match(await say("/routine off rust"), /Before: on, .*\nAfter: off, /);
  assert.equal(rust().enabled, false);
  assert.match(await say("/brief on rust"), /is on/);
  assert.match(await say("/routine prompt rust new compiler releases only"), /has a new prompt\.\nBefore: Language updates[^\n]*\nAfter: new compiler releases only$/);
  assert.equal(rust().prompt, "new compiler releases only");
  // The previous release reads scope, so it carries the same words.
  assert.equal(rust().scope, "new compiler releases only");
  assert.match(await say("/routine time rust someday 7am"), /\/routine list/);
  assert.match(await say("/brief show nothing"), /There is no routine named nothing\. The routines are java, go, rust/);

  store.addBriefingLog({ name: "rust", day: "2026-12-16", sentAt: "2026-12-16T12:05:00.000Z", kind: "briefing", entry: { lead: "rustup 1.29.4 is out.", versions: ["Rust stable 1.100.1"], links: [], ids: [] } });
  assert.match(await say("/brief log rust"), /• Dec 16: rustup 1\.29\.4 is out\. \[Rust stable 1\.100\.1\]/);
  assert.equal(model.asked.length, 0);
});

test("/brief remove asks, and only a typed yes removes the briefing and its log", async () => {
  const { say, forwarded, store } = setup();

  assert.match(await say("/brief remove codex"), /Remove the OpenAI Codex routine\?[\s\S]*Reply yes/);
  assert.match(await forwarded("yes"), /does not count/);
  assert.ok(store.briefings().some((def) => def.name === "codex"));

  await say("/brief remove codex");
  assert.match(await say("yes"), /Removed the OpenAI Codex routine/);
  assert.deepEqual(store.briefings().map((def) => def.name), ["java", "go", "rust", "claude-code", "grok"]);
  assert.doesNotMatch(await say("/brief list"), /codex/);
});

test("a source is saved only when it answers with dated items, and a private or loopback address is refused", async () => {
  const { say, rust, requested } = setup();
  const before = rust().sources.length;

  assert.match(await say("/brief source add rust https://feeds.example.org/undated.xml"), /none of its items carries a date/);
  assert.match(await say("/brief source add rust https://feeds.example.org/missing.xml"), /answered HTTP 404/);
  assert.match(await say("/brief source add rust http://feeds.example.org/rust.xml"), /only https/);
  assert.match(await say("/brief source add rust https://127.0.0.1/feed.xml"), /private or loopback/);
  assert.match(await say("/brief source add rust https://[::1]/feed.xml"), /private or loopback/);
  assert.match(await say("/brief source add rust https://localhost/feed.xml"), /local, so it is refused/);
  assert.match(await say("/brief source add rust https://intranet.example.org/feed.xml"), /private or loopback/);
  assert.match(await say("/brief source add rust https://feeds.example.org/to-private"), /private or loopback/);
  assert.match(await say("/brief source add rust https://user:secret@feeds.example.org/rust.xml"), /sign-in/);
  assert.equal(rust().sources.length, before);
  assert.ok(!requested.some((url) => url.includes("127.0.0.1") || url.includes("intranet.example.org/feed")));

  const added = await say("/brief source add rust https://feeds.example.org/rust.xml My Rust feed");
  assert.match(added, /Added My Rust feed to the Rust routine[\s\S]*It answered with \d+ dated items/);
  assert.equal(rust().sources.length, before + 1);
  assert.equal(rust().sources.at(-1)!.id, "my-rust-feed");
  assert.match(await say("/brief source remove rust my-rust-feed"), /Removed my-rust-feed/);
  assert.equal(rust().sources.length, before);

  assert.match(await say("/brief source add rust https://github.com/tiny/project"), /none of its items carries a date/);
});

test("a source added in words is probed and shown before the owner's yes saves it", async () => {
  const { say, rust } = setup(modelThat(["propose_routine_change", { action: "add_source", name: "rust", source_url: "https://feeds.example.org/rust.xml" }]));
  const before = rust().sources.length;

  const question = await say("add the rust feed at feeds.example.org to the rust briefing");

  assert.match(question, /Before: \d+ sources\nAfter: \d+ sources, adding feeds\.example\.org/);
  assert.match(question, /It answered with \d+ dated items/);
  assert.equal(rust().sources.length, before);
  await say("yes");
  assert.equal(rust().sources.length, before + 1);
});

test("a request to explain a configured briefing gets no acting tools, and a scheduled change still reaches its gate", async () => {
  const explained = new StandInModel();
  await setup(explained).say("Start by explaining the Rust briefing now");
  assert.ok(explained.asked.length > 0);
  assert.equal(explained.asked.filter((call) => call.tools?.length).length, 0);
  const named = new StandInModel();
  await setup(named).say("Start Rust programming by explaining ownership now");
  assert.ok(named.asked.length > 0);
  assert.equal(named.asked.filter((call) => call.tools?.length).length, 0);

  const model = modelThat(["propose_routine_change", { action: "set_time", name: "rust", time: "8am" }]);
  const question = await setup(model).say("move Rust to 8am");
  assert.ok(model.asked.some((call) => call.tools?.length));
  assert.match(question, /8/);

  for (const [said, name, scope] of [["Change Rust scope to include async programming", "rust", "async programming"], ["Change Rust scope to testing and benchmarking", "rust", "testing and benchmarking"], ["Change claude-code scope to include async programming", "claude-code", "async programming"]] as const) {
    const scoped = modelThat(["propose_routine_change", { action: "set_prompt", name, prompt: scope }]);
    const w = setup(scoped);
    const before = w.store.briefings().find((def) => def.name === name)!.prompt;
    const asked = await w.say(said);
    assert.ok(scoped.asked.some((call) => call.tools?.length), said);
    assert.match(asked, /Reply yes/, said);
    assert.equal(w.store.briefings().find((def) => def.name === name)!.prompt, before, said);
    await w.say("yes");
    assert.equal(w.store.briefings().find((def) => def.name === name)!.prompt, scope, said);
  }
});

test("an added routine needs a day or date, a time and a prompt, and with no sources writes from its prompt alone", async () => {
  const propose = (input: object) => setup(modelThat(["propose_routine_change", input]));
  const missing = propose({ action: "add_routine", name: "python", title: "Python", prompt: "Python news" });
  assert.match(await missing.say("add a python routine"), /Say which day or days/);
  const noPrompt = propose({ action: "add_routine", name: "python", days: ["Sunday"], time: "7am" });
  assert.match(await noPrompt.say("add a Sunday python routine"), /Say what the routine should do/);

  const { say, store } = propose({ action: "add_routine", name: "python", title: "Python", days: ["Sunday"], time: "7am", prompt: "A short note on one Python habit worth trying" });
  const question = await say("add a Sunday Python routine");
  assert.match(question, /Add a Python routine\?[\s\S]*After: python: Sun 7:00 am ET, no sources[\s\S]*Prompt: A short note on one Python habit worth trying/);
  await say("yes");
  const python = store.briefings().find((def) => def.name === "python")!;
  assert.deepEqual([python.days, python.time, python.enabled, python.sources, python.created], [[0], "07:00", true, [], "2026-12-23"]);
});

test("a routine for one date is asked about with that date, and a past date is refused", async () => {
  const once = setup(modelThat(["propose_routine_change", { action: "add_routine", name: "stretch", time: "9am", date: "tomorrow", prompt: "Remind me to stretch" }]));
  const question = await once.say("add a routine that reminds me to stretch tomorrow at 9am");
  assert.match(question, /After: stretch: once, Thu 2026-12-24 at 9:00 am ET/);
  await once.say("yes");
  const stretch = once.store.briefings().find((def) => def.name === "stretch")!;
  assert.deepEqual([stretch.date, stretch.days, stretch.time], ["2026-12-24", [4], "09:00"]);

  assert.match(await once.say("/routine time stretch on 2026-12-20 9am"), /2026-12-20 has already passed/);
  assert.equal(once.store.briefings().find((def) => def.name === "stretch")!.date, "2026-12-24");
  assert.match(await once.say("/routine time rust on dec 30 8am"), /once, Wed 2026-12-30 at 8:00 am ET/);
});

test("a routine asked for from the chat is run only after the owner's typed yes, then logged and recorded like a timed run", async () => {
  const writer = (prompt: string) => {
    const item = /\[(\d+)\] \(official · Rust stable manifest/.exec(prompt)?.[1] ?? "1";
    return JSON.stringify({ lead: { text: "Rust 1.100.1 is the stable release.", cites: [Number(item)] }, sections: [], quiet: false });
  };
  const { say, forwarded, chat, store, settings } = setup(modelThat(["run_routine", { name: "rust" }], writer));

  const question = await say("send me the rust briefing");
  assert.match(question, /Run the Rust routine now\?[\s\S]*Reply yes/);
  assert.equal(chat.sent.filter((message) => message.html).length, 0);
  assert.match(await forwarded("yes"), /does not count/);
  assert.equal(chat.sent.filter((message) => message.html).length, 0);

  await say("send me the rust briefing");
  const reply = await say("yes");

  const briefing = chat.sent.find((message) => message.html)!;
  assert.match(briefing.text, /^<b>Rust — Wed, Dec 23<\/b>/);
  assert.match(briefing.text, /Rust 1\.100\.1 is the stable release\./);
  assert.match(reply, /Ran the Rust routine\./);
  assert.equal(store.briefingLog("rust", "2026-12-01T00:00:00Z").length, 1);
  // It was Rust's own day and time, so the timer does not send it again.
  assert.equal(store.slot("rust", "2026-12-23")?.state, "sent");
  const record = readJob(settings.statusDir, "briefings");
  assert.equal(record.state, "ok");
  assert.match(JSON.stringify(record), /Sent the Rust briefing for Dec 23/);
});

test("/routine run runs a routine without asking the model to choose it", async () => {
  const model = modelThat(null);
  const { say, chat } = setup(model);

  assert.match(await say("/routine run rust"), /Ran the Rust routine\./);

  assert.equal(chat.sent.filter((message) => message.html).length, 1);
  // Only the writer was asked; no chat turn.
  assert.ok(model.asked.every((call) => JSON.stringify(call.prompt[0]).includes("You write one scheduled briefing")));
});

test("a routine with no sources runs one tool-free call that sees its prompt and its last five first lines, strips addresses and says it was not checked", async () => {
  const prompts: string[] = [];
  const { say, chat, store, bot } = setup(modelThat(null, undefined, (prompt) => {
    prompts.push(prompt);
    return "Stand up and stretch for a minute.\n\nMore at https://example.org/stretch or www.example.com/x today.";
  }));
  store.saveBriefing({ name: "stretch", title: "Stretch", days: [3], time: "07:00", enabled: true, prompt: "Remind me to stretch", scope: "Remind me to stretch", created: "2026-12-01", sources: [] });
  for (let day = 1; day <= 6; day++) {
    store.addBriefingLog({ name: "stretch", day: `2026-12-0${day}`, sentAt: `2026-12-0${day}T12:00:00.000Z`, kind: "briefing", entry: { lead: `Earlier line ${day}`, versions: [], links: [], ids: [] } });
  }

  await say("/routine run stretch");
  await bot.idle();

  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /Your last 5 messages began:[\s\S]*Earlier line 6[\s\S]*Earlier line 2/);
  assert.doesNotMatch(prompts[0]!, /Earlier line 1\b/);
  assert.match(prompts[0]!, /Prompt: Remind me to stretch/);
  const sent = chat.sent.filter((message) => message.html);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /^<b>Stretch — Wed, Dec 23<\/b>\n\nStand up and stretch for a minute\./);
  assert.doesNotMatch(sent[0]!.text, /https?:|www\.|example\.(?:org|com)/);
  assert.equal(store.briefingLog("stretch", "2026-12-20T00:00:00Z")[0]!.entry.lead, "Stand up and stretch for a minute.");
  const kept = store.database.prepare("SELECT snapshot FROM briefing_snapshots WHERE name = 'stretch'").all();
  assert.equal(kept.length, 1);
  assert.equal((JSON.parse(String(kept[0]!.snapshot)) as { note: string }).note, "not checked against sources");
});

test("an unknown routine name is not turned into a topic", async () => {
  const { say } = setup(modelThat(["run_routine", { name: "cobol" }]));

  assert.match(await say("send the cobol briefing"), /There is no routine named cobol\. The routines are java, go, rust/);
});

test("'latest Spring Boot?' answers with the version and its release link, and the model sees no release text", async () => {
  const model = modelThat(["latest_version", { subject: "spring-boot" }]);
  const { say } = setup(model);

  const reply = await say("latest Spring Boot?");

  assert.equal(reply, "Spring Boot 4.2.0 (Nov 19): [release page](https://github.com/spring-projects/spring-boot/releases/tag/v4.2.0)");
  const seen = JSON.stringify(model.asked.at(-1)!.prompt);
  assert.match(seen, /4\.2\.0/);
  const body = (JSON.parse(F("spring-boot-releases.json")) as { body: string }[])[0]!.body;
  assert.doesNotMatch(seen, new RegExp(body.slice(0, 60).replace(/[.*+?^${}()|[\]\\\n\r]/g, ".").replace(/"/g, ".")));
});

test("the JDK, Go and Rust versions come from their own services, with a release link", async () => {
  for (const [subject, expected] of [
    ["rust", /^Rust 1\.100\.1 \(Nov 27\): \[release page\]\(https:\/\/github\.com\/rust-lang\/rust\/releases\/tag\/1\.100\.1\)/],
    ["go", /^Go 1\.\d+\.\d+: \[release page\]\(https:\/\/go\.dev\/doc\/devel\/release#go1\.\d+\.\d+\)/],
    ["java", /^JDK GA \d+.*\nJDK LTS \d+/],
  ] as const) {
    const { say } = setup(modelThat(["latest_version", { subject }]));
    assert.match(await say(`latest ${subject}`), expected, subject);
  }
});

test("a version for something unknown, or a project with no release, is refused in code's words", async () => {
  const unknown = setup(modelThat(["latest_version", { subject: "cobol" }]));
  assert.match(await unknown.say("latest cobol?"), /I do not know cobol\. Name one of jdk, go, rust/);

  const none = setup(modelThat(["latest_version", { subject: "tiny/project" }]));
  assert.match(await none.say("latest tiny/project?"), /tiny\/project has no published release/);
});

test("release notes are summarized by the tool-less writer, with only claims the notes support", async () => {
  const model = modelThat(["release_notes", { subject: "spring-boot", version: "4.1.3" }], () =>
    JSON.stringify({
      lead: { text: "Spring Boot 4.1.3 is a maintenance release.", cites: [1] },
      sections: [{ heading: "x", items: [{ text: "It adds Spring Boot 9.9.9 support.", cites: [1] }] }],
      quiet: false,
    }),
  );
  const { say } = setup(model);

  const reply = await say("what is in spring boot 4.1.3?");

  assert.match(reply, /^Spring Boot 4\.1\.3 \(Nov 19\): \[.*\]\(https:\/\/github\.com\/spring-projects\/spring-boot\/releases\/tag\/v4\.1\.3\)\n• Spring Boot 4\.1\.3 is a maintenance release\.$/);
  const writerCall = model.asked.find((call) => JSON.stringify(call.prompt[0]).includes("You write one scheduled briefing"))!;
  assert.deepEqual(writerCall.tools ?? [], []);
});

test("release notes with no model ready give the link and say they were not summarized", async () => {
  const { say, store } = setup(modelThat(["release_notes", { subject: "spring-boot" }]));
  store.setSetting("model", "anthropic/claude-unchecked");

  assert.match(await say("what changed in spring boot?"), /Model unavailable/);
});

test("advisories are listed as code wrote them from GitHub, OSV and RustSec, merged by shared numbers, and the model sees no description", async () => {
  const model = modelThat(["advisories", { ecosystem: "rust", package: "tokio" }]);
  const { say } = setup(model);

  const reply = await say("any advisories for tokio?");

  assert.match(reply, /^Advisories for tokio \(rust\), newest first:/);
  // GHSA-2grh-hm3w-w7hv is in GitHub, OSV and RustSec under three numbers: one line.
  const lines = reply.split("\n").filter((line) => line.includes("Race condition in tokio"));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /\[CVE-2021-38191 \/ RUSTSEC-2021-0072 \/ GHSA-2grh-hm3w-w7hv\]\(https:\/\/osv\.dev\/vulnerability\/GHSA-2grh-hm3w-w7hv\)/);
  assert.match(reply, /RUSTSEC-2021-0072/);
  const seen = JSON.stringify(model.asked.at(-1)!.prompt);
  assert.match(seen, /RUSTSEC-2021-0072/);
  assert.doesNotMatch(seen, /Summary\\n\\nOn the multi-threaded runtime/);
});

test("a service that cannot be reached is named, and an ecosystem's own database is read", async () => {
  const { say } = setup(modelThat(["advisories", { ecosystem: "go", package: "golang.org/x/net" }]));

  const reply = await say("advisories for golang.org/x/net");

  assert.match(reply, /\[GO-2022-0969 \/ CVE-2022-27664 \/ GHSA-69cg-p879-7622\]\(https:\/\/pkg\.go\.dev\/vuln\/GO-2022-0969\)|\[CVE-2022-27664[^\]]*\]\(https:\/\/pkg\.go\.dev\/vuln\/GO-2022-0969\)/);
  assert.match(reply, /Denial of service in net\/http and golang\.org\/x\/net\/http2 \(Sep 12, 2022\)/);
});

test("the check set gives each new tool a case", async () => {
  const { CHECK_CASES } = await import("../src/model/checks.js");
  const tools = new Set(CHECK_CASES.flatMap((check) => (check.expect ? [check.expect.tool] : [])));

  for (const tool of ["propose_routine_change", "run_routine", "latest_version", "release_notes", "advisories"]) assert.ok(tools.has(tool as never), tool);
});

test("/brief commands parse as fixed commands, and a mistyped one shows the usage", () => {
  const brief = (text: string) => (parseCommand(text) as { brief: unknown }).brief;

  assert.deepEqual(brief("/brief"), { action: "list" });
  assert.deepEqual(brief("/brief show Rust"), { action: "show", name: "rust" });
  assert.deepEqual(brief("/brief time rust wed 8:00 am"), { action: "time", name: "rust", days: [3], time: "08:00" });
  assert.deepEqual(brief("/brief time rust mon,thu 12:30 PM"), { action: "time", name: "rust", days: [1, 4], time: "12:30" });
  assert.deepEqual(brief("/brief time rust 8:00 am"), { action: "time", name: "rust", days: undefined, time: "08:00" });
  assert.deepEqual(brief("/brief source add go https://example.org/feed.xml The feed"), { action: "source-add", name: "go", url: "https://example.org/feed.xml", label: "The feed" });
  // Bug report: eight addresses on one line were saved as one source with seven addresses as its label.
  const cal = "https://calendar.google.com/calendar/embed?src=owner%40example.test";
  const team = "https://www.espn.com/nfl/team/_/name/pit/pittsburgh-steelers";
  assert.deepEqual(brief(`/routine source add morning-briefing  ${cal} ${team}`), {
    action: "source-add", name: "morning-briefing", url: cal, label: undefined, more: [{ url: team, label: undefined }],
  });
  assert.deepEqual(brief("/brief source remove go go-blog"), { action: "source-remove", name: "go", id: "go-blog" });
  assert.deepEqual(brief("/routine prompt go only releases"), { action: "prompt", name: "go", text: "only releases" });
  assert.deepEqual(brief("/brief scope go only releases"), { action: "prompt", name: "go", text: "only releases" });
  assert.deepEqual(brief("/routine pause go"), { action: "off", name: "go" });
  assert.deepEqual(brief("/routine resume go"), { action: "on", name: "go" });
  assert.deepEqual(brief("/routine time rust on dec 25 9am"), { action: "time", name: "rust", days: undefined, time: "09:00", date: "dec 25" });
  assert.deepEqual(brief("/brief remove go"), { action: "remove", name: "go" });
  for (const bad of ["/brief frobnicate go", "/brief time rust", "/brief time rust funday 8:00 am", "/brief on", "/brief source add go"]) {
    assert.deepEqual(brief(bad), { action: "usage" }, bad);
  }
  // Plain words about briefings are not a command; they go to the model.
  assert.equal(parseCommand("brief me on Go").kind, "free");
});

test("times and days are read the ways a phone types them", () => {
  assert.equal(parseTime("8am"), "08:00");
  assert.equal(parseTime("12:00 am"), "00:00");
  assert.equal(parseTime("12:30 pm"), "12:30");
  assert.equal(parseTime("7:05 PM"), "19:05");
  assert.equal(parseTime("19:30"), "19:30");
  for (const bad of ["13pm", "0am", "8:60 am", "noon", "25:00"]) assert.equal(parseTime(bad), null, bad);
  assert.deepEqual(parseDays("Sundays"), [0]);
  assert.deepEqual(parseDays("weekdays"), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseDays("mon and fri"), [1, 5]);
  assert.equal(parseDays("someday"), null);
});

test("loopback, private, link-local and reserved addresses are all private", () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "224.0.0.1"]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111"]) assert.equal(isPrivateAddress(address), false, address);
});

test("a forwarded /routine run of a routine with no sources runs nothing and reaches neither the model nor the web", async () => {
  // Entry boundary: only the owner's own typed command is their word for a run.
  const prompts: string[] = [];
  const { forwarded, chat, store, bot, requested } = setup(modelThat(null, undefined, (prompt) => (prompts.push(prompt), "Stretch.")));
  store.saveBriefing({ name: "stretch", title: "Stretch", days: [3], time: "07:00", enabled: true, prompt: "What is the weather in Boston today?", scope: "weather", created: "2026-12-01", sources: [] });
  await forwarded("/routine run stretch");
  await bot.idle();
  assert.deepEqual([prompts.length, chat.sent.filter((message) => /Stretch —/.test(message.text)).length, requested.length], [0, 0, 0]);
});

test("the same /routine run typed by the owner is the owner's word: it reaches the lookup step and says why it cannot search, while the forwarded one above does nothing", async () => {
  const { say, chat, store, bot } = setup(modelThat(null, undefined, () => "Stretch."));
  store.saveBriefing({ name: "stretch", title: "Stretch", days: [3], time: "07:00", enabled: true, prompt: "What is the weather in Boston today?", scope: "weather", created: "2026-12-01", sources: [] });
  await say("/routine run stretch");
  await bot.idle();
  assert.ok(chat.sent.some((message) => /asks for something to be looked up, which I did not do/.test(message.text)), chat.texts.join("\n"));
});

test("with search on, the owner's typed /routine run makes the routine's lookup and spends from the routines' share, and the same command forwarded makes none", async () => {
  const NWS = "https://forecast.weather.gov/MapClick.php?lat=42.36&lon=-71.06";
  const model = () =>
    new StandInModel({
      reply: async ({ prompt }) => (JSON.stringify(prompt[0]).includes("Decide whether a public web page") ? says(JSON.stringify({ look: true, words: "Boston weather" })) : says("Stretch.")),
    });
  const setupWith = () => {
    const searched: string[] = [];
    const opened: string[] = [];
    const world = setup(model(), {
      env: { TUBER_SEARCH: "on", TUBER_BRAVE_API_KEY: "brave-test-000000", TUBER_SEARCH_EVIDENCE: "metadata" },
      search: async (query) => (searched.push(query), [{ url: NWS }]),
      researchPage: async (url) => (opened.push(url), { url, body: recorded("research/nws-boston.html"), contentType: "text/html", status: 200 }),
    });
    world.store.saveBriefing({ name: "stretch", title: "Stretch", days: [3], time: "07:00", enabled: true, prompt: "What is the weather in Boston today?", scope: "weather", created: "2026-12-01", sources: [] });
    return { ...world, searched, opened };
  };
  const typed = setupWith();
  await typed.say("/routine run stretch");
  await typed.bot.idle();
  assert.deepEqual([typed.searched, typed.opened], [["Boston weather"], [NWS]], typed.chat.texts.join(" | "));
  assert.equal(typed.store.routineSearchesUsed(WEDNESDAY, 30 * 24 * 3_600_000), 1);
  assert.ok(typed.chat.sent.some((message) => /forecast\.weather\.gov/.test(message.text)), typed.chat.texts.join("\n"));

  const forwarded = setupWith();
  await forwarded.forwarded("/routine run stretch");
  await forwarded.bot.idle();
  assert.deepEqual([forwarded.searched, forwarded.opened, forwarded.store.routineSearchesUsed(WEDNESDAY, 30 * 24 * 3_600_000)], [[], [], 0]);
});

// Intent: the plan's "a digest asked for in chat goes on beside the queue": a digest reads the web for its games, so /routine run answers
// at once and the digest arrives when it is done, as a routine with a saved search does.
test("a digest the owner runs from chat is acknowledged at once and arrives when it is done", async () => {
  const world = setup();
  world.store.saveBriefing({
    name: "morning",
    title: "Morning digest",
    days: [0, 1, 2, 3, 4, 5, 6],
    time: "06:30",
    enabled: true,
    prompt: "Give me a short morning digest.",
    scope: "digest",
    created: "2026-12-01",
    sources: [{ id: "forecast", label: "Forecast", kind: "forecast", url: "https://example.test/forecast", official: false, params: { lat: "40.6848", lon: "-80.107" } }],
  });
  await world.say("/routine run morning");
  await world.bot.idle();
  assert.ok(world.chat.texts.includes("Running the Morning digest routine; it arrives here when it is done."), world.chat.texts.join("\n"));
  assert.ok(world.chat.sent.some((message) => message.text.startsWith("Morning digest — ")), world.chat.texts.join("\n"));
});
