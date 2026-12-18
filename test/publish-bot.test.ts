import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Bot } from "../src/bot.js";
import { editsDigest, type Checker } from "../src/build/check.js";
import type { PublisherClient } from "../src/publish/client.js";
import { BuildQueue } from "../src/build/queue.js";
import { BuildService, messagePieces } from "../src/build/service.js";
import { registerSecret } from "../src/log.js";
import { setupBuild } from "../src/build/setup.js";
import { Ledger } from "../src/ledger.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { installationApi } from "../src/publish/github.js";
import { TeardownHold } from "../src/build/wire.js";
import { Publisher, type PublishReply } from "../src/publish/publisher.js";
import { SKILLS_DIR } from "../src/skills/registry.js";
import { config, FakeChat, ledger as freshLedger, Library, OWNER } from "./fakes.js";
import { APP_ID, FakeGitHub, INSTALLATION, PRIVATE, REPO } from "./github.js";
import { goodEdits, goodPatch } from "./skill-fixture.js";

// Intent: the approved publication setting "confirm-diff": a checked patch becomes
// public only after the owner, in their own typed command in the private chat, has
// named the digest of the patch they were shown, and publication is off unless set.

const KEY = "p".repeat(40);

function setup(options: { lose?: boolean; client?: PublisherClient; publishing?: boolean; github?: FakeGitHub; ledger?: Ledger; state?: string; publishHold?: TeardownHold } = {}) {
  const github = options.github ?? new FakeGitHub();
  const publisher = new Publisher({
    repo: REPO,
    permitKey: KEY,
    check: async (edits) => ({ ok: true, passed: true, diagnostics: "", base: github.base, editsDigest: editsDigest(edits) }),
    api: (access) => installationApi({ apiUrl: "https://api.github.test", appId: APP_ID, installationId: INSTALLATION, privateKey: PRIVATE, repo: REPO }, Date.now(), github.fetch, access),
  });
  const sent: unknown[] = [];
  // `lose` is a publisher that did its work and whose answer never came back.
  const client: PublisherClient =
    options.client ?? (async (request) => (sent.push(request), options.lose ? (await publisher.publish(request), { ok: false, kind: "unknown", reason: "the publisher ended without an answer, so a branch may already be public" }) : publisher.publish(request)));
  const store = options.ledger ?? freshLedger();
  const chat = new FakeChat();
  const library = new Library();
  const settings = config({ TUBER_TELEGRAM_TOKEN: "424242:test-token-000000" });
  const queue = new BuildQueue(store.database);
  const checker: Checker = async (edits) => ({ ok: true, passed: true, diagnostics: "", base: github.base, editsDigest: editsDigest(edits) });
  const build = new BuildService({
    queue,
    launcher: async () => ({ ok: true, output: goodEdits() }),
    checker,
    chat,
    stateDir: options.state ?? mkdtempSync(join(tmpdir(), "tuber-state-")),
    skillsDir: SKILLS_DIR,
    base: github.base,
    ...(options.publishHold ? { publishHold: options.publishHold } : {}),
    ...(options.publishing === false ? {} : { publish: { client, key: KEY, repo: REPO } }),
  });
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate: new DeleteGate(library, store, settings.readingLiteUrl),
    ledger: store,
    ownerId: OWNER,
    build,
  });
  return { bot, chat, store, queue, build, github, sent, state: options.state };
}

// A job taken through its build to the checked patch, as the loop does.
async function checked(s: ReturnType<typeof setup>): Promise<{ id: string; digest: string }> {
  await s.bot.handle(s.chat.says("/build list the first three links"));
  const claimed = s.queue.claim(Date.now());
  assert.equal(claimed.kind, "job");
  const job = (claimed as { job: { id: string } }).job;
  await s.build.run(s.queue.get(job.id, OWNER)!);
  const done = s.queue.get(job.id, OWNER)!;
  assert.equal(done.state, "checked");
  return { id: done.id, digest: done.digest! };
}

// The owner reads the patch: the whole of /build diff, ending with its offer to publish.
async function shown(s: ReturnType<typeof setup>, id: string): Promise<string[]> {
  const before = s.chat.texts.length;
  await s.bot.handle(s.chat.says(`/build diff ${id}`));
  return s.chat.texts.slice(before);
}

test("with publication off, a checked build stays a private patch and /build publish does nothing", async () => {
  const s = setup({ publishing: false });
  const { id, digest } = await checked(s);

  assert.match(s.chat.texts.at(-1)!, /Nothing is published\./);
  await s.bot.handle(s.chat.says(`/build publish ${id} ${digest.slice(0, 8)}`));

  assert.equal(s.chat.texts.at(-1), "Publishing is off on this install.");
  assert.equal(s.github.seen.length, 0);
});

test("publication is off unless TUBER_PUBLISH is confirm-diff with a long enough key", async () => {
  const base = { TUBER_BUILD: "on", TUBER_BUILD_BASE: "a".repeat(40), TUBER_TELEGRAM_TOKEN: "424242:test-token-000000" };
  const key = { TUBER_PUBLISH_PERMIT_KEY: KEY };
  const cases: [string, NodeJS.ProcessEnv, boolean][] = [
    ["unset", { ...base, ...key }, false],
    ["auto-draft, which was not chosen", { ...base, ...key, TUBER_PUBLISH: "auto-draft" }, false],
    ["on", { ...base, ...key, TUBER_PUBLISH: "on" }, false],
    ["no key", { ...base, TUBER_PUBLISH: "confirm-diff" }, false],
    ["a short key", { ...base, TUBER_PUBLISH: "confirm-diff", TUBER_PUBLISH_PERMIT_KEY: "short" }, false],
    ["a malformed repository", { ...base, ...key, TUBER_PUBLISH: "confirm-diff", TUBER_PUBLISH_REPO: "not a repo" }, false],
    ["confirm-diff with a key", { ...base, ...key, TUBER_PUBLISH: "confirm-diff" }, true],
  ];
  for (const [name, env, on] of cases) {
    const { build, stop } = setupBuild(config(env), freshLedger(), new FakeChat());
    assert.ok(build, name);
    assert.equal((await build.publish("bj_000000000000", OWNER, "abcdef12", 1)) !== "Publishing is off on this install.", on, name);
    stop();
  }
});

test("the owner is shown the whole patch, then names its digest, and one draft opens", async () => {
  const s = setup();
  const { id, digest } = await checked(s);
  // Neither the completion message nor the status carries the command: it comes with the patch.
  assert.match(s.chat.texts.at(-1)!, new RegExp(`Nothing is public yet\\. /build diff ${id} shows the whole patch, and its last message says how to publish it`));
  await s.bot.handle(s.chat.says(`/build status ${id}`));
  assert.doesNotMatch(s.chat.texts.join("\n"), /\/build publish bj_/);

  const messages = await shown(s, id);
  assert.match(messages[0]!, new RegExp(`sha256 ${digest}`));
  assert.equal(messages.slice(1, -1).join(""), goodPatch());
  assert.match(messages.at(-1)!, new RegExp(`^That was the whole patch\\. /build publish ${id} ${digest.slice(0, 8)} opens one draft pull request from exactly this`));
  assert.equal(s.sent.length, 0);

  await s.bot.handle(s.chat.says(`/build publish ${id} ${digest.slice(0, 8)}`));
  assert.match(s.chat.texts.at(-1)!, /^Publishing bj_[0-9a-f]{12} has started\./);
  await s.bot.idle();

  assert.match(s.chat.texts.at(-1)!, /^Opened the draft pull request for bj_[0-9a-f]{12}: https:\/\/github\.com\/brian-bell\/tuber\/pull\/1 It is a draft; nothing is merged or deployed\.$/);
  assert.equal(s.github.pulls.length, 1);
  assert.equal(s.github.pulls[0]!.draft, true);

  await s.bot.handle(s.chat.says(`/build publish ${id} ${digest.slice(0, 8)}`));
  assert.match(s.chat.texts.at(-1)!, /already has its draft pull request: https:\/\/github\.com\/brian-bell\/tuber\/pull\/1/);
  assert.equal(s.sent.length, 1);
  await s.bot.handle(s.chat.says(`/build status ${id}`));
  assert.match(s.chat.texts.at(-1)!, /A draft pull request was opened: https:\/\/github\.com\/brian-bell\/tuber\/pull\/1/);
});

test("a confirmation before the patch was shown whole, or after a preview that did not finish, sends nothing", async () => {
  const s = setup();
  const { id, digest } = await checked(s);
  const command = `/build publish ${id} ${digest.slice(0, 8)}`;

  // Typed straight from the digest, which the owner could have read in the status line.
  await s.bot.handle(s.chat.says(command));
  assert.match(s.chat.texts.at(-1)!, /You have not been shown .* patch yet/);

  // A preview whose last message could not be sent is not a preview.
  const send = s.chat.sendMessage.bind(s.chat);
  let sent = 0;
  s.chat.sendMessage = async (...args) => {
    if (++sent === 3) throw new Error("Telegram is down");
    return send(...args);
  };
  await s.bot.handle(s.chat.says(`/build diff ${id}`));
  s.chat.sendMessage = send;
  await s.bot.handle(s.chat.says(command));
  assert.match(s.chat.texts.at(-1)!, /You have not been shown .* patch yet/);
  assert.equal(s.queue.previewed(id, digest, 1_000_000), false);

  assert.equal(s.sent.length, 0);
  assert.equal(s.github.seen.length, 0);

  await shown(s, id);
  assert.equal(s.queue.previewed(id, digest, 1_000_000), true);
  await s.bot.handle(s.chat.says(command));
  await s.bot.idle();
  assert.match(s.chat.texts.at(-1)!, /Opened the draft pull request/);
});

test("a confirmation sent before the preview's last message, even if queued behind it, publishes nothing", async () => {
  const s = setup();
  const { id, digest } = await checked(s);
  // Typed while the diff is still arriving: its message number comes before the preview's last message.
  const early = s.chat.says(`/build publish ${id} ${digest.slice(0, 8)}`);
  await shown(s, id);
  await s.bot.handle(early);

  assert.match(s.chat.texts.at(-1)!, /You have not been shown .* patch yet/);
  assert.equal(s.sent.length, 0);
  await s.bot.handle(s.chat.says(`/build publish ${id} ${digest.slice(0, 8)}`));
  await s.bot.idle();
  assert.match(s.chat.texts.at(-1)!, /Opened the draft pull request/);
});

test("a character outside the basic plane is never cut in two between messages", () => {
  const text = `a${"\u{1F600}".repeat(4)}`;
  const pieces = messagePieces(text, 4);
  assert.deepEqual(pieces, ["a\u{1F600}", "\u{1F600}\u{1F600}", "\u{1F600}"]);
  assert.equal(pieces.join(""), text);
  assert.ok(pieces.every((piece) => !/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(piece)));
});

test("a patch that cannot be published is shown but never counts as the preview of one", async () => {
  const s = setup({ publishing: false });
  const { id } = await checked(s);
  const messages = await shown(s, id);
  assert.equal(messages.at(-1)!.startsWith("That was the whole patch"), false);
  assert.equal(s.queue.previewed(id, s.queue.get(id, OWNER)!.digest!, 1_000_000), false);
});

test("only the owner's own typed confirmation naming the right digest reaches the publisher", async () => {
  const s = setup();
  const { id, digest } = await checked(s);
  await shown(s, id);
  const command = `/build publish ${id} ${digest.slice(0, 8)}`;

  await s.bot.handle(s.chat.says(command, 999));
  await s.bot.handle(s.chat.says(command, OWNER, "group"));
  const forwarded = s.chat.says(command);
  forwarded.message!.forward_origin = { type: "user" };
  await s.bot.handle(forwarded);
  const viaBot = s.chat.says(command);
  viaBot.message!.via_bot = { id: 5 };
  await s.bot.handle(viaBot);
  await s.bot.handle(s.chat.says(`/build publish ${id} ${"0".repeat(8)}`));
  await s.bot.handle(s.chat.says(`/build publish ${id} ${digest.slice(1, 9)}`));
  await s.bot.handle(s.chat.says(`/build publish ${id}`));
  await s.bot.handle(s.chat.says(`/build publish bj_000000000000 ${digest.slice(0, 8)}`));
  await s.bot.handle(s.chat.says(`please publish ${id} ${digest.slice(0, 8)}`));
  const other = s.build.publish(id, OWNER + 1, digest.slice(0, 8), 1_000_000);

  assert.equal(await other, `I have no checked build ${id}.`);
  assert.equal(s.sent.length, 0);
  assert.equal(s.github.seen.length, 0);
  assert.match(s.chat.texts.join("\n"), /not from a forwarded or inline-bot message/);
  assert.match(s.chat.texts.join("\n"), /That is not the start of .*digest/);
});

test("a patch changed on disk after its check is never sent", async () => {
  const s = setup();
  const { id, digest } = await checked(s);
  await shown(s, id);
  writeFileSync(s.build.patchPath(id), "diff --git a/src/bot.ts b/src/bot.ts\n");

  assert.match(await s.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000), /not the one that was checked, so nothing was sent/);
  assert.equal(s.sent.length, 0);
  assert.deepEqual(s.build.diff(id, OWNER), { messages: [`The patch for ${id} is no longer here or is not the one that was checked.`], previewable: false });
});

test("an unknown result is asked about again and a send in progress is not sent twice", async () => {
  let calls = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const s = setup({
    client: async () => {
      calls += 1;
      if (calls === 1) return { ok: false, kind: "unknown", reason: "the publisher did not answer" };
      await gate;
      return { ok: true, url: "https://github.com/brian-bell/tuber/pull/9", number: 9, branch: "tuber-auto/x", created: false };
    },
  });
  const { id, digest } = await checked(s);
  await shown(s, id);
  const ask = () => s.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000);

  assert.match(await ask(), /not known \(the publisher did not answer\)\. A branch may already be public\. Asking again reads GitHub first and never opens a second draft/);
  const second = ask();
  assert.match(await ask(), /is being published now/);
  release();
  assert.match(await second, /Found the draft pull request .*pull\/9/);
  assert.equal(calls, 2);
});

test("a refusal from the publisher is told as it is, and a patch it refuses may be asked again later", async () => {
  const s = setup({ client: async () => ({ ok: false, kind: "refused", reason: "publication is off: the App could bypass ruleset main" }) });
  const { id, digest } = await checked(s);
  await shown(s, id);

  assert.equal(await s.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000), `Nothing was published for ${id}: publication is off: the App could bypass ruleset main.`);
  assert.equal(s.queue.publication(id)!.state, "refused");
  assert.notEqual(await s.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000), `${id} is being published now; ask again in a few minutes.`);
});

test("a branch that is public without its draft is told as that, and survives a restart to be completed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-ledger-"));
  const state = mkdtempSync(join(tmpdir(), "tuber-state-"));
  const github = new FakeGitHub();
  const first = setup({ ledger: Ledger.open(dir), state, github });
  const { id, digest } = await checked(first);
  await shown(first, id);
  github.drop = (method, path) => (method === "POST" && path.endsWith("/pulls") ? "before" : undefined);

  const said = await first.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000);

  assert.match(said, /^The result of publishing bj_[0-9a-f]{12} is not known .* Its branch is public, https:\/\/github\.com\/brian-bell\/tuber\/tree\/tuber-auto\/bj_[0-9a-f]{12}-[0-9a-f]{12}, and whether the draft pull request exists is not known/);
  assert.equal(github.pulls.length, 0);
  await first.bot.handle(first.chat.says(`/build status ${id}`));
  assert.match(first.chat.texts.at(-1)!, /its branch is public, https:\/\/github\.com\/.*tuber-auto\/.*, and whether a draft exists is not known/);
  first.store.close();

  // The service restarts: the job, the owner's preview and what happened are in the ledger, and GitHub says the rest.
  github.drop = () => undefined;
  const second = setup({ ledger: Ledger.open(dir), state, github });
  assert.equal(second.queue.publication(id)!.state, "unknown");
  assert.match(await second.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000), /^Opened the draft pull request/);
  assert.equal(github.pulls.length, 1);
  assert.equal(github.refs.size, 2);
  second.store.close();
});

test("a lost answer from the publisher is told as unknown with a branch possibly public, and asking again finds the one draft", async () => {
  const github = new FakeGitHub();
  let lose = true;
  const s = setup({
    github,
    client: async (request) => {
      const publisher = new Publisher({
        repo: REPO,
        permitKey: KEY,
        check: async (edits) => ({ ok: true, passed: true, diagnostics: "", base: github.base, editsDigest: editsDigest(edits) }),
        api: (access) => installationApi({ apiUrl: "https://api.github.test", appId: APP_ID, installationId: INSTALLATION, privateKey: PRIVATE, repo: REPO }, Date.now(), github.fetch, access),
      });
      const reply = await publisher.publish(request);
      // The draft was made; the socket closed before the answer arrived.
      if (lose) return { ok: false, kind: "unknown", reason: "the publisher ended without an answer, so a branch may already be public" };
      return reply;
    },
  });
  const { id, digest } = await checked(s);
  await shown(s, id);

  assert.match(await s.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000), /not known .*a branch may already be public/);
  lose = false;
  assert.match(await s.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000), /^Found the draft pull request/);
  assert.equal(github.pulls.length, 1);
});

// Intent: TUBE-53 review, "a restart after a write with unknown outcome": a draft that GitHub made while its
// answer was lost, and a send that was still in flight when the service stopped, are each found again after
// a restart from the ledger on disk, and still yield one draft.
test("a draft made while its answer was lost is found again after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-ledger-"));
  const state = mkdtempSync(join(tmpdir(), "tuber-state-"));
  const github = new FakeGitHub();
  const first = setup({ ledger: Ledger.open(dir), state, github, lose: true });
  const { id, digest } = await checked(first);
  await shown(first, id);
  assert.match(await first.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000), /not known/);
  assert.equal(github.pulls.length, 1);
  first.store.close();

  const second = setup({ ledger: Ledger.open(dir), state, github });
  assert.equal(second.queue.publication(id)!.state, "unknown");
  assert.match(await second.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000), /^Found the draft pull request/);
  assert.equal(github.pulls.length, 1);
});

test("a send still in flight when the service stopped is asked about again once its time has passed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-ledger-"));
  const state = mkdtempSync(join(tmpdir(), "tuber-state-"));
  const github = new FakeGitHub();
  const first = setup({ ledger: Ledger.open(dir), state, github, client: () => new Promise(() => {}) });
  const { id, digest } = await checked(first);
  await shown(first, id);
  void first.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(first.queue.publication(id)!.state, "sending");
  first.store.close();

  const second = setup({ ledger: Ledger.open(dir), state, github });
  assert.match(await second.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000), /is being published now/);
  second.store.database.prepare("UPDATE build_publications SET updated_at = 0 WHERE job_id = ?").run(id);
  assert.match(await second.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000), /^Opened the draft pull request/);
  assert.equal(github.pulls.length, 1);
});

test("a branch known to be public is not forgotten when a later try is refused", async () => {
  const answers: PublishReply[] = [
    { ok: false, kind: "branch", branch: "tuber-auto/bj_x-1", reason: "GitHub refused the pull request (403)" },
    { ok: false, kind: "refused", reason: "publication is off: rulesets cannot be read" },
  ];
  const s = setup({ client: async () => answers.shift()! });
  const { id, digest } = await checked(s);
  await shown(s, id);
  await s.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000);
  const later = await s.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000);

  assert.match(later, /Its branch https:\/\/github\.com\/brian-bell\/tuber\/tree\/tuber-auto\/bj_x-1 was last seen public and the latest try could not confirm/);
  await s.bot.handle(s.chat.says(`/build status ${id}`));
  assert.match(s.chat.texts.at(-1)!, /A branch was last seen public, https:\/\/github\.com\/.*bj_x-1, and the latest try could not confirm/);
  s.queue.beginPublish(id, Date.now() + 1);
  await s.bot.handle(s.chat.says(`/build status ${id}`));
  assert.match(s.chat.texts.at(-1)!, /Publishing is in progress now; a branch was last seen public, .*bj_x-1/);
  // A send whose end was never seen, past the window in which it is still held, is not in progress any more.
  s.store.database.prepare("UPDATE build_publications SET updated_at = 0 WHERE job_id = ?").run(id);
  await s.bot.handle(s.chat.says(`/build status ${id}`));
  assert.match(s.chat.texts.at(-1)!, /its end was never seen, so its result is not known; a branch was last seen public, .*bj_x-1/);
});

// Intent: the owner chose to keep the chat responsive and queue checks one at a time (TUBE-53 decision "background-serial").
test("a publication does not hold the chat, and a build's check waits for the checker while it runs", async () => {
  let release: (reply: PublishReply) => void = () => {};
  const held = new Promise<PublishReply>((resolve) => (release = resolve));
  const s = setup({ client: () => held });
  const { id, digest } = await checked(s);
  await shown(s, id);

  await s.bot.handle(s.chat.says(`/build publish ${id} ${digest.slice(0, 8)}`));
  assert.match(s.chat.texts.at(-1)!, /^Publishing bj_[0-9a-f]{12} has started\./);
  // The chat answers other commands while the recheck is still running.
  await s.bot.handle(s.chat.says(`/build status ${id}`));
  assert.match(s.chat.texts.at(-1)!, /Publishing is in progress now/);

  // A second build's offline check queues behind the publication's.
  await s.bot.handle(s.chat.says("/build list the second three links"));
  const claimed = s.queue.claim(Date.now());
  assert.equal(claimed.kind, "job");
  let ended = false;
  const run = s.build.run((claimed as { job: Parameters<typeof s.build.run>[0] }).job).then(() => (ended = true));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(ended, false);

  release({ ok: true, created: true, url: "https://github.com/brian-bell/tuber/pull/9" } as PublishReply);
  await run;
  await s.bot.idle();
  assert.equal(ended, true);
  assert.match(s.chat.texts.join("\n"), /Opened the draft pull request for bj_[0-9a-f]{12}: https:\/\/github\.com\/brian-bell\/tuber\/pull\/9/);
});


// Intent: the captain's choice to queue checks one at a time (TUBE-53 decision "background-serial"): a publication that has not
// begun does not begin once the service is stopping, and one asked about while a fresh send is held is told so at once.
test("a publication still waiting for the checker does not begin when the service stops, and nothing is recorded for it", async () => {
  let release: (reply: PublishReply) => void = () => {};
  const held = new Promise<PublishReply>((resolve) => (release = resolve));
  const s = setup({ client: () => held });
  const first = await checked(s);
  await shown(s, first.id);
  await s.bot.handle(s.chat.says("/build list the second three links"));
  const claimed = s.queue.claim(Date.now());
  assert.equal(claimed.kind, "job");
  const second = (claimed as { job: { id: string } }).job.id;
  await s.build.run((claimed as { job: Parameters<typeof s.build.run>[0] }).job);
  const done = s.queue.get(second, OWNER)!;
  await shown(s, second);
  void s.build.publish(first.id, OWNER, first.digest.slice(0, 8), 1_000_000);
  await new Promise((resolve) => setImmediate(resolve));

  const stop = new AbortController();
  const waiting = s.build.publish(second, OWNER, done.digest!.slice(0, 8), 1_000_000, stop.signal);
  stop.abort();
  assert.match(await waiting, /did not start because the service was stopping; nothing was sent/);
  assert.equal(s.queue.publication(second), undefined);
  release({ ok: false, kind: "refused", reason: "ended" });
});

test("asked again while a fresh send is on record, the owner is told it is being published and nothing starts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-ledger-"));
  const state = mkdtempSync(join(tmpdir(), "tuber-state-"));
  const github = new FakeGitHub();
  const first = setup({ ledger: Ledger.open(dir), state, github, client: () => new Promise(() => {}) });
  const { id, digest } = await checked(first);
  await shown(first, id);
  void first.build.publish(id, OWNER, digest.slice(0, 8), 1_000_000);
  await new Promise((resolve) => setImmediate(resolve));
  first.store.close();

  const second = setup({ ledger: Ledger.open(dir), state, github });
  const asked = second.build.startPublish(id, OWNER, digest.slice(0, 8), 1_000_000);
  assert.match(asked.told, /is being published now/);
  assert.equal(asked.begin, undefined);
});

// Intent: the captain's choice to queue checks one at a time (TUBE-53 decision "background-serial"): a build's check does not start
// while a publisher that was lost may still be occupying the checker.
test("a build's offline check waits while a lost publisher's hold is armed", async () => {
  const publishHold = new TeardownHold();
  publishHold.arm(60_000);
  const s = setup({ publishHold });
  await s.bot.handle(s.chat.says("/build list the first three links"));
  const claimed = s.queue.claim(Date.now());
  assert.equal(claimed.kind, "job");
  const job = (claimed as { job: Parameters<typeof s.build.run>[0] }).job;
  let ended = false;
  const run = s.build.run(job).then(() => (ended = true));
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(ended, false);
  publishHold.release();
  await run;
  assert.equal(s.queue.get(job.id, OWNER)!.state, "checked");
});

// Intent: the approved plan's "preview" means the owner sees what would be public, so text the bot knows to
// be one of its secrets is never sent in a message nor published. Last, since a registered secret stays registered.
test("a patch holding a secret the bot knows is neither shown nor published, even if it was shown before", async () => {
  const s = setup();
  const { id, digest } = await checked(s);
  // Shown whole while nothing was secret; the secret becomes known before the owner confirms.
  await shown(s, id);
  const secret = goodPatch().match(/First links/)![0];
  registerSecret(secret);
  await s.bot.handle(s.chat.says(`/build publish ${id} ${digest.slice(0, 8)}`));
  assert.match(s.chat.texts.at(-1)!, /looks like one of my secrets, so nothing was sent/);
  assert.equal(s.sent.length, 0);
  assert.equal(s.github.seen.length, 0);

  const messages = await shown(s, id);
  assert.equal(messages.length, 1);
  assert.match(messages[0]!, /looks like one of my secrets/);
  assert.equal(messages[0]!.includes(secret), false);
});
