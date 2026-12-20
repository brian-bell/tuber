import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { ClefError, modelIds, RateLimitError, type Input } from "./clef.js";
import { type experiment2, prompts, schema, type TimedAnswers } from "./clef2.js";

const interval = Math.ceil(60_000 / 180);
const backoff = [15_000, 30_000, 60_000];

function retryDelay(header: string | null): number {
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const deadline = Date.parse(header);
  return Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : 0;
}

// One clock across development, holdout and all retries. Only the successful
// attempt contributes to the latency distribution, including after a restart.
export function jevSession(request: ReturnType<typeof experiment2>, file = "jev2-checkpoint.sqlite",
  clock = { now: () => performance.now(), wait: (ms: number) => sleep(ms), log: (message: string) => console.error(message) }) {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS predictions (id TEXT PRIMARY KEY, answers TEXT NOT NULL, ms INTEGER NOT NULL)");
  const read = db.prepare("SELECT answers, ms FROM predictions WHERE id = ?");
  const save = db.prepare("INSERT INTO predictions (id, answers, ms) VALUES (?, ?, ?)");
  let next = 0;
  const stats = { resumed: 0, saved: 0, retries: 0 };

  async function predict(input: Input): Promise<TimedAnswers> {
    // Derive decisions and scores again from the validated answers. No credentials,
    // model permissions or expected labels belong in the checkpoint.
    const id = createHash("sha256").update(JSON.stringify([modelIds.jev, prompts, input])).digest("hex");
    const row = read.get(id);
    if (row) {
      try {
        const { answers } = schema.parse({ answers: JSON.parse(String(row.answers)) });
        if (typeof row.ms !== "number" || !Number.isSafeInteger(row.ms) || row.ms < 0) throw new Error();
        stats.resumed++;
        return { answers, ms: row.ms };
      } catch {
        throw new ClefError("Invalid Jev 2 checkpoint. Move the checkpoint aside before starting a new run.");
      }
    }

    for (let attempt = 0; ; attempt++) {
      const remaining = next - clock.now();
      if (remaining > 0) await clock.wait(Math.ceil(remaining));
      const start = clock.now();
      next = start + interval;
      try {
        const answers = await request(input);
        const ms = Math.round(clock.now() - start);
        save.run(id, JSON.stringify(answers), ms);
        stats.saved++;
        return { answers, ms };
      } catch (error) {
        if (!(error instanceof RateLimitError)) throw error;
        const minimum = backoff[attempt];
        const delay = Math.max(minimum ?? 0, retryDelay(error.retryAfter));
        if (minimum === undefined || delay > 300_000) {
          throw new ClefError("HTTP 429. Retry later with the same command to resume from the checkpoint.");
        }
        stats.retries++;
        clock.log(`HTTP 429. Retrying in ${Math.ceil(delay / 1000)}s (retry ${attempt + 1}/${backoff.length}).`);
        next = clock.now() + delay;
      }
    }
  }
  return { predict, stats, close: () => db.close() };
}
