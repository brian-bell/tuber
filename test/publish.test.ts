import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { socketChecker } from "../src/build/clients.js";
import { renderPatch, skillPath, type Edits } from "../src/build/edits.js";
import { editsDigest, type Checker, type CheckReply } from "../src/build/check.js";
import { installationApi } from "../src/publish/github.js";
import { mintPermit } from "../src/publish/permit.js";
import { socketPublisher } from "../src/publish/client.js";
import { TeardownHold } from "../src/build/wire.js";
import { Publisher, type PublishReply } from "../src/publish/publisher.js";
import { APP_ID, FakeGitHub, INSTALLATION, PRIVATE, REPO } from "./github.js";
import { goodEdits, transformEdits } from "./skill-fixture.js";

// Intent: TUBE-40 part 3, the draft publisher: "a bot-only branch, a narrowly
// authorized GitHub App, exact one-draft reconciliation and no merge/deploy", and
// "recheck base, diff hash, tests, owner decision and repository guards before
// minting a token".

const KEY = "p".repeat(40);
const NOW = 5_000_000;
const JOB = "bj_0123456789ab";

function setup(github = new FakeGitHub(), edits: Edits = goodEdits()) {
  const audit: Record<string, unknown>[] = [];
  const checks: Edits[] = [];
  const state: { check: (edits: Edits) => CheckReply; audit: (line: Record<string, unknown>) => void; now: number } = {
    now: NOW,
    check: (e) => ({ ok: true, passed: true, diagnostics: "", base: github.base, editsDigest: editsDigest(e) }),
    audit: (line) => void audit.push(line),
  };
  const check: Checker = async (e) => (checks.push(e), state.check(e));
  const publisher = new Publisher({
    repo: REPO,
    permitKey: KEY,
    now: () => state.now,
    check,
    audit: (line) => state.audit(line),
    api: (access) => installationApi({ apiUrl: "https://api.github.test", appId: APP_ID, installationId: INSTALLATION, privateKey: PRIVATE, repo: REPO }, NOW, github.fetch, access),
  });
  const patch = renderPatch(edits);
  const digest = createHash("sha256").update(patch).digest("hex");
  const request = (over: { base?: string; job?: string; slug?: string } = {}) => ({
    patch,
    permit: mintPermit(KEY, { job: over.job ?? JOB, digest, base: over.base ?? github.base, slug: over.slug ?? edits.slug, repo: REPO, owner: 1 }, NOW),
  });
  const branch = `tuber-auto/${JOB}-${digest.slice(0, 12)}`;
  return { github, publisher, audit, patch, digest, request, state, checks, branch, edits };
}

const reasonOf = (reply: PublishReply) => (reply as { reason: string }).reason;
const kindOf = (reply: PublishReply) => (reply.ok ? "ok" : reply.kind);
const tokens = (github: FakeGitHub) => github.seen.filter((s) => s.path.endsWith("access_tokens"));
const objectWrites = (github: FakeGitHub) => github.writes.filter((w) => !w.path.endsWith("access_tokens"));

test("a checked patch becomes one draft from a tuber-auto branch, and nothing else is written", async () => {
  const { github, publisher, request, digest, branch, checks } = setup();

  const reply = await publisher.publish(request());

  assert.equal(reply.ok, true);
  assert.equal((reply as { created: boolean }).created, true);
  assert.equal(github.pulls.length, 1);
  assert.equal(github.pulls[0]!.draft, true);
  assert.equal(github.pulls[0]!.head.ref, branch);
  assert.equal(github.pulls[0]!.base.ref, "main");
  assert.equal(github.pulls[0]!.title, "feat(skills): add first-links");
  assert.match(github.pulls[0]!.body, new RegExp(`<!-- tuber-publication ${JOB} ${digest} -->`));
  // main is where it was, and the branch is one commit on it with exactly the new files.
  assert.equal(github.refs.get("refs/heads/main"), github.base);
  const commit = github.commits.get(github.refs.get(`refs/heads/${branch}`)!)!;
  assert.deepEqual(commit.parents, [github.base]);
  assert.deepEqual(commit.files, ["src/skills/generated/first-links/manifest.json", "src/skills/generated/first-links/examples.json"]);
  // Every write is one of those that make a branch and a draft; none is a merge, an update, a delete or another ref.
  assert.deepEqual(
    objectWrites(github).map((w) => `${w.method} ${w.path.replace(/^\/repos\/[^/]+\/[^/]+/, "")}`),
    ["POST /git/blobs", "POST /git/blobs", "POST /git/trees", "POST /git/commits", "POST /git/refs", "POST /pulls"],
  );
  assert.equal(objectWrites(github).every((w) => w.status >= 200 && w.status < 300), true);
  // The offline check ran once, on the files of the patch, and the token for writing was asked for after every read.
  assert.deepEqual(checks, [goodEdits()]);
  assert.deepEqual(tokens(github).map((t) => (t.body as { permissions: unknown }).permissions), [
    { contents: "read", pull_requests: "read" },
    { contents: "write", pull_requests: "write" },
  ]);
  assert.deepEqual((tokens(github)[0]!.body as { repositories: string[] }).repositories, ["tuber"]);
  const writeAt = github.seen.findIndex((s) => s.method === "POST" && s.path.endsWith("access_tokens") && (s.body as { permissions: { contents: string } }).permissions.contents === "write");
  assert.equal(github.seen.slice(0, writeAt).every((s) => s.method === "GET" || s.path.endsWith("access_tokens")), true);
  assert.ok(github.seen.slice(0, writeAt).some((s) => s.path.includes("/rulesets")));
});

test("a skill with a transform is published as its three regular files", async () => {
  const { github, publisher, request, branch } = setup(new FakeGitHub(), transformEdits());

  const reply = await publisher.publish(request());

  assert.equal(reply.ok, true);
  const commit = github.commits.get(github.refs.get(`refs/heads/${branch}`)!)!;
  assert.deepEqual(commit.files, ["manifest.json", "transform.ts", "examples.json"].map((f) => skillPath("host-count", f as "manifest.json")));
  assert.equal(github.blobs.size, 3);
  assert.equal(github.pulls[0]!.title, "feat(skills): add host-count");
});

test("asking again for a published patch finds its draft and asks for no write token and writes nothing", async () => {
  const { github, publisher, request, checks } = setup();
  await publisher.publish(request());
  const writes = github.writes.length;
  const minted = tokens(github).length;

  const again = await publisher.publish(request());

  assert.equal(again.ok, true);
  assert.equal((again as { created: boolean }).created, false);
  assert.equal(github.pulls.length, 1);
  assert.equal(github.writes.length, writes + 1);
  assert.equal(tokens(github).length, minted + 1);
  assert.equal(checks.length, 1);
});

test("an existing draft is found even when main has since moved, but a branch without a draft is not completed on a stale base", async () => {
  const published = setup();
  await published.publisher.publish(published.request());
  published.github.refs.set("refs/heads/main", "9".repeat(40));
  const found = await published.publisher.publish(published.request());
  assert.equal(found.ok, true);
  assert.equal((found as { created: boolean }).created, false);

  const half = setup();
  half.github.drop = (method, path) => (method === "POST" && path.endsWith("/pulls") ? "before" : undefined);
  // Whether the draft exists is not known, and that is not told as its being missing.
  const lost = await half.publisher.publish(half.request());
  assert.deepEqual([kindOf(lost), (lost as { branch: string }).branch], ["unknown", half.branch]);
  half.github.drop = () => undefined;
  half.github.refs.set("refs/heads/main", "9".repeat(40));
  const stale = await half.publisher.publish(half.request());
  assert.deepEqual([kindOf(stale), (stale as { branch: string }).branch], ["branch", half.branch]);
  assert.match(reasonOf(stale), /main has moved/);
  assert.equal(half.github.pulls.length, 0);
});

test("a write whose answer was lost is read back, never made twice", async () => {
  for (const lost of ["/git/refs", "/pulls"]) {
    const { github, publisher, request } = setup();
    github.drop = (method, path) => (method === "POST" && path.endsWith(lost) ? "after" : undefined);
    const first = await publisher.publish(request());
    assert.equal(first.ok, true, lost);
    assert.equal(github.pulls.length, 1, lost);
    assert.equal(github.seen.filter((s) => s.method === "POST" && s.path.endsWith(lost)).length, 1, lost);
  }
});

test("a blob, tree or commit whose answer was lost is written again, which changes nothing, and one draft results", async () => {
  for (const lost of ["/git/blobs", "/git/trees", "/git/commits"]) {
    for (const when of ["before", "after"] as const) {
      const { github, publisher, request } = setup();
      github.drop = (method, path, nth) => (method === "POST" && path.endsWith(lost) && nth === 1 ? when : undefined);
      const reply = await publisher.publish(request());
      assert.equal(reply.ok, true, `${lost} ${when}`);
      assert.equal(github.pulls.length, 1, `${lost} ${when}`);
      assert.equal(github.refs.size, 2, `${lost} ${when}`);
    }
  }
});

test("a branch or draft that never reached GitHub is told as it stands, and asking again completes exactly one draft", async () => {
  const cases: [string, string][] = [
    ["/git/refs", "unknown"],
    // The branch is public and whether the draft exists is not known: said as that.
    ["/pulls", "unknown"],
  ];
  for (const [lost, kind] of cases) {
    const { github, publisher, request, branch } = setup();
    github.drop = (method, path) => (method === "POST" && path.endsWith(lost) ? "before" : undefined);
    const first = await publisher.publish(request());
    assert.equal(kindOf(first), kind, lost);
    assert.match(reasonOf(first), /may or may not/, lost);
    if (lost === "/pulls") assert.equal((first as { branch: string }).branch, branch);

    github.drop = () => undefined;
    const second = await publisher.publish(request());
    assert.equal(second.ok, true, lost);
    assert.equal(github.pulls.length, 1, lost);
    assert.equal(github.refs.size, 2, lost);
  }
});

test("a PR refused after the branch is public is a branch reply, not a refusal", async () => {
  const { github, publisher, request, branch } = setup();
  const route = github.fetch;
  const refuse: typeof fetch = async (input, init) => (String(input).endsWith("/pulls") && init?.method === "POST" ? new Response(JSON.stringify({ message: "nope" }), { status: 403 }) : route(input, init));
  const refusing = new Publisher({ repo: REPO, permitKey: KEY, now: () => NOW, check: async (e) => ({ ok: true, passed: true, diagnostics: "", base: github.base, editsDigest: editsDigest(e) }), api: (access) => installationApi({ apiUrl: "https://api.github.test", appId: APP_ID, installationId: INSTALLATION, privateKey: PRIVATE, repo: REPO }, NOW, refuse, access) });

  const reply = await refusing.publish(request());

  assert.deepEqual([kindOf(reply), (reply as { branch: string }).branch], ["branch", branch]);
  assert.match(reasonOf(reply), /refused the pull request \(403\)/);
});

test("an open draft of another patch stops a second, and a branch with other content or a mode is left alone", async () => {
  const { github, publisher, request } = setup();
  await publisher.publish(request());
  const second = await publisher.publish(request({ job: "bj_aaaaaaaaaaaa" }));
  assert.match(reasonOf(second), /another draft from Tuber is still open/);
  assert.equal(github.pulls.length, 1);

  const squatted = setup();
  squatted.github.commits.set("c".repeat(40), { parents: [squatted.github.base], tree: "t", files: ["src/bot.ts"] });
  squatted.github.refs.set(`refs/heads/${squatted.branch}`, "c".repeat(40));
  assert.match(reasonOf(await squatted.publisher.publish(squatted.request())), /other content; it is left alone/);
  assert.equal(squatted.github.pulls.length, 0);
  assert.equal(objectWrites(squatted.github).length, 0);

  // The same bytes, but one file is a symlink in the tree.
  const linked = setup();
  await linked.publisher.publish(linked.request());
  linked.github.modes.set("src/skills/generated/first-links/manifest.json", "120000");
  assert.match(reasonOf(await linked.publisher.publish(linked.request())), /other content; it is left alone/);
  const half = setup();
  half.github.drop = (method, path) => (method === "POST" && path.endsWith("/pulls") ? "before" : undefined);
  await half.publisher.publish(half.request());
  half.github.modes.set("src/skills/generated/first-links/examples.json", "100755");
  half.github.drop = () => undefined;
  const reply = await half.publisher.publish(half.request());
  assert.equal(half.github.pulls.length, 0);
  assert.match(reasonOf(reply), /other content; it is left alone/);
});

test("a pull request that is not exactly this publication's draft is left alone, whichever way it differs", async () => {
  const changes: [string, (pr: Record<string, any>) => void, RegExp][] = [
    ["a head from another repository", (pr) => (pr.head.repo = { full_name: "someone/fork" }), /./],
    ["a body that names another patch", (pr) => (pr.body = pr.body.replace(/tuber-publication \S+ /, "tuber-publication bj_ffffffffffff ")), /not this publication/],
    ["a head that moved", (pr) => (pr.head.sha = "e".repeat(40)), /./],
    ["no longer a draft", (pr) => (pr.draft = false), /not its open draft/],
    ["another base", (pr) => (pr.base.ref = "release"), /not its open draft/],
  ];
  for (const [name, change, reason] of changes) {
    const { github, publisher, request } = setup();
    await publisher.publish(request());
    change(github.pulls[0]!);
    const reply = await publisher.publish(request());
    assert.equal(reply.ok, false, name);
    assert.match(reasonOf(reply), reason, name);
    assert.equal(github.pulls.length, 1, name);
  }
});

test("every open pull request is counted, beyond the first page", async () => {
  const { github, publisher, request } = setup();
  for (let i = 0; i < 120; i += 1) github.pulls.push({ number: i + 100, state: "open", draft: false, head: { ref: `feature-${i}`, repo: { full_name: REPO } }, base: { ref: "main" } });
  await publisher.publish(request());
  const again = await publisher.publish(request());
  assert.equal(again.ok, true);
  assert.equal((again as { created: boolean }).created, false);

  const crowded = setup();
  for (let i = 0; i < 120; i += 1) crowded.github.pulls.push({ number: i + 100, state: "open", draft: true, head: { ref: `tuber-auto/other-${i}`, repo: { full_name: REPO } }, base: { ref: "main" } });
  assert.match(reasonOf(await crowded.publisher.publish(crowded.request())), /another draft from Tuber is still open/);
});

test("a patch whose pull request was closed is not opened again", async () => {
  const { github, publisher, request } = setup();
  await publisher.publish(request());
  github.pulls[0]!.state = "closed";
  assert.match(reasonOf(await publisher.publish(request())), /no longer open/);
  assert.equal(github.pulls.length, 1);
});

test("main having moved, an existing skill of that name, or an unreadable main refuses before any write token is asked for", async () => {
  const moved = setup();
  assert.match(reasonOf(await moved.publisher.publish(moved.request({ base: "f".repeat(40) }))), /main has moved/);

  const taken = setup();
  taken.github.files.get(taken.github.base)!.set("src/skills/generated/first-links/manifest.json", "{}\n");
  assert.match(reasonOf(await taken.publisher.publish(taken.request())), /already exists on main/);

  for (const github of [moved.github, taken.github]) {
    assert.equal(github.pulls.length, 0);
    assert.equal(github.refs.size, 1);
    assert.equal(github.writes.length, 1);
    assert.deepEqual((tokens(github)[0]!.body as { permissions: unknown }).permissions, { contents: "read", pull_requests: "read" });
  }
});

test("a patch the offline check does not pass on the same files and commit is never written", async () => {
  const cases: [string, (e: Edits) => CheckReply, RegExp][] = [
    ["a check that could not be made", () => ({ ok: false, message: "the guest did not start" }), /could not be made: the guest did not start/],
    ["a failing check", () => ({ ok: true, passed: false, diagnostics: "x", base: "", editsDigest: "" }), /does not pass/],
    ["another commit of main", (e) => ({ ok: true, passed: true, diagnostics: "", base: "1".repeat(40), editsDigest: editsDigest(e) }), /another commit of main/],
    ["other files", () => ({ ok: true, passed: true, diagnostics: "", base: "", editsDigest: "2".repeat(64) }), /did not report the files/],
  ];
  for (const [name, answer, reason] of cases) {
    const s = setup();
    s.state.check = (e) => {
      const reply = answer(e);
      return reply.ok && reply.base === "" ? { ...reply, base: s.github.base, ...(reply.editsDigest === "" ? { editsDigest: editsDigest(e) } : {}) } : reply;
    };
    const reply = await s.publisher.publish(s.request());
    assert.equal(kindOf(reply), "refused", name);
    assert.match(reasonOf(reply), reason, name);
    assert.equal(s.github.writes.length, 1, name);
    assert.equal(tokens(s.github).length, 1, name);
  }
});

test("a bad request or permit reaches GitHub for nothing at all", async () => {
  const { github, publisher, request, checks } = setup();
  const good = request();
  const replies = [
    await publisher.publish({ patch: good.patch }),
    await publisher.publish({ ...good, patch: good.patch.replace("First links", "Fixt links") }),
    await publisher.publish({ ...good, permit: `${good.permit}x` }),
    await publisher.publish(request({ slug: "other-skill" })),
  ];
  assert.deepEqual(replies.map(kindOf), ["refused", "refused", "refused", "refused"]);
  assert.equal(github.seen.length, 0);
  assert.equal(checks.length, 0);
});

test("an installation token broader than asked, for reading or for writing, is never used", async () => {
  for (const change of [
    (g: FakeGitHub) => (g.permissions = { contents: "read", pull_requests: "read", administration: "write", metadata: "read" }),
    (g: FakeGitHub) => (g.permissions = { contents: "write", pull_requests: "write", metadata: "read" }),
    (g: FakeGitHub) => (g.permissions = { contents: "read", metadata: "read" }),
    (g: FakeGitHub) => (g.repositories = [REPO, "brian-bell/other"]),
    (g: FakeGitHub) => (g.repositories = ["brian-bell/other"]),
    (g: FakeGitHub) => (g.selection = "all"),
  ]) {
    const { github, publisher, request } = setup();
    change(github);
    assert.match(reasonOf(await publisher.publish(request())), /installation token could not be made as narrow/);
    assert.deepEqual(github.seen.map((s) => s.path), [`/app/installations/${INSTALLATION}/access_tokens`]);
  }
  // Right for reading, wrong when the write token is asked for: nothing is written.
  const { github, publisher, request } = setup();
  const route = github.fetch;
  let mints = 0;
  const wide: typeof fetch = async (input, init) => {
    const response = await route(input, init);
    if (!String(input).endsWith("access_tokens") || ++mints < 2) return response;
    const body = await response.json();
    return new Response(JSON.stringify({ ...body, permissions: { ...body.permissions, workflows: "write" } }), { status: 201 });
  };
  const half = new Publisher({ repo: REPO, permitKey: KEY, now: () => NOW, check: async (e) => ({ ok: true, passed: true, diagnostics: "", base: github.base, editsDigest: editsDigest(e) }), api: (access) => installationApi({ apiUrl: "https://api.github.test", appId: APP_ID, installationId: INSTALLATION, privateKey: PRIVATE, repo: REPO }, NOW, wide, access) });
  assert.match(reasonOf(await half.publish(request())), /as narrow/);
  assert.equal(objectWrites(github).length, 0);
});

test("every publication leaves one audit line without a patch or token, and a failure to keep it changes nothing", async () => {
  const { publisher, request, audit, state, github } = setup();
  await publisher.publish(request());
  await publisher.publish({ nonsense: true });
  assert.deepEqual(audit.map((a) => a.result), ["published", "refused"]);
  assert.doesNotMatch(JSON.stringify(audit), /ghs_|diff --git/);

  state.audit = () => {
    throw new Error("disk full");
  };
  const again = await publisher.publish(request());
  assert.equal(again.ok, true);
  assert.equal(github.pulls.length, 1);
});

// Intent: TUBE-53 review, "revalidate expiry, base and protection after the offline check" and
// "recheck the intended ref and base before the draft write".
test("what the offline check outlasts is read again before a write token is asked for", async () => {
  const cases: [string, (s: ReturnType<typeof setup>) => void, RegExp][] = [
    ["the permit expiring", (s) => (s.state.now += 11 * 60_000), /permit has expired/],
    ["main moving", (s) => s.github.refs.set("refs/heads/main", "9".repeat(40)), /main has moved/],
    ["a ruleset being deleted", (s) => s.github.rulesets.splice(0), /publication is off/],
  ];
  for (const [name, change, reason] of cases) {
    const s = setup();
    const answer = s.state.check;
    s.state.check = (e) => (change(s), answer(e));
    const reply = await s.publisher.publish(s.request());
    assert.equal(kindOf(reply), "refused", name);
    assert.match(reasonOf(reply), reason, name);
    assert.equal(tokens(s.github).length, 1, name);
    assert.equal(s.github.refs.size, 1, name);
    assert.equal(s.github.pulls.length, 0, name);
  }
});

test("an existing draft is reported only when its branch is really at the commit it names", async () => {
  const { github, publisher, request, branch } = setup();
  await publisher.publish(request());
  github.refs.set(`refs/heads/${branch}`, "d".repeat(40));
  const reply = await publisher.publish(request());
  assert.equal(reply.ok, false);
  assert.match(reasonOf(reply), /not at the commit the draft names/);
});

test("an open pull request from another repository's branch of that kind is not a draft of Tuber's", async () => {
  const { github, publisher, request } = setup();
  github.pulls.push({ number: 50, state: "open", draft: true, head: { ref: "tuber-auto/elsewhere", repo: { full_name: "someone/fork" } }, base: { ref: "main" } });
  const reply = await publisher.publish(request());
  assert.equal(reply.ok, true);
});

test("a commit written twice after a lost answer is the same commit", async () => {
  const { github, publisher, request } = setup();
  github.drop = (method, path, nth) => (method === "POST" && path.endsWith("/git/commits") && nth === 1 ? "after" : undefined);
  const reply = await publisher.publish(request());
  assert.equal(reply.ok, true);
  // GitHub stamps the time on a commit with no date of its own, so the request names one.
  assert.equal(github.commits.size, 2);
});

// Intent: TUBE-53 review, "check expiry at the point it authorizes writes" and "keep the main check next to the
// ref write": what changes after the guards were read is caught again just before the branch and the draft.
const mainReads = (when: Record<number, () => void>): import("./github.js").FakeGitHub["drop"] => (method, path, nth) => {
  if (method === "GET" && path.endsWith("/git/ref/heads/main")) when[nth]?.();
  return undefined;
};

test("the permit and main are read again next to the ref write and again before the draft", async () => {
  // Reads of main: 1 first guard, 2 after the check, 3 before the ref, 4 before the draft.
  const cases: [string, number, (s: ReturnType<typeof setup>) => void, string, RegExp, number, number][] = [
    ["the permit expiring before the ref", 3, (s) => (s.state.now += 11 * 60_000), "refused", /permit has expired/, 1, 0],
    ["main moving before the ref", 3, (s) => s.github.refs.set("refs/heads/main", "9".repeat(40)), "refused", /main has moved/, 1, 0],
    ["the permit expiring before the draft", 4, (s) => (s.state.now += 11 * 60_000), "branch", /permit has expired/, 2, 0],
    ["main moving before the draft", 4, (s) => s.github.refs.set("refs/heads/main", "9".repeat(40)), "branch", /main has moved/, 2, 0],
    ["the branch moving before the draft", 4, (s) => s.github.refs.set(`refs/heads/${s.branch}`, "d".repeat(40)), "unknown", /branch changed/, 2, 0],
  ];
  for (const [name, nth, change, kind, reason, refs, pulls] of cases) {
    const s = setup();
    s.github.drop = mainReads({ [nth]: () => change(s) });
    const reply = await s.publisher.publish(s.request());
    assert.equal(kindOf(reply), kind, name);
    assert.match(reasonOf(reply), reason, name);
    assert.equal(s.github.refs.size, refs, name);
    assert.equal(s.github.pulls.length, pulls, name);
  }
});

test("a draft whose creation was unanswered and could not be read back is unknown, with its branch named", async () => {
  const { github, publisher, request, branch } = setup();
  github.drop = (method, path, nth) => (method === "POST" && path.endsWith("/pulls") ? "before" : method === "GET" && path.endsWith("/pulls") && nth > 2 ? "before" : undefined);
  const reply = await publisher.publish(request());
  assert.deepEqual([kindOf(reply), (reply as { branch: string }).branch], ["unknown", branch]);
  assert.match(reasonOf(reply), /could not be read back/);
});

test("what stands on GitHub is still reported when the rules can no longer be verified, and nothing more is written", async () => {
  const published = setup();
  await published.publisher.publish(published.request());
  published.github.rulesets.splice(0);
  const found = await published.publisher.publish(published.request());
  assert.equal(found.ok, true);
  assert.equal((found as { created: boolean }).created, false);

  const half = setup();
  half.github.drop = (method, path) => (method === "POST" && path.endsWith("/pulls") ? "before" : undefined);
  await half.publisher.publish(half.request());
  half.github.drop = () => undefined;
  half.github.rulesets.splice(0);
  const writes = objectWrites(half.github).length;
  const reply = await half.publisher.publish(half.request());
  assert.deepEqual([kindOf(reply), (reply as { branch: string }).branch], ["branch", half.branch]);
  assert.match(reasonOf(reply), /publication is off/);
  assert.equal(objectWrites(half.github).length, writes);

  const fresh = setup();
  fresh.github.rulesets.splice(0);
  assert.equal(kindOf(await fresh.publisher.publish(fresh.request())), "refused");
  assert.equal(fresh.github.refs.size, 1);
});

// Intent: TUBE-53 review, the publisher reaching a real checker: the offline check is asked over a socket that
// answers as the check service does, and only its passing answer for these files and this base lets a write happen.
test("the publisher asks the check service over its socket and writes only on a passing answer for these files", async () => {
  const folder = mkdtempSync(join(tmpdir(), "tuber-check-"));
  try {
    for (const verdict of ["pass", "fail", "other-files", "absent"] as const) {
      const s = setup();
      const path = join(folder, `${verdict}.sock`);
      const seen: string[] = [];
      const server = createServer((connection) => {
        let text = "";
        connection.on("data", (chunk) => {
          text += chunk;
          if (!text.endsWith("\n")) return;
          seen.push(text);
          const reply = { ok: true, passed: verdict !== "fail", diagnostics: "", base: s.github.base, // The digest of the bytes that arrived, not of the fixture.
          editsDigest: verdict === "other-files" ? "2".repeat(64) : createHash("sha256").update(text.slice(0, -1)).digest("hex") };
          connection.end(`${JSON.stringify(reply)}\n`);
        });
      });
      if (verdict !== "absent") await new Promise<void>((resolve) => server.listen(path, resolve));
      const publisher = new Publisher({
        repo: REPO,
        permitKey: KEY,
        now: () => NOW,
        check: socketChecker(path, 5_000),
        api: (access) => installationApi({ apiUrl: "https://api.github.test", appId: APP_ID, installationId: INSTALLATION, privateKey: PRIVATE, repo: REPO }, NOW, s.github.fetch, access),
      });
      const reply = await publisher.publish(s.request());
      if (verdict !== "absent") await new Promise<void>((resolve) => server.close(() => resolve()));
      assert.equal(reply.ok, verdict === "pass", verdict);
      assert.equal(s.github.pulls.length, verdict === "pass" ? 1 : 0, verdict);
      assert.equal(seen.length, verdict === "absent" ? 0 : 1, verdict);
      if (verdict !== "pass") assert.equal(tokens(s.github).length, 1, verdict);
      // What crossed the wire is the skill's own files, in the form the check service reads.
      if (verdict !== "absent") assert.deepEqual(JSON.parse(seen[0]!), JSON.parse(JSON.stringify(goodEdits())), verdict);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the permit is read after the last read before the draft, not before it", async () => {
  const s = setup();
  let armed = false;
  s.github.drop = (method, path, nth) => {
    if (method === "GET" && path.endsWith("/git/ref/heads/main") && nth === 4) armed = true;
    // The branch read that follows main's last read: the permit runs out during it.
    if (armed && method === "GET" && path.endsWith(`/git/ref/heads/${s.branch}`)) {
      armed = false;
      s.state.now += 11 * 60_000;
    }
    return undefined;
  };
  const reply = await s.publisher.publish(s.request());
  assert.deepEqual([kindOf(reply), (reply as { branch: string }).branch], ["branch", s.branch]);
  assert.match(reasonOf(reply), /permit has expired/);
  assert.equal(s.github.pulls.length, 0);
});

test("a protection read that fails outright still lets what stands be reported", async () => {
  const s = setup();
  await s.publisher.publish(s.request());
  const route = s.github.fetch;
  const broken: typeof fetch = async (input, init) => {
    if (String(input).includes("/rulesets")) throw new Error("connection reset");
    return route(input, init);
  };
  const publisher = new Publisher({ repo: REPO, permitKey: KEY, now: () => NOW, check: async () => ({ ok: false, message: "unused" }), api: (access) => installationApi({ apiUrl: "https://api.github.test", appId: APP_ID, installationId: INSTALLATION, privateKey: PRIVATE, repo: REPO }, NOW, broken, access) });
  const found = await publisher.publish(s.request());
  assert.equal(found.ok, true);
  assert.equal((found as { created: boolean }).created, false);
});

// Intent: the captain's choice to queue checks one at a time (TUBE-53 decision "background-serial"): whatever the real publisher says
// when its own check gave no answer, on a fresh request or on a retry of a branch already public, the client keeps the checker occupied.
test("the real publisher's replies for an unanswered check keep the checker's hold, with and without a public branch", async () => {
  const fresh = setup();
  fresh.state.check = () => ({ ok: false, message: "the offline check did not answer" });
  const freshReply = await fresh.publisher.publish(fresh.request());

  const half = setup();
  half.github.drop = (method, path) => (method === "POST" && path.endsWith("/pulls") ? "before" : undefined);
  await half.publisher.publish(half.request());
  half.github.drop = () => undefined;
  half.state.check = () => ({ ok: false, message: "the offline check did not answer" });
  const retryReply = await half.publisher.publish(half.request());
  assert.deepEqual([kindOf(freshReply), kindOf(retryReply), (retryReply as { branch: string }).branch], ["refused", "branch", half.branch]);

  const folder = mkdtempSync(join(tmpdir(), "tuber-publish-replies-"));
  const path = join(folder, "p.sock");
  const replies = [freshReply, retryReply];
  const server = createServer({ allowHalfOpen: true }, (connection) => connection.once("data", () => connection.end(`${JSON.stringify(replies.shift())}\n`)));
  await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    for (const expected of ["refused", "branch"]) {
      const hold = new TeardownHold();
      const got = await socketPublisher(path, hold)(half.request(), AbortSignal.timeout(5_000));
      assert.equal(kindOf(got), expected);
      assert.equal(hold.active(), true, `${expected} reply`);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(folder, { recursive: true, force: true });
  }
});

// Intent: the captain's choice "Remove Restrict updates from main" (TUBE-178): with no rule left to refuse it, the publisher's
// own code is the guard, so against a GitHub that accepts every request it still asks for no merge and no write to main.
test("against a GitHub that refuses nothing, the publisher still never merges or writes to main, on a first run, a lost answer and a repeat", async () => {
  const { github, publisher, request } = setup();
  (github as unknown as { deny: () => [number, unknown] }).deny = () => [200, {}];
  let lost = true;
  github.drop = (method, path) => (lost && method === "POST" && path.endsWith("/pulls") ? ((lost = false), "after") : undefined);
  assert.equal((await publisher.publish(request())).ok, true);
  assert.equal((await publisher.publish(request())).ok, true);
  const writes = objectWrites(github).map((w) => `${w.method} ${w.path.replace(/^\/repos\/[^/]+\/[^/]+/, "")}`);
  assert.ok(writes.length > 0);
  assert.deepEqual(writes.filter((w) => !/^POST \/(git\/(blobs|trees|commits|refs)|pulls)$/.test(w)), []);
  assert.equal(github.refs.get("refs/heads/main"), github.base);
  assert.equal(github.pulls.length, 1);
});
