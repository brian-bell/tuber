import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { Bot } from "../src/bot.js";
import { CHAT_INSTRUCTIONS } from "../src/chat/answer.js";
import { render, select } from "../src/chat/context.js";
import { chatScope } from "../src/chat/scope.js";
import { ChatMemory, CHAT_LIMITS } from "../src/chat/memory.js";
import { isOperational } from "../src/chat/route.js";
import { loadConfig } from "../src/config.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { Ledger, SNAPSHOT_KEEP } from "../src/ledger.js";
import { renderBriefing, renderList } from "../src/briefings/render.js";
import { CHECK_CASES, suiteVersion } from "../src/model/checks.js";
import type { ModelSpec } from "../src/model/providers.js";
import { config, FakeChat, ledger, Library, OWNER } from "./fakes.js";
import { calls, says } from "./models.js";
import { fixture } from "./sources.js";

// Intent: the approved plan for tuber's conversational chat (part 1, "Make
// Tuber remember conversations and briefings"), from the owner's ask: "the chat
// to be fluid and conversational ... after a digest, i might want to ask
// questions ... basically it should work like any LLM chat with a running
// context". Its terms: the chat route has no tools; a briefing is indexed by its
// Telegram message and a reply to it, or the one recent briefing, is what a
// question is about; 12 exchanges, 24 hours and 8 KiB are carried at most, only
// of the topic the message belongs to; /new, a provider change and a restart
// behave as the plan says; the route that has tools never sees a transcript.

// 7:05 AM on Wednesday 2026-12-23 in New York.
const WEDNESDAY = Date.parse("2026-12-23T12:05:00.000Z");
const HOUR = 3_600_000;
const BLOG = "https://blog.rust-lang.org/feed.xml";

const web: typeof fetch = async (input) => {
  const url = String(input);
  if (url.includes("blog.rust-lang.org")) return new Response(fixture("briefings/rust-blog-feed.xml"));
  if (url.includes("reddit.com")) return new Response("blocked", { status: 403 });
  return new Response("not found", { status: 404 });
};

const SOURCES = [
  { id: "blog", label: "Rust Blog", kind: "feed" as const, url: BLOG, official: true },
  { id: "reddit", label: "Reddit r/rust", kind: "reddit" as const, url: "https://www.reddit.com/r/rust/new.json?limit=25", official: false, optional: true },
];

interface World {
  store: Ledger;
  // Where the ledger's file is, so a restart can open it again.
  dir: string;
  chat: FakeChat;
  library: Library;
  model: MockLanguageModelV4;
  clock: { at: number };
  specs: string[];
  // Answers a model call itself when set, so a test can make one slow, fail or call a tool.
  script: { answer?: (prompt: unknown[]) => Promise<ReturnType<typeof says> | undefined> | ReturnType<typeof says> | undefined };
}

function world(): World {
  const dir = mkdtempSync(join(tmpdir(), "tuber-chat-"));
  const store = Ledger.open(dir);
  for (const spec of ["anthropic:claude-opus-5-5", "anthropic:claude-sonnet-5-5", "openai:gpt-5.6-terra"]) store.recordCheck(spec, suiteVersion(), true, "2026-12-15T00:00:00Z");
  store.setSetting("briefings_seeded", "2026-12-23");
  for (const [name, title] of [["rustblog", "Rust blog"], ["langnews", "Language news"]] as const) {
    store.saveBriefing({ name, title, days: [3], time: "07:00", enabled: true, scope: "Rust language updates", sources: SOURCES });
  }
  let said = 0;
  const script: World["script"] = {};
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      const scripted = await script.answer?.(prompt);
      if (scripted) return scripted;
      const system = JSON.stringify(prompt[0]);
      if (system.includes("You write one technical briefing")) return says(JSON.stringify({ lead: { text: "Rustup 1.29.4 is out.", cites: [1] }, sections: [], quiet: false }));
      if (system.includes("chatting with one person")) return says(`Chat reply ${++said}`);
      return prompt.at(-1)!.role === "tool" ? says("Done.") : says("Tool route reply");
    },
  });
  return { store, dir, chat: new FakeChat(), library: new Library(), model, clock: { at: WEDNESDAY }, specs: [], script };
}

const scopeOf = (w: World, provider: string) => chatScope(config(), w.store, OWNER, provider);

// The process is gone and the files are not: the ledger is opened again from its file.
function restart(w: World): void {
  w.store.close();
  w.store = Ledger.open(w.dir);
}

// A bot over the world; a second one over the same world is a restart.
function boot(w: World, env: NodeJS.ProcessEnv = {}): Bot {
  const settings = config({ OPENAI_API_KEY: "sk-openai-test-000000", ...env });
  return new Bot({
    config: settings,
    chat: w.chat,
    client: w.library,
    importer: new Importer(w.library, w.store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate: new DeleteGate(w.library, w.store, settings.readingLiteUrl, () => w.clock.at),
    ledger: w.store,
    ownerId: OWNER,
    modelFor: (spec: ModelSpec) => {
      w.specs.push(spec.id);
      return { model: w.model, reasoning: "low" };
    },
    web: { fetch: web, resolve: async () => ["93.184.216.34"] },
    now: () => w.clock.at,
  });
}

const chatCalls = (w: World) => w.model.doGenerateCalls.filter((call) => JSON.stringify(call.prompt[0]).includes("chatting with one person"));
// The text a chat call was sent as the person's message, with the context before it.
const lastChat = (w: World): string => {
  const call = chatCalls(w).at(-1)!;
  const message = call.prompt.at(-1)!;
  return (message.content as { text: string }[]).map((part) => part.text).join("");
};

async function say(w: World, bot: Bot, text: string, replyTo?: number): Promise<string> {
  const update = w.chat.says(text);
  if (replyTo !== undefined) update.message!.reply_to_message = { message_id: replyTo };
  await bot.handle(update);
  return w.chat.texts.at(-1)!;
}

// Sends the Rust briefing as /brief run does, and answers with its Telegram number.
async function brief(w: World, bot: Bot, name = "rustblog"): Promise<number> {
  await say(w, bot, `/brief run ${name}`);
  return w.chat.sent.findLast((message) => message.html)!.messageId;
}

test("a briefing is indexed by its Telegram message with what it claimed and what each source did", async () => {
  const w = world();
  const bot = boot(w);

  const id = await brief(w, bot);

  const [snapshot] = w.store.snapshots(OWNER, scopeOf(w, "anthropic"), "2026-12-01T00:00:00Z");
  assert.equal(snapshot!.messageId, id);
  assert.equal(snapshot!.chatId, OWNER);
  assert.equal(snapshot!.sentAt, "2026-12-23T12:05:00.000Z");
  assert.deepEqual(snapshot!.claims[0], {
    text: "Rustup 1.29.4 is out.",
    from: ["Rust Blog"],
    cited: [{ title: "Announcing rustup 1.29.4", date: "2026-12-17T12:00:00.000Z" }],
  });
  assert.deepEqual(
    snapshot!.sources.map(({ id: source, status }) => [source, status]),
    [["blog", "read"], ["reddit", "refused"]],
  );
});

test("a reply to a briefing carries that briefing's claims and recorded source outcomes, and the model has no tools", async () => {
  const w = world();
  const bot = boot(w);
  const id = await brief(w, bot);

  assert.equal(await say(w, bot, "why did reddit fail?", id), "Chat reply 1");

  const sent = lastChat(w);
  assert.match(sent, /Briefing "Rust blog", sent Dec 23, 7:05 AM ET as Telegram message \d+/);
  assert.match(sent, /Claim 1 \(from Rust Blog; cites "Announcing rustup 1\.29\.4" \(2026-12-17\)\): Rustup 1\.29\.4 is out\./);
  assert.match(sent, /Source reddit \(Reddit r\/rust, https:\/\/www\.reddit\.com\/r\/rust\/new\.json\): refused by this machine: HTTP 403; recorded when this machine tried it.*not a new check/);
  assert.match(sent, /The person's message:\nwhy did reddit fail\?$/);
  assert.equal(chatCalls(w).at(-1)!.tools?.length ?? 0, 0);
});

test("without a reply, the one recent briefing is what 'the digest' means, and the outcome of a source that worked is not carried", async () => {
  const w = world();
  const bot = boot(w);
  await brief(w, bot);

  await say(w, bot, "what did the digest say about rustup?");

  const sent = lastChat(w);
  assert.match(sent, /Claim 1/);
  assert.doesNotMatch(sent, /Source /);
});

test("with two recent briefings and nothing to tell them apart, Tuber asks which without asking the model", async () => {
  const w = world();
  const bot = boot(w);
  await brief(w, bot, "rustblog");
  await brief(w, bot, "langnews");

  const reply = await say(w, bot, "what was in that digest?");

  assert.match(reply, /Which briefing do you mean\? Language news \(Dec 23, 7:05 AM ET\); Rust blog \(Dec 23, 7:05 AM ET\)\. Reply to the one you mean\./);
  assert.equal(chatCalls(w).length, 0);
});

test("a reply to a briefing wins over the active topic, which is then left behind", async () => {
  const w = world();
  const bot = boot(w);
  const id = await brief(w, bot);
  await say(w, bot, "my sister is called Ottoline");

  await say(w, bot, "why did reddit fail?", id);

  assert.match(lastChat(w), /Claim 1/);
  assert.doesNotMatch(lastChat(w), /Ottoline/);
  // The answer joined the briefing's topic, which is now the active one.
  await say(w, bot, "and the blog?");
  assert.match(lastChat(w), /Claim 1[\s\S]*You: why did reddit fail\?/);
  assert.doesNotMatch(lastChat(w), /Ottoline/);
});

test("a reply to an older answer brings back that topic's turns and none of the topics said since", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "my sister is called Ottoline");
  const older = w.chat.sent.at(-1)!.messageId;
  await say(w, bot, "how do otters sleep?");
  await say(w, bot, "what is a good name for a boat?");

  await say(w, bot, "what was her name again?", older);

  const sent = lastChat(w);
  assert.match(sent, /You: my sister is called Ottoline/);
  assert.doesNotMatch(sent, /otters|boat/);
});

test("a message on a new subject carries nothing from before, and one that leans on it carries only its topic", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "my sister is called Ottoline");
  await say(w, bot, "how do otters sleep?");

  await say(w, bot, "who won the cricket match yesterday?");
  assert.equal(lastChat(w), "who won the cricket match yesterday?");

  await say(w, bot, "and who scored most?");
  assert.match(lastChat(w), /You: who won the cricket match yesterday\?/);
  assert.doesNotMatch(lastChat(w), /Ottoline|otters/);

  // An older topic is found again by its own words.
  await say(w, bot, "do otters sleep holding hands?");
  assert.match(lastChat(w), /You: how do otters sleep\?/);
  assert.doesNotMatch(lastChat(w), /Ottoline|cricket/);
});

test("ordinary chat runs with no tools, and an exchange is remembered with its reply's number and the time it was said", async () => {
  const w = world();
  const bot = boot(w);

  await say(w, bot, "what's a good name for a boat?");
  const reply = w.chat.sent.at(-1)!;
  assert.equal(chatCalls(w)[0]!.tools?.length ?? 0, 0);
  assert.equal(w.model.doGenerateCalls.length, 1);

  const [turn] = w.store.database.prepare("SELECT user_message, reply_message, user_text, reply_text, at FROM chat_turns").all();
  assert.equal(turn!.reply_message, reply.messageId);
  assert.equal(turn!.reply_text, "Chat reply 1");
  assert.equal(turn!.at, WEDNESDAY);

  w.clock.at += 2 * HOUR;
  await say(w, bot, "and what about a name for the dog?");
  assert.match(lastChat(w), /\[Dec 23, 7:05 AM ET\] You: what's a good name for a boat\?\n\[Dec 23, 7:05 AM ET\] Tuber: Chat reply 1/);
});

test("twelve exchanges are kept, and what a request carries never passes 8 KiB", async () => {
  const w = world();
  const bot = boot(w);
  const long = "otters ".repeat(200);
  for (let i = 1; i <= 14; i++) await say(w, bot, `about otters, part ${i}: ${long}`);

  const held = w.store.database.prepare("SELECT user_text FROM chat_turns ORDER BY user_message").all();
  assert.equal(held.length, CHAT_LIMITS.exchanges);
  assert.match(String(held[0]!.user_text), /part 3:/);

  for (const call of chatCalls(w)) {
    const text = (call.prompt.at(-1)!.content as { text: string }[]).map((part) => part.text).join("");
    const carried = text.slice(0, text.lastIndexOf("\n\nThe person's message:"));
    assert.ok(Buffer.byteLength(carried) <= 8 * 1024, `${Buffer.byteLength(carried)} bytes`);
  }
  // It is cut from the oldest end: the newest turn is still there.
  assert.match(lastChat(w), /part 13:/);
});

test("/new forgets the conversation and a question waiting for a yes, and a briefing can still be replied to", async () => {
  const w = world();
  const bot = boot(w);
  w.library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });
  const id = await brief(w, bot);
  await say(w, bot, "my sister is called Ottoline");
  await say(w, bot, "delete https://readinglite.ai/readings/rd_essay");
  const modelCalls = w.model.doGenerateCalls.length;

  assert.match(await say(w, bot, "/new"), /Started a new conversation/);
  await say(w, bot, "yes");

  assert.deepEqual(w.library.deleted, []);
  assert.equal(w.model.doGenerateCalls.length, modelCalls + 1);
  await say(w, bot, "what did I tell you?");
  assert.doesNotMatch(lastChat(w), /Ottoline/);
  await say(w, bot, "why did reddit fail?", id);
  assert.match(lastChat(w), /Source reddit/);
});

test("a forwarded /new resets nothing", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "my sister is called Ottoline");

  const update = w.chat.says("/new");
  update.message!.forward_origin = { type: "user" };
  await bot.handle(update);
  await say(w, bot, "what did I tell you?");

  assert.match(lastChat(w), /Ottoline/);
});

test("turns older than 24 hours are not carried, those just inside are", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "my sister is called Ottoline");

  w.clock.at += 23 * HOUR;
  await say(w, bot, "what did I tell you?");
  assert.match(lastChat(w), /Ottoline/);

  w.clock.at += 2 * HOUR;
  await say(w, bot, "what did I tell you earlier?");
  assert.doesNotMatch(lastChat(w), /Ottoline/);
  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS n FROM chat_turns WHERE user_text LIKE '%Ottoline%'").get()!.n, 0);
});

test("after a restart the turns are still there on disk, and gone with the process in RAM mode", async () => {
  const disk = world();
  await say(disk, boot(disk), "my sister is called Ottoline");
  await say(disk, boot(disk), "what did I tell you?");
  assert.match(lastChat(disk), /Ottoline/);

  const ram = world();
  const first = boot(ram, { TUBER_CHAT_MEMORY: "ram" });
  await say(ram, first, "my sister is called Ottoline");
  await say(ram, first, "what did I tell you?");
  assert.match(lastChat(ram), /Ottoline/);
  assert.equal(ram.store.database.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n, 0);
  await say(ram, boot(ram, { TUBER_CHAT_MEMORY: "ram" }), "what did I tell you?");
  assert.doesNotMatch(lastChat(ram), /Ottoline/);
});

test("nothing said under one provider reaches another, not even by switching back or restarting", async () => {
  const w = world();
  let bot = boot(w);
  const id = await brief(w, bot);
  await say(w, bot, "my sister is called Ottoline");

  await say(w, bot, "model anthropic:claude-sonnet-5-5");
  await say(w, bot, "what did I tell you?");
  assert.match(lastChat(w), /Ottoline/);

  assert.match(await say(w, bot, "model openai:gpt-5.6-terra"), /new conversation/);
  await say(w, bot, "what did I tell you?");
  assert.doesNotMatch(lastChat(w), /Ottoline/);
  // The briefing was written under the other provider, so a reply to it finds nothing here.
  await say(w, bot, "why did reddit fail?", id);
  assert.doesNotMatch(lastChat(w), /Claim 1/);
  assert.match(lastChat(w), /no longer remembered/);

  await say(w, bot, "model anthropic:claude-opus-5-5");
  bot = boot(w);
  await say(w, bot, "what did I tell you?");
  assert.doesNotMatch(lastChat(w), /Ottoline/);
  // Switching back does not bring the old briefing's index back either, kept under the earlier setting...
  await say(w, bot, "why did reddit fail?", id);
  assert.match(lastChat(w), /no longer remembered/);
  // ...but a briefing delivered now is indexed under the provider in use.
  const fresh = await brief(w, bot);
  await say(w, bot, "why did reddit fail?", fresh);
  assert.match(lastChat(w), /Claim 1/);
});

test("a slow reply that is overtaken by /new leaves nothing remembered", async () => {
  const w = world();
  const bot = boot(w);
  let finish = () => {};
  w.script.answer = async (prompt) => {
    if (JSON.stringify(prompt).includes("slow question")) await new Promise<void>((resolve) => (finish = resolve));
    return undefined;
  };

  const slow = bot.handle(w.chat.says("a slow question about otters"));
  const reset = bot.handle(w.chat.says("/new"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  finish();
  await Promise.all([slow, reset]);

  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n, 0);
});

test("a provider changed outside the chat starts a fresh conversation at the next message", async () => {
  const w = world();
  await say(w, boot(w), "my sister is called Ottoline");

  w.store.setSetting("model", "openai:gpt-5.6-terra");
  await say(w, boot(w), "what did I tell you?");

  assert.doesNotMatch(lastChat(w), /Ottoline/);
});

test("a yes or no that nothing was waiting for is answered but not kept as conversation", async () => {
  const w = world();
  const bot = boot(w);

  assert.equal(await say(w, bot, "yes"), "Chat reply 1");

  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n, 0);
});

test("a briefing delivered after a message was typed is not what that message is about", async () => {
  const w = world();
  const bot = boot(w);
  const early = w.chat.says("what did the digest say about rustup?");
  await brief(w, bot);

  await bot.handle(early);

  assert.doesNotMatch(lastChat(w), /Claim 1/);
});

test("links, fixed commands and a delete yes use no chat model, and gates answer before the chat does", async () => {
  const w = world();
  const bot = boot(w);
  w.library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });
  await say(w, bot, "my sister is called Ottoline");
  const before = w.model.doGenerateCalls.length;

  await say(w, bot, "https://paulgraham.com/greatwork.html");
  await say(w, bot, "/brief list");
  await say(w, bot, "status");
  await say(w, bot, "delete https://readinglite.ai/readings/rd_essay");
  assert.equal(w.model.doGenerateCalls.length, before);
  await say(w, bot, "yes");

  assert.deepEqual(w.library.deleted, ["rd_essay"]);
  assert.equal(w.model.doGenerateCalls.length, before);
  // A yes that confirmed something is not conversation either.
  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n, 1);
});

test("a yes forwarded after a delete question deletes nothing, and the chat model is not asked about it", async () => {
  const w = world();
  const bot = boot(w);
  w.library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });
  await say(w, bot, "delete https://readinglite.ai/readings/rd_essay");

  const update = w.chat.says("yes");
  update.message!.forward_origin = { type: "user" };
  await bot.handle(update);

  assert.deepEqual(w.library.deleted, []);
  assert.equal(w.model.doGenerateCalls.length, 0);
});

test("a request to act goes to the model with tools and one message, never a transcript, briefing text or confirmation text", async () => {
  const w = world();
  const bot = boot(w);
  const id = await brief(w, bot);
  await say(w, bot, "my sister is called Ottoline");
  await say(w, bot, "why did reddit fail?", id);
  w.script.answer = (prompt) => {
    if (!JSON.stringify(prompt).includes("move rustblog")) return undefined;
    return (prompt.at(-1) as { role: string }).role === "tool" ? says("Done.") : calls("propose_briefing_change", { action: "set_time", name: "rustblog", time: "8am" });
  };

  const question = await say(w, bot, "move rustblog to 8am");
  assert.match(question, /Reply yes/);
  await say(w, bot, "what did the question say?");

  const operational = w.model.doGenerateCalls.find((call) => call.tools?.length);
  const sent = JSON.stringify(operational!.prompt);
  assert.match(sent, /move rustblog to 8am/);
  assert.doesNotMatch(sent, /Ottoline|Claim 1|Rustup|reddit/);
  // What the chat later carries has none of the confirmation material.
  assert.doesNotMatch(lastChat(w), /Reply yes|Before:/);
});

test("a model that does not answer is a plain refusal and leaves nothing remembered", async () => {
  const w = world();
  const bot = boot(w);
  w.script.answer = () => {
    throw new Error("overloaded");
  };

  assert.match(await say(w, bot, "what's a good name for a boat?"), /Model unavailable: overloaded/);

  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n, 0);
});

test("32 snapshots are kept for seven days", () => {
  const store = ledger();
  const at = (days: number, n: number) => new Date(WEDNESDAY - days * 24 * HOUR + n * 1000).toISOString();
  const snap = (messageId: number, sentAt: string) => ({ chatId: OWNER, messageId, provider: "", name: "x", title: "X", kind: "briefing" as const, sentAt, claims: [], sources: [] });
  store.addSnapshot(snap(1, at(8, 0)));
  for (let i = 2; i <= 40; i++) store.addSnapshot(snap(i, at(1, i)));

  const kept = store.snapshots(OWNER, "", "2000-01-01T00:00:00Z");

  assert.equal(kept.length, SNAPSHOT_KEEP);
  assert.equal(kept[0]!.messageId, 40);
  assert.equal(kept.at(-1)!.messageId, 40 - SNAPSHOT_KEEP + 1);
});

test("the memory setting is disk or ram, and a mistyped one is refused", () => {
  assert.equal(loadConfig({}).chatMemory, "disk");
  assert.equal(loadConfig({ TUBER_CHAT_MEMORY: "ram" }).chatMemory, "ram");
  assert.throws(() => loadConfig({ TUBER_CHAT_MEMORY: "cloud" }), /TUBER_CHAT_MEMORY must be disk or ram/);
});

test("select reads only exchanges the owner had already read when the message was sent, in Telegram's order", () => {
  const store = ledger();
  const memory = new ChatMemory(store.database);
  memory.scope("k");
  const topic = memory.openTopic(OWNER, "chat", null, WEDNESDAY);
  memory.record(OWNER, topic, { userMessage: 10, replyMessage: 11, user: "about otters", reply: "ok", at: WEDNESDAY }, WEDNESDAY);
  // Its reply landed after the question below was sent, so the owner had not seen it.
  memory.record(OWNER, topic, { userMessage: 13, replyMessage: 17, user: "more otters", reply: "ok", at: WEDNESDAY }, WEDNESDAY);
  memory.record(OWNER, topic, { userMessage: 20, replyMessage: 21, user: "otters again", reply: "ok", at: WEDNESDAY }, WEDNESDAY);

  const chosen = select(memory, store, "k", { chatId: OWNER, messageId: 15, replyTo: undefined, text: "and otters pups?", now: WEDNESDAY });

  assert.ok(!("ask" in chosen));
  assert.deepEqual("turns" in chosen ? chosen.turns.map((turn) => turn.userMessage) : [], [10]);
});

test("what asks for an action goes to the tool route, and what only talks about briefings or versions does not", () => {
  const names = ["rustblog", "go"];
  for (const text of [
    "move Rust to 8am",
    "send me the go briefing now",
    "add a Sunday Python briefing",
    "what's the latest Spring Boot?",
    "what is in spring boot 4.1.3?",
    "any recent security advisories for the tokio crate?",
    "delete https://readinglite.ai/readings/rd_essay",
    "can you save this one for me https://example.com/a",
    "what's sitting in my inbox?",
  ]) assert.equal(isOperational(text, ["rust", ...names]), true, text);
  for (const text of [
    "what did the Rust briefing say about the borrow checker?",
    "what's the weather in Boston?",
    "who won the match? any latest score?",
    "why did reddit fail?",
    "what should I go and see in Lisbon?",
    "tell me a joke",
  ]) assert.equal(isOperational(text, ["rust", ...names]), false, text);
});

test("the check set is versioned by the chat instructions and the cases, so every model qualifies again", () => {
  const without = suiteVersion();
  assert.match(without, /^[0-9a-f]{16}$/);
  assert.ok(CHAT_INSTRUCTIONS.includes("no tools"));
  assert.ok(CHECK_CASES.length > 0);
});

// Intent: the plan's "32 snapshots for seven days": the count cap must not be what
// removes an old one, so age is judged with far fewer than 32 held.
test("a snapshot older than seven days goes with no other delivery to push it out", () => {
  const store = ledger();
  const snap = (messageId: number, sentAt: string) => ({ chatId: OWNER, messageId, provider: "k", name: "x", title: "X", kind: "briefing" as const, sentAt, claims: [], sources: [] });
  store.addSnapshot(snap(1, new Date(WEDNESDAY - 6 * 24 * HOUR).toISOString()));
  store.addSnapshot(snap(2, new Date(WEDNESDAY - 5 * 24 * HOUR).toISOString()));

  store.pruneSnapshots(WEDNESDAY + 2 * 24 * HOUR);

  assert.deepEqual(store.snapshots(OWNER, "k", "2000-01-01T00:00:00Z").map((s) => s.messageId), [2]);
});

// Intent: the plan's 24 hours, "expire stale rows even when the owner stops chatting".
test("exchanges and their topics are deleted at 24 hours by the sweep, with no message to read them", () => {
  const store = ledger();
  const memory = new ChatMemory(store.database);
  memory.scope("k");
  const topic = memory.openTopic(OWNER, "chat", null, WEDNESDAY);
  memory.record(OWNER, topic, { userMessage: 1, replyMessage: 2, user: "my sister is called Ottoline", reply: "Hello", at: WEDNESDAY }, WEDNESDAY);

  memory.expire(WEDNESDAY + 23 * HOUR);
  assert.equal(store.database.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n, 1);
  memory.expire(WEDNESDAY + 25 * HOUR);

  assert.equal(store.database.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n, 0);
  assert.equal(store.database.prepare("SELECT COUNT(*) AS n FROM chat_topics").get()!.n, 0);
});

// Intent: the plan forbids a resend because the index failed: Telegram confirmed delivery.
test("a failure to index a delivered briefing is neither a failed send nor a reason to send it again", async () => {
  const w = world();
  const bot = boot(w);
  w.store.addSnapshot = () => {
    throw new Error("disk full");
  };

  const answer = await say(w, bot, "/brief run rustblog");

  assert.doesNotMatch(answer, /disk full|could not|not sent/i);
  assert.equal(w.chat.sent.filter((message) => message.html).length, 1);
});
