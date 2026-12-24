import assert from "node:assert/strict";
import { test } from "node:test";
import { installationApi } from "../src/publish/github.js";
import { verifyProtection } from "../src/publish/protection.js";
import { APP_ID, FakeGitHub, INSTALLATION, PRIVATE, REPO, ruleset } from "./github.js";

// Intent: TUBE-40 part 3, "keep production publication off if protection cannot
// be verified": the verifier says yes only to rulesets that cover every ref the
// policy names, with rules at least as strict, that GitHub says the App cannot
// bypass; every other reading is a no with a reason.

async function verdict(change: (g: FakeGitHub, sets: ReturnType<typeof ruleset>) => void) {
  const github = new FakeGitHub();
  change(github, ruleset());
  const api = await installationApi({ apiUrl: "https://api.github.test", appId: APP_ID, installationId: INSTALLATION, privateKey: PRIVATE, repo: REPO }, Date.now(), github.fetch, "read");
  return verifyProtection(api, REPO);
}

type Sets = ReturnType<typeof ruleset>;
type Set = Record<string, any>;
const without = (set: Set, type: string) => ({ ...set, rules: set.rules.filter((r: any) => r.type !== type) });
const withParameter = (set: Set, type: string, parameters: Record<string, unknown>) => ({ ...set, rules: set.rules.map((r: any) => (r.type === type ? { type, parameters: { ...r.parameters, ...parameters } } : r)) });
const all = (s: Sets, over: Record<string, Set> = {}): Set[] => Object.values({ ...s, ...over });

test("rulesets that hold the whole policy are accepted", async () => {
  assert.deepEqual(await verdict(() => {}), { ok: true });
});

test("each way the rules can fall short of the policy is a no, with its reason", async () => {
  const cases: [string, (g: FakeGitHub, s: Sets) => void, RegExp][] = [
    ["no rulesets", (g) => (g.rulesets = []), /main: update only .*no ruleset covers it/],
    ["unreadable rulesets", (g) => (g.rulesetStatus = 403), /cannot be read \(403\)/],
    ["main may be updated", (g, s) => (g.rulesets = all(s, { main: without(s.main, "update") })), /update only.*no update rule/],
    ["main may be force pushed", (g, s) => (g.rulesets = all(s, { main: without(s.main, "non_fast_forward") })), /no non_fast_forward rule/],
    ["main may be deleted", (g, s) => (g.rulesets = all(s, { main: without(s.main, "deletion") })), /no deletion rule/],
    ["no pull request rule", (g, s) => (g.rulesets = all(s, { review: without(s.review, "pull_request") })), /one review.*no ruleset covers/],
    ["stale approvals kept", (g, s) => (g.rulesets = all(s, { review: withParameter(s.review, "pull_request", { dismiss_stale_reviews_on_push: false }) })), /dismiss_stale_reviews_on_push/],
    ["the test check is not required", (g, s) => (g.rulesets = all(s, { tests: withParameter(s.tests, "required_status_checks", { required_status_checks: [{ context: "lint", integration_id: 15368 }] }) })), /test check is not required/],
    ["any app may report the test check", (g, s) => (g.rulesets = all(s, { tests: withParameter(s.tests, "required_status_checks", { required_status_checks: [{ context: "test" }] }) })), /test check is not required from app 15368/],
    ["another app reports the test check", (g, s) => (g.rulesets = all(s, { tests: withParameter(s.tests, "required_status_checks", { required_status_checks: [{ context: "test", integration_id: 999 }] }) })), /test check is not required from app 15368/],
    ["the check need not be up to date", (g, s) => (g.rulesets = all(s, { tests: withParameter(s.tests, "required_status_checks", { strict_required_status_checks_policy: false }) })), /strict_required_status_checks_policy/],
    ["the test check is in no ruleset", (g, s) => (g.rulesets = all(s).filter((r) => r.id !== 5)), /test from GitHub Actions.*no ruleset covers/],
    ["rules only evaluated", (g, s) => (g.rulesets = all(s, { review: { ...s.review, enforcement: "evaluate" } })), /one review of the last push.*no ruleset covers/],
    ["the App may bypass the update rules", (g, s) => (g.rulesets = all(s, { main: { ...s.main, current_user_can_bypass: "always" } })), /could bypass ruleset main/],
    ["the App may bypass the review rules", (g, s) => (g.rulesets = all(s, { review: { ...s.review, current_user_can_bypass: "pull_requests_only" } })), /could bypass ruleset review/],
    ["the App may bypass the test rules", (g, s) => (g.rulesets = all(s, { tests: { ...s.tests, current_user_can_bypass: "always" } })), /could bypass ruleset tests/],
    ["GitHub does not say whether the App may bypass", (g, s) => (g.rulesets = all(s, { main: { ...s.main, current_user_can_bypass: undefined } })), /could bypass/],
    ["other branches are open", (g, s) => (g.rulesets = all(s).filter((r) => r.id !== 2)), /only tuber-auto.*no ruleset covers/],
    ["only some other branches are covered", (g, s) => (g.rulesets = all(s, { branches: { ...s.branches, conditions: { ref_name: { include: ["refs/heads/feature/**"], exclude: [] } } } })), /only tuber-auto.*no ruleset covers/],
    ["a branch other than tuber-auto is left out of the branch rules", (g, s) => (g.rulesets = all(s, { branches: { ...s.branches, conditions: { ref_name: { include: ["~ALL"], exclude: ["refs/heads/tuber-auto/**", "refs/heads/release/**"] } } } })), /only tuber-auto.*no ruleset covers/],
    ["the branch rules leave out a rule", (g, s) => (g.rulesets = all(s, { branches: without(s.branches, "creation") })), /no creation rule/],
    ["tags are open", (g, s) => (g.rulesets = all(s).filter((r) => r.id !== 3)), /tags: human only.*no ruleset covers/],
    ["only some tags are covered", (g, s) => (g.rulesets = all(s, { tags: { ...s.tags, conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } } } })), /tags: human only/],
    ["the App's own branches are closed too", (g, s) => (g.rulesets = [...all(s), { ...s.branches, id: 9, name: "closed", conditions: { ref_name: { include: ["refs/heads/tuber-auto/**"], exclude: [] } } }]), /stops the App creating tuber-auto/],
  ];
  for (const [name, change, reason] of cases) {
    const result = await verdict(change);
    assert.equal(result.ok, false, name);
    assert.match((result as { reason: string }).reason, reason, name);
  }
});

// Intent: TUBE-168, "remove the hard human approval gate": a review rule that
// asks for 0 approvals and no last-push approval is what the policy expects.
test("a pull request rule with no required approval is accepted", async () => {
  const result = await verdict((g, s) => {
    g.rulesets = all(s, { review: withParameter(s.review, "pull_request", { required_approving_review_count: 0, require_last_push_approval: false }) });
  });
  assert.deepEqual(result, { ok: true });
});

test("a ruleset the policy does not name changes nothing, and a stricter one is accepted", async () => {
  const result = await verdict((g, s) => {
    g.rulesets = [...all(s, { review: withParameter(s.review, "pull_request", { required_approving_review_count: 2 }) }), { ...s.tags, id: 10, name: "extra", rules: [{ type: "creation" }] }];
  });
  assert.deepEqual(result, { ok: true });
});
