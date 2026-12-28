# Development checks

Run `npm ci` and `npm test`. Each test file names the rule it tests.
`test/fakes.ts` stands in for reading-lite, Telegram and Gmail, so keep its
behavior aligned with their APIs. `test/skills.test.ts` runs the examples
for every installed skill. When editing a skill's `transform.ts`, update its
hash in `manifest.json` in the same change.

Keep the model stand-in in `test/models.ts` and the recorded gateway stream
in `test/gateway.ts` aligned with pi's request and response handling.

## Model qualification

The [check suite](../src/model/checks.ts) runs code-only routing cases first.
It then checks tool selection and tool-free conversation using the same
instructions and context renderer as chat. Chat cases check recall, reporting
a recorded source failure and handling questions about live facts. Search
adds browsing and chooser cases. Excerpt mode also checks reader behavior,
including numbered links, supported figures, untrusted instructions and
unanswered questions. Separate output caps bound test costs during a trial.

Model passes are scoped to the gateway and the active check set. Changes to
cases, routing, instructions, tool definitions or the gateway client require
requalification.

## Service checks

| When you change | Also run |
| --- | --- |
| `src/skills/host.ts`, `src/skills/sandbox.ts` or `deploy/systemd/tuber-skill*` | `npm run check:skill-unit` |
| `deploy/systemd/tuber-publish*`, `deploy/systemd/tuber-build-check*` or the publisher's connection to the offline checker | `npm run check:publish-unit` |
| `deploy/rollout.sh`, `deploy/rollout-*.mjs`, `deploy/guest/`, `deploy/claude-hosts.sh`, `deploy/systemd/tuber-claude*`, `deploy/systemd/tuber-build-check*`, `deploy/systemd/tuber-publish*`, `src/build/pilot.ts` or the paid-use rules in `src/build/claude.ts` | `npm run check:rollout` |
| `deploy/systemd/tuber-claude@.service` | `npm run check:unit-probe` |
| `deploy/systemd/tuber-last30*`, `deploy/last30.sh` or `src/last30/engine-run.ts` | Check the installed engine units. Setup runs [engine-check.ts](../src/last30/engine-check.ts) against the real socket with one topic and reports the X-post count when configured. |

`check:unit-probe` uses an unprivileged user systemd manager, a synthetic
secret file and socket, and a control run. Account, credential, group,
device and IP restrictions still require the installed system unit.
The last30days unit's memory cap and sandbox have been measured outside
the unit. The installed engine probe exercises the socket and response.

### Disposable VM checks

The skill and publisher checks use privileged containers with writable cgroup
mounts. Run them only against Docker on a disposable, credential-free Linux VM.
Set `TUBER_UNIT_CHECK_DOCKER_HOST` to its `ssh://` Docker address and
`TUBER_UNIT_CHECK_DISPOSABLE=yes`. The daemon must have the exact label
`tuber-unit-check=disposable-vm`. Use glibc Node 22 on a Linux host of the
same architecture. The check copies that Node executable to the VM.

Use a dedicated SSH identity and known-hosts file with the VM's pinned
host key. Put an `ssh` wrapper first on `PATH` to enforce the dedicated
key with `-i <key> -o IdentitiesOnly=yes` and disable agent access.
Delete the VM and key after the checks.

`test/rollout-vm.sh up <folder>` creates the VM and SSH wrapper. Source the
generated `env` for the checks, then run `test/rollout-vm.sh down <folder>`.
The rollout rehearsal uses about 3 GB of RAM, including its 2 GB checker
guest, and takes about twenty minutes. It installs, proves, pilots and removes
the real route with stand-ins for Claude Code and Telegram, without credentials.
The same VM can run the publisher check.

If local memory is limited, use the optional
[Rollout rehearsal workflow](../.github/workflows/rollout-rehearsal.yml).
It runs on demand or on a push to `tmp/rollout-<words>`, takes no secrets
and runs rollout and publisher checks on a hosted runner with KVM.

The installed skill check exercises the real unit and tests the effect of
removing isolation directives. The publisher check uses the real units and
sockets, with a fake GitHub and a stand-in for the offline guest. It checks
that the publisher needs its configured group, checker socket bind and guest.
