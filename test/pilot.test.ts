import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Bot } from "../src/bot.js";
import { editsDigest } from "../src/build/check.js";
import type { LauncherReply } from "../src/build/claude.js";
import { PILOT_LIMITS } from "../src/build/pilot.js";
import { BuildQueue } from "../src/build/queue.js";
import { setupBuild } from "../src/build/setup.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { Ledger } from "../src/ledger.js";
import { config, FakeChat, Library, OWNER } from "./fakes.js";
import { goodEdits } from "./skill-fixture.js";

// Intent: the approved pilot of the build route, before the route is ever on: one
// build the owner types, with the launcher request at most six calls and 15 minutes,
// nothing published, and nothing left that a later `on` could start. The provider's
// own fields, the times and the outcomes are kept; the owner's words are not.

const BASE = "0123456789abcdef0123456789abcdef01234567";
const PILOT = "pl_0123456789ab";
const ticket = (until = Date.now() + 60_000, codingMs = 600_000, id = PILOT) => ({ TUBER_BUILD: "pilot", TUBER_BUILD_BASE: BASE, TUBER_BUILD_PILOT: `${id}:${until}:${codingMs}` });
const PROVIDER = { sent: true, signIn: "oauth", limits: [{ status: "allowed", isUsingOverage: false, overageStatus: "rejected", overageDisabledReason: "org_level_disabled" }], ms: 1200 };
const answer = (output: unknown): LauncherReply => ({ ok: true, output, provider: PROVIDER });

// A service on a socket, as systemd gives one a connection: each request line gets the next answer.
async function serve(reply: (request: string) => unknown): Promise<{ path: string; requests: string[]; server: Server }> {
  const path = join(mkdtempSync(join(tmpdir(), "pilot-sock-")), "s.sock");
  const requests: string[] = [];
  const server = createServer((socket) => {
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk;
      if (!text.endsWith("\n")) return;
      requests.push(text);
      socket.end(`${JSON.stringify(reply(text))}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, requests, server };
}

// The bot as `tuber bot` sets it up with this environment, its two build services on real sockets.
async function start(t: TestContext, options: { env: NodeJS.ProcessEnv; dir?: string; launch?: () => LauncherReply; passes?: boolean }) {
  const launcher = await serve(options.launch ?? (() => answer(goodEdits())));
  const checker = await serve((request) => ({ ok: true, passed: options.passes ?? true, diagnostics: "", base: BASE, editsDigest: editsDigest(JSON.parse(request)) }));
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "pilot-ledger-"));
  const store = Ledger.open(dir);
  const chat = new FakeChat();
  const settings = config({ TUBER_TELEGRAM_TOKEN: "424242:test-token-000000", TUBER_STATE_DIR: dir, TUBER_CLAUDE_SOCKET: launcher.path, TUBER_BUILD_CHECK_SOCKET: checker.path, ...options.env });
  const { build, stop } = setupBuild(settings, store, chat);
  stop();
  const library = new Library();
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate: new DeleteGate(library, store, settings.readingLiteUrl),
    ledger: store,
    ownerId: OWNER,
    ...(build ? { build } : {}),
  });
  const queue = new BuildQueue(store.database);
  const job = () => {
    const row = store.database.prepare("SELECT id FROM build_jobs ORDER BY rowid DESC LIMIT 1").get();
    return row && queue.get(String(row.id), OWNER);
  };
  // Runs the route until the newest job has ended.
  const drain = async () => {
    const abort = new AbortController();
    const draining = build!.drain(abort.signal);
    const until = Date.now() + 10_000;
    while (["queued", "running"].includes(job()?.state ?? "") && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
    abort.abort();
    await draining;
  };
  let open = true;
  const close = () => {
    if (!open) return;
    open = false;
    launcher.server.close();
    checker.server.close();
    store.close();
  };
  t.after(close);
  return { bot, build, chat, store, queue, dir, job, drain, launcher, close };
}

test("a pilot makes the owner's one typed build, keeps what its call and check came to, and refuses a second build after a restart too", async (t) => {
  const first = await start(t, { env: ticket() });
  await first.bot.handle(first.chat.says("/build number the links in my text"));
  await first.drain();
  assert.equal(first.job()!.state, "checked");
  const steps = first.store.database.prepare("SELECT kind, outcome, ms, provider FROM build_pilot_steps ORDER BY id").all().map((row) => ({ ...row }));
  assert.deepEqual(steps.map(({ kind, outcome }) => [kind, outcome]), [["call", "answer"], ["check", "passed"]]);
  assert.deepEqual(JSON.parse(String(steps[0]!.provider)), PROVIDER);
  assert.ok(steps.every((step) => Number.isInteger(step.ms)));
  assert.doesNotMatch(JSON.stringify(steps), /number the links/);
  const id = first.job()!.id;
  await first.bot.handle(first.chat.says("/build another skill"));
  assert.match(first.chat.texts.at(-1)!, /one build was already used/);
  first.close();

  const again = await start(t, { env: ticket(), dir: first.dir });
  again.chat.messageId = first.chat.messageId;
  await again.bot.handle(again.chat.says("/build another skill"));
  assert.match(again.chat.texts.at(-1)!, /one build was already used/);
  assert.equal(again.job()!.id, id, "no second job");
});

test("a pilot's build gets the calls its own request left of six, and stops there", async (t) => {
  const pilot = await start(t, { env: ticket(), passes: false });
  await pilot.bot.handle(pilot.chat.says("/build number the links in my text"));
  await pilot.drain();

  assert.equal(pilot.launcher.requests.length, 5);
  assert.equal(PILOT_LIMITS.calls, 6);
  assert.match(pilot.chat.texts.at(-1)!, /did not pass its check in 5 Claude calls/);
});

test("a pilot stops at the first sign-in, limit or paid-use answer, and says which in its record", async (t) => {
  for (const stop of ["auth", "quota", "overage"] as const) {
    const provider = { sent: true, signIn: "oauth", limits: [{ status: "allowed", overageStatus: "allowed" }], ms: 5 };
    const pilot = await start(t, { env: ticket(), launch: () => ({ ok: false, stop, message: "stopped", provider }) });
    await pilot.bot.handle(pilot.chat.says("/build number the links in my text"));
    await pilot.drain();

    assert.equal(pilot.launcher.requests.length, 1, stop);
    const step = pilot.store.database.prepare("SELECT outcome, provider FROM build_pilot_steps").get()!;
    assert.equal(step.outcome, stop);
    assert.deepEqual(JSON.parse(String(step.provider)), provider);
  }
});

test("a pilot publishes nothing, even where the publication settings are all set", async (t) => {
  const settings = { TUBER_PUBLISH: "confirm-diff", TUBER_PUBLISH_PERMIT_KEY: "k".repeat(40) };
  const pilot = await start(t, { env: { ...ticket(), ...settings } });
  await pilot.bot.handle(pilot.chat.says("/build number the links in my text"));
  await pilot.drain();
  const { id, digest } = pilot.job()!;
  await pilot.bot.handle(pilot.chat.says(`/build diff ${id}`));
  await pilot.bot.handle(pilot.chat.says(`/build publish ${id} ${digest!.slice(0, 8)}`));

  assert.match(pilot.chat.texts.at(-1)!, /Publishing is off/);
  assert.equal(pilot.queue.publication(id), undefined);
});

test("a request after the pilot's time makes no job, and a ticket that is missing, malformed or wider than a pilot leaves the route off", async (t) => {
  const late = await start(t, { env: ticket(Date.now() - 1) });
  await late.bot.handle(late.chat.says("/build number the links in my text"));
  assert.match(late.chat.texts.at(-1)!, /time for the pilot's one build has passed/);
  assert.equal(late.job(), undefined);

  const minute = 60_000;
  const wrong: [string, NodeJS.ProcessEnv][] = [
    ["no ticket", { TUBER_BUILD: "pilot", TUBER_BUILD_BASE: BASE }],
    ["no base", { ...ticket(), TUBER_BUILD_BASE: "main" }],
    ["a window of an hour", ticket(Date.now() + 60 * minute)],
    ["16 minutes of coding", ticket(Date.now() + minute, 16 * minute)],
    ["no coding time", ticket(Date.now() + minute, 0)],
    ["another id", ticket(Date.now() + minute, minute, "pl_x")],
  ];
  for (const [name, env] of wrong) {
    const off = await start(t, { env });
    assert.equal(off.build, undefined, name);
  }
});

test("a job its pilot left waiting or cut off is closed when the bot next starts, and turning the route on does not start it", async (t) => {
  for (const started of [false, true]) {
    const pilot = await start(t, { env: ticket() });
    // A job from another time waits too: it is neither started by the pilot nor closed with it.
    const other = pilot.queue.enqueue({ source: "telegram:1:1", ownerId: OWNER, chatId: OWNER, ask: "an earlier request" }, Date.now() - 1_000);
    await pilot.bot.handle(pilot.chat.says("/build number the links in my text"));
    const id = pilot.job()!.id;
    if (started) {
      const claimed = pilot.queue.claim(Date.now(), PILOT);
      assert.equal(claimed.kind === "job" && claimed.job.id, id, "the pilot starts its own job and no other");
    }
    pilot.close();

    const on = await start(t, { env: { TUBER_BUILD: "on", TUBER_BUILD_BASE: BASE }, dir: pilot.dir });
    assert.equal(on.queue.get(id, OWNER)!.state, "stopped");
    assert.equal(other.kind === "queued" && on.queue.get(other.job.id, OWNER)!.state, "queued");
  }
});
