# Working on Tuber

Tuber is a private Telegram agent for importing into reading-lite, running
scheduled routines and answering questions. Use TypeScript on Node 22.19 or
later. Run `npm ci` and `npm test`, which builds and runs the tests.
`npm run build` only builds.

`src/cli.ts` and `src/bot.ts` are the machine and Telegram entry points.
`src/ledger.ts` holds persistent state. `deploy/` installs the services and
handles release activation. The update timer installs code from the configured
branch. Installed scripts and systemd units change when the owner reruns
`deploy/setup.sh`.

## Boundaries to preserve

- Recognize plain links and fixed commands in code. The tool route sees one
  message and fixed tools. The chat route has no tools and uses bounded,
  gateway-scoped context. Keep confirmation exchanges and fetched bodies
  out of chat memory and digest exchanges out of the living conversation.
  Keep durable task records free of message, question, page and model text.
  Preserve effect tracking and recheck a resumed lookup's gates before any
  outbound work. See [Chat and research](docs/chat-and-research.md) and
  [Installation and operations](docs/operations.md#restart-and-recovery).
- Send main-route model requests through `src/model/providers.ts` with the
  scoped Cloudflare gateway token and request restrictions. Auto Router uses
  the checked pool and validates the reported model on every reply. Tuber
  never substitutes another setting on failure. Jev shadow, the X-only
  30-day search and Claude Code have separate credentials and paths.
- Only `DeleteGate` calls `deleteReading`. Deletion requires the owner's own
  next typed confirmation. Forwards and inline-bot messages cannot request
  or confirm it. A model may ask to delete only when the owner's whole typed
  message requests deletion of a single reading by link or ID. The routine
  tools can only propose changes or runs for
  typed confirmation. Keep routine definitions in the ledger. Preserve source
  validation, schedule compatibility and revision-guarded writes. The
  tool-free source finder sees only the owner's typed request or the saved
  routine prompt and the time. Code resolves and validates each source
  before confirmation. Keep read-only calendar access, the digest's
  evidence checks, and its search spending and retry rules.
  See [Routines](docs/routines.md).
- Open web pages only in the browser service. Keep article and transcript
  bodies out of models. Allow only the documented fetched evidence in
  briefings, digest Calendar and Sports, public research and 30-day answers,
  and tool-free transcription
  of burned-in captions from video frames. Code writes source links and
  checks cited evidence. Keep research budgets, service holds and cancellation
  in place. See [Chat and research](docs/chat-and-research.md).
- Never promote inbox items or send, trash or delete mail. Archive and mark
  mail read only once its full text is staged or saved. A model classifying
  mail sees only sender and subject. Use the owner's mail for paywalled text.
  Remove a playlist item only after `Importer.importYouTube` returns `saved`.
  The failed-reading sweep stages or resubmits through `Repairer` under its
  own limits and makes no model calls. See [Reading workflows](docs/reading-workflows.md).
- Register new secrets with `registerSecret` and keep them out of output and
  the yt-dlp, Deno and ffmpeg environments. The one stdout exception is
  `google sign-in`, whose token setup captures.
- Only an explicit, owner-typed `/skill run` runs a preview skill. Load skills
  from the installed release and run transforms only in the isolated skill
  unit. Builds require the typed private-chat command and the enabled route
  or a rollout pilot ticket. They end as local patches. Publication requires
  a complete preview and typed digest confirmation, then independent
  publisher checks. See [Skills and builds](docs/skills-and-builds.md).

## Verification

When you fix a fault, first search the code for every other place with the same
cause, and fix them all in the same pull request with a test for each. File a
follow-up only for a different cause.

Keep `test/fakes.ts` aligned with reading-lite, Telegram and Gmail. Update a
skill's examples as needed and change its transform and manifest hash together.
Changes to model check cases, instructions, tool definitions or the gateway
client require models to pass the new check set.

Follow the [development checks](docs/development-checks.md) for skill,
publisher, rollout, Claude unit and last30days changes. The installed-unit
and rollout checks have specific disposable-VM requirements.

On the installed host, use `sudo -u tuber tuber-run` with `import`, `repair`,
`status`, `check`, `search-check`, `sweep`, `skip` or `keep`. The owner
handles other installed-host actions. See [machine commands](docs/operations.md#commands-on-the-machine).
