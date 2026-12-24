import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, appendFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DeleteGate } from "../src/gate.js";
import { ChangeGate } from "../src/briefings/gate.js";
import { ReadingLiteClient } from "../src/readinglite.js";
import { Kernel, type KernelHost } from "../src/kernel/kernel.js";
import { Ledger } from "../src/ledger.js";
import { FakeChat, Library, OWNER } from "./fakes.js";
import { questionScope } from "../src/questions.js";
import type { TelegramUpdate } from "../src/telegram.js";
import { T0, MIN, folder, configFor, life, library, typed, deleteScope, botScope } from "./question-life.js";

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

// A yes cut off by a real SIGKILL at each boundary of its effect: before the effect's mark is written, and after the effect itself began. A child
// process (test/question-child.ts) answers yes over a disposable folder and kills itself there; a new bot then opens what the kill left.
const rust = (store: Ledger) => store.briefings().find((def) => def.name === "rust")!;
const revisionOf = (store: Ledger) => (JSON.parse(String(store.database.prepare("SELECT definition FROM briefings WHERE name = 'rust'").get()!.definition)) as { rev: string }).rev;

async function cut(kind: "delete" | "change" | "run", point: "before-mark" | "after-effect" | "after-start" | "after-read") {
  const dir = folder();
  const l = library();
  const seed = (store: Ledger) => {
    if (kind === "run") store.saveBriefing({ ...rust(store), sources: point === "after-read" ? [{ id: "f", label: "Feed", kind: "feed" as const, url: "https://feeds.example.org/rust.xml", official: true }] : [] });
  };
  const asking =
    kind === "delete"
      ? { updates: typed("/delete rd_essay") }
      : kind === "change"
        ? { updates: typed("move Rust to 8am"), call: ["propose_routine_change", { action: "set_time", name: "rust", time: "8am" }] as [string, object] }
        : { updates: typed("send me the rust briefing"), call: ["run_routine", { name: "rust" }] as [string, object], seed };
  (await life(dir, l, asking)).store.close();

  const label = kind === "delete" ? "a deletion" : kind === "change" ? "a routine change" : "a routine run";
  const at = point === "before-mark" ? { label, when: "before" } : point === "after-start" ? "run-start" : point === "after-read" ? "source-read" : kind === "delete" ? "delete-effect" : kind === "change" ? "change-effect" : { label, when: "after" };
  const child = spawn(process.execPath, [join(import.meta.dirname, "question-child.js"), JSON.stringify({ dir, at, run: kind === "run", source: point === "after-read" })], { stdio: ["ignore", "ignore", "inherit"] });
  const signal = await new Promise<string | null>((resolve) => child.on("exit", (_code, sig) => resolve(sig)));
  assert.equal(signal, "SIGKILL", "the child was killed at the boundary, not ended on its own");

  const left = Ledger.open(dir);
  const before = { time: rust(left).time, rev: revisionOf(left), details: left.questions().map((row) => row.details) };
  left.close();
  const effects = existsSync(join(dir, "effects.log")) ? readFileSync(join(dir, "effects.log"), "utf8").trim().split("\n") : [];
  const fetched: string[] = [];
  const after = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 300, onFetch: (url) => fetched.push(url), ...(kind === "run" ? { seed } : {}) });
  return { after, l, before, effects, fetched };
}

for (const kind of ["delete", "change", "run"] as const) {
  test(`plan check 1 and 5: a ${kind} yes killed before its effect was marked is carried out once when the bot reopens`, async () => {
    const { after, l, before, effects } = await cut(kind, "before-mark");
    assert.deepEqual(effects, []);
    if (kind === "delete") {
      assert.match(after.chat.texts[0]!, /^Deleted /);
      assert.deepEqual(l.deleted, ["rd_essay"]);
    } else if (kind === "change") {
      assert.equal(before.time, "07:00");
      assert.match(after.chat.texts[0]!, /now Wed 8:00 am ET/);
      assert.equal(rust(after.store).time, "08:00");
      assert.notEqual(revisionOf(after.store), before.rev);
    } else {
      assert.equal(after.model.plain, 1);
      assert.ok(after.chat.texts.some((text) => /Stretch your legs/.test(text)));
    }
    after.store.close();
  });

  test(`plan check 1 and 5: a ${kind} yes killed after its effect began is not run again, and the owner is told the result is unknown`, async () => {
    const { after, l, before, effects } = await cut(kind, "after-effect");
    assert.match(after.chat.texts[0]!, new RegExp(`interrupted ${kind === "delete" ? "a deletion" : kind === "change" ? "a routine change" : "a routine run"}`));
    assert.equal(after.model.plain, 0, "no routine ran after the reopen");
    assert.deepEqual(l.deleted, [], "nothing was deleted by the reopened bot");
    assert.deepEqual(effects, kind === "delete" ? ["delete rd_essay"] : kind === "change" ? ["change saved"] : []);
    assert.equal(rust(after.store).time, kind === "change" ? "08:00" : "07:00");
    if (kind !== "run") assert.equal(revisionOf(after.store), before.rev, "the reopened bot saved no further revision");
    after.store.close();
  });
}

test("plan check 5: a run of a routine with a saved source, killed at its first read of that source, left no words in its question, and the reopened bot reads nothing", async () => {
  const { after, before, effects, fetched } = await cut("run", "after-read");
  assert.deepEqual(effects, ["source read"], "the killed process had begun reading the source");
  assert.deepEqual(before.details, ["{}"], "the claimed question's words were gone when the first read happened");
  assert.match(after.chat.texts[0]!, /interrupted a routine run/);
  assert.deepEqual(fetched, [], "the reopened process did not read the source again");
  after.store.close();
});

test("plan check 5: a run killed right after its start was marked, before any read, is told uncertain and its question's words are gone", async () => {
  const { after, before } = await cut("run", "after-effect");
  assert.deepEqual(before.details, ["{}"], "the mark and the scrub were one write");
  assert.match(after.chat.texts[0]!, /interrupted a routine run/);
  after.store.close();
});

test("plan check 5: a run killed after the routine's run began is not run again, its question's words were gone by then, and exactly one start happened", async () => {
  const { after, before, effects } = await cut("run", "after-start");
  assert.deepEqual(effects, ["run started"], "one start in the killed process");
  assert.deepEqual(before.details, ["{}"], "the question's words were gone by the time the run's model call began");
  assert.match(after.chat.texts[0]!, /interrupted a routine run/);
  assert.equal(after.model.plain, 0, "no second start in the reopened process");
  after.store.close();
});

test("a link sent while the briefing choice waits closes it, so the next typed answer is an ordinary message", async () => {
  const dir = folder();
  const l = library();
  const seed = (store: Ledger, scope: string) => {
    if (store.snapshots(OWNER, scope, "2000-01-01T00:00:00Z").length > 0) return;
    for (const [id, name, title] of [[90, "rustblog", "Rust blog"], [91, "langnews", "Language news"]] as const) {
      store.addSnapshot({ chatId: OWNER, messageId: id, provider: scope, name, title, kind: "briefing", sentAt: "2026-12-23T12:00:00.000Z", claims: [{ text: `${title} claim.`, from: ["Feed"] }], sources: [] });
    }
  };
  (await life(dir, l, { updates: typed("what was in that digest?"), seed })).store.close();
  const after = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 200, seed, updates: (chat) => [chat.says("https://example.com/post"), chat.says("the Rust one")] });
  assert.equal(after.prompts.some((prompt) => prompt.includes("what was in that digest")), false, "the answer did not settle the question the link closed");
  assert.deepEqual(after.store.questions(), []);
  after.store.close();
});

test("a failed-reading sweep is marked as started only after the open delete question was closed", async () => {
  const dir = folder();
  const l = library();
  (await life(dir, l, { updates: typed("/delete rd_essay") })).store.close();
  const atMark: number[] = [];
  const after = await life(dir, l, {
    at: T0 + MIN,
    firstMessage: 200,
    updates: typed("sweep failed"),
    breakStore: (store) => {
      const mark = store.markEffect.bind(store);
      store.markEffect = (bot, update, label) => {
        atMark.push(store.questions().length);
        mark(bot, update, label);
      };
    },
  });
  assert.deepEqual(atMark, [0], "no question was open when the sweep was marked");
  assert.deepEqual(l.deleted, []);
  after.store.close();
});

test("a link whose fetch and reply finish before its queued close keeps its update saved until the close is done", async () => {
  const dir = folder();
  const l = library();
  (await life(dir, l, { updates: typed("/delete rd_essay") })).store.close();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  let link: TelegramUpdate | undefined;
  let kept: boolean | undefined;
  const after = await life(dir, l, {
    at: T0 + MIN,
    firstMessage: 200,
    hold,
    updates: (chat) => [chat.says("what is a kernel?"), (link = chat.says("https://example.com/post"))],
    afterSend: async (store) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      kept = store.pendingUpdate("7001", link!.update_id) !== undefined;
      release();
    },
  });
  assert.equal(kept, true, "the link's update was still saved while the close waited behind the first message");
  assert.equal(after.store.pendingUpdate("7001", link!.update_id), undefined, "and was removed once the close had finished");
  assert.deepEqual(after.store.questions(), []);
  after.store.close();
});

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
  assert.deepEqual(replayed.chat.texts, [], "the replay shows nothing, so the question stays the one that was shown");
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

test("a deletion question belongs to the library it was shown for, though another sign-in reaches the same address", async () => {
  const store = Ledger.open(folder());
  const a = Object.assign(library(), { libraryId: () => "library-of-token-a" });
  const b = Object.assign(library(), { libraryId: () => "library-of-token-b" });
  const gateA = new DeleteGate(a, store, "https://library.example");
  const gateB = new DeleteGate(b, store, "https://library.example");
  await gateA.ask("rd_essay", true);
  gateA.asked(10);
  assert.equal(await gateB.answer("yes", 11, true), null);
  assert.deepEqual([...a.deleted, ...b.deleted], []);
  assert.match((await gateA.answer("yes", 12, true))!, /^Deleted /);
  assert.deepEqual(a.deleted, ["rd_essay"]);
  store.close();
});

test("a reading-lite client names its library by the address and sign-in together, without holding the sign-in in the name", () => {
  const one = new ReadingLiteClient("https://library.example", "rl_secret_one").libraryId();
  assert.notEqual(one, new ReadingLiteClient("https://library.example", "rl_secret_two").libraryId());
  assert.notEqual(one, new ReadingLiteClient("https://other.example", "rl_secret_one").libraryId());
  assert.equal(one, new ReadingLiteClient("https://library.example", "rl_secret_one").libraryId());
  assert.equal(one.includes("rl_secret_one"), false);
});

test("a yes at the exact moment the ten minutes end is too late, and one a millisecond before it is not", async () => {
  const store = Ledger.open(folder());
  let now = T0;
  const l = library();
  const gate = new DeleteGate(l, store, "https://library.example", () => now);
  await gate.ask("rd_essay", true);
  gate.asked(10);
  now = T0 + 10 * MIN;
  assert.equal(await gate.answer("yes", 11, true), "Nothing was deleted: the question expired. Ask again.");
  assert.deepEqual(l.deleted, []);

  now = T0 + 20 * MIN;
  await gate.ask("rd_essay", true);
  gate.asked(20);
  now = T0 + 30 * MIN - 1;
  assert.match((await gate.answer("yes", 21, true))!, /^Deleted /);

  const changes = new ChangeGate(store, () => now);
  changes.execute = async () => "done";
  now = T0;
  await changes.ask("Q", [], { kind: "run", name: "rust" });
  changes.asked(30);
  now = T0 + 10 * MIN;
  assert.equal(await changes.answer("yes", 31, true), "Nothing changed: the question expired. Ask again.");
  store.close();
});

test("a replay of an update whose routine question Telegram accepted shows nothing new, so the yes does what the question said", async () => {
  const dir = folder();
  const l = library();
  let ask: TelegramUpdate | undefined;
  const first = await life(dir, l, { updates: (chat) => [(ask = chat.says("move Rust to 8am"))], call: ["propose_routine_change", { action: "set_time", name: "rust", time: "8am" }] });
  assert.match(first.chat.texts[0]!, /8:00 am/);
  first.store.database.prepare("INSERT INTO pending_updates (bot, update_id, body) VALUES (?, ?, ?)").run("7001", ask!.update_id, JSON.stringify(ask));
  first.store.close();

  // The model would now propose another time; the replay must neither ask it nor send it.
  const replayed = await life(dir, l, { at: T0 + MIN, firstMessage: 300, call: ["propose_routine_change", { action: "set_time", name: "rust", time: "9am" }] });
  assert.deepEqual(replayed.chat.texts, []);
  assert.equal(replayed.prompts.length, 0);
  replayed.store.close();

  const yes = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 400, updates: typed("yes") });
  assert.equal(rust(yes.store).time, "08:00");
  yes.store.close();
});

test("a question one bot's update asked is not found for another bot's update of the same number", () => {
  const store = Ledger.open(folder());
  store.askQuestion({ kind: "delete", scope: "7001:42:lib", ref: "delete:x", details: "{}", expires: T0 + 10 * MIN, askedBy: 11 });
  assert.equal(store.askedAndShown("7001", 11), false, "not shown until Telegram accepted it");
  store.setQuestionMessage("delete", "7001:42:lib", 5);
  assert.equal(store.askedAndShown("7001", 11), true);
  assert.equal(store.askedAndShown("7002", 11), false);
  assert.equal(store.askedAndShown("7001", undefined), false);
  store.close();
});

test("a replay of a /delete whose question Telegram accepted shows no second prompt", async () => {
  const dir = folder();
  const l = library();
  let ask: TelegramUpdate | undefined;
  const first = await life(dir, l, { updates: (chat) => [(ask = chat.says("/delete rd_essay"))] });
  first.store.database.prepare("INSERT INTO pending_updates (bot, update_id, body) VALUES (?, ?, ?)").run("7001", ask!.update_id, JSON.stringify(ask));
  first.store.close();
  const replayed = await life(dir, l, { at: T0 + MIN, firstMessage: 300 });
  assert.deepEqual(replayed.chat.texts, []);
  replayed.store.close();
});

test("a bot reopened for a different owner is not answered by that owner's yes, and the first owner's question still takes theirs", async () => {
  const dir = folder();
  const l = library();
  (await life(dir, l, { updates: typed("/delete rd_essay") })).store.close();
  const NEW_OWNER = OWNER + 7;
  const other = await life(dir, l, { at: T0 + MIN, firstMessage: 200, owner: NEW_OWNER, updates: (chat) => [chat.says("yes", NEW_OWNER)] });
  assert.deepEqual(l.deleted, []);
  assert.equal(other.chat.texts.some((text) => /^Deleted /.test(text)), false);
  const held = other.store.question("delete", deleteScope(dir))!;
  assert.equal(held.details === "{}", false, "the question is still the first owner's, unclaimed and unread");
  assert.equal(held.claimedBy, undefined);
  other.store.close();

  const first = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 300, updates: typed("yes") });
  assert.match(first.chat.texts[0]!, /^Deleted /);
  assert.deepEqual(l.deleted, ["rd_essay"]);
  first.store.close();
});

test("a saved update that is not the owner's, left with a claim on a question, is dropped with its claim when the bot starts", async () => {
  const dir = folder();
  const l = library();
  (await life(dir, l, { updates: typed("/delete rd_essay") })).store.close();
  const store = Ledger.open(dir);
  const stranger = new FakeChat();
  stranger.messageId = 200;
  const update = stranger.says("yes");
  update.message!.from = { id: OWNER + 1, is_bot: false };
  store.admitUpdate("7001", "telegram_offset:7001", update.update_id, JSON.stringify(update));
  assert.ok(store.claimQuestion("delete", deleteScope(dir), update.update_id));
  store.close();

  const after = await life(dir, l, { at: T0 + MIN, firstMessage: 300 });
  assert.equal(after.store.pendingUpdate("7001", update.update_id), undefined);
  assert.deepEqual(after.store.questions(), [], "the claim did not outlive its update");
  assert.deepEqual(l.deleted, []);
  after.store.close();
});

test("a briefing that is older than seven days when the choice is answered is not picked by the answer", async () => {
  const dir = folder();
  const l = library();
  const seed = (store: Ledger, scope: string) => {
    if (store.snapshots(OWNER, scope, "2000-01-01T00:00:00Z").length > 0) return;
    for (const [id, name, title] of [[90, "rustblog", "Rust blog"], [91, "langnews", "Language news"]] as const) {
      store.addSnapshot({ chatId: OWNER, messageId: id, provider: scope, name, title, kind: "briefing", sentAt: "2026-12-23T12:00:00.000Z", claims: [{ text: "pelican-claim-text.", from: ["Feed"] }], sources: [] });
    }
  };
  (await life(dir, l, { updates: typed("what was in that digest?"), seed })).store.close();
  // The ledger still holds them (pruning runs on a timer) though they are now past the seven days chat may read.
  const aged = (store: Ledger) => store.database.prepare("UPDATE briefing_snapshots SET sent_at = '2026-12-10T12:00:00.000Z'").run();
  const answered = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 200, updates: typed("the Rust one"), seed: aged });
  assert.equal(answered.prompts.some((prompt) => prompt.includes("Briefing \\\"Rust blog\\\"")), false);
  answered.store.close();
});

test("a briefing choice answered by a forwarded message is not taken as the answer, and the owner's own typing is", async () => {
  const seed = (store: Ledger, scope: string) => {
    if (store.snapshots(OWNER, scope, "2000-01-01T00:00:00Z").length > 0) return;
    for (const [id, name, title] of [[90, "rustblog", "Rust blog"], [91, "langnews", "Language news"]] as const) {
      store.addSnapshot({ chatId: OWNER, messageId: id, provider: scope, name, title, kind: "briefing", sentAt: "2026-12-23T12:00:00.000Z", claims: [{ text: `${title} claim.`, from: ["Feed"] }], sources: [] });
    }
  };
  const asked = async (answer: (chat: FakeChat) => TelegramUpdate[]) => {
    const dir = folder();
    const l = library();
    (await life(dir, l, { updates: typed("what was in that digest?"), seed })).store.close();
    return life(dir, l, { at: T0 + 2 * MIN, firstMessage: 200, updates: answer, seed });
  };
  const own = await asked(typed("the Rust one"));
  assert.ok(own.prompts.some((prompt) => prompt.includes("what was in that digest")), "the typed answer settles the question that was put");
  own.store.close();
  const forwarded = await asked((chat) => { const update = chat.says("the Rust one"); update.message!.forward_origin = { type: "user" } as never; return [update]; });
  assert.equal(forwarded.prompts.some((prompt) => prompt.includes("what was in that digest")), false, "a forwarded message does not settle it");
  forwarded.store.close();
});

test("a briefing choice keeps only the briefings it offered, and a briefing the ledger pruned meanwhile is not brought back by the answer", async () => {
  const dir = folder();
  const l = library();
  const seed = (store: Ledger, scope: string) => {
    if (store.snapshots(OWNER, scope, "2026-01-01T00:00:00Z").length > 0) return;
    for (const [id, name, title] of [[90, "rustblog", "Rust blog"], [91, "langnews", "Language news"]] as const) {
      store.addSnapshot({ chatId: OWNER, messageId: id, provider: scope, name, title, kind: "briefing", sentAt: "2026-12-23T12:00:00.000Z", claims: [{ text: "pelican-claim-text.", from: ["Feed"] }], sources: [] });
    }
  };
  const first = await life(dir, l, { updates: typed("what was in that digest?"), seed });
  assert.match(first.chat.texts.at(-1)!, /Which briefing do you mean\?/);
  const row = first.store.questions().find((question) => question.kind === "briefing")!;
  assert.equal(row.details.includes("pelican-claim-text"), false, "the row holds no briefing text");
  assert.deepEqual((JSON.parse(row.details) as { offered: number[] }).offered.sort(), [90, 91]);
  first.store.close();

  const pruned = await life(dir, l, { at: T0 + 2 * MIN, firstMessage: 200, updates: typed("the Rust one"), seed: (store) => store.pruneSnapshots(Date.parse("2027-06-01")) });
  assert.equal(pruned.prompts.some((prompt) => prompt.includes("Briefing \\\"Rust blog\\\"")), false);
  pruned.store.close();
});

test("plan check 6: a declined routine proposal's words are in neither kernel file while open or closed, and in no file of the state folder after both databases close", async () => {
  const dir = folder();
  const l = library();
  const marker = "zebra-marker-4c1f7a90";
  const kernelFiles = () => readdirSync(dir).filter((name) => name.startsWith("session.sqlite"));
  // Every file of the state folder, the tool route's run files included: both databases and their write-ahead, shared-memory and journal files, as bytes.
  const files = (sub = ""): string[] => readdirSync(join(dir, sub), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(sub, entry.name)) : [join(sub, entry.name)]));
  const holding = (names: string[] = files()) => names.filter((name) => readFileSync(join(dir, name)).includes(marker));
  const first = await life(dir, l, { updates: typed("change the prompt of rust"), call: ["propose_routine_change", { action: "set_prompt", name: "rust", prompt: `Tell me about ${marker}` }] });
  assert.match(first.chat.texts[0]!, new RegExp(marker));
  assert.equal(first.store.questions().length, 1);
  first.store.close();
  assert.deepEqual(holding(kernelFiles()), [], "the kernel never held the question's words");
  assert.deepEqual(holding(), ["ledger.sqlite"], "while the question is open, only the ledger holds its words");

  let open: string[] = [];
  const declined = await life(dir, l, { at: T0 + MIN, firstMessage: 200, updates: typed("no"), atSend: () => { open = [...kernelFiles(), ...readdirSync(dir).filter((name) => name.endsWith("-wal") && !name.startsWith("session")).map((name) => `ledger ${name}`), ...holding(kernelFiles()).map((name) => `holds ${name}`)]; } });
  assert.match(declined.chat.texts[0]!, /Left as it was/);
  // The write-ahead file is present while the kernel is open, and it is among the files read.
  assert.ok(open.some((name) => name === "session.sqlite-wal"), `the kernel's write-ahead file was read: ${open.join(", ")}`);
  assert.deepEqual(open.filter((name) => name.startsWith("holds")), []);
  assert.ok(readdirSync(dir).some((name) => name.endsWith("-wal") && !name.startsWith("session")), "the ledger's write-ahead file is present while it is open (found here, not read; its bytes are read only if it survives the close)");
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
