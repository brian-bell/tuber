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

To limit what trying the agent out can spend, set a daily spend cap on your
reading-lite account and run setup with `--trial`.

- `--trial` covers model requests. Each is counted at the most it can cost before
  it is sent, and one that could pass 1.20 US dollars is not sent. Only the
  default Claude and Gemini models have a price, so other models are refused.
  Setup stops the bot while it works, and while the trial is on, no update or
  rollback switches to a version without the limit.
- The reading-lite cap covers imports, which reading-lite pays for. Note the cap
  you have, set the lower one on your account's provider page, and never raise a
  stricter one. It holds for each UTC day, for everything on your account, so
  your other imports that pass it wait, and fail if they wait a day.

With a cap of 0.25 dollars, and this cleanup done by the end of the trial's third
UTC day, both limits together stay under 2 dollars:

1. Run `sudo deploy/setup.sh --end-trial`. It stops the bot, lifts the limit and
   clears its count, and sends no model request.
2. Delete every test link your library did not have before the trial, including
   one whose import seemed to fail. reading-lite refuses to delete a reading it
   is still working on; try again after 15 minutes. A deleted reading is not
   paid for again.
3. Fifteen minutes after they are all gone, restore your cap and check that it
   was saved.

If you cannot confirm they are gone by the end of the third day, set the cap to
0.01 dollars until you can: no summary fits under it.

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
