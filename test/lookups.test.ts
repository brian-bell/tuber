import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { Bot } from "../src/bot.js";
import { ChatMemory } from "../src/chat/memory.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { parseEngineOutput, type RunEngine } from "../src/last30/engine.js";
import { Ledger } from "../src/ledger.js";
import { checkKey } from "../src/model/checks.js";
import { parseSpec, type ModelSpec } from "../src/model/providers.js";
import type { Search } from "../src/research/brave.js";
import { RESEARCH_LIMITS } from "../src/research/limits.js";
import type { GoogleCalls } from "../src/videos.js";
import { config, FakeChat, Library, OWNER } from "./fakes.js";
import { says } from "./models.js";
import { fixture } from "./sources.js";

// Intent: the captain's ask in TUBE-139's approved plan, part durable-lookups: "a web or 30-day question running when the bot restarts is
// answered afterwards, or the owner is told why not". Each test names its numbered check from that plan. A restart is simulated by stopping a
// bot as the service does when told to stop, which cuts its lookup off, and opening a new one over the same state folder.

const NOW = Date.parse("2026-12-20T01:00:00.000Z");
const spec = parseSpec("anthropic/claude-opus-5.5")!;
const PAGE = "https://example.com/service/status";
const MARKER = "zebra-passage-marker-4c1d9a";
const QUESTION = "what does the service status page say right now?";
const youtube = JSON.parse(fixture("last30/youtube-home-assistant.json")) as { search: unknown; videos: unknown };

const html = (title: string, ...paragraphs: string[]) => `<!doctype html><html><head><title>${title}</title></head><body><main>${paragraphs.map((text) => `<p>${text}</p>`).join("")}</main></body></html>`;
const never = (signal: AbortSignal | undefined) =>
  new Promise<never>((_, reject) => {
    if (signal?.aborted) reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
const until = async (check: () => boolean, what: string, ms = 15_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

// A test that fails while a bot still listens must not leave it running, or the runner never ends.
const running = new Set<() => Promise<void>>();
after(async () => {
  for (const end of [...running]) await end();
});

// The outside the bot talks to, which outlives each simulated process: what Brave was asked, what pages were opened, what the reader and the
// 30-day engine were asked, and where each one is told to hang.
class Scene {
  readonly dir = mkdtempSync(join(tmpdir(), "tuber-lookups-"));
  readonly searched: string[] = [];
  readonly opened: string[] = [];
  readonly readers: string[] = [];
  readonly engineRuns: string[] = [];
  chatMessageId = 100;
  // Brave answers the first query at once with a page that no rule ranks as a primary source, so a second, "official" search follows it.
  hangSearch: (query: string) => boolean = () => false;
  hangPage = false;
  hangReader = false;
  hangEngine = false;
  holdAnswer: Promise<void> | undefined;

  search: Search = async (query, signal) => {
    this.searched.push(query);
    if (this.hangSearch(query)) await never(signal);
    return [{ url: PAGE }];
  };

  boot(updates: (chat: FakeChat) => ReturnType<FakeChat["says"]>[] = () => [], options: { when?: () => boolean; retryMs?: number } = {}) {
    const settings = config({ TUBER_SEARCH: "on", TUBER_BRAVE_API_KEY: "brave-test-000000", TUBER_TELEGRAM_TOKEN: "7001:test", TUBER_STATE_DIR: this.dir });
    const store = Ledger.open(this.dir);
    store.recordCheck(spec.id, checkKey(settings, spec), true, "2026-12-15T00:00:00Z");
    const chat = new FakeChat();
    chat.messageId = this.chatMessageId;
    const batch = updates(chat);
    this.chatMessageId = chat.messageId;
    chat.getUpdates = async (_offset, signal) => {
      if (batch.length > 0 && (options.when?.() ?? true)) return batch.splice(0);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 50);
        signal?.addEventListener("abort", () => (clearTimeout(timer), resolve(undefined)), { once: true });
      });
      return [];
    };
    const library = new Library();
    const model = new MockLanguageModelV4({
      doGenerate: async ({ prompt, abortSignal }) => {
        const system = JSON.stringify(prompt[0]);
        const sent = (prompt.at(-1)!.content as { text: string }[]).map((part) => part.text).join("");
        if (system.includes("Decide whether a public web page")) return says(JSON.stringify({ look: true, words: "service status" }));
        if (system.includes("numbered passages")) {
          this.readers.push(sent);
          if (this.hangReader) await never(abortSignal);
          await this.holdAnswer;
          const line = sent.split("\n").find((row) => /^S\d+\.\d+: /.test(row) && row.includes("operational"))!;
          return says(JSON.stringify({ claims: [{ text: "The service is operational", spans: [line.slice(0, line.indexOf(":"))] }], conflicts: [] }));
        }
        if (system.includes("name Reddit communities")) return says('{"subreddits": ["homeassistant"]}');
        if (system.includes("summarize what happened")) {
          const number = /^\[(\d+)\] .*Critical security update in Home Assistant 2026\.12\.2/m.exec(sent)![1];
          return says(JSON.stringify({ lead: { text: "Home Assistant 2026.12.2, a critical security update, came out in December.", cites: [Number(number)] }, claims: [] }));
        }
        return says("Chat reply.");
      },
    });
    const engine: RunEngine = async (request, signal) => {
      this.engineRuns.push(request.topic);
      if (this.hangEngine) await never(signal);
      return parseEngineOutput(fixture("last30/engine-home-assistant.json"), NOW);
    };
    const google: GoogleCalls = {
      call: async <T>(url: string) => (new URL(url).pathname.endsWith("/search") ? youtube.search : new URL(url).pathname.endsWith("/videos") ? youtube.videos : { items: [] }) as T,
    };
    const feed = (async (input: string | URL | Request) => new Response(String(input).startsWith("https://news.google.com/") ? fixture("last30/google-news-home-assistant.xml") : fixture("last30/bing-news-home-assistant.xml"))) as typeof fetch;
    const bot = new Bot({
      config: settings,
      chat,
      client: library,
      importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
      gate: new DeleteGate(library, store, settings.readingLiteUrl, () => NOW),
      ledger: store,
      ownerId: OWNER,
      modelFor: (_spec: ModelSpec) => ({ model, reasoning: "low" as const }),
      web: {
        search: this.search,
        resolve: async () => ["93.184.216.34"],
        researchPage: async (url, signal) => {
          this.opened.push(url);
          if (this.hangPage) await never(signal);
          return { url, body: html("Service status", `All systems are operational today. ${MARKER}`), contentType: "text/html", status: 200 };
        },
      },
      last30: { engine, installed: () => true, fetch: feed, google },
      now: () => NOW,
      kernelDir: this.dir,
      kernelOptions: { retryMs: options.retryMs ?? 50 },
      fatal: (err) => assert.fail(String(err)),
    });
    const stop = new AbortController();
    const listening = (async () => {
      await bot.openKernel();
      await bot.listen(stop.signal);
    })();
    let ended: Promise<void> | undefined;
    // Stops the bot as the service does when told to stop, then lets go of the ledger.
    const end = () =>
      (ended ??= (async () => {
        stop.abort();
        await listening.catch(() => {});
        store.close();
        running.delete(end);
      })());
    running.add(end);
    return { bot, chat, store, end };
  }
}

const lookupRows = (dir: string): number => {
  const store = Ledger.open(dir);
  try {
    return store.pendingLookups("7001").length;
  } finally {
    store.close();
  }
};

test("plan check 1: a web lookup cut off after its first search resumes, the two runs spend at most two Brave searches, and the answer is sent once under its question", async () => {
  const scene = new Scene();
  scene.hangSearch = (query) => query.endsWith(" official");
  let asked = 0;
  const first = scene.boot((chat) => {
    const update = chat.says(QUESTION);
    asked = update.message!.message_id;
    return [update];
  });
  await until(() => scene.searched.length === 2, "the first run's second search");
  await first.end();
  const query = scene.searched[0]!;
  assert.deepEqual(scene.searched, [query, `${query} official`]);
  assert.equal(first.chat.texts[0], `Looking up “${query}”.`);
  assert.ok(!first.chat.texts.some((text) => /operational/.test(text)));
  assert.equal(lookupRows(scene.dir), 1);

  scene.hangSearch = () => false;
  const second = scene.boot();
  await until(() => second.chat.sent.length === 1, "the answer");
  await second.end();
  assert.match(second.chat.texts[0]!, /The service is operational \[1\]/);
  assert.equal(second.chat.sent[0]!.replyTo, asked);
  // The first run's search was not made again, and the second run was not allowed a third: two searches were spent in all.
  assert.deepEqual(scene.searched, [query, `${query} official`]);
  const store = Ledger.open(scene.dir);
  assert.equal(store.reserveSearch(NOW, RESEARCH_LIMITS.searchesPerTurn + 1, RESEARCH_LIMITS.windowMs), true, "the ledger spent fewer than three");
  assert.equal(store.pendingLookups("7001").length, 0);
  store.close();

  const third = scene.boot();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await third.end();
  assert.deepEqual(third.chat.texts, [], "nothing is sent after the answer");
});

test("plan check 2: a lookup cut off twice sends one line and starts no third run", async () => {
  const scene = new Scene();
  scene.hangPage = true;
  let asked = 0;
  const first = scene.boot((chat) => {
    const update = chat.says(QUESTION);
    asked = update.message!.message_id;
    return [update];
  });
  await until(() => scene.opened.length === 1, "the first run's page");
  await first.end();
  const second = scene.boot();
  await until(() => scene.opened.length === 2, "the second run's page");
  await second.end();
  assert.deepEqual(second.chat.texts, [], "a resumed run says nothing of its own");

  const third = scene.boot();
  await until(() => third.chat.sent.length === 1, "the one line");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await third.end();
  assert.match(third.chat.texts[0]!, /A restart cut off your lookup twice/);
  assert.equal(third.chat.sent[0]!.replyTo, asked);
  assert.equal(third.chat.sent.length, 1);
  assert.equal(scene.opened.length, 2, "no third run opened a page");
  assert.equal(scene.searched.length, 2, "both searches were made by the first run alone");
  assert.equal(lookupRows(scene.dir), 0);

  const fourth = scene.boot();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await fourth.end();
  assert.deepEqual(fourth.chat.texts, []);
});

test("plan check 3: /new typed before a resumed lookup ends sends and keeps nothing", async () => {
  const scene = new Scene();
  scene.hangPage = true;
  const first = scene.boot((chat) => [chat.says(QUESTION)]);
  await until(() => scene.opened.length === 1, "the first run's page");
  await first.end();

  // The resumed run is at its page when /new arrives.
  const second = scene.boot((chat) => [chat.says("/new")], { when: () => scene.opened.length === 2 });
  await until(() => second.chat.sent.length >= 1, "the reply to /new");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await second.end();
  assert.equal(second.chat.texts.length, 1);
  assert.match(second.chat.texts[0]!, /^Started a new conversation/);
  const store = Ledger.open(scene.dir);
  assert.equal(store.pendingLookups("7001").length, 0);
  assert.equal(new ChatMemory(store.database).turns(OWNER, NOW).length, 0);
  store.close();
});

test("plan check 4: a page passage's marker string is nowhere in session.sqlite, nor the question's words", async () => {
  const scene = new Scene();
  scene.hangReader = true;
  const first = scene.boot((chat) => [chat.says(QUESTION)]);
  await until(() => scene.readers.length === 1, "the reader to have been sent the passage");
  assert.ok(scene.readers[0]!.includes(MARKER), "the passage reached the reader");
  await first.end();
  assert.equal(lookupRows(scene.dir), 1, "the unfinished lookup is in the ledger, not in a file the library keeps");
  const files = readdirSync(scene.dir).filter((name) => name.startsWith("session.sqlite") || name.startsWith("kernel.lock"));
  assert.ok(files.includes("session.sqlite"));
  for (const name of files) {
    const bytes = readFileSync(join(scene.dir, name));
    assert.ok(!bytes.includes(MARKER), `${name} holds the passage`);
    assert.ok(!bytes.includes(scene.searched[0]!), `${name} holds the search words`);
  }
});

test("plan check 5: a 30-day question cut off mid-run starts its engine run once more and answers once", async () => {
  const scene = new Scene();
  scene.hangEngine = true;
  let asked = 0;
  const first = scene.boot((chat) => {
    const update = chat.says("/last30days home assistant");
    asked = update.message!.message_id;
    return [update];
  });
  await until(() => scene.engineRuns.length === 1, "the first engine run");
  await first.end();
  assert.match(first.chat.texts[0]!, /^Researching the last 30 days of that\./);
  assert.equal(first.chat.sent.length, 1);

  scene.hangEngine = false;
  const second = scene.boot();
  await until(() => second.chat.sent.length === 1, "the answer");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await second.end();
  assert.deepEqual(scene.engineRuns, ["home assistant", "home assistant"]);
  assert.equal(second.chat.sent.length, 1);
  assert.match(second.chat.texts[0]!, /^Last 30 days: home assistant/);
  assert.equal(second.chat.sent[0]!.replyTo, asked);
  assert.equal(lookupRows(scene.dir), 0);
});

test("plan check 6: a resumed lookup waits for a routine's run that holds its service, then runs", async () => {
  const scene = new Scene();
  scene.hangPage = true;
  const first = scene.boot((chat) => [chat.says(QUESTION)]);
  await until(() => scene.opened.length === 1, "the first run's page");
  await first.end();
  scene.hangPage = false;

  const timer = Ledger.open(scene.dir);
  const routine = timer.holdWeb("browser", "routine", NOW, 240_000);
  assert.ok("token" in routine, "the routine took the browser the cut-off lookup had let go of");
  const second = scene.boot();
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(scene.opened.length, 1, "the resumed lookup opened nothing while the routine held the browser");
  assert.equal(second.chat.sent.length, 0);
  timer.releaseWeb("browser", "routine", (routine as { token: string }).token);
  await until(() => second.chat.sent.length === 1, "the answer after the routine let go");
  await second.end();
  timer.close();
  assert.match(second.chat.texts[0]!, /The service is operational \[1\]/);
  assert.equal(scene.opened.length, 2);
});
