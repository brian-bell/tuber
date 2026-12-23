import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { Bot } from "../src/bot.js";
import { loadConfig } from "../src/config.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { Kernel, type KernelHost } from "../src/kernel/kernel.js";
import { Ledger } from "../src/ledger.js";
import { checkKey } from "../src/model/checks.js";
import { parseSpec } from "../src/model/providers.js";
import { writeOldRows } from "./routine-rows.js";
import { FakeChat, Library, OWNER } from "./fakes.js";
import { chatScope } from "../src/chat/scope.js";
import { calls, says } from "./models.js";
import type { TelegramUpdate } from "../src/telegram.js";

// Intent: the approved plan TUBE-139, part durable-questions: "a question asked before a restart still takes the owner's answer after it, until
// its ten minutes end." Each test names its numbered check from that plan; a "restart" closes the bot and opens a new one over the same state folder.

const T0 = Date.parse("2026-12-23T12:05:00.000Z");
const MIN = 60_000;
const folder = () => mkdtempSync(join(tmpdir(), "tuber-questions-"));

interface Run {
  chat: FakeChat;
  store: Ledger;
  model: { plain: number };
}

// One life of the bot over a state folder: it reads the given updates, then stops once nothing more arrives. `refuse` makes Telegram refuse the
// replies it names, as when a restart cuts a reply off.
async function life(dir: string, library: Library, over: { at?: number; firstMessage?: number; updates?: (chat: FakeChat) => TelegramUpdate[]; refuse?: boolean; call?: [string, object]; seed?: (store: Ledger, scope: string) => void; searched?: string[] } = {}): Promise<Run> {
  const settings = loadConfig({
    TUBER_SEARCH: "on",
    TUBER_BRAVE_API_KEY: "brave-test-000000",
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    TUBER_CLOUDFLARE_AI_TOKEN: "cf-gateway-test-000000",
    TUBER_TELEGRAM_TOKEN: "7001:test",
    TUBER_STATUS_DIR: dir,
    TUBER_STATE_DIR: dir,
  });
  const store = Ledger.open(dir);
  store.recordCheck("anthropic/claude-opus-5.5", checkKey(settings, parseSpec("anthropic/claude-opus-5.5")!), true, "2026-12-15T00:00:00Z");
  if (store.briefings().length === 0) writeOldRows(store, "2026-12-23");
  over.seed?.(store, chatScope(settings, store, OWNER));
  const chat = new FakeChat();
  chat.messageId = over.firstMessage ?? 100;
  const updates = over.updates?.(chat) ?? [];
  const stop = new AbortController();
  let idle: ReturnType<typeof setTimeout> | undefined;
  chat.getUpdates = async (_offset, signal) => {
    const next = updates.splice(0);
    if (next.length > 0) return next;
    idle ??= setTimeout(() => stop.abort(), 500);
    await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
    return [];
  };
  if (over.refuse) chat.sendMessage = async () => { throw new Error("Telegram refused"); };
  const tally = { plain: 0 };
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      const system = JSON.stringify(prompt[0]);
      if (system.includes("You write one short scheduled message")) {
        tally.plain++;
        return says("Stretch your legs.");
      }
      if (prompt.at(-1)!.role === "tool" || !over.call) return says("Done.");
      return calls(over.call[0], over.call[1]);
    },
  });
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate: new DeleteGate(library, store, settings.readingLiteUrl, () => over.at ?? T0),
    ledger: store,
    ownerId: OWNER,
    modelFor: () => ({ model, reasoning: "low" as const }),
    now: () => over.at ?? T0,
    kernelDir: dir,
    kernelOptions: { retryMs: 100 },
    fatal: (err) => assert.fail(String(err)),
    web: { fetch: async () => new Response("not found", { status: 404 }), resolve: async () => ["93.184.216.34"], search: async (query) => { over.searched?.push(query); return []; } },
  });
  const guard = setTimeout(() => stop.abort(), 10_000);
  await bot.openKernel();
  await bot.listen(stop.signal);
  clearTimeout(guard);
  return { chat, store, model: tally };
}

const library = () => {
  const l = new Library();
  l.add({ id: "rd_essay", status: "ready", title: "How to do great work" });
  return l;
};

const typed = (text: string) => (chat: FakeChat) => [chat.says(text)];

test("plan check 1: a delete question asked before a restart takes a yes after it, deleting once; the same yes again deletes nothing", async () => {
  const dir = folder();
  const l = library();
  const first = await life(dir, l, { updates: typed("/delete rd_essay") });
  assert.match(first.chat.texts[0]!, /^Delete \[How to do great work\]/);
  first.store.close();

  let yes: TelegramUpdate | undefined;
  const answered = await life(dir, l, { at: T0 + 5 * MIN, firstMessage: 200, updates: (chat) => [(yes = chat.says("yes"))] });
  assert.match(answered.chat.texts[0]!, /^Deleted /);
  assert.deepEqual(l.deleted, ["rd_essay"]);
  answered.store.close();

  // Telegram delivers the very same update again, then the owner types yes once more.
  const again = await life(dir, l, { at: T0 + 6 * MIN, firstMessage: 300, updates: (chat) => [yes!, chat.says("yes")] });
  assert.equal(again.chat.texts.some((text) => /^Deleted /.test(text)), false);
  assert.deepEqual(l.deleted, ["rd_essay"]);
  again.store.close();
});

test("plan check 1: a yes whose reply Telegram refused is not run again when the bot reopens, and its reply is sent", async () => {
  const dir = folder();
  const l = library();
  (await life(dir, l, { updates: typed("/delete rd_essay") })).store.close();
  (await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 200, refuse: true, updates: typed("yes") })).store.close();
  assert.deepEqual(l.deleted, ["rd_essay"]);

  const reopened = await life(dir, l, { at: T0 + 3 * MIN, firstMessage: 300 });
  assert.match(reopened.chat.texts[0]!, /^Deleted /);
  assert.deepEqual(l.deleted, ["rd_essay"]);
  reopened.store.close();
});

test("plan check 2: reopened 11 minutes after the question, a yes is told it expired and nothing is called", async () => {
  const dir = folder();
  const l = library();
  (await life(dir, l, { updates: typed("/delete rd_essay") })).store.close();

  const late = await life(dir, l, { at: T0 + 11 * MIN, firstMessage: 200, updates: typed("yes") });
  assert.equal(late.chat.texts[0], "Nothing was deleted: the question expired. Ask again.");
  assert.deepEqual(l.deleted, []);
  late.store.close();
});

for (const [how, mark] of [["forwarded", (update: TelegramUpdate) => { update.message!.forward_origin = { type: "user" } as never; }], ["inline-bot", (update: TelegramUpdate) => { update.message!.via_bot = { id: 1 } as never; }]] as const) {
  test(`plan check 3: a ${how} yes after a restart deletes nothing, and closes the question`, async () => {
    const dir = folder();
    const l = library();
    (await life(dir, l, { updates: typed("/delete rd_essay") })).store.close();

    const after = await life(dir, l, { at: T0 + MIN, firstMessage: 200, updates: (chat) => { const yes = chat.says("yes"); mark(yes); return [yes, chat.says("yes")]; } });
    assert.match(after.chat.texts[0]!, /does not count/);
    assert.deepEqual(l.deleted, []);
    after.store.close();
  });
}

test("plan check 4: another typed message after a restart closes the question, so a later yes deletes nothing", async () => {
  const dir = folder();
  const l = library();
  (await life(dir, l, { updates: typed("/delete rd_essay") })).store.close();

  const after = await life(dir, l, { at: T0 + MIN, firstMessage: 200, updates: (chat) => [chat.says("what is a kernel?"), chat.says("yes")] });
  assert.deepEqual(l.deleted, []);
  assert.equal(after.chat.texts.some((text) => /^Deleted /.test(text)), false);
  assert.equal(after.store.questions().length, 0);
  after.store.close();
});

const rust = (store: Ledger) => store.briefings().find((def) => def.name === "rust")!;
const revisionOf = (store: Ledger) => (JSON.parse(String(store.database.prepare("SELECT definition FROM briefings WHERE name = 'rust'").get()!.definition)) as { rev: string }).rev;

test("plan check 5: a routine change confirmed after a restart is saved once with a new revision", async () => {
  const dir = folder();
  const l = library();
  const first = await life(dir, l, { updates: typed("move Rust to 8am"), call: ["propose_routine_change", { action: "set_time", name: "rust", time: "8am" }] });
  assert.match(first.chat.texts[0]!, /Reply yes/);
  const before = revisionOf(first.store);
  assert.equal(rust(first.store).time, "07:00");
  first.store.close();

  const answered = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 200, updates: typed("yes") });
  assert.match(answered.chat.texts[0]!, /now Wed 8:00 am ET/);
  assert.equal(rust(answered.store).time, "08:00");
  const saved = revisionOf(answered.store);
  assert.notEqual(saved, before);
  answered.store.close();

  const again = await life(dir, l, { at: T0 + 3 * MIN, firstMessage: 300, updates: typed("yes") });
  assert.equal(revisionOf(again.store), saved);
  again.store.close();
});

test("plan check 5: a routine run confirmed after a restart starts once", async () => {
  const dir = folder();
  const l = library();
  const seed = (store: Ledger) => store.saveBriefing({ ...rust(store), sources: [] });
  const first = await life(dir, l, { updates: typed("send me the rust briefing"), call: ["run_routine", { name: "rust" }], seed });
  assert.match(first.chat.texts[0]!, /Run the Rust routine now\?/);
  assert.equal(first.model.plain, 0);
  first.store.close();

  const answered = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 200, updates: typed("yes") });
  assert.equal(answered.model.plain, 1);
  assert.ok(answered.chat.texts.some((text) => /Stretch your legs/.test(text)));
  answered.store.close();

  const again = await life(dir, l, { at: T0 + 3 * MIN, firstMessage: 300, updates: typed("yes") });
  assert.equal(again.model.plain, 0);
  again.store.close();
});

test("a source choice asked before a restart takes its answer after it", async () => {
  const dir = folder();
  const l = library();
  const failed = (id: string, label: string) => ({ id, label, status: "failed" as const, reason: "HTTP 404", url: `https://${id}.example.com/feed.xml`, at: "2026-12-18T11:59:00.000Z" });
  const seed = (store: Ledger, scope: string) => {
    if (store.snapshots(OWNER, scope, "2026-01-01T00:00:00Z").length > 0) return;
    store.addSnapshot({ chatId: OWNER, messageId: 20, provider: scope, name: "rust", title: "Rust", kind: "briefing", sentAt: "2026-12-18T12:00:00.000Z", claims: [{ text: "Rustup 1.29.4 is out.", from: ["Rust Blog"] }], sources: [failed("rustblog", "Rust Blog"), failed("rustnews", "Rust News")] });
  };
  const searched: string[] = [];
  const ask = (chat: FakeChat) => { const update = chat.says("find the official link for the Rust feed"); update.message!.reply_to_message = { message_id: 20 } as never; return [update]; };
  const first = await life(dir, l, { updates: ask, seed, searched });
  assert.match(first.chat.texts.at(-1)!, /Which one do you mean\?/);
  assert.deepEqual(searched, []);
  first.store.close();

  const answered = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 200, updates: typed("the news one"), seed, searched });
  assert.deepEqual(searched.slice(0, 1), ["example.com official feed"]);
  answered.store.close();
});

test("plan check 6: a declined routine proposal's words are in neither of the kernel's files nor in a question row afterwards", async () => {
  const dir = folder();
  const l = library();
  const marker = "zebra-marker-4c1f7a90";
  const first = await life(dir, l, { updates: typed(`change the prompt of rust`), call: ["propose_routine_change", { action: "set_prompt", name: "rust", prompt: `Tell me about ${marker}` }] });
  assert.match(first.chat.texts[0]!, new RegExp(marker));
  assert.equal(first.store.questions().length, 1);
  first.store.close();
  const files = () => readdirSync(dir).filter((name) => name.startsWith("session.sqlite"));
  for (const name of files()) assert.ok(!readFileSync(join(dir, name)).includes(marker), `${name} holds the proposal while it is open`);

  const declined = await life(dir, l, { at: T0 + MIN, firstMessage: 200, updates: typed("no") });
  assert.match(declined.chat.texts[0]!, /Left as it was/);
  assert.equal(declined.store.questions().length, 0);
  assert.equal(JSON.stringify(declined.store.database.prepare("SELECT * FROM questions").all()).includes(marker), false);
  assert.equal(rust(declined.store).prompt.includes(marker), false);
  declined.store.close();
  assert.ok(files().includes("session.sqlite"));
  for (const name of files()) assert.ok(!readFileSync(join(dir, name)).includes(marker), `${name} holds the declined proposal`);
});

test("a question's task wakes at its deadline unanswered and the host is told; an answered one is not", async () => {
  const dir = folder();
  const expired: string[] = [];
  const host: KernelHost = { pending: () => false, begin: () => "run", run: async () => true, giveUp: async () => true, uncertain: async () => true, done: () => {}, expired: (kind, ref) => { expired.push(`${kind}:${ref}`); } };
  const kernel = await Kernel.open(dir, host);
  await kernel.resume();
  await kernel.question("delete", "late", 150);
  await kernel.question("delete", "answered", 150);
  await kernel.settle("answered", "yes");
  const end = Date.now() + 10_000;
  while (expired.length === 0 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 25));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(expired, ["delete:late"]);
  assert.equal((await kernel.liveQuestions()).size, 0);
  await kernel.close();
});
