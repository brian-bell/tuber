import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { BUILD_LIMITS } from "./limits.js";

export type JobState = "queued" | "running" | "checked" | "failed" | "stopped" | "cancelled";

export interface Job {
  id: string;
  ownerId: number;
  chatId: number;
  ask: string;
  state: JobState;
  reason: string;
  calls: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  // sha256 of the checked patch, once there is one.
  digest: string | null;
  // The commit of main the offline check ran against.
  base: string | null;
}

// A try that was sent and never ended is given this long before it may be asked again.
export const PUBLISH_BUSY_MS = 17 * 60_000;

export const JOB_ID = /^bj_[0-9a-f]{12}$/;

const COLUMNS =
  "id, owner_id, chat_id, ask, state, reason, calls, created_at, started_at, finished_at, digest, base";

function toJob(row: Record<string, unknown>): Job {
  return {
    id: String(row.id),
    ownerId: Number(row.owner_id),
    chatId: Number(row.chat_id),
    ask: String(row.ask),
    state: String(row.state) as JobState,
    reason: String(row.reason),
    calls: Number(row.calls),
    createdAt: Number(row.created_at),
    startedAt: row.started_at === null ? null : Number(row.started_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at),
    digest: row.digest === null ? null : String(row.digest),
    base: row.base === null ? null : String(row.base),
  };
}

export type Enqueued =
  | { kind: "queued"; job: Job }
  // The same Telegram update, or the same ask while its job is still live.
  | { kind: "existing"; job: Job }
  | { kind: "full" }
  // The pilot's one build was already asked for, as this job.
  | { kind: "used"; job: Job };

export type Claimed =
  | { kind: "job"; job: Job }
  | { kind: "none" }
  | { kind: "busy" }
  // The day's starts are used; the next one is possible at this time.
  | { kind: "limit"; at: number };

// Jobs live in the ledger's own file so that a restart finds them: the update
// that asked for one is saved before it is acknowledged, and an update replayed
// after a crash finds its job instead of making another.
export class BuildQueue {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS build_jobs (
        id TEXT PRIMARY KEY,
        owner_id INTEGER NOT NULL,
        chat_id INTEGER NOT NULL,
        ask TEXT NOT NULL,
        ask_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        calls INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        digest TEXT,
        base TEXT
      );
      -- Every Telegram update that was accepted, and the job it came to. A
      -- redelivery finds its job here, whether it made one or joined a live one.
      CREATE TABLE IF NOT EXISTS build_updates (source TEXT PRIMARY KEY, job_id TEXT NOT NULL);
      -- The patch the owner was shown whole, by its digest, and the last message that showed it.
      CREATE TABLE IF NOT EXISTS build_previews (
        job_id TEXT PRIMARY KEY,
        digest TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        shown_at INTEGER NOT NULL
      );
      -- What became of the owner's confirmation to publish a job's patch.
      CREATE TABLE IF NOT EXISTS build_publications (
        job_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        url TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
      -- The one job each rollout pilot may make, and what became of each of its calls and checks.
      CREATE TABLE IF NOT EXISTS build_pilots (pilot TEXT PRIMARY KEY, job_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS build_pilot_steps (
        id INTEGER PRIMARY KEY,
        pilot TEXT NOT NULL,
        kind TEXT NOT NULL,
        at INTEGER NOT NULL,
        ms INTEGER,
        outcome TEXT NOT NULL,
        provider TEXT
      );
    `);
  }

  // One write lock around a read and the write that depends on it, so that a
  // command and the runner cannot both take the same slot.
  private atomic<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // source names the Telegram update, such as telegram:<bot>:<update id>. With a
  // pilot, the job is that pilot's one job: any later request finds it used, and no
  // job waiting from another time is joined.
  enqueue(input: { source: string; ownerId: number; chatId: number; ask: string }, now: number, pilot?: string): Enqueued {
    const hash = createHash("sha256").update(input.ask.toLowerCase()).digest("hex");
    return this.atomic<Enqueued>(() => {
      const mapped = this.db.prepare("SELECT job_id FROM build_updates WHERE source = ?").get(input.source);
      const same = mapped ? this.read(String(mapped.job_id)) : undefined;
      if (same) return { kind: "existing", job: same };
      if (pilot !== undefined) {
        const used = this.db.prepare("SELECT job_id FROM build_pilots WHERE pilot = ?").get(pilot);
        if (used) return { kind: "used", job: this.read(String(used.job_id))! };
      }
      const live = pilot === undefined && this.db
        .prepare(`SELECT ${COLUMNS} FROM build_jobs WHERE owner_id = ? AND ask_hash = ? AND state IN ('queued','running')`)
        .get(input.ownerId, hash);
      if (live) {
        this.db.prepare("INSERT INTO build_updates (source, job_id) VALUES (?, ?)").run(input.source, String(live.id));
        return { kind: "existing", job: toJob(live) };
      }
      const waiting = Number(this.db.prepare("SELECT COUNT(*) AS n FROM build_jobs WHERE state = 'queued'").get()!.n);
      if (pilot === undefined && waiting >= BUILD_LIMITS.waiting) return { kind: "full" };
      const id = `bj_${randomBytes(6).toString("hex")}`;
      this.db
        .prepare(
          "INSERT INTO build_jobs (id, owner_id, chat_id, ask, ask_hash, state, created_at) VALUES (?, ?, ?, ?, ?, 'queued', ?)",
        )
        .run(id, input.ownerId, input.chatId, input.ask, hash, now);
      this.db.prepare("INSERT INTO build_updates (source, job_id) VALUES (?, ?)").run(input.source, id);
      if (pilot !== undefined) this.db.prepare("INSERT INTO build_pilots (pilot, job_id) VALUES (?, ?)").run(pilot, id);
      return { kind: "queued", job: this.read(id)! };
    });
  }

  // Whether this Telegram update already came to a job.
  handled(source: string): boolean {
    return this.db.prepare("SELECT 1 FROM build_updates WHERE source = ?").get(source) !== undefined;
  }

  private read(id: string): Job | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM build_jobs WHERE id = ?`).get(id);
    return row ? toJob(row) : undefined;
  }

  // A job is only ever read by the owner who asked for it.
  get(id: string, ownerId: number): Job | undefined {
    const job = this.read(id);
    return job && job.ownerId === ownerId ? job : undefined;
  }

  // Starts the oldest waiting job if nothing runs and a start is left in the
  // rolling day. A start counts from here on, whatever the job comes to. With a
  // pilot, only that pilot's job is started.
  claim(now: number, pilot?: string): Claimed {
    return this.atomic<Claimed>(() => {
      const next = this.db
        .prepare(`SELECT ${COLUMNS} FROM build_jobs WHERE state = 'queued' AND (? IS NULL OR id = (SELECT job_id FROM build_pilots WHERE pilot = ?)) ORDER BY created_at, rowid LIMIT 1`)
        .get(pilot ?? null, pilot ?? null);
      if (!next) return { kind: "none" };
      if (this.db.prepare("SELECT 1 FROM build_jobs WHERE state = 'running'").get()) return { kind: "busy" };
      const starts = this.db
        .prepare("SELECT started_at FROM build_jobs WHERE started_at > ? ORDER BY started_at")
        .all(now - BUILD_LIMITS.dayMs)
        .map((row) => Number(row.started_at));
      if (starts.length >= BUILD_LIMITS.startsPerDay) {
        // The start that frees a place is the one that put the count at its limit.
        const frees = starts[starts.length - BUILD_LIMITS.startsPerDay]!;
        return { kind: "limit", at: frees + BUILD_LIMITS.dayMs };
      }
      this.db.prepare("UPDATE build_jobs SET state = 'running', started_at = ? WHERE id = ?").run(now, String(next.id));
      return { kind: "job", job: this.read(String(next.id))! };
    });
  }

  // When the next start is possible, for a waiting job's status.
  nextStart(now: number): number {
    const starts = this.db
      .prepare("SELECT started_at FROM build_jobs WHERE started_at > ? ORDER BY started_at")
      .all(now - BUILD_LIMITS.dayMs)
      .map((row) => Number(row.started_at));
    return starts.length < BUILD_LIMITS.startsPerDay ? now : starts[starts.length - BUILD_LIMITS.startsPerDay]! + BUILD_LIMITS.dayMs;
  }

  // Takes one of the job's launcher calls, only while it is running. False when
  // the calls are used or the job was cancelled, and then no call is made.
  takeCall(id: string, limit: number = BUILD_LIMITS.calls): boolean {
    return (
      this.db
        .prepare("UPDATE build_jobs SET calls = calls + 1 WHERE id = ? AND state = 'running' AND calls < ?")
        .run(id, limit).changes === 1
    );
  }

  // A pilot's job ends with its pilot: one still waiting or cut off is closed, so
  // that turning the route on later can never start it. `current` is the pilot whose
  // ticket this process holds, whose job the route itself looks after.
  endPilots(current: string | undefined, now: number): void {
    this.db
      .prepare(
        "UPDATE build_jobs SET state = 'stopped', reason = 'its pilot ended; not run again', finished_at = ?, ask = '', ask_hash = '' WHERE state IN ('queued','running') AND id IN (SELECT job_id FROM build_pilots WHERE pilot <> ?)",
      )
      .run(now, current ?? "");
  }

  // Only a running job ends this way: a cancelled one stays cancelled.
  // The owner's words are not kept past the end of the job: only what a
  // redelivery and the start limit need stays.
  finish(id: string, state: Exclude<JobState, "queued" | "running">, reason: string, now: number, kept?: { digest: string; base: string }): boolean {
    return (
      this.db
        .prepare("UPDATE build_jobs SET state = ?, reason = ?, finished_at = ?, digest = ?, base = ?, ask = '', ask_hash = '' WHERE id = ? AND state = 'running'")
        .run(state, reason.slice(0, 300), now, kept?.digest ?? null, kept?.base ?? null, id).changes === 1
    );
  }

  cancel(id: string, ownerId: number, now: number): { kind: "cancelled"; wasRunning: boolean } | { kind: "finished"; job: Job } | { kind: "unknown" } {
    return this.atomic(() => {
      const job = this.get(id, ownerId);
      if (!job) return { kind: "unknown" } as const;
      if (job.state !== "queued" && job.state !== "running") return { kind: "finished", job } as const;
      this.db.prepare("UPDATE build_jobs SET state = 'cancelled', reason = 'cancelled by the owner', finished_at = ?, ask = '', ask_hash = '' WHERE id = ?").run(now, id);
      return { kind: "cancelled", wasRunning: job.state === "running" } as const;
    });
  }

  // A job running when the service stopped has an unknown result, and a paid
  // run is never started again to find out.
  interrupted(now: number): Job[] {
    return this.atomic(() => {
      const rows = this.db.prepare(`SELECT ${COLUMNS} FROM build_jobs WHERE state = 'running'`).all().map(toJob);
      this.db
        .prepare("UPDATE build_jobs SET state = 'stopped', reason = 'interrupted by a restart; not run again', finished_at = ?, ask = '', ask_hash = '' WHERE state = 'running'")
        .run(now);
      return rows;
    });
  }

  // Forgets jobs that ended before the keeping time, and says which, so their
  // private patches are removed too. The start limit looks back one day only.
  purge(now: number): string[] {
    return this.atomic(() => {
      const ids = this.db
        .prepare("SELECT id FROM build_jobs WHERE state NOT IN ('queued','running') AND finished_at < ?")
        .all(now - BUILD_LIMITS.patchKeepMs)
        .map((row) => String(row.id));
      for (const id of ids) {
        this.db.prepare("DELETE FROM build_updates WHERE job_id = ?").run(id);
        this.db.prepare("DELETE FROM build_publications WHERE job_id = ?").run(id);
        this.db.prepare("DELETE FROM build_previews WHERE job_id = ?").run(id);
        this.db.prepare("DELETE FROM build_pilot_steps WHERE pilot IN (SELECT pilot FROM build_pilots WHERE job_id = ?)").run(id);
        this.db.prepare("DELETE FROM build_pilots WHERE job_id = ?").run(id);
        this.db.prepare("DELETE FROM build_jobs WHERE id = ?").run(id);
      }
      return ids;
    });
  }

  // Takes the one place to publish a job's patch. A draft that exists is not made
  // again; one being sent now is not sent twice; a refused or unknown try may be asked again,
  // since the publisher reads GitHub before it writes.
  beginPublish(id: string, now: number): { kind: "begin" } | { kind: "published"; url: string } | { kind: "busy" } {
    return this.atomic(() => {
      const row = this.db.prepare("SELECT state, url, updated_at FROM build_publications WHERE job_id = ?").get(id);
      if (row && row.state === "published") return { kind: "published", url: String(row.url) } as const;
      if (row && row.state === "sending" && now - Number(row.updated_at) < PUBLISH_BUSY_MS) return { kind: "busy" } as const;
      this.db
        .prepare("INSERT INTO build_publications (job_id, state, updated_at) VALUES (?, 'sending', ?) ON CONFLICT(job_id) DO UPDATE SET state = 'sending', reason = '', updated_at = excluded.updated_at")
        .run(id, now);
      return { kind: "begin" } as const;
    });
  }

  // Saved only after the last message of the preview was sent.
  recordPreview(id: string, digest: string, messageId: number, now: number): void {
    this.db
      .prepare("INSERT INTO build_previews (job_id, digest, message_id, shown_at) VALUES (?, ?, ?, ?) ON CONFLICT(job_id) DO UPDATE SET digest = excluded.digest, message_id = excluded.message_id, shown_at = excluded.shown_at")
      .run(id, digest, messageId, now);
  }

  // Only a message sent after the preview's last one confirms it: an earlier one was written before the owner could have read it.
  previewed(id: string, digest: string, after: number): boolean {
    return this.db.prepare("SELECT 1 FROM build_previews WHERE job_id = ? AND digest = ? AND message_id < ?").get(id, digest, after) !== undefined;
  }

  // A branch seen public stays on record, as last seen, when a later try established nothing about it.
  endPublish(id: string, state: "published" | "branch" | "refused" | "unknown", detail: { url?: string; reason?: string }, now: number): void {
    const before = this.publication(id);
    // The row is "sending" by now, but its address is only ever set for a public branch or a draft.
    const held = before && before.url && state !== "published" && !detail.url;
    this.db
      .prepare("UPDATE build_publications SET state = ?, url = ?, reason = ?, updated_at = ? WHERE job_id = ?")
      .run(held ? "last-seen" : state, detail.url ?? (held ? before.url : ""), (detail.reason ?? "").slice(0, 300), now, id);
  }

  publication(id: string): { state: string; url: string; reason: string; updatedAt: number } | undefined {
    const row = this.db.prepare("SELECT state, url, reason, updated_at FROM build_publications WHERE job_id = ?").get(id);
    return row ? { state: String(row.state), url: String(row.url), reason: String(row.reason), updatedAt: Number(row.updated_at) } : undefined;
  }

  // The jobs whose checked patch should be on disk.
  patches(): Set<string> {
    return new Set(this.db.prepare("SELECT id FROM build_jobs WHERE digest IS NOT NULL").all().map((row) => String(row.id)));
  }
}
