# Repository rules for draft publication

Tuber's publisher may open a draft pull request only where GitHub itself stops
its App from changing anything else. These three rulesets are what the
publisher's own check (`src/publish/protection.ts`) requires and reads back
before every publication, and what `test/publish-rules.test.ts` holds it to.

| File | Effect |
| --- | --- |
| `ruleset-main.json` | main only changes by pull request with one approving review (not from the last pusher) and a passing `test` check; no direct update, force push or deletion. Only a repository administrator may bypass, and only through a pull request. |
| `ruleset-branches.json` | no one but an administrator creates, moves or deletes a branch outside `tuber-auto/*`. |
| `ruleset-tags.json` | no one but an administrator creates, moves or deletes a tag. |

The App is installed on this one repository with only Contents and Pull
requests write, and is not an administrator, so it is in no bypass list. A
person applies the rules once, as an administrator, in the repository's
settings (Rules, Rulesets, Import a ruleset) or with
`gh api -X POST repos/<owner>/<repo>/rulesets --input <file>`. Nothing in
Tuber applies or changes them. Publication stays off until
`TUBER_PUBLISH=confirm-diff` is set, and even then the publisher refuses each
request while the rules read back short of this list.

`.github/workflows/ci.yml` holds no secret, runs for pull requests with a read-only
token and no `pull_request_target`, so a draft from the App is tested with no
credential in reach.
