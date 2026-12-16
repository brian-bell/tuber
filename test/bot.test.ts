import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { Bot } from "../src/bot.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { suiteVersion } from "../src/model/checks.js";
import { config, FakeChat, ledger, Library, OWNER } from "./fakes.js";
import { callsThenSays } from "./models.js";

// Intent: the approved plan's Core spec, "a chat bridge that answers only your
// account", "a plain link uses no model" and "free text gets a plain 'model
// unavailable' reply"; the token warning a week before expiry.

function setup(options: { env?: NodeJS.ProcessEnv; model?: MockLanguageModelV4; checked?: boolean; now?: number } = {}) {
  const library = new Library();
  const chat = new FakeChat();
  const store = ledger();
  if (options.checked !== false) store.recordCheck("anthropic:claude-opus-5-5", suiteVersion(), true, "2026-12-15T00:00:00Z");
  const settings = config(options.env);
  const model = options.model ?? new MockLanguageModelV4();
  const gate = new DeleteGate(library, store, settings.readingLiteUrl);
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate,
    ledger: store,
    ownerId: OWNER,
    modelFor: () => ({ model, reasoning: "low" }),
    ...(options.now === undefined ? {} : { now: () => options.now! }),
  });
  return { bot, chat, library, model, store };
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

test("delete asks first and the owner's yes deletes", async () => {
  const { bot, chat, library } = setup();
  library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });

  await bot.handle(chat.says("delete https://readinglite.ai/readings/rd_essay"));
  assert.deepEqual(library.deleted, []);
  await bot.handle(chat.says("yes"));

  assert.deepEqual(library.deleted, ["rd_essay"]);
});

test("a stranger's yes does not answer the owner's delete question", async () => {
  const { bot, chat, library } = setup();
  library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });

  await bot.handle(chat.says("delete rd_essay"));
  await bot.handle(chat.says("yes", 999));

  assert.deepEqual(library.deleted, []);
});

test("when the model asks to delete, only the owner's next yes does it", async () => {
  const model = callsThenSays("ask_to_delete_reading", { reading_id: "rd_essay" }, "Done, it is deleted.");
  const { bot, chat, library } = setup({ model });
  library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });

  await bot.handle(chat.says("get rid of the great work essay, rd_essay"));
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
  assert.match(chat.texts[0]!, /^Model unavailable: anthropic:claude-opus-5-5 \(not checked\)/);
});

test("a model error says so and tries no other provider", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error("overloaded");
    },
  });
  const { bot, chat } = setup({ model, env: { OPENAI_API_KEY: "sk-openai-test-000000" } });

  await bot.handle(chat.says("what is in my inbox?"));

  assert.deepEqual(chat.texts, ["Model unavailable: overloaded"]);
});

test("a provider without a key is not offered", async () => {
  const { bot, chat, store } = setup();

  await bot.handle(chat.says("model openai:gpt-5.6-terra"));

  assert.match(chat.texts[0]!, /no key for openai/);
  assert.equal(store.setting("model"), undefined);
});

test("a model that fails the check set does not become the setting", async () => {
  const model = callsThenSays("list_inbox", {}, "Nothing there.");
  const { bot, chat, store } = setup({ model, env: { OPENAI_API_KEY: "sk-openai-test-000000" } });

  await bot.handle(chat.says("model openai:gpt-5.6-terra"));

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
    chat.sent.push({ chatId: OWNER, text, messageId: 1 });
    stop.abort();
    return 1;
  };
  chat.getUpdates = async () => [status];
  const timeout = setTimeout(() => stop.abort(), 1_000);

  await bot.listen(stop.signal);
  clearTimeout(timeout);

  assert.match(chat.texts[0] ?? "nothing was answered", /^tuber /);
  assert.equal(store.setting("telegram_offset"), String(status.update_id + 1));
});
