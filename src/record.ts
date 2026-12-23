// What each sweep run leaves behind for the read-only status reader: one file
// per job, in a folder only the group tuber-status can read. It holds the last
// run whole and the outcomes of the last ten. Nothing here holds a token, a key
// or article text: the lines are made for status alone, from titles, links and
// outcomes, and a failure is named by a fixed reason, never by the service's text.
import { spawn } from "node:child_process";
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BriefingSlot } from "./briefings/types.js";
import { errorText, log, redact } from "./log.js";

export const JOBS = ["newsletters", "videos", "repairs", "briefings"] as const;
export type Job = (typeof JOBS)[number];
export type Outcome = "changed" | "quiet" | "partial" | "failed";

// How many status lines a record keeps, and how many runs' outcomes.
export const MAX_LINES = 20;
export const KEPT_OUTCOMES = 10;
const MAX_LINE_LENGTH = 500;

// Something missing before a sweep could begin: a token, a sign-in, a setting.
export class SetupFault extends Error {}

// Why something failed, as one of a few fixed words and never the service's own
// text, which can echo an article, an address or a message. A status code is kept
// because it names the service's answer and nothing else.
export function reasonOf(err: unknown): string {
  if (err instanceof SetupFault) return "not set up";
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status >= 100 && status <= 599) return `status ${status}`;
  return reasonText(errorText(err));
}

export function reasonText(text: string): string {
  const code = /\b(?:HTTP|status)\D{0,3}([1-5]\d\d)\b/i.exec(text);
  if (code) return `status ${code[1]}`;
  if (/sign-in|unauthori[sz]ed|invalid_grant|token/i.test(text)) return "sign-in";
  if (/timed? ?out|ETIMEDOUT/i.test(text)) return "timeout";
  if (/ECONN|ENOTFOUND|EAI_AGAIN|network|fetch failed|socket/i.test(text)) return "network";
  return "other";
}

// What a sweep did, counted by the kind of thing that happened to each item.
export interface SweepResult {
  // What the chat gets; none means silence.
  lines: string[];
  counts: Record<string, number>;
  // What the record gets: one line for each item dealt with or left, also when the
  // chat is not told again.
  status: string[];
  // The briefings' slots as the run saw them, for the status reader to judge lateness by.
  slots?: BriefingSlot[];
}

// The kinds that leave an item where it was, or could not be dealt with. They
// make a run partial whether or not the chat is told again.
const LEFT = ["problem", "temporary-failure", "not-removed", "cut-off", "empty", "truncated", "no-transcript", "source-failed", "missed", "left", "passing"];

// Kept by the caller of a sweep, so what finished before a failure is still known.
export class Tally {
  readonly counts: Record<string, number> = {};
  readonly status: string[] = [];
  slots: BriefingSlot[] | undefined;
  // Counts a thing that happened without a line of its own, such as an import
  // whose removal then failed and has the line.
  count(kind: string): void {
    this.counts[kind] = (this.counts[kind] ?? 0) + 1;
  }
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
  slots?: BriefingSlot[];
}

export interface JobFile {
  last: RunRecord;
  outcomes: RunSummary[];
}

export function outcomeOf(result: Pick<SweepResult, "lines" | "counts">): Outcome {
  if (LEFT.some((kind) => (result.counts[kind] ?? 0) > 0)) return "partial";
  return result.lines.length > 0 || Object.keys(result.counts).length > 0 ? "changed" : "quiet";
}

const OUTCOMES: readonly string[] = ["changed", "quiet", "partial", "failed"];
const isTime = (value: unknown) => typeof value === "string" && !Number.isNaN(Date.parse(value));
const isSummary = (value: unknown): value is RunSummary => {
  const run = value as Partial<RunSummary> | null;
  return !!run && typeof run === "object" && isTime(run.started) && isTime(run.finished) && OUTCOMES.includes(run.outcome as string);
};

const isSlots = (value: unknown): boolean =>
  value === undefined ||
  (Array.isArray(value) &&
    value.length <= 50 &&
    value.every((slot: Partial<BriefingSlot> | null) =>
      !!slot && typeof slot.name === "string" && typeof slot.time === "string" && /^\d\d:\d\d$/.test(slot.time) &&
      Array.isArray(slot.days) && slot.days.every((day) => Number.isInteger(day) && day >= 0 && day <= 6) &&
      (slot.lastSent === null || isTime(slot.lastSent))));

// A file with only some of what a whole one holds is not reported as whole.
function isJobFile(value: unknown, job: Job): value is JobFile {
  const file = value as Partial<JobFile> | null;
  const last = file?.last as Partial<RunRecord> | undefined;
  if (!last || typeof last !== "object" || last.job !== job || !isSummary(last)) return false;
  const { counts, lines, error } = file!.last as Partial<RunRecord>;
  if (!counts || typeof counts !== "object" || Array.isArray(counts)) return false;
  if (!Object.values(counts).every((n) => Number.isInteger(n))) return false;
  if (!Array.isArray(lines) || lines.length > MAX_LINES || !lines.every((line) => typeof line === "string")) return false;
  if (error !== undefined && typeof error !== "string") return false;
  if (!isSlots((file!.last as Partial<RunRecord>).slots)) return false;
  if (!Array.isArray(file?.outcomes) || file.outcomes.length < 1 || file.outcomes.length > KEPT_OUTCOMES || !file.outcomes.every(isSummary)) return false;
  // The newest outcome is the last run's own, so the two cannot tell different stories.
  const [newest] = file.outcomes;
  return newest!.started === last.started && newest!.finished === last.finished && newest!.outcome === last.outcome;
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
    const value: unknown = JSON.parse(text);
    return isJobFile(value, job) ? { state: "ok", file: value } : { state: "unreadable" };
  } catch {
    return { state: "unreadable" };
  }
}

// Runs from the timer, the chat and a person's shell may overlap, and each read
// and rewrite of a file must see the last one's. The folder is locked with
// flock(1), whose lock belongs to the kernel and ends with the process that holds
// it, so no writer's death leaves a lock to clean up. A child holds it for us;
// it exits when our end of its input closes, whether we close it or die.
const LOCK_WAIT_SECONDS = 5;

async function locked<T>(dir: string, work: () => T): Promise<T> {
  const holder = spawn("flock", ["-x", "-w", String(LOCK_WAIT_SECONDS), dir, "sh", "-c", "echo held; exec cat >/dev/null"], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const gone = new Promise<void>((resolve) => holder.once("close", () => resolve()));
  try {
    await new Promise<void>((resolve, reject) => {
      holder.once("error", reject);
      holder.stdout.once("data", () => resolve());
      holder.once("close", () => reject(new Error("the status folder is locked")));
    });
    return work();
  } finally {
    holder.stdin.end();
    await gone;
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

async function save(dir: string, record: RunRecord): Promise<void> {
  try {
    const file = fileOf(dir, record.job);
    await locked(dir, () => {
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

// A long title is cut inside its link text, so the address after it stays whole;
// cutting the line itself could end it in the middle of the address.
const MAX_LABEL_LENGTH = 120;
const clipLabels = (line: string) =>
  line.replace(/\[([^\]]*)\]\(([^)\s]*)\)/g, (_, label: string, url: string) =>
    `[${label.length > MAX_LABEL_LENGTH ? `${label.slice(0, MAX_LABEL_LENGTH - 1)}…` : label}](${url})`);
const tidy = (lines: string[]) => lines.slice(0, MAX_LINES).map((line) => clipLabels(redact(line).replace(/\s+/g, " ")).slice(0, MAX_LINE_LENGTH));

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
    await save(dir, {
      job,
      started,
      finished: now().toISOString(),
      outcome: outcomeOf(result),
      counts: result.counts,
      lines: tidy(result.status),
      ...(result.slots ?? tally.slots ? { slots: result.slots ?? tally.slots! } : {}),
    });
    return result;
  } catch (err) {
    await save(dir, {
      job,
      started,
      finished: now().toISOString(),
      outcome: "failed",
      counts: tally.counts,
      lines: tidy(tally.status),
      error: reasonOf(err),
      ...(tally.slots ? { slots: tally.slots } : {}),
    });
    throw err;
  }
}
