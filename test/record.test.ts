import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { registerSecret } from "../src/log.js";
import { outcomeOf, readLast, readOutcomes, recordRun, type SweepResult } from "../src/record.js";

// Intent: the approved plan for tuber's status panel, part 1: "each sweep run
// writes one record per job: start, finish, outcome (changed, quiet, partial,
// failed), counts by kind, up to 20 of the lines the chat gets, and any error
// passed through redact. Each job keeps its last run whole and the outcomes of
// its last 10 runs, written whole and renamed into place". And the rule: no
// token, key or article text in a record.

const folder = (t: { after: (fn: () => void) => void }) => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-record-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
};
const clock = (...times: string[]) => () => new Date(times.shift()!);
const result = (lines: string[], counts: Record<string, number> = {}): SweepResult => ({ lines, counts });

test("an outcome follows the counts and the lines: partial over changed over quiet", () => {
  assert.equal(outcomeOf(result([])), "quiet");
  assert.equal(outcomeOf(result(["a line"], { staged: 1 })), "changed");
  assert.equal(outcomeOf(result(["a line"], { staged: 1, problem: 1 })), "partial");
  // Trouble told before adds no line, and is still a partial run.
  assert.equal(outcomeOf(result([], { "temporary-failure": 2 })), "partial");
  assert.equal(outcomeOf(result([], { "not-removed": 1 })), "partial");
  // A paywall or a missing transcript is a result, not a fault.
  assert.equal(outcomeOf(result(["a line"], { "cut-off": 1, "no-transcript": 1 })), "changed");
});

test("a run's record keeps its times, outcome, counts and lines", (t) => {
  const dir = folder(t);
  const run = recordRun(dir, "videos", async () => result(["[A video](https://www.youtube.com/watch?v=abc)"], { imported: 1 }), clock("2026-12-17T17:00:00.000Z", "2026-12-17T17:02:30.000Z"));
  return run.then(() => {
    assert.deepEqual(readLast(dir, "videos"), {
      job: "videos",
      started: "2026-12-17T17:00:00.000Z",
      finished: "2026-12-17T17:02:30.000Z",
      outcome: "changed",
      counts: { imported: 1 },
      lines: ["[A video](https://www.youtube.com/watch?v=abc)"],
    });
    assert.equal(readLast(dir, "newsletters"), undefined);
  });
});

test("a record keeps 20 lines, and a token or key in a line or an error is redacted", async (t) => {
  const dir = folder(t);
  registerSecret("rl_s3cretvalue");
  const lines = Array.from({ length: 25 }, (_, i) => `line ${i} rl_s3cretvalue`);
  await recordRun(dir, "newsletters", async () => result(lines, { staged: 25 }));
  const kept = readLast(dir, "newsletters")!;
  assert.equal(kept.lines.length, 20);
  assert.equal(kept.lines[19], "line 19 [redacted]");

  await assert.rejects(
    recordRun(dir, "newsletters", async () => {
      throw new Error("bad token rl_s3cretvalue");
    }),
    /bad token/,
  );
  const failed = readLast(dir, "newsletters")!;
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.error, "bad token [redacted]");
  assert.deepEqual(failed.lines, []);
  for (const name of readdirSync(dir)) assert.doesNotMatch(readFileSync(join(dir, name), "utf8"), /rl_s3cretvalue/);
});

test("the last 10 outcomes are kept, newest first, and the last run whole", async (t) => {
  const dir = folder(t);
  for (let i = 0; i < 12; i++) {
    const day = String(i + 1).padStart(2, "0");
    await recordRun(dir, "newsletters", async () => result(i % 2 ? ["x"] : []), clock(`2026-12-${day}T01:00:00.000Z`, `2026-12-${day}T01:01:00.000Z`));
  }
  const outcomes = readOutcomes(dir, "newsletters");
  assert.equal(outcomes.length, 10);
  assert.deepEqual(outcomes[0], { started: "2026-12-12T01:00:00.000Z", finished: "2026-12-12T01:01:00.000Z", outcome: "changed" });
  assert.equal(outcomes[9]!.started, "2026-12-03T01:00:00.000Z");
  assert.equal(readLast(dir, "newsletters")!.started, "2026-12-12T01:00:00.000Z");
});

test("files are closed to others, open to the group, and no temporary file is left", async (t) => {
  const dir = folder(t);
  const mask = process.umask(0o077);
  try {
    await recordRun(dir, "videos", async () => result([]));
  } finally {
    process.umask(mask);
  }
  assert.deepEqual(readdirSync(dir).sort(), ["videos.last.json", "videos.outcomes.json"]);
  for (const name of readdirSync(dir)) assert.equal(statSync(join(dir, name)).mode & 0o777, 0o640);
});

test("a record that cannot be written does not fail the sweep", async () => {
  const done = await recordRun("/nonexistent/tuber-status", "videos", async () => result(["a line"]));
  assert.deepEqual(done.lines, ["a line"]);
});
