// The rulesets a repository must hold before the publisher writes to it. The
// files in deploy/github/ are these, and a test holds the two together; the
// publisher reads the live rulesets back and compares them with this list, so a
// ruleset that covers less, is not active or could be bypassed by the App is a no.

export interface RuleSpec {
  type: string;
  // Each parameter the live rule must have at least as strict as this.
  minimum?: Record<string, number | boolean>;
  // For required_status_checks: contexts that must be required.
  contexts?: string[];
  // For required_status_checks: the App that must report each context. Without it a
  // check of that name from any other App, the publisher's own included, would pass.
  integrationId?: number;
}

export interface RulesetSpec {
  name: string;
  target: "branch" | "tag";
  include: string[];
  exclude: string[];
  rules: RuleSpec[];
}

export const BRANCH_PREFIX = "tuber-auto/";
export const REQUIRED_CHECK = "test";
// GitHub Actions: the check must come from this repository's workflow, not from a status someone posts.
export const ACTIONS_APP_ID = 15368;

// main: no force push or deletion (an administrator may bypass this one only through
// a pull request). There is no "Restrict updates" rule on main, so GitHub itself does not
// stop the App merging into it: only the publisher's code does, which writes a branch and
// a draft and nothing else (test/publish.test.ts holds it to that). The test check from GitHub Actions on a branch
// that is up to date, in a ruleset nobody bypasses; and a pull request with no
// approval required (the rule's approval count is 0 and the last pusher may merge),
// so the owner of a repository with no other collaborator merges their own pull
// request once test passes. The name still says "one review" because the check finds
// the live ruleset by name. Every other branch and every tag is closed to the App, except tuber-auto/*.
export const POLICY: RulesetSpec[] = [
  { name: "tuber main: update only by a human through a pull request", target: "branch", include: ["~DEFAULT_BRANCH"], exclude: [], rules: [{ type: "deletion" }, { type: "non_fast_forward" }] },
  {
    name: "tuber main: test from GitHub Actions for everyone",
    target: "branch",
    include: ["~DEFAULT_BRANCH"],
    exclude: [],
    rules: [{ type: "required_status_checks", minimum: { strict_required_status_checks_policy: true }, contexts: [REQUIRED_CHECK], integrationId: ACTIONS_APP_ID }],
  },
  {
    name: "tuber main: one review of the last push, administrators bypass through a pull request",
    target: "branch",
    include: ["~DEFAULT_BRANCH"],
    exclude: [],
    rules: [{ type: "pull_request", minimum: { dismiss_stale_reviews_on_push: true } }],
  },
  { name: "tuber branches: only tuber-auto/* may be created by the App", target: "branch", include: ["~ALL"], exclude: [`refs/heads/${BRANCH_PREFIX}**`, "~DEFAULT_BRANCH"], rules: [{ type: "creation" }, { type: "update" }, { type: "deletion" }, { type: "non_fast_forward" }] },
  { name: "tuber tags: human only", target: "tag", include: ["~ALL"], exclude: [], rules: [{ type: "creation" }, { type: "update" }, { type: "deletion" }] },
];
