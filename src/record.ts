// What each sweep run leaves behind for the read-only status reader: one file
// per job, in a folder only the group tuber-status can read. It holds the last
// run whole and the outcomes of the last ten. Nothing here holds a token, a key
// or article text: the lines are made for status alone, from titles, links and
// outcomes, and any diagnostic is redacted and bounded.
import { chmodSync, closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorText, log, redact } from "./log.js";

export const JOBS = ["newsletters", "videos"] as const;
export type Job = (typeof JOBS)[number];
export type Outcome = "changed" | "quiet" | "partial" | "failed";

// How many status lines a record keeps, and how many runs' outcomes.
export const MAX_LINES = 20;
export const KEPT_OUTCOMES = 10;
const MAX_LINE_LENGTH = 500;
const MAX_DIAGNOSTIC_LENGTH = 100;

// A free-form message made fit for status: no address, no line break, bounded.
// Redact removes known secrets only, so a message never goes in whole.
export function diagnostic(text: string): string {
  return redact(text).replace(/\bhttps?:\/\/\S+/g, "").replace(/\s+/g, " ").trim().slice(0, MAX_DIAGNOSTIC_LENGTH);
}

// What a sweep did, counted by the kind of thing that happened to each item.
export interface SweepResult {
  // What the chat gets; none means silence.
  lines: string[];
  counts: Record<string, number>;
  // What the record gets: one line for each item dealt with or left, also when the
  // chat is not told again.
  status: string[];
}

// The kinds that leave an item where it was, or could not be dealt with. They
// make a run partial whether or not the chat is told again.
const LEFT = ["problem", "temporary-failure", "not-removed", "cut-off", "empty", "truncated", "no-transcript"];

// Kept by the caller of a sweep, so what finished before a failure is still known.
export class Tally {
  readonly counts: Record<string, number> = {};
  readonly status: string[] = [];
  add(kind: string, line: string): void {
    this.counts[kind] = (this.counts[kind] ?? 0) + 1;
    this.status.push(line);
  }
}

export interface RunSummary {
  started: string;
  finished: string;
  outcome: Outcome;
}

export interface RunRecord extends RunSummary {
  job: Job;
  counts: Record<string, number>;
  lines: string[];
  error?: string;
}

export interface JobFile {
  last: RunRecord;
  outcomes: RunSummary[];
}

export function outcomeOf(result: Pick<SweepResult, "lines" | "counts">): Outcome {
  if (LEFT.some((kind) => (result.counts[kind] ?? 0) > 0)) return "partial";
  return result.lines.length > 0 || Object.keys(result.counts).length > 0 ? "changed" : "quiet";
}

const fileOf = (dir: string, job: Job) => join(dir, `${job}.json`);

// "none" is a job that has not run; "unreadable" is a file that is there and not whole.
export type Read = { state: "ok"; file: JobFile } | { state: "none" } | { state: "unreadable" };

export function readJob(dir: string, job: Job): Read {
  let text: string;
  try {
    text = readFileSync(fileOf(dir, job), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { state: "none" } : { state: "unreadable" };
  }
  try {
    const value = JSON.parse(text) as JobFile;
    if (value?.last?.job !== job || !Array.isArray(value.outcomes)) return { state: "unreadable" };
    return { state: "ok", file: value };
  } catch {
    return { state: "unreadable" };
  }
}

// Runs from the timer, the chat and a person's shell may overlap, and each read
// and rewrite of the file must see the last one's. A lock older than this is a
// writer that died.
const STALE_LOCK_MS = 30_000;
const LOCK_WAIT_MS = 5_000;

function locked<T>(file: string, work: () => T): T {
  const lock = `${file}.lock`;
  const give_up = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) unlinkSync(lock);
      } catch {
        // Gone already, which is what was wanted.
      }
      if (Date.now() > give_up) throw new Error("the status record is locked");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return work();
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // Removed as stale by another writer.
    }
  }
}

// Written whole beside the target and renamed into place, so a reader sees the
// old file or the new one. The mode is set here because the services' UMask would
// leave the file closed to the group; the folder's setgid bit gives it the group.
function replace(file: string, value: unknown): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o640 });
  chmodSync(temp, 0o640);
  renameSync(temp, file);
}

function save(dir: string, record: RunRecord): void {
  try {
    const file = fileOf(dir, record.job);
    locked(file, () => {
      const before = readJob(dir, record.job);
      const { started, finished, outcome } = record;
      const outcomes = [{ started, finished, outcome }, ...(before.state === "ok" ? before.file.outcomes : [])].slice(0, KEPT_OUTCOMES);
      replace(file, { last: record, outcomes } satisfies JobFile);
    });
  } catch (err) {
    // A record that cannot be written must not undo or hide the sweep's work.
    log(`could not write the ${record.job} record: ${errorText(err)}`);
  }
}

const tidy = (lines: string[]) => lines.slice(0, MAX_LINES).map((line) => redact(line).replace(/\s+/g, " ").slice(0, MAX_LINE_LENGTH));

// Runs one sweep and records it, a thrown error included, which still reaches the
// caller. The record of a failed run keeps what finished before the failure.
export async function recordRun(
  dir: string,
  job: Job,
  run: (tally: Tally) => Promise<SweepResult>,
  now: () => Date = () => new Date(),
): Promise<SweepResult> {
  const started = now().toISOString();
  const tally = new Tally();
  try {
    const result = await run(tally);
    save(dir, { job, started, finished: now().toISOString(), outcome: outcomeOf(result), counts: result.counts, lines: tidy(result.status) });
    return result;
  } catch (err) {
    save(dir, {
      job,
      started,
      finished: now().toISOString(),
      outcome: "failed",
      counts: tally.counts,
      lines: tidy(tally.status),
      error: diagnostic(errorText(err)),
    });
    throw err;
  }
}
