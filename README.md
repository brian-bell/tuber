# Tuber

A small agent that imports links into [reading-lite](https://readinglite.ai).
It runs on your own Linux machine and you talk to it through a Telegram bot.

## What it does

- A link, on its own or after `Import`, is saved to reading-lite. The reply is
  the reading's link and its summary line. No model is involved.
- A link you already saved returns the existing reading, also when it is spelled
  differently (`youtu.be`, `twitter.com`, tracking parameters).
- `delete <reading link>` names the reading and deletes it only if your next
  message is `yes`.
- `status` shows the version, the model, the connection and when the token ends.
  The bot also warns you a week before it ends.
- `model` shows which model reads other messages; `model provider:name` changes
  it. Anything that is not one of the commands above goes to that model. Changing
  the provider starts a new conversation, so what you told one company is not sent
  to another.

The bot answers only your Telegram account, in your private chat with it.

## The model

The default is `anthropic:claude-opus-5-5` at low effort. `openai`, `google`,
`xai` and one OpenAI-compatible address (`TUBER_COMPATIBLE_BASE_URL`) work the
same way. A provider is offered only when its key is set and the model has passed
`tuber-run check provider:model`, which asks it a fixed set of messages and
looks at the tool it picks. There is no automatic fallback: if the model fails,
the bot says so, and links still import.

The model has fixed tools only. It has no shell, cannot send mail and cannot
promote inbox items. It sees titles, sizes and results, not article text. It can
ask you to delete a reading only when your whole message is a plain request to
delete it, naming it by link or id, and only your `yes` deletes it.

## A paid trial run

Setup with `--trial` limits what trying the agent out can spend on model
requests. It does not put a ceiling on a whole run.

- Each model request is counted before it is sent, and one that could take the
  count past 1.20 US dollars is not sent. Only the default Claude and Gemini
  models have a price, so other models are refused. The Claude count is the most
  a request can cost. The Gemini count is not: that model has been reported to
  pass its output limit, so use a key from a Google project with billing off,
  which is not charged. Google may use what free requests carry to improve its
  products.
- Imports are paid by reading-lite. Its daily spend cap, on your account's
  provider page, holds for each UTC day and for everything on your account.
  It has no total across days, so work still waiting can spend again each day.
- Setup stops the bot and any running command while it starts the trial. The
  version it installs then stays until `--trial` or `--end-trial`; updates wait.

To clean up after a trial:

1. Run `sudo deploy/setup.sh --end-trial`. It stops the bot and any running
   command, lifts the limit and clears its count, and sends no model request.
2. Delete only the readings an import says it added: `added to the library` in
   `journalctl -u tuber`, or in what `import` printed. Leave everything else,
   even a test link you did not have before. reading-lite refuses to delete a
   reading it is still working on; try again after 15 minutes.
3. If you lowered your cap, restore it 15 minutes after those are gone. Keep it
   low while any test import is unaccounted for.

`sudo deploy/setup.sh` then starts the bot again, without a limit.

## Install

You need Linux Mint 22 (or Ubuntu 24.04), and:

- a reading-lite API token with read, write, import and delete access;
- a bot token from Telegram's `@BotFather`;
- an API key for at least one model provider, for anything but plain links.

From a checkout of this repository:

```sh
sudo deploy/setup.sh
```

It asks for the tokens and keys, then for one message to your bot so it can
learn which account to answer. Run it again at any time to change a value;
Enter keeps the current one. The bot checks its model as it starts, and `status`
shows the result.

To have new versions installed by themselves, name where they come from:

```sh
sudo deploy/setup.sh --source <git url or folder> --branch main
```

A timer fetches that branch every five minutes and builds it beside the running
version. A version that builds is switched to and the bot restarted. If it has not
read from Telegram within a minute, the previous version is restored and that
commit is not tried again until the branch moves; running the setup script again
retries it. While you have the bot stopped, it stays on the version it has.

For an SSH address the script prints a key to give read access. An address that
carries a password or token is refused. Whoever can push to that branch decides
what code runs with your tokens.

## What the setup script changes

- Accounts `tuber` (runs the agent, state in `/var/lib/tuber`) and
  `tuber-build` (builds new versions, cannot read the secrets).
- Secrets in `/etc/tuber/tuber.env`, readable by root and `tuber`.
- Node 22 in `/opt/tuber/node`, releases in `/opt/tuber/releases`.
- `tuber.service`, `tuber-update.service` and `tuber-update.timer`.
- `/etc/sudoers.d/tuber`, which lets your account run `tuber-run` as `tuber`
  without a password, and nothing else.
- Sleep, suspend and hibernation are turned off.

The agent opens no ports.

## Commands on the machine

```sh
sudo -u tuber tuber-run status
sudo -u tuber tuber-run import https://example.com/essay
sudo -u tuber tuber-run check [provider:model]
journalctl -u tuber          # the service's log
```
