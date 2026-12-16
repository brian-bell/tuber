import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { generateText } from "ai";
import { Bot } from "../src/bot.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { Ledger } from "../src/ledger.js";
import { suiteVersion } from "../src/model/checks.js";
import { createModel, parseSpec } from "../src/model/providers.js";
import { startTrial, TRIAL_LIMIT, trialFetch } from "../src/trial.js";
import { config, FakeChat, ledger, Library, OWNER } from "./fakes.js";

// Intent: the owner's ruling of 2026-12 on the live check: it is prepared with an
// enforced limit of 2 dollars over every paid call, imports included, and leaves
// everyday messages as they were.

const ARTICLE = "https://example.com/essays/short";
const spec = parseSpec("anthropic:claude-opus-5-5")!;
const reserved = (store: Ledger) => Number(store.setting("trial_reserved") ?? 0);

function onTrial(spent = 0): Ledger {
  const store = ledger();
  startTrial(store, ARTICLE);
  store.reserve(spent, TRIAL_LIMIT);
  return store;
}

function counting(t: TestContext, answer: () => Response): string[] {
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    urls.push(String(input));
    return answer();
  });
  return urls;
}

const refused = () => Response.json({ type: "error", error: { type: "invalid_request_error", message: "no" } }, { status: 400 });

test("a model request is counted at its highest price and not sent past the limit", async () => {
  const sizes: number[] = [];
  const send: typeof fetch = async (_url, init) => {
    sizes.push(Buffer.byteLength(String(init?.body)));
    return refused();
  };
  const ask = (store: Ledger) => {
    const { model } = createModel(config(), spec, trialFetch(store, spec.id, send));
    return generateText({ model, prompt: "is my library connected?", maxOutputTokens: 1_000, maxRetries: 0 });
  };
  const open = onTrial();

  await assert.rejects(ask(open), /no/);
  // Every byte as a token and 1,000 more at $4 a million, 1,000 out at $20.
  assert.equal(reserved(open), (sizes[0]! + 1_000) * 4 + 1_000 * 20);

  const nearlySpent = onTrial(TRIAL_LIMIT - 1_000);
  await assert.rejects(ask(nearlySpent), /spending limit/);
  assert.equal(sizes.length, 1);
});

test("a model the trial has no price for is not sent to", async () => {
  const other = parseSpec("anthropic:claude-fable-5-2")!;
  let sent = 0;
  const { model } = createModel(config(), other, trialFetch(onTrial(), other.id, async () => ((sent += 1), refused())));

  await assert.rejects(generateText({ model, prompt: "hello", maxOutputTokens: 1_000, maxRetries: 0 }), /no price/);
  assert.equal(sent, 0);
});

test("a chat message is not sent to the model once the trial's limit is spent", async (t) => {
  const sent = counting(t, refused);
  const store = onTrial(TRIAL_LIMIT);
  store.recordCheck(spec.id, suiteVersion(), true, "2026-12-15T00:00:00Z");
  const library = new Library();
  const chat = new FakeChat();
  const bot = new Bot({
    config: config(),
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: config().readingLiteUrl }),
    gate: new DeleteGate(library, store, config().readingLiteUrl),
    ledger: store,
    ownerId: OWNER,
  });

  await bot.handle(chat.says("is my library connected?"));

  assert.match(chat.texts[0]!, /spending limit/);
  assert.deepEqual(sent, []);
});

test("the trial imports its one small article once", async (t) => {
  let page = "x".repeat(20_001);
  counting(t, () => new Response(page));
  const store = onTrial();
  const library = new Library();
  library.processing = ["failed"];
  const importer = new Importer(library, store, { baseUrl: "https://readinglite.ai", sleep: async () => {} });

  await assert.rejects(importer.import("https://example.com/another"), /only its one article/);
  await assert.rejects(importer.import(ARTICLE), /at most 20000 bytes/);
  assert.deepEqual(library.submitted, []);

  page = "short enough";
  await importer.import(ARTICLE);
  // It failed, and sending it again would pay for another summary.
  await assert.rejects(importer.import(ARTICLE), /one import is used/);

  assert.deepEqual(library.submitted, [ARTICLE]);
  // Three attempts of 30,000 tokens in at $2.50 and 8,192 out at $10 a million fit.
  assert.ok(reserved(store) >= 3 * (30_000 * 2.5 + 8_192 * 10), `${reserved(store)}`);
});

test("the check command keeps to a trial's limit, and off lifts it", (t) => {
  const state = mkdtempSync(join(tmpdir(), "tuber-trial-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const env = { PATH: process.env.PATH, TUBER_STATE_DIR: state, ANTHROPIC_API_KEY: "anthropic-key-000000" };
  const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });

  assert.match(run("trial", ARTICLE), /\$0\.00 of \$1\.95 reserved/);
  const store = Ledger.open(state);
  store.reserve(TRIAL_LIMIT, TRIAL_LIMIT);
  store.close();

  const check = spawnSync(process.execPath, [cli, "check"], { env, encoding: "utf8", timeout: 20_000 });
  assert.equal(check.status, 1);
  assert.match(check.stdout, /spending limit/);
  // Switched on again, what was spent stays spent.
  assert.match(run("trial", ARTICLE), /\$1\.95 of \$1\.95/);
  assert.match(run("trial", "off"), /trial limit: off/);
  assert.match(run("trial", ARTICLE), /\$0\.00 of/);
});
