import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { Bot } from "../src/bot.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { checkKey } from "../src/model/checks.js";
import { parseSpec, type ModelSpec } from "../src/model/providers.js";
import { parseEngineOutput } from "../src/last30/engine.js";
import type { RunEngine } from "../src/last30/engine.js";
import type { GoogleCalls } from "../src/videos.js";
import { config, FakeChat, ledger, Library, OWNER } from "./fakes.js";
import { says } from "./models.js";
import { fixture } from "./sources.js";

// Intent: the approved plan's part "Answer what happened in the last 30 days from Telegram" (the owner's ask: "Integrate
// the last 30 days skill into tuber"): only the owner's own typed message, never in a paid trial, starts a 30-day answer;
// it is acknowledged at once, answered under its own question within 3 minutes, runs beside the queue so other messages
// are answered meanwhile, and /new drops it.

const NOW = Date.parse("2026-12-20T01:00:00.000Z");
const spec = parseSpec("anthropic/claude-opus-5.5")!;
const NOT_TYPED = {
  forward_origin: { type: "user", date: 1797500000, sender_user: { id: 999, is_bot: false, first_name: "Ada" } },
  via_bot: { id: 1234, is_bot: true, first_name: "Quotes", username: "quotes_bot" },
};
const youtube = JSON.parse(fixture("last30/youtube-home-assistant.json")) as { search: unknown; videos: unknown; comments: Record<string, unknown> };

interface World {
  bot: Bot;
  chat: FakeChat;
  model: MockLanguageModelV4;
  engine: { asked: { topic: string; subreddits: string[] }[]; hold?: Promise<void> };
  installed: { yes: boolean };
  prompts: string[];
  store: ReturnType<typeof ledger>;
  calls: { google: number };
}

function world(env: NodeJS.ProcessEnv = {}, empty?: { youtube: Promise<void> }): World {
  const settings = config(env);
  const store = ledger();
  store.recordCheck(spec.id, checkKey(settings, spec), true, "2026-12-15T00:00:00Z");
  const chat = new FakeChat();
  const library = new Library();
  const prompts: string[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      const system = JSON.stringify(prompt[0]);
      const sent = (prompt.at(-1)!.content as { text: string }[]).map((part) => part.text).join("");
      prompts.push(sent);
      if (system.includes("name Reddit communities")) return says('{"subreddits": ["homeassistant"]}');
      if (system.includes("summarize what happened")) {
        const number = /^\[(\d+)\] .*Critical security update in Home Assistant 2026\.12\.2/m.exec(sent)![1];
        return says(JSON.stringify({ lead: { text: "Home Assistant 2026.12.2, a critical security update, came out in December.", cites: [Number(number)] }, claims: [] }));
      }
      return says("Chat reply.");
    },
  });
  const engine: World["engine"] = { asked: [] };
  const run: RunEngine = async (request) => {
    engine.asked.push(request);
    await engine.hold;
    if (empty) throw new Error("the engine found nothing");
    return parseEngineOutput(fixture("last30/engine-home-assistant.json"), NOW);
  };
  const installed = { yes: true };
  const calls = { google: 0 };
  const google: GoogleCalls = {
    call: async <T>(url: string) => {
      calls.google++;
      if (empty) {
        await empty.youtube;
        return { items: [] } as T;
      }
      const path = new URL(url).pathname;
      return (path.endsWith("/search") ? youtube.search : path.endsWith("/videos") ? youtube.videos : { items: [] }) as T;
    },
  };
  const feed = (async (input: string | URL | Request) => new Response(empty ? "<rss><channel></channel></rss>" : String(input).startsWith("https://news.google.com/") ? fixture("last30/google-news-home-assistant.xml") : fixture("last30/bing-news-home-assistant.xml"))) as typeof fetch;
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate: new DeleteGate(library, store, settings.readingLiteUrl, () => NOW),
    ledger: store,
    ownerId: OWNER,
    modelFor: (_spec: ModelSpec) => ({ model, reasoning: "low" }),
    now: () => NOW,
    last30: { engine: run, installed: () => installed.yes, fetch: feed, google },
  });
  return { bot, chat, model, engine, installed, prompts, store, calls };
}

test("a typed /last30days is acknowledged at once and answered under its own question with fetched links", async () => {
  const w = world();
  const update = w.chat.says("/last30days home assistant");
  await w.bot.handle(update);
  assert.match(w.chat.texts[0]!, /^Researching the last 30 days of that\./);
  await w.bot.idle();
  assert.equal(w.chat.sent.length, 2);
  const answer = w.chat.sent[1]!;
  assert.equal(answer.replyTo, update.message!.message_id);
  assert.match(answer.text, /^Last 30 days: home assistant\n\nHome Assistant 2026\.12\.2/);
  assert.match(answer.text, /https:\/\/www\.home-assistant\.io\/blog\/2026\/12\/11\/critical-security-update-in-home-assistant-2026-12-2\//);
  assert.deepEqual(w.engine.asked, [{ topic: "home assistant", subreddits: ["homeassistant"] }]);
});

test("the same question in plain words is answered the same way, and one that names no period is not", async () => {
  const w = world();
  await w.bot.handle(w.chat.says("What happened with Home Assistant in the last 30 days?"));
  await w.bot.idle();
  assert.equal(w.chat.sent.length, 2);
  assert.deepEqual(w.engine.asked, [{ topic: "home assistant", subreddits: ["homeassistant"] }]);
  await w.bot.handle(w.chat.says("what happened with Home Assistant?"));
  await w.bot.idle();
  assert.equal(w.engine.asked.length, 1);
});

test("a forwarded or inline-bot message starts nothing", async () => {
  for (const [mark, value] of Object.entries(NOT_TYPED)) {
    const w = world();
    const update = w.chat.says("/last30days home assistant");
    Object.assign(update.message!, { [mark]: value });
    await w.bot.handle(update);
    await w.bot.idle();
    assert.equal(w.chat.sent.length, 1, mark);
    assert.match(w.chat.texts[0]!, /starts only from a message you type yourself/, mark);
    assert.deepEqual(w.engine.asked, [], mark);
    assert.equal(w.prompts.length, 0, mark);
  }
});

test("off, a paid trial, a missing engine, no topic and a topic with an email address each answer once and start nothing", async () => {
  const cases: [NodeJS.ProcessEnv, string, RegExp, boolean?][] = [
    [{ TUBER_LAST30DAYS: "off" }, "/last30days rust", /off on this install/],
    [{ TUBER_TRIAL: "on" }, "/last30days rust", /not run in a paid trial/],
    [{}, "/last30days rust", /engine is not installed/, false],
    [{}, "/last30days", /Which topic\?/],
    [{}, "/last30days rust for dana@example.com", /email address/],
  ];
  for (const [env, text, expected, installed] of cases) {
    const w = world(env);
    w.installed.yes = installed ?? true;
    await w.bot.handle(w.chat.says(text));
    await w.bot.idle();
    assert.equal(w.chat.sent.length, 1, text);
    assert.match(w.chat.texts[0]!, expected, text);
    assert.deepEqual(w.engine.asked, [], text);
    assert.ok(w.prompts.every((sent) => !sent.includes("dana@example.com")), text);
  }
});

test("while a 30-day question runs, another message is answered at once and a second question waits its turn", async () => {
  const w = world();
  let release!: () => void;
  w.engine.hold = new Promise<void>((resolve) => (release = resolve));
  await w.bot.handle(w.chat.says("/last30days home assistant"));
  await w.bot.handle(w.chat.says("status"));
  assert.match(w.chat.texts[1]!, /^tuber /);
  await w.bot.handle(w.chat.says("/last30days rust"));
  assert.match(w.chat.texts[2]!, /still looking something up/);
  release();
  await w.bot.idle();
  assert.equal(w.chat.sent.length, 4);
  assert.match(w.chat.texts[3]!, /^Last 30 days: home assistant/);
});

test("/new while a 30-day question runs drops its answer", async () => {
  const w = world();
  let release!: () => void;
  w.engine.hold = new Promise<void>((resolve) => (release = resolve));
  await w.bot.handle(w.chat.says("/last30days home assistant"));
  await w.bot.handle(w.chat.says("/new"));
  const before = w.chat.sent.length;
  release();
  await w.bot.idle();
  assert.equal(w.chat.sent.length, before);
});

// Intent: a 30-day question's fetched posts and headlines go only to the model company it began under: a setting
// changed outside chat while the engine runs stops the writer call, and switching back does not revive it.
test("a model company change outside chat while the engine runs stops the 30-day writer call, even after switching back", async () => {
  const w = world();
  w.store.setSetting("model", spec.id);
  let release!: () => void;
  w.engine.hold = new Promise<void>((resolve) => (release = resolve));
  await w.bot.handle(w.chat.says("/last30days home assistant"));
  const before = w.chat.sent.length;
  w.store.setSetting("model", "google/gemini-3.8-flash");
  release();
  await w.bot.idle();
  w.store.setSetting("model", spec.id);

  assert.equal(w.prompts.some((prompt) => /^\[\d+\] /m.test(prompt)), false, "the writer was sent fetched items");
  assert.equal(w.chat.sent.length, before);
});

// Intent: a canceled 30-day job stays canceled when the setting is switched back before its last source answers and the
// result needs no writer call; the completed turn from before is kept and nothing new is sent or stored.
test("a 30-day job canceled by a model change stays canceled when the model is switched back before YouTube answers with nothing", async () => {
  let release!: () => void;
  const w = world({}, { youtube: new Promise<void>((resolve) => (release = resolve)) });
  w.store.recordCheck("google/gemini-3.8-flash", checkKey(config({}), parseSpec("google/gemini-3.8-flash")!), true, "2026-12-15T00:00:00Z");
  await w.bot.handle(w.chat.says("hello there"));
  const turns = w.bot["memory"].turns(OWNER, NOW).length;
  assert.ok(turns > 0, "no completed turn to keep");
  await w.bot.handle(w.chat.says("/last30days home assistant"));
  // The engine and news have answered; only YouTube is pending when the job is canceled.
  await new Promise((resolve) => setTimeout(resolve, 100));
  await w.bot.handle(w.chat.says("model google/gemini-3.8-flash"));
  await w.bot.handle(w.chat.says(`model ${spec.id}`));
  const before = w.chat.sent.length;
  release();
  await w.bot.idle();

  assert.equal(w.chat.sent.length, before, w.chat.texts.slice(before).join(" | "));
  assert.equal(w.bot["memory"].turns(OWNER, NOW).length, turns);
});

test("a 30-day question does not wait for a routine that holds only the browser, and while it runs it holds the engine and not the browser", async () => {
  const w = world();
  const routine = w.store.holdWeb("browser", "routine", NOW, 240_000);
  await w.bot.handle(w.chat.says("/last30days home assistant"));
  // Bounded: a question that wrongly waited for the browser would otherwise leave the test waiting for it.
  for (let waited = 0; w.engine.asked.length === 0 && waited < 2000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(w.engine.asked.length, 1, "the engine was asked while a routine held the browser");
  await w.bot.handle(w.chat.says("/new"));
  w.store.releaseWeb("browser", "routine", "token" in routine ? routine.token : "");

  const running = world();
  let release!: () => void;
  running.engine.hold = new Promise<void>((resolve) => (release = resolve));
  await running.bot.handle(running.chat.says("/last30days home assistant"));
  assert.deepEqual(running.store.holdWeb("engine", "routine", NOW, 240_000), { blocker: "chat" });
  assert.ok("token" in running.store.holdWeb("browser", "routine", NOW, 240_000));
  release();
  await running.bot.idle();
});

test("a 30-day question cancelled while a routine holds the engine asks the engine nothing and starts no YouTube request", async () => {
  // Chat-first decision: the question waits for the routine's run; cancelling it there must not start work afterwards.
  const w = world();
  const routine = w.store.holdWeb("engine", "routine", NOW, 240_000);
  await w.bot.handle(w.chat.says("/last30days home assistant"));
  await w.bot.handle(w.chat.says("/new"));
  w.store.releaseWeb("engine", "routine", "token" in routine ? routine.token : "");
  await w.bot.idle();
  assert.deepEqual(w.engine.asked, []);
  assert.deepEqual([w.prompts.length, w.calls.google], [0, 0]);
});
