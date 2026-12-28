# Installation and operations

## Setup and updates

Follow the [initial setup](../README.md#install) to connect reading-lite and
Telegram. Run setup again to change settings. Enter keeps a value, and
`s` skips Telegram enrollment, leaving the bot off if no owner is registered.
With `--reading-token-file <file>`, setup takes exactly one token from the file
and clears the saved expiry date. `--keep-settings` skips interactive prompts
and preserves existing settings.

Setup asks you to replace an invalid model setting. Enter accepts the
default and `s` keeps the existing choice. A start checks the active model
when it needs qualification. If configured with a reading-lite token expiry
date, Tuber warns when it is within seven days of expiring. See [model settings](chat-and-research.md#model-settings).

To enable automatic source updates, configure a readable checkout or Git URL:

```sh
sudo deploy/setup.sh --source <git-url-or-folder> --branch main
```

The update timer polls every five minutes and builds new revisions beside the
running release. Activation restarts the bot. A release that fails to read
from Telegram within a minute is rolled back and held until the branch moves
or setup is rerun. The timer leaves a stopped bot on its installed version.
Re-run setup to install new service files and scripts.

For an SSH source, setup prints a public key to grant read access. Source URLs
with credentials and invalid Git branch names are refused. Writers to the
configured branch control the code that runs with your tokens.

## What the setup script changes

- Accounts `tuber` (runs the agent, state in `/var/lib/tuber`),
  `tuber-build` (builds new versions, cannot read the secrets),
  `tuber-browser` (opens web pages for `repair`, cannot read them either),
  `tuber-skill` (runs a skill's transform, with nothing else to read) and
  `tuber-status` (runs the [status reader](#watching-the-sweeps), cannot read
  the secrets either), with the folder `/var/lib/tuber-status` that `tuber` writes and
  the group `tuber-status` reads.
- The system's `chromium` package, and `tuber-browser.socket` with the service it
  starts, and `tuber-browser-public.socket`, a second service for lookups that opens only public https pages.
- The `ffmpeg` package, and yt-dlp and Deno in `/opt/tuber/tools`.
- Secrets in `/etc/tuber/tuber.env`, readable by root and `tuber`. `/etc/tuber`
  can be entered but not listed, and the update source in it is readable by root
  and `tuber-build` alone.
- Node 22 in `/opt/tuber/node`, releases in `/opt/tuber/releases`.
- `tuber-skill.socket` with `tuber-skill@.service`, which runs a skill's
  transform as the account `tuber-skill`, with an empty root, no network and no
  new connections.
- `tuber.service`, `tuber-update.service`, `tuber-update.timer`,
  `tuber-sweep.service`, `tuber-sweep.timer`, `tuber-videos.service` and
  `tuber-videos.timer`, `tuber-repairs.service`, `tuber-repairs.timer`,
  `tuber-brief.service` and `tuber-brief.timer`. The newsletter and video sweep
  timers are on once Google is signed in and your Telegram account is set. The
  repair timer also requires the Telegram bot and reading-lite tokens. The
  briefing timer requires the Telegram token and account.
- `/usr/local/bin/tuber-sweeps`, which the status key starts, and its
  `authorized_keys` line in `/var/lib/tuber-status-home`, written when you provide `--status-key` or `--status-key-file`.
- `/etc/sudoers.d/tuber`, which lets your account run `tuber-run` as `tuber`
  without a password, and nothing else.
- The optional pinned 30-day engine and its proxy when installation succeeds.
  See [30-day research](chat-and-research.md#the-last-30-days).
- Sleep, suspend and hibernation are turned off.

The agent opens no network ports.

## The Google sign-in

Make an OAuth client of your own in the Google Cloud console:

1. Create a project and enable the Gmail API, the YouTube Data API v3 and,
   for a [morning digest](routines.md#morning-digests), the Google Calendar API.
2. Set up the consent screen for external users and publish it **In production**.
   A client left in testing signs you out after seven days. The app stays
   unverified, which Google warns about when you sign in.
3. Create an OAuth client of type **Desktop app** and download its file.

Run setup with `--google-client-file <that file>`, or paste the client ID and
secret when it asks. It then prints an address to sign in at. Google sends the
browser to an address on the machine itself; if you signed in on another one,
that page fails to load, and you paste its address into setup instead (`s`
skips the sign-in). The sign-in lets Tuber read your mail and change its labels
(`gmail.modify`) and manage your YouTube account (`youtube.force-ssl`, for saved
videos). For calendars it uses `calendar.events.readonly` and
`calendar.calendarlist.readonly` and sends only GET requests.
`tuber-run status` shows `calendar: read-only` when both scopes are granted.
To add those permissions to an older sign-in, rerun setup and sign in again.
Tuber sends no mail. Delete the downloaded file afterwards.

If Google stops accepting the sign-in, run setup again and answer `y` when it
offers to sign in again. Entering a different client drops the kept sign-in.

## Watching the sweeps

Sweeps record start and finish times, counts, up to 20 status lines, a
fixed error reason and an outcome (`changed`, `quiet`, `partial` or `failed`)
under `/var/lib/tuber-status/<job>.json`. Each file keeps the latest run and
the last ten outcomes. For example, a video sweep that saved a video but
could not remove it from its playlist counts both the save and the failed
removal. Records distinguish an existing item from a new save. Titles can
be shortened without cutting their links.

The read-only `sweeps` MCP tool runs over stdio as `tuber-status`. It reports
newsletter, saved-video, failed-reading, briefing and update schedules with
the latest records and systemd results. It also reports the release under
`/opt/tuber/live/current` and the last rollback, if any. A timer is late
when its oldest unserved slot is more than 30 minutes overdue. An updater
start by hand moves its next run. For sweep timers, manual runs do not
serve a timer slot. Never-started or unreadable timers have unknown
lateness. A damaged record is reported as damaged.

To connect the reader, install one `ssh-ed25519` public key and connect over
the tailnet. Setup writes a restricted, forced-command entry:

```sh
sudo deploy/setup.sh --status-key-file ~/tuber-sweeps.pub
ssh -i <private-key> tuber-status@<machine>
```

Use `--status-key 'ssh-ed25519 AAAA...'` in place of the file option if
needed. The file can hold at most 1000 bytes and one line, with an optional
final line break. Setup rejects options, extra lines or keys and NUL bytes.
It drops the key comment and keeps an installed key when the flag is omitted.

Setup preflights a reused account. It requires a locked password, `/bin/sh`
and the root-controlled home `/var/lib/tuber-status-home`. It refuses
unexpected files, links, writable directories or mismatched key entries.
The only files allowed are the managed `.ssh/authorized_keys` and the
root-owned `updater-failed.json` rollback marker. Setup reports unexpected
state for the owner to resolve without moving or deleting it. It verifies
the account's groups and isolation from `/etc/tuber` and `/var/lib/tuber`,
then runs the reader as that account. A missing job, unreadable status
directory or unknown release fails the final setup check.

## A paid trial run

`sudo deploy/setup.sh --trial` pauses the bot and running commands and pins
the release for the trial. Tuber reserves estimated gateway charges before
sending each request. It refuses requests above a cumulative reserve of
US$1.50 and models other than `anthropic/claude-opus-5.5` and
`google/gemini-3.8-flash`. The estimate includes the gateway fee.
Gemini has been reported to exceed its output limit, so its reservation is
an estimate of actual spend. Reading-lite charges for imports separately
under its account-wide daily UTC cap, which resets each day.

With `--trial --check-settings <script>`, setup reads the script before
changes, then runs it after keys have been entered. It starts the bot only
if the check succeeds. Only one setup session can run at a time.

`sudo deploy/setup.sh --end-trial` stops the bot and running commands,
clears the trial count and lifts the limit without making a model
request. `--forget <name>:<sha256-of-value>` removes a setting only if its
current value matches. Run setup again to start the bot. Reading-lite
returns the same kind of response for a new reading and a retried one.
Verify which readings the trial created before deleting any. Keep a
lowered cap in place while trial imports are still processing.

## Commands on the machine

Setup grants the owner passwordless access to `tuber-run` as `tuber`.
The wrapper allows the commands below. `brief list` displays schedules,
`brief due` without `--notify` reports due and missed slots without sending,
and `brief run <name> --print` previews the named routine without sending or spending
Brave searches. A normal `brief run <name>` sends to chat.

```sh
sudo -u tuber tuber-run status
sudo -u tuber tuber-run import https://example.com/essay
sudo -u tuber tuber-run repair https://readinglite.ai/readings/rd_...
sudo -u tuber tuber-run repair https://readinglite.ai/inbox/in_...
sudo -u tuber tuber-run check [company/model]
sudo -u tuber tuber-run search-check
sudo -u tuber tuber-run sweep newsletters [--list] [--notify]
sudo -u tuber tuber-run sweep videos [--notify]
sudo -u tuber tuber-run sweep failed [--list] [--notify]
sudo -u tuber tuber-run skip [add|remove <sender>]
sudo -u tuber tuber-run keep [add|remove <sender>]
sudo -u tuber tuber-run brief list
sudo -u tuber tuber-run brief run <name> [--print]
sudo -u tuber tuber-run brief due [--notify]
journalctl -u tuber          # the service's log
journalctl -u tuber-sweep    # the newsletter sweeps
journalctl -u tuber-videos   # the saved-video sweeps
journalctl -u tuber-repairs  # the failed-reading repairs
journalctl -u tuber-brief    # the briefings
```

## Restart and recovery

The bot saves each admitted Telegram update in the ledger in the same
transaction that advances the cursor. Its pi durable kernel records task
keys and update numbers in `session.sqlite`. The ledger holds the payloads
and progress, and only one bot can open the kernel for a state directory.
Pending confirmation questions survive a restart within their original
deadlines.

After a restart, the bot replays unfinished work that is safe to repeat.
If a non-repeatable command reached its effect before interruption, it
reports an unknown result. If a command completed but its replies were
refused, it can retry delivery without running the command again.
Questions and progress acknowledgements become a request to ask again.
A missing routine result gets an uncertainty notice.

Resumed web and 30-day lookups recheck the current search, engine, trial and
model gates. A changed reader company or gateway ends the request. Pages and
engine results are fetched again. The checkpoint holds search queries,
links and counters. A restarted 30-day lookup may spend another xAI search.

### Tracing a missing Telegram reply

For each Telegram update the service journal gets a few
`tuber_chat` lines, joined by the update's number, with the time from journald:

```
journalctl -u 'tuber.service' --since '30 minutes ago' --grep '^tuber_chat '
```

- `event=received route=… [reason=…]` is written before a build is admitted or the
  cursor moves. `route` is `ignored`, `unhandled`, a command such as `help` or `free`, or
  `build_start` and its kin. `reason` is `not_owner`, `not_private`, `no_message`,
  `build_off`, `forwarded`, `too_long` or `malformed`.
- `event=admission reason=…` is the build service's decision: `queued`, `replayed`,
  `replayed_ended`, `queue_full`, `pilot_used`, `pilot_expired`, `cancelled`,
  `cancel_unknown`, `cancel_ended` or `error`.
- `event=answer route=chat|tools|lookup|last30` says where a message that reached the model went.
- `event=lookup result=… opened=N failed=N slow=N plain=N browser=N` says how a lookup ended: `answered`, `unanswered` (pages opened
  but nothing the reader could state), `no_pages`, `no_results`, `refused`, `limit`, `search_failed`, `deadline`
  or `dropped`; the counts are pages opened, pages that failed, and pages that were still loading when their time ran out.
- `event=cursor result=advanced|repeated` says the saved cursor passed the
  update or a repeat was dropped.
- `event=cut_off result=gave_up|uncertain` marks a model turn interrupted
  twice or a command whose effect cannot safely be repeated.
- `event=lookup_blocked` gives the gate that stopped a resumed lookup.
- `event=resend result=replies_kept` marks a delivery retry after handling
  completed.
- `event=send result=accepted|failed timing=immediate|late` is one send to Telegram,
  `late` once the update's own handling had ended (a lookup's answer).
- `event=end result=replied|send_failed|no_reply replies=N failed=N` closes the update
  when its handling and any slow answer it started are over.

The lookup counts distinguish pages read by the
[public browser service](chat-and-research.md#web-questions)'s plain request
from pages read by Chromium. Receipts contain fixed fields and update numbers.
They omit sender and chat IDs, names, message text, links, prompts, secrets
and provider errors. An update with `received` but no `end` may still be
running or the service may have stopped first.
