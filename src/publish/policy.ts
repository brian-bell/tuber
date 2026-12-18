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

// main: no direct update, force push or deletion (an administrator may bypass this
// one only through a pull request); and, in a ruleset nobody bypasses, the
// pull request, its review and its check. Every other branch and every tag is
// closed to the App, except tuber-auto/*.
export const POLICY: RulesetSpec[] = [
  { name: "tuber main: update only by a human through a pull request", target: "branch", include: ["~DEFAULT_BRANCH"], exclude: [], rules: [{ type: "update" }, { type: "deletion" }, { type: "non_fast_forward" }] },
  {
    name: "tuber main: review and test for everyone",
    target: "branch",
    include: ["~DEFAULT_BRANCH"],
    exclude: [],
    rules: [
      { type: "pull_request", minimum: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true, require_last_push_approval: true } },
      { type: "required_status_checks", minimum: { strict_required_status_checks_policy: true }, contexts: [REQUIRED_CHECK] },
    ],
  },
  { name: "tuber branches: only tuber-auto/* may be created by the App", target: "branch", include: ["~ALL"], exclude: [`refs/heads/${BRANCH_PREFIX}**`], rules: [{ type: "creation" }, { type: "update" }, { type: "deletion" }, { type: "non_fast_forward" }] },
  { name: "tuber tags: human only", target: "tag", include: ["~ALL"], exclude: [], rules: [{ type: "creation" }, { type: "update" }, { type: "deletion" }] },
];
