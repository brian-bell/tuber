# Skills and builds

## Skills

A skill lives in `src/skills/generated/<slug>/` with a `manifest.json`,
`examples.json` and optional `transform.ts`. Use `/skill list` to see the
installed skills. Your own typed `/skill run <name> <text>` shows a plain-text
preview without saving anything or calling a model.

The manifest has schema 1, a skill version and the `preview` effect.
It uses the built-in steps `extract-links`, `split-lines`, `hostnames`,
`unique`, `take` and `number`. A skill can also use one TypeScript transform.
It exports only `transform`, taking a string or an array of strings as
declared by the step. See the [manifest schema](../src/skills/schema.ts).
Startup validates regular files from the installed release and the
transform's hash. Runs validate output up to 50 lines of at most 1,000
plain characters. An invalid skill is listed as unavailable.

Transforms run only in `tuber-skill@.service`, under a separate account with
no network, agent files or agent sockets. The unit limits memory, tasks and
time. Rerun setup to install the unit if an older deployment lacks it.

## Asking for a new skill

`/build <what you want>` asks Claude Code to write a new skill. It works only
from your own typed command in the private chat, never from a forwarded message
or ordinary words, and does nothing unless `TUBER_BUILD=on` is set or a [rollout pilot](#rolling-the-build-route-out)
has given the bot a ticket for one build. The request
is saved before it is acknowledged and a repeated Telegram update reuses its
job. Use `/build status <id>` or `/build cancel <id>` to follow it. One build
runs at a time, at most three wait, and at most two start in any 24 hours.
Each job gets up to five Claude calls and 15 minutes.

Claude Code runs only in `tuber-claude@.service`, as an account of its own that
holds your Claude subscription sign-in: pinned to one version, in restricted print
mode with tools, settings, plugins and sessions off, and never with an API key.
It stops at the plan limit, at a sign-in that has lapsed, and when Claude Code
reports paid overage in use or the account allowing it (`overageStatus` of
`allowed` or `allowed_warning`), and no other provider is tried. Claude Code says
so only once a call is under way, and Tuber cannot see the account's settings, so
the launcher makes no call until a root-owned file it cannot write,
`/etc/tuber-claude/no-overage`, names the pinned version, the sha256 of the
subscription token it was given (made with `claude setup-token`), the time you
confirmed and an expiry at most 30 days later. You confirm by typing a sentence
after looking at the Claude account's own settings, where extra paid usage must be
off. The 30 days hold only while every reply shows it: a reply must carry
`overageStatus` `rejected` with an `overageDisabledReason`. A reply with neither is
unproven, and then only the 24 hours after the confirmation count. A new version,
a new token or a lapsed expiry stops calls until `deploy/rollout.sh confirm` is run
again, and without the file the route stays off. What it returns is only the files of
one new skill, which are checked and sent to an offline test VM, run by
`tuber-build-check@.service` as an account of its own with KVM and no credentials,
with no network and no shared folder. A job ends as a checked patch kept privately
under the state folder for seven days, with the commit of main it was checked
against and the digest of the files checked. `TUBER_BUILD_BASE` names the commit
the check's image was made from, and a check that reports another is refused.
Expired patches are removed even while the route is off. By default nothing is
published and you apply the patch yourself; publishing a checked patch as a draft
is a separate, opt-in setting, below. Setup copies the service files but does not
enable them, create the accounts or turn the route on; `deploy/rollout.sh` does.

### Rolling the build route out

`deploy/rollout.sh` takes the route from nothing to on in steps you run one at a
time, always for one full commit that is your clean checkout's HEAD, is on
`origin/main` and is the release `deploy/setup.sh` is running (`off` and `undo` need
none of that). Each step adds a redacted line to `/var/lib/tuber-rollout/log`, which
anyone may read.

```
sudo deploy/rollout.sh install --commit <commit>   # accounts, units, Claude Code, guest image, token
sudo deploy/rollout.sh prove   --commit <commit>   # spends nothing; good for 24 hours
sudo deploy/rollout.sh confirm --commit <commit>   # type that usage credits are off
sudo deploy/rollout.sh pilot   --commit <commit>   # one request and one /build, then off again
sudo deploy/rollout.sh on      --commit <commit>   # TUBER_BUILD=on and the two sockets
sudo deploy/rollout.sh off                         # settings removed, all sockets disabled
sudo deploy/rollout.sh undo                        # off, then everything install made
```

`install` creates `tuber-claude`, `tuber-check` (with `/dev/kvm`) and `tuber-publish`;
installs Claude Code 2.1.351 at `/opt/tuber-claude/claude` only if its sha256 is the
pinned one; builds `/var/lib/tuber-build-vm/base.qcow2` without root from a
checksum-pinned Ubuntu 24.04 cloud image (`deploy/guest/`); asks for the
`claude setup-token` token at a hidden prompt; and limits the launcher's network to
Claude's host, renewed hourly. It leaves `TUBER_BUILD` and `TUBER_PUBLISH` unset and
every socket disabled. `on` does not touch publication. See [Disposable VM checks](development-checks.md#disposable-vm-checks) for the rollout and publisher rehearsals.

`prove` calls no model and leaves its result in `/var/lib/tuber-rollout/proof.json`.
It starts each of the three installed units with a probe in place of its program. From
inside, the probe must be refused the other units' credentials and folders, the bot's
settings, files, process and sockets, the system's private files and this machine's own
network services. The offline check must also be refused the internet, and the launcher an
internet address that is not Claude's. Root makes the same tries outside the units first,
so a refusal counts only for something that was there to be reached. The probe also shows
that each unit can still reach what it needs. Then the offline check must pass a right
skill, and must refuse the same skill with one wrong example because of that example.

`pilot` makes real calls, before the route is ever on. It needs the same proof and
confirmation as `on` and a typed sentence. It sends one small request through the
launcher. Only if that is answered does it give the running bot a ticket for one
`/build`, which you type in the private chat within 30 minutes. The two together are at
most six calls and 15 minutes, on the plan's included allowance, and nothing is
published. A lapsed sign-in, a plan limit, paid use or an answer nobody saw ends it, and
it does not try again. `tuber.env` is not touched: the ticket is a runtime file that a
restart of the machine removes, and the sockets are started, not enabled. However the
pilot ends, everything is switched off again; if the script itself is killed, a timer
does that 75 minutes after the start.

`/var/lib/tuber-rollout/pilot.json` keeps what came of it, for anyone to read: for each
reply the provider's own `status`, `overageStatus` and `overageDisabledReason`, the kind
of sign-in and the time it took; the build's state and each check; the most memory the
launcher and the offline check used; the proof it rested on; and what was still on
afterwards. It holds no prompt, answer, request of yours or token. To judge it again
from those facts alone, without trusting the verdict written in it:

```
node /usr/local/lib/tuber/rollout-pilot.mjs verify
```

## Publishing a checked build as a draft

Keep production publication off until the
[repository rules](../deploy/github/README.md) are in place and live checks
have passed against a disposable repository. The App cannot see every
human bypass permission, so confirm those permissions in GitHub's settings.

A checked patch stays private unless `TUBER_PUBLISH=confirm-diff` is set, with
`TUBER_PUBLISH_PERMIT_KEY` (at least 32 characters, also given to the publisher)
and, if you publish to another repository, `TUBER_PUBLISH_REPO`. Then `/build diff <id>`
sends you the whole patch in messages, and the last of them offers
`/build publish <id> <first 8 or more characters of its digest>`. Nothing else
shows that command. Only that typed command from you, in the private chat, after
a preview whose last message was sent, sent after that last message and with
the digest of the patch you were shown, asks the publisher; a patch holding text
that looks like one of the bot's secrets is neither shown nor published; a forwarded message, another chat, a wrong digest, a
preview that did not finish, or a patch that changed on disk since its check sends
nothing.

`tuber-publish@.service` runs as an account of its own and is the only holder of
the GitHub App's key. It reads the patch again itself: exactly one new skill folder
under `src/skills/generated/` holding a manifest and examples, and a transform when
the manifest has one, as regular text files with no secret shape and with the
transform's hash in the manifest. It checks that the permit was signed with the
shared key, for that digest and repository, and is under ten minutes old. Before
it asks for any write access it uses a read-only installation token to read the
repository's rulesets back, `main`, the open pull requests and the branch, and
repeats the offline check through the check service on exactly those files,
against the commit the patch names; it refuses unless the check passes. After the
check it reads the permit's age, `main` and the rulesets again, and before it opens
the draft it reads `main` and the branch once more. The write
token is then asked for narrowed to the one repository with Contents and Pull
requests write. The publisher sends its tokens only to GitHub.

The publisher verifies the five [repository rulesets](../deploy/github/README.md)
defined in [policy.ts](../src/publish/policy.ts) and refuses if GitHub reports
that the App can bypass any of them. The rules require a pull request and the
passing GitHub Actions `test` check on an up-to-date branch, with zero required
approvals. The publisher also requires `main` to still be the commit the patch was checked against. It then
makes one commit on that commit holding the new files as regular files, with fixed author, committer and date so that writing it again gives the same commit, a branch
`tuber-auto/<job>-<digest>`, and one draft pull request into `main` whose
description names the job and digest. The offline check it repeats runs one at a time with the build route's own, so
`/build publish` answers at once that it started, and the result arrives as a second message when it ends. It does not merge, mark ready, update `main`
or deploy: a person reviews and merges, and the update timer installs merged
`main` as before.

A write whose result is not known is never repeated. The publisher reads GitHub,
across every page of open pull requests: a draft that is exactly this patch's (its
repository, branch, head commit, files and description) is reported, even if
`main` has moved since; a missing one is completed; a branch of that name with
other content, a mode that is not a regular file, a pull request that is not this
patch's, a closed pull request, or a second open draft from Tuber is left alone
and refused. What you are told says what stands: nothing written, a branch that is
public without its draft, a draft, or a result that is not known (which names the
branch when it is public and only the draft is in doubt). A publisher that closes
its connection without a word is a result that is not known, never nothing
written. Asking again is safe.

The disposable repository check, `node dist/test/publish-live.check.js` after
`npm run build` (see [its prerequisites](../test/publish-live.check.ts)), proves the denials against a repository made for it
and a GitHub App installed on it alone: it checks the repository's numeric id
before any write, pairs each denial with a control request GitHub accepts, and
takes GitHub's own rule-violation message as the evidence. The crew makes the
repository and applies the rules; creating the App takes the account owner's
sign-in and click. Setup copies the unit files but does not create the account,
the App's key or settings, give the publisher access to the check service's
socket, enable the socket or set `TUBER_PUBLISH`.

The publisher also refuses a patch whose base is not the head of `main`, and the offline check
refuses an image made from another commit. `deploy/base-refresh.sh` (`tuber-base-refresh.timer`)
therefore rebuilds the guest image and moves `TUBER_BUILD_BASE` to each new `main` commit once the
update has installed it. `deploy/rollout.sh install` puts it in place and does not enable the
timer; it does nothing unless `TUBER_BUILD=on` and `TUBER_PUBLISH=confirm-diff`, and
`deploy/rollout.sh off` disables it.
