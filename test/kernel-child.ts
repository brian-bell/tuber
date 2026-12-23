import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { Bot } from "../src/bot.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { Ledger } from "../src/ledger.js";
import { checkKey } from "../src/model/checks.js";
import { parseSpec, type ModelSpec } from "../src/model/providers.js";
import { loadConfig } from "../src/config.js";
import { FakeChat, Library, OWNER } from "./fakes.js";
import { says } from "./models.js";

// The process the kernel tests kill: a real Bot over a real state folder, with the model stand-in either answering or never answering.
// argv: state folder, "hang" or "answer". The folder holds updates.json (what Telegram delivers once), calls.log (one line per model
// call) and sent.log (one line per message sent to the owner).
const [dir, mode] = process.argv.slice(2) as [string, "hang" | "answer"];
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
// The sweep of failed readings reads the list first; where the model hangs, so does this, and either way one line says it was asked.
const list = library.listReadings.bind(library);
library.listReadings = async (offset, limit) => {
  appendFileSync(join(dir, "calls.log"), "call sweep\n");
  if (mode === "hang") return new Promise<never>(() => {});
  return list(offset, limit);
};
const chat = new FakeChat();
const stop = new AbortController();
const send = chat.sendMessage.bind(chat);
chat.sendMessage = async (chatId, text, options) => {
  appendFileSync(join(dir, "sent.log"), `${text.replace(/\n/g, " ")}\n`);
  return send(chatId, text, options);
};
let delivered = false;
chat.getUpdates = async (_offset, signal) => {
  if (!delivered && existsSync(join(dir, "updates.json"))) {
    delivered = true;
    return JSON.parse(readFileSync(join(dir, "updates.json"), "utf8"));
  }
  await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
  return [];
};
const model = new MockLanguageModelV4({
  doGenerate: async ({ prompt }) => {
    const marker = JSON.stringify(prompt).match(/msg-\d+/g)?.at(-1) ?? "none";
    appendFileSync(join(dir, "calls.log"), `call ${marker}\n`);
    if (mode === "hang") return new Promise<never>(() => {});
    return says(`ok:${marker}`);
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
  modelFor: (_spec: ModelSpec) => ({ model, reasoning: "low" as const }),
  kernelDir: dir,
  fatal: (err) => {
    console.error(err);
    process.exit(1);
  },
  ready: () => console.log("ready"),
});
// Reading holds no handle of its own in this stand-in, so the process is kept alive until it is stopped.
const alive = setInterval(() => {}, 1_000);
await bot.openKernel();
process.once("SIGTERM", () => stop.abort());
await bot.listen(stop.signal);
clearInterval(alive);
store.close();
