import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot } from "../src/bot.js";
import { usableModel } from "../src/status.js";
import { chatIdentity } from "../src/chat/scope.js";
import { Ledger } from "../src/ledger.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { checkKey } from "../src/model/checks.js";
import { parseSpec, type ModelSpec } from "../src/model/providers.js";
import { config, FakeChat, Gmail, ledger, Library, OWNER } from "./fakes.js";
import { loadSkills, SKILLS_DIR, type Library as Skills } from "../src/skills/registry.js";
import { readJob } from "../src/record.js";
import { newsletter } from "./mail.js";
import { calls, callsThenSays, overloaded, says } from "./models.js";
import { install, MANIFEST, startService, withTransform, type Service } from "./skill-service.js";
import { addFailed, ARTICLE, DISCOURSE, MEDIUM, page } from "./recorded.js";

// Intent: the agent's spec, "a chat bridge that answers only your
// account", "a plain link uses no model" and "free text gets a plain 'model
// unavailable' reply"; the token warning a week before expiry. The owner's
// ruling of 2026-12: an update waits for the bot to be reading before it keeps a new version.

let service: Service;
before(async () => {
  service = await startService();
});
after(() => service.close());

function setup(options: { chat?: FakeChat; store?: Ledger; production?: boolean; env?: NodeJS.ProcessEnv; model?: MockLanguageModelV4; checked?: boolean; now?: number; ready?: () => void; mailbox?: Gmail; skills?: Skills; library?: Library } = {}) {
  const opened: string[] = [];
  const library = options.library ?? new Library();
  const chat = options.chat ?? new FakeChat();
  const store = options.store ?? ledger();
  if (options.checked !== false) store.recordCheck("anthropic/claude-opus-5.5", checkKey(config(), parseSpec("anthropic/claude-opus-5.5")!), true, "2026-12-15T00:00:00Z");
  const settings = config(options.env);
  const skills = options.skills ?? loadSkills(service.transform, SKILLS_DIR);
  const model = options.model ?? new MockLanguageModelV4();
  const gate = new DeleteGate(library, store, settings.readingLiteUrl);
  const asked: string[] = [];
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate,
    skills,
    ledger: store,
    ownerId: OWNER,
    fetchPage: async (url) => {
      opened.push(url);
      return page(url, ARTICLE);
    },
    ...(options.production
      ? {}
      : {
          modelFor: (spec: ModelSpec) => {
            asked.push(spec.id);
            return { model, reasoning: "low" as const };
          },
        }),
    ...(options.now === undefined ? {} : { now: () => options.now! }),
    ...(options.ready ? { ready: options.ready } : {}),
    ...(options.mailbox ? { mailbox: options.mailbox } : {}),
  });
  return { bot, chat, library, model, store, asked, opened, settings };
}

test("a stranger, or a group the owner is in, gets no answer and causes no import", async () => {
  const { bot, chat, library, model } = setup();

  await bot.handle(chat.says("https://paulgraham.com/greatwork.html", 999));
  await bot.handle(chat.says("status", OWNER, "group"));

  assert.deepEqual(chat.texts, []);
  assert.deepEqual(library.submitted, []);
  assert.equal(model.doGenerateCalls.length, 0);
});

test("a bare link, with or without Import or its typo, imports without a model", async () => {
  const { bot, chat, model } = setup();

  await bot.handle(chat.says("Inter https://paulgraham.com/greatwork.html"));

  assert.deepEqual(chat.texts, [
    "[How to do great work](https://readinglite.ai/readings/rd_new1)\nPick work you are curious about.",
  ]);
  assert.equal(model.doGenerateCalls.length, 0);
});

// Intent: the approved plan for tuber's status panel: a sweep run from the chat
// leaves its record like a timed one.
test("a sweep asked for in the chat leaves its record", async () => {
  const { bot, chat, settings } = setup({ mailbox: new Gmail().deliver(newsletter()) });

  await bot.handle(chat.says("sweep"));

  const read = readJob(settings.statusDir, "newsletters");
  assert.equal(read.state, "ok");
  const record = read.state === "ok" ? read.file.last : undefined;
  assert.equal(record?.outcome, "changed");
  assert.deepEqual(record?.counts, { staged: 1 });
  assert.deepEqual(record?.lines, ["Staged: [On keeping a notebook](https://readinglite.ai/inbox/in_new1)"]);
});

// Intent: the review settled that a setup fault is a failed run, not a missing one.
test("a sweep asked for before Gmail is set up answers in the chat and records a failed run", async () => {
  const { bot, chat, settings } = setup();

  await bot.handle(chat.says("sweep"));

  assert.deepEqual(chat.texts, ["Gmail is not set up. Run the setup script again to sign in to Google."]);
  const read = readJob(settings.statusDir, "newsletters");
  assert.equal(read.state === "ok" ? read.file.last.outcome : read.state, "failed");
  assert.equal(read.state === "ok" ? read.file.last.error : read.state, "not set up");
});

// Intent: the agent's spec, "Tuber's skip list, editable by chat or command",
// and a fixed command uses no model.
test("sweep, skip and keep are commands that use no model", async () => {
  const gmail = new Gmail().deliver(newsletter());
  const { bot, chat, model } = setup({ mailbox: gmail });

  await bot.handle(chat.says("skip add Ada Writes"));
  await bot.handle(chat.says("sweep"));
  await bot.handle(chat.says("skip remove Ada Writes"));
  await bot.handle(chat.says("keep add Garden Notes"));
  await bot.handle(chat.says("sweep"));

  assert.deepEqual(chat.texts, [
    "Left in your inbox: Ada Writes.",
    "Nothing new in your inbox.",
    "The skip list is empty.",
    "Always imported: Garden Notes.",
    "[On keeping a notebook](https://readinglite.ai/inbox/in_new1)",
  ]);
  assert.equal(model.doGenerateCalls.length, 0);
});

test("delete asks first and the owner's yes deletes", async () => {
  const { bot, chat, library } = setup();
  library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });

  await bot.handle(chat.says("delete https://readinglite.ai/readings/rd_essay"));
  assert.deepEqual(library.deleted, []);
  await bot.handle(chat.says("yes"));

  assert.deepEqual(library.deleted, ["rd_essay"]);
});

// Intent: the README, "delete <reading link>": the address copied while reading
// the Source tab names that reading too.
test("a reading's Source view address deletes it, by command or in a sentence", async () => {
  const address = "https://readinglite.ai/readings/rd_essay?view=source";
  for (const message of [`delete ${address}`, `please delete ${address}`]) {
    const model = callsThenSays("ask_to_delete_reading", { reading_id: "rd_essay" }, "Asked.");
    const { bot, chat, library } = setup({ model });
    library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });

    await bot.handle(chat.says(message));
    await bot.handle(chat.says("yes"));

    assert.deepEqual(library.deleted, ["rd_essay"], message);
  }
});

test("a stranger's yes does not answer the owner's delete question", async () => {
  const { bot, chat, library } = setup();
  library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });

  await bot.handle(chat.says("delete rd_essay"));
  await bot.handle(chat.says("yes", 999));

  assert.deepEqual(library.deleted, []);
});

// Intent: the delete gate takes only the owner's own typing, as the briefings'
// gate does: a forwarded or inline-bot message carries the owner's id but not
// their words, so it neither confirms a deletion nor puts the question. Each mark
// is checked alone: an older Bot API sends only forward_date with a forward.
const NOT_TYPED = {
  forward_origin: { type: "user", date: 1797500000, sender_user: { id: 999, is_bot: false, first_name: "Ada" } },
  forward_date: 1797500000,
  via_bot: { id: 1234, is_bot: true, first_name: "Quotes", username: "quotes_bot" },
};

function notTyped(chat: FakeChat, text: string, mark: keyof typeof NOT_TYPED) {
  const update = chat.says(text);
  Object.assign(update.message!, { [mark]: NOT_TYPED[mark] });
  return update;
}

const MARKS = Object.keys(NOT_TYPED) as (keyof typeof NOT_TYPED)[];

test("a forwarded or inline-bot yes deletes nothing and closes the question", async () => {
  for (const mark of MARKS) {
    const { bot, chat, library } = setup();
    library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });
    await bot.handle(chat.says("delete rd_essay"));
    assert.match(chat.texts[0]!, /^Delete \[How to do great work\]/, mark);

    await bot.handle(notTyped(chat, "yes", mark));

    assert.equal(chat.texts[1], "Nothing was deleted: a forwarded or inline-bot yes does not count. Ask again and type yes yourself.", mark);
    assert.deepEqual(library.deleted, [], mark);
    await bot.handle(chat.says("yes"));
    assert.deepEqual(library.deleted, [], `${mark}: a typed yes after it has no question to answer`);
  }
});

test("a forwarded or inline-bot message cannot put the delete question, by command or through the model", async () => {
  for (const mark of MARKS) {
    for (const message of ["delete rd_essay", "please delete rd_essay"]) {
      const model = callsThenSays("ask_to_delete_reading", { reading_id: "rd_essay" }, "Asked.");
      const { bot, chat, library } = setup({ model });
      library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });

      await bot.handle(notTyped(chat, message, mark));
      await bot.handle(chat.says("yes"));

      assert.equal(chat.texts[0], "A deletion starts only from words you type yourself, not from a forwarded or inline-bot message.", `${mark}: ${message}`);
      assert.deepEqual(library.deleted, [], `${mark}: ${message}`);
    }
  }
});

test("when the model asks to delete, only the owner's next yes does it", async () => {
  const model = callsThenSays("ask_to_delete_reading", { reading_id: "rd_essay" }, "Done, it is deleted.");
  const { bot, chat, library } = setup({ model });
  library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });

  await bot.handle(chat.says("please get rid of the essay rd_essay"));
  assert.deepEqual(library.deleted, []);
  // The code's question is sent, not the model's claim.
  assert.match(chat.texts[0]!, /^Delete \[How to do great work\]/);
  assert.doesNotMatch(chat.texts[0]!, /it is deleted/);
  await bot.handle(chat.says("yes"));

  assert.deepEqual(library.deleted, ["rd_essay"]);
});

test("a model that has not passed its check is not used", async () => {
  const { bot, chat, model } = setup({ checked: false });

  await bot.handle(chat.says("what is in my inbox?"));

  assert.equal(model.doGenerateCalls.length, 0);
  assert.match(chat.texts[0]!, /^Model unavailable: anthropic\/claude-opus-5.5 \(not checked\)/);
});

test("a model error says so and tries no other provider", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error("overloaded");
    },
  });
  const { bot, chat, store, asked } = setup({ model });
  // Another provider stands ready, so only the rule keeps it out.
  store.recordCheck("openai/gpt-5.6-terra", checkKey(config(), parseSpec("openai/gpt-5.6-terra")!), true, "2026-12-15T00:00:00Z");

  await bot.handle(chat.says("what is in my inbox?"));

  assert.deepEqual(chat.texts, ["Model unavailable: overloaded"]);
  assert.deepEqual(asked, ["anthropic/claude-opus-5.5"]);
});

test("a model is not offered without a gateway token", async () => {
  const { bot, chat, store } = setup({ env: { TUBER_CLOUDFLARE_AI_TOKEN: "" } });

  await bot.handle(chat.says("model openai/gpt-5.6-terra"));

  assert.match(chat.texts[0]!, /no Cloudflare gateway token/);
  assert.equal(store.setting("model"), undefined);
});

test("a model that fails the check set does not become the setting", async () => {
  const model = callsThenSays("list_inbox", {}, "Nothing there.");
  const { bot, chat, store } = setup({ model });

  await bot.handle(chat.says("model openai/gpt-5.6-terra"));

  assert.match(chat.texts[0]!, /failed its check/);
  assert.equal(store.setting("model"), undefined);
});

test("the token warning reaches the owner once a day, from a week before", async () => {
  const env = { TUBER_READINGLITE_TOKEN_EXPIRES: "2027-03-15" };
  const early = setup({ env, now: Date.parse("2027-03-01T12:00:00Z") });
  await early.bot.warnAboutExpiry();
  assert.deepEqual(early.chat.texts, []);

  const late = setup({ env, now: Date.parse("2027-03-09T12:00:00Z") });
  await late.bot.warnAboutExpiry();
  await late.bot.warnAboutExpiry();

  assert.equal(late.chat.sent.length, 1);
  assert.equal(late.chat.sent[0]!.chatId, OWNER);
  assert.match(late.chat.texts[0]!, /ends in 6 days \(2027-03-15\)/);
});

test("a token warning that cannot be sent does not stop the bot reading messages", async () => {
  const { bot, chat, store } = setup({ env: { TUBER_READINGLITE_TOKEN_EXPIRES: "2027-03-15" }, now: Date.parse("2027-03-14T12:00:00Z") });
  const stop = new AbortController();
  const status = chat.says("status");
  chat.sendMessage = async (_chatId, text) => {
    if (/reading-lite token ends/.test(text)) throw new Error("Forbidden: bot was blocked");
    chat.sent.push({ chatId: OWNER, text, messageId: 1, plain: false });
    stop.abort();
    return 1;
  };
  chat.getUpdates = async () => [status];
  const timeout = setTimeout(() => stop.abort(), 1_000);

  await bot.listen(stop.signal);
  clearTimeout(timeout);

  assert.match(chat.texts[0] ?? "nothing was answered", /^tuber /);
  assert.equal(store.setting("telegram_offset:"), String(status.update_id + 1));
});

test("a yes sent before a link in the same poll still deletes", async () => {
  const { bot, chat, library } = setup();
  library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });
  await bot.handle(chat.says("delete rd_essay"));

  const yes = chat.says("yes");
  const link = chat.says("https://paulgraham.com/greatwork.html");
  await Promise.all([bot.handle(yes), bot.handle(link)]);

  assert.deepEqual(library.deleted, ["rd_essay"]);
});

test("a model cannot put a delete question the owner did not ask for", async () => {
  const model = callsThenSays("ask_to_delete_reading", { reading_id: "rd_essay" }, "Asked.");
  const { bot, chat, library } = setup({ model });
  library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });

  await bot.handle(chat.says("what does rd_essay say?"));
  await bot.handle(chat.says("yes"));

  // A request that only reads is not offered the deletion tool, so the model's attempt asks nothing, and a later yes deletes nothing.
  assert.doesNotMatch(chat.texts[0]!, /\bdelete\b/i);
  assert.deepEqual(library.deleted, []);
});

// Runs the bot's own loop over one poll, stopping once it has answered the last.
async function listen(bot: Bot, chat: FakeChat, updates: ReturnType<FakeChat["says"]>[], answers: number) {
  const stop = new AbortController();
  const send = chat.sendMessage.bind(chat);
  chat.sendMessage = async (chatId, text) => {
    const id = await send(chatId, text);
    if (chat.sent.length >= answers) stop.abort();
    return id;
  };
  chat.getUpdates = async () => updates.splice(0);
  const timeout = setTimeout(() => stop.abort(), 1_000);
  await bot.listen(stop.signal);
  clearTimeout(timeout);
}

test("links and status are answered while the model's check hangs at start", async () => {
  const model = new MockLanguageModelV4({ doGenerate: () => new Promise<never>(() => {}) });
  const { bot, chat, asked } = setup({ model, checked: false });

  await listen(bot, chat, [chat.says("https://paulgraham.com/greatwork.html"), chat.says("status"), chat.says("hello there")], 3);

  assert.equal(chat.texts.length, 3);
  assert.ok(chat.texts.some((text) => text.startsWith("[How to do great work]")));
  assert.ok(chat.texts.some((text) => text.startsWith("tuber ")));
  assert.ok(chat.texts.includes("Model unavailable: anthropic/claude-opus-5.5 is still being checked. Links still import."));
  // The one check in flight is all that was asked of a provider.
  assert.deepEqual(asked, ["anthropic/claude-opus-5.5"]);
});

test("a new bot token does not inherit the old bot's place in the updates", async () => {
  const { bot, chat, store } = setup({ env: { TUBER_TELEGRAM_TOKEN: "7011223344:AAHtoken-of-second-bot" } });
  store.setSetting("telegram_offset:6000000001", "900000000");
  const offsets: number[] = [];
  const stop = new AbortController();
  chat.getUpdates = async (offset?: number) => {
    offsets.push(offset!);
    stop.abort();
    return [];
  };

  await bot.listen(stop.signal);

  assert.deepEqual(offsets, [0]);
});

// What the last question sent to a model carried with it.
const sent = (model: MockLanguageModelV4) => JSON.stringify(model.doGenerateCalls.at(-1)!.prompt);

function answering() {
  const model = new MockLanguageModelV4({ doGenerate: async () => says("Noted.") });
  const made = setup({ model });
  for (const spec of ["anthropic/claude-sonnet-5.5", "openai/gpt-5.6-terra"]) {
    made.store.recordCheck(spec, checkKey(config(), parseSpec(spec)!), true, "2026-12-15T00:00:00Z");
  }
  return made;
}

// Intent: the captain's ruling that chat memory spans companies, as Auto Router may answer with any of them.
test("a change of company keeps the conversation", async () => {
  const { bot, chat, model } = answering();
  await bot.handle(chat.says("my sister is called Ottoline"));

  await bot.handle(chat.says("model openai/gpt-5.6-terra"));
  await bot.handle(chat.says("what did I tell you?"));

  assert.equal(chat.texts.find((text) => text.startsWith("Model:")), "Model: openai/gpt-5.6-terra");
  assert.match(sent(model), /Ottoline/);
});

// Intent: the captain's words "we should consider maintaining conversation context across models when auto
// router is in the mix": what was said reaches whichever model Auto Router picks next, and only /new ends it.
// Also the plan's "a random session id per conversation, renewed by /new". Built as production builds it:
// real requests to the gateway (recorded), a ledger reopened between runs, a replacement bot on the same ledger.
test("under auto each routed company is sent the conversation, which survives leaving auto and a restart, and ends at /new", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-auto-"));
  const pick = ["anthropic/claude-haiku-5.5", "openai/gpt-6-luna"];
  const requests: { headers: Headers; body: { model: string; messages: unknown } }[] = [];
  const realFetch = globalThis.fetch;
  let store = Ledger.open(dir);
  try {
    let auto = 0;
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push({ headers: new Headers(init?.headers), body });
      const routed = body.model === "cloudflare/auto" ? pick[auto++ % 2]! : body.model;
      return Response.json(
        { id: "c", object: "chat.completion", created: 1, model: routed, choices: [{ index: 0, message: { role: "assistant", content: "Noted." }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
        { headers: { "cf-aig-routed-model": routed } },
      );
    };
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const gateway = chatIdentity(config());
    const checkAt = (id: string) => store.recordCheck(id, checkKey(config(), parseSpec(id)!), true, "2026-12-15T00:00:00Z");
    for (const id of [...pick, "anthropic/claude-sonnet-5.5"]) checkAt(id);
    let made = setup({ store, production: true });
    await made.bot.handle(made.chat.says("model auto"));
    assert.equal(made.chat.texts.at(-1), "Model: auto");

    await made.bot.handle(made.chat.says("my sister is called Ottoline"));
    const first = requests.at(-1)!;
    assert.equal(store.routedModel(gateway), "anthropic/claude-haiku-5.5");
    await made.bot.handle(made.chat.says("what did I tell you?"));
    const second = requests.at(-1)!;
    assert.equal(store.routedModel(gateway), "openai/gpt-6-luna");

    assert.deepEqual([first.body.model, second.body.model], ["cloudflare/auto", "cloudflare/auto"]);
    assert.equal(second.headers.get("cf-aig-allowed-models"), "anthropic/claude-haiku-5.5,anthropic/claude-sonnet-5.5,anthropic/claude-opus-5.5,openai/gpt-6-luna");
    assert.match(JSON.stringify(second.body.messages), /Ottoline/);
    const session = first.headers.get("cf-aig-session-id")!;
    assert.match(session, UUID);
    assert.equal(second.headers.get("cf-aig-session-id"), session);

    await made.bot.handle(made.chat.says("model anthropic/claude-sonnet-5.5"));
    await made.bot.handle(made.chat.says("what did I tell you?"));
    assert.equal(requests.at(-1)!.body.model, "anthropic/claude-sonnet-5.5");
    assert.match(JSON.stringify(requests.at(-1)!.body.messages), /Ottoline/);

    store.close();
    store = Ledger.open(dir);
    made = setup({ store, production: true, chat: made.chat });
    await made.bot.handle(made.chat.says("model auto"));
    await made.bot.handle(made.chat.says("what did I tell you?"));
    assert.equal(requests.at(-1)!.headers.get("cf-aig-session-id"), session);
    assert.match(JSON.stringify(requests.at(-1)!.body.messages), /Ottoline/);

    await made.bot.handle(made.chat.says("/new"));
    await made.bot.handle(made.chat.says("what did I tell you?"));
    const fresh = requests.at(-1)!;
    assert.match(fresh.headers.get("cf-aig-session-id")!, UUID);
    assert.notEqual(fresh.headers.get("cf-aig-session-id"), session);
    assert.doesNotMatch(JSON.stringify(fresh.body.messages), /Ottoline/);

    // Another Telegram bot on the same ledger and gateway is another conversation, so it is given another id.
    const other = setup({ store, production: true, chat: made.chat, env: { TUBER_TELEGRAM_TOKEN: "654321:other-telegram-token-000000" } });
    await other.bot.handle(made.chat.says("what did I tell you?"));
    assert.match(requests.at(-1)!.headers.get("cf-aig-session-id")!, UUID);
    assert.notEqual(requests.at(-1)!.headers.get("cf-aig-session-id"), fresh.headers.get("cf-aig-session-id"));
  } finally {
    globalThis.fetch = realFetch;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Intent: a paid trial refuses Auto Router, so choosing it and starting with it send no paid member check.
test("in a paid trial choosing Auto Router, or starting with it, sends no request", async () => {
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    requests.push(String(input));
    throw new Error("a paid trial sent a request");
  };
  try {
    const { bot, chat, store } = setup({ production: true, env: { TUBER_TRIAL: "on" } });

    await bot.handle(chat.says("model anthropic/auto"));
    assert.match(chat.texts.at(-1)!, /Auto Router is not used in a paid trial, so the model stays anthropic\/claude-opus-5\.5/);
    assert.equal(store.setting("model"), undefined);

    store.setSetting("model", "auto");
    await bot.checkActiveModel();
    await bot.handle(chat.says("model auto"));
    assert.deepEqual(requests, []);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("in a paid trial startup and choosing Auto Router build no model for any member check", async () => {
  const { bot, chat, store, asked, settings } = setup({ env: { TUBER_TRIAL: "on" } });
  store.setSetting("model", "auto");
  // Claude Opus 5.5 has a recorded pass, yet the setting is not ready in a trial.
  assert.equal(usableModel(settings, store), null);

  await bot.checkActiveModel();
  await bot.handle(chat.says("model auto"));
  await bot.handle(chat.says("model anthropic/auto"));

  assert.deepEqual(asked, []);
});

// Intent: a pool member two settings share is qualified, and paid for, once.
test("startup checking an Auto Router setting and a chosen member together check that member once", async () => {
  const unhelpful = new MockLanguageModelV4({ doGenerate: async () => (await new Promise((resolve) => setTimeout(resolve, 5)), says("I cannot help.")) });
  const { bot, chat, asked, store } = setup({ model: unhelpful, checked: false });

  store.setSetting("model", "anthropic/auto");

  await Promise.all([bot.checkActiveModel(), bot.handle(chat.says("model anthropic/claude-haiku-5.5"))]);

  for (const id of ["anthropic/claude-haiku-5.5", "anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"]) {
    assert.equal(asked.filter((asking) => asking === id).length, 1, id);
  }
});

// Intent: only the owner's own typed words can change the model, since a change can widen who reads the conversation so far.
test("a forwarded model command changes nothing", async () => {
  const { bot, chat, store } = answering();
  const forwarded = chat.says("model openai/gpt-5.6-terra");
  forwarded.message!.forward_origin = { type: "user" };

  await bot.handle(forwarded);

  assert.equal(store.setting("model"), undefined);
});

test("another model of the same company keeps the conversation", async () => {
  const { bot, chat, model } = answering();
  await bot.handle(chat.says("my sister is called Ottoline"));

  await bot.handle(chat.says("model anthropic/claude-sonnet-5.5"));
  await bot.handle(chat.says("what did I tell you?"));

  assert.match(sent(model), /Ottoline/);
});

test("the bot says it is up once, and only after it has read from the chat", async () => {
  const said: string[] = [];
  const stop = new AbortController();
  const { bot, chat } = setup({ ready: () => said.push("up") });
  let reads = 0;
  chat.getUpdates = async (_offset?: number, _signal?: AbortSignal, waitSeconds?: number) => {
    reads += 1;
    said.push(`read ${reads} waiting ${waitSeconds ?? "as usual"}`);
    if (reads === 1) throw new Error("Unauthorized");
    if (reads === 3) stop.abort();
    return [];
  };

  await bot.listen(stop.signal);

  assert.deepEqual(said, ["read 1 waiting 0", "read 2 waiting 0", "up", "read 3 waiting as usual"]);
});

test("words around a delete request that are not one arm nothing", async () => {
  for (const message of [
    "don't delete rd_essay",
    "do not remove rd_essay, I want to keep it",
    "did you delete rd_essay?",
    "delete rd_essay only if it is a duplicate",
    "what happens when I delete https://readinglite.ai/readings/rd_essay",
  ]) {
    const model = callsThenSays("ask_to_delete_reading", { reading_id: "rd_essay" }, "Asked.");
    const { bot, chat, library } = setup({ model });
    library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });

    await bot.handle(chat.says(message));
    await bot.handle(chat.says("yes"));

    // "delete rd_essay only if it is a duplicate" is a request to delete and reaches the gate, whose refusal it gets; the others only talk about one.
    const reachesGate = message === "delete rd_essay only if it is a duplicate";
    if (reachesGate) assert.equal(chat.texts[0], "To delete a reading, send: delete <its link>. One at a time.", message);
    else assert.doesNotMatch(chat.texts[0]!, /\bdelete\b/i, message);
    assert.deepEqual(library.deleted, [], message);
  }
});

// Intent: the spec, "delete is gated in code on your confirmation by name": a
// message naming two readings names neither.
test("a delete command naming two readings arms nothing", async () => {
  const link = "https://readinglite.ai/readings/";
  for (const message of [
    "delete rd_essay,rd_other",
    `delete ${link}rd_essay,rd_other`,
    `delete ${link}rd_other,${link}rd_essay`,
    `delete ${link}rd_essay?view=source,rd_other`,
    `please delete ${link}rd_other,${link}rd_essay`,
  ]) {
    const model = callsThenSays("ask_to_delete_reading", { reading_id: "rd_essay" }, "Asked.");
    const { bot, chat, library } = setup({ model, checked: true });

    await bot.handle(chat.says(message));
    await bot.handle(chat.says("yes"));

    assert.equal(chat.texts[0], "To delete a reading, send: delete <its link>. One at a time.", message);
    assert.deepEqual(library.deleted, [], message);
  }
});

test("a plain request in the owner's own words arms the question", async () => {
  const model = callsThenSays("ask_to_delete_reading", { reading_id: "rd_essay" }, "Asked.");
  const { bot, chat, library } = setup({ model });
  library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });

  await bot.handle(chat.says("Can you remove the reading https://readinglite.ai/readings/rd_essay from my library?"));

  assert.match(chat.texts[0]!, /^Delete \[How to do great work\]/);
});

test("two calls in one step put the delete question once", async () => {
  const one = calls("ask_to_delete_reading", { reading_id: "rd_essay" });
  const twice = { ...one, content: [0, 1].map((i) => ({ ...(one.content[0] as object), toolCallId: `call-${i}` }) as (typeof one.content)[number]) };
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => (prompt.at(-1)!.role === "tool" ? says("Asked.") : twice),
  });
  const { bot, chat, library } = setup({ model });
  library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });

  await bot.handle(chat.says("delete the essay rd_essay please"));

  assert.equal(chat.texts[0]!.match(/Delete \[/g)?.length, 1, chat.texts[0]);
});

// Intent: the live check's promise of under a dollar a run.
test("a turn is not retried, and its answers are bounded", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      throw overloaded();
    },
  });
  const { bot, chat } = setup({ model });

  await bot.handle(chat.says("what is in my inbox?"));

  assert.equal(model.doGenerateCalls.length, 1);
  assert.equal(model.doGenerateCalls[0]!.maxOutputTokens, 1_000);
});

// Intent: the repair spec, "One reply when done or failed" and "the model loop
// picks for an unknown one".
test("repair: with a link stages the text and answers once, without a model", async () => {
  const { bot, chat, library, model } = setup();
  addFailed(library, MEDIUM);

  await bot.handle(chat.says(`repair: https://readinglite.ai/readings/${MEDIUM}`));

  assert.equal(chat.texts.length, 1);
  assert.match(chat.texts[0]!, /^Repaired .*\(https:\/\/readinglite\.ai\/inbox\/in_new1\)/);
  assert.equal(model.doGenerateCalls.length, 0);
});

test("for a reason with no rule the model is shown the failure and picks the fix", async () => {
  const model = new MockLanguageModelV4({ doGenerate: async () => calls("choose_fix", { fix: "browser" }) });
  const { bot, chat, library, opened } = setup({ model });
  const url = addFailed(library, DISCOURSE);

  await bot.handle(chat.says(`repair ${DISCOURSE}`));

  assert.deepEqual(opened, [url]);
  assert.equal(library.inbox.length, 1);
  const sent = JSON.stringify(model.doGenerateCalls[0]!.prompt);
  assert.match(sent, /OpenAIError/);
  assert.doesNotMatch(sent, /diacritic/);
});

test("without a checked model a reason with no rule says so", async () => {
  const { bot, chat, library, model } = setup({ checked: false });
  addFailed(library, DISCOURSE);

  await bot.handle(chat.says(`repair ${DISCOURSE}`));

  assert.match(chat.texts[0]!, /the model is unavailable/);
  assert.equal(model.doGenerateCalls.length, 0);
  assert.deepEqual(library.inbox, []);
});

// Intent: the plan that "repair <inbox link>" reads a staged item again, and that
// fixed commands use no model.
test("repair with an inbox link answers once about that item, without a model", async () => {
  const { bot, chat, library, model } = setup();
  library.inbox.push({ id: "in_letter", url: "https://newsletter.example.com/p/sunday", title: "The Sunday letter", markdown_bytes: 22 });

  await bot.handle(chat.says("repair https://readinglite.app/inbox/in_letter"));

  assert.deepEqual(chat.texts, [
    "Could not restage [The Sunday letter](https://readinglite.ai/inbox/in_letter): the address is not an X post or a YouTube video",
  ]);
  assert.equal(model.doGenerateCalls.length, 0);
});

test("a repair closes an open delete question like any other message", async () => {
  const { bot, chat, library } = setup();
  library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });
  addFailed(library, MEDIUM);

  await bot.handle(chat.says("delete rd_essay"));
  await bot.handle(chat.says(`repair ${MEDIUM}`));
  await bot.handle(chat.says("yes"));

  assert.deepEqual(library.deleted, []);
});

// Intent: the TUBE-40 plan, "invoke them with /skill run <slug>", with "a plain
// link uses no model" and "only the owner's next chat message can confirm" kept.
// Every method the bot calls on the library, so a skill that touches it is seen.
function watched(): { library: Library; touched: string[] } {
  const touched: string[] = [];
  const target = new Library();
  const library = new Proxy(target, {
    get(object, key, receiver) {
      const value = Reflect.get(object, key, receiver) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        touched.push(String(key));
        return (value as (...a: unknown[]) => unknown).apply(object, args);
      };
    },
  });
  return { library, touched };
}

test("/skill run answers with a plain-text preview, through no model and no library call", async () => {
  const { library, touched } = watched();
  const { bot, chat, model } = setup({ library });

  // numbered-links runs inside the bot; host-summary is the one that starts the skill runner.
  await bot.handle(chat.says("/skill run numbered-links https://paulgraham.com/greatwork.html https://paulgraham.com/greatwork.html https://example.com/a"));
  await bot.handle(chat.says("/skill run numbered-links no links here"));
  await bot.handle(chat.says("/skill run host-summary https://www.a.com/1 http://[2001:db8::1]/2 https://a.com/3"));
  await bot.handle(chat.says("/skill run missing-skill hello"));

  assert.deepEqual(chat.texts, [
    "Numbered links (preview, nothing saved)\n1. https://paulgraham.com/greatwork.html\n2. https://example.com/a",
    "Numbered links (preview, nothing saved)\nNothing to show.",
    "Links by site (preview, nothing saved)\na.com: 2\n[2001:db8::1]: 1",
    "There is no skill called missing-skill. /skill list shows what is installed.",
  ]);
  assert.deepEqual(chat.sent.map((message) => message.plain), [true, true, true, true]);
  assert.deepEqual(touched, []);
  assert.equal(model.doGenerateCalls.length, 0);
});

test("a transform that throws nothing readable or returns what cannot be sent is refused through the bot", async () => {
  const cases: [string, string][] = [
    ["throw null;", "demo did not run: step 2 (transform): the transform threw."],
    ["throw undefined;", "demo did not run: step 2 (transform): the transform threw."],
    ["return [1n] as unknown as string[];", "demo did not run: step 2 (transform): the transform's result cannot be sent as JSON."],
  ];
  for (const [body, reply] of cases) {
    const { library, touched } = watched();
    const skills = loadSkills(service.transform, withTransform(`export function transform(links: string[]): string[] { ${body} }`));
    const { bot, chat } = setup({ skills, library });

    await bot.handle(chat.says("/skill run demo https://a.com/x"));

    assert.deepEqual(chat.texts, [reply], body);
    assert.deepEqual(touched, [], body);
  }
});

test("a skill whose transform gives output that is not plain lines is refused through the bot, and nothing from it is shown", async () => {
  const bad = withTransform('export function transform(links: string[]): string[] { return ["fine", { delete: "rd_essay" }] as unknown as string[]; }');
  const { bot, chat, library, model } = setup({ skills: loadSkills(service.transform, bad) });

  await bot.handle(chat.says("/skill run demo https://a.com/x"));

  assert.deepEqual(chat.texts, ["demo did not run: step 2 (transform) did not give a list of text, so nothing is shown."]);
  assert.deepEqual(library.deleted, []);
  assert.equal(model.doGenerateCalls.length, 0);
});

test("/skill list shows each installed skill and why an unavailable one is not, in plain text", async () => {
  const root = install({ ...MANIFEST, title: "[x](https://evil.example)", description: "[click](https://evil.example)" }, {}, "demo");
  const broken = install({ ...MANIFEST, effect: "delete-reading" }, {}, "broken");
  const skills = loadSkills(service.transform, root);
  skills.problems.push(...loadSkills(service.transform, broken).problems);
  const { bot, chat } = setup({ skills });

  await bot.handle(chat.says("/skill list"));

  assert.match(chat.texts[0]!, /^Skills \(run one with \/skill run <name> <text>\):\ndemo 1\.0\.0: \[click\]\(https:\/\/evil\.example\)\nbroken: not available \(effect: /);
  assert.equal(chat.sent[0]!.plain, true);
});

test("a stranger's /skill run gets no answer", async () => {
  const { bot, chat } = setup();

  await bot.handle(chat.says("/skill run numbered-links https://a.com/x", 999));

  assert.deepEqual(chat.texts, []);
});

test("a forwarded /skill run runs nothing, while a forwarded link still imports", async () => {
  const { bot, chat, library } = setup();
  const forwarded = (text: string) => {
    const update = chat.says(text);
    update.message!.forward_origin = { type: "user" };
    return update;
  };

  await bot.handle(forwarded("/skill run numbered-links https://a.com/x"));
  await bot.handle(forwarded("https://paulgraham.com/greatwork.html"));
  await bot.handle(forwarded("/skill list"));
  const inline = chat.says("/skill list");
  inline.message!.via_bot = { id: 1, is_bot: true };
  await bot.handle(inline);

  assert.match(chat.texts[2]!, /only from a/, "a forwarded message gets no skill command at all, as before");
  assert.doesNotMatch(chat.texts[3]!, /only from a/, "an inline-bot listing changes nothing, so it answers as before");
  assert.equal(chat.texts[0], "A skill runs only from a /skill command you type yourself, not from a forwarded message.");
  assert.match(chat.texts[1]!, /^\[How to do great work\]/);
  assert.deepEqual(library.submitted, ["https://paulgraham.com/greatwork.html"]);
});

test("a skill run is not a yes: the delete question was asked, and neither the skill nor a later yes deletes", async () => {
  const { bot, chat, library } = setup();
  library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });
  await bot.handle(chat.says("delete https://readinglite.ai/readings/rd_essay"));
  assert.match(chat.texts[0]!, /rd_essay|How to do great work/);

  await bot.handle(chat.says("/skill run numbered-links https://a.com/x"));
  await bot.handle(chat.says("yes"));

  assert.deepEqual(library.deleted, []);
});

test("a bot with no skills installed says so", async () => {
  const { bot, chat } = setup();
  (bot as unknown as { deps: { skills?: unknown } }).deps.skills = undefined;

  await bot.handle(chat.says("/skill list"));

  assert.deepEqual(chat.texts, ["No skills are installed."]);
});

// Intent: TUBE-130, "sweep failed" runs from the owner's own typed chat message,
// uses no model, leaves a `repairs` record, and a forwarded or inline-bot one runs nothing.
test("sweep failed repairs the failed readings from the chat, records the run, and a forwarded one runs nothing", async () => {
  const library = new Library();
  addFailed(library, MEDIUM);
  library.listing.set(MEDIUM, { error: { code: "BadStatusError", message: "bad response status 403", stage: "fetch_source", httpStatus: 403, retryable: false }, lastAttemptId: "at_1", createdAt: "2026-12-16T22:37:37.760Z", updatedAt: undefined });
  const { bot, chat, model, settings, opened } = setup({ library, env: { TUBER_STATE_DIR: mkdtempSync(join(tmpdir(), "tuber-state-")) } });

  for (const mark of MARKS) await bot.handle(notTyped(chat, "sweep failed", mark));
  assert.deepEqual([opened, library.inbox, library.submitted], [[], [], []]);
  const asked = model.doGenerateCalls.length;

  await bot.handle(chat.says("sweep failed"));
  await bot.handle(chat.says("sweep failed"));

  assert.equal(chat.texts.at(-2), `Repaired [Tittle](https://readinglite.ai/readings/${MEDIUM}): promote [the staged text](https://readinglite.ai/inbox/in_new1) and the reading keeps its link.`);
  assert.equal(chat.texts.at(-1), "Nothing changed.");
  assert.equal(model.doGenerateCalls.length, asked);
  const read = readJob(settings.statusDir, "repairs");
  assert.equal(read.state === "ok" ? read.file.last.outcome : read.state, "quiet");
  assert.equal(read.state === "ok" ? read.file.outcomes.length : 0, 2);
});
