// Limits of the build route. They bound spend of the owner's shared Claude
// allowance, so they are constants here and not settings.
export const BUILD_LIMITS = {
  // One build runs at a time; others wait their turn.
  waiting: 3,
  // Launcher calls for one job, repairs after a failed check included.
  calls: 5,
  // The whole job: Claude calls and the offline check.
  wallMs: 15 * 60_000,
  // Jobs that may start in any rolling 24 hours, finished or not.
  startsPerDay: 2,
  dayMs: 24 * 60 * 60_000,
  askChars: 2_000,
  // What a launcher request or answer may hold.
  promptBytes: 48 * 1024,
  answerBytes: 256 * 1024,
  // What a failed check may tell Claude.
  diagnosticChars: 2_000,
  // A private patch is kept this long after its job ends.
  patchKeepMs: 7 * 24 * 60 * 60_000,
} as const;

// The only Claude Code version the launcher will run.
export const CLAUDE_VERSION = "2.1.351";

// How long a launcher or an offline check may still be running after its caller
// lost it: the unit's runtime limit, its start and stop timeouts, and a minute.
// deploy/systemd/tuber-claude@.service and tuber-build-check@.service set the
// same three numbers, and a test holds them together.
export const SERVICE_HOLD_MS = {
  launcher: (960 + 60 + 60 + 60) * 1000,
  check: (660 + 60 + 60 + 60) * 1000,
} as const;
