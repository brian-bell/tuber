import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Bot } from "../src/bot.js";
import { editsDigest, type Checker } from "../src/build/check.js";
import type { PublisherClient } from "../src/publish/client.js";
import { BuildQueue } from "../src/build/queue.js";
import { BuildService } from "../src/build/service.js";
import { setupBuild } from "../src/build/setup.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { installationApi } from "../src/publish/github.js";
import { Publisher } from "../src/publish/publisher.js";
import { SKILLS_DIR } from "../src/skills/registry.js";
import { config, FakeChat, ledger as freshLedger, Library, OWNER } from "./fakes.js";
import { APP_ID, FakeGitHub, INSTALLATION, PRIVATE, REPO } from "./github.js";
import { goodEdits, goodPatch } from "./skill-fixture.js";

// Intent: the approved publication setting "confirm-diff": a checked patch becomes
// public only after the owner, in their own typed command in the private chat, has
// named the digest of the patch they were shown, and publication is off unless set.

const KEY = "p".repeat(40);

function setup(options: { client?: PublisherClient; publishing?: boolean } = {}) {
  const github = new FakeGitHub();
  const publisher = new Publisher({
    repo: REPO,
    permitKey: KEY,
    api: () => installationApi({ apiUrl: "https://api.github.test", appId: APP_ID, installationId: INSTALLATION, privateKey: PRIVATE, repo: REPO }, Date.now(), github.fetch),
  });
  const sent: unknown[] = [];
  const client: PublisherClient = options.client ?? (async (request) => (sent.push(request), publisher.publish(request)));
  const store = freshLedger();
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
    stateDir: mkdtempSync(join(tmpdir(), "tuber-state-")),
    skillsDir: SKILLS_DIR,
    base: github.base,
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
  return { bot, chat, store, queue, build, github, sent };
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
    assert.equal((await build.publish("bj_000000000000", OWNER, "abcdef12")) !== "Publishing is off on this install.", on, name);
    stop();
  }
});

test("the owner is shown the patch, then names its digest, and one draft opens", async () => {
  const s = setup();
  const { id, digest } = await checked(s);
  assert.match(s.chat.texts.at(-1)!, new RegExp(`Nothing is public yet\\. /build diff ${id} shows the patch; /build publish ${id} ${digest.slice(0, 8)} opens one draft`));

  const before = s.chat.texts.length;
  await s.bot.handle(s.chat.says(`/build diff ${id}`));
  const shown = s.chat.texts.slice(before);
  assert.match(shown[0]!, new RegExp(`sha256 ${digest}`));
  assert.equal(shown.slice(1).join(""), goodPatch());
  assert.match(shown[1]!, /^diff --git a\/src\/skills\/generated\/first-links\/manifest\.json/);
  assert.equal(s.sent.length, 0);

  await s.bot.handle(s.chat.says(`/build publish ${id} ${digest.slice(0, 8)}`));

  assert.match(s.chat.texts.at(-1)!, /^Opened the draft pull request for bj_[0-9a-f]{12}: https:\/\/github\.com\/brian-bell\/tuber\/pull\/1 It is a draft; nothing is merged or deployed\.$/);
  assert.equal(s.github.pulls.length, 1);
  assert.equal(s.github.pulls[0]!.draft, true);

  await s.bot.handle(s.chat.says(`/build publish ${id} ${digest.slice(0, 8)}`));
  assert.match(s.chat.texts.at(-1)!, /already has its draft pull request: https:\/\/github\.com\/brian-bell\/tuber\/pull\/1/);
  assert.equal(s.sent.length, 1);
  await s.bot.handle(s.chat.says(`/build status ${id}`));
  assert.match(s.chat.texts.at(-1)!, /A draft pull request was opened: https:\/\/github\.com\/brian-bell\/tuber\/pull\/1/);
});

test("only the owner's own typed confirmation naming the right digest reaches the publisher", async () => {
  const s = setup();
  const { id, digest } = await checked(s);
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
  const other = s.build.publish(id, OWNER + 1, digest.slice(0, 8));

  assert.equal(await other, `I have no checked build ${id}.`);
  assert.equal(s.sent.length, 0);
  assert.equal(s.github.seen.length, 0);
  assert.match(s.chat.texts.join("\n"), /not from a forwarded or inline-bot message/);
  assert.match(s.chat.texts.join("\n"), /That is not the start of .*digest/);
});

test("a patch changed on disk after its check is never sent", async () => {
  const s = setup();
  const { id, digest } = await checked(s);
  writeFileSync(s.build.patchPath(id), "diff --git a/src/bot.ts b/src/bot.ts\n");

  assert.match(await s.build.publish(id, OWNER, digest.slice(0, 8)), /not the one that was checked, so nothing was sent/);
  assert.equal(s.sent.length, 0);
  assert.deepEqual(s.build.diff(id, OWNER), [`The patch for ${id} is no longer here or is not the one that was checked.`]);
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
  const ask = () => s.build.publish(id, OWNER, digest.slice(0, 8));

  assert.match(await ask(), /not known \(the publisher did not answer\)\. Asking again reads GitHub first and never opens a second draft/);
  const second = ask();
  assert.match(await ask(), /is being published now/);
  release();
  assert.match(await second, /Found the draft pull request .*pull\/9/);
  assert.equal(calls, 2);
});

test("a refusal from the publisher is told as it is, and a patch it refuses may be asked again later", async () => {
  const s = setup({ client: async () => ({ ok: false, kind: "refused", reason: "publication is off: the App could bypass ruleset main" }) });
  const { id, digest } = await checked(s);

  assert.equal(await s.build.publish(id, OWNER, digest.slice(0, 8)), `Nothing was published for ${id}: publication is off: the App could bypass ruleset main.`);
  assert.equal(s.queue.publication(id)!.state, "refused");
  assert.notEqual(await s.build.publish(id, OWNER, digest.slice(0, 8)), `${id} is being published now; ask again in a few minutes.`);
});
