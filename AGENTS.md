# Working on Tuber

TypeScript on Node 22 or later. `npm ci`, then `npm test`, which builds and runs
the tests; `npm run build` only builds.

## Rules the code keeps

- Plain links and fixed commands use no model.
- `DeleteGate` is the only caller of `deleteReading`, and only the owner's next
  chat message can confirm.
- Article and transcript text never passes through a model, and nothing invents
  it. The one exception is captions burned into a video, which a model reads from
  frames, with no tools, and the staged item says so.
- yt-dlp, Deno and ffmpeg run with no token or key in their environment.
- Inbox items are never promoted by the agent.
- A web page is opened only by the browser service, never in the process that
  holds the tokens.
- No automatic fallback between providers, and no conversation carried from one
  provider to another.
- Tokens and keys are never printed; register new ones with `registerSecret`.
  `google sign-in` is the one exception: its output is the token setup stores.
- The agent never sends mail. It archives and marks read an email only when its
  full text is staged or saved, and never trashes or deletes one.
- A saved video leaves the playlist only when `Importer.importYouTube` answers
  `saved`; no captions or a failure that may pass keep it there.
- A model asked about an email sees its sender and subject, nothing else.
- Paywalled text comes only from the owner's own mail: no cookies, archive sites
  or mirrors.

## Tests

Each test file names the rule it tests. `test/fakes.ts` stands in for
reading-lite, Telegram and Gmail; keep its behaviour matching theirs.

A change to the check cases, the instructions or a tool definition changes the
check set's version, so every model must pass it again.

## On the installed machine

Without a password you can run only `sudo -u tuber tuber-run` with `import`,
`repair`, `status`, `check`, `sweep`, `skip` or `keep`. Everything else there needs the owner.

`deploy/` runs as root or installs the code that reads the secrets. The update
timer installs `src/` from the source branch; the scripts and units change only
when `deploy/setup.sh` is run again.
