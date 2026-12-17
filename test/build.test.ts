import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Bot } from "../src/bot.js";
import type { LauncherReply } from "../src/build/claude.js";
import type { Checker, Launcher } from "../src/build/clients.js";
import { cleanDiagnostics } from "../src/build/clients.js";
import { parseEdits, patchDigest, renderPatch, type Edits } from "../src/build/edits.js";
import { BUILD_LIMITS } from "../src/build/limits.js";
import { BuildQueue, type Claimed, type Job } from "../src/build/queue.js";
import { BuildService } from "../src/build/service.js";
import { parseCommand } from "../src/command.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { Ledger } from "../src/ledger.js";
import { checkExamples, loadSkills, SKILLS_DIR } from "../src/skills/registry.js";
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

// What the offline VM does, in this process: the files go into a skills folder
// and every example runs. It proves the host's handling, not the VM.
function localChecker(): Checker {
  return async (edits) => {
    const root = mkdtempSync(join(tmpdir(), "tuber-check-"));
    mkdirSync(join(root, edits.slug));
    for (const file of edits.files) writeFileSync(join(root, edits.slug, file.path), file.content);
    const library = loadSkills(service.transform, root);
    if (library.problems.length) return { passed: false, diagnostics: library.problems.map((p) => p.reason).join("; ") };
    const failures = (await Promise.all(library.skills.map((skill) => checkExamples(skill, service.transform)))).flat();
    return { passed: failures.length === 0, diagnostics: failures.join("\n") };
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

function setup(options: { launcher?: Launcher; checker?: Checker; build?: boolean; ledger?: Ledger; now?: () => number } = {}) {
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
  assert.match(chat.texts.join("\n"), /not from a forwarded message/);

  const off = setup({ build: false });
  await off.bot.handle(off.chat.says("/build a skill that lists links"));
  assert.deepEqual(off.chat.texts, ["Building is off on this install."]);
  assert.equal(jobs(off.store), 0);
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
  await first.bot.handle(first.chat.says("/build  List the first   links "));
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

test("a job running at a restart is stopped and told so, and is not started again", async () => {
  const { bot, chat, queue, build, launched } = setup();
  await bot.handle(chat.says("/build list the first links"));
  queue.claim(Date.now());

  const stop = new AbortController();
  stop.abort();
  await build.drain(stop.signal);

  assert.match(chat.texts.at(-1)!, /interrupted by a restart/);
  assert.equal(queue.claim(Date.now()).kind, "none");
  assert.deepEqual(launched, []);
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
