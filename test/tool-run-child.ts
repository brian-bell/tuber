import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { StandInModel, calls, says } from "./models.js";
import { Bot } from "../src/bot.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { Ledger } from "../src/ledger.js";
import { checkKey } from "../src/model/checks.js";
import { parseSpec, type ModelSpec } from "../src/model/providers.js";
import { loadConfig } from "../src/config.js";
import { FakeChat, Library, OWNER } from "./fakes.js";

// The process the tool-run tests kill: a real Bot over a real state folder, whose tool route is answered by a scripted model that
// asks for import_url, then get_reading, then answers. argv: state folder, and where the process dies: "model" as the third request
// is sent, "tool" inside import_url, "read" inside get_reading, "send" when the model has answered and Telegram never takes the reply, or "never". calls.log has one line per model request (with the tool results it carried),
// import.log one per import_url that ran, get.log one per get_reading, sent.log one per message sent to the owner.
const [dir, dies] = process.argv.slice(2) as [string, "model" | "tool" | "read" | "send" | "never"];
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
library.add({ id: "rd_1", url: "https://example.com/essays/on-reading", status: "ready", title: "On reading", tldr: "A short essay." });
const note = (name: string, line: string) => appendFileSync(join(dir, name), `${line}\n`);
const submit = library.submitUrl.bind(library);
library.submitUrl = async (url) => {
  note("import.log", `import ${url}`);
  if (dies === "tool") process.kill(process.pid, "SIGKILL");
  return submit(url);
};
const get = library.getReading.bind(library);
library.getReading = async (id) => {
  // The importer reads the new reading's status as it waits; only the model's own call for rd_1 is a get_reading.
  if (id === "rd_1") {
    note("get.log", `get ${id}`);
    if (dies === "read") process.kill(process.pid, "SIGKILL");
  }
  return get(id);
};
const chat = new FakeChat();
const send = chat.sendMessage.bind(chat);
chat.sendMessage = async (chatId, text, options) => {
  if (dies === "send") {
    note("attempts.log", "attempt");
    return new Promise<never>(() => {});
  }
  note("sent.log", text.replace(/\n/g, " "));
  return send(chatId, text, options);
};
const stop = new AbortController();
let delivered = false;
chat.getUpdates = async (_offset, signal) => {
  if (!delivered && existsSync(join(dir, "updates.json"))) {
    delivered = true;
    return JSON.parse(readFileSync(join(dir, "updates.json"), "utf8"));
  }
  await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
  return [];
};
const model = new StandInModel({
  reply: ({ prompt }) => {
    const results = prompt.filter((message) => message.role === "toolResult").length;
    note("calls.log", `request after ${results} tool results`);
    if (results === 0) return calls("import_url", { url: "https://example.com/essays/new-essay" });
    if (results === 1) return calls("get_reading", { reading_id: "rd_1" });
    if (dies === "model") process.kill(process.pid, "SIGKILL");
    return says("Saved it.");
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
const alive = setInterval(() => {}, 1_000);
await bot.openKernel();
process.once("SIGTERM", () => stop.abort());
await bot.listen(stop.signal);
clearInterval(alive);
store.close();
