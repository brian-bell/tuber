import assert from "node:assert/strict";
import { test } from "node:test";
import { installationApi } from "../src/publish/github.js";
import { mintPermit } from "../src/publish/permit.js";
import { verifyProtection } from "../src/publish/protection.js";
import { Publisher, type PublishReply } from "../src/publish/publisher.js";
import { APP_ID, FakeGitHub, INSTALLATION, PRIVATE, REPO, ruleset } from "./github.js";
import { goodPatch } from "./skill-fixture.js";
import { createHash } from "node:crypto";

// Intent: TUBE-40 part 3, the draft publisher: "a bot-only branch, a narrowly
// authorized GitHub App, exact one-draft reconciliation and no merge/deploy", and
// "keep production publication off if protection cannot be verified".

const KEY = "p".repeat(40);
const NOW = 5_000_000;
const JOB = "bj_0123456789ab";

function setup(github = new FakeGitHub()) {
  const audit: Record<string, unknown>[] = [];
  const publisher = new Publisher({
    repo: REPO,
    permitKey: KEY,
    now: () => NOW,
    audit: (line) => audit.push(line),
    api: () => installationApi({ apiUrl: "https://api.github.test", appId: APP_ID, installationId: INSTALLATION, privateKey: PRIVATE, repo: REPO }, NOW, github.fetch),
  });
  const patch = goodPatch();
  const digest = createHash("sha256").update(patch).digest("hex");
  const request = (over: { base?: string; job?: string; slug?: string } = {}) => ({
    patch,
    permit: mintPermit(KEY, { job: over.job ?? JOB, digest, base: over.base ?? github.base, slug: over.slug ?? "first-links", repo: REPO, owner: 1 }, NOW),
  });
  return { github, publisher, audit, patch, digest, request };
}

const refused = (reply: PublishReply) => (reply as { reason: string }).reason;

test("a checked patch becomes one draft from a tuber-auto branch, and nothing else is written", async () => {
  const { github, publisher, request, digest } = setup();

  const reply = await publisher.publish(request());

  assert.equal(reply.ok, true);
  assert.equal((reply as { created: boolean }).created, true);
  const branch = `tuber-auto/${JOB}-${digest.slice(0, 12)}`;
  assert.equal(github.pulls.length, 1);
  assert.equal(github.pulls[0]!.draft, true);
  assert.equal(github.pulls[0]!.head.ref, branch);
  assert.equal(github.pulls[0]!.base.ref, "main");
  assert.equal(github.pulls[0]!.title, "feat(skills): add first-links");
  // main is where it was, and the branch is one commit on it with exactly the three new files.
  assert.equal(github.refs.get("refs/heads/main"), github.base);
  const commit = github.commits.get(github.refs.get(`refs/heads/${branch}`)!)!;
  assert.deepEqual(commit.parents, [github.base]);
  assert.deepEqual(commit.files, ["src/skills/generated/first-links/manifest.json", "src/skills/generated/first-links/examples.json"]);
  // Every write is one of the four that make a branch and a draft; none is a merge, an update, a delete or another ref.
  assert.deepEqual(
    github.writes.map((w) => `${w.method} ${w.path.replace(/^\/repos\/[^/]+\/[^/]+/, "")}`),
    ["POST /app/installations/777/access_tokens", "POST /git/blobs", "POST /git/blobs", "POST /git/trees", "POST /git/commits", "POST /git/refs", "POST /pulls"],
  );
  assert.deepEqual(github.writes.find((w) => w.path.endsWith("access_tokens"))!.body, { repositories: ["tuber"], permissions: { contents: "write", pull_requests: "write" } });
  assert.equal(github.writes.every((w) => w.status >= 200 && w.status < 300), true);
});

test("asking again for a published patch finds its draft and writes nothing", async () => {
  const { github, publisher, request } = setup();
  await publisher.publish(request());
  const writes = github.writes.length;

  const again = await publisher.publish(request());

  assert.equal(again.ok, true);
  assert.equal((again as { created: boolean }).created, false);
  assert.equal(github.pulls.length, 1);
  // Only the new installation token was asked for.
  assert.equal(github.writes.length, writes + 1);
});

test("a write whose answer was lost is read back, never written twice", async () => {
  // Each place the answer can be lost: after the branch is made, and after the draft is.
  for (const lost of ["/git/refs", "/pulls"]) {
    const { github, publisher, request } = setup();
    github.drop = (method, path) => (method === "POST" && path.endsWith(lost) ? "after" : undefined);
    const first = await publisher.publish(request());
    // The read after the lost answer finds what was made, so the draft is still the one.
    assert.equal(first.ok, true, lost);
    assert.equal(github.pulls.length, 1, lost);
    assert.equal(github.seen.filter((s) => s.method === "POST" && s.path.endsWith(lost)).length, 1, lost);
  }
});

test("a write that never reached GitHub is unknown, and asking again completes exactly one draft", async () => {
  for (const lost of ["/git/refs", "/pulls"]) {
    const { github, publisher, request } = setup();
    github.drop = (method, path) => (method === "POST" && path.endsWith(lost) ? "before" : undefined);
    const first = await publisher.publish(request());
    assert.equal(first.ok, false, lost);
    assert.equal((first as { kind: string }).kind, "unknown", lost);
    assert.match(refused(first), /may or may not/, lost);

    github.drop = () => undefined;
    const second = await publisher.publish(request());
    assert.equal(second.ok, true, lost);
    assert.equal(github.pulls.length, 1, lost);
    assert.equal(github.refs.size, 2, lost);
  }
});

test("an open draft of another patch stops a second, and a branch with other content is left alone", async () => {
  const { github, publisher, request } = setup();
  await publisher.publish(request());

  const second = await publisher.publish(request({ job: "bj_aaaaaaaaaaaa" }));
  assert.match(refused(second), /another draft from Tuber is still open/);
  assert.equal(github.pulls.length, 1);

  const squatted = setup();
  const name = `tuber-auto/${JOB}-${squatted.digest.slice(0, 12)}`;
  squatted.github.commits.set("c".repeat(40), { parents: [squatted.github.base], tree: "t", files: ["src/bot.ts"] });
  squatted.github.refs.set(`refs/heads/${name}`, "c".repeat(40));
  const reply = await squatted.publisher.publish(squatted.request());
  assert.match(refused(reply), /other content; it is left alone/);
  assert.equal(squatted.github.pulls.length, 0);
  assert.equal(squatted.github.writes.length, 1);
});

test("a patch whose pull request was closed is not opened again", async () => {
  const { github, publisher, request } = setup();
  await publisher.publish(request());
  github.pulls[0]!.state = "closed";

  const reply = await publisher.publish(request());

  assert.match(refused(reply), /no longer open/);
  assert.equal(github.pulls.length, 1);
});

test("main having moved, an existing skill of that name, or an unreadable main refuses before any branch exists", async () => {
  const moved = setup();
  const reply = await moved.publisher.publish(moved.request({ base: "f".repeat(40) }));
  assert.match(refused(reply), /main has moved/);

  const taken = setup();
  taken.github.files.get(taken.github.base)!.set("src/skills/generated/first-links/manifest.json", "{}\n");
  assert.match(refused(await taken.publisher.publish(taken.request())), /already exists on main/);

  for (const github of [moved.github, taken.github]) {
    assert.equal(github.pulls.length, 0);
    assert.equal(github.refs.size, 1);
    assert.equal(github.writes.every((w) => w.path.endsWith("access_tokens")), true);
  }
});

test("a bad request or permit reaches GitHub for nothing at all", async () => {
  const { github, publisher, request } = setup();
  const good = request();
  const replies = [
    await publisher.publish({ patch: good.patch }),
    await publisher.publish({ ...good, patch: good.patch.replace("First links", "Fixt links") }),
    await publisher.publish({ ...good, permit: `${good.permit}x` }),
    await publisher.publish(request({ slug: "other-skill" })),
  ];
  assert.deepEqual(replies.map((r) => (r as { kind: string }).kind), ["refused", "refused", "refused", "refused"]);
  assert.equal(github.seen.length, 0);
});

test("an installation token broader than Contents and Pull requests write on the one repository is never used", async () => {
  for (const change of [
    (g: FakeGitHub) => (g.permissions = { ...g.permissions, administration: "write" }),
    (g: FakeGitHub) => (g.permissions = { contents: "write", metadata: "read" }),
    (g: FakeGitHub) => (g.permissions = { contents: "write", pull_requests: "write", workflows: "write", metadata: "read" }),
    (g: FakeGitHub) => (g.repositories = [REPO, "brian-bell/other"]),
    (g: FakeGitHub) => (g.repositories = ["brian-bell/other"]),
    (g: FakeGitHub) => (g.selection = "all"),
  ]) {
    const { github, publisher, request } = setup();
    change(github);
    const reply = await publisher.publish(request());
    assert.match(refused(reply), /installation token could not be made as narrow/);
    assert.deepEqual(github.seen.map((s) => s.path), [`/app/installations/${INSTALLATION}/access_tokens`]);
  }
});

test("publication is refused unless the rules read back as the shipped ones, for every way they can fall short", async () => {
  const sets = ruleset();
  const without = (set: Record<string, any>, type: string) => ({ ...set, rules: set.rules.filter((r: any) => r.type !== type) });
  // The branches ruleset also reaches main unless it is told not to, which would hide a gap in the main one.
  const apart = { ...sets.branches, conditions: { ref_name: { include: ["~ALL"], exclude: ["refs/heads/tuber-auto/**", "refs/heads/main"] } } };
  const cases: [string, (g: FakeGitHub) => void, RegExp][] = [
    ["no rulesets", (g) => (g.rulesets = []), /no active rule of type pull_request reaches refs\/heads\/main/],
    ["unreadable rulesets", (g) => (g.rulesetStatus = 403), /cannot be read \(403\)/],
    ["main may be updated", (g) => (g.rulesets = [without(sets.main, "update"), apart, sets.tags]), /type update reaches refs\/heads\/main/],
    ["main may be force pushed", (g) => (g.rulesets = [without(sets.main, "non_fast_forward"), apart, sets.tags]), /non_fast_forward/],
    ["main may be deleted", (g) => (g.rulesets = [without(sets.main, "deletion"), apart, sets.tags]), /deletion/],
    ["no pull request rule", (g) => (g.rulesets = [without(sets.main, "pull_request"), apart, sets.tags]), /pull_request/],
    ["no approving review", (g) => (g.rulesets = [{ ...sets.main, rules: sets.main.rules.map((r: any) => (r.type === "pull_request" ? { type: r.type, parameters: { required_approving_review_count: 0 } } : r)) }, sets.branches, sets.tags]), /approving review/],
    ["the test check is not required", (g) => (g.rulesets = [{ ...sets.main, rules: sets.main.rules.map((r: any) => (r.type === "required_status_checks" ? { type: r.type, parameters: { required_status_checks: [{ context: "lint" }] } } : r)) }, sets.branches, sets.tags]), /does not require the test check/],
    ["the rules are only evaluated", (g) => (g.rulesets = [{ ...sets.main, enforcement: "evaluate" }, sets.branches, sets.tags]), /reaches refs\/heads\/main/],
    ["the App may bypass main", (g) => (g.rulesets = [{ ...sets.main, current_user_can_bypass: "always" }, sets.branches, sets.tags]), /could bypass/],
    ["GitHub does not say whether the App may bypass", (g) => (g.rulesets = [{ ...sets.main, current_user_can_bypass: undefined }, sets.branches, sets.tags]), /could bypass/],
    ["other branches are open", (g) => (g.rulesets = [sets.main, sets.tags]), /creation reaches refs\/heads\/probe-outside/],
    ["tags are open", (g) => (g.rulesets = [sets.main, sets.branches]), /creation reaches refs\/tags/],
    ["the App's own branches are closed too", (g) => (g.rulesets = [sets.main, { ...sets.branches, conditions: { ref_name: { include: ["~ALL"], exclude: [] } } }, sets.tags]), /stops the App creating tuber-auto/],
  ];
  for (const [name, change, reason] of cases) {
    const { github, publisher, request } = setup();
    change(github);
    const reply = await publisher.publish(request());
    assert.equal(reply.ok, false, name);
    assert.match(refused(reply), reason, name);
    assert.match(refused(reply), /publication is off/, name);
    assert.equal(github.writes.filter((w) => !w.path.endsWith("access_tokens")).length, 0, name);
  }
});

test("the shipped rules pass the verifier", async () => {
  const github = new FakeGitHub();
  const api = await installationApi({ apiUrl: "https://api.github.test", appId: APP_ID, installationId: INSTALLATION, privateKey: PRIVATE, repo: REPO }, NOW, github.fetch);
  assert.deepEqual(await verifyProtection(api, REPO), { ok: true });
});

test("every publication leaves one audit line without a patch or token", async () => {
  const { publisher, request, audit } = setup();
  await publisher.publish(request());
  await publisher.publish({ nonsense: true });
  assert.deepEqual(audit.map((a) => a.result), ["published", "refused"]);
  assert.doesNotMatch(JSON.stringify(audit), /ghs_|diff --git/);
});
