import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { installationApi } from "../src/publish/github.js";
import { POLICY } from "../src/publish/policy.js";
import { verifyProtection } from "../src/publish/protection.js";
import { PUBLISH_UNIT_SECONDS } from "../src/publish/limits.js";
import { isolationSkip } from "./skill-service.js";
import { APP_ID, FakeGitHub, INSTALLATION, PRIVATE, REPO } from "./github.js";

// Intent: TUBE-40 part 3 "prepare repository rules and credential-free CI
// checks": the rulesets shipped in deploy/github are the ones the publisher's own
// check demands, and the CI that tests a draft from the App holds no credential.

const root = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

function shipped(): Record<string, unknown>[] {
  return readdirSync(new URL("deploy/github/", root))
    .filter((name) => /^ruleset-.*\.json$/.test(name))
    .sort()
    .map((name, i) => ({ id: i + 1, current_user_can_bypass: "never", ...JSON.parse(read(`deploy/github/${name}`)) }));
}

async function verdict(rulesets: Record<string, unknown>[]) {
  const github = new FakeGitHub();
  github.rulesets = rulesets;
  const api = await installationApi({ apiUrl: "https://api.github.test", appId: APP_ID, installationId: INSTALLATION, privateKey: PRIVATE, repo: REPO }, Date.now(), github.fetch, "read");
  return verifyProtection(api, REPO);
}

test("the rulesets in deploy/github are the policy the publisher requires, and each is needed", async () => {
  const sets = shipped();
  assert.equal(sets.length, POLICY.length);
  assert.deepEqual(await verdict(sets), { ok: true });
  // The files and the policy say the same: target, refs, and the type of every rule.
  for (const spec of POLICY) {
    const file = sets.find((s) => s.name === spec.name) as Record<string, any> | undefined;
    assert.ok(file, spec.name);
    assert.equal(file.target, spec.target);
    assert.deepEqual(file.conditions.ref_name.include, spec.include);
    assert.deepEqual(file.conditions.ref_name.exclude, spec.exclude);
    assert.deepEqual(file.rules.map((r: any) => r.type).sort(), spec.rules.map((r) => r.type).sort());
  }
  for (const [i, set] of sets.entries()) {
    assert.equal((await verdict(sets.filter((_, j) => j !== i))).ok, false, `without ${String(set.name)}`);
  }
});

// Intent: TUBE-44's answer "owner-merges": the owner, the repository's only collaborator, merges their own
// pull request once test passes; nothing but the review rule, and only through a pull request, is bypassed.
test("nobody bypasses the test rule, only an administrator through a pull request bypasses the review, and the update rules likewise", () => {
  for (const set of shipped() as Record<string, any>[]) {
    assert.equal(set.enforcement, "active");
    const name = String(set.name);
    const actors = set.bypass_actors as { actor_id: number; actor_type: string; bypass_mode: string }[];
    if (name === "tuber main: test from GitHub Actions for everyone") {
      // A bypass here would let a merge skip the test check, and the check must come from GitHub Actions' own app.
      assert.deepEqual(actors, []);
      assert.deepEqual(set.rules.map((r: any) => r.type), ["required_status_checks"]);
      assert.deepEqual(set.rules[0].parameters, { strict_required_status_checks_policy: true, required_status_checks: [{ context: "test", integration_id: 15368 }] });
      continue;
    }
    assert.deepEqual(actors.map((a) => [a.actor_id, a.actor_type]), [[5, "RepositoryRole"]], name);
    if (name.startsWith("tuber main")) assert.equal(actors[0]!.bypass_mode, "pull_request");
    // Only the review rule is in a ruleset an administrator may bypass, and the check is never in one.
    assert.equal(set.rules.some((r: any) => r.type === "required_status_checks"), false, name);
    assert.equal(set.rules.some((r: any) => r.type === "pull_request"), name.includes("one review"), name);
  }
});

test("CI runs a draft's tests with a read-only token and no secret, and no workflow can be run with the repository's", () => {
  const workflows = readdirSync(new URL(".github/workflows/", root)).map((name) => [name, read(`.github/workflows/${name}`)] as const);
  assert.ok(workflows.length > 0);
  for (const [name, text] of workflows) {
    assert.doesNotMatch(text, /\bsecrets\./, `${name} reads a secret`);
    assert.doesNotMatch(text, /pull_request_target|workflow_run/, `${name} runs with the base repository's rights`);
    assert.doesNotMatch(text, /\b(write|admin)\b/, `${name} asks for more than read`);
    assert.match(text, /^permissions:\n  contents: read$/m, `${name} does not fix a read-only token`);
    assert.doesNotMatch(text, /continue-on-error|if:\s*always\(\)/, `${name} lets a check pass whatever happens`);
  }
  const ci = read(".github/workflows/ci.yml");
  // The ruleset requires a check named "test": a job of that name must exist and run the tests.
  assert.match(ci, /^  test:\n/m);
  assert.match(ci, /^  pull_request:$/m);
  // The checkout leaves no token behind for the tests, which run what a draft supplies.
  assert.match(ci, /uses: actions\/checkout@v4\n\s+with:\n(\s+#.*\n)?\s+persist-credentials: false/);
  assert.match(ci, /run: npm test$/m);
});

test("the publisher's unit holds the App's key alone, with no other service's credential, and takes one request at a time", () => {
  const unit = read("deploy/systemd/tuber-publish@.service");
  const socket = read("deploy/systemd/tuber-publish.socket");
  assert.deepEqual(unit.match(/^LoadCredential=.*$/gm), ["LoadCredential=app-key:/etc/tuber-publish/app-key.pem", "LoadCredential=permit-key:/etc/tuber-publish/permit-key"]);
  assert.match(unit, /^User=tuber-publish$/m);
  assert.match(unit, /^TemporaryFileSystem=\/:ro$/m);
  assert.doesNotMatch(unit, /\/etc\/tuber(?![\w-])|\/var\/lib\/tuber(?![\w-])|claude-token|TELEGRAM|READINGLITE|API_KEY/);
  assert.match(socket, /^MaxConnections=1$/m);
  // The unit lives as long as a publication can: the offline check again, then the writes.
  assert.equal(Number(/^RuntimeMaxSec=(\d+)$/m.exec(unit)![1]), PUBLISH_UNIT_SECONDS);
  // It reaches the check service's socket and nothing else of the system's.
  assert.match(unit, /^BindPaths=\/var\/lib\/tuber-publish \/run\/tuber-build-check\.sock$/m);
  assert.match(socket, /^SocketMode=0600$/m);
  // The bot's own unit never names the App's key.
  assert.doesNotMatch(read("deploy/systemd/tuber.service"), /app-key|tuber-publish\/|PRIVATE KEY/);
});

// Intent: TUBE-40 part 3 "credential-free CI checks": a draft's transform never runs in a plain child beside the runner's token.
test("hosted CI fails, not skips, when it cannot run generated code under the unit's directives", () => {
  const ci = { GITHUB_ACTIONS: "true" };
  assert.throws(() => isolationSkip(false, ci), /hosted CI must run generated code/);
  assert.equal(isolationSkip(true, ci), false);
  assert.equal(typeof isolationSkip(false, {}), "string");
});

// Intent: the captain's choice "Remove Restrict updates from main" (TUBE-178): no ruleset restricts updates to main,
// so the App is stopped from merging only by the publisher's own code, and the other main protections stay.
test("no shipped ruleset restricts updates to main, and deletion and force push of main stay closed", () => {
  const sets = shipped() as Record<string, any>[];
  const main = sets.find((s) => s.name === "tuber main: update only by a human through a pull request")!;
  assert.deepEqual(main.rules.map((r: any) => r.type).sort(), ["deletion", "non_fast_forward"]);
  for (const set of sets.filter((s) => s.target === "branch")) {
    const covers = (set.conditions.ref_name.include as string[]).includes("~DEFAULT_BRANCH") || ((set.conditions.ref_name.include as string[]).includes("~ALL") && !(set.conditions.ref_name.exclude as string[]).includes("refs/heads/main"));
    if (covers) assert.equal(set.rules.some((r: any) => r.type === "update"), false, `${String(set.name)} would restrict updates to main`);
  }
});
