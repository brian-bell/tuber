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
import { questionScope } from "../src/questions.js";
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
  prompts: string[];
}

const configFor = (dir: string, env: NodeJS.ProcessEnv = {}) =>
  loadConfig({
    TUBER_SEARCH: "on",
    TUBER_BRAVE_API_KEY: "brave-test-000000",
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    TUBER_CLOUDFLARE_AI_TOKEN: "cf-gateway-test-000000",
    TUBER_TELEGRAM_TOKEN: "7001:test",
    TUBER_STATUS_DIR: dir,
    TUBER_STATE_DIR: dir,
    ...env,
  });

interface Over {
  at?: number;
  firstMessage?: number;
  updates?: (chat: FakeChat) => TelegramUpdate[];
  refuse?: boolean;
  call?: [string, object];
  seed?: (store: Ledger, scope: string) => void;
  searched?: string[];
  env?: NodeJS.ProcessEnv;
  // Called as the bot sends its first reply, with the ledger and the folder as they stand then.
  atSend?: (store: Ledger) => void;
  fatal?: (err: Error) => void;
  breakStore?: (store: Ledger) => void;
}

// One life of the bot over a state folder: it reads the given updates, then stops once nothing more arrives. The clock starts at `at` and runs on,
// and the kernel keeps its deadlines on it, as in service. `refuse` makes Telegram refuse every reply, as when a restart cuts a reply off.
async function life(dir: string, library: Library, over: Over = {}): Promise<Run> {
  const settings = configFor(dir, over.env);
  const store = Ledger.open(dir);
  store.recordCheck("anthropic/claude-opus-5.5", checkKey(settings, parseSpec("anthropic/claude-opus-5.5")!), true, "2026-12-15T00:00:00Z");
  if (store.briefings().length === 0) writeOldRows(store, "2026-12-23");
  over.seed?.(store, chatScope(settings, store, OWNER));
  const started = Date.now();
  const clock = () => (over.at ?? T0) + (Date.now() - started);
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
  const send = chat.sendMessage.bind(chat);
  let first = true;
  chat.sendMessage = async (chatId, text, options) => {
    if (first) {
      first = false;
      over.atSend?.(store);
    }
    if (over.refuse) throw new Error("Telegram refused");
    return send(chatId, text, options);
  };
  const tally = { plain: 0 };
  const prompts: string[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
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
    gate: new DeleteGate(library, store, settings.readingLiteUrl, clock),
    ledger: store,
    ownerId: OWNER,
    modelFor: () => ({ model, reasoning: "low" as const }),
    now: clock,
    kernelDir: dir,
    kernelOptions: { retryMs: 100 },
    fatal: over.fatal ?? ((err) => assert.fail(String(err))),
    web: { fetch: async () => new Response("not found", { status: 404 }), resolve: async () => ["93.184.216.34"], search: async (query) => { over.searched?.push(query); return []; } },
  });
  over.breakStore?.(store);
  const guard = setTimeout(() => stop.abort(), 10_000);
  await bot.openKernel();
  await bot.listen(stop.signal);
  clearTimeout(guard);
  return { chat, store, model: tally, prompts };
}

const library = () => {
  const l = new Library();
  l.add({ id: "rd_essay", status: "ready", title: "How to do great work" });
  return l;
};

const typed = (text: string) => (chat: FakeChat) => [chat.says(text)];
const deleteScope = (dir: string) => questionScope("7001", OWNER, configFor(dir).readingLiteUrl);
const botScope = () => questionScope("7001", OWNER);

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

test("plan check 1: a yes whose reply Telegram refused is not run again when the bot reopens, its words leave the row meanwhile, and its reply is sent", async () => {
  const dir = folder();
  const l = library();
  (await life(dir, l, { updates: typed("/delete rd_essay") })).store.close();
  const refused = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 200, refuse: true, updates: typed("yes") });
  assert.deepEqual(l.deleted, ["rd_essay"]);
  assert.deepEqual(refused.store.questions().map((row) => row.details), ["{}"], "the claimed question keeps none of its words while its reply waits");
  refused.store.close();

  const reopened = await life(dir, l, { at: T0 + 3 * MIN, firstMessage: 300 });
  assert.match(reopened.chat.texts[0]!, /^Deleted /);
  assert.deepEqual(l.deleted, ["rd_essay"]);
  reopened.store.close();
});

// The two cut points of a yes: after the update claimed the question and before the effect, and after the effect began and before the reply. The
// state a crash leaves is written directly, as the real crash would leave it, and a new bot opens it.
async function cut(kind: "delete" | "change" | "run", point: "claimed" | "after-effect") {
  const dir = folder();
  const l = library();
  const seed = (store: Ledger) => {
    if (kind === "run") store.saveBriefing({ ...rust(store), sources: [] });
  };
  const asking =
    kind === "delete"
      ? { updates: typed("/delete rd_essay") }
      : kind === "change"
        ? { updates: typed("move Rust to 8am"), call: ["propose_routine_change", { action: "set_time", name: "rust", time: "8am" }] as [string, object] }
        : { updates: typed("send me the rust briefing"), call: ["run_routine", { name: "rust" }] as [string, object], seed };
  const first = await life(dir, l, asking);
  first.store.close();

  const store = Ledger.open(dir);
  const yes = new FakeChat();
  yes.messageId = 200;
  const update = yes.says("yes");
  store.admitUpdate("7001", "telegram_offset:7001", update.update_id, JSON.stringify(update));
  const scope = kind === "delete" ? deleteScope(dir) : botScope();
  const row = store.claimQuestion(kind === "delete" ? "delete" : "change", scope, update.update_id);
  assert.ok(row, "the yes claimed the question");
  if (point === "after-effect") {
    store.markEffect("7001", update.update_id, kind === "delete" ? "a deletion" : kind === "change" ? "a routine change" : "a routine run");
    store.scrubClaimed(kind === "delete" ? "delete" : "change", scope, update.update_id);
    if (kind === "delete") l.deleted.push("rd_essay");
  }
  store.close();
  const after = await life(dir, l, { at: T0 + MIN, firstMessage: 300, ...(kind === "run" ? { seed } : {}) });
  return { after, l };
}

for (const kind of ["delete", "change", "run"] as const) {
  test(`plan check 1 and 5: a ${kind} yes cut off after it claimed the question is carried out once when the bot reopens`, async () => {
    const { after, l } = await cut(kind, "claimed");
    if (kind === "delete") {
      assert.match(after.chat.texts[0]!, /^Deleted /);
      assert.deepEqual(l.deleted, ["rd_essay"]);
    } else if (kind === "change") {
      assert.match(after.chat.texts[0]!, /now Wed 8:00 am ET/);
      assert.equal(rust(after.store).time, "08:00");
    } else {
      assert.equal(after.model.plain, 1);
      assert.ok(after.chat.texts.some((text) => /Stretch your legs/.test(text)));
    }
    after.store.close();
  });

  test(`plan check 1 and 5: a ${kind} yes cut off after its effect began is not run again, and the owner is told the result is unknown`, async () => {
    const { after, l } = await cut(kind, "after-effect");
    assert.match(after.chat.texts[0]!, new RegExp(`interrupted ${kind === "delete" ? "a deletion" : kind === "change" ? "a routine change" : "a routine run"}`));
    assert.equal(after.model.plain, 0);
    assert.equal(rust(after.store).time, "07:00");
    assert.deepEqual(l.deleted, kind === "delete" ? ["rd_essay"] : []);
    after.store.close();
  });
}

test("plan check 2: reopened 11 minutes after the question, its words are gone before the reply, a yes is told it expired and nothing is called", async () => {
  const dir = folder();
  const l = library();
  (await life(dir, l, { updates: typed("/delete rd_essay") })).store.close();

  let atReply: string[] = [];
  const late = await life(dir, l, { at: T0 + 11 * MIN, firstMessage: 200, updates: typed("yes"), atSend: (store) => { atReply = store.questions().map((row) => row.details); } });
  assert.equal(late.chat.texts[0], "Nothing was deleted: the question expired. Ask again.");
  assert.deepEqual(atReply, ["{}"]);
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

test("a question belongs to the bot and owner it was put to: a yes to another bot token deletes nothing", async () => {
  const dir = folder();
  const l = library();
  (await life(dir, l, { updates: typed("/delete rd_essay") })).store.close();

  const other = await life(dir, l, { at: T0 + MIN, firstMessage: 200, updates: typed("yes"), env: { TUBER_TELEGRAM_TOKEN: "7002:test" } });
  assert.deepEqual(l.deleted, []);
  assert.equal(other.chat.texts.some((text) => /^Deleted /.test(text)), false);
  other.store.close();
});

test("a deletion question belongs to the library it was shown for", async () => {
  const store = Ledger.open(folder());
  const l = library();
  const a = new DeleteGate(l, store, "https://library-a.example");
  const b = new DeleteGate(l, store, "https://library-b.example");
  await a.ask("rd_essay", true);
  a.asked(10);
  assert.equal(await b.answer("yes", 11, true), null);
  assert.deepEqual(l.deleted, []);
  store.close();
});

test("a yes marks its update as having reached an effect before it deletes or changes anything", async () => {
  const dir = folder();
  const l = library();
  (await life(dir, l, { updates: typed("/delete rd_essay") })).store.close();
  const marks: unknown[] = [];
  const mark = (store: Ledger) => marks.push(...store.database.prepare("SELECT effect FROM pending_updates").all().map((row) => row.effect));
  (await life(dir, l, { at: T0 + MIN, firstMessage: 200, updates: typed("yes"), breakStore: (store) => { const del = l.deleteReading.bind(l); l.deleteReading = async (id) => { mark(store); return del(id); }; } })).store.close();
  assert.deepEqual(marks, ["a deletion"]);

  const second = folder();
  (await life(second, l, { updates: typed("move Rust to 8am"), call: ["propose_routine_change", { action: "set_time", name: "rust", time: "8am" }] })).store.close();
  marks.length = 0;
  (await life(second, l, { at: T0 + MIN, firstMessage: 200, updates: typed("yes"), breakStore: (store) => { const save = store.saveBriefing.bind(store); store.saveBriefing = (def) => { mark(store); save(def); }; } })).store.close();
  assert.deepEqual(marks, ["a routine change"]);
});

test("a question whose ten minutes passed while the bot was down, with no task left for it, loses its words when the bot starts", async () => {
  const dir = folder();
  const store = Ledger.open(dir);
  store.askQuestion({ kind: "change", scope: botScope(), ref: "change:lost", details: JSON.stringify({ action: { kind: "run", name: "rust" } }), expires: T0 - MIN, askedBy: undefined });
  store.close();
  const reopened = await life(dir, library(), { at: T0 });
  assert.deepEqual(reopened.store.questions().map((row) => row.details), ["{}"]);
  reopened.store.close();
});

test("the ledger keeps a question its asking update asks again, and gives its claim only to the scope it was asked in", () => {
  const store = Ledger.open(folder());
  const ask = (ref: string, expires: number, scope = "7001:42:a") => store.askQuestion({ kind: "delete", scope, ref, details: '{"id":"rd_essay"}', expires, askedBy: 11 });
  assert.equal(ask("delete:first", T0 + 10 * MIN).kept, false);
  store.setQuestionMessage("delete", "7001:42:a", 5);
  const again = ask("delete:second", T0 + 15 * MIN);
  assert.deepEqual(again, { ref: "delete:first", expires: T0 + 10 * MIN, kept: true });

  assert.equal(store.claimQuestion("delete", "7001:42:b", 13), undefined, "another scope cannot take it");
  assert.equal(store.claimQuestion("delete", "7001:42:a", 11), undefined, "its asker cannot take it");
  assert.equal(store.claimQuestion("delete", "7001:42:a", 12)?.ref, "delete:first", "the scope it was asked in still can");
  store.close();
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

test("a routine run whose routine is gone when the yes comes marks no effect, so it is not reported as possibly run", async () => {
  const dir = folder();
  const l = library();
  (await life(dir, l, { updates: typed("send me the rust briefing"), call: ["run_routine", { name: "rust" }] })).store.close();
  const store = Ledger.open(dir);
  store.deleteBriefing("rust");
  store.close();

  let marks: unknown[] = [];
  const answered = await life(dir, l, { at: T0 + MIN, firstMessage: 200, updates: typed("yes"), atSend: (s) => { marks = s.database.prepare("SELECT effect FROM pending_updates").all().map((row) => row.effect); } });
  assert.match(answered.chat.texts[0]!, /There is no routine named rust/);
  assert.deepEqual(marks, [null]);
  answered.store.close();
});

const failedSource = (id: string, label: string, site: string) => ({ id, label, status: "failed" as const, reason: "HTTP 404", url: `https://${site}/feed.xml`, at: "2026-12-18T11:59:00.000Z" });
const seedSources = (store: Ledger, scope: string) => {
  if (store.snapshots(OWNER, scope, "2026-01-01T00:00:00Z").length > 0) return;
  store.addSnapshot({ chatId: OWNER, messageId: 20, provider: scope, name: "rust", title: "Rust", kind: "briefing", sentAt: "2026-12-18T12:00:00.000Z", claims: [{ text: "Rustup 1.29.4 is out.", from: ["Rust Blog"] }], sources: [failedSource("rustblog", "Rust Blog", "blog.example.org"), failedSource("rustnews", "Rust News", "news.example.net")] });
};
const askWhich = (chat: FakeChat) => { const update = chat.says("find the official link for the Rust feed"); update.message!.reply_to_message = { message_id: 20 } as never; return [update]; };

test("a source choice asked before a restart takes its answer after it, for the source named and no other", async () => {
  const dir = folder();
  const l = library();
  const searched: string[] = [];
  const first = await life(dir, l, { updates: askWhich, seed: seedSources, searched });
  assert.match(first.chat.texts.at(-1)!, /Which one do you mean\?/);
  assert.deepEqual(searched, []);
  first.store.close();

  const answered = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 200, updates: typed("the news one"), seed: seedSources, searched });
  assert.ok((searched as string[]).length > 0 && (searched as string[]).every((query) => query.startsWith("example.net official feed")), `every search was for the news site: ${searched.join("; ")}`);
  answered.store.close();
});

test("a source choice saved before a restart starts no search once search is off or a paid trial has begun", async () => {
  for (const env of [{ TUBER_SEARCH: "" }, { TUBER_TRIAL: "on" }]) {
    const dir = folder();
    const l = library();
    (await life(dir, l, { updates: askWhich, seed: seedSources })).store.close();
    const searched: string[] = [];
    const answered = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 200, updates: typed("the news one"), seed: seedSources, searched, env });
    assert.deepEqual(searched, [], JSON.stringify(env));
    answered.store.close();
  }
});

test("a source choice whose prompt Telegram refused cannot be answered", async () => {
  const dir = folder();
  const l = library();
  const searched: string[] = [];
  (await life(dir, l, { updates: askWhich, seed: seedSources, refuse: true })).store.close();
  const answered = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 200, updates: typed("the news one"), seed: seedSources, searched });
  assert.deepEqual(searched, []);
  answered.store.close();
});

test("a briefing choice asked before a restart takes its answer after it", async () => {
  const dir = folder();
  const l = library();
  const seed = (store: Ledger, scope: string) => {
    if (store.snapshots(OWNER, scope, "2026-01-01T00:00:00Z").length > 0) return;
    for (const [id, name, title] of [[90, "rustblog", "Rust blog"], [91, "langnews", "Language news"]] as const) {
      store.addSnapshot({ chatId: OWNER, messageId: id, provider: scope, name, title, kind: "briefing", sentAt: "2026-12-23T12:00:00.000Z", claims: [{ text: `${title} claim.`, from: ["Feed"] }], sources: [] });
    }
  };
  const first = await life(dir, l, { updates: typed("what was in that digest?"), seed });
  assert.match(first.chat.texts.at(-1)!, /Which briefing do you mean\?/);
  assert.equal(first.prompts.length, 0);
  first.store.close();

  const answered = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 200, updates: typed("the Rust one"), seed });
  assert.ok(answered.prompts.some((prompt) => prompt.includes("Briefing \\\"Rust blog\\\"") && !prompt.includes("Briefing \\\"Language news\\\"")), "the chat read the briefing that was named");
  answered.store.close();
});

test("a replay of the update that asked a question Telegram accepted keeps that question, its ref and its deadline", async () => {
  const dir = folder();
  const l = library();
  let ask: TelegramUpdate | undefined;
  const first = await life(dir, l, { updates: (chat) => [(ask = chat.says("/delete rd_essay"))] });
  const before = first.store.question("delete", deleteScope(dir))!;
  assert.notEqual(before.message, undefined);
  // The question was sent and noted; the last process died before the asking update was removed.
  // The cursor is already past it, so the saved copy is written as the intake wrote it, not through the cursor's check.
  first.store.database.prepare("INSERT INTO pending_updates (bot, update_id, body) VALUES (?, ?, ?)").run("7001", ask!.update_id, JSON.stringify(ask));
  assert.notEqual(first.store.database.prepare("SELECT asked_by FROM questions").get()!.asked_by, null, "the question knows which update asked it");
  first.store.close();

  const replayed = await life(dir, l, { at: T0 + MIN, firstMessage: 300 });
  const after = replayed.store.question("delete", deleteScope(dir))!;
  assert.equal(after.ref, before.ref);
  assert.equal(after.expires, before.expires);
  assert.equal(after.message, before.message);
  assert.equal(after.details === "{}", false, "the asking update did not take its own question");
  assert.equal(after.claimedBy, undefined);
  assert.equal(replayed.chat.texts.filter((text) => /^Delete /.test(text)).length, 1, "the question is asked again as a reply, and it is the same question");
  replayed.store.close();

  // And the yes typed to the first question still deletes.
  const yes = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 400, updates: typed("yes") });
  assert.deepEqual(l.deleted, ["rd_essay"]);
  yes.store.close();
});

test("a failing question write is a storage error: the process is told to end and the update stays saved, not answered", async () => {
  const dir = folder();
  const l = library();
  const fatal: Error[] = [];
  const run = await life(dir, l, { updates: typed("/delete rd_essay"), fatal: (err) => fatal.push(err), breakStore: (store) => { store.askQuestion = () => { throw new Error("disk full"); }; } });
  assert.ok(fatal.length > 0 && /disk full/.test(fatal[0]!.message));
  assert.equal(run.chat.texts.some((text) => /That failed/.test(text)), false);
  assert.equal(run.store.pendingUpdates("7001").length, 1);
  run.store.close();
});

test("plan check 6: a declined routine proposal's words are in neither of the kernel's files, while open or closed, nor in a question row afterwards", async () => {
  const dir = folder();
  const l = library();
  const marker = "zebra-marker-4c1f7a90";
  const kernelFiles = () => readdirSync(dir).filter((name) => name.startsWith("session.sqlite"));
  const holding = () => kernelFiles().filter((name) => readFileSync(join(dir, name)).includes(marker));
  const first = await life(dir, l, { updates: typed("change the prompt of rust"), call: ["propose_routine_change", { action: "set_prompt", name: "rust", prompt: `Tell me about ${marker}` }] });
  assert.match(first.chat.texts[0]!, new RegExp(marker));
  assert.equal(first.store.questions().length, 1);
  first.store.close();
  assert.deepEqual(holding(), []);

  let open: string[] = [];
  const declined = await life(dir, l, { at: T0 + MIN, firstMessage: 200, updates: typed("no"), atSend: () => { open = [...kernelFiles(), ...holding().map((name) => `holds ${name}`)]; } });
  assert.match(declined.chat.texts[0]!, /Left as it was/);
  // The write-ahead file is present while the kernel is open, and it is among the files read.
  assert.ok(open.some((name) => name === "session.sqlite-wal"), `the kernel's write-ahead file was read: ${open.join(", ")}`);
  assert.deepEqual(open.filter((name) => name.startsWith("holds")), []);
  assert.equal(declined.store.questions().length, 0);
  assert.equal(JSON.stringify(declined.store.database.prepare("SELECT * FROM questions").all()).includes(marker), false);
  assert.equal(rust(declined.store).prompt.includes(marker), false);
  declined.store.close();
  assert.deepEqual(holding(), []);
});

test("a question's task wakes at its absolute deadline unanswered and the host is told; an answered one is not", async () => {
  const dir = folder();
  const expired: string[] = [];
  const host: KernelHost = { pending: () => false, begin: () => "run", run: async () => true, giveUp: async () => true, uncertain: async () => true, done: () => {}, expired: (kind, ref) => { expired.push(`${kind}:${ref}`); } };
  const kernel = await Kernel.open(dir, host);
  await kernel.resume();
  await kernel.question("delete", "late", Date.now() + 150);
  await kernel.question("delete", "answered", Date.now() + 150);
  await kernel.settle("answered", "yes");
  const end = Date.now() + 10_000;
  while (expired.length === 0 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 25));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(expired, ["delete:late"]);
  assert.equal((await kernel.liveQuestions()).size, 0);
  await kernel.close();
});
