import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { Bot } from "../src/bot.js";
import { CHAT_INSTRUCTIONS } from "../src/chat/answer.js";
import { render, select } from "../src/chat/context.js";
import { chatScope, reconcileChat } from "../src/chat/scope.js";
import { ChatMemory, CHAT_LIMITS } from "../src/chat/memory.js";
import { isOperational, ROUTE_POLICY } from "../src/chat/route.js";
import { loadConfig } from "../src/config.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { Ledger, SNAPSHOT_KEEP } from "../src/ledger.js";
import { renderBriefing, renderList } from "../src/briefings/render.js";
import { CHECK_CASES, checkResult, suiteVersion } from "../src/model/checks.js";
import { parseSpec } from "../src/model/providers.js";
import type { ModelSpec } from "../src/model/providers.js";
import { collect } from "../src/briefings/collect.js";
import { plan, runDue, runNow, type BriefDeps } from "../src/briefings/run.js";
import { Tally } from "../src/record.js";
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
      if (system.includes("chatting with one person")) return says(chatReply(++said));
      return prompt.at(-1)!.role === "tool" ? says("Done.") : says("Tool route reply");
    },
  });
  return { store, dir, chat: new FakeChat(), library: new Library(), model, clock: { at: WEDNESDAY }, specs: [], script };
}

// A scripted answer as long and as plain as a model's: several sentences, a figure and a closing question.
const chatReply = (n: number) => `Chat reply ${n}. That is the short answer, in a sentence. The longer one has a few details, such as version 1.29.4 and a date, and a question to finish: do you want more?`;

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

  assert.equal(await say(w, bot, "why did reddit fail?", id), chatReply(1));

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
  // The model is given the time, and with it nothing of the earlier topics.
  assert.equal(lastChat(w), "The time now is Wednesday, Dec 23, 2026, 7:05 AM ET.\n\nThe person's message:\nwho won the cricket match yesterday?");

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
  assert.equal(turn!.reply_text, chatReply(1));
  assert.equal(turn!.at, WEDNESDAY);

  w.clock.at += 2 * HOUR;
  await say(w, bot, "and what about a name for the dog?");
  assert.match(lastChat(w), /\[Dec 23, 7:05 AM ET\] You: what's a good name for a boat\?\n\[Dec 23, 7:05 AM ET\] Tuber: Chat reply 1\. [^\n]*do you want more\?/);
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
  restart(disk);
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

  assert.equal(await say(w, bot, "yes"), chatReply(1));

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
  // Its reply landed after the question below was sent: the question is carried, the reply not.
  memory.record(OWNER, topic, { userMessage: 13, replyMessage: 17, user: "more otters", reply: "ok", at: WEDNESDAY }, WEDNESDAY);
  memory.record(OWNER, topic, { userMessage: 20, replyMessage: 21, user: "otters again", reply: "ok", at: WEDNESDAY }, WEDNESDAY);

  const chosen = select(memory, store, "k", { chatId: OWNER, messageId: 15, replyTo: undefined, text: "and otters pups?", now: WEDNESDAY });

  assert.ok(!("ask" in chosen));
  assert.ok("turns" in chosen);
  assert.deepEqual(chosen.turns.map((turn) => [turn.userMessage, turn.reply]), [[10, "ok"], [13, ""]]);
  assert.match(render(chosen), /You: more otters/);
  assert.doesNotMatch(render(chosen), /otters again/);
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
    "turn rust off",
    "run the go briefing now",
  ]) assert.equal(isOperational(text, ["rust", "go", ...names]), true, text);
  // A reply that asks for a lookup in words still reaches the lookup checks.
  assert.equal(isOperational("Please look up the current Spring Boot version", [], true), true);
  for (const text of [
    "what did the Rust briefing say about the borrow checker?",
    "what's the weather in Boston?",
    "who won the match? any latest score?",
    "why did reddit fail?",
    "what should I go and see in Lisbon?",
    "tell me a joke",
    "write a Go function that reverses a string",
    "start a Go project for my game",
    "did the digest mention CVE-2026-1234, or version 1.80?",
    "why couldn't the Rust briefing reach https://reddit.com/r/rust?",
  ]) assert.equal(isOperational(text, ["rust", "go", ...names]), false, text);
});

test("the check set is versioned by the chat instructions, the routing policy and the cases, so every model qualifies again", () => {
  const now = suiteVersion();

  assert.match(now, /^[0-9a-f]{16}$/);
  assert.notEqual(suiteVersion(CHECK_CASES, ""), now);
  assert.notEqual(suiteVersion(CHECK_CASES, CHAT_INSTRUCTIONS, ROUTE_POLICY.replace("asksToLookUp", "asksToLookUpAnything")), now);
  assert.notEqual(suiteVersion(CHECK_CASES.slice(1)), now);
  assert.equal(suiteVersion(), now);
});

test("a pass recorded before the instructions or the routing changed is not a pass now", () => {
  const store = ledger();
  const spec = parseSpec("anthropic:claude-opus-5-5")!;
  store.recordCheck(spec.id, suiteVersion(CHECK_CASES, "an older chat prompt"), true, "2026-12-15T00:00:00Z");

  assert.equal(checkResult(config(), store, spec), undefined);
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

const snapshotOf = (over: Partial<Parameters<Ledger["addSnapshot"]>[0]> = {}) => ({
  chatId: OWNER,
  messageId: 100,
  provider: "k",
  name: "rustblog",
  title: "Rust blog",
  kind: "briefing" as const,
  sentAt: new Date(WEDNESDAY - HOUR).toISOString(),
  claims: [{ text: "Rustup 1.29.4 is out.", from: ["Rust Blog"] }],
  sources: [],
  ...over,
});

// Intent: the plan indexes a delivery by each Telegram message it was sent as, and a
// delivery is one briefing however many messages it took.
test("a delivery sent as three messages is one snapshot, found by any of them, and never asks which of three", () => {
  const store = ledger();
  const memory = new ChatMemory(store.database);
  memory.scope("k");
  store.addSnapshot(snapshotOf({ messageId: 100, ids: [100, 101, 102] }));

  assert.equal(store.snapshots(OWNER, "k", "2000-01-01T00:00:00Z").length, 1);
  for (const part of [100, 101, 102]) {
    const chosen = select(memory, store, "k", { chatId: OWNER, messageId: 200, replyTo: part, text: "what was the first item?", now: WEDNESDAY });
    assert.ok("snapshot" in chosen && chosen.snapshot?.messageId === 100, `reply to part ${part}`);
  }
  const unthreaded = select(memory, store, "k", { chatId: OWNER, messageId: 200, replyTo: undefined, text: "what did the digest say?", now: WEDNESDAY });
  assert.ok("snapshot" in unthreaded && unthreaded.snapshot?.messageId === 100);
  // A question typed between the first and last part is not about a delivery still being sent.
  const early = select(memory, store, "k", { chatId: OWNER, messageId: 101, replyTo: undefined, text: "what did the digest say?", now: WEDNESDAY });
  assert.ok("snapshot" in early && early.snapshot === undefined);
});

test("a snapshot is kept per scope: another bot's entry with the same message number is not replaced", () => {
  const store = ledger();
  store.addSnapshot(snapshotOf({ provider: "bot-a/1/anthropic/0", claims: [{ text: "A's claim.", from: [] }] }));
  store.addSnapshot(snapshotOf({ provider: "bot-b/1/anthropic/0", claims: [{ text: "B's claim.", from: [] }] }));

  assert.equal(store.snapshots(OWNER, "bot-a/1/anthropic/0", "2000-01-01T00:00:00Z")[0]!.claims[0]!.text, "A's claim.");
  assert.equal(store.snapshots(OWNER, "bot-b/1/anthropic/0", "2000-01-01T00:00:00Z")[0]!.claims[0]!.text, "B's claim.");
});

// Intent: the plan's "binds the writer and its scope together": a model switch while a
// briefing is being written or sent must not move its index to the other provider.
test("a briefing is indexed for the provider it was made under, though the model changes while it is sent", async () => {
  const w = world();
  const bot = boot(w);
  const before = scopeOf(w, "anthropic");
  const sendMessage = w.chat.sendMessage.bind(w.chat);
  w.chat.sendMessage = async (...args: Parameters<typeof sendMessage>) => {
    w.store.setSetting("model", "openai:gpt-5.6-terra");
    reconcileChat(config({ OPENAI_API_KEY: "sk-openai-test-000000" }), w.store);
    return sendMessage(...args);
  };

  await say(w, bot, "/brief run rustblog");

  assert.equal(w.store.snapshots(OWNER, before, "2026-12-01T00:00:00Z").length, 1);
  assert.equal(w.store.snapshots(OWNER, scopeOf(w, "openai"), "2026-12-01T00:00:00Z").length, 0);
});

// Intent: the plan's fresh start "even after restart or switch-back", whoever changes the
// setting: the chat, setup, or the configured default or server.
test("an A to B to A change, made outside any chat turn, still forgets what was kept under A", async () => {
  const w = world();
  const settings = config({ OPENAI_API_KEY: "sk-openai-test-000000" });
  await say(w, boot(w), "my sister is called Ottoline");
  const id = await brief(w, boot(w));
  const first = scopeOf(w, "anthropic");

  w.store.setSetting("model", "openai:gpt-5.6-terra");
  reconcileChat(settings, w.store);
  w.store.setSetting("model", "anthropic:claude-opus-5-5");
  reconcileChat(settings, w.store);
  restart(w);

  assert.notEqual(scopeOf(w, "anthropic"), first);
  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n, 0);
  await say(w, boot(w), "why did reddit fail?", id);
  assert.match(lastChat(w), /no longer remembered/);
});

test("one compatible label is not one conversation: another server starts a fresh one", () => {
  const w = world();
  const at = (url: string) => config({ TUBER_COMPATIBLE_BASE_URL: url });
  const first = chatScope(at("http://192.168.1.20:11434/v1"), w.store, OWNER, "compatible");

  assert.equal(chatScope(at("http://192.168.1.20:11434/v1"), w.store, OWNER, "compatible"), first);
  const other = chatScope(at("https://models.example.com/v1"), w.store, OWNER, "compatible");
  assert.notEqual(other, first);
  assert.notEqual(chatScope(at("http://192.168.1.20:11434/v1"), w.store, OWNER, "compatible"), first);
});

// Intent: the approved disk choice limits retention to 24 hours, and /new clears the conversation.
test("in RAM mode /new and the idle sweep reach turns an earlier disk run left in the ledger", async () => {
  const w = world();
  await say(w, boot(w), "my sister is called Ottoline");
  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n, 1);

  const ram = boot(w, { TUBER_CHAT_MEMORY: "ram" });
  await say(w, ram, "/new");
  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n, 0);

  await say(w, boot(w), "my sister is called Ottoline");
  const idle = boot(w, { TUBER_CHAT_MEMORY: "ram" });
  w.clock.at += 25 * HOUR;
  (idle as unknown as { sweepMemory(): void }).sweepMemory();
  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n, 0);
});

// Intent: the plan's "recorded source outcomes", "no guessed or current" ones, within the prompt cap.
test("the source a message names is carried first and survives a full prompt, with its own attempt time", () => {
  const sources = Array.from({ length: 14 }, (_, i) => ({
    id: `s${i}`,
    label: `Source number ${i}`,
    status: "failed" as const,
    reason: "HTTP 500 ".repeat(30),
    url: `https://example.com/feed/${i}`,
    at: new Date(WEDNESDAY - HOUR + i * 60_000).toISOString(),
  }));
  sources.push({ id: "reddit", label: "Reddit r/rust", status: "read" as never, reason: "", url: "https://www.reddit.com/r/rust/new.json", at: new Date(WEDNESDAY - 5 * 60_000).toISOString() });
  const claims = Array.from({ length: 12 }, (_, i) => ({ text: `Claim text number ${i} `.repeat(30), from: ["x"] }));
  const store = ledger();
  const memory = new ChatMemory(store.database);
  memory.scope("k");
  store.addSnapshot(snapshotOf({ sources, claims }));

  const chosen = select(memory, store, "k", { chatId: OWNER, messageId: 200, replyTo: 100, text: "did reddit fail?", now: WEDNESDAY });
  assert.ok(!("ask" in chosen));
  const sent = render(chosen);

  assert.ok(Buffer.byteLength(sent) <= 8 * 1024);
  const lines = sent.split("\n").filter((line) => line.startsWith("- Source"));
  assert.match(lines[0]!, /^- Source reddit \(Reddit r\/rust, https:\/\/www\.reddit\.com\/r\/rust\/new\.json\): read; recorded .* 7:00 AM ET/);
});

test("each source's observation time is when its own read ended, not when the collection did", async () => {
  const clock = [Date.parse("2026-12-23T12:00:01.000Z"), Date.parse("2026-12-23T12:00:09.000Z")];
  let next = 0;
  const [first, second] = await collect(
    { name: "x", title: "X", days: [3], time: "07:00", enabled: true, scope: "s", sources: SOURCES },
    { fetch: web, page: undefined, since: new Date(WEDNESDAY - 7 * 24 * HOUR), now: () => new Date(clock[next++]!) },
  );

  // The two reads end in either order; each carries the moment of its own end.
  assert.deepEqual([first!.at, second!.at].sort(), ["2026-12-23T12:00:01.000Z", "2026-12-23T12:00:09.000Z"]);
});

// Intent: "do not carry an unrelated topic just because ... a word is shared", and a newer
// briefing does not hijack the active topic.
test("a name shared with an active programming chat is not a reference to the digest, and 'why' alone does not carry a topic", () => {
  const store = ledger();
  const memory = new ChatMemory(store.database);
  memory.scope("k");
  store.addSnapshot(snapshotOf());
  const topic = memory.openTopic(OWNER, "chat", null, WEDNESDAY - 2 * HOUR);
  memory.record(OWNER, topic, { userMessage: 10, replyMessage: 11, user: "how do rust lifetimes work", reply: "They name how long a reference is valid.", at: WEDNESDAY - 2 * HOUR }, WEDNESDAY - 2 * HOUR);

  const rust = select(memory, store, "k", { chatId: OWNER, messageId: 200, replyTo: undefined, text: "and what are rust lifetimes elision rules", now: WEDNESDAY });
  assert.ok(!("ask" in rust) && rust.snapshot === undefined && rust.topic === topic);
  const sky = select(memory, store, "k", { chatId: OWNER, messageId: 201, replyTo: undefined, text: "Why is the sky blue?", now: WEDNESDAY });
  assert.ok(!("ask" in sky) && sky.topic === null && sky.turns.length === 0);
  const digest = select(memory, store, "k", { chatId: OWNER, messageId: 202, replyTo: undefined, text: "what did the Rust digest say?", now: WEDNESDAY });
  assert.ok(!("ask" in digest) && digest.snapshot?.messageId === 100);
});

function briefDeps(w: World, over: Partial<BriefDeps> = {}): BriefDeps {
  return {
    ledger: w.store,
    chat: w.chat,
    ownerId: OWNER,
    read: { fetch: web, page: undefined },
    writer: { unavailable: "no model is ready" },
    now: () => new Date(w.clock.at),
    scope: "bot/1/anthropic/0",
    ...over,
  };
}

// Intent: the plan indexes "scheduled/manual/one-off deliveries" and the dated list sent when
// no model could write, under the scope bound to them, with no resend for an index error.
test("a scheduled run and a quiet one-off run are each indexed once", async () => {
  const w = world();
  const writer = { write: async () => JSON.stringify({ lead: { text: "Rustup 1.29.4 is out.", cites: [1] }, sections: [], quiet: false }) };
  const rust = w.store.briefings().find((def) => def.name === "rustblog")!;

  await runDue(briefDeps(w, { writer }), plan(w.store, new Date(w.clock.at)), new Tally());
  await runNow(briefDeps(w), rust, new Tally());

  const kept = w.store.snapshots(OWNER, "bot/1/anthropic/0", "2026-12-01T00:00:00Z");
  assert.ok(kept.some((snapshot) => snapshot.kind === "briefing" && snapshot.claims.length > 0), "the scheduled write-up");
  // Nothing was new for the one-off run, so it went out as a quiet briefing, indexed as a second delivery.
  assert.equal(kept.filter((snapshot) => snapshot.name === "rustblog").length, 2, "the scheduled run and the one-off");
  assert.equal(w.store.snapshots(OWNER, "bot/1/openai/0", "2026-12-01T00:00:00Z").length, 0);
  assert.equal(kept.length, w.chat.sent.filter((message) => message.html).length);
});

test("an index write that fails after a scheduled send is not retried by the next timer poll as a send", async () => {
  const w = world();
  const real = w.store.addSnapshot.bind(w.store);
  w.store.addSnapshot = () => {
    throw new Error("disk full");
  };
  const writer = { write: async () => JSON.stringify({ lead: { text: "Rustup 1.29.4 is out.", cites: [1] }, sections: [], quiet: false }) };

  await runDue(briefDeps(w, { writer }), plan(w.store, new Date(w.clock.at)), new Tally());
  const sent = w.chat.sent.filter((message) => message.html).length;
  w.store.addSnapshot = real;
  await runDue(briefDeps(w, { writer }), plan(w.store, new Date(w.clock.at)), new Tally());

  assert.ok(sent > 0);
  assert.equal(w.chat.sent.filter((message) => message.html).length, sent);
});

test("a briefing sent as a list because no model could write is indexed with why, under its scope", async () => {
  const w = world();

  await runNow(briefDeps(w), w.store.briefings().find((def) => def.name === "rustblog")!, new Tally());

  const [list] = w.store.snapshots(OWNER, "bot/1/anthropic/0", "2026-12-01T00:00:00Z");
  assert.equal(list!.kind, "list");
  assert.equal(list!.note, "no model is ready");
});

// Intent: "work like any LLM chat with a running context": a follow-up with nothing of its own to say
// still has what was said before it, and a question about the conversation goes to its topic.
test("a follow-up with no subject of its own carries the conversation it follows, and a recall question the topic it names", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "my sister is called Ottoline and she turns forty in March");
  await say(w, bot, "what should I get her?");
  assert.match(lastChat(w), /You: my sister is called Ottoline/);
  await say(w, bot, "tell me more");
  assert.match(lastChat(w), /You: what should I get her\?/);
  await say(w, bot, "how long?");
  assert.match(lastChat(w), /You: tell me more/);

  await say(w, bot, "how do otters sleep, and in what kind of water?");
  await say(w, bot, "what did I tell you about my sister?");

  assert.match(lastChat(w), /Ottoline/);
  assert.doesNotMatch(lastChat(w), /otters sleep/);
});

test("the active topic wins when it shares two words with the message, though an older one shares more", () => {
  const store = ledger();
  const memory = new ChatMemory(store.database);
  memory.scope("k");
  const older = memory.openTopic(OWNER, "chat", null, WEDNESDAY - 2 * HOUR);
  memory.record(OWNER, older, { userMessage: 10, replyMessage: 11, user: "red pandas eat bamboo shoots", reply: "Mostly bamboo, yes.", at: WEDNESDAY - 2 * HOUR }, WEDNESDAY - 2 * HOUR);
  const active = memory.openTopic(OWNER, "chat", null, WEDNESDAY - HOUR);
  memory.record(OWNER, active, { userMessage: 12, replyMessage: 13, user: "otters swim in rivers and ponds", reply: "They do.", at: WEDNESDAY - HOUR }, WEDNESDAY - HOUR);

  const chosen = select(memory, store, "k", { chatId: OWNER, messageId: 20, replyTo: undefined, text: "pandas eat bamboo but swim in rivers", now: WEDNESDAY });

  assert.ok(!("ask" in chosen) && chosen.topic === active);
});

// Intent: the plan keeps snapshots seven days and forbids a newer briefing taking over the topic.
test("a briefing named in a message is found for the whole week, not replaced by a newer different one", async () => {
  const w = world();
  const bot = boot(w);
  await brief(w, bot, "rustblog");
  w.clock.at += 2 * HOUR;
  await brief(w, bot, "langnews");
  w.clock.at += 24 * HOUR;

  await say(w, bot, "what did the Rust digest say about rustup?");

  assert.match(lastChat(w), /Briefing "Rust blog"/);
  assert.doesNotMatch(lastChat(w), /Language news/);
});

// Intent: "ask questions after a digest": a reply to a digest is conversation, not a tool call that cannot see it.
test("a question about a digest that mentions an advisory stays in the chat with the digest, and a request for part of one is not a send", async () => {
  const w = world();
  const bot = boot(w);
  const id = await brief(w, bot);
  const before = w.model.doGenerateCalls.length;

  await say(w, bot, "what's the advisory about?", id);
  assert.match(lastChat(w), /Claim 1/);
  await say(w, bot, "give me the short version of today's digest");
  assert.match(lastChat(w), /Claim 1/);

  assert.equal(chatCalls(w).length, 2);
  assert.equal(w.model.doGenerateCalls.length, before + 2);
  assert.equal(w.chat.sent.filter((message) => message.html).length, 1);
});

// Intent: the plan's 8 KiB limit is per request, so an answer within it travels whole.
test("the previous answer travels whole when it fits in 8 KiB, and the latest exchange outlasts a big briefing's claims", async () => {
  const w = world();
  const bot = boot(w);
  const items = Array.from({ length: 10 }, (_, i) => `${i + 1}. Item number ${i + 1} is a longish description of something worth knowing, with several details and a figure ${i}.${i}.`).join("\n");
  w.script.answer = (prompt) => (JSON.stringify(prompt.at(-1)).includes("ten things") ? says(`${items}\nThat is the end of the list.`) : undefined);
  await say(w, bot, "list ten things worth knowing about otters");

  await say(w, bot, "tell me more about number 8");

  assert.match(lastChat(w), /Item number 8 is a longish[\s\S]*That is the end of the list\./);

  // A large briefing leaves room for the latest exchange: the last claims go first.
  const store = ledger();
  const memory = new ChatMemory(store.database);
  memory.scope("k");
  const topic = memory.openTopic(OWNER, "chat", null, WEDNESDAY);
  memory.record(OWNER, topic, { userMessage: 10, replyMessage: 11, user: "what is item three?", reply: "Item three is the third one.", at: WEDNESDAY }, WEDNESDAY);
  const snapshot = { ...snapshotOf(), claims: Array.from({ length: 30 }, (_, i) => ({ text: `Claim text ${i} ${"padding ".repeat(80)}`, from: ["Rust Blog"] })) };
  const rendered = render({ topic, kind: "briefing", snapshot, turns: memory.turns(OWNER, WEDNESDAY), forgotten: false, asksAboutSources: false, terms: [] });
  assert.ok(Buffer.byteLength(rendered) <= 8 * 1024);
  assert.match(rendered, /You: what is item three\?[\s\S]*Tuber: Item three is the third one\./);
  // The first claims stay and the last go.
  assert.match(rendered, /Claim text 0 /);
  assert.doesNotMatch(rendered, /Claim text 29 /);
});

test("a briefing asked for with 'which one?' is answered by the next message that names or replies to one", async () => {
  const w = world();
  const bot = boot(w);
  await brief(w, bot, "rustblog");
  await brief(w, bot, "langnews");

  await say(w, bot, "what was in that digest?");
  assert.equal(chatCalls(w).length, 0);
  await say(w, bot, "the Rust one");

  assert.match(lastChat(w), /Briefing "Rust blog"[\s\S]*Claim 1/);
  assert.match(lastChat(w), /The person's message:\nwhat was in that digest\?$/);
  const [turn] = w.store.database.prepare("SELECT user_text FROM chat_turns").all();
  assert.equal(turn!.user_text, "what was in that digest?");
});

test("an answer that comes after another message does not settle the question back", async () => {
  const w = world();
  const bot = boot(w);
  await brief(w, bot, "rustblog");
  await brief(w, bot, "langnews");
  await say(w, bot, "what was in that digest?");
  await say(w, bot, "/brief list");

  await say(w, bot, "Rust");

  assert.doesNotMatch(lastChat(w), /what was in that digest/);
});

// Intent: only a yes that no conversation was waiting for is left out; a yes to the chat's own question continues it.
test("a yes that follows the chat's own question is kept with the answer it led to", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "tell me about otters");

  await say(w, bot, "yes");
  await say(w, bot, "and then?");

  assert.match(lastChat(w), /You: tell me about otters[\s\S]*You: yes\n[^\n]*Tuber: Chat reply 2/);
});

test("a message gets the time now, so the age of a recalled fact is not a guess", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "what's a good name for a boat?");
  w.clock.at += 3 * HOUR;

  await say(w, bot, "and for a dog?");

  assert.match(lastChat(w), /The time now is Wednesday, Dec 23, 2026, 10:05 AM ET\./);
  assert.match(lastChat(w), /\[Dec 23, 7:05 AM ET\] You: what's a good name for a boat\?/);
});

// Intent: the plan lets explicit requests reach the tools, and keeps everything else in the conversation.
test("plain requests to change or send a briefing reach the tools, and talk about a lookup does not", () => {
  const names = ["rust", "codex", "grok", "go"];
  for (const text of ["pause rust", "disable codex", "remove grok", "send me rust", "delete the Rust briefing", "resume the Rust briefing", "current Go version?", "what\u2019s the current Spring Boot version?", "advisories for tokio"]) {
    assert.equal(isOperational(text, names), true, text);
  }
  for (const text of ["turn on rust", "cancel the Rust briefing", "create a weekly briefing on Kubernetes", "latest cobol?", "send me the Rust briefing now"]) {
    assert.equal(isOperational(text, names), true, text);
  }
  for (const text of ["what's the latest Arsenal score?", "what's the current Premier League table?", "what's the latest on the election?", "should I go for the latest iPhone?", "give me more detail on the second item in the digest", "make the second item in the digest shorter", "is that vulnerability serious?", "give me the short version of today's digest", "how about the latest one?", "tell me about the CVE", "start a Go project for my game"]) {
    assert.equal(isOperational(text, names), false, text);
  }
  for (const text of ["tell me about the 1.29.4 release", "what's the latest version?", "what's the advisory about?", "tell me about the CVE", "what changed in it?", "why couldn't it read https://reddit.com/r/rust?"]) assert.equal(isOperational(text, names, true), false, text);
  assert.equal(isOperational("why couldn't it read https://reddit.com/r/rust?", names), true);
  // A reply that asks for a lookup in words, with a typographic apostrophe.
  assert.equal(isOperational("What\u2019s the current Spring Boot version?", names, true), true);
});

const turnsHeld = (bot: Bot): number => Number((bot as unknown as { memory: { db: Ledger["database"] } }).memory.db.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n);

// Intent: the plan's provider isolation and `/new` hold for the RAM option as for the disk one.
test("in RAM mode a provider changed outside the chat, a /model switch and /new each leave nothing to carry", async () => {
  const w = world();
  const bot = boot(w, { TUBER_CHAT_MEMORY: "ram" });
  await say(w, bot, "my sister is called Ottoline");
  await say(w, bot, "what did I tell you?");
  assert.match(lastChat(w), /Ottoline/);

  w.store.setSetting("model", "openai:gpt-5.6-terra");
  await say(w, bot, "what did I tell you?");
  assert.doesNotMatch(lastChat(w), /Ottoline/);

  await say(w, bot, "my cat is called Biscuit");
  await say(w, bot, "model anthropic:claude-opus-5-5");
  await say(w, bot, "what did I tell you?");
  assert.doesNotMatch(lastChat(w), /Biscuit/);

  await say(w, bot, "my dog is called Pepper");
  await say(w, bot, "/new");
  await say(w, bot, "what did I tell you?");
  assert.doesNotMatch(lastChat(w), /Pepper/);
});

test("in RAM mode the idle sweep forgets exchanges with no message to read them", async () => {
  const w = world();
  const bot = boot(w, { TUBER_CHAT_MEMORY: "ram" });
  await say(w, bot, "my sister is called Ottoline");
  assert.equal(turnsHeld(bot), 1);

  w.clock.at += 25 * HOUR;
  (bot as unknown as { sweepMemory(): void }).sweepMemory();

  assert.equal(turnsHeld(bot), 0);
});

test("the idle sweep drops a briefing older than seven days with no newer delivery", async () => {
  const w = world();
  const bot = boot(w);
  w.store.addSnapshot(snapshotOf({ sentAt: new Date(WEDNESDAY - 8 * 24 * HOUR).toISOString() }));
  w.store.database.prepare("UPDATE briefing_snapshots SET sent_at = ?").run(new Date(WEDNESDAY - 6 * 24 * HOUR).toISOString());
  w.store.database.prepare("UPDATE briefing_snapshots SET sent_at = ?").run(new Date(WEDNESDAY - 8 * 24 * HOUR).toISOString());

  (bot as unknown as { sweepMemory(): void }).sweepMemory();

  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS n FROM briefing_snapshots").get()!.n, 0);
});

test("a briefing topic with no turn left is swept at 24 hours though its briefing is kept", () => {
  const store = ledger();
  const memory = new ChatMemory(store.database);
  memory.scope("k");
  memory.openTopic(OWNER, "briefing", 100, WEDNESDAY);

  memory.expire(WEDNESDAY + 23 * HOUR);
  assert.equal(store.database.prepare("SELECT COUNT(*) AS n FROM chat_topics").get()!.n, 1);
  memory.expire(WEDNESDAY + 25 * HOUR);

  assert.equal(store.database.prepare("SELECT COUNT(*) AS n FROM chat_topics").get()!.n, 0);
});

// Intent: the plan forbids a newer or different briefing taking over, and carries a topic only when the message continues it.
test("a message that shares one word with a topic, or a tie between two briefings, carries nothing", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "how do otters sleep?");

  await say(w, bot, "do you know any good otters documentaries?");
  assert.doesNotMatch(lastChat(w), /how do otters sleep/);

  await brief(w, bot, "rustblog");
  await brief(w, bot, "langnews");
  await say(w, bot, "what about rustup 1.29.4 then?");
  assert.doesNotMatch(lastChat(w), /Claim 1/);
});

test("the one recent briefing whose words a message shares is what it is about, and not a day later", async () => {
  const w = world();
  const bot = boot(w);
  await brief(w, bot, "rustblog");

  await say(w, bot, "what about rustup 1.29.4 then?");
  assert.match(lastChat(w), /Briefing "Rust blog"[\s\S]*Claim 1/);

  w.clock.at += 25 * HOUR;
  await say(w, bot, "what did the digest say about rustup 1.29.4?");
  assert.doesNotMatch(lastChat(w), /Claim 1/);
});

test("a pronoun makes a follow-up of a message with a few words of its own", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "my sister is called Ottoline and she turns forty in March");

  await say(w, bot, "what flowers suit her best?");

  assert.match(lastChat(w), /You: my sister is called Ottoline/);
});

test("what was forwarded or composed by an inline bot is answered but not kept", async () => {
  const w = world();
  const bot = boot(w);
  const forwarded = w.chat.says("tell me about otters");
  forwarded.message!.forward_origin = { type: "user" };
  const inline = w.chat.says("tell me about badgers");
  inline.message!.via_bot = { id: 5 } as never;

  await bot.handle(forwarded);
  await bot.handle(inline);

  assert.equal(chatCalls(w).length, 2);
  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n, 0);
});

// Intent: the scope key's epoch means switching away and back never shows an index made in an earlier stay.
test("a briefing indexed in one stay with a provider is not visible in the next stay with it", () => {
  const w = world();
  const settings = config({ OPENAI_API_KEY: "sk-openai-test-000000" });
  const move = (model: string) => {
    w.store.setSetting("model", model);
    reconcileChat(settings, w.store);
  };
  move("anthropic:claude-opus-5-5");
  move("openai:gpt-5.6-terra");
  move("anthropic:claude-opus-5-5");
  w.store.addSnapshot(snapshotOf({ provider: scopeOf(w, "anthropic") }));
  assert.equal(w.store.snapshots(OWNER, scopeOf(w, "anthropic"), "2000-01-01T00:00:00Z").length, 1);

  move("openai:gpt-5.6-terra");
  move("anthropic:claude-opus-5-5");

  assert.equal(w.store.snapshots(OWNER, scopeOf(w, "anthropic"), "2000-01-01T00:00:00Z").length, 0);
});

test("a scheduled briefing sent as several Telegram messages is found by each of them", async () => {
  const w = world();
  const send = w.chat.sendMessage.bind(w.chat);
  w.chat.sendMessage = async (chatId, text, options = {}) => {
    const first = await send(chatId, text, options);
    options.ids?.push(first + 1);
    return first;
  };
  const rust = w.store.briefings().find((def) => def.name === "rustblog")!;

  await runNow(briefDeps(w), rust, new Tally());

  const [snapshot] = w.store.snapshots(OWNER, "bot/1/anthropic/0", "2026-12-01T00:00:00Z");
  assert.equal(snapshot!.ids?.length, 2);
});

// Intent: the plan's order is a reply, then the active topic, then a unique recent briefing for a briefing follow-up; "Why?" after a digest is its own picture.
test("a short question right after a digest is about the digest, unless the conversation already holds its word", async () => {
  const w = world();
  const bot = boot(w);
  await brief(w, bot);
  await say(w, bot, "why?");
  assert.match(lastChat(w), /Briefing "Rust blog"[\s\S]*Claim 1/);

  const v = world();
  const other = boot(v);
  await say(v, other, "how do otters sleep, and in what kind of water?");
  await brief(v, other);
  await say(v, other, "what's rustup?");
  assert.match(lastChat(v), /Claim 1/);
  assert.doesNotMatch(lastChat(v), /otters/);
  await say(v, other, "why couldn't you read reddit?");
  assert.match(lastChat(v), /Source reddit[\s\S]*refused by this machine: HTTP 403/);

  // A one-word question whose word is in the active topic stays with it.
  // The clock moves, so the topic last spoken in is the newest one.
  v.clock.at += 60_000;
  await say(v, other, "do otters sleep in water?");
  v.clock.at += 60_000;
  await say(v, other, "otters?");
  assert.match(lastChat(v), /You: do otters sleep in water\?/);
  assert.doesNotMatch(lastChat(v), /Claim 1/);
});

// Intent: "it should work like any LLM chat with a running context": an answer to the chat's own question, or "what about", continues it.
test("an answer to the chat's own question, and 'what about', continue the topic; a question of its own does not", async () => {
  const w = world();
  const bot = boot(w);
  w.script.answer = (prompt) => (JSON.stringify(prompt.at(-1)).includes("planning a trip") ? says("Happy to help with that. Which city are you going to, and how many days will you be there?") : undefined);
  await say(w, bot, "I am planning a trip");
  await say(w, bot, "Boston, three days");
  assert.match(lastChat(w), /You: I am planning a trip[\s\S]*how many days will you be there/);

  await say(w, bot, "what should I cook tonight for the guests?");
  await say(w, bot, "what about vegetarian options?");
  assert.match(lastChat(w), /You: what should I cook tonight/);
  await say(w, bot, "how about Italian food?");
  assert.match(lastChat(w), /You: what about vegetarian options\?/);

  await say(w, bot, "Why is the sky blue?");
  assert.doesNotMatch(lastChat(w), /cook|vegetarian|Boston/);
});

test("a message that leans on the active topic is not taken by an older topic that shares two common words", async () => {
  const w = world();
  const bot = boot(w);
  w.script.answer = (prompt) => (JSON.stringify(prompt.at(-1)).includes("hiking trip") ? says("Pack light and leave early. Open trails get crowded by midday, so plan a rest day before the long walk.") : undefined);
  await say(w, bot, "help me plan a hiking trip");
  await say(w, bot, "I bought a bottle of Barolo for Saturday");

  await say(w, bot, "should I open it the day before?");

  assert.match(lastChat(w), /Barolo/);
  assert.doesNotMatch(lastChat(w), /hiking/);
});

// Intent: the plan forbids a newer or older briefing taking the topic by a word in the question.
test("a word in the question does not pick a digest; only a name that qualifies the briefing word does, and yesterday goes by the day sent", async () => {
  const w = world();
  const bot = boot(w);
  w.clock.at = WEDNESDAY - 24 * HOUR;
  await brief(w, bot, "rustblog");
  w.clock.at = WEDNESDAY;
  const lang = await brief(w, bot, "langnews");

  // Talking about the Language news digest, "Rust" in a question does not switch to the other.
  await say(w, bot, "what was in that digest?", lang);
  await say(w, bot, "did the digest mention Rust?");
  assert.match(lastChat(w), /Briefing "Language news"/);
  await say(w, bot, "what did today's digest say about build times?");
  assert.match(lastChat(w), /Briefing "Language news"/);

  // Named by its own name, it is found again.
  await say(w, bot, "what did the Rust blog digest say?");
  assert.match(lastChat(w), /Briefing "Rust blog"/);

  w.clock.at += HOUR;
  const v = world();
  const other = boot(v);
  v.clock.at = WEDNESDAY - 24 * HOUR;
  await brief(v, other, "rustblog");
  v.clock.at = WEDNESDAY + HOUR;
  await brief(v, other, "langnews");
  await say(v, other, "what was in yesterday's digest?");
  assert.match(lastChat(v), /Briefing "Rust blog"/);
});

// Intent: no conversation is carried from one provider to another, a question waiting for an answer included.
test("a question back is not answered after the provider changed between the question and the answer", async () => {
  const w = world();
  const bot = boot(w);
  await brief(w, bot, "rustblog");
  await brief(w, bot, "langnews");
  await say(w, bot, "what was in that digest?");
  assert.equal(chatCalls(w).length, 0);
  w.store.setSetting("model", "openai:gpt-5.6-terra");

  await say(w, bot, "the Rust one");

  assert.doesNotMatch(lastChat(w), /Claim 1|what was in that digest/);
});

// Intent: "it should work like any LLM chat with a running context": a pronoun or an opener keeps the
// topic whatever else the message says, and a message with neither starts fresh.
test("a follow-up with a pronoun or an opener carries the topic however long it is", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "draft an email to my landlord about the broken heater");
  await say(w, bot, "can you make that shorter and a bit more formal?");
  assert.match(lastChat(w), /You: draft an email to my landlord/);

  await say(w, bot, "what should we have for dinner on Friday night?");
  await say(w, bot, "how about something with salmon and rice instead?");
  assert.match(lastChat(w), /You: what should we have for dinner/);
});

// Intent: the captain's example is asking questions after a digest; the chat's own question back must not take such a question.
test("a question after a digest is about the digest though an earlier chat ended in a question", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "how do otters sleep, and in what kind of water?");
  await brief(w, bot);

  await say(w, bot, "tell me more about rustup");

  assert.match(lastChat(w), /Claim 1/);
  assert.doesNotMatch(lastChat(w), /otters/);
  // An answer that asks for nothing still continues the chat's own question.
  w.clock.at += 60_000;
  await say(w, bot, "how do otters sleep, and in what kind of water?");
  w.clock.at += 60_000;
  await say(w, bot, "river water");
  assert.match(lastChat(w), /You: how do otters sleep/);
});

// Intent: the plan forbids a newer briefing taking over the active topic.
test("a shared word, or a source that read fine, does not let the digest take over another conversation", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "I am making a marinade for the chicken tonight");
  await brief(w, bot);

  await say(w, bot, "will it rust the pan?");
  assert.match(lastChat(w), /You: I am making a marinade/);
  assert.doesNotMatch(lastChat(w), /Claim 1/);

  const v = world();
  const other = boot(v);
  await say(v, other, "my personal site runs on Pages");
  await brief(v, other);
  await say(v, other, "why did my blog build fail on GitHub?");
  assert.doesNotMatch(lastChat(v), /Claim 1|Briefing "Rust blog"/);
});

// Intent: the plan forbids a briefing taking the topic by a word in the question, and "today's" is a day like "yesterday's".
test("today's digest is chosen by the day sent, and a name or day is read only beside the briefing word", async () => {
  const w = world();
  const bot = boot(w);
  w.clock.at = WEDNESDAY - 25 * HOUR;
  const rust = await brief(w, bot, "rustblog");
  w.clock.at = WEDNESDAY;
  await brief(w, bot, "langnews");

  await say(w, bot, "what was in that digest?", rust);
  assert.match(lastChat(w), /Briefing "Rust blog"/);
  await say(w, bot, "what's in today's digest?");
  assert.match(lastChat(w), /Briefing "Language news"/);

  const v = world();
  const other = boot(v);
  v.clock.at = WEDNESDAY - 25 * HOUR;
  await brief(v, other, "rustblog");
  v.clock.at = WEDNESDAY;
  await brief(v, other, "langnews");
  await say(v, other, "anything about rust in the digest?");
  assert.match(lastChat(v), /Briefing "Language news"/);
  await say(v, other, "did the digest mention yesterday's outage?");
  assert.match(lastChat(v), /Briefing "Language news"/);
});

// Intent: the plan keeps existing requests working: a one-off briefing on any topic, a change in words, a lookup of any project.
test("requests for a briefing on any topic, a change to one, or a version reach the tools; a request about a digest does not", () => {
  const names = ["rust", "go"];
  for (const text of ["give me a digest on AI agents", "send me a briefing about Kubernetes", "make the Rust briefing go out at 8am", "turn the briefings off", "what's the latest TypeScript version?", "latest Kubernetes release?", "what changed in go 1.25?"]) {
    assert.equal(isOperational(text, names), true, text);
  }
  for (const text of ["create a summary of the digest", "what's the latest version?", "what's the latest Arsenal score?"]) assert.equal(isOperational(text, names), false, text);
});

// Intent: the plan keeps existing requests and lookups working and sends only explicit ones to the tools.
test("more plain requests to change or send a briefing, and lookups worded 'of', reach the tools; talk about a digest or a reply does not", () => {
  const names = ["rust", "go"];
  for (const text of ["turn the briefings back on", "make the Rust briefing daily", "send me a digest covering Kubernetes", "give me a digest of AI news", "create a briefing called Kubernetes", "what's the latest version of TypeScript?", "latest release of Kubernetes?"]) {
    assert.equal(isOperational(text, names), true, text);
  }
  assert.equal(isOperational("create a briefing that covers Kubernetes", names), true);
  for (const text of ["give me today's digest in two sentences", "what's the latest version of it?"]) assert.equal(isOperational(text, names), false, text);
  // In a reply, "latest" alone is about what was replied to; a named project's version is a lookup.
  assert.equal(isOperational("what's the latest model?", names, true), false);
  assert.equal(isOperational("what's the current record?", names, true), false);
  assert.equal(isOperational("latest TypeScript version?", names, true), true);
});

// Intent: the plan lets only explicit requests reach the tools, and the captain asked for chat with a running context.
test("ordinary chat with it, that or a version number stays in the conversation; explicit saves, lookups and polite requests reach the tools", () => {
  const names = ["rust", "go"];
  for (const replying of [false, true]) {
    for (const text of ["keep it under 30 minutes", "remove that last sentence", "how do I merge two dicts in Python 3.12?", "what's the current best Java web framework?", "let's keep it simple"]) {
      assert.equal(isOperational(text, names, replying), false, `${text} (reply: ${replying})`);
    }
  }
  for (const text of ["save this", "latest Spring Boot?", "what is in spring boot 4.1.3?", "what's the latest version of TypeScript?", "look up the current Spring Boot version", "I want to pause the Rust briefing", "let's pause the Rust briefing", "can we move the Rust briefing to 8am?"]) {
    assert.equal(isOperational(text, names), true, text);
  }
  assert.equal(isOperational("look up the current Spring Boot version", names, true), true);
});

// Intent: the plan forbids the wrong briefing taking over; the person named the digest.
test("a digest named in the message is found among all held when the day named has none of that name", async () => {
  const w = world();
  const bot = boot(w);
  w.clock.at = WEDNESDAY - 25 * HOUR;
  await brief(w, bot, "langnews");
  w.clock.at = WEDNESDAY;
  await brief(w, bot, "rustblog");

  await say(w, bot, "what's new in the Language news digest since yesterday?");
  assert.match(lastChat(w), /Briefing "Language news"/);
  await say(w, bot, "what's new in the Rust blog digest since yesterday?");
  assert.match(lastChat(w), /Briefing "Rust blog"/);
  await say(w, bot, "what's new in the latest digest since yesterday?");
  assert.match(lastChat(w), /Briefing "Rust blog"/);
  // A day beside the briefing word means that day's digest, whatever name follows.
  await say(w, bot, "anything in today's digest about Language news?");
  assert.match(lastChat(w), /Briefing "Rust blog"/);
});

// Intent: the plan forbids a briefing taking the topic; naming the day leaves nothing to decide.
test("a plain yesterday dates a digest question wherever it stands, yesterday's only beside the briefing word, and 'the latest' is the newest", async () => {
  const w = world();
  const bot = boot(w);
  w.clock.at = WEDNESDAY - 25 * HOUR;
  await brief(w, bot, "rustblog");
  w.clock.at = WEDNESDAY;
  await brief(w, bot, "langnews");

  await say(w, bot, "what was in the digest yesterday?");
  assert.match(lastChat(w), /Briefing "Rust blog"/);
  await say(w, bot, "what did the digest say yesterday?");
  assert.match(lastChat(w), /Briefing "Rust blog"/);
  // A day beside the briefing word wins over another elsewhere in the message.
  await say(w, bot, "what's new in today's digest since yesterday?");
  assert.match(lastChat(w), /Briefing "Language news"/);

  const v = world();
  const other = boot(v);
  v.clock.at = WEDNESDAY - 25 * HOUR;
  const old = await brief(v, other, "rustblog");
  v.clock.at = WEDNESDAY;
  await brief(v, other, "langnews");
  await say(v, other, "anything in the digest about yesterday's outage?");
  assert.match(lastChat(v), /Briefing "Language news"/);
  // Talking about the older one, "the latest digest" is still the newest.
  await say(v, other, "what was in that digest?", old);
  assert.match(lastChat(v), /Briefing "Rust blog"/);
  await say(v, other, "what's in the latest digest?");
  assert.match(lastChat(v), /Briefing "Language news"/);
});
