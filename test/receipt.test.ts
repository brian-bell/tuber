import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Bot } from "../src/bot.js";
import { BuildQueue } from "../src/build/queue.js";
import { BuildService } from "../src/build/service.js";
import { SKILLS_DIR } from "../src/skills/registry.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import type { TelegramUpdate } from "../src/telegram.js";
import { config, FakeChat, ledger as freshLedger, Library, OWNER } from "./fakes.js";
import { journal, receipts } from "./journal.js";

// Intent: TUBE-86's approved plan, from the owner's "does tuber keep a chat log? would make troubleshooting
// easier": a missing Telegram reply can be traced in the service journal by update number, from a fixed-prefix
// receipt written before admission or the cursor, through routing, admission and each send, with fixed words
// only, and with nothing the owner, a page or Telegram wrote.

const SECRET_ASK = "number the links in my private diary entry about Ottoline";
const BASE = "0123456789abcdef0123456789abcdef01234567";

class FailingChat extends FakeChat {
  fail = false;
  override async sendMessage(chatId: number, text: string, options: { plain?: boolean; html?: boolean; ids?: number[]; replyTo?: number } = {}): Promise<number> {
    if (this.fail) throw new Error(`Telegram sendMessage: Forbidden: bot was blocked by the user ${chatId} 424242:test-token-000000`);
    return super.sendMessage(chatId, text, options);
  }
}

function setup(options: { build?: boolean; pilot?: { until: number }; chat?: FakeChat } = {}) {
  const store = freshLedger();
  const chat = options.chat ?? new FakeChat();
  const library = new Library();
  const settings = config({ TUBER_TELEGRAM_TOKEN: "424242:test-token-000000" });
  const build =
    options.build === false
      ? undefined
      : new BuildService({
          queue: new BuildQueue(store.database),
          launcher: async () => ({ ok: false, stop: "auth", message: "no" }),
          checker: async () => {
            throw new Error("not run");
          },
          chat,
          stateDir: mkdtempSync(join(tmpdir(), "receipt-state-")),
          skillsDir: SKILLS_DIR,
          base: BASE,
          ...(options.pilot ? { pilot: { id: "pl_0123456789ab", until: options.pilot.until, codingMs: 600_000 } } : {}),
        });
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate: new DeleteGate(library, store, settings.readingLiteUrl),
    ledger: store,
    ownerId: OWNER,
    ...(build ? { build } : {}),
  });
  return { bot, chat, store };
}

const only = (lines: string[], update: TelegramUpdate): string[] => receipts(lines).filter((line) => line.includes(` update=${update.update_id} `) || line.endsWith(` update=${update.update_id}`));
const words = (lines: string[]): string[] => lines.map((line) => line.replace(/ update=\d+/, ""));

test("an accepted build, then the same update redelivered, are receipted as queued and replayed, each with its reply", async () => {
  const { bot, chat } = setup();
  const update = chat.says(`/build ${SECRET_ASK}`);
  const lines = await journal(async () => {
    await bot.handle(update);
    await bot.handle(update);
  });
  assert.deepEqual(words(only(lines, update)), [
    "tuber_chat event=received route=build_start",
    "tuber_chat event=admission reason=queued",
    "tuber_chat event=send result=accepted timing=immediate",
    "tuber_chat event=end result=replied replies=1 failed=0",
    "tuber_chat event=received route=build_start",
    "tuber_chat event=admission reason=replayed",
    "tuber_chat event=send result=accepted timing=immediate",
    "tuber_chat event=end result=replied replies=1 failed=0",
  ]);
  assert.match(chat.texts[0]!, /^Queued as bj_/);
});

test("a full queue, a used or expired pilot, build off, forwarded and malformed builds each get their own fixed reason", async () => {
  const full = setup();
  const lines = await journal(async () => {
    for (let i = 0; i < 4; i++) await full.bot.handle(full.chat.says(`/build ask number ${i}`));
  });
  assert.deepEqual(words(receipts(lines)).filter((line) => line.includes("admission")), [
    "tuber_chat event=admission reason=queued",
    "tuber_chat event=admission reason=queued",
    "tuber_chat event=admission reason=queued",
    "tuber_chat event=admission reason=queue_full",
  ]);

  const used = setup({ pilot: { until: Date.now() + 60_000 } });
  const expired = setup({ pilot: { until: Date.now() - 1 } });
  const off = setup({ build: false });
  const forwarded = full.chat.says("/build forwarded ask");
  forwarded.message!.forward_origin = { type: "user" };
  const viaBot = full.chat.says("/build inline ask");
  viaBot.message!.via_bot = { id: 1 };
  const long = full.chat.says(`/build ${"x".repeat(5000)}`);
  const usage = full.chat.says("/build");
  const more = await journal(async () => {
    await used.bot.handle(used.chat.says("/build first"));
    await used.bot.handle(used.chat.says("/build second"));
    await expired.bot.handle(expired.chat.says("/build late"));
    await off.bot.handle(off.chat.says("/build anything"));
    for (const update of [forwarded, viaBot, long, usage]) await full.bot.handle(update);
  });
  assert.deepEqual(words(receipts(more)).filter((line) => /event=(received|admission)/.test(line)), [
    "tuber_chat event=received route=build_start",
    "tuber_chat event=admission reason=queued",
    "tuber_chat event=received route=build_start",
    "tuber_chat event=admission reason=pilot_used",
    "tuber_chat event=received route=build_start",
    "tuber_chat event=admission reason=pilot_expired",
    "tuber_chat event=received route=build_start reason=build_off",
    "tuber_chat event=received route=build_forwarded reason=forwarded",
    "tuber_chat event=received route=build_forwarded reason=forwarded",
    "tuber_chat event=received route=build_long reason=too_long",
    "tuber_chat event=received route=build_usage reason=malformed",
  ]);
});

test("updates the bot never answers are receipted as ignored or unhandled, with the end saying no reply was made", async () => {
  const { bot, chat } = setup();
  const stranger = chat.says("hello", 999);
  const group = chat.says("hello", OWNER, "group");
  const edited: TelegramUpdate = { update_id: 77 };
  const lines = await journal(async () => {
    for (const update of [stranger, group, edited]) await bot.handle(update);
  });
  assert.deepEqual(words(receipts(lines)), [
    "tuber_chat event=received route=ignored reason=not_owner",
    "tuber_chat event=end result=no_reply replies=0 failed=0",
    "tuber_chat event=received route=ignored reason=not_private",
    "tuber_chat event=end result=no_reply replies=0 failed=0",
    "tuber_chat event=received route=unhandled reason=no_message",
    "tuber_chat event=end result=no_reply replies=0 failed=0",
  ]);
  assert.deepEqual(chat.sent, []);
});

test("a send Telegram refuses is receipted as failed, with none of its error text, and the handling is as it was", async () => {
  const chat = new FailingChat();
  const { bot } = setup({ chat });
  chat.fail = true;
  const update = chat.says("/help");
  const lines = await journal(() => bot.handle(update));
  assert.deepEqual(words(only(lines, update)), [
    "tuber_chat event=received route=help",
    "tuber_chat event=send result=failed timing=immediate",
    // The failure notice is itself refused.
    "tuber_chat event=send result=failed timing=immediate",
    "tuber_chat event=end result=send_failed replies=0 failed=2",
  ]);
  assert.doesNotMatch(receipts(lines).join("\n"), /Forbidden|blocked|424242|512004417/);
});

test("the polling loop writes an update's first receipt before it admits a build, and the cursor moves only after the admission", async () => {
  const { bot, chat, store } = setup();
  const update = chat.says(`/build ${SECRET_ASK}`);
  const abort = new AbortController();
  chat.getUpdates = async (offset) => {
    if (offset === 0) return [update];
    abort.abort();
    return [];
  };
  const lines = await journal(() => bot.listen(abort.signal));
  assert.deepEqual(words(only(lines, update)), [
    "tuber_chat event=received route=build_start",
    "tuber_chat event=admission reason=queued",
    "tuber_chat event=cursor result=advanced",
    "tuber_chat event=send result=accepted timing=immediate",
    "tuber_chat event=end result=replied replies=1 failed=0",
  ]);
  assert.equal(store.setting("telegram_offset:424242"), String(update.update_id + 1));
});

test("no receipt holds the owner's words, an id of a person or chat, a link or a token", async () => {
  const { bot, chat } = setup();
  const lines = await journal(async () => {
    await bot.handle(chat.says(`/build ${SECRET_ASK} https://example.com/private?token=abc`));
    await bot.handle(chat.says("Ottoline's address is 1 Elm Street, see https://example.com/x"));
    await bot.handle(chat.says("hello", 999));
  });
  const text = receipts(lines).join("\n");
  assert.ok(text.length > 0);
  assert.doesNotMatch(text, /Ottoline|diary|example\.com|Elm|token|512004417|999|424242/);
  for (const line of receipts(lines)) assert.match(line, /^tuber_chat( [a-z]+=[a-z0-9_]+)+$/);
});
