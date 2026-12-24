import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { said, StandInModel } from "./models.js";
import { Bot } from "../src/bot.js";
import { CHAT_INSTRUCTIONS } from "../src/chat/answer.js";
import { CARRY_BYTES, digestContext, pickOffered, render, select, STOP, type Chosen } from "../src/chat/context.js";
import { chatScope, reconcileChat } from "../src/chat/scope.js";
import { LivingChat, LIVING_LIMITS, type Turn } from "../src/chat/living.js";
import { DigestTurns } from "../src/chat/digest-turns.js";
import { isOperational, ROUTE_POLICY } from "../src/chat/route.js";
import { loadConfig } from "../src/config.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { Ledger, SNAPSHOT_KEEP } from "../src/ledger.js";
import { renderBriefing, renderList } from "../src/briefings/render.js";
import { CLIENT } from "../src/model/providers.js";
import { CHECK_CASES, checkKey, checkResult, suiteVersion } from "../src/model/checks.js";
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
// Telegram message; every message carries the recent exchanges and the newest
// briefing, or the one an exchange last picked; 12 exchanges, 24 hours and 8 KiB
// are carried at most; /new and a provider change clear them, and a restart does only with the RAM setting; the route that has tools never sees a transcript.

// 7:05 AM on Wednesday 2026-12-23 in New York.
const WEDNESDAY = Date.parse("2026-12-23T12:05:00.000Z");
const HOUR = 3_600_000;
const BLOG = "https://blog.rust-lang.org/feed.xml";

const web: typeof fetch = async (input) => {
  const url = String(input);
  if (url.includes("blog.rust-lang.org")) return new Response(fixture("briefings/rust-blog-feed.xml"));
  if (url.includes("reddit.com")) return new Response("blocked", { status: 403 });
  if (url.includes("api.github.com/repos/spring-projects/spring-boot/releases")) return new Response(fixture("briefings/spring-boot-releases.json"));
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
  model: StandInModel;
  clock: { at: number };
  specs: string[];
  // Answers a model call itself when set, so a test can make one slow, fail or call a tool.
  script: { answer?: (prompt: unknown[]) => Promise<ReturnType<typeof says> | undefined> | ReturnType<typeof says> | undefined };
}

function world(): World {
  const dir = mkdtempSync(join(tmpdir(), "tuber-chat-"));
  const store = Ledger.open(dir);
  for (const spec of ["anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.5", "openai/gpt-5.6-terra"]) store.recordCheck(spec, checkKey(config(), parseSpec(spec)!), true, "2026-12-15T00:00:00Z");
  store.setSetting("briefings_seeded", "2026-12-23");
  for (const [name, title] of [["rustblog", "Rust blog"], ["langnews", "Language news"]] as const) {
    store.saveBriefing({ name, title, days: [3], time: "07:00", enabled: true, prompt: "Rust language updates", scope: "Rust language updates", sources: SOURCES });
  }
  let said = 0;
  const script: World["script"] = {};
  const model = new StandInModel({
    reply: async ({ prompt }) => {
      const scripted = await script.answer?.(prompt);
      if (scripted) return scripted;
      const system = JSON.stringify(prompt[0]);
      if (system.includes("You write one scheduled briefing")) return says(JSON.stringify({ lead: { text: "Rustup 1.29.4 is out.", cites: [1] }, sections: [], quiet: false }));
      if (system.includes("chatting with one person")) return says(chatReply(++said));
      return prompt.at(-1)!.role === "toolResult" ? says("Done.") : says("Tool route reply");
    },
  });
  return { store, dir, chat: new FakeChat(), library: new Library(), model, clock: { at: WEDNESDAY }, specs: [], script };
}

// A scripted answer as long and as plain as a model's: several sentences, a figure and a closing question.
const chatReply = (n: number) => `Chat reply ${n}. That is the short answer, in a sentence. The longer one has a few details, such as version 1.29.4 and a date, and a question to finish: do you want more?`;

const scopeOf = (w: World) => chatScope(config(), w.store, OWNER);

// The process is gone and the files are not: the ledger is opened again from its file.
function restart(w: World): void {
  w.store.close();
  w.store = Ledger.open(w.dir);
}

// A bot over the world; a second one over the same world is a restart.
function boot(w: World, env: NodeJS.ProcessEnv = {}): Bot {
  const settings = config(env);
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
    // The conversation is a file under the state folder, which a restart finds again; RAM mode keeps it out of that folder.
    kernelDir: w.dir,
  });
}

// Turns made by hand, for tests of how select and render use them: the order, the filter on what had been read and the shape are the
// conversation's own (chat/living.ts), and the conversation's tests below read them back from a real file.
class Seeded {
  private readonly list: Turn[] = [];
  scope(_key: string): void {}
  record(_chat: number, turn: Omit<Turn, "id" | "subject"> & { subject?: string | null }): void {
    this.list.push({ id: this.list.length, subject: null, ...turn });
  }
  turns(_chat: number, _now: number, before = Number.MAX_SAFE_INTEGER): Turn[] {
    return this.list.filter((turn) => turn.userMessage < before).sort((a, b) => a.userMessage - b.userMessage).map((turn) => ({ ...turn, reply: turn.replyMessage < before ? turn.reply : "" }));
  }
}
const selectFrom = (memory: Seeded, store: Ledger, scope: string, incoming: Parameters<typeof select>[3]) => select(memory.turns(incoming.chatId, incoming.now, incoming.messageId), store, scope, incoming);

// The exchanges the conversation holds, as code reads them back from its file.
const kept = (w: World) => new LivingChat(w.store, w.dir, false).turns(OWNER, w.clock.at);

// Every byte of every file under the state folder, the ledger's and the conversation's alike, with their write-ahead logs.
function filesHold(dir: string, words: string): boolean {
  if (!existsSync(dir)) return false;
  const walk = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(folder, entry.name)) : [join(folder, entry.name)]));
  return walk(dir).some((file) => readFileSync(file).includes(words));
}

const chatCalls = (w: World) => w.model.asked.filter((call) => JSON.stringify(call.prompt[0]).includes("chatting with one person"));
// The text a chat call was sent as the person's message, with the context before it.
const lastChat = (w: World): string => {
  const call = chatCalls(w).at(-1)!;
  return call.prompt.filter((message) => message.role !== "system").map((message) => `${message.role}: ${said(message)}`).join("\n");
};
// The roles of the messages the model was last asked, after its instructions: the earlier turns come as the turns they were.
const lastRoles = (w: World): string[] => chatCalls(w).at(-1)!.prompt.filter((message) => message.role !== "system").map((message) => message.role);
// Only the message the model was asked last.
const lastMessage = (w: World): string => said(chatCalls(w).at(-1)!.prompt.at(-1)!);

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

  const [snapshot] = w.store.snapshots(OWNER, scopeOf(w), "2026-12-01T00:00:00Z");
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

// Intent: "after a digest, i might want to ask questions", and the plan's "explicit replies before the active topic".
test("a reply to a briefing carries that briefing, and the recent conversation still travels with it", async () => {
  const w = world();
  const bot = boot(w);
  const id = await brief(w, bot);
  await say(w, bot, "my sister is called Ottoline");

  await say(w, bot, "why did reddit fail?", id);

  assert.match(lastMessage(w), /Claim 1/);
  assert.match(lastChat(w), /user: [\s\S]*The person's message:\nmy sister is called Ottoline/);
  await say(w, bot, "and the blog?");
  assert.match(lastMessage(w), /Claim 1/);
  assert.match(lastChat(w), /The person's message:\nwhy did reddit fail\?/);
});

// Intent: "explicit replies before the active topic": the message replied to is named whole, however much has been said since.
test("a reply to an older answer names that answer whole, and the recent conversation travels with it", async () => {
  const w = world();
  const bot = boot(w);
  w.script.answer = (prompt) => (JSON.stringify(prompt.at(-1)).split("person's message")[1]?.includes("Ottoline") ? says("What a lovely name for a sister. Is she older or younger than you?") : undefined);
  await say(w, bot, "my sister is called Ottoline");
  const older = w.chat.sent.at(-1)!.messageId;
  await say(w, bot, "how do otters sleep?");
  await say(w, bot, "what is a good name for a boat?");

  await say(w, bot, "she is older", older);

  assert.match(lastMessage(w), /replying to your answer of Dec 23, 7:05 AM ET: "What a lovely name for a sister\. Is she older or younger than you\?"/);
  assert.deepEqual(lastRoles(w), ["user", "assistant", "user", "assistant", "user", "assistant", "user"]);
  assert.match(lastChat(w), /The person's message:\nhow do otters sleep\?/);
  assert.match(lastChat(w), /The person's message:\nwhat is a good name for a boat\?/);
});

// Intent: "work like any LLM chat with a running context", and the captain's choice to always send the latest exchanges and let the model judge.
test("every message carries the recent exchanges, whatever it says, and none from before /new", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "my sister is called Ottoline");
  await say(w, bot, "how do otters sleep?");

  await say(w, bot, "who won the cricket match yesterday?");
  assert.match(lastChat(w), /my sister is called Ottoline[\s\S]*how do otters sleep\?/);
  for (const text of ["tell me more", "what should I get her?", "how long?", "why is the sky blue?"]) {
    await say(w, bot, text);
    assert.match(lastChat(w), /Ottoline/, text);
    assert.match(lastChat(w), /otters/, text);
  }

  await say(w, bot, "/new");
  await say(w, bot, "tell me more");
  assert.doesNotMatch(lastChat(w), /Ottoline|otters/);
});

test("ordinary chat runs with no tools, and an exchange is remembered with its reply's number and the time it was said", async () => {
  const w = world();
  const bot = boot(w);

  await say(w, bot, "what's a good name for a boat?");
  const reply = w.chat.sent.at(-1)!;
  assert.equal(chatCalls(w)[0]!.tools?.length ?? 0, 0);
  assert.equal(w.model.asked.length, 1);

  const [turn] = await kept(w);
  assert.equal(turn!.replyMessage, reply.messageId);
  assert.equal(turn!.reply, chatReply(1));
  assert.equal(turn!.at, WEDNESDAY);

  // The model reads its earlier turn as the turn it was: the person's message with its time, then its own answer.
  w.clock.at += 2 * HOUR;
  await say(w, bot, "and what about a name for the dog?");
  assert.deepEqual(lastRoles(w), ["user", "assistant", "user"]);
  assert.match(lastChat(w), /user: The time now is Wednesday, Dec 23, 2026, 7:05 AM ET\.\n\nThe person's message:\nwhat's a good name for a boat\?\nassistant: Chat reply 1\. [^\n]*do you want more\?\nuser: The time now is Wednesday, Dec 23, 2026, 9:05 AM ET\./);
});

// Intent: TUBE-144's answer, "at 40 exchanges the conversation starts over and says so".
test("forty exchanges are kept in one conversation, and the next message starts a new one and says so", async () => {
  const w = world();
  const bot = boot(w);
  for (let i = 1; i <= LIVING_LIMITS.exchanges; i++) await say(w, bot, `about otters, part ${i}`);

  assert.equal((await kept(w)).length, LIVING_LIMITS.exchanges);
  assert.match(lastChat(w), /part 1\b[\s\S]*part 39\b/);

  const reply = await say(w, bot, "about otters, part 41");

  assert.match(reply, /^That was the 40th exchange of this conversation, so I started a new one and no longer carry what we said before\.\n\nChat reply 41\./);
  assert.deepEqual((await kept(w)).map((turn) => turn.user), ["about otters, part 41"]);
  assert.doesNotMatch(lastChat(w), /part 40/);
  assert.equal(filesHold(w.dir, "about otters, part 1:"), false);
});

test("/new forgets the conversation and a question waiting for a yes, and a briefing can still be replied to", async () => {
  const w = world();
  const bot = boot(w);
  w.library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });
  const id = await brief(w, bot);
  await say(w, bot, "my sister is called Ottoline");
  await say(w, bot, "delete https://readinglite.ai/readings/rd_essay");
  const modelCalls = w.model.asked.length;

  assert.match(await say(w, bot, "/new"), /Started a new conversation/);
  await say(w, bot, "yes");

  assert.deepEqual(w.library.deleted, []);
  assert.equal(w.model.asked.length, modelCalls + 1);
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

// Intent: TUBE-144's answer "quiet": the 24 hours run from the last message, not from the first.
test("a conversation is carried for 24 hours after the last message, and not after more quiet than that", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "my sister is called Ottoline");

  w.clock.at += 23 * HOUR;
  await say(w, bot, "what did I tell you?");
  assert.match(lastChat(w), /Ottoline/);

  w.clock.at += 2 * HOUR;
  await say(w, bot, "and what did I tell you earlier?");
  assert.match(lastChat(w), /Ottoline/);

  w.clock.at += 24 * HOUR;
  await say(w, bot, "what did I tell you the day before?");
  assert.doesNotMatch(lastChat(w), /Ottoline/);
  assert.equal(filesHold(w.dir, "Ottoline"), false);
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
  // Nothing of it is under the state folder: the ledger and the conversation's folder hold none of the words.
  assert.equal(filesHold(ram.dir, "Ottoline"), false);
  await say(ram, boot(ram, { TUBER_CHAT_MEMORY: "ram" }), "what did I tell you?");
  assert.doesNotMatch(lastChat(ram), /Ottoline/);
});

// Intent: the captain's ruling that chat memory spans companies: what was said, and a briefing sent, stay
// available after the model moves to another company and back.
test("what was said and a briefing sent are kept when the model changes company", async () => {
  const w = world();
  const bot = boot(w);
  const id = await brief(w, bot);
  await say(w, bot, "my sister is called Ottoline");

  assert.equal(await say(w, bot, "model openai/gpt-5.6-terra"), "Model: openai/gpt-5.6-terra");
  await say(w, bot, "what did I tell you?");
  assert.match(lastChat(w), /Ottoline/);
  await say(w, bot, "why did reddit fail?", id);
  assert.match(lastChat(w), /Claim 1/);

  await say(w, bot, "model anthropic/claude-opus-5.5");
  await say(w, boot(w), "what did I tell you?");
  assert.match(lastChat(w), /Ottoline/);
});

test("a slow reply that is overtaken by /new leaves nothing remembered", async () => {
  const w = world();
  const bot = boot(w);
  let finish = () => {};
  let asked = () => {};
  const reached = new Promise<void>((resolve) => (asked = resolve));
  w.script.answer = async (prompt) => {
    if (JSON.stringify(prompt).includes("slow question")) {
      asked();
      await new Promise<void>((resolve) => (finish = resolve));
    }
    return undefined;
  };

  const slow = bot.handle(w.chat.says("a slow question about otters"));
  await reached;
  const reset = bot.handle(w.chat.says("/new"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  finish();
  await Promise.all([slow, reset]);

  assert.deepEqual(await kept(w), []);
  assert.equal(filesHold(w.dir, "otters"), false);
});

// Intent: the captain's ruling that chat memory spans companies, whoever changes the setting.
test("a company changed outside the chat keeps the conversation at the next message", async () => {
  const w = world();
  await say(w, boot(w), "my sister is called Ottoline");

  w.store.setSetting("model", "openai/gpt-5.6-terra");
  await say(w, boot(w), "what did I tell you?");

  assert.match(lastChat(w), /Ottoline/);
});

test("a yes or no that nothing was waiting for is answered but not kept as conversation", async () => {
  const w = world();
  const bot = boot(w);

  assert.equal(await say(w, bot, "yes"), chatReply(1));

  assert.deepEqual(await kept(w), []);
  assert.equal(filesHold(w.dir, "yes"), false);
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
  const before = w.model.asked.length;

  await say(w, bot, "https://paulgraham.com/greatwork.html");
  await say(w, bot, "/brief list");
  await say(w, bot, "status");
  await say(w, bot, "delete https://readinglite.ai/readings/rd_essay");
  assert.equal(w.model.asked.length, before);
  await say(w, bot, "yes");

  assert.deepEqual(w.library.deleted, ["rd_essay"]);
  assert.equal(w.model.asked.length, before);
  // The link's saved facts are kept as an exchange; a yes that confirmed something is not conversation.
  assert.equal((await kept(w)).length, 2);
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
  assert.equal(w.model.asked.length, 0);
});

test("a request to act goes to the model with tools and one message, never a transcript, briefing text or confirmation text", async () => {
  const w = world();
  const bot = boot(w);
  const id = await brief(w, bot);
  await say(w, bot, "my sister is called Ottoline");
  await say(w, bot, "why did reddit fail?", id);
  w.script.answer = (prompt) => {
    if (!JSON.stringify(prompt).includes("move rustblog")) return undefined;
    return (prompt.at(-1) as { role: string }).role === "toolResult" ? says("Done.") : calls("propose_routine_change", { action: "set_time", name: "rustblog", time: "8am" });
  };

  const question = await say(w, bot, "move rustblog to 8am");
  assert.match(question, /Reply yes/);
  await say(w, bot, "what did the question say?");

  const operational = w.model.asked.find((call) => call.tools?.length);
  const sent = JSON.stringify(operational!.prompt);
  assert.match(sent, /move rustblog to 8am/);
  assert.doesNotMatch(sent, /Ottoline|Claim 1|Rustup|reddit/);
  // What the chat later carries has none of the confirmation material.
  assert.doesNotMatch(lastChat(w), /Reply yes|Before:|move rustblog/);
});

test("a reply to a routine's message gives the tool route that routine's name written by code, and none of what the routine said", async () => {
  const w = world();
  const bot = boot(w);
  const id = await brief(w, bot);
  w.script.answer = (prompt) => {
    if (!JSON.stringify(prompt).includes("to 8am")) return undefined;
    return (prompt.at(-1) as { role: string }).role === "toolResult" ? says("Done.") : calls("propose_routine_change", { action: "set_time", name: "rustblog", time: "8am" });
  };

  await say(w, bot, "move it to 8am", id);

  const operational = w.model.asked.find((call) => call.tools?.length);
  const sent = JSON.stringify(operational!.prompt);
  assert.match(sent, /replies to a message from the routine named rustblog\.[\s\S]{1,4}move it to 8am/);
  assert.doesNotMatch(sent, /Claim 1|Rustup|reddit/);
});

test("a model that does not answer is a plain refusal and leaves nothing remembered", async () => {
  const w = world();
  const bot = boot(w);
  w.script.answer = () => {
    throw new Error("overloaded");
  };

  assert.match(await say(w, bot, "what's a good name for a boat?"), /Model unavailable: overloaded/);

  assert.deepEqual(await kept(w), []);
  // The message no model answered is hidden from what the model reads next.
  w.script.answer = undefined;
  await say(w, bot, "and a name for the dog?");
  assert.doesNotMatch(lastChat(w), /name for a boat/);
  assert.deepEqual(lastRoles(w), ["user"]);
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
  const memory = new Seeded();
  memory.scope("k");
  memory.record(OWNER, { snapshot: null, userMessage: 10, replyMessage: 11, user: "about otters", reply: "ok", at: WEDNESDAY });
  // Its reply landed after the question below was sent: the question is carried, the reply not.
  memory.record(OWNER, { snapshot: null, userMessage: 13, replyMessage: 17, user: "more otters", reply: "ok", at: WEDNESDAY });
  memory.record(OWNER, { snapshot: null, userMessage: 20, replyMessage: 21, user: "otters again", reply: "ok", at: WEDNESDAY });

  const chosen = selectFrom(memory, store, "k", { chatId: OWNER, messageId: 15, replyTo: undefined, text: "and otters pups?", now: WEDNESDAY });

  assert.ok(!("ask" in chosen));
  assert.ok("turns" in chosen);
  assert.deepEqual(chosen.turns.map((turn) => [turn.userMessage, turn.reply]), [[10, "ok"], [13, ""]]);
});

test("the check set is versioned by the chat instructions, the routing policy and the cases, so every model qualifies again", () => {
  const now = suiteVersion();

  assert.match(now, /^[0-9a-f]{16}$/);
  assert.notEqual(suiteVersion(CHECK_CASES, ""), now);
  assert.notEqual(suiteVersion(CHECK_CASES, CHAT_INSTRUCTIONS, ROUTE_POLICY.replace("asksToLookUp", "asksToLookUpAnything")), now);
  assert.notEqual(suiteVersion(CHECK_CASES.slice(1)), now);
  assert.notEqual(suiteVersion(CHECK_CASES, CHAT_INSTRUCTIONS, ROUTE_POLICY, { ...CLIENT, streamed: false }), now);
  assert.notEqual(suiteVersion(CHECK_CASES, CHAT_INSTRUCTIONS, ROUTE_POLICY, { ...CLIENT, compat: { ...CLIENT.compat, maxTokensField: "max_completion_tokens" } }), now);
  assert.equal(suiteVersion(), now);
});

test("a pass recorded before the instructions or the routing changed is not a pass now", () => {
  const store = ledger();
  const spec = parseSpec("anthropic/claude-opus-5.5")!;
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

// Intent: TUBE-144's answer "quiet": the conversation is forgotten whole 24 hours after the last message, checked at each message and by a timer,
// and after the deadline no file under the state folder holds the words.
test("24 quiet hours delete the file whole: just inside it is still there, each message moves the deadline, after it no file holds the words", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "my sister is called Ottoline");
  assert.ok(filesHold(w.dir, "Ottoline"));

  w.clock.at += 23 * HOUR + 59 * 60_000;
  await (bot as unknown as { sweepMemory(): Promise<void> }).sweepMemory();
  assert.ok(filesHold(w.dir, "Ottoline"));

  // A message at 23 hours 59 minutes moves the deadline: the first words are still read 40 hours after they were said.
  await say(w, bot, "her cat is called Mildred");
  w.clock.at += 16 * HOUR;
  await (bot as unknown as { sweepMemory(): Promise<void> }).sweepMemory();
  assert.ok(filesHold(w.dir, "Ottoline") && filesHold(w.dir, "Mildred"));

  w.clock.at += 8 * HOUR + 1_000;
  await (bot as unknown as { sweepMemory(): Promise<void> }).sweepMemory();

  assert.equal(filesHold(w.dir, "Ottoline"), false);
  assert.equal(filesHold(w.dir, "Mildred"), false);
  assert.deepEqual(await kept(w), []);
});

test("a message after 24 quiet hours finds no file to read, and the words it asks about are in no file", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "my sister is called Ottoline");

  w.clock.at += 25 * HOUR;
  await say(w, bot, "what did I tell you?");

  assert.doesNotMatch(lastChat(w), /Ottoline/);
  assert.equal(filesHold(w.dir, "Ottoline"), false);
  assert.ok(filesHold(w.dir, "what did I tell you?"));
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
  const memory = new Seeded();
  memory.scope("k");
  store.addSnapshot(snapshotOf({ messageId: 100, ids: [100, 101, 102] }));

  assert.equal(store.snapshots(OWNER, "k", "2000-01-01T00:00:00Z").length, 1);
  for (const part of [100, 101, 102]) {
    const chosen = selectFrom(memory, store, "k", { chatId: OWNER, messageId: 200, replyTo: part, text: "what was the first item?", now: WEDNESDAY });
    assert.ok(!("ask" in chosen) && chosen.picked?.messageId === 100, `reply to part ${part}`);
  }
  const unthreaded = selectFrom(memory, store, "k", { chatId: OWNER, messageId: 200, replyTo: undefined, text: "what did the digest say?", now: WEDNESDAY });
  assert.ok(!("ask" in unthreaded) && unthreaded.snapshots.at(-1)?.messageId === 100);
  // A question typed between the first and last part is not about a delivery still being sent.
  const early = selectFrom(memory, store, "k", { chatId: OWNER, messageId: 101, replyTo: undefined, text: "what did the digest say?", now: WEDNESDAY });
  assert.ok(!("ask" in early) && early.snapshots.length === 0);
});

test("a snapshot is kept per scope: another bot's entry with the same message number is not replaced", () => {
  const store = ledger();
  store.addSnapshot(snapshotOf({ provider: "bot-a/1/anthropic/0", claims: [{ text: "A's claim.", from: [] }] }));
  store.addSnapshot(snapshotOf({ provider: "bot-b/1/anthropic/0", claims: [{ text: "B's claim.", from: [] }] }));

  assert.equal(store.snapshots(OWNER, "bot-a/1/anthropic/0", "2000-01-01T00:00:00Z")[0]!.claims[0]!.text, "A's claim.");
  assert.equal(store.snapshots(OWNER, "bot-b/1/anthropic/0", "2000-01-01T00:00:00Z")[0]!.claims[0]!.text, "B's claim.");
});

// Intent: the captain's ruling that chat memory spans companies: a change of model, even to another
// company's, keeps the conversation, and a change of gateway still ends it.
test("a conversation is kept across every company's models and ended only by another gateway", () => {
  const w = world();
  const at = (gateway: string) => config({ TUBER_CLOUDFLARE_GATEWAY: gateway });
  const first = chatScope(at("tuber"), w.store, OWNER);

  w.store.setSetting("model", "openai/gpt-6-luna");
  reconcileChat(at("tuber"), w.store);
  assert.equal(chatScope(at("tuber"), w.store, OWNER), first);
  const moved = chatScope(at("elsewhere"), w.store, OWNER);
  assert.notEqual(moved, first);
  assert.notEqual(chatScope(at("tuber"), w.store, OWNER), moved);
});

// Intent: the digest holds the owner's calendar, so the privacy reset (a change of gateway, RAM mode at start) deletes what was said about it, with no chat message needed.
test("exchanges about a digest are deleted by a change of gateway and by RAM mode at start, before any message", () => {
  const w = world();
  const at = (gateway: string) => config({ TUBER_CLOUDFLARE_GATEWAY: gateway });
  const scope = chatScope(at("tuber"), w.store, OWNER);
  new DigestTurns(w.store, false).record(scope, WEDNESDAY, { snapshot: 900, userMessage: 1, replyMessage: 2, user: "when is the dentist?", reply: "At nine.", at: WEDNESDAY });
  assert.equal(new DigestTurns(w.store, false).turns(scope, WEDNESDAY).length, 1);
  chatScope(at("elsewhere"), w.store, OWNER);
  assert.equal(w.store.setting("chat_digest_turns"), undefined);
  assert.equal(new DigestTurns(w.store, false).turns(scope, WEDNESDAY).length, 0);

  new DigestTurns(w.store, false).record(scope, WEDNESDAY, { snapshot: 900, userMessage: 1, replyMessage: 2, user: "when is the dentist?", reply: "At nine.", at: WEDNESDAY });
  new DigestTurns(w.store, true);
  assert.equal(w.store.setting("chat_digest_turns"), undefined);
});

// Intent: an answer sent after a question is not visible to it, as in the living conversation, so a queued follow-up cannot read it.
test("a question about a digest does not see an answer that was sent after it was typed", () => {
  const w = world();
  const held = new DigestTurns(w.store, false);
  held.record("k", WEDNESDAY, { snapshot: 900, userMessage: 10, replyMessage: 12, user: "when is the dentist?", reply: "At nine.", at: WEDNESDAY });
  const [seen] = held.turns("k", WEDNESDAY, 11);
  assert.equal(seen!.user, "when is the dentist?");
  assert.equal(seen!.reply, "");
  assert.equal(held.turns("k", WEDNESDAY, 13)[0]!.reply, "At nine.");
});

// Intent: "ask questions after a digest": a reply to an older digest answer keeps that exchange's question, once with its answer, however much else was said.
test("a reply to a digest answer carries that question and answer once, even after many other digest exchanges", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "hello there");
  w.chat.messageId = 1000;
  w.store.addSnapshot({ chatId: OWNER, messageId: 900, provider: scopeOf(w), name: "morning", title: "Morning digest", kind: "digest", sentAt: new Date(WEDNESDAY - HOUR).toISOString(), claims: [{ text: "Calendar: Dentist at 9.", from: [] }], sources: [] });
  await say(w, bot, "when is the dentist?", 900);
  const first = w.chat.sent.at(-1)!.messageId;
  for (let i = 0; i < 4; i++) await say(w, bot, `digest filler ${i} ${"x".repeat(1500)}`, 900);
  await say(w, bot, "and who goes with me?", first);
  const text = lastChat(w);
  assert.equal(text.match(/when is the dentist\?/g)?.length, 1);
  assert.equal(text.match(/Chat reply 2/g)?.length ?? 0, 1);
});

// Intent: a reply to a digest answer keeps its question and answer even when the exchange alone is as long as a message may be (Telegram allows 4,096 characters, multibyte ones included).
test("a reply to a digest answer that is oversized keeps part of its question and of its answer, labeled, once, inside the 8 KiB the context may carry", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "hello there");
  w.chat.messageId = 1000;
  const claims = Array.from({ length: 30 }, (_, i) => ({ text: `Calendar: Event ${i} ${"padding ".repeat(60)}`, from: [] }));
  w.store.addSnapshot({ chatId: OWNER, messageId: 900, provider: scopeOf(w), name: "morning", title: "Morning digest", kind: "digest", sentAt: new Date(WEDNESDAY - HOUR).toISOString(), claims, sources: [] });
  await say(w, bot, `QSTART ${"😀".repeat(3000)} QEND`, 900);
  const first = w.chat.sent.at(-1)!.messageId;
  for (let i = 0; i < 3; i++) await say(w, bot, `digest filler ${i} ${"x".repeat(3000)}`, 900);
  await say(w, bot, "and who goes with me?", first);
  const message = lastMessage(w);
  assert.equal(message.match(/QSTART/g)?.length, 1);
  assert.equal(message.match(/The exchange the person is replying to:/g)?.length, 1);
  assert.equal(message.match(/Chat reply 2/g)?.length ?? 0, 1);
  const carried = message.slice(message.indexOf("\n") + 1, message.indexOf("\nThe person's message:"));
  assert.ok(Buffer.byteLength(carried, "utf8") <= 8 * 1024, `${Buffer.byteLength(carried, "utf8")} bytes carried`);
  // A digest named in the message, with no reply, is held to the same limit.
  await say(w, bot, "what did the morning digest say about the dentist?");
  const named = lastMessage(w);
  const namedCarried = named.slice(named.indexOf("\n") + 1, named.indexOf("\nThe person's message:"));
  assert.match(namedCarried, /Morning digest/);
  assert.ok(Buffer.byteLength(namedCarried, "utf8") <= 8 * 1024, `${Buffer.byteLength(namedCarried, "utf8")} bytes carried when named`);
});

// Intent: what a message about a digest is given never passes the 8 KiB the context may carry, however a reply, a naming message, the briefing and the earlier exchanges happen to add up, headings and joins included.
test("the context given for a digest question stays within 8 KiB whatever sizes its parts have", () => {
  const snapshot = { chatId: OWNER, messageId: 900, provider: "k", name: "morning", title: `Morning digest ${"é".repeat(3000)}`, kind: "digest" as const, sentAt: new Date(WEDNESDAY - HOUR).toISOString(), claims: Array.from({ length: 20 }, (_, i) => ({ text: `Calendar: Event ${i} ${"padding ".repeat(40)}`, from: [] })), sources: [] };
  const turn = (id: number, size: number): Turn => ({ id, subject: null, snapshot: 900, digest: true, userMessage: id * 10, replyMessage: id * 10 + 1, user: `question ${id} ${"q".repeat(size)}`, reply: `answer ${id} ${"a".repeat(size)}`, at: WEDNESDAY - HOUR + id });
  for (let size = 300; size < 420; size++) {
    // Many small exchanges, so the earlier turns fill whatever room is left to within a few bytes.
    const turns = [turn(1, size), ...Array.from({ length: 150 }, (_, i) => turn(i + 2, 20 + ((size * 7 + i * 13) % 31))), turn(200, size * 6)];
    const base = { forgotten: false, asksAboutSources: false, terms: [], turns, snapshots: [snapshot], picked: snapshot } satisfies Chosen;
    for (const chosen of [base, { ...base, target: turns[0] }, { ...base, target: turns[turns.length - 1] }] as Chosen[]) {
      const text = digestContext(chosen);
      assert.ok(Buffer.byteLength(text, "utf8") <= CARRY_BYTES, `${Buffer.byteLength(text, "utf8")} bytes at size ${size}`);
      if (chosen.target) assert.equal(text.match(/The exchange the person is replying to:/g)?.length, 1);
    }
  }
});

// Intent: a reply to a digest keeps the digest it is about when an older ordinary briefing with an oversized title is recalled beside it.
test("an older briefing's oversized title never costs a digest question its own heading or claims", () => {
  const digest = { chatId: OWNER, messageId: 900, provider: "k", name: "morning", title: "Morning digest", kind: "digest" as const, sentAt: new Date(WEDNESDAY - HOUR).toISOString(), claims: [{ text: "Calendar: Dentist at 4 PM", from: [] }], sources: [] };
  const older = { ...digest, messageId: 800, name: "other", title: `Older ${"é".repeat(3000)}`, kind: "list" as const, sentAt: new Date(WEDNESDAY - 2 * HOUR).toISOString(), claims: [{ text: "Older claim", from: [] }] };
  const turn: Turn = { id: 1, subject: null, snapshot: 900, digest: true, userMessage: 10, replyMessage: 11, user: "who is the dentist?", reply: "At 4 PM.", at: WEDNESDAY - HOUR };
  const chosen = { forgotten: false, asksAboutSources: false, terms: [], turns: [turn], snapshots: [older, digest], picked: digest, target: turn } satisfies Chosen;
  const text = digestContext(chosen);
  assert.ok(Buffer.byteLength(text, "utf8") <= CARRY_BYTES);
  assert.match(text, /Briefing "Morning digest"/);
  assert.match(text, /Calendar: Dentist at 4 PM/);
  assert.match(text, /The exchange the person is replying to:/);
});

// Intent: "source details on request": a question for the source of one digest fact keeps that fact's checked page when the briefing is too long, and never the other fact's page.
test("a source question keeps the page behind the fact asked about when the digest is longer than its share", () => {
  const digest = {
    chatId: OWNER, messageId: 900, provider: "k", name: "morning", title: "Morning digest", kind: "digest" as const, sentAt: new Date(WEDNESDAY - HOUR).toISOString(),
    claims: [{ text: `Sports: Penguins won 4-3. ${"padding ".repeat(80)}`, from: ["page-1"] }, { text: `Sports: Wolves lost 99-90. ${"padding ".repeat(80)}`, from: ["page-2"] }, ...Array.from({ length: 20 }, (_, i) => ({ text: `Calendar: Event ${i} ${"padding ".repeat(60)}`, from: [] }))],
    sources: [{ id: "page-1", label: "www.espn.com", url: "https://www.espn.com/nhl/recap/_/gameId/401", status: "read" as const, at: new Date(WEDNESDAY - HOUR).toISOString() }, { id: "page-2", label: "www.espn.com", url: "https://www.espn.com/nba/game/_/gameId/402", status: "read" as const, at: new Date(WEDNESDAY - HOUR).toISOString() }],
  };
  const chosen = { forgotten: false, asksAboutSources: false, asksWhere: true, terms: ["penguins"], turns: [], snapshots: [digest], picked: digest } satisfies Chosen;
  const text = digestContext(chosen);
  assert.ok(Buffer.byteLength(text, "utf8") <= CARRY_BYTES);
  assert.match(text, /gameId\/401/);
  assert.doesNotMatch(text, /gameId\/402/);
});

// Intent: an exchange about a digest leaves the ledger when it is 24 hours old, not only when every exchange is.
test("an exchange about a digest is deleted from the ledger 24 hours after its own time, the newer one staying", () => {
  const w = world();
  const held = new DigestTurns(w.store, false);
  held.record("k", WEDNESDAY, { snapshot: 900, userMessage: 1, replyMessage: 2, user: "first dentist question", reply: "At nine.", at: WEDNESDAY });
  held.record("k", WEDNESDAY + 23 * HOUR, { snapshot: 900, userMessage: 3, replyMessage: 4, user: "second question", reply: "Later.", at: WEDNESDAY + 23 * HOUR });
  held.expire(WEDNESDAY + 25 * HOUR);
  assert.doesNotMatch(w.store.setting("chat_digest_turns")!, /first dentist question/);
  assert.match(w.store.setting("chat_digest_turns")!, /second question/);
  held.expire(WEDNESDAY + 48 * HOUR);
  assert.equal(w.store.setting("chat_digest_turns"), undefined);
});

// Intent: the approved disk choice limits retention to 24 hours, and RAM mode keeps the conversation off the state folder.
test("in RAM mode what an earlier disk run left in the state folder is deleted at start", async () => {
  const w = world();
  await say(w, boot(w), "my sister is called Ottoline");
  assert.ok(filesHold(w.dir, "Ottoline"));

  const ram = boot(w, { TUBER_CHAT_MEMORY: "ram" });

  assert.equal(filesHold(w.dir, "Ottoline"), false);
  await say(w, ram, "what did I tell you?");
  assert.doesNotMatch(lastChat(w), /Ottoline/);
  assert.equal(existsSync(join(w.dir, "chat")) ? readdirSync(join(w.dir, "chat")).length : 0, 0);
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
  const memory = new Seeded();
  memory.scope("k");
  store.addSnapshot(snapshotOf({ sources, claims }));

  const chosen = selectFrom(memory, store, "k", { chatId: OWNER, messageId: 200, replyTo: 100, text: "did reddit fail?", now: WEDNESDAY });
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
    { name: "x", title: "X", days: [3], time: "07:00", enabled: true, prompt: "s", scope: "s", sources: SOURCES },
    { fetch: web, page: undefined, since: new Date(WEDNESDAY - 7 * 24 * HOUR), now: () => new Date(clock[next++]!) },
  );

  // The two reads end in either order; each carries the moment of its own end.
  assert.deepEqual([first!.at, second!.at].sort(), ["2026-12-23T12:00:01.000Z", "2026-12-23T12:00:09.000Z"]);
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

// Intent: "after a digest, i might want to ask questions": a question straight after a digest, whatever words it uses, carries the digest and the earlier chat.
test("a question after a digest carries the digest and the chat before it, with or without a word from the digest", async () => {
  const w = world();
  const bot = boot(w);
  w.script.answer = (prompt) => (JSON.stringify(prompt.at(-1)).includes("otters sleep") ? says("Otters sleep floating on water, often holding paws. Do you want to know why?") : undefined);
  await say(w, bot, "how do otters sleep, and in what kind of water?");
  await brief(w, bot);

  for (const text of ["why?", "tell me more about rustup", "does that rustup change affect me?", "Please tell me more about rustup", "what's the advisory about?"]) {
    await say(w, bot, text);
    assert.match(lastChat(w), /Briefing "Rust blog"[\s\S]*Claim 1/, text);
    assert.match(lastChat(w), /how do otters sleep/, text);
  }
});

// Intent: the plan's "unique recent briefing" is the newest one, and a newer briefing does not hide the conversation.
test("the newest recent briefing is the one carried, and not one past a day", async () => {
  const w = world();
  const bot = boot(w);
  await brief(w, bot, "rustblog");
  w.clock.at += HOUR;
  await brief(w, bot, "langnews");
  await say(w, bot, "tell me more");
  assert.match(lastChat(w), /Briefing "Language news"/);
  assert.doesNotMatch(lastChat(w), /Briefing "Rust blog"/);

  w.clock.at += 25 * HOUR;
  await say(w, bot, "tell me more");
  assert.doesNotMatch(lastChat(w), /Briefing "/);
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
  const before = w.model.asked.length;

  await say(w, bot, "what's the advisory about?", id);
  assert.match(lastChat(w), /Claim 1/);
  await say(w, bot, "give me the short version of today's digest");
  assert.match(lastChat(w), /Claim 1/);

  assert.equal(chatCalls(w).length, 2);
  assert.equal(w.model.asked.length, before + 2);
  assert.equal(w.chat.sent.filter((message) => message.html).length, 1);
});

// Intent: the plan's 8 KiB limit is per request, so an answer within it travels whole.
test("the previous answer travels whole, and a big briefing is held to 8 KiB by cutting its last claims", async () => {
  const w = world();
  const bot = boot(w);
  const items = Array.from({ length: 10 }, (_, i) => `${i + 1}. Item number ${i + 1} is a longish description of something worth knowing, with several details and a figure ${i}.${i}.`).join("\n");
  w.script.answer = (prompt) => (JSON.stringify(prompt.at(-1)).includes("ten things") ? says(`${items}\nThat is the end of the list.`) : undefined);
  await say(w, bot, "list ten things worth knowing about otters");

  await say(w, bot, "tell me more about number 8");

  assert.match(lastChat(w), /Item number 8 is a longish[\s\S]*That is the end of the list\./);

  // A large briefing is cut from its end to fit.
  const snapshot = { ...snapshotOf(), claims: Array.from({ length: 30 }, (_, i) => ({ text: `Claim text ${i} ${"padding ".repeat(80)}`, from: ["Rust Blog"] })) };
  const rendered = render({ snapshots: [snapshot], picked: undefined, turns: [], forgotten: false, asksAboutSources: false, terms: [] });
  assert.ok(Buffer.byteLength(rendered) <= 8 * 1024);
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
  assert.deepEqual((await kept(w)).map((turn) => turn.user), ["what was in that digest?"]);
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

  assert.deepEqual(lastRoles(w), ["user", "assistant", "user", "assistant", "user"]);
  assert.match(lastChat(w), /The person's message:\ntell me about otters[\s\S]*The person's message:\nyes\nassistant: Chat reply 2/);
});

test("a message gets the time now, so the age of a recalled fact is not a guess", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "what's a good name for a boat?");
  w.clock.at += 3 * HOUR;

  await say(w, bot, "and for a dog?");

  assert.match(lastChat(w), /The time now is Wednesday, Dec 23, 2026, 10:05 AM ET\./);
  // The earlier turn keeps the time it was said, so a recalled fact can be aged.
  assert.match(lastChat(w), /The time now is Wednesday, Dec 23, 2026, 7:05 AM ET\.[\s\S]*what's a good name for a boat\?/);
});

const turnsHeld = async (w: World, bot: Bot): Promise<number> => (await (bot as unknown as { living: LivingChat }).living.turns(OWNER, w.clock.at)).length;

// Intent: `/new` clears the conversation for the RAM option as for the disk one, and a company change does not.
test("in RAM mode /new leaves nothing to carry and a /model switch to another company leaves it", async () => {
  const w = world();
  const bot = boot(w, { TUBER_CHAT_MEMORY: "ram" });
  await say(w, bot, "my sister is called Ottoline");
  await say(w, bot, "model openai/gpt-5.6-terra");
  await say(w, bot, "what did I tell you?");
  assert.match(lastChat(w), /Ottoline/);

  await say(w, bot, "/new");
  await say(w, bot, "what did I tell you?");
  assert.doesNotMatch(lastChat(w), /Ottoline/);
});

test("in RAM mode the idle sweep forgets exchanges with no message to read them", async () => {
  const w = world();
  const bot = boot(w, { TUBER_CHAT_MEMORY: "ram" });
  await say(w, bot, "my sister is called Ottoline");
  assert.equal(await turnsHeld(w, bot), 1);

  w.clock.at += 25 * HOUR;
  await (bot as unknown as { sweepMemory(): Promise<void> }).sweepMemory();

  assert.equal(await turnsHeld(w, bot), 0);
});

test("the idle sweep drops a briefing older than seven days with no newer delivery", async () => {
  const w = world();
  const bot = boot(w);
  w.store.addSnapshot(snapshotOf({ sentAt: new Date(WEDNESDAY - 8 * 24 * HOUR).toISOString() }));
  w.store.database.prepare("UPDATE briefing_snapshots SET sent_at = ?").run(new Date(WEDNESDAY - 6 * 24 * HOUR).toISOString());
  w.store.database.prepare("UPDATE briefing_snapshots SET sent_at = ?").run(new Date(WEDNESDAY - 8 * 24 * HOUR).toISOString());

  await (bot as unknown as { sweepMemory(): Promise<void> }).sweepMemory();

  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS n FROM briefing_snapshots").get()!.n, 0);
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
  assert.deepEqual(await kept(w), []);
  assert.equal(filesHold(w.dir, "badgers"), false);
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

// Intent: the captain's ruling that chat memory spans companies, a question waiting for an answer included.
test("a question back is still answered after the company changed between the question and the answer", async () => {
  const w = world();
  const bot = boot(w);
  await brief(w, bot, "rustblog");
  await brief(w, bot, "langnews");
  await say(w, bot, "what was in that digest?");
  assert.equal(chatCalls(w).length, 0);
  w.store.setSetting("model", "openai/gpt-5.6-terra");

  await say(w, bot, "the Rust one");

  assert.match(lastChat(w), /Claim 1/);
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

// Intent: the plan keeps existing requests and lookups working and lets "only explicit current requests enter the existing tool path";
// the captain chose rough rules with the chat as the fallback, so lookups are not missed.
test("requests to act and lookups reach the tools first, and talk about a digest, a reply or ordinary things does not", () => {
  const names = ["rust", "go", "codex", "grok"];
  for (const text of [
    "pause rust", "disable codex", "remove grok", "send me rust", "delete the Rust briefing", "resume the Rust briefing", "turn on rust", "cancel the Rust briefing",
    "give me a digest on AI agents", "send me a briefing about Kubernetes", "make the Rust briefing go out at 8am", "turn the briefings off", "turn the briefings back on",
    "make the Rust briefing daily", "send me a digest covering Kubernetes", "give me a digest of AI news", "create a briefing called Kubernetes", "create a briefing that covers Kubernetes",
    "create a weekly briefing on Kubernetes", "I want to pause the Rust briefing", "let's pause the Rust briefing", "can we move the Rust briefing to 8am?", "save this",
    "move Rust to 8am", "run the go briefing now", "can you save this one for me https://example.com/a", "what's sitting in my inbox?", "delete https://readinglite.ai/readings/rd_essay",
    "latest Spring Boot?", "current Go version?", "what\u2019s the current Spring Boot version?", "advisories for tokio", "latest cobol?", "what is in spring boot 4.1.3?",
    "what's the latest version of TypeScript?", "latest release of Kubernetes?", "is Spring Boot 4.2 out yet?", "what's the latest stable Java version?", "which version of Rust is the latest?",
    "what changed in go 1.25?", "any recent security advisories for the tokio crate?", "look up the current Spring Boot version",
    "what's the latest TypeScript version?", "latest Kubernetes release?", "any advisories for tokio?",
  ]) assert.equal(isOperational(text, names), true, text);
  for (const text of [
    "what did the Rust briefing say about the borrow checker?", "what's the weather in Boston?", "why did reddit fail?", "tell me a joke", "write a Go function that reverses a string",
    "start a Go project for my game", "did the digest mention CVE-2026-1234, or version 1.80?", "why couldn't the Rust briefing reach https://reddit.com/r/rust?",
    "give me more detail on the second item in the digest", "give me the short version of today's digest", "create a summary of the digest", "what's the advisory about?",
    "keep it under 30 minutes", "remove that last sentence", "let's keep it simple", "how do I merge two dicts in Python 3.12?", "what's the latest Arsenal score?",
    "what's the latest on the election?", "what's the latest version of it?", "is that vulnerability serious?",
  ]) assert.equal(isOperational(text, names), false, text);
  // In a reply only a lookup asked for in words is one; the rest is about what was replied to.
  for (const text of ["what's the latest model?", "what's the current record?", "tell me about the 1.29.4 release", "what's the latest version?", "what's the latest Arsenal score?", "what changed in it?", "why couldn't it read https://reddit.com/r/rust?", "keep it under 30 minutes"]) {
    assert.equal(isOperational(text, names, true), false, `${text} (reply)`);
  }
  for (const text of ["look up the current Spring Boot version", "What\u2019s the current Spring Boot version?", "latest TypeScript version?", "latest Spring Boot?", "is Spring Boot 4.2 out yet?", "any advisories for tokio?", "pause rust", "save https://example.com/a"]) assert.equal(isOperational(text, names, true), true, `${text} (reply)`);
});

// Intent: the captain's answer "Pass it to the chat; let more messages try tools first": a message the tool model finds no tool for is answered by the chat, with its context.
test("a message the tool model has no tool for goes on to the chat, which sees the conversation", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "my sister is called Ottoline");
  w.script.answer = (prompt) => (JSON.stringify(prompt[0]).includes("import assistant") ? says("I have no tool for that.") : undefined);

  const reply = await say(w, bot, "latest cobol?");

  assert.match(reply, /^Chat reply 2\./);
  const tools = w.model.asked.filter((call) => call.tools?.length);
  assert.equal(tools.length, 1);
  assert.doesNotMatch(JSON.stringify(tools[0]!.prompt), /Ottoline/);
  assert.match(lastChat(w), /my sister is called Ottoline[\s\S]*latest cobol\?/);
  // The exchange is kept, so the next question leans on it.
  await say(w, bot, "and the one before it?");
  assert.match(lastChat(w), /latest cobol\?/);
});

// Intent: the captain's answer "Remember titles, versions, dates, advisory numbers and links for a day": a saved link or a lookup stays part of the conversation, without article text.
test("what a request saved is remembered as its title and link, and a question about it is answered with them", async () => {
  const w = world();
  const bot = boot(w);
  const url = "https://paulgraham.com/greatwork.html";
  w.script.answer = (prompt) => {
    if (!JSON.stringify(prompt).includes(`keep ${url}`)) return undefined;
    return (prompt.at(-1) as { role: string }).role === "toolResult" ? says("Saved.") : calls("import_url", { url });
  };
  const saved = await say(w, bot, `keep ${url} for me`);
  assert.match(saved, /How to do great work/);

  await say(w, bot, "what is it about?");

  const sent = lastChat(w);
  assert.match(sent, /keep https:\/\/paulgraham\.com\/greatwork\.html for me/);
  assert.match(sent, /Saved "How to do great work" \(.+\) https:\/\/readinglite\.ai\/readings\/rd_new1/);
  assert.doesNotMatch(sent, /Pick work you are curious about/);
});

// Intent: "after a digest, i might want to ask questions": "the digest" is the one last asked about, unless a newer one was sent since, and a reply to an older one keeps it beside the newest.
test("'the digest' is the one last asked about unless a newer one arrived, and a reply to an older digest carries it beside the newest", async () => {
  const w = world();
  const bot = boot(w);
  const monday = await brief(w, bot, "rustblog");
  await say(w, bot, "why did reddit fail?", monday);
  await say(w, bot, "what is a good name for a boat?");
  w.clock.at += HOUR;
  const tuesday = await brief(w, bot, "langnews");

  await say(w, bot, "what's in the digest?");
  assert.match(lastChat(w), /Briefing "Language news"/);

  w.clock.at += HOUR;
  await say(w, bot, "and the first one?", monday);
  const reply = w.chat.sent.at(-1)!.messageId;
  assert.match(lastChat(w), /Briefing "Rust blog"/);

  // The next question still has the older digest, and a reply to Tuber's own answer about it does too.
  await say(w, bot, "and the second one?");
  assert.match(lastChat(w), /Briefing "Rust blog"[\s\S]*Briefing "Language news"|Briefing "Language news"[\s\S]*Briefing "Rust blog"/);
  await say(w, bot, "and the third one?", reply);
  assert.match(lastChat(w), /Briefing "Rust blog"/);
  assert.match(lastChat(w), /Briefing "Language news"/);
  void tuesday;
});

// Intent: the same reply to an older, long answer: the answer is marked in the list, never copied apart or dropped, with the question kept.
test("a reply to an older long answer marks it in the list with its question, and trimming never drops it", async () => {
  const w = world();
  const bot = boot(w);
  const long = `Otters sleep in holts. ${"They float in rafts and hold paws. ".repeat(120)}The end.`;
  const filler = (i: number) => `Topic ${i} notes. ${"Plenty to say here. ".repeat(60)}`;
  w.script.answer = (prompt) => {
    const said = JSON.stringify(prompt.at(-1)).split("person's message")[1] ?? "";
    return said.includes("how do otters sleep") ? says(long) : /tell me about topic (\d)/.test(said) ? says(filler(Number(/topic (\d)/.exec(said)![1]))) : undefined;
  };
  await say(w, bot, "how do otters sleep?");
  const older = w.chat.sent.at(-1)!.messageId;
  for (let i = 0; i < 6; i++) await say(w, bot, `tell me about topic ${i}`);

  await say(w, bot, "say that in one line", older);

  const sent = lastChat(w);
  assert.ok(Buffer.byteLength(lastMessage(w)) <= 8 * 1024);
  // Once as the assistant's own turn and once in the note naming the answer replied to.
  assert.equal(sent.match(/Otters sleep in holts\./g)?.length, 2);
  assert.match(lastMessage(w), /The person is replying to your answer of [^\n]*"Otters sleep in holts\./);
});

// Intent: "a question after a digest": a word like error must not push the conversation out; sources that read fine and were not named go first.
test("sources that read fine are dropped before the claims when a message asks about errors", () => {
  const store = ledger();
  const memory = new Seeded();
  memory.scope("k");
  const base = snapshotOf();
  const sources = Array.from({ length: 12 }, (_, i) => ({ ...base.sources[0]!, id: `ok${i}`, label: `Source ${i} ${"reads fine ".repeat(20)}`, status: "read" as const, at: new Date(WEDNESDAY - HOUR).toISOString() }));
  const rendered = render({ snapshots: [{ ...base, claims: bigDigest({}).claims, sources: [...sources, ...base.sources] }], picked: undefined, turns: [], forgotten: false, asksAboutSources: true, terms: [] });

  assert.ok(Buffer.byteLength(rendered) <= 8 * 1024);
  assert.ok((rendered.match(/- Source ok\d+ /g)?.length ?? 0) < 12);
});

// Intent: "what happened to the link I sent": a link typed on its own is remembered as its title and link, and not when /new came while it loaded.
test("a link typed on its own is remembered as its facts, and not after /new came while it loaded", async () => {
  const w = world();
  const bot = boot(w);
  await say(w, bot, "https://paulgraham.com/greatwork.html");
  await say(w, bot, "what was that about?");
  assert.match(lastChat(w), /Saved "How to do great work"[\s\S]*readings\/rd_new1/);
  assert.doesNotMatch(lastChat(w), /Pick work you are curious about/);

  // A second link, still loading when /new arrives, leaves nothing behind.
  let finish = () => {};
  const submit = w.library.submitUrl.bind(w.library);
  w.library.submitUrl = async (url) => {
    await new Promise<void>((resolve) => (finish = resolve));
    return submit(url);
  };
  const slow = bot.handle(w.chat.says("https://paulgraham.com/other.html"));
  const reset = bot.handle(w.chat.says("/new"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  finish();
  await Promise.all([slow, reset]);
  // The ledger keeps its own record of an import; the conversation file is what must hold nothing.
  assert.equal(filesHold(join(w.dir, "chat"), "greatwork"), false);
});

// Intent: remembering titles, versions and links for a day: a lookup answered by code is part of the conversation, so a follow-up leans on it.
test("a version lookup is remembered, so 'is that a big jump from 3.5?' is answered with the version", async () => {
  const w = world();
  const bot = boot(w);
  w.script.answer = (prompt) => {
    if (!JSON.stringify(prompt).includes("latest Spring Boot?")) return undefined;
    return (prompt.at(-1) as { role: string }).role === "toolResult" ? says("ok") : calls("latest_version", { subject: "spring-boot" });
  };
  await say(w, bot, "latest Spring Boot?");

  await say(w, bot, "is that a big jump from 3.5?");

  assert.match(lastChat(w), /latest Spring Boot\?[\s\S]*Spring Boot 4\.2\.0 \(2026-11-19\) https:\/\/github\.com\/spring-projects\/spring-boot\/releases\/tag\/v4\.2\.0/);
});

const bigDigest = (over: Partial<Parameters<Ledger["addSnapshot"]>[0]>) =>
  snapshotOf({ claims: Array.from({ length: 10 }, (_, i) => ({ text: `Claim text ${i}: ${"The release changes how builds are cached and signed. ".repeat(10)}`, from: ["Rust Blog"] })), ...over });

// Intent: "the digest I asked about last" stays: of several older digests the two asked about most recently are carried, whatever order they were first asked about.
test("older digests are ordered by their latest pick", () => {
  const store = ledger();
  const memory = new Seeded();
  memory.scope("k");
  const days = [4, 3, 2].map((d) => new Date(WEDNESDAY - d * 24 * HOUR).toISOString());
  [90, 91, 92].forEach((id, i) => store.addSnapshot(snapshotOf({ messageId: id, name: `n${id}`, title: `Digest ${id}`, sentAt: days[i]! })));
  store.addSnapshot(snapshotOf({ messageId: 100 }));
  [90, 91, 92, 90].forEach((id, i) => memory.record(OWNER, { snapshot: id, userMessage: 10 + 2 * i, replyMessage: 11 + 2 * i, user: `q${i}`, reply: `a${i}`, at: WEDNESDAY - (4 - i) * 60_000 }));

  const chosen = selectFrom(memory, store, "k", { chatId: OWNER, messageId: 200, replyTo: undefined, text: "and then?", now: WEDNESDAY });

  assert.ok(!("ask" in chosen));
  assert.deepEqual("snapshots" in chosen ? chosen.snapshots.map((snapshot) => snapshot.messageId) : [], [92, 90, 100]);
});

// Intent: the plan's question back, "Which briefing do you mean? ... Reply to the one you mean": replying to that very question and typing the name settles it.
test("a reply to the which-briefing question itself, with a name, picks that briefing", () => {
  const rust = snapshotOf({ messageId: 100, name: "rustblog", title: "Rust blog" });
  const news = snapshotOf({ messageId: 101, name: "language", title: "Language news" });
  const rustSnapshot = { ...rust, ids: undefined } as never;

  assert.equal(pickOffered([rustSnapshot, { ...news, ids: undefined } as never], 555, "the Rust one")?.messageId, 100);
  assert.equal(pickOffered([rustSnapshot, { ...news, ids: undefined } as never], 100, "that one")?.messageId, 100);
  assert.equal(pickOffered([rustSnapshot, { ...news, ids: undefined } as never], 555, "the other one"), undefined);
});

// Intent: the captain's answer "Pass it to the chat; let more messages try tools first": a lookup of any project goes to the tools first, and a question about what was said does not.
test("notes, advisories and what changed in any named project reach the tools, and the same words in a reply do not", () => {
  for (const message of ["what's new in React 19?", "what changed in Kubernetes 1.36?", "does lodash have any CVEs?", "is tokio vulnerable?"]) assert.equal(isOperational(message), true, message);
  assert.equal(isOperational("is it vulnerable?"), false);
  assert.equal(isOperational("what's new in React 19?", [], true), false);
});

const renderOf = (snapshots: unknown[], turns: Turn[], newest?: number) => render({ snapshots: snapshots as never, ...(newest ? { newest } : {}), picked: undefined, turns, forgotten: false, asksAboutSources: false, terms: [] });
const claimsIn = (text: string) => text.match(/- Claim \d+ /g)?.length ?? 0;

// Intent: "a running context": the digest that came up last keeps its claims, whether it arrived last or was asked about last.
test("when today's digest arrives after yesterday's was asked about, today's keeps its claims and yesterday's go first", () => {
  const store = ledger();
  const memory = new Seeded();
  memory.scope("k");
  for (let i = 0; i < 6; i++) memory.record(OWNER, { snapshot: i === 0 ? 90 : null, userMessage: 10 + 2 * i, replyMessage: 11 + 2 * i, user: `question ${i}`, reply: `answer ${i} short`, at: WEDNESDAY - 2 * HOUR });
  const older = bigDigest({ messageId: 90, name: "golang", title: "Go news", sentAt: new Date(WEDNESDAY - 30 * HOUR).toISOString() });

  const rendered = renderOf([older, bigDigest({ messageId: 100 })], memory.turns(OWNER, WEDNESDAY), 100);

  assert.ok(Buffer.byteLength(rendered) <= 8 * 1024);
  assert.match(rendered.slice(rendered.indexOf('Briefing "Rust blog"')), /Claim 10/);
  assert.doesNotMatch(rendered.slice(0, rendered.indexOf('Briefing "Rust blog"')), /Claim 10/);
});

// Intent: a recalled briefing gives the chat model each cited item's publication day in New York, as lookups do. A routine's saved
// search opened NHL.com's recap of Tuesday 2026-12-22's game, stamped 2026-12-23T04:23:00Z (11:23 PM Eastern), which the briefing gave
// as Dec 22 and the recall as 2026-12-23; a preview page that gives only its day, kept as midnight UTC, keeps that day.
test("a recalled briefing dates a cited recap posted late on Tuesday evening as Tuesday's, and a day-only page by its own day", () => {
  const snapshot = snapshotOf({
    name: "penguins",
    title: "Penguins",
    claims: [{
      text: "The Sabres beat the Penguins 4-3 on Tuesday.",
      from: ["Search: penguins game recap"],
      cited: [
        { title: "Benson breaks third-period tie, Sabres defeat Penguins to win sixth straight | NHL.com", date: "2026-12-23T04:23:00.000Z" },
        { title: "Sabres at Penguins preview", date: "2026-12-22T00:00:00.000Z" },
      ],
    }],
  });

  const rendered = renderOf([snapshot], []);

  assert.match(rendered, /cites "Benson breaks third-period tie, Sabres defeat Penguins to win sixth[^"]*" \(2026-12-22\), "Sabres at Penguins preview" \(2026-12-22\)\)/, rendered);
});

// Intent: the same, with no digest in the last day: of two older digests the one asked about most recently keeps its claims.
test("of two older digests the one asked about last keeps its claims", () => {
  const store = ledger();
  const memory = new Seeded();
  memory.scope("k");
  [90, 91].forEach((id, i) => memory.record(OWNER, { snapshot: id, userMessage: 10 + 2 * i, replyMessage: 11 + 2 * i, user: `question ${i}`, reply: `answer ${i} ${"z".repeat(700)}`, at: WEDNESDAY - (3 - i) * HOUR }));
  const sent = new Date(WEDNESDAY - 50 * HOUR).toISOString();

  const rendered = renderOf([bigDigest({ messageId: 90, name: "golang", title: "Go news", sentAt: sent }), bigDigest({ messageId: 91, name: "zig", title: "Zig news", sentAt: sent })], memory.turns(OWNER, WEDNESDAY));

  assert.ok(Buffer.byteLength(rendered) <= 8 * 1024);
  assert.match(rendered.slice(rendered.indexOf('Briefing "Zig news"')), /Claim 10/);
  assert.doesNotMatch(rendered.slice(0, rendered.indexOf('Briefing "Zig news"')), /Claim 10/);
});

// Intent: an older digest asked about after the newest arrived is the one the conversation is on, and keeps its claims.
test("an older digest asked about after the newest arrived keeps its claims, and the newest's go first", () => {
  const store = ledger();
  const memory = new Seeded();
  memory.scope("k");
  memory.record(OWNER, { snapshot: 90, userMessage: 10, replyMessage: 11, user: "question about go", reply: "answer about go", at: WEDNESDAY - HOUR / 2 });
  for (let i = 1; i < 4; i++) memory.record(OWNER, { snapshot: null, userMessage: 10 + 2 * i, replyMessage: 11 + 2 * i, user: `question ${i}`, reply: `answer ${i} ${"z".repeat(200)}`, at: WEDNESDAY - HOUR / 2 + i });
  const older = bigDigest({ messageId: 90, name: "golang", title: "Go news", sentAt: new Date(WEDNESDAY - 30 * HOUR).toISOString() });

  const rendered = renderOf([older, bigDigest({ messageId: 100 })], memory.turns(OWNER, WEDNESDAY), 100);

  assert.match(rendered, /Briefing "Go news"[\s\S]*Claim 10/);
  assert.doesNotMatch(rendered.slice(rendered.indexOf('Briefing "Rust blog"')), /Claim 10/);
});

// Intent: the check set's version covers every rule that routes a message, including the word list the notes rule reads.
test("the route policy that versions the model check carries the stop words the notes rule uses", () => {
  assert.ok(ROUTE_POLICY.includes([...STOP].sort().join(" ")));
});

const turnsOf = (memory: Seeded, picks: (number | null)[], reply: number) =>
  picks.forEach((snapshot, i) => memory.record(OWNER, { snapshot, userMessage: 110 + 2 * i, replyMessage: 111 + 2 * i, user: `question ${i}`, reply: `answer ${i} ${"z".repeat(reply)}`, at: WEDNESDAY - 2 * HOUR + i * 60_000 }));
const carried = (store: Ledger, memory: Seeded, incoming: { replyTo?: number; text: string }) => {
  const chosen = selectFrom(memory, store, "k", { chatId: OWNER, messageId: 300, replyTo: incoming.replyTo, text: incoming.text, now: WEDNESDAY });
  assert.ok(!("ask" in chosen));
  return render(chosen as Exclude<typeof chosen, { ask: string }>);
};

// Intent: "after a digest, i might want to ask questions": the digest a message replies to, or names, is never dropped for room, however long the talk since.
test("a reply to the digest, or its name, still carries the digest after long answers pushed the question that first asked about it out", () => {
  const store = ledger();
  const memory = new Seeded();
  memory.scope("k");
  store.addSnapshot(bigDigest({ messageId: 100, sentAt: new Date(WEDNESDAY - 3 * HOUR).toISOString() }));
  turnsOf(memory, [100, null, null, null, null], 1200);

  for (const incoming of [{ replyTo: 100, text: "what else is in this?" }, { text: "what else is in the Rust digest?" }]) {
    const rendered = carried(store, memory, incoming);
    assert.ok(Buffer.byteLength(rendered) <= 8 * 1024);
    assert.match(rendered, /Briefing "Rust blog"[\s\S]*Claim 10/, incoming.text);
  }
});

// Intent: a reply's target comes first: replying to an answer about yesterday's digest, after today's arrived, keeps yesterday's claims and cuts today's first.
test("a reply to an answer about an older digest keeps that digest's claims when a newer one has arrived", () => {
  const store = ledger();
  const memory = new Seeded();
  memory.scope("k");
  store.addSnapshot(bigDigest({ messageId: 90, name: "golang", title: "Go news", sentAt: new Date(WEDNESDAY - 30 * HOUR).toISOString() }));
  store.addSnapshot(bigDigest({ messageId: 100, sentAt: new Date(WEDNESDAY - HOUR / 2).toISOString() }));
  turnsOf(memory, [90, null], 400);

  const rendered = carried(store, memory, { replyTo: 111, text: "and the second item?" });

  assert.ok(Buffer.byteLength(rendered) <= 8 * 1024);
  assert.match(rendered, /Briefing "Go news"[\s\S]*Claim 10/);
  assert.doesNotMatch(rendered.slice(rendered.indexOf('Briefing "Rust blog"')), /Claim 10/);
});

// Intent: the same: the digest a reply is about is carried even when the conversation asked about three older ones since.
test("the digest a reply is about is carried when three older ones were asked about", () => {
  const store = ledger();
  const memory = new Seeded();
  memory.scope("k");
  [90, 91, 92].forEach((id, i) => store.addSnapshot(snapshotOf({ messageId: id, name: `n${id}`, title: `Digest ${id}`, sentAt: new Date(WEDNESDAY - (60 - i) * HOUR).toISOString() })));
  store.addSnapshot(snapshotOf({ messageId: 100 }));
  turnsOf(memory, [90, 91, 92], 20);

  assert.match(carried(store, memory, { replyTo: 111, text: "and the second item?" }), /Briefing "Digest 90"/);
});

// Intent: "ask questions after a digest" without a digest leaking into other chat: a reply to an exchange about a morning digest stays that
// digest's even after its record is gone, and a bare "look it up" never takes that exchange as its subject.
test("a reply to an exchange about a digest whose record is gone is still that digest's, and unrelated chat recalls none of it", async () => {
  const w = world();
  const bot = boot(w);
  // The conversation's scope is made with its first message.
  await say(w, bot, "hello there");
  // The digest was sent before the questions about it.
  w.chat.messageId = 1000;
  w.store.addSnapshot({ chatId: OWNER, messageId: 900, provider: scopeOf(w), name: "morning", title: "Morning digest", kind: "digest", sentAt: new Date(WEDNESDAY - HOUR).toISOString(), claims: [{ text: "Sports: The Penguins lost 4-3 to the Buffalo Sabres at home.", from: [] }], sources: [] });
  await say(w, bot, "who did the Penguins play?", 900);
  const first = w.chat.sent.at(-1)!.messageId;
  w.store.deleteBriefing("morning");
  await say(w, bot, "and who scored first?", first);
  assert.match(lastChat(w), /who did the Penguins play\?/);
  await say(w, bot, "what is a good book on gardening?");
  assert.doesNotMatch(lastChat(w), /Penguins|who scored first/);
  await say(w, bot, "look it up");
  assert.doesNotMatch(lastChat(w), /Penguins|who scored first/);
  // The living conversation, which the model reads whole, never held the digest's exchanges.
  assert.deepEqual((await kept(w)).map((turn) => turn.user), ["hello there", "what is a good book on gardening?", "look it up"]);
});

// Intent: the digest holds the owner's calendar, so what was said about it goes when the conversation does: on /new, and in RAM mode never to disk.
test("exchanges about a digest are forgotten on /new, and in RAM mode are never written", async () => {
  for (const ram of [false, true]) {
    const w = world();
    const bot = boot(w, ram ? { TUBER_CHAT_MEMORY: "ram" } : {});
    await say(w, bot, "hello there");
    w.chat.messageId = 1000;
    w.store.addSnapshot({ chatId: OWNER, messageId: 900, provider: scopeOf(w), name: "morning", title: "Morning digest", kind: "digest", sentAt: new Date(WEDNESDAY - HOUR).toISOString(), claims: [{ text: "Calendar: Dentist at 9.", from: [] }], sources: [] });
    await say(w, bot, "when is the dentist?", 900);
    const first = w.chat.sent.at(-1)!.messageId;
    assert.equal(w.store.setting("chat_digest_turns") !== undefined, !ram);
    await say(w, bot, "and after that?", first);
    assert.match(lastChat(w), /when is the dentist\?/);
    await say(w, bot, "/new");
    assert.equal(w.store.setting("chat_digest_turns"), undefined);
    await say(w, bot, "and after that?", first);
    assert.doesNotMatch(lastChat(w), /dentist/);
  }
});

// Intent: "Look it up" means the message just before it, and only for an ordinary one: right after a digest exchange it takes no older question as its subject, so no chooser call carries one.
test("an unthreaded 'look it up' right after a digest exchange sends no older question to the chooser", async () => {
  const w = world();
  const env = { TUBER_SEARCH: "on", TUBER_BRAVE_API_KEY: "brave-test-000000" };
  for (const spec of ["anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.5"]) w.store.recordCheck(spec, checkKey(config(env), parseSpec(spec)!), true, "2026-12-15T00:00:00Z");
  const bot = boot(w, env);
  await say(w, bot, "what is the capital of France?");
  w.chat.messageId = 1000;
  new DigestTurns(w.store, false).record(chatScope(config(env), w.store, OWNER), WEDNESDAY, { snapshot: 900, userMessage: 990, replyMessage: 991, user: "who did the Penguins play?", reply: "They lost 4-3 to Buffalo.", at: WEDNESDAY });
  const before = w.model.asked.length;
  await say(w, bot, "look it up");
  const seen = JSON.stringify(w.model.asked.slice(before).map((call) => call.prompt));
  const chooser = w.model.asked.slice(before).filter((call) => JSON.stringify(call.prompt).includes('\\"message\\":\\"look it up\\"'));
  assert.ok(chooser.length > 0);
  assert.doesNotMatch(JSON.stringify(chooser.map((call) => call.prompt)), /capital of France|Penguins/);
});
