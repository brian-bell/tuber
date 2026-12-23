import assert from "node:assert/strict";
import net from "node:net";
import dns from "node:dns";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { MockLanguageModelV4 } from "ai/test";
import { Bot } from "../src/bot.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { Kernel, KERNEL_VERSION } from "../src/kernel/kernel.js";
import { Ledger } from "../src/ledger.js";
import { checkKey, suiteVersion } from "../src/model/checks.js";
import { parseSpec } from "../src/model/providers.js";
import { kernelLine } from "../src/status.js";
import { loadConfig } from "../src/config.js";
import { FakeChat, Library, OWNER } from "./fakes.js";
import { says } from "./models.js";

// Intent: the captain's ask in TUBE-139's approved plan, part durable-intake: "a message Telegram delivered is answered once even when the
// bot is killed between its arrival and its reply". Each test names its numbered check from that plan.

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
after(() => {
  for (const child of started) child.kill("SIGKILL");
});

function start(dir: string, mode: "hang" | "answer"): ChildProcess {
  const child = spawn(process.execPath, [CHILD, dir, mode], { stdio: ["ignore", "ignore", "inherit"] });
  started.add(child);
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
  await until(() => lines(dir, "calls.log").length > 0, "the third start");
  await new Promise((resolve) => setTimeout(resolve, 500));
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
  await new Promise((resolve) => setTimeout(resolve, 700));
  await stopCleanly(fourth);
  assert.equal(lines(dir, "sent.log").length, 1);
  assert.equal(lines(dir, "calls.log").length, 2);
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
function inProcess(dir: string, updatesOf: (chat: FakeChat) => ReturnType<FakeChat["says"]>[][], answer = "pong") {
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
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      modelCalls++;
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
    fatal: (err) => assert.fail(String(err)),
  });
  return { bot, chat, store, calls: () => modelCalls };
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
  await bot.listen(stop.signal);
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
  const host = { pending: () => false, run: async () => {}, giveUp: async () => {}, done: () => {} };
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
  const host = { pending: () => false, run: async () => {}, giveUp: async () => {}, done: () => {} };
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

test("plan check 8: the model check set's version is the one main has", () => {
  assert.equal(suiteVersion(), "e6329d6d1b18c58b");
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
    const kernel = await Kernel.open(dir, {
      pending: (id) => pending.has(id),
      run: async (id) => void ran.push(id),
      giveUp: async () => {},
      done: (id) => void pending.delete(id),
    });
    await kernel.admit("telegram:1:7", 7);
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
