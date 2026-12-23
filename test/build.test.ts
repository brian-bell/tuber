import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Bot } from "../src/bot.js";
import type { LauncherReply } from "../src/build/claude.js";
import { cleanDiagnostics, editsDigest, type Checker } from "../src/build/check.js";
import type { Launcher } from "../src/build/clients.js";
import { parseEdits, patchDigest, renderPatch, type Edits } from "../src/build/edits.js";
import { BUILD_LIMITS } from "../src/build/limits.js";
import { firstPrompt } from "../src/build/prompt.js";
import { BuildQueue, type Claimed, type Job } from "../src/build/queue.js";
import { TeardownHold } from "../src/build/wire.js";
import { BuildService, expireBuilds } from "../src/build/service.js";
import { setupBuild } from "../src/build/setup.js";
import { parseCommand } from "../src/command.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { Ledger } from "../src/ledger.js";
import { checkExamples, loadSkills, SKILLS_DIR } from "../src/skills/registry.js";
import { checkKey } from "../src/model/checks.js";
import { parseSpec } from "../src/model/providers.js";
import { config, FakeChat, ledger as freshLedger, Library, OWNER } from "./fakes.js";
import { startService, type Service } from "./skill-service.js";

// Intent: the TUBE-40 plan's Telegram queue, "an owner-only /build command in
// the private chat, durably deduplicated", with status and cancel, and the
// runner's limits: one active job, five launcher calls and 15 minutes per job,
// two starts per rolling day, a stop on quota or authentication, no other
// provider, and a checked local patch as the end of a job.

let service: Service;
before(async () => {
  service = await startService();
});
after(() => service.close());

// A skill that adds up: it is run against its own examples by the stand-in check.
const GOOD: Edits = {
  slug: "first-links",
  files: [
    {
      path: "manifest.json",
      content: JSON.stringify({
        schema: 1,
        slug: "first-links",
        version: "1.0.0",
        title: "First links",
        description: "Lists the first three distinct links in your text. Saves nothing.",
        effect: "preview",
        input: { maxChars: 20000 },
        steps: [{ op: "extract-links" }, { op: "unique" }, { op: "take", count: 3 }, { op: "number" }],
        examples: "examples.json",
      }),
    },
    {
      path: "examples.json",
      content: JSON.stringify({
        examples: [
          {
            name: "only the first three links are listed",
            input: "https://a.com/1 https://a.com/2 https://a.com/1 https://b.com/3 https://c.com/4",
            output: ["1. https://a.com/1", "2. https://a.com/2", "3. https://b.com/3"],
          },
        ],
      }),
    },
  ],
};

const BASE = "0123456789abcdef0123456789abcdef01234567";

// What the offline VM does, in this process: the files go into a skills folder
// and every example runs. It proves the host's handling, not the VM or which
// image it ran.
function localChecker(): Checker {
  return async (edits) => {
    const answer = (passed: boolean, diagnostics: string) => ({ ok: true as const, passed, diagnostics, base: BASE, editsDigest: editsDigest(edits) });
    const root = mkdtempSync(join(tmpdir(), "tuber-check-"));
    mkdirSync(join(root, edits.slug));
    for (const file of edits.files) writeFileSync(join(root, edits.slug, file.path), file.content);
    const library = loadSkills(service.transform, root);
    if (library.problems.length) return answer(false, library.problems.map((p) => p.reason).join("; "));
    const failures = (await Promise.all(library.skills.map((skill) => checkExamples(skill, service.transform)))).flat();
    return answer(failures.length === 0, failures.join("\n"));
  };
}

const answers = (...edits: unknown[]): { launcher: Launcher; prompts: string[] } => {
  const prompts: string[] = [];
  let at = 0;
  return {
    prompts,
    launcher: async (request) => {
      prompts.push(request.prompt);
      const next = edits[Math.min(at++, edits.length - 1)];
      return { ok: true, output: next } satisfies LauncherReply;
    },
  };
};

// GOOD as the build service sees it, with its manifest rewritten as parseEdits writes it.
function parseGood(): Edits {
  const parsed = parseEdits(GOOD, new Set());
  assert.equal(parsed.ok, true);
  return (parsed as { edits: Edits }).edits;
}

function setup(options: { retryMs?: number; hold?: TeardownHold; launcher?: Launcher; checker?: Checker; build?: boolean; ledger?: Ledger; now?: () => number; wallMs?: number; kernelDir?: string } = {}) {
  const store = options.ledger ?? freshLedger();
  const chat = new FakeChat();
  const library = new Library();
  const settings = config({ TUBER_TELEGRAM_TOKEN: "424242:test-token-000000" });
  const state = mkdtempSync(join(tmpdir(), "tuber-state-"));
  const launched: unknown[] = [];
  const launcher: Launcher = options.launcher ?? (async (request, signal) => (launched.push(request), answers(GOOD).launcher(request, signal)));
  const queue = new BuildQueue(store.database);
  const build = new BuildService({
    queue,
    launcher,
    checker: options.checker ?? localChecker(),
    chat,
    stateDir: state,
    skillsDir: SKILLS_DIR,
    base: BASE,
    ...(options.hold ? { hold: options.hold } : {}),
    ...(options.retryMs ? { retryMs: options.retryMs } : {}),
    ...(options.wallMs ? { wallMs: options.wallMs } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate: new DeleteGate(library, store, settings.readingLiteUrl),
    ledger: store,
    ownerId: OWNER,
    ...(options.build === false ? {} : { build }),
    ...(options.kernelDir ? { kernelDir: options.kernelDir } : {}),
  });
  return { bot, chat, store, queue, build, launched, state };
}

// The job the queue starts next; the test fails if it starts none.
function take(queue: BuildQueue, now = Date.now()): Job {
  const claimed = queue.claim(now);
  assert.equal(claimed.kind, "job");
  return (claimed as Extract<Claimed, { kind: "job" }>).job;
}

const jobs = (store: Ledger): number => Number(store.database.prepare("SELECT COUNT(*) AS n FROM build_jobs").get()!.n);

test("only the owner's typed /build in the private chat, with the route on, makes a job", async () => {
  const { bot, chat, store, launched } = setup();

  await bot.handle(chat.says("/build a skill that lists links", 999));
  await bot.handle(chat.says("/build a skill that lists links", OWNER, "group"));
  const forwarded = chat.says("/build a skill that lists links");
  forwarded.message!.forward_origin = { type: "user" };
  await bot.handle(forwarded);
  await bot.handle(chat.says("please build me a skill that lists links"));
  await bot.handle(chat.says("build a skill that lists links"));
  await bot.handle(chat.says("/build"));
  await bot.handle(chat.says("/build status"));

  assert.equal(jobs(store), 0);
  assert.deepEqual(launched, []);
  assert.match(chat.texts.join("\n"), /not from a forwarded or inline-bot message/);

  const off = setup({ build: false });
  await off.bot.handle(off.chat.says("/build a skill that lists links"));
  assert.deepEqual(off.chat.texts, ["Building is off on this install."]);
  assert.equal(jobs(off.store), 0);
});

// Intent: TUBE-139's approved plan, part durable-intake, check 7: "a replayed /build update starts no second job".
test("plan check 7: a /build update the kernel runs again after a restart starts no second job", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-ledger-"));
  const first = setup({ ledger: Ledger.open(dir) });
  const update = first.chat.says("/build list the first links");
  await first.bot.handle(update);
  assert.equal(jobs(first.store), 1);
  // The job has ended, so only the update's own key, and not a live job, can stop a second one.
  const made = first.store.database.prepare("SELECT id FROM build_jobs").get()!;
  assert.equal(first.queue.cancel(String(made.id), OWNER, Date.now()).kind, "cancelled");
  // The last process died after the job was queued and the update saved, before it was answered.
  first.store.admitUpdate("424242", "telegram_offset:424242", update.update_id, JSON.stringify(update));
  first.store.close();

  const reopened = Ledger.open(dir);
  const second = setup({ ledger: reopened, kernelDir: dir });
  const stop = new AbortController();
  second.chat.getUpdates = async (_offset, signal) => {
    await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
    return [];
  };
  const send = second.chat.sendMessage.bind(second.chat);
  second.chat.sendMessage = async (chatId, text, options) => {
    const id = await send(chatId, text, options);
    setTimeout(() => stop.abort(), 100);
    return id;
  };
  await second.bot.openKernel();
  await second.bot.listen(stop.signal);

  assert.equal(jobs(reopened), 1);
  assert.match(second.chat.texts[0]!, /bj_[0-9a-f]{12}/);
  assert.equal(second.chat.texts.length, 1);
  assert.deepEqual(reopened.pendingUpdates("424242"), []);
});

// Intent: the review of TUBE-139's durable-intake change: a redelivered update is dropped before the build route sees it, so one the queue refused
// when it was full does not make a job once there is room.
test("a redelivered /build update the full queue refused makes no job when room appears", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-ledger-"));
  const w = setup({ ledger: Ledger.open(dir), kernelDir: dir });
  for (let i = 0; i < BUILD_LIMITS.waiting; i++) await w.bot.handle(w.chat.says(`/build job number ${i} of the full queue`));
  assert.equal(jobs(w.store), BUILD_LIMITS.waiting);
  const overflow = w.chat.says("/build one more than fits");
  let release!: () => void;
  const room = new Promise<void>((resolve) => (release = resolve));
  let polls = 0;
  w.chat.getUpdates = async (_offset, signal) => {
    polls++;
    if (polls === 1) return [overflow];
    if (polls === 2) {
      await room;
      return [overflow];
    }
    await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
    return [];
  };
  const stop = new AbortController();
  await w.bot.openKernel();
  const listening = w.bot.listen(stop.signal);
  for (let i = 0; i < 200 && !w.chat.texts.some((text) => /builds are already waiting/.test(text)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(w.chat.texts.some((text) => /builds are already waiting/.test(text)), "the full queue refused the update");
  const waiting = w.store.database.prepare("SELECT id FROM build_jobs ORDER BY rowid LIMIT 1").get()!;
  assert.equal(w.queue.cancel(String(waiting.id), OWNER, Date.now()).kind, "cancelled");
  release();
  await new Promise((resolve) => setTimeout(resolve, 400));
  stop.abort();
  await listening;
  assert.equal(jobs(w.store), BUILD_LIMITS.waiting, "the redelivered update made no job");
  assert.equal(w.chat.texts.filter((text) => /builds are already waiting/.test(text)).length, 1);
});

test("a request longer than the limit makes no job", async () => {
  const { bot, chat, store } = setup();

  await bot.handle(chat.says(`/build ${"x".repeat(BUILD_LIMITS.askChars + 1)}`));

  assert.equal(jobs(store), 0);
  assert.match(chat.texts[0]!, /Keep the request/);
});

test("the same update, or the same request while its job is live, is one job, and it survives a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-ledger-"));
  const first = setup({ ledger: Ledger.open(dir) });
  const update = first.chat.says("/build list the first links");

  await first.bot.handle(update);
  await first.bot.handle(update);
  const repeat = first.chat.says("/build  List the first   links ");
  await first.bot.handle(repeat);
  first.store.close();

  const reopened = Ledger.open(dir);
  const second = setup({ ledger: reopened });
  await second.bot.handle(update);

  assert.equal(jobs(reopened), 1);
  // A redelivery after the job has ended is still that update, not a new ask.
  assert.equal(second.queue.cancel(/bj_[0-9a-f]{12}/.exec(first.chat.texts[0]!)![0], OWNER, Date.now()).kind, "cancelled");
  await second.bot.handle(update);
  assert.equal(jobs(reopened), 1);
  assert.match(second.chat.texts[1]!, /already handled\. bj_[0-9a-f]{12} was cancelled/);
  // The update that joined the live job is remembered too.
  await second.bot.handle(repeat);
  assert.equal(jobs(reopened), 1);
  assert.match(second.chat.texts[2]!, /already handled\. bj_[0-9a-f]{12} was cancelled/);
  const id = /bj_[0-9a-f]{12}/.exec(first.chat.texts[0]!)![0];
  assert.match(first.chat.texts[1]!, new RegExp(`already queued as ${id}`));
  assert.match(first.chat.texts[2]!, new RegExp(`already queued as ${id}`));
  assert.match(second.chat.texts[0]!, new RegExp(`already queued as ${id}`));
});

test("a fourth waiting request is refused", async () => {
  const { bot, chat, store } = setup();
  for (const ask of ["one", "two", "three", "four"]) await bot.handle(chat.says(`/build ${ask}`));

  assert.equal(jobs(store), BUILD_LIMITS.waiting);
  assert.match(chat.texts[3]!, /already waiting/);
});

test("a build ends as a checked patch that applies to a clean checkout, and says nothing public", async () => {
  const { bot, chat, queue, build, state } = setup();
  await bot.handle(chat.says("/build list the first three links"));
  const id = /bj_[0-9a-f]{12}/.exec(chat.texts[0]!)![0];

  await build.run(take(queue));

  const job = queue.get(id, OWNER)!;
  assert.equal(job.state, "checked");
  assert.equal(job.calls, 1);
  const patch = readFileSync(join(state, "builds", id, "patch.diff"), "utf8");
  assert.equal(job.digest, patchDigest(patch));
  assert.equal(statSync(join(state, "builds", id, "patch.diff")).mode & 0o777, 0o600);
  assert.equal(statSync(join(state, "builds", id)).mode & 0o777, 0o700);

  // The patch is what git itself takes, and adds only that skill's three paths.
  const repo = mkdtempSync(join(tmpdir(), "tuber-repo-"));
  writeFileSync(join(repo, "patch.diff"), patch);
  spawnSync("git", ["init", "-q"], { cwd: repo });
  const apply = spawnSync("git", ["apply", "--check", "--numstat", "patch.diff"], { cwd: repo, encoding: "utf8" });
  assert.equal(apply.status, 0, apply.stderr);
  assert.deepEqual(
    apply.stdout.trim().split("\n").map((line) => line.split("\t")[2]).sort(),
    ["src/skills/generated/first-links/examples.json", "src/skills/generated/first-links/manifest.json"],
  );
  assert.match(chat.texts.at(-1)!, /Nothing is published/);
  assert.match(build.status(id, OWNER), /checked patch is kept on this machine/);
});

test("status and cancel answer only about the owner's own job, and a finished job stays finished", async () => {
  const { bot, chat, queue, build } = setup();
  await bot.handle(chat.says("/build list the first three links"));
  const id = /bj_[0-9a-f]{12}/.exec(chat.texts[0]!)![0];

  await bot.handle(chat.says("/build status bj_000000000000"));
  assert.equal(chat.texts.at(-1), "I have no build bj_000000000000.");
  assert.equal(build.status(id, OWNER + 1), `I have no build ${id}.`);
  assert.equal(build.cancel(id, OWNER + 1), `I have no build ${id}.`);
  assert.equal(queue.get(id, OWNER)!.state, "queued");

  await bot.handle(chat.says(`/build status ${id}`));
  assert.match(chat.texts.at(-1)!, /waiting for its turn/);
  await bot.handle(chat.says(`/build cancel ${id}`));
  await bot.handle(chat.says(`/build cancel ${id}`));

  assert.equal(chat.texts.at(-2), `${id} is cancelled.`);
  assert.match(chat.texts.at(-1)!, /had already ended/);
  assert.equal(queue.claim(Date.now()).kind, "none");
});

test("cancelling a running job ends its Claude call, and nothing is made or sent for it", async () => {
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  let aborted = false;
  const launcher: Launcher = (_request, signal) =>
    new Promise((resolve) => {
      started();
      signal.addEventListener("abort", () => {
        aborted = true;
        resolve({ ok: false, stop: "cancelled", message: "cancelled" });
      });
    });
  const { bot, chat, queue, build, state } = setup({ launcher });
  await bot.handle(chat.says("/build list the first three links"));
  const id = /bj_[0-9a-f]{12}/.exec(chat.texts[0]!)![0];
  const done = build.run(take(queue));
  await running;
  await bot.handle(chat.says(`/build cancel ${id}`));
  await done;

  assert.equal(aborted, true);
  assert.equal(queue.get(id, OWNER)!.state, "cancelled");
  assert.equal(existsSync(join(state, "builds", id)), false);
  assert.equal(chat.texts.some((text) => /is done|failed|was stopped/.test(text)), false);
});

test("two starts a rolling day, one job at a time, and a start counts even when the job fails", async () => {
  const now = Date.UTC(2026, 11, 17, 8);
  const { bot, chat, queue, build } = setup({ now: () => now, launcher: async () => ({ ok: false, stop: "failed", message: "no" }) });
  for (const ask of ["one", "two", "three"]) await bot.handle(chat.says(`/build ${ask}`));

  const first = take(queue, now);
  assert.equal(queue.claim(now).kind, "busy");
  await build.run(first);
  await build.run(take(queue, now));
  // A call that gave no usable answer is a failed job, not one stopped by a limit.
  assert.equal(queue.get(first.id, OWNER)!.state, "failed");

  const third = queue.claim(now + 3_600_000);
  assert.equal(third.kind, "limit");
  assert.equal((third as { at: number }).at, now + BUILD_LIMITS.dayMs);
  assert.equal(queue.claim(now + BUILD_LIMITS.dayMs - 1).kind, "limit");
  assert.equal(queue.claim(now + BUILD_LIMITS.dayMs).kind, "job");
});

test("a sixth Claude call is never made: a job that keeps failing its check stops at five", async () => {
  const broken: Edits = { ...GOOD, files: GOOD.files.map((f) => (f.path === "examples.json" ? { path: f.path, content: JSON.stringify({ examples: [{ name: "wrong", input: "https://a.com/1", output: ["1. nope"] }] }) } : f)) };
  const { launcher, prompts } = answers(broken);
  const { bot, chat, queue, build } = setup({ launcher });
  await bot.handle(chat.says("/build list the first links"));
  const id = /bj_[0-9a-f]{12}/.exec(chat.texts[0]!)![0];

  await build.run(take(queue));

  const job = queue.get(id, OWNER)!;
  assert.equal(job.state, "failed");
  assert.equal(prompts.length, BUILD_LIMITS.calls);
  assert.equal(job.calls, BUILD_LIMITS.calls);
  // The second call is told why the first was refused.
  assert.match(prompts[1]!, /offline check failed/);
});

test("quota, paid overage, a lost sign-in or a key source stop the job at once, with no retry", async () => {
  for (const stop of ["quota", "overage", "auth", "apikey", "timeout"] as const) {
    let calls = 0;
    const { bot, chat, queue, build } = setup({
      launcher: async () => (calls++, { ok: false, stop, message: `the ${stop} message` }),
    });
    await bot.handle(chat.says("/build list the first links"));
    const id = /bj_[0-9a-f]{12}/.exec(chat.texts[0]!)![0];

    await build.run(take(queue));

    assert.equal(calls, 1, stop);
    const job = queue.get(id, OWNER)!;
    assert.equal(job.state, "stopped", stop);
    assert.match(job.reason, /No other provider is tried/, stop);
    assert.match(chat.texts.at(-1)!, /was stopped/, stop);
  }
});

test("a job running at a restart is stopped and told so, and a reopened service never starts it again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-ledger-"));
  const first = setup({ ledger: Ledger.open(dir) });
  await first.bot.handle(first.chat.says("/build list the first links"));
  const id = /bj_[0-9a-f]{12}/.exec(first.chat.texts[0]!)![0];
  take(first.queue);
  first.store.close();

  const reopened = Ledger.open(dir);
  const second = setup({ ledger: reopened });
  const stop = new AbortController();
  const draining = second.build.drain(stop.signal);
  await new Promise((resolve) => setTimeout(resolve, 200));
  stop.abort();
  await draining;

  assert.match(second.chat.texts.at(-1)!, /interrupted by a restart/);
  assert.equal(second.queue.get(id, OWNER)!.state, "stopped");
  assert.equal(second.queue.claim(Date.now()).kind, "none");
  assert.deepEqual(second.launched, []);
});

test("the cursor is moved past a build update only after its job is saved, and an inline-bot message starts nothing", async () => {
  const { bot, chat, store, launched } = setup();
  store.recordCheck("anthropic/claude-opus-5.5", checkKey(config(), parseSpec("anthropic/claude-opus-5.5")!), true, "2026-12-15T00:00:00Z");
  const seen: number[] = [];
  const real = store.setSetting.bind(store);
  store.setSetting = (name, value) => {
    if (name.startsWith("telegram_offset")) seen.push(jobs(store));
    real(name, value);
  };
  const inline = chat.says("/build list the first links");
  inline.message!.via_bot = { id: 1, is_bot: true };
  const typed = chat.says("/build list the first links");
  const stop = new AbortController();
  let served = false;
  chat.getUpdates = async () => {
    if (served) return stop.abort(), [];
    served = true;
    return [inline, typed];
  };

  await bot.listen(stop.signal);

  assert.deepEqual(seen, [0, 1], "no job at the first update, one saved before the second cursor");
  assert.equal(jobs(store), 1);
  assert.match(chat.texts.join("\n"), /not from a forwarded or inline-bot message/);
  assert.deepEqual(launched, []);
});

test("a job past its time or stopped with the service ends, and the next job can start", async () => {
  const waits: Launcher = (_request, signal) =>
    new Promise((resolve) => signal.addEventListener("abort", () => resolve({ ok: false, stop: "cancelled", message: "cancelled" })));
  const { bot, chat, queue, build } = setup({ launcher: waits, wallMs: 30 });
  await bot.handle(chat.says("/build one"));
  await bot.handle(chat.says("/build two"));
  const first = take(queue);

  await build.run(first);

  assert.equal(queue.get(first.id, OWNER)!.state, "stopped");
  assert.match(queue.get(first.id, OWNER)!.reason, /ran out of time/);
  assert.equal(queue.claim(Date.now()).kind, "job", "the queue is not held by the ended job");

  const stopping = new AbortController();
  const next = setup({ launcher: waits });
  await next.bot.handle(next.chat.says("/build three"));
  const running = next.build.run(take(next.queue), stopping.signal);
  stopping.abort();
  await running;
  assert.match(next.chat.texts.at(-1)!, /service was stopping/);
});

test("a check that could not be made, or that checked other files, stops the job without spending more calls", async () => {
  const replies = [
    { ok: false as const, message: "the guest ran out of time" },
    { ok: true as const, passed: true, diagnostics: "", base: BASE, editsDigest: "0".repeat(64) },
  ];
  for (const reply of replies) {
    const { launcher, prompts } = answers(GOOD);
    const { bot, chat, queue, build } = setup({ launcher, checker: async () => reply });
    await bot.handle(chat.says("/build list the first links"));
    const job = take(queue);

    await build.run(job);

    assert.equal(prompts.length, 1);
    assert.equal(queue.get(job.id, OWNER)!.state, "stopped");
    assert.equal(queue.get(job.id, OWNER)!.digest, null);
  }
});

test("a checked patch is kept with the commit of main and the digest of the files that were checked", async () => {
  const { bot, chat, queue, build, state } = setup();
  await bot.handle(chat.says("/build list the first links"));
  const job = take(queue);

  await build.run(job);

  const kept = JSON.parse(readFileSync(join(state, "builds", job.id, "files.json"), "utf8")) as Record<string, unknown>;
  const stored = queue.get(job.id, OWNER)!;
  assert.equal(kept.base, BASE);
  assert.equal(stored.base, BASE);
  assert.equal(kept.checkedDigest, editsDigest(parseGood()));
  assert.equal(kept.patchDigest, stored.digest);
  assert.match(build.status(job.id, OWNER), /checked against main at 0123456789ab/);
});

test("the owner's words are cleared when a job ends, and a patch and its record go after a week", async () => {
  let now = Date.UTC(2026, 11, 17, 8);
  const { bot, chat, queue, build, state, store } = setup({ now: () => now });
  await bot.handle(chat.says("/build list the first links"));
  const job = take(queue, now);
  await build.run(job);
  const row = () => store.database.prepare("SELECT ask, ask_hash FROM build_jobs WHERE id = ?").get(job.id);
  assert.deepEqual({ ...row() }, { ask: "", ask_hash: "" });
  // A half-written or unowned folder is removed, and a kept one stays until it is old.
  mkdirSync(join(state, "builds", "bj_aaaaaaaaaaaa.tmp"), { recursive: true });
  mkdirSync(join(state, "builds", "bj_bbbbbbbbbbbb"), { recursive: true });
  expireBuilds(queue, state, now);
  assert.deepEqual(readdirSync(join(state, "builds")), [job.id]);

  now += BUILD_LIMITS.patchKeepMs + 1;
  expireBuilds(queue, state, now);
  assert.deepEqual(readdirSync(join(state, "builds")), []);
  assert.equal(row(), undefined);
  assert.equal(build.status(job.id, OWNER), `I have no build ${job.id}.`);
});

test("the prompt shows Claude only the release's own skill files, never what a link points at", () => {
  const root = mkdtempSync(join(tmpdir(), "tuber-skills-"));
  const outside = mkdtempSync(join(tmpdir(), "tuber-outside-"));
  writeFileSync(join(outside, "manifest.json"), "OUTSIDE-SECRET-TEXT");
  mkdirSync(join(root, "real"));
  writeFileSync(join(root, "real", "manifest.json"), '{"slug":"real"}');
  symlinkSync(join(outside, "manifest.json"), join(root, "real", "examples.json"));
  symlinkSync(outside, join(root, "linked"));
  writeFileSync(join(root, "real", "transform.ts"), "x".repeat(70_000));

  const prompt = firstPrompt("make a thing", root, ["real"]);

  assert.match(prompt, /"slug":"real"/);
  assert.doesNotMatch(prompt, /OUTSIDE-SECRET-TEXT|xxxxxxxx/);
  assert.doesNotMatch(prompt, /Example skill "linked"/);
});

test("edits are refused unless they are the files of one new skill", () => {
  const taken = new Set(["numbered-links"]);
  const withFile = (path: string, content: string): unknown => ({ slug: "first-links", files: GOOD.files.map((f) => (f.path === path ? { path, content } : f)) });
  const manifest = JSON.parse(GOOD.files[0]!.content) as Record<string, unknown>;

  const refused = new Map<string, unknown>([
    ["a path outside the skill's folder", { slug: "first-links", files: [...GOOD.files, { path: "../../../../deploy/setup.sh", content: "x" }] }],
    ["a core file named as a skill file", { slug: "first-links", files: [...GOOD.files, { path: "src/bot.ts", content: "x" }] }],
    ["a slug that is a path", { slug: "../bot", files: GOOD.files }],
    ["a slug already installed", { ...GOOD, slug: "numbered-links", files: GOOD.files.map((f) => (f.path === "manifest.json" ? { path: f.path, content: f.content.replace("first-links", "numbered-links") } : f)) }],
    ["a manifest for another slug", withFile("manifest.json", JSON.stringify({ ...manifest, slug: "other-one" }))],
    ["a manifest effect other than a preview", withFile("manifest.json", JSON.stringify({ ...manifest, effect: "write" }))],
    ["a transform with no transform step", { slug: "first-links", files: [...GOOD.files, { path: "transform.ts", content: "export function transform() { return []; }" }] }],
    ["a credential in an example", withFile("examples.json", JSON.stringify({ examples: [{ name: "k", input: "sk-ant-api03-abcdefghijklmnop", output: [] }] }))],
    ["a control character", withFile("examples.json", `{"examples":[{"name":"a\u0007","input":"","output":[]}]}`)],
    ["a file past its size", withFile("examples.json", JSON.stringify({ examples: [{ name: "big", input: "x".repeat(70_000), output: [] }] }))],
    ["no examples", { slug: "first-links", files: [GOOD.files[0]!] }],
    ["files given as a link target", "src/skills/generated/x"],
  ]);
  for (const [name, value] of refused) assert.equal(parseEdits(value, taken).ok, false, name);

  assert.equal(parseEdits(GOOD, taken).ok, true);
});

test("a transform's hash is filled in, and the patch holds only new regular text files", () => {
  const transform = "export function transform(lines: string[]): string[] {\n  return lines;\n}\n";
  const manifest = {
    ...(JSON.parse(GOOD.files[0]!.content) as object),
    steps: [{ op: "extract-links" }, { op: "hostnames" }, { op: "transform", from: "lines", to: "lines" }],
    transform: { file: "transform.ts", sha256: "0".repeat(64) },
  };
  const parsed = parseEdits(
    { slug: "first-links", files: [{ path: "manifest.json", content: JSON.stringify(manifest) }, { path: "transform.ts", content: transform }, GOOD.files[1]] },
    new Set(),
  );

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const written = JSON.parse(parsed.edits.files.find((f) => f.path === "manifest.json")!.content) as { transform: { sha256: string } };
  const file = parsed.edits.files.find((f) => f.path === "transform.ts")!.content;
  assert.equal(written.transform.sha256, createHash("sha256").update(file).digest("hex"));
  const patch = renderPatch(parsed.edits);
  assert.equal(patch.match(/^new file mode (\d+)$/gm)!.every((line) => line.endsWith("100644")), true);
  assert.doesNotMatch(patch, /^(old mode|new mode|rename|similarity|index|GIT binary|deleted file)/m);
});

test("a check's text is cleaned and cut before it goes back to the model", () => {
  const text = cleanDiagnostics(`FAIL\u001b[31m red \u0007 ghp_${"a".repeat(36)} ${"b".repeat(40)} ${"z".repeat(5000)}`);

  assert.doesNotMatch(text, /ghp_|\u001b|\u0007/);
  assert.doesNotMatch(text, /b{32}/);
  assert.equal(text.length <= BUILD_LIMITS.diagnosticChars, true);
});

test("/build is parsed only from its explicit form", () => {
  assert.deepEqual(parseCommand("/build make a skill"), { kind: "build", action: "start", ask: "make a skill" });
  assert.deepEqual(parseCommand("/build status bj_0123456789ab"), { kind: "build", action: "status", id: "bj_0123456789ab" });
  assert.deepEqual(parseCommand("/build cancel bj_0123456789ab"), { kind: "build", action: "cancel", id: "bj_0123456789ab" });
  for (const text of ["/build", "/build status", "/build cancel everything", "/build status of the thing"]) {
    assert.deepEqual(parseCommand(text), { kind: "build", action: "usage" }, text);
  }
  for (const text of ["build make a skill", "can you /build a thing", "make me a skill"]) {
    assert.equal(parseCommand(text).kind === "build", false, text);
  }
});

// Two updates in one poll, in the owner's order: a cancel then the same ask again.
function batch(chat: FakeChat, updates: ReturnType<FakeChat["says"]>[], stop: AbortController) {
  let served = false;
  chat.getUpdates = async () => {
    if (served) return stop.abort(), [];
    served = true;
    return updates;
  };
}

test("an update whose build intake fails is read again, and neither cursor passes it", async () => {
  const { bot, chat, store, build } = setup();
  const typed = chat.says("/build list the first links");
  const offsets: (number | undefined)[] = [];
  const stop = new AbortController();
  let polls = 0;
  chat.getUpdates = async (offset) => {
    offsets.push(offset);
    return ++polls <= 2 ? [typed] : (stop.abort(), []);
  };
  const real = build.submit.bind(build);
  let failed = false;
  build.submit = (input) => {
    if (!failed) {
      failed = true;
      throw new Error("the ledger is locked");
    }
    return real(input);
  };

  await bot.listen(stop.signal);

  assert.deepEqual(offsets, [0, 0, typed.update_id + 1], "the failed update was fetched again from the same place");
  assert.equal(jobs(store), 1, "and made one job when it went through");
});

test("build commands change the queue in the order the owner sent them", async () => {
  const { bot, chat, queue, store } = setup();
  await bot.handle(chat.says("/build list the first links"));
  const first = /bj_[0-9a-f]{12}/.exec(chat.texts[0]!)![0];
  const stop = new AbortController();
  batch(chat, [chat.says(`/build cancel ${first}`), chat.says("/build list the first links")], stop);

  await bot.listen(stop.signal);

  assert.equal(queue.get(first, OWNER)!.state, "cancelled");
  assert.equal(jobs(store), 2, "the repeat after the cancel is a new job, not a join of the cancelled one");
  assert.match(chat.texts.at(-1)!, /^Queued as bj_/);
});

test("a forwarded or inline-bot /build cancel cancels nothing, while its status still answers", async () => {
  const { bot, chat, queue } = setup();
  await bot.handle(chat.says("/build list the first links"));
  const id = /bj_[0-9a-f]{12}/.exec(chat.texts[0]!)![0];

  for (const mark of ["forward_origin", "via_bot"] as const) {
    const update = chat.says(`/build cancel ${id}`);
    (update.message as unknown as Record<string, unknown>)[mark] = mark === "via_bot" ? { id: 1, is_bot: true } : { type: "user" };
    await bot.handle(update);
  }
  const status = chat.says(`/build status ${id}`);
  status.message!.forward_origin = { type: "user" };
  await bot.handle(status);

  assert.equal(queue.get(id, OWNER)!.state, "queued");
  assert.match(chat.texts.at(-1)!, /is waiting/);
});

test("a check that reports another commit of main than the one pinned is not a checked patch", async () => {
  const { bot, chat, queue, build } = setup({
    checker: async (edits) => ({ ok: true, passed: true, diagnostics: "", base: "f".repeat(40), editsDigest: editsDigest(edits) }),
  });
  await bot.handle(chat.says("/build list the first links"));
  const id = /bj_[0-9a-f]{12}/.exec(chat.texts[0]!)![0];

  await build.run(take(queue));

  const job = queue.get(id, OWNER)!;
  assert.equal(job.state, "stopped");
  assert.match(job.reason, /other than the one this release pins/);
  assert.equal(job.digest, null);
});

test("a check that could not be made never sends the request to Claude again", async () => {
  let calls = 0;
  const { bot, chat, queue, build } = setup({
    launcher: async (request, signal) => (calls++, answers(GOOD).launcher(request, signal)),
    checker: async () => ({ ok: false, message: "the guest could not be started" }),
  });
  await bot.handle(chat.says("/build list the first links"));
  const id = /bj_[0-9a-f]{12}/.exec(chat.texts[0]!)![0];

  await build.run(take(queue));

  assert.equal(calls, 1);
  assert.equal(queue.get(id, OWNER)!.state, "stopped");
});

test("a failed recovery of a restart's running job is retried before any claim, and chat is not involved", async () => {
  const { queue, build, chat, bot } = setup();
  await bot.handle(chat.says("/build list the first links"));
  const first = take(queue);
  await bot.handle(chat.says("/build list other links"));
  const real = queue.interrupted.bind(queue);
  let failures = 0;
  queue.interrupted = (now) => {
    if (failures++ === 0) throw new Error("the ledger is locked");
    return real(now);
  };
  const stop = new AbortController();
  const done = build.drain(stop.signal);
  const until = Date.now() + 9_000;
  while (queue.get(first.id, OWNER)!.state === "running" && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  stop.abort();
  await done;

  assert.equal(queue.get(first.id, OWNER)!.state, "stopped", "the row left running was recovered on the second try");
  assert.equal(failures >= 2, true);
});

test("nothing starts while a lost service may still be running", async () => {
  const hold = new TeardownHold();
  const { queue, build, chat, bot } = setup({ hold });
  await bot.handle(chat.says("/build list the first links"));
  hold.arm(60_000);
  const stop = new AbortController();
  const done = build.drain(stop.signal);
  await new Promise((resolve) => setTimeout(resolve, 300));
  stop.abort();
  await done;

  assert.equal(queue.claim(Date.now()).kind, "job", "the job was still waiting, not claimed by the drain loop");
});

test("patches past their keeping time are removed by expireBuilds with no build service at all", () => {
  const { queue, state, store } = setup();
  const now = Date.now();
  store.database.prepare("INSERT INTO build_jobs (id, owner_id, chat_id, ask, ask_hash, state, reason, calls, created_at, finished_at, digest, base) VALUES ('bj_aaaaaaaaaaaa', ?, ?, '', '', 'checked', 'ok', 1, ?, ?, 'd', 'b')").run(OWNER, OWNER, now - 9 * 86_400_000, now - 8 * 86_400_000);
  mkdirSync(join(state, "builds", "bj_aaaaaaaaaaaa"), { recursive: true });
  writeFileSync(join(state, "builds", "bj_aaaaaaaaaaaa", "patch.diff"), "x");

  expireBuilds(queue, state, now);

  assert.equal(existsSync(join(state, "builds", "bj_aaaaaaaaaaaa")), false);
  assert.equal(queue.get("bj_aaaaaaaaaaaa", OWNER), undefined);
});

test("a failure writing the saved cursor leaves the live offset where it was, and the update is answered when read again", async () => {
  const { bot, chat, store } = setup();
  const typed = chat.says("/build list the first links");
  const offsets: (number | undefined)[] = [];
  const stop = new AbortController();
  let polls = 0;
  chat.getUpdates = async (offset) => {
    offsets.push(offset);
    return ++polls <= 2 ? [typed] : (stop.abort(), []);
  };
  const real = store.setSetting.bind(store);
  let failed = false;
  store.setSetting = (name, value) => {
    if (name.startsWith("telegram_offset") && !failed) {
      failed = true;
      throw new Error("disk full");
    }
    real(name, value);
  };

  await bot.listen(stop.signal);

  assert.deepEqual(offsets, [0, 0, typed.update_id + 1]);
  assert.equal(jobs(store), 1);
  assert.match(chat.texts.join("\n"), /already queued as bj_/, "the owner is told, on the second read");
});

test("a hold saved before a restart keeps the reopened service from starting a waiting job", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-ledger-"));
  const first = setup({ ledger: Ledger.open(dir) });
  await first.bot.handle(first.chat.says("/build list the first links"));
  const running = take(first.queue);
  await first.bot.handle(first.chat.says("/build list other links"));
  const kept = (store: Ledger) => ({ read: () => Number(store.setting("build_hold_until") ?? 0), write: (until: number) => store.setSetting("build_hold_until", String(until)) });
  new TeardownHold(kept(first.store)).arm(60_000);
  first.store.close();

  const reopened = Ledger.open(dir);
  const second = setup({ ledger: reopened, hold: new TeardownHold(kept(reopened)) });
  const stop = new AbortController();
  const draining = second.build.drain(stop.signal);
  await new Promise((resolve) => setTimeout(resolve, 300));
  stop.abort();
  await draining;

  assert.equal(second.queue.get(running.id, OWNER)!.state, "stopped", "the cut-off job is recovered");
  assert.equal(second.queue.claim(Date.now()).kind, "job", "the waiting job was not started by the restarted loop");
  assert.deepEqual(second.launched, []);
});

test("a job's end that cannot be written at first is written when the ledger recovers; the call is not made again and the waiting job is not started meanwhile", async () => {
  let calls = 0;
  const { bot, chat, queue, build } = setup({ retryMs: 20, launcher: async (request, signal) => (calls++, answers(GOOD).launcher(request, signal)) });
  await bot.handle(chat.says("/build list the first links"));
  const id = /bj_[0-9a-f]{12}/.exec(chat.texts[0]!)![0];
  await bot.handle(chat.says("/build list other links"));
  const second = /bj_[0-9a-f]{12}/.exec(chat.texts[1]!)![0];
  const real = queue.finish.bind(queue);
  let failures = 0;
  const waiting: string[] = [];
  queue.finish = (...args) => {
    if (args[0] === id && failures++ < 3) {
      waiting.push(queue.get(second, OWNER)!.state);
      throw new Error("database is locked");
    }
    return real(...args);
  };
  const stop = new AbortController();
  const draining = build.drain(stop.signal);
  const until = Date.now() + 8_000;
  while (queue.get(second, OWNER)!.state !== "checked" && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  stop.abort();
  await draining;

  assert.deepEqual(waiting, ["queued", "queued", "queued"], "the waiting job was not started while the first end was unwritten");
  assert.equal(queue.get(id, OWNER)!.state, "checked");
  assert.equal(calls, 2, "one call for each job");
});

test("a wrong or missing build setting loads, sets up without throwing and leaves the build route off; a right one turns it on", () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-ledger-"));
  const store = Ledger.open(dir);
  const goodBase = "0123456789abcdef0123456789abcdef01234567";
  const cases: [string, NodeJS.ProcessEnv, boolean][] = [
    ["mistyped TUBER_BUILD", { TUBER_BUILD: "yes", TUBER_BUILD_BASE: goodBase }, false],
    ["no base", { TUBER_BUILD: "on" }, false],
    ["malformed base", { TUBER_BUILD: "on", TUBER_BUILD_BASE: "main" }, false],
    ["off", {}, false],
    ["on with a base", { TUBER_BUILD: "on", TUBER_BUILD_BASE: goodBase }, true],
  ];
  for (const [name, env, on] of cases) {
    const settings = config({ TUBER_TELEGRAM_TOKEN: "424242:test-token-000000", TUBER_STATE_DIR: mkdtempSync(join(tmpdir(), "tuber-state-")), ...env });

    const setUp = setupBuild(settings, store, new FakeChat());
    setUp.stop();

    assert.equal(setUp.build !== undefined, on, name);
  }
});
