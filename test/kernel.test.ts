import assert from "node:assert/strict";
import net from "node:net";
import dns from "node:dns";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { StandInModel } from "./models.js";
import { Bot } from "../src/bot.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { Kernel, refused, KERNEL_VERSION, type KernelHost, type Ref } from "../src/kernel/kernel.js";
import { Ledger } from "../src/ledger.js";
import { checkKey, suiteVersion } from "../src/model/checks.js";
import { parseSpec } from "../src/model/providers.js";
import { kernelLine, statusReport } from "../src/status.js";
import { loadConfig } from "../src/config.js";
import { FakeChat, Library, OWNER } from "./fakes.js";
import { Trace, withTrace } from "../src/receipt.js";
import { says, calls } from "./models.js";

// Intent: the captain's ask in TUBE-139's approved plan, part durable-intake: "a message Telegram delivered is answered once even when the
// bot is killed between its arrival and its reply". Each test names its numbered check from that plan.

// A host that has nothing to do, with the parts a test cares about replaced.
const quiet = (over: Partial<KernelHost> = {}): KernelHost => ({ pending: () => false, begin: () => "run", run: async () => true, giveUp: async () => true, uncertain: async () => true, done: () => {}, ...over });
const ref = (id: number): Ref => ({ key: `telegram:1:${id}`, id });

const CHILD = join(import.meta.dirname, "kernel-child.js");
const folder = () => mkdtempSync(join(tmpdir(), "tuber-kernel-"));
const lines = (dir: string, name: string): string[] => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean) : []);

async function until(check: () => boolean, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// A test that fails while a process still runs must not leave it behind.
const started = new Set<ChildProcess>();
const readiness = new WeakMap<ChildProcess, Promise<void>>();
const ready = (child: ChildProcess) => readiness.get(child)!;

// The ledger of a state folder a child is using, read from outside; the rows an update left in it show how far the child got.
const savedRows = (dir: string): number => {
  const store = Ledger.open(dir);
  try {
    return store.pendingUpdates("7001").length;
  } finally {
    store.close();
  }
};
after(() => {
  for (const child of started) child.kill("SIGKILL");
});

function start(dir: string, mode: "hang" | "answer" | "stuck" | "die-at-intake"): ChildProcess {
  const child = spawn(process.execPath, [CHILD, dir, mode], { stdio: ["ignore", "pipe", "inherit"] });
  started.add(child);
  // The child says "ready" once its kernel is open, its saved updates resumed and it has first asked Telegram for more.
  let said = "";
  readiness.set(child, new Promise<void>((resolve) => child.stdout!.on("data", (chunk) => { said += String(chunk); if (said.includes("ready")) resolve(); })));
  child.once("error", (err) => assert.fail(String(err)));
  return child;
}

const exited = (child: ChildProcess) => new Promise<void>((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once("exit", () => resolve())));

async function kill(child: ChildProcess): Promise<void> {
  child.kill("SIGKILL");
  await exited(child);
}

// Lets the process end as the service does when stopped.
async function stopCleanly(child: ChildProcess): Promise<void> {
  child.kill("SIGTERM");
  await exited(child);
  assert.equal(child.exitCode, 0, "the child ended by itself, having finished what it was running");
}

function deliver(dir: string, texts: string[]): void {
  const chat = new FakeChat();
  writeFileSync(join(dir, "updates.json"), JSON.stringify(texts.map((text) => chat.says(text))));
}

test("plan check 1: an update whose process was killed before its reply is answered once after the restart, and not again after another", async () => {
  const dir = folder();
  deliver(dir, ["msg-1 hello"]);
  const first = start(dir, "hang");
  await until(() => lines(dir, "calls.log").length === 1, "the first model call");
  await kill(first);
  assert.deepEqual(lines(dir, "sent.log"), []);

  const second = start(dir, "answer");
  await until(() => lines(dir, "sent.log").length === 1, "the answer");
  assert.match(lines(dir, "sent.log")[0]!, /ok:msg-1/);
  await stopCleanly(second);

  const third = start(dir, "answer");
  await ready(third);
  await stopCleanly(third);
  assert.equal(lines(dir, "sent.log").length, 1);
});

test("plan check 3: a model turn cut off twice sends the owner one line and makes no third call", async () => {
  const dir = folder();
  deliver(dir, ["msg-1 hello"]);
  const first = start(dir, "hang");
  await until(() => lines(dir, "calls.log").length === 1, "the first model call");
  await kill(first);
  const second = start(dir, "hang");
  await until(() => lines(dir, "calls.log").length === 2, "the second model call");
  await kill(second);

  const third = start(dir, "answer");
  await until(() => lines(dir, "sent.log").length === 1, "the one line");
  await stopCleanly(third);

  assert.match(lines(dir, "sent.log")[0]!, /cut off my answer to your last message twice/);
  assert.equal(lines(dir, "calls.log").length, 2);

  const fourth = start(dir, "answer");
  await ready(fourth);
  await stopCleanly(fourth);
  assert.equal(lines(dir, "sent.log").length, 1);
  assert.equal(lines(dir, "calls.log").length, 2);
});

// Intent: the captain's choice on the review's finding repeat-nonrepeatable-effect: "Avoid repeats and tell me when the result is uncertain".
for (const [text, what] of [["sweep failed", "the sweep of failed readings"]] as const) {
  test(`${text} cut off by a kill is not run again; the owner is told the result is unknown`, async () => {
    const dir = folder();
    deliver(dir, [text]);
    const first = start(dir, "hang");
    await until(() => lines(dir, "calls.log").length === 1, "the command's first call");
    await kill(first);

    const second = start(dir, "answer");
    await until(() => lines(dir, "sent.log").length === 1, "the one line");
    await stopCleanly(second);

    assert.match(lines(dir, "sent.log")[0]!, new RegExp(`interrupted ${what}, so I did not run it again and cannot tell whether it finished`));
    assert.equal(lines(dir, "calls.log").length, 1);

    const third = start(dir, "answer");
    await ready(third);
    await stopCleanly(third);
    assert.equal(lines(dir, "sent.log").length, 1);
    assert.equal(lines(dir, "calls.log").length, 1);
  });
}

test("/routine run cut off before its acknowledgement is not run again: no briefing, no model call, one line saying the result is unknown", async () => {
  const dir = folder();
  const store = Ledger.open(dir);
  const chat = new FakeChat();
  const update = chat.says("/routine run stretch");
  store.admitUpdate("7001", "telegram_offset:7001", update.update_id, JSON.stringify(update));
  // What the killed process left: the routine's run had begun, and nothing says it finished.
  assert.equal(store.effectMarked("7001", update.update_id), undefined);
  store.markEffect("7001", update.update_id, "a routine run");
  store.close();
  const seed = await Kernel.open(dir, quiet());
  await seed.admit({ key: `telegram:7001:${update.update_id}`, id: update.update_id });
  await seed.close();

  const { bot, chat: botChat, store: after, calls } = inProcess(dir, () => []);
  after.saveBriefing({ name: "stretch", title: "Stretch", days: [1, 2, 3, 4, 5, 6, 7], time: "07:00", enabled: true, prompt: "Remind me to stretch", scope: "Remind me to stretch", created: "2026-12-01", sources: [] });
  const stop = new AbortController();
  botChat.getUpdates = async (_o, signal) => {
    await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
    return [];
  };
  await bot.openKernel();
  const listening = bot.listen(stop.signal);
  await until(() => {
    const summary = JSON.parse(after.setting("kernel_summary") ?? "{}");
    return summary.resumed === 1 && summary.unfinished === 0;
  }, "the task to end");
  stop.abort();
  await listening;
  assert.equal(botChat.sent.length, 1);
  assert.match(botChat.sent[0]!.text, /interrupted a routine run, so I did not run it again and cannot tell whether it finished/);
  assert.equal(calls(), 0);
  assert.deepEqual(after.pendingUpdates("7001"), []);
  after.close();
});

test("plan check 1 (order): updates the killed process left are answered in arrival order", async () => {
  const dir = folder();
  deliver(dir, ["msg-1 a", "msg-2 b", "msg-3 c"]);
  const first = start(dir, "hang");
  await until(() => lines(dir, "calls.log").length >= 1, "the first model call");
  await kill(first);
  const second = start(dir, "answer");
  await until(() => lines(dir, "sent.log").length === 3, "three answers");
  await stopCleanly(second);
  assert.deepEqual(
    lines(dir, "sent.log").map((line) => /ok:(msg-\d)/.exec(line)?.[1]),
    ["msg-1", "msg-2", "msg-3"],
  );
});

// An in-process bot over a state folder, for the checks that need no killed process.
function inProcess(dir: string, updatesOf: (chat: FakeChat) => ReturnType<FakeChat["says"]>[][], answer = "pong", kernelOptions: { retryMs?: number; rotateBytes?: number } = {}, fatal: (err: Error) => void = (err) => assert.fail(String(err)), hold?: Promise<void>) {
  const settings = loadConfig({
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    TUBER_CLOUDFLARE_AI_TOKEN: "cf-gateway-test-000000",
    TUBER_TELEGRAM_TOKEN: "7001:test",
    TUBER_STATUS_DIR: dir,
    TUBER_STATE_DIR: dir,
  });
  const store = Ledger.open(dir);
  store.recordCheck("anthropic/claude-opus-5.5", checkKey(settings, parseSpec("anthropic/claude-opus-5.5")!), true, "2026-12-15T00:00:00Z");
  const library = new Library();
  const chat = new FakeChat();
  const batches = updatesOf(chat);
  chat.getUpdates = async (_offset, signal) => {
    const next = batches.shift();
    if (next) return next;
    await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
    return [];
  };
  let modelCalls = 0;
  const model = new StandInModel({
    reply: async () => {
      modelCalls++;
      await hold;
      return says(answer);
    },
  });
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate: new DeleteGate(library, store, settings.readingLiteUrl),
    ledger: store,
    ownerId: OWNER,
    modelFor: () => ({ model, reasoning: "low" as const }),
    kernelDir: dir,
    kernelOptions,
    fatal,
  });
  return { bot, chat, store, library, calls: () => modelCalls };
}

async function listenUntil(bot: Bot, chat: FakeChat, answers: number): Promise<void> {
  const stop = new AbortController();
  const send = chat.sendMessage.bind(chat);
  chat.sendMessage = async (chatId, text, options) => {
    const id = await send(chatId, text, options);
    if (chat.sent.length >= answers) setTimeout(() => stop.abort(), 100);
    return id;
  };
  await bot.openKernel();
  // A run that never answers ends here, so its test reports its own failure and not the runner's timeout.
  const guard = setTimeout(() => stop.abort(), 8_000);
  await bot.listen(stop.signal);
  clearTimeout(guard);
}

test("plan check 2: the same update number delivered twice is handled once", async () => {
  const dir = folder();
  const { bot, chat, store } = inProcess(dir, (c) => {
    const update = c.says("msg-1 hello");
    return [[update], [update]];
  });
  await listenUntil(bot, chat, 1);
  // Let the second delivery be read too.
  assert.equal(chat.sent.length, 1);
  assert.equal(store.pendingUpdates("7001").length, 0);
  store.close();
});

test("plan check 4: a message's words are in none of the kernel's files and no pending row once it is answered", async () => {
  const dir = folder();
  const marker = "zebra-marker-7f3a91c2";
  const { bot, chat, store } = inProcess(dir, (c) => [[c.says(`${marker} hello`)]]);
  await listenUntil(bot, chat, 1);
  assert.equal(store.pendingUpdates("7001").length, 0);
  const files = readdirSync(dir).filter((name) => name.startsWith("session.sqlite") || name.startsWith("kernel.lock"));
  assert.ok(files.includes("session.sqlite"));
  for (const name of files) assert.ok(!readFileSync(join(dir, name)).includes(marker), `${name} holds the message`);
  store.close();
});

test("plan check 5: a second bot on the same state folder exits before it opens the kernel's file", async () => {
  const dir = folder();
  const held = new DatabaseSync(join(dir, "kernel.lock"));
  held.exec("BEGIN EXCLUSIVE");
  const host = quiet();
  await assert.rejects(Kernel.open(dir, host), /another Tuber already holds the state folder/);
  assert.ok(!existsSync(join(dir, "session.sqlite")));
  held.exec("ROLLBACK");
  held.close();
  const opened = await Kernel.open(dir, host);
  await opened.close();
  assert.ok(existsSync(join(dir, "session.sqlite")));
});

test("plan check 5: a first kernel's lock refuses a second Kernel.open in the same folder while it is open", async () => {
  const dir = folder();
  const host = quiet();
  const first = await Kernel.open(dir, host);
  await assert.rejects(Kernel.open(dir, host), /another Tuber already holds the state folder/);
  await first.close();
});

test("plan check 6: a file the library refuses is set aside under a dated name, a fresh one starts and the bot listens", async () => {
  const dir = folder();
  writeFileSync(join(dir, "session.sqlite"), "this is not a database, and never was one");
  const { bot, chat, store } = inProcess(dir, (c) => [[c.says("msg-1 hello")]]);
  await listenUntil(bot, chat, 1);
  const aside = readdirSync(dir).filter((name) => /^session\.sqlite\.refused-\d{8}T\d{6}$/.test(name));
  assert.equal(aside.length, 1);
  assert.equal(readFileSync(join(dir, aside[0]!), "utf8"), "this is not a database, and never was one");
  assert.equal(chat.sent.length, 1);
  assert.match(kernelLine(store), /1 refused file set aside/);
  store.close();
});

test("plan check 8: the model check set's version is the one the pi client gave it (changed on purpose: the source finder and its check cases, and the digest routing, joined the set; the finder then also named a briefing's projects, packages, feeds, papers and searches)", () => {
  assert.equal(suiteVersion(), "d78d3d43fe2be091");
});

test("plan check 9: opening the kernel and running one task opens no connection and no listening socket", async () => {
  const dir = folder();
  const attempts: string[] = [];
  const real = { connect: net.Socket.prototype.connect, listen: net.Server.prototype.listen, lookup: dns.lookup, fetch: globalThis.fetch };
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    attempts.push("connect");
    return (real.connect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;
  net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
    attempts.push("listen");
    return (real.listen as (...a: unknown[]) => net.Server).apply(this, args);
  } as typeof net.Server.prototype.listen;
  dns.lookup = ((...args: unknown[]) => {
    attempts.push("lookup");
    return (real.lookup as (...a: unknown[]) => unknown)(...args);
  }) as typeof dns.lookup;
  globalThis.fetch = (async () => {
    attempts.push("fetch");
    throw new Error("no network");
  }) as typeof fetch;
  try {
    const ran: number[] = [];
    const pending = new Set([7]);
    const kernel = await Kernel.open(dir, quiet({ pending: (r) => pending.has(r.id), run: async (r) => (ran.push(r.id), true), done: (r) => void pending.delete(r.id) }));
    await kernel.admit(ref(7));
    await kernel.resume();
    await until(() => ran.length === 1 && pending.size === 0, "the task");
    await kernel.close();
    assert.deepEqual(attempts, []);
  } finally {
    net.Socket.prototype.connect = real.connect;
    net.Server.prototype.listen = real.listen;
    dns.lookup = real.lookup;
    globalThis.fetch = real.fetch;
  }
});

test("the status line shows the kernel's version once the bot has started it", async () => {
  const dir = folder();
  const { bot, chat, store } = inProcess(dir, (c) => [[c.says("msg-1 hello")]]);
  assert.equal(kernelLine(store), "kernel: pi durable not started");
  await listenUntil(bot, chat, 1);
  assert.match(kernelLine(store), new RegExp(`^kernel: pi durable ${KERNEL_VERSION.replace(/\./g, "\\.")}, started \\S+, 0 unfinished, 0 resumed at start, 0 cut off twice$`));
  store.close();
});


// Intent: the review of TUBE-139's durable-intake change; each test below names the finding whose repair it guards.

test("review: only a model turn that began is a cut-off, so an update waiting behind a hung one is answered, not given up", async () => {
  const dir = folder();
  deliver(dir, ["msg-1 first", "msg-2 second"]);
  const first = start(dir, "hang");
  await until(() => lines(dir, "calls.log").length === 1, "the first model call");
  await kill(first);
  const second = start(dir, "hang");
  await until(() => lines(dir, "calls.log").length === 2, "the second model call");
  await kill(second);

  const third = start(dir, "answer");
  await until(() => lines(dir, "sent.log").length === 2, "two lines");
  await stopCleanly(third);

  const sent = lines(dir, "sent.log");
  assert.ok(sent.some((line) => /cut off my answer to your last message twice/.test(line)));
  assert.ok(sent.some((line) => /ok:msg-2/.test(line)), "the update that never reached a model was answered");
  assert.equal(lines(dir, "calls.log").filter((line) => line === "call msg-1").length, 2, "the cut-off update made no third call");
});

test("review: what a killed process leaves holds no message words in session.sqlite or its write-ahead file, and the saved update keeps no quoted text", async () => {
  const dir = folder();
  const marker = "zebra-marker-5b21e0d9";
  const chat = new FakeChat();
  const update = chat.says(`msg-1 ${marker}`);
  update.message!.reply_to_message = { message_id: 3, text: "quoted-words-77c1" } as never;
  writeFileSync(join(dir, "updates.json"), JSON.stringify([update]));
  const child = start(dir, "hang");
  await until(() => lines(dir, "calls.log").length === 1, "the model call");
  await kill(child);

  assert.ok(existsSync(join(dir, "session.sqlite-wal")), "the write-ahead file is there to be searched");
  for (const name of readdirSync(dir).filter((n) => n.startsWith("session.sqlite") || n === "kernel.lock")) {
    assert.ok(!readFileSync(join(dir, name)).includes(marker), `${name} holds the message`);
  }
  const store = Ledger.open(dir);
  const row = JSON.parse(store.pendingUpdate("7001", update.update_id)!);
  assert.equal(row.message.reply_to_message.message_id, 3);
  assert.ok(!JSON.stringify(row).includes("quoted-words-77c1"));
  assert.ok(JSON.stringify(row).includes(marker));
  store.close();
});

test("review: a reply Telegram did not accept leaves the update recoverable, and it is answered when the send works", async () => {
  const dir = folder();
  const { bot, chat, store, calls } = inProcess(dir, (c) => [[c.says("msg-1 hello")]], "pong", { retryMs: 50 });
  // The answer and the "That failed" line that follows it are refused, and then the answer again twice: the owner has heard nothing, and three
  // tries in one process are not three restarts, so no cut-off line is sent.
  let refused = 4;
  const send = chat.sendMessage.bind(chat);
  chat.sendMessage = async (chatId, text, options) => {
    if (refused-- > 0) throw new Error("Telegram is down");
    return send(chatId, text, options);
  };
  await listenUntil(bot, chat, 1);
  assert.equal(chat.sent.length, 1);
  assert.match(chat.sent[0]!.text, /pong/);
  assert.deepEqual(store.pendingUpdates("7001"), []);
  // Only the reply is sent again: the model is not asked a second time.
  assert.equal(calls(), 1);
  store.close();
});

test("review: an error from a host callback is reported, leaves the task alive and does not hold the ones behind it", async () => {
  const dir = folder();
  const failures: string[] = [];
  const done: number[] = [];
  let calls = 0;
  const rows = new Set([3, 4]);
  const kernel = await Kernel.open(
    dir,
    quiet({
      pending: (r) => {
        if (r.id === 3 && calls++ === 0) throw new Error("ledger is locked");
        return rows.has(r.id);
      },
      run: async (r) => (done.push(r.id), true),
      done: (r) => void rows.delete(r.id),
    }),
    { retryMs: 50, onFailure: (err) => failures.push(err.message) },
  );
  await kernel.admit(ref(3));
  await kernel.admit(ref(4));
  await kernel.resume();
  await until(() => rows.size === 0, "both updates");
  await kernel.close();
  assert.deepEqual(failures, ["ledger is locked"]);
  assert.deepEqual(done.sort(), [3, 4]);
});

test("review: a stop while an update still waits its turn finishes at once and the update runs at the next start", async () => {
  const dir = folder();
  const rows = new Set([5]);
  const ran: number[] = [];
  const hostFor = () => quiet({ pending: (r) => rows.has(r.id), run: async (r) => (ran.push(r.id), true), done: (r) => void rows.delete(r.id) });
  const first = await Kernel.open(dir, hostFor());
  // Update 3 holds the head of the line and never starts, so update 5 waits for its turn.
  (first as unknown as { enqueue(r: Ref): void }).enqueue(ref(3));
  await first.admit(ref(5));
  await first.resume();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(ran, []);
  await Promise.race([first.close(), new Promise((_, reject) => setTimeout(() => reject(new Error("close hung on the ordering wait")), 5_000))]);

  const second = await Kernel.open(dir, hostFor());
  await second.resume();
  await until(() => ran.length === 1 && rows.size === 0, "the update at the next start");
  await second.close();
  assert.deepEqual(ran, [5]);
});

test("review: a task of another bot's token is left for that bot without a notice, and an update that is not the owner's private message is never replayed", async () => {
  const dir = folder();
  const store = Ledger.open(dir);
  const chat = new FakeChat();
  const foreign = chat.says("msg-1 from an earlier bot");
  store.admitUpdate("999", "telegram_offset:999", foreign.update_id, JSON.stringify(foreign));
  const stranger = chat.says("msg-2 from a stranger", 4242);
  store.admitUpdate("7001", "telegram_offset:7001", stranger.update_id, JSON.stringify(stranger));
  // Cut off twice already, so a replay would send a notice to the stranger's chat.
  store.database.prepare("UPDATE pending_updates SET cuts = 2").run();
  store.close();
  const seed = await Kernel.open(dir, quiet());
  await seed.admit({ key: `telegram:999:${foreign.update_id}`, id: foreign.update_id });
  await seed.admit({ key: `telegram:7001:${stranger.update_id}`, id: stranger.update_id });
  await seed.close();

  const { bot, chat: botChat, store: after } = inProcess(dir, () => []);
  const stop = new AbortController();
  botChat.getUpdates = async (_o, signal) => {
    await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
    return [];
  };
  await bot.openKernel();
  const listening = bot.listen(stop.signal);
  await until(() => {
    const summary = JSON.parse(after.setting("kernel_summary") ?? "{}");
    return summary.resumed === 2 && summary.unfinished === 0;
  }, "both tasks to end");
  stop.abort();
  await listening;
  assert.deepEqual(botChat.sent, []);
  // The other bot's row stays for that bot, if it returns.
  assert.equal(after.pendingUpdates("999").length, 1);
  assert.deepEqual(after.pendingUpdates("7001"), []);
  after.close();
});

test("review: a storage error while opening is not a refused file: nothing is set aside, and an earlier archive stays as it was", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root can read a file with no permissions");
  const dir = folder();
  writeFileSync(join(dir, "session.sqlite"), "locked away");
  chmodSync(join(dir, "session.sqlite"), 0);
  await assert.rejects(Kernel.open(dir, quiet()));
  chmodSync(join(dir, "session.sqlite"), 0o600);
  assert.deepEqual(readdirSync(dir).filter((n) => n.includes("refused")), []);
  assert.equal(readFileSync(join(dir, "session.sqlite"), "utf8"), "locked away");

  writeFileSync(join(dir, "session.sqlite"), "not a database");
  writeFileSync(join(dir, "session.sqlite.refused-20200101T000000"), "an older archive");
  const reopened = await Kernel.open(dir, quiet());
  await reopened.close();
  assert.equal(readFileSync(join(dir, "session.sqlite.refused-20200101T000000"), "utf8"), "an older archive");
  assert.equal(readdirSync(dir).filter((n) => n.startsWith("session.sqlite.refused-")).length, 2);
  assert.equal(readFileSync(join(dir, readdirSync(dir).find((n) => /^session\.sqlite\.refused-(?!20200101)/.test(n))!), "utf8"), "not a database");
});

test("review: an idle file past the size limit starts fresh at open, and one with unfinished work does not", async () => {
  const dir = folder();
  const rows = new Set([7]);
  const settled = await Kernel.open(dir, quiet({ pending: (r) => rows.has(r.id), done: (r) => void rows.delete(r.id) }));
  await settled.admit(ref(7));
  await settled.resume();
  await until(() => rows.size === 0, "the task");
  await new Promise((resolve) => setTimeout(resolve, 100));
  await settled.close();
  assert.ok(readFileSync(join(dir, "session.sqlite")).includes("telegram:1:7"), "the finished task is kept in the file");

  const open = await Kernel.open(dir, quiet(), { rotateBytes: 1 });
  await open.admit(ref(8));
  await open.close();
  assert.ok(!readFileSync(join(dir, "session.sqlite")).includes("telegram:1:7"), "the idle file was replaced");
  assert.equal(readdirSync(dir).filter((n) => n.includes("refused")).length, 0);

  const busy = await Kernel.open(dir, quiet(), { rotateBytes: 1 });
  assert.equal((await busy.live()).length, 1);
  await busy.close();
});


test("review: updates admitted out of order start in update-number order", async () => {
  const dir = folder();
  const rows = new Set([4, 9]);
  const ran: number[] = [];
  const kernel = await Kernel.open(dir, quiet({ pending: (r) => rows.has(r.id), run: async (r) => (ran.push(r.id), true), done: (r) => void rows.delete(r.id) }));
  await kernel.admit(ref(9));
  await kernel.admit(ref(4));
  await kernel.resume();
  await until(() => rows.size === 0, "both updates");
  await kernel.close();
  assert.deepEqual(ran, [4, 9]);
});

test("plan check 2: the ledger saves one update number once, and a number the cursor has passed moves nothing", () => {
  const store = Ledger.open(folder());
  const cursor = "telegram_offset:7001";
  assert.equal(store.admitUpdate("7001", cursor, 10, "{}"), true);
  assert.equal(store.admitUpdate("7001", cursor, 10, "{}"), false);
  assert.equal(store.admitUpdate("7001", cursor, 8, "{}"), false);
  assert.equal(store.setting(cursor), "11");
  assert.deepEqual(store.pendingUpdates("7001"), [{ id: 10, body: "{}" }]);
  store.close();
});

test("the status report carries the kernel line", async () => {
  const dir = folder();
  const { bot, chat, store } = inProcess(dir, (c) => [[c.says("msg-1 hello")]]);
  await listenUntil(bot, chat, 1);
  const report = await statusReport(loadConfig({ TUBER_STATE_DIR: dir }), store, new Library());
  assert.ok(report.split("\n").includes(kernelLine(store)));
  store.close();
});

test("review: a ledger that cannot be written when the model is asked is a storage error, not an error of the model", async () => {
  const dir = folder();
  const failures: string[] = [];
  const { bot, store } = inProcess(dir, (c) => [[c.says("msg-1 hello")]], "pong", {}, (err) => failures.push(err.message));
  store.turnBegun = () => {
    throw new Error("disk full");
  };
  const stop = new AbortController();
  await bot.openKernel();
  const listening = bot.listen(stop.signal);
  try {
    await until(() => failures.length > 0, "the storage error", 5_000);
  } finally {
    stop.abort();
    await listening;
  }
  assert.ok(failures.includes("disk full"));
  // Whatever the owner was told is not an answer: the update's row is still there for the next start.
  assert.equal(store.pendingUpdates("7001").length, 1);
  store.close();
});

test("review: a summary that cannot be written is reported and does not undo the task that ended", async () => {
  const dir = folder();
  const failures: string[] = [];
  const rows = new Set([1]);
  let writes = 0;
  const kernel = await Kernel.open(dir, quiet({ pending: (r) => rows.has(r.id), done: (r) => void rows.delete(r.id) }), {
    onSummary: () => {
      if (writes++ >= 2) throw new Error("ledger is read-only");
    },
    onFailure: (err) => failures.push(err.message),
  });
  await kernel.admit(ref(1));
  await kernel.resume();
  await until(() => rows.size === 0 && failures.length > 0, "the task to end and the failure to be reported");
  await kernel.close();
  assert.ok(failures.every((f) => f === "ledger is read-only"));
  assert.deepEqual(await (await Kernel.open(dir, quiet())).live(), []);
});

test("review: only a file SQLite calls not a database or corrupt is refused, through any wrapping", () => {
  const sqliteError = (): Error => {
    const dir = folder();
    writeFileSync(join(dir, "bad.db"), "this is not a database");
    try {
      new DatabaseSync(join(dir, "bad.db")).exec("SELECT * FROM sqlite_master");
    } catch (err) {
      return err as Error;
    }
    throw new Error("SQLite read a file that is not a database");
  };
  const real = sqliteError();
  assert.equal(refused(real), true);
  assert.equal(refused(new Error("session failed", { cause: real })), true);
  assert.equal(refused(new AggregateError([new Error("rollback failed"), real], "storage failed")), true);
  // Errors with no verdict on the file: the library's own wrapper around a disk error, and a plain one.
  assert.equal(refused(new Error("session failed", { cause: Object.assign(new Error("denied"), { code: "EACCES" }) })), false);
  assert.equal(refused(new Error("something else")), false);
});

test("review: a model turn that ended is not a turn a restart cut off, even when its reply was refused", async () => {
  const dir = folder();
  const { bot, chat, store } = inProcess(dir, (c) => [[c.says("msg-1 hello")]], "pong", { retryMs: 60_000 });
  const send = chat.sendMessage.bind(chat);
  let refusing = true;
  chat.sendMessage = async (chatId, text, options) => {
    if (refusing) throw new Error("Telegram is down");
    return send(chatId, text, options);
  };
  const stop = new AbortController();
  await bot.openKernel();
  const listening = bot.listen(stop.signal);
  try {
    await until(() => store.unsentOf("7001", store.pendingUpdates("7001")[0]?.id ?? -1) !== undefined, "the refused reply to be kept", 5_000);
    const row = store.database.prepare("SELECT turn_open, cuts FROM pending_updates").get()!;
    assert.equal(Number(row.turn_open), 0);
    assert.equal(Number(row.cuts), 0);
    assert.match(String(store.unsentOf("7001", store.pendingUpdates("7001")[0]!.id)), /pong/);
  } finally {
    refusing = false;
    stop.abort();
    await listening;
    store.close();
  }
});

// Intent: the review's finding repeat-nonrepeatable-effect: the notice is for a command whose effect may have started, not one that never left the queue.
test("a routine run still waiting in the queue when the process is killed runs normally at the next start, with no uncertainty notice", async () => {
  const dir = folder();
  deliver(dir, ["msg-1 hello", "/routine run stretch"]);
  const first = start(dir, "hang");
  await until(() => lines(dir, "calls.log").length === 1 && savedRows(dir) === 2, "the first update's model call and the routine saved behind it");
  await kill(first);
  assert.deepEqual(lines(dir, "calls.log"), ["call msg-1"]);

  const second = start(dir, "answer");
  await until(() => lines(dir, "sent.log").length >= 3, "the answer, the acknowledgement and the briefing");
  await stopCleanly(second);
  assert.ok(lines(dir, "sent.log").every((line) => !/interrupted/.test(line)));
  assert.equal(lines(dir, "calls.log").length, 3);
});

// Intent: the review's finding attempt-before-start: a model turn that has returned is not cut off by a restart while its reply is being sent.
test("a kill after the model answered and before Telegram took the reply is no cut-off, so two of them do not give the update up", async () => {
  const dir = folder();
  deliver(dir, ["msg-1 hello"]);
  for (let round = 1; round <= 2; round++) {
    const stuck = start(dir, "stuck");
    // The first round asks the model; the conversation file then holds the answer, so a restart sends it again with no second request.
    await until(() => lines(dir, "calls.log").length === 1 && lines(dir, "attempts.log").length === round, "the model's answer and Telegram's send attempt");
    await kill(stuck);
  }
  const last = start(dir, "answer");
  await until(() => lines(dir, "sent.log").length === 1, "the answer");
  await stopCleanly(last);
  assert.match(lines(dir, "sent.log")[0]!, /ok:msg-1/);
  assert.ok(!/cut off my answer/.test(lines(dir, "sent.log")[0]!));
  assert.deepEqual(lines(dir, "calls.log"), ["call msg-1"]);
});

// Intent: the review's finding required-scenario-boundaries: a kill after the cursor has moved and before the kernel recorded the task.
test("a process killed between saving an update with its cursor and recording its task answers it once at the next start", async () => {
  const dir = folder();
  deliver(dir, ["msg-1 hello"]);
  const first = start(dir, "die-at-intake");
  await exited(first);
  assert.equal(first.signalCode, "SIGKILL");
  assert.deepEqual(lines(dir, "sent.log"), []);
  const store = Ledger.open(dir);
  assert.equal(store.pendingUpdates("7001").length, 1);
  assert.equal(store.setting("telegram_offset:7001") !== undefined, true);
  store.close();

  const second = start(dir, "answer");
  await until(() => lines(dir, "sent.log").length === 1, "the answer");
  await stopCleanly(second);
  assert.deepEqual(lines(dir, "calls.log"), ["call msg-1"]);
});

// Intent: the review's finding stale-actionable-resend: a confirmation question that Telegram refused is never sent again as the question.
test("a refused delete question is sent again only as a request to ask again, and a newer question stays the only open one", async () => {
  const dir = folder();
  const { bot, chat, store, library } = inProcess(dir, (c) => [[c.says("/delete rd_aaa"), c.says("/delete rd_bbb")]], "pong", { retryMs: 50 });
  for (const id of ["rd_aaa", "rd_bbb"]) library.add({ id, url: `https://example.com/${id}`, status: "pending", title: `Reading ${id}` });
  // The first question and the "That failed" line that follows it are refused; the second question is accepted.
  let refused = 2;
  const send = chat.sendMessage.bind(chat);
  chat.sendMessage = async (chatId, text, options) => {
    if (refused-- > 0) throw new Error("Telegram is down");
    return send(chatId, text, options);
  };
  await listenUntil(bot, chat, 2);
  const texts = chat.sent.map((m) => m.text);
  assert.equal(texts.filter((t) => /Delete \[/.test(t)).length, 1);
  assert.match(texts.find((t) => /Delete \[/.test(t))!, /rd_bbb/);
  assert.ok(texts.some((t) => /Send it again/.test(t)));
  assert.deepEqual(library.deleted, []);
  store.close();
});

// Intent: the review's finding uncertain-background-completion: a routine's row stays until its briefing ends, not until its "Running" line is accepted.
test("a routine run keeps its update's row, and the mark that it started, until the briefing has been sent", async () => {
  const dir = folder();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  const { bot, chat, store, calls } = inProcess(dir, (c) => [[c.says("/routine run stretch")]], "Stand up.", {}, undefined, hold);
  store.saveBriefing({ name: "stretch", title: "Stretch", days: [1, 2, 3, 4, 5, 6, 7], time: "07:00", enabled: true, prompt: "Remind me to stretch", scope: "Remind me to stretch", created: "2026-12-01", sources: [] });
  const stop = new AbortController();
  await bot.openKernel();
  const listening = bot.listen(stop.signal);
  try {
    await until(() => chat.sent.some((m) => /Running the Stretch routine/.test(m.text)) && calls() === 1, "the acknowledgement and the model call");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(store.pendingUpdates("7001").length, 1);
    assert.equal(store.effectMarked("7001", store.pendingUpdates("7001")[0]!.id), "a routine run");
    release();
    await until(() => store.pendingUpdates("7001").length === 0, "the row to be removed once the briefing ended");
  } finally {
    release();
    stop.abort();
    await listening;
    store.close();
  }
});

// Intent: the review's finding intake-storage-error-retries.
test("an error writing the saved update is a storage error: the process is told to end and the cursor has not moved", async () => {
  const dir = folder();
  const failures: string[] = [];
  const { bot, store } = inProcess(dir, (c) => [[c.says("msg-1 hello")]], "pong", {}, (err) => failures.push(err.message));
  store.admitUpdate = () => {
    throw new Error("disk is full");
  };
  const stop = new AbortController();
  await bot.openKernel();
  const listening = bot.listen(stop.signal);
  try {
    await until(() => failures.length > 0, "the storage error", 5_000);
    assert.deepEqual(failures.slice(0, 1), ["disk is full"]);
    assert.equal(store.setting("telegram_offset:7001"), undefined);
  } finally {
    stop.abort();
    await listening;
    store.close();
  }
});

// Intent: the review's finding required-scenario-boundaries: bot-level shutdown with work in flight and another update behind it.
test("a stop while one update is being answered and another waits behind it finishes both, and the kernel then holds nothing", async () => {
  const dir = folder();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  const { bot, chat, store, calls } = inProcess(dir, (c) => [[c.says("msg-1 first"), c.says("msg-2 second")]], "pong", {}, undefined, hold);
  const stop = new AbortController();
  await bot.openKernel();
  const listening = bot.listen(stop.signal);
  try {
    await until(() => calls() === 1, "the first update's model call");
    stop.abort();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(chat.sent.length, 0);
  } finally {
    release();
  }
  await Promise.race([listening, new Promise((_, reject) => setTimeout(() => reject(new Error("the stop did not finish")), 10_000).unref())]);
  assert.equal(chat.sent.length, 2);
  assert.deepEqual(store.pendingUpdates("7001"), []);
  store.close();
  // What the stop left in the kernel's file, read before anything resumes it: no task is waiting to run or to end.
  const reopened = await Kernel.open(dir, quiet({ pending: () => assert.fail("a task was resumed") }));
  assert.deepEqual(await reopened.live(), []);
  await reopened.close();
});

const stretch = { name: "stretch", title: "Stretch", days: [1, 2, 3, 4, 5, 6, 7], time: "07:00", enabled: true, prompt: "Remind me to stretch", scope: "Remind me to stretch", created: "2026-12-01", sources: [] };

// Intent: the review's finding confirmed-routine-not-marked: a routine reaches its effect through one boundary, whichever way it was asked for.
test("a routine run marks the update it runs under, whether a slash command or a typed yes reached it", async () => {
  const dir = folder();
  const { bot, store } = inProcess(dir, () => []);
  store.saveBriefing(stretch);
  const chat = new FakeChat();
  const update = chat.says("yes");
  store.admitUpdate("7001", "telegram_offset:7001", update.update_id, JSON.stringify(update));
  assert.equal(store.effectMarked("7001", update.update_id), undefined);
  const briefings = (bot as unknown as { briefings: { run(name: string): Promise<string> } }).briefings;
  await withTrace(new Trace(update.update_id), () => briefings.run("stretch"));
  assert.equal(store.effectMarked("7001", update.update_id), "a routine run");
  store.close();
});

// Intent: the review's finding uncertain-background-completion: the briefing is the result, and its loss is a loss of the answer.
test("a routine whose Running line Telegram accepted and whose briefing it refused tells the owner the result was not delivered, without running it again", async () => {
  const dir = folder();
  const { bot, chat, store, calls } = inProcess(dir, (c) => [[c.says("/routine run stretch")]], "Stand up.", { retryMs: 50 });
  store.saveBriefing(stretch);
  // The Running line is accepted; the briefing and the failure line that follows it are refused.
  let sends = 0;
  const send = chat.sendMessage.bind(chat);
  chat.sendMessage = async (chatId, text, options) => {
    if (++sends === 2 || sends === 3) throw new Error("Telegram is down");
    return send(chatId, text, options);
  };
  await listenUntil(bot, chat, 2);
  assert.match(chat.sent[0]!.text, /Running the Stretch routine/);
  assert.match(chat.sent[1]!.text, /could not confirm that the result of this routine request reached you/);
  assert.ok(!chat.sent.some((m) => /Stand up/.test(m.text)));
  assert.equal(calls(), 1);
  assert.deepEqual(store.pendingUpdates("7001"), []);
  store.close();
});

// Intent: the review's finding resend-without-continuation: an acknowledgement is never sent again alone, as the work it promised may not run.
test("a routine whose Running line, briefing and failure line are all refused still tells the owner its result was not delivered", async () => {
  const dir = folder();
  const { bot, chat, store } = inProcess(dir, (c) => [[c.says("/routine run stretch")]], "Stand up.", { retryMs: 50 });
  store.saveBriefing(stretch);
  let sends = 0;
  const send = chat.sendMessage.bind(chat);
  chat.sendMessage = async (chatId, text, options) => {
    if (++sends <= 4) throw new Error("Telegram is down");
    return send(chatId, text, options);
  };
  await listenUntil(bot, chat, 1);
  assert.equal(chat.sent.length, 1);
  assert.match(chat.sent[0]!.text, /could not confirm that the result of this routine request reached you/);
  assert.ok(!/Running the Stretch/.test(chat.sent[0]!.text));
  store.close();
});

// Intent: the review's finding routine-resend-bypasses-finalization: a routine that runs inside its command (saved sources, or no background)
// has its briefing sent from inside the run, so a refused one is never sent again from the row, where it would skip the routine's own record.
test("a routine run inside its command whose briefing and acknowledgement Telegram refused is reported as unconfirmed, and the briefing is not sent again", async () => {
  const dir = folder();
  let asked = 0;
  const { bot, chat, store, calls } = inProcess(dir, (c) => {
    const update = c.says("/routine run stretch");
    asked = update.update_id;
    return [[update]];
  }, "Stand up.", { retryMs: 50 });
  store.saveBriefing(stretch);
  (bot as unknown as { briefings: { deps: { background?: unknown } } }).briefings.deps.background = undefined;
  let sends = 0;
  const send = chat.sendMessage.bind(chat);
  chat.sendMessage = async (chatId, text, options) => {
    if (++sends <= 2) throw new Error("Telegram is down");
    return send(chatId, text, options);
  };
  await listenUntil(bot, chat, 1);
  assert.match(chat.sent[0]!.text, /could not confirm that the result of this routine request reached you/);
  assert.ok(!/Stand up/.test(chat.sent[0]!.text));
  assert.equal(calls(), 1);
  assert.equal(chat.sent[0]!.replyTo, asked);
  store.close();
});

// Intent: the review's finding effect-write-swallowed.
test("a ledger that cannot record that a command started is a storage error: the command does not run and the row stays", async () => {
  const dir = folder();
  const failures: string[] = [];
  const { bot, store, calls } = inProcess(dir, (c) => [[c.says("/routine run stretch")]], "Stand up.", {}, (err) => failures.push(err.message));
  store.saveBriefing(stretch);
  store.markEffect = () => {
    throw new Error("disk is full");
  };
  const stop = new AbortController();
  await bot.openKernel();
  const listening = bot.listen(stop.signal);
  try {
    await until(() => failures.length > 0, "the storage error", 5_000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(calls(), 0);
    assert.equal(store.pendingUpdates("7001").length, 1);
  } finally {
    stop.abort();
    await listening;
    store.close();
  }
});

// Intent: the review's finding resend-without-continuation: the acknowledgement of a lookup that never started is not sent again as a promise.
test("a 30-day acknowledgement Telegram refused starts no lookup and is sent again only as a request to ask again", async () => {
  const dir = folder();
  const { bot, chat, store } = inProcess(dir, (c) => [[c.says("/last30days home assistant")]], "pong", { retryMs: 50 });
  (bot as unknown as { deps: { last30: unknown } }).deps.last30 = { installed: () => true, engine: () => assert.fail("a lookup started") };
  let sends = 0;
  const send = chat.sendMessage.bind(chat);
  chat.sendMessage = async (chatId, text, options) => {
    if (++sends <= 2) throw new Error("Telegram is down");
    return send(chatId, text, options);
  };
  await listenUntil(bot, chat, 1);
  assert.match(chat.sent[0]!.text, /Send it again/);
  assert.ok(!/Researching the last 30 days/.test(chat.sent[0]!.text));
  store.close();
});

// Intent: the review's finding confirmed-routine-observer: a routine asked for in words and confirmed by the owner's typed yes.
test("a routine confirmed by a typed yes keeps its update's row, marked, until the briefing has been sent", async () => {
  const dir = folder();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  const settings = loadConfig({ CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", TUBER_CLOUDFLARE_AI_TOKEN: "cf-gateway-test-000000", TUBER_TELEGRAM_TOKEN: "7001:test", TUBER_STATUS_DIR: dir, TUBER_STATE_DIR: dir });
  const store = Ledger.open(dir);
  store.recordCheck("anthropic/claude-opus-5.5", checkKey(settings, parseSpec("anthropic/claude-opus-5.5")!), true, "2026-12-15T00:00:00Z");
  store.saveBriefing(stretch);
  const library = new Library();
  const chat = new FakeChat();
  const batches: ReturnType<FakeChat["says"]>[][] = [[chat.says("send me the stretch briefing")], []];
  let held = false;
  chat.getUpdates = async (_offset, signal) => {
    // The yes comes once the question has been answered.
    while (batches.length === 1 && chat.sent.length < 1 && !signal?.aborted) await new Promise((resolve) => setTimeout(resolve, 20));
    // Made now, so its message number is after the question's.
    if (batches.length === 1) batches[0] = [chat.says("yes")];
    const next = batches.length > 0 && !signal?.aborted ? batches.shift() : undefined;
    if (next) return next;
    await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
    return [];
  };
  const model = new StandInModel({
    reply: async ({ prompt }) => {
      const system = JSON.stringify(prompt[0]);
      if (system.includes("You write one short scheduled message")) {
        held = true;
        await hold;
        return says("Stand up.");
      }
      if (prompt.at(-1)!.role === "toolResult") return says("Done.");
      return calls("run_routine", { name: "stretch" });
    },
  });
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate: new DeleteGate(library, store, settings.readingLiteUrl),
    ledger: store,
    ownerId: OWNER,
    modelFor: () => ({ model, reasoning: "low" as const }),
    kernelDir: dir,
    fatal: (err) => assert.fail(String(err)),
  });
  const stop = new AbortController();
  await bot.openKernel();
  const listening = bot.listen(stop.signal);
  try {
    await until(() => held || chat.sent.length >= 2, "the routine's model call after the typed yes");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const rows = store.pendingUpdates("7001");
    assert.equal(rows.length, 1);
    assert.equal(store.effectMarked("7001", rows[0]!.id), "a routine run");
    release();
    await until(() => store.pendingUpdates("7001").length === 0, "the row to be removed once the briefing ended");
  } finally {
    release();
    stop.abort();
    await listening;
    store.close();
  }
});
