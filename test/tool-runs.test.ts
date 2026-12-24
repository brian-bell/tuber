import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, test } from "node:test";
import { StandInModel, says } from "./models.js";
import { Bot } from "../src/bot.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { Ledger } from "../src/ledger.js";
import { checkKey } from "../src/model/checks.js";
import { runLoop } from "../src/model/loop.js";
import { parseSpec } from "../src/model/providers.js";
import { loadConfig } from "../src/config.js";
import { Runs } from "../src/model/runs.js";
import { FakeChat, Library, OWNER, config, ledger } from "./fakes.js";
import { streamedReply } from "./gateway.js";
import { makeModel } from "../src/model/make.js";

// Intent: TUBE-144's approved part durable-tool-route. A tool-route message is a pi durable conversation in its own file under
// runs/ in the state folder: a restart answers a finished run from the file with no model request, continues a cut-off one once and
// never runs a tool that was cut off again unless it only reads; the file is gone once the reply is recorded, on /new, on a gateway
// change and at start when no pending message owns it. Each test runs a real Bot over real files; the cut-offs are real SIGKILLs.

const CHILD = join(import.meta.dirname, "tool-run-child.js");
const folder = () => mkdtempSync(join(tmpdir(), "tuber-runs-"));
const lines = (dir: string, name: string): string[] => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean) : []);
const runFiles = (dir: string): string[] => (existsSync(join(dir, "runs")) ? readdirSync(join(dir, "runs")) : []);

async function until(check: () => boolean, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const started = new Set<ChildProcess>();
after(() => {
  for (const child of started) child.kill("SIGKILL");
});

function start(dir: string, dies: "model" | "tool" | "read" | "send" | "never"): ChildProcess {
  const child = spawn(process.execPath, [CHILD, dir, dies], { stdio: ["ignore", "pipe", "inherit"] });
  started.add(child);
  child.once("error", (err) => assert.fail(String(err)));
  // The child says "ready" once its kernel is open, its saved updates resumed and it has first asked Telegram for more.
  let said = "";
  readiness.set(child, new Promise<void>((resolve) => child.stdout!.on("data", (chunk) => { said += String(chunk); if (said.includes("ready")) resolve(); })));
  return child;
}

const readiness = new WeakMap<ChildProcess, Promise<void>>();

const exited = (child: ChildProcess) => new Promise<void>((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once("exit", () => resolve())));

async function stopCleanly(child: ChildProcess): Promise<void> {
  child.kill("SIGTERM");
  await exited(child);
  assert.equal(child.exitCode, 0);
}

function deliver(dir: string, text: string): void {
  writeFileSync(join(dir, "updates.json"), JSON.stringify([new FakeChat().says(text)]));
}

// The message names a marker that no code of Tuber writes, so finding it in a file shows whose words the file holds.
const ASK = "keep https://example.com/essays/new-essay for me MARKER-OWNER-WORDS";

test("a run killed as its third model request is sent is continued once at the next start: one answer, each tool once, and no file left", async () => {
  const dir = folder();
  deliver(dir, ASK);
  const first = start(dir, "model");
  await exited(first);
  assert.equal(first.signalCode, "SIGKILL");
  assert.deepEqual(lines(dir, "calls.log"), ["request after 0 tool results", "request after 1 tool results", "request after 2 tool results"]);
  const [file] = runFiles(dir).filter((name) => name.endsWith(".sqlite"));
  assert.match(file!, /^telegram-7001-\d+\.sqlite$/);
  // The file is the owner's alone, and holds the owner's own words: that is why it is deleted.
  assert.equal(statSync(join(dir, "runs", file!)).mode & 0o077, 0);
  assert.equal(statSync(join(dir, "runs")).mode & 0o077, 0);
  assert.ok(runFiles(dir).some((name) => readFileSync(join(dir, "runs", name)).includes("MARKER-OWNER-WORDS")), "while the run is pending its file holds the owner's words");

  const second = start(dir, "never");
  await until(() => lines(dir, "sent.log").length === 1, "the answer");
  await stopCleanly(second);
  assert.equal(lines(dir, "calls.log").length, 4, "the one continue is one more request");
  assert.equal(lines(dir, "import.log").length, 1, "import_url ran once");
  assert.equal(lines(dir, "get.log").length, 1, "get_reading ran once");
  // The words are code's, written by import_url, not the model's "Saved it.".
  assert.equal(lines(dir, "sent.log")[0], "[How to do great work](https://readinglite.ai/readings/rd_new1) Pick work you are curious about.");
  assert.deepEqual(runFiles(dir), [], "the file, its -wal and its -shm are gone once the reply is recorded");

  const third = start(dir, "never");
  await readiness.get(third);
  await stopCleanly(third);
  assert.equal(lines(dir, "sent.log").length, 1, "a later start answers nothing again");
});

test("a run whose answer was composed but never accepted by Telegram is answered from its file at the next start, with no model request", async () => {
  const dir = folder();
  deliver(dir, ASK);
  const first = start(dir, "send");
  await until(() => lines(dir, "attempts.log").length === 1, "the reply to be tried");
  first.kill("SIGKILL");
  await exited(first);
  assert.equal(lines(dir, "calls.log").length, 3);
  assert.equal(runFiles(dir).filter((name) => name.endsWith(".sqlite")).length, 1, "the run's file waits for its reply to be recorded");

  const second = start(dir, "never");
  await until(() => lines(dir, "sent.log").length === 1, "the answer");
  await stopCleanly(second);
  assert.equal(lines(dir, "calls.log").length, 3, "no model request was made");
  assert.equal(lines(dir, "import.log").length, 1);
  assert.equal(lines(dir, "get.log").length, 1);
  assert.equal(lines(dir, "sent.log")[0], "[How to do great work](https://readinglite.ai/readings/rd_new1) Pick work you are curious about.", "the reply is composed from the details the file kept");
  assert.deepEqual(runFiles(dir), []);
});

test("a tool cut off by a kill is not run again: the model is told it was interrupted, and the run still ends with one answer", async () => {
  const dir = folder();
  deliver(dir, ASK);
  const first = start(dir, "tool");
  await exited(first);
  assert.equal(first.signalCode, "SIGKILL");
  assert.equal(lines(dir, "import.log").length, 1);

  const second = start(dir, "never");
  await until(() => lines(dir, "sent.log").length === 1, "the answer");
  await stopCleanly(second);
  assert.equal(lines(dir, "import.log").length, 1, "import_url, which writes, did not run again");
  // Its words were lost with it, so the reply is the model's own.
  assert.deepEqual(lines(dir, "sent.log"), ["Saved it."]);
  assert.deepEqual(runFiles(dir), []);
});

test("a tool that only reads is run again after a kill inside it, and the run ends with one answer", async () => {
  const dir = folder();
  deliver(dir, ASK);
  const first = start(dir, "read");
  await exited(first);
  assert.equal(first.signalCode, "SIGKILL");
  assert.equal(lines(dir, "get.log").length, 1);

  const second = start(dir, "never");
  await until(() => lines(dir, "sent.log").length === 1, "the answer");
  await stopCleanly(second);
  assert.equal(lines(dir, "get.log").length, 2, "get_reading is replay safe, so it ran again");
  assert.equal(lines(dir, "import.log").length, 1, "import_url, finished before the kill, ran once");
  assert.deepEqual(runFiles(dir), []);
});

test("a run cut off twice sends the owner one line, asks the model no third time and leaves no file", async () => {
  const dir = folder();
  deliver(dir, ASK);
  await exited(start(dir, "model"));
  assert.equal(lines(dir, "calls.log").length, 3);
  // The continue is the one more request, and it is cut off too.
  await exited(start(dir, "model"));
  assert.equal(lines(dir, "calls.log").length, 4);

  const third = start(dir, "never");
  await until(() => lines(dir, "sent.log").length === 1, "the one line");
  await stopCleanly(third);
  assert.match(lines(dir, "sent.log")[0]!, /cut off my answer to your last message twice/);
  assert.equal(lines(dir, "calls.log").length, 4);
  assert.equal(lines(dir, "import.log").length, 1);
  assert.deepEqual(runFiles(dir), []);
});

// What a file holds, once the reply is recorded, is nothing: no file of the state folder holds either side's words.
test("once the reply is recorded no file under the state folder holds the owner's words or the code's", async () => {
  const dir = folder();
  deliver(dir, ASK);
  const child = start(dir, "never");
  await until(() => lines(dir, "sent.log").length === 1, "the answer");
  await stopCleanly(child);
  const walk = (path: string): string[] => readdirSync(path, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(path, entry.name)) : [join(path, entry.name)]));
  // The living chat file, in the state folder's chat folder, keeps the conversation by design; the tool route's own run files must not.
  const holding = walk(dir).filter((path) => !path.includes(`${sep}chat${sep}`)).filter((path) => !/\.log$|updates\.json$|ledger/.test(path) && readFileSync(path).includes("MARKER-OWNER-WORDS"));
  assert.deepEqual(holding, []);
});

// The in-process bot of the cleanup tests: no model is ever asked, because each message here is a command.
function bot(dir: string, gateway = "default") {
  const settings = loadConfig({
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    TUBER_CLOUDFLARE_GATEWAY: gateway,
    TUBER_CLOUDFLARE_AI_TOKEN: "cf-gateway-test-000000",
    TUBER_TELEGRAM_TOKEN: "7001:test",
    TUBER_STATUS_DIR: dir,
    TUBER_STATE_DIR: dir,
  });
  const store = Ledger.open(dir);
  store.recordCheck("anthropic/claude-opus-5.5", checkKey(settings, parseSpec("anthropic/claude-opus-5.5")!), true, "2026-12-15T00:00:00Z");
  const library = new Library();
  const chat = new FakeChat();
  const model = new StandInModel({ reply: () => says("hello") });
  const instance = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate: new DeleteGate(library, store, settings.readingLiteUrl),
    ledger: store,
    ownerId: OWNER,
    modelFor: () => ({ model, reasoning: "low" as const }),
    kernelDir: dir,
  });
  return { bot: instance, chat, store };
}

// What a run leaves: the file and the two files SQLite keeps beside it, stood in for by real files of those names.
function plant(dir: string, id: number): string[] {
  mkdirSync(join(dir, "runs"), { recursive: true });
  const names = ["", "-wal", "-shm"].map((suffix) => `telegram-7001-${id}.sqlite${suffix}`);
  for (const name of names) writeFileSync(join(dir, "runs", name), "owner words");
  return names;
}

test("/new deletes every run file, with its -wal and -shm", async () => {
  const dir = folder();
  const { bot: one, chat, store } = bot(dir);
  plant(dir, 41);
  plant(dir, 42);
  await one.handle(chat.says("/new"));
  assert.deepEqual(runFiles(dir), []);
  store.close();
});

test("a change of gateway deletes every run file at the next message, and the same gateway does not", async () => {
  const dir = folder();
  const first = bot(dir);
  await first.bot.handle(first.chat.says("hello"));
  plant(dir, 43);
  await first.bot.handle(first.chat.says("hello again"));
  assert.equal(runFiles(dir).length, 3, "the same gateway keeps the files");
  first.store.close();
  const second = bot(dir, "another-gateway");
  await second.bot.handle(second.chat.says("hello from another gateway"));
  assert.deepEqual(runFiles(dir), []);
  second.store.close();
});

test("at start a run file no pending message owns is deleted, and the file of a pending message stays", async () => {
  const dir = folder();
  const { bot: one, chat, store } = bot(dir);
  const owned = chat.says("keep this one for me");
  store.admitUpdate("7001", "telegram_offset:7001", owned.update_id, JSON.stringify(owned));
  const kept = plant(dir, owned.update_id);
  plant(dir, 9_999_001);
  writeFileSync(join(dir, "runs", "telegram-999-5.sqlite"), "another bot's run");
  await one.openKernel();
  assert.deepEqual(runFiles(dir).filter((name) => name.startsWith("telegram-7001-")).sort(), [...kept].sort());
  assert.ok(!runFiles(dir).some((name) => name.includes("9999001")));
  assert.ok(runFiles(dir).includes("telegram-999-5.sqlite") === false, "a file of another bot's is no pending message of this one's either");
  store.close();
});

test("a run held open is never deleted under itself, and is deleted once it has ended", () => {
  const dir = folder();
  const runs = new Runs(join(dir, "runs"));
  plant(dir, 7);
  const key = "telegram:7001:7";
  return runs.hold(key, async () => {
    runs.remove(key);
    runs.removeAll();
    assert.equal(runFiles(dir).length, 3);
  }).then(() => {
    runs.remove(key);
    assert.deepEqual(runFiles(dir), []);
  });
});

test("a run file the library refuses is made again, and the run goes on", async () => {
  const dir = folder();
  const file = join(dir, "runs", "telegram-7001-5.sqlite");
  mkdirSync(join(dir, "runs"));
  writeFileSync(file, "this is not a database at all, only some words of a run an unclean disk lost");
  const result = await runLoop(
    { model: new StandInModel({ reply: () => says("Hello.") }), reasoning: "low" },
    { instructions: "x", message: "hi", tools: [], maxTurns: 4, maxTokens: 1_000, signal: AbortSignal.timeout(10_000), store: { file, requestId: "telegram:7001:5" } },
  );
  assert.equal(result.text, "Hello.");
});

// Intent: the Auto Router rule that a reply from a model outside the checked pool is read for nothing and stored nowhere.
test("an Auto Router reply from a model outside the checked pool puts none of its words in the run's file", async () => {
  const dir = folder();
  const store = ledger();
  store.recordCheck("anthropic/claude-haiku-5.5", checkKey(config(), parseSpec("anthropic/claude-haiku-5.5")!), true, "2026-12-20T00:00:00Z");
  const real = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return streamedReply("MARKER-REFUSED-WORDS", { routed: "anthropic/claude-opus-5.5" });
  };
  try {
    const file = join(dir, "runs", "telegram-7001-8.sqlite");
    await assert.rejects(
      runLoop(makeModel(config(), store, parseSpec("anthropic/auto")!), { instructions: "x", message: "MARKER-OWNER-WORDS", tools: [], maxTurns: 4, maxTokens: 1_000, signal: AbortSignal.timeout(10_000), store: { file, requestId: "telegram:7001:8" } }),
      /anthropic\/claude-opus-5\.5 answered, which has not passed its check/,
    );
    assert.equal(requests, 1);
    const held = runFiles(dir).map((name) => readFileSync(join(dir, "runs", name)));
    assert.ok(held.some((bytes) => bytes.includes("MARKER-OWNER-WORDS")), "the file holds the owner's message");
    assert.deepEqual(held.filter((bytes) => bytes.includes("MARKER-REFUSED-WORDS")), [], "and none of the refused reply");
  } finally {
    globalThis.fetch = real;
    store.close();
  }
});
