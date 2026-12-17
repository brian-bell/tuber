// What each sweep run leaves behind for the read-only status reader: one record
// per job, in a folder only the group tuber-status can read. Nothing here holds
// a token, a key or article text: lines and errors pass through redact.
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorText, log, redact } from "./log.js";

export const JOBS = ["newsletters", "videos"] as const;
export type Job = (typeof JOBS)[number];
export type Outcome = "changed" | "quiet" | "partial" | "failed";

// How many of the chat's lines a record keeps, and how many runs' outcomes.
export const MAX_LINES = 20;
export const KEPT_OUTCOMES = 10;
const MAX_LINE_LENGTH = 500;

// What a sweep did, counted by the kind of thing that happened to each item.
export interface SweepResult {
  // What the chat gets; none means silence.
  lines: string[];
  counts: Record<string, number>;
}

// The kinds that mean an item was not dealt with, which make a run partial even
// when the same trouble was told before and so adds no line.
const TROUBLE = ["problem", "temporary-failure", "not-removed"];

export class Tally {
  readonly counts: Record<string, number> = {};
  add(kind: string): void {
    this.counts[kind] = (this.counts[kind] ?? 0) + 1;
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

export function outcomeOf(result: SweepResult): Outcome {
  if (TROUBLE.some((kind) => (result.counts[kind] ?? 0) > 0)) return "partial";
  return result.lines.length > 0 ? "changed" : "quiet";
}

const lastFile = (dir: string, job: Job) => join(dir, `${job}.last.json`);
const outcomesFile = (dir: string, job: Job) => join(dir, `${job}.outcomes.json`);

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export function readLast(dir: string, job: Job): RunRecord | undefined {
  const value = readJson(lastFile(dir, job));
  return value && typeof value === "object" ? (value as RunRecord) : undefined;
}

export function readOutcomes(dir: string, job: Job): RunSummary[] {
  const value = readJson(outcomesFile(dir, job));
  return Array.isArray(value) ? (value as RunSummary[]) : [];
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
    replace(lastFile(dir, record.job), record);
    const { started, finished, outcome } = record;
    replace(outcomesFile(dir, record.job), [{ started, finished, outcome }, ...readOutcomes(dir, record.job)].slice(0, KEPT_OUTCOMES));
  } catch (err) {
    // A record that cannot be written must not undo or hide the sweep's work.
    log(`could not write the ${record.job} record: ${errorText(err)}`);
  }
}

// Runs one sweep and records it, a thrown error included, which still reaches the caller.
export async function recordRun(dir: string, job: Job, run: () => Promise<SweepResult>, now: () => Date = () => new Date()): Promise<SweepResult> {
  const started = now().toISOString();
  const base = { job, started };
  try {
    const result = await run();
    save(dir, {
      ...base,
      finished: now().toISOString(),
      outcome: outcomeOf(result),
      counts: result.counts,
      lines: result.lines.slice(0, MAX_LINES).map((line) => redact(line).slice(0, MAX_LINE_LENGTH)),
    });
    return result;
  } catch (err) {
    save(dir, { ...base, finished: now().toISOString(), outcome: "failed", counts: {}, lines: [], error: errorText(err).slice(0, MAX_LINE_LENGTH) });
    throw err;
  }
}
