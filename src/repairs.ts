// Repairs the failed readings in reading-lite, newest first, through the same
// Repairer a typed `repair` uses. A fix is staged in the inbox or a reading is
// resubmitted; nothing is promoted, deleted or sent to a model.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { markdownLink, publicReadingUrl } from "./importer.js";
import type { Ledger } from "./ledger.js";
import { errorText } from "./log.js";
import { reasonText, Tally, type SweepResult } from "./record.js";
import type { ListedReading, ReadingLite } from "./readinglite.js";
import { ReadingLiteError } from "./readinglite.js";
import { pickFix, type Failure, type Fix } from "./repair/pick.js";
import type { RepairResult } from "./repair/repairer.js";

// Of the owner's own reading-lite: their inbox holds 200 items, and a run leaves room.
export const ACTIONS_PER_RUN = 10;
export const FAILURES_PER_READING = 3;
export const TRIES_PER_FAILURE = 3;
export const INBOX_STOP = 180;
const INBOX_SIZE = 200;
const PAGE = 50;
const MAX_PAGES = 400;

export class AlreadyRunning extends Error {
  constructor() {
    super("A repair sweep is already running.");
  }
}

export interface RepairSweepDeps {
  client: Pick<ReadingLite, "listReadings" | "listInbox">;
  repairer: { repair(id: string, known?: Failure): Promise<RepairResult> };
  ledger: Ledger;
  baseUrl: string;
}

// Every failed reading, newest first. reading-lite's list has no status filter, so
// the whole library is paged; its stale overlay already shows an overdue pending
// reading as failed.
export async function failedReadings(client: Pick<ReadingLite, "listReadings">): Promise<ListedReading[]> {
  const failed: ListedReading[] = [];
  for (let page = 0, offset = 0; page < MAX_PAGES; page++) {
    const { readings, hasMore } = await client.listReadings(offset, PAGE);
    failed.push(...readings.filter((reading) => reading.status === "failed"));
    if (!hasMore) break;
    offset += readings.length;
  }
  return failed
    .map((reading, order) => ({ reading, order }))
    .sort((a, b) => (b.reading.createdAt ?? "").localeCompare(a.reading.createdAt ?? "") || a.order - b.order)
    .map(({ reading }) => reading);
}

// What names a failure: the attempt that left it, and for a stale pending reading
// that never had one, the time it was last touched.
function failureKey(reading: ListedReading): string {
  return reading.lastAttemptId ?? `${reading.error?.code ?? "unknown"}:${reading.updatedAt ?? reading.createdAt ?? ""}`;
}

function failureOf(reading: ListedReading): Failure | undefined {
  if (!reading.url) return undefined;
  const { error } = reading;
  return {
    url: reading.url,
    code: error?.code ?? "unknown",
    message: error?.message ?? "no reason was recorded",
    stage: error?.stage,
    httpStatus: error?.httpStatus,
    retryable: error?.retryable === true,
  };
}

type Plan = { fix: Fix; failure: Failure } | { left: string; hint: boolean };

// No fetch and no model: what the recorded failure alone says. A reason with no
// rule is left for a typed repair, which may ask a model.
function plan(reading: ListedReading): Plan {
  const failure = failureOf(reading);
  if (!failure) return { left: "it has no source address", hint: false };
  const picked = pickFix(failure);
  if ("fix" in picked) return { fix: picked.fix, failure };
  if ("refuse" in picked) return { left: picked.refuse, hint: false };
  return { left: `no rule for ${failure.code} (${failure.message})`, hint: true };
}

const STAGES: Fix[] = ["browser", "discourse", "hn", "x", "youtube"];

// A fault of the network or of a service that passes, which the next run tries again.
function passing(reply: string): string | undefined {
  const reason = reasonText(reply.replace(/\[[^\]]*\]\([^)]*\)/g, ""));
  return reason === "timeout" || reason === "network" || /^status (429|5\d\d)$/.test(reason) ? reason : undefined;
}

function signedOut(err: unknown): boolean {
  return err instanceof ReadingLiteError && (err.status === 401 || err.status === 403);
}

// One run at a time across the bot, the timer and a shell, held by flock(1) whose
// lock ends with the process that holds it.
export async function exclusive<T>(stateDir: string, work: () => Promise<T>): Promise<T> {
  const holder = spawn("flock", ["-x", "-n", "-E", String(BUSY), join(stateDir, "repairs.lock"), "sh", "-c", "echo held; exec cat >/dev/null"], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const gone = new Promise<void>((resolve) => holder.once("close", () => resolve()));
  try {
    await new Promise<void>((resolve, reject) => {
      holder.once("error", reject);
      holder.stdout.once("data", () => resolve());
      // -E makes a lock that is held exit with its own status, so a folder that cannot be written is not taken for a run in progress.
      holder.once("close", (code) => reject(code === BUSY ? new AlreadyRunning() : new Error("could not take the repair sweep's lock")));
    });
    return await work();
  } finally {
    holder.stdin.end();
    await gone;
  }
}

const BUSY = 99;
const INBOX_FULL = "repair_inbox_full";

// Returns a line for each thing staged, resubmitted or newly left; none means silence.
export async function sweepFailed(deps: RepairSweepDeps, tally = new Tally()): Promise<SweepResult> {
  const { client, repairer, ledger, baseUrl } = deps;
  const lines: string[] = [];
  const failed = await failedReadings(client);
  let inbox = (await client.listInbox()).length;
  let acted = 0;
  let deferred = 0;

  for (const reading of failed) {
    const key = failureKey(reading);
    const publicUrl = publicReadingUrl(baseUrl, reading.id);
    const link = markdownLink(reading.title ?? reading.url ?? reading.id, publicUrl);
    const row = ledger.repair(reading.id);
    const same = row?.failure === key;
    const picked = plan(reading);

    const leave = (outcome: string, line: string, status: string) => {
      tally.add("left", status);
      if (same && row!.outcome === outcome) return;
      ledger.recordRepair(reading.id, { failure: key, outcome, actions: row?.actions ?? 0, tries: 0 });
      lines.push(line);
    };

    if ("left" in picked) {
      const hint = picked.hint ? ` To try it anyway, send: repair ${publicUrl}` : "";
      leave(`left: ${picked.left}`, `Left alone: ${link}: ${picked.left}.${hint}`, `Left alone: ${link}: ${picked.left}`);
      continue;
    }
    if (same && !row!.outcome.startsWith("passing")) continue;
    if (same && row!.tries >= TRIES_PER_FAILURE) continue;
    if (!same && row && row.actions >= FAILURES_PER_READING) {
      const why = `I already acted on ${FAILURES_PER_READING} failures of it`;
      leave(`left: ${why}`, `Left alone: ${link}: ${why}. To try again, send: repair ${publicUrl}`, `Left alone: ${link}: ${why}`);
      continue;
    }
    const stages = STAGES.includes(picked.fix);
    if (acted >= ACTIONS_PER_RUN || (stages && inbox >= INBOX_STOP)) {
      deferred += stages && inbox >= INBOX_STOP ? 1 : 0;
      continue;
    }

    acted++;
    let result: RepairResult;
    try {
      result = await repairer.repair(reading.id, picked.failure);
    } catch (err) {
      if (signedOut(err)) throw err;
      result = { repaired: false, reply: `Could not repair ${link}: ${errorText(err)}` };
    }
    const actions = same ? row!.actions : (row?.actions ?? 0) + 1;
    const tries = same ? row!.tries + 1 : 1;
    const first = result.reply.split("\n")[0]!;
    if (result.repaired) {
      const kind = picked.fix === "retry" ? "resubmitted" : "staged";
      if (kind === "staged") inbox++;
      ledger.recordRepair(reading.id, { failure: key, outcome: kind, actions, tries });
      tally.add(kind, `${kind === "staged" ? "Staged" : "Resubmitted"}: ${link}`);
      lines.push(kind === "staged" ? first : `Resubmitted and ready: ${first}`);
      continue;
    }
    const reason = passing(result.reply);
    if (reason && tries < TRIES_PER_FAILURE) {
      ledger.recordRepair(reading.id, { failure: key, outcome: `passing: ${reason}`, actions, tries });
      tally.add("passing", `Will try again, ${reason}: ${link}`);
      continue;
    }
    ledger.recordRepair(reading.id, { failure: key, outcome: "left", actions, tries });
    tally.add("left", `Could not repair: ${first}`);
    lines.push(`${first} To try again yourself, send: repair ${publicUrl}`);
  }

  if (deferred > 0) {
    if (ledger.setting(INBOX_FULL) !== "told") {
      lines.push(`Your inbox holds ${inbox} of ${INBOX_SIZE} items, so I staged nothing more this run. I stage again when it is below ${INBOX_STOP}.`);
      ledger.setSetting(INBOX_FULL, "told");
    }
  } else if (inbox < INBOX_STOP) {
    ledger.setSetting(INBOX_FULL, "");
  }
  return { lines, counts: tally.counts, status: tally.status };
}

// What a run would do with each failed reading. It changes nothing and fetches nothing.
export async function listFailed(deps: Pick<RepairSweepDeps, "client" | "ledger">): Promise<string[]> {
  const out: string[] = [];
  for (const reading of await failedReadings(deps.client)) {
    const row = deps.ledger.repair(reading.id);
    const picked = plan(reading);
    const settled = row?.failure === failureKey(reading) && !row.outcome.startsWith("passing");
    const action =
      "left" in picked ? `leave: ${picked.left}` : settled ? `settled (${row!.outcome})` : `${picked.fix}`;
    const why = reading.error ? `${reading.error.code}: ${reading.error.message}` : "no reason recorded";
    out.push(`${reading.id}  ${reading.url ?? "no address"}  ${why}  ->  ${action}`);
  }
  return out;
}
