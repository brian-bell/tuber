# Working on Tuber

TypeScript on Node 22 or later. `npm ci`, then `npm test`, which builds and runs
the tests; `npm run build` only builds.

## Rules the code keeps

- Plain links and fixed commands use no model.
- `DeleteGate` is the only caller of `deleteReading`, and only the owner's next
  chat message can confirm.
- Article text never passes through a model, and nothing invents it.
- Inbox items are never promoted by the agent.
- No automatic fallback between providers, and no conversation carried from one
  provider to another.
- Tokens and keys are never printed; register new ones with `registerSecret`.

## Tests

Each test file names the rule it tests. `test/fakes.ts` stands in for
reading-lite and Telegram; keep its behaviour matching theirs.

A change to the check cases, the instructions or a tool definition changes the
check set's version, so every model must pass it again.

## On the installed machine

Without a password you can run only `sudo -u tuber tuber-run` with `import`,
`status` or `check`. Everything else there needs the owner.

`deploy/` runs as root or installs the code that reads the secrets. The update
timer installs `src/` from the source branch; the scripts and units change only
when `deploy/setup.sh` is run again.
