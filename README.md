# Tuber

Tuber saves links, transcripts and newsletters to [reading-lite](https://readinglite.ai)
from a private Telegram chat. It runs on your Linux machine and answers only
the Telegram account you approve during setup.

## Install

On Linux Mint 22 or Ubuntu 24.04, have a reading-lite API token with read,
write, import and delete access and a Telegram bot token from `@BotFather`.
Run setup from a checkout of this repository.

```sh
sudo deploy/setup.sh
```

Send the bot a private message when setup asks, then confirm the account it
found. For model features, supply a Cloudflare account ID and a token scoped
to your AI Gateway with credits. The gateway defaults to `tuber`. For Gmail
and saved YouTube videos, configure a [Google sign-in](docs/operations.md#the-google-sign-in).

## Try it in Telegram

| Send | What happens |
| --- | --- |
| `https://example.com/essay` | Saves the link, or returns the existing reading. `Import <url>` also works. |
| An X or YouTube link | Stages the post or a captioned video in your reading-lite inbox for you to promote. |
| `repair <reading link>` | Tries to fix a failed reading. Use an inbox link to refresh a staged X or YouTube item. |
| `sweep failed` | Runs the daily failed-reading repair sweep now. |
| `delete <reading link>` | Asks for confirmation. Your own next typed `yes` deletes it. |
| `sweep` | Imports newsletters from Gmail now. Use `skip` and `keep` to manage senders. |
| `/help` | Shows the bot's command list. |
| `status` | Shows the version, connection, model and reading-lite token expiry. |
| `model` or `model <company>/<model>` | Shows or changes the active model. `model auto` lets Cloudflare choose from checked models. |
| `/new` | Starts a fresh conversation and clears pending confirmations. |
| `/routine list` | Lists scheduled prompts. To create one, describe what it should do and when, then confirm the proposal. |
| `/skill list` | Lists installed preview skills. Run one with `/skill run <name> <text>`. |

You can also ask conversational questions, look up a project's latest release,
or ask what happened with a topic in the last 30 days. Public web questions
require optional Brave search setup. See [Chat and research](docs/chat-and-research.md)
for the settings and what each service receives.

## Guides

- [Reading workflows](docs/reading-workflows.md) covers transcripts, newsletters, saved videos and repairs.
- [Routines](docs/routines.md) covers scheduling, source setup, verified briefings and morning digests.
- [Installation and operations](docs/operations.md) covers updates, Google sign-in, paid trials, machine commands and troubleshooting.
- [Skills and builds](docs/skills-and-builds.md) covers skill authoring, the optional Claude Code build route and draft publication.
- [Development checks](docs/development-checks.md) and [intent routing evaluation](docs/intent-evaluation.md) cover testing and experiments.
