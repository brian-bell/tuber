# Repository rules for draft publication

Tuber's publisher may open a draft pull request only where GitHub itself stops
its App from changing anything else. Production publication stays off: nothing here turns it on, and the steps
below are what must be true, and confirmed by a person, before anyone does. These five rulesets are what the
publisher's own check (`src/publish/protection.ts`) requires and reads back
before every publication, and what `test/publish-rules.test.ts` holds it to. They sit beside the
repository's own `main` ruleset and replace nothing in it.

| File | Effect |
| --- | --- |
| `ruleset-main-update.json` | no direct update, force push or deletion of `main`. Only a repository administrator may bypass, and only through a pull request. |
| `ruleset-main-test.json` | `main` changes only with a passing `test` check reported by GitHub Actions (app 15368) on a branch that is up to date with `main`. It has no bypass list, so an administrator's merge needs the check too. |
| `ruleset-main-review.json` | `main` changes only by pull request with one approving review (dismissed on a new push, and not from the last pusher). A repository administrator bypasses it only through a pull request, so the owner, who is the only collaborator and cannot approve their own pull request, merges it once `test` passes. |
| `ruleset-branches.json` | no one but an administrator creates, moves or deletes a branch outside `tuber-auto/*`. |
| `ruleset-tags.json` | no one but an administrator creates, moves or deletes a tag. |

A second account that reviews the owner's pull requests would make the bypass unnecessary. The
shipped review rule already works with one; it is added only after the owner agrees which account.

`src/publish/policy.ts` holds the same list, and `test/publish-rules.test.ts` holds the two together.

The App is installed on this one repository with only Contents and Pull
requests write, and is not an administrator, so it is in no bypass list. A
person applies the rules once, as an administrator, in the repository's
settings (Rules, Rulesets, Import a ruleset) or with
`gh api -X POST repos/<owner>/<repo>/rulesets --input <file>`. Nothing in
Tuber applies or changes them. Production publication stays off: setting
`TUBER_PUBLISH=confirm-diff` is not enough to turn it on. The publisher refuses each
request while the rules read back short of this list, but it reads them with the
App's own access, and GitHub shows bypass lists only to callers who can change
rules. So the readback cannot confirm that no person may bypass the review and
check rules; a person confirms that in the repository's settings before production
publication is considered.

`.github/workflows/ci.yml` holds no secret, runs for pull requests with a read-only
token and no `pull_request_target`, so a draft from the App is tested with no
credential in reach.
