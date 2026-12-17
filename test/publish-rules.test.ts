import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { installationApi } from "../src/publish/github.js";
import { verifyProtection } from "../src/publish/protection.js";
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
  const api = await installationApi({ apiUrl: "https://api.github.test", appId: APP_ID, installationId: INSTALLATION, privateKey: PRIVATE, repo: REPO }, Date.now(), github.fetch);
  return verifyProtection(api, REPO);
}

test("the three rulesets in deploy/github pass the publisher's own check, and each is needed", async () => {
  const sets = shipped();
  assert.equal(sets.length, 3);
  assert.deepEqual(await verdict(sets), { ok: true });
  for (const [i, set] of sets.entries()) {
    const rest = sets.filter((_, j) => j !== i);
    assert.equal((await verdict(rest)).ok, false, `without ${String(set.name)}`);
  }
});

test("only an administrator may bypass a shipped ruleset, and on main only through a pull request", () => {
  for (const set of shipped()) {
    const actors = set.bypass_actors as { actor_id: number; actor_type: string; bypass_mode: string }[];
    assert.deepEqual(actors.map((a) => [a.actor_id, a.actor_type]), [[5, "RepositoryRole"]], String(set.name));
    if (String(set.name).startsWith("tuber main")) assert.equal(actors[0]!.bypass_mode, "pull_request");
    assert.equal(set.enforcement, "active");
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
  assert.match(socket, /^SocketMode=0600$/m);
  // The bot's own unit never names the App's key.
  assert.doesNotMatch(read("deploy/systemd/tuber.service"), /app-key|tuber-publish\/|PRIVATE KEY/);
});
