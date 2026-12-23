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

export const T0 = Date.parse("2026-12-23T12:05:00.000Z");
export const MIN = 60_000;
export const folder = () => mkdtempSync(join(tmpdir(), "tuber-questions-"));

export interface Run {
  chat: FakeChat;
  store: Ledger;
  model: { plain: number };
  prompts: string[];
}

export const configFor = (dir: string, env: NodeJS.ProcessEnv = {}) =>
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

export interface Over {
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
  // Called when a routine without sources makes its one model call: the observable start of a run.
  onRun?: () => void;
  // Called for each address the routines fetch.
  onFetch?: (url: string) => void;
  // The first model call of a turn waits for this, so a message behind it in the queue stays unclosed.
  hold?: Promise<void>;
  // The owner this life is configured for; the default is the one every question was asked by.
  owner?: number;
  // Started, not awaited, after the first reply is sent.
  afterSend?: (store: Ledger) => Promise<void>;
}

// One life of the bot over a state folder: it reads the given updates, then stops once nothing more arrives. The clock starts at `at` and runs on,
// and the kernel keeps its deadlines on it, as in service. `refuse` makes Telegram refuse every reply, as when a restart cuts a reply off.
export async function life(dir: string, library: Library, over: Over = {}): Promise<Run> {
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
  let afterFirst = true;
  chat.sendMessage = async (chatId, text, options) => {
    if (first) {
      first = false;
      over.atSend?.(store);
    }
    if (over.refuse) throw new Error("Telegram refused");
    const sent = await send(chatId, text, options);
    if (afterFirst) {
      afterFirst = false;
      void over.afterSend?.(store);
    }
    return sent;
  };
  const tally = { plain: 0 };
  const prompts: string[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      if (over.hold) await over.hold;
      prompts.push(JSON.stringify(prompt));
      const system = JSON.stringify(prompt[0]);
      if (system.includes("You write one short scheduled message")) {
        tally.plain++;
        over.onRun?.();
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
    ownerId: over.owner ?? OWNER,
    modelFor: () => ({ model, reasoning: "low" as const }),
    now: clock,
    kernelDir: dir,
    kernelOptions: { retryMs: 100 },
    fatal: over.fatal ?? ((err) => assert.fail(String(err))),
    web: { fetch: async (input) => { over.onFetch?.(String(input)); return new Response("not found", { status: 404 }); }, resolve: async () => ["93.184.216.34"], search: async (query) => { over.searched?.push(query); return []; } },
  });
  over.breakStore?.(store);
  const guard = setTimeout(() => stop.abort(), 10_000);
  await bot.openKernel();
  await bot.listen(stop.signal);
  clearTimeout(guard);
  return { chat, store, model: tally, prompts };
}

export const library = () => {
  const l = new Library();
  l.add({ id: "rd_essay", status: "ready", title: "How to do great work" });
  return l;
};

export const typed = (text: string) => (chat: FakeChat) => [chat.says(text)];
export const deleteScope = (dir: string) => questionScope("7001", OWNER, configFor(dir).readingLiteUrl);
export const botScope = () => questionScope("7001", OWNER);
