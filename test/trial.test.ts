import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { TRIAL_LIMIT, trialFetch } from "../src/trial.js";
import { config, FakeChat, ledger, Library, OWNER } from "./fakes.js";

// Intent: the owner's ruling of 2026-12 on the live check: it is prepared with an
// enforced limit on what it can spend and leaves everyday messages as they were.
// The limit on model requests is this agent's; imports are held by reading-lite.

const spec = parseSpec("anthropic:claude-opus-5-5")!;
const reserved = (store: Ledger) => Number(store.setting("trial_reserved") ?? 0);

function spent(amount: number): Ledger {
  const store = ledger();
  store.reserve(amount, TRIAL_LIMIT);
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

const refused = () =>
  Response.json(
    { type: "error", error: { type: "invalid_request_error", message: "no", code: 400, status: "INVALID_ARGUMENT" } },
    { status: 400 },
  );

// Microdollars for a request of so many bytes that may answer with 1,000 tokens,
// every byte counted as a token and 1,024 more.
const HIGHEST_PRICE = {
  // $4.40 a million in, $22 out.
  anthropic: (bytes: number) => Math.ceil((bytes + 1_024) * 4.4 + 1_000 * 22),
  // $1.50 a million in, $7.50 out, for twice the 1,000 tokens.
  google: (bytes: number) => Math.ceil((bytes + 1_024) * 1.5 + 2 * 1_000 * 7.5),
};

for (const [name, highestPrice] of Object.entries(HIGHEST_PRICE)) {
  test(`a request to ${name} is counted at its highest price and not sent past the limit`, async () => {
    const other = parseSpec(name)!;
    const sizes: number[] = [];
    const send: typeof fetch = async (_url, init) => {
      sizes.push(Buffer.byteLength(String(init?.body)));
      return refused();
    };
    const keyed = config({ ANTHROPIC_API_KEY: "anthropic-key-000000", GEMINI_API_KEY: "gemini-key-000000" });
    const ask = (store: Ledger) => {
      const { model } = createModel(keyed, other, trialFetch(store, true, other.id, send));
      return generateText({ model, prompt: "is my library connected?", maxOutputTokens: 1_000, maxRetries: 0 });
    };
    const open = spent(0);

    await assert.rejects(ask(open), /no/);
    const cost = highestPrice(sizes[0]!);
    assert.equal(reserved(open), cost);

    await assert.rejects(ask(spent(TRIAL_LIMIT - cost)), /no/);
    await assert.rejects(ask(spent(TRIAL_LIMIT - cost + 1)), /spending limit/);
    assert.equal(sizes.length, 2);
  });
}

test("a model the trial has no price for is not sent to", async () => {
  const other = parseSpec("anthropic:claude-fable-5-2")!;
  let sent = 0;
  const { model } = createModel(config(), other, trialFetch(spent(0), true, other.id, async () => ((sent += 1), refused())));

  await assert.rejects(generateText({ model, prompt: "hello", maxOutputTokens: 1_000, maxRetries: 0 }), /no price/);
  assert.equal(sent, 0);
});

test("a chat message is not sent to the model once the trial's limit is spent", async (t) => {
  const sent = counting(t, refused);
  const store = spent(TRIAL_LIMIT);
  store.recordCheck(spec.id, suiteVersion(), true, "2026-12-15T00:00:00Z");
  const settings = config({ TUBER_TRIAL: "on" });
  const library = new Library();
  const chat = new FakeChat();
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl }),
    gate: new DeleteGate(library, store, settings.readingLiteUrl),
    ledger: store,
    ownerId: OWNER,
  });

  await bot.handle(chat.says("is my library connected?"));

  assert.match(chat.texts[0]!, /spending limit/);
  assert.deepEqual(sent, []);
});

test("a mistyped trial switch is refused rather than read as off", () => {
  assert.throws(() => config({ TUBER_TRIAL: "off" }), /TUBER_TRIAL/);
});

test("the check command keeps to a trial's limit, and only ending the trial clears the count", (t) => {
  const state = mkdtempSync(join(tmpdir(), "tuber-trial-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  // Loaded into the command's own process, so nothing it sends leaves this computer.
  const blocked = `data:text/javascript,${encodeURIComponent(
    'globalThis.fetch = async () => { process.stderr.write("DISPATCHED"); throw new Error("blocked"); };',
  )}`;
  const run = (command: string, trial: boolean) =>
    spawnSync(process.execPath, ["--import", blocked, cli, command], {
      env: {
        PATH: process.env.PATH,
        TUBER_STATE_DIR: state,
        ANTHROPIC_API_KEY: "anthropic-key-000000",
        ...(trial ? { TUBER_TRIAL: "on" } : {}),
      },
      encoding: "utf8",
      timeout: 20_000,
    });
  const store = Ledger.open(state);
  store.reserve(TRIAL_LIMIT, TRIAL_LIMIT);
  store.close();

  const check = run("check", true);
  assert.equal(check.status, 1);
  assert.doesNotMatch(check.stderr, /DISPATCHED/);
  assert.match(check.stdout, /spending limit/);
  assert.match(run("status", true).stdout, /\$1\.20 of \$1\.20/);
  assert.doesNotMatch(run("status", false).stdout, /trial limit/);
  assert.match(run("status", true).stdout, /\$0\.00 of \$1\.20/);
});
