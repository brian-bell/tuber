import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { registerSecret } from "../src/log.js";
import { diagnostic, outcomeOf, readJob, recordRun, type SweepResult } from "../src/record.js";

// Intent: the approved plan for tuber's status panel, part 1: "each sweep run
// writes one record per job: start, finish, outcome (changed, quiet, partial,
// failed), counts by kind, up to 20 of the lines the chat gets, and any error
// passed through redact. Each job keeps its last run whole and the outcomes of
// its last 10 runs, written whole and renamed into place". And the rule: no
// token, key or article text in a record. The review of this change settled that
// the lines are made for status, one file holds a job whole, runs that left items
// are partial, and a failed run keeps what finished before it.

const folder = (t: { after: (fn: () => void) => void }) => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-record-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
};
const clock = (...times: string[]) => () => new Date(times.shift()!);
const result = (status: string[], counts: Record<string, number> = {}, lines = status): SweepResult => ({ lines, counts, status });
const last = (dir: string, job: "newsletters" | "videos") => {
  const read = readJob(dir, job);
  assert.equal(read.state, "ok");
  return (read as { file: NonNullable<ReturnType<typeof readJobFile>> }).file;
};
const readJobFile = (dir: string, job: "newsletters" | "videos") => {
  const read = readJob(dir, job);
  return read.state === "ok" ? read.file : undefined;
};

test("an outcome follows what was left: partial over changed over quiet", () => {
  assert.equal(outcomeOf(result([])), "quiet");
  assert.equal(outcomeOf(result(["a line"], { staged: 1 })), "changed");
  assert.equal(outcomeOf(result([], { exists: 1 }, [])), "changed");
  assert.equal(outcomeOf(result(["a line"], { staged: 1, problem: 1 })), "partial");
  // Items left behind are partial whether or not the chat spoke of them again.
  for (const kind of ["problem", "temporary-failure", "not-removed", "cut-off", "empty", "truncated", "no-transcript"]) {
    assert.equal(outcomeOf(result(["a line"], { [kind]: 1 })), "partial", kind);
    assert.equal(outcomeOf({ lines: [], counts: { [kind]: 2 } }), "partial", `${kind}, unannounced`);
  }
});

test("a run's record keeps its times, outcome, counts and status lines in one file with its history", async (t) => {
  const dir = folder(t);
  await recordRun(
    dir,
    "videos",
    async () => result(["Imported and removed from the playlist: [A video](https://www.youtube.com/watch?v=abc)"], { imported: 1 }, ["chat words"]),
    clock("2026-12-17T17:00:00.000Z", "2026-12-17T17:02:30.000Z"),
  );
  assert.deepEqual(last(dir, "videos"), {
    last: {
      job: "videos",
      started: "2026-12-17T17:00:00.000Z",
      finished: "2026-12-17T17:02:30.000Z",
      outcome: "changed",
      counts: { imported: 1 },
      lines: ["Imported and removed from the playlist: [A video](https://www.youtube.com/watch?v=abc)"],
    },
    outcomes: [{ started: "2026-12-17T17:00:00.000Z", finished: "2026-12-17T17:02:30.000Z", outcome: "changed" }],
  });
  assert.equal(readJob(dir, "newsletters").state, "none");
});

test("a record keeps 20 lines, and a key in a line or an error is redacted and the error bounded", async (t) => {
  const dir = folder(t);
  registerSecret("rl_s3cretvalue");
  const lines = Array.from({ length: 25 }, (_, i) => `line ${i} rl_s3cretvalue`);
  await recordRun(dir, "newsletters", async () => result(lines, { staged: 25 }));
  assert.equal(last(dir, "newsletters").last.lines.length, 20);
  assert.equal(last(dir, "newsletters").last.lines[19], "line 19 [redacted]");

  await assert.rejects(
    recordRun(dir, "newsletters", async () => {
      throw new Error(`bad token rl_s3cretvalue at https://example.com/x?key=1\n${"x".repeat(400)}`);
    }),
    /bad token/,
  );
  const failed = last(dir, "newsletters").last;
  assert.equal(failed.outcome, "failed");
  assert.match(failed.error!, /^bad token \[redacted\] at x+$/);
  assert.ok(failed.error!.length <= 100);
  for (const name of readdirSync(dir)) assert.doesNotMatch(readFileSync(join(dir, name), "utf8"), /rl_s3cretvalue/);
});

test("a diagnostic drops addresses and line breaks and is cut to 100 characters", () => {
  assert.equal(diagnostic("HTTP Error 429 from https://www.youtube.com/watch?v=abc\nTry later"), "HTTP Error 429 from Try later");
  assert.equal(diagnostic("y".repeat(300)).length, 100);
});

test("a run that fails keeps the counts and lines of the items finished before it", async (t) => {
  const dir = folder(t);
  await assert.rejects(
    recordRun(dir, "newsletters", async (tally) => {
      tally.add("staged", "Staged: [One](https://readinglite.ai/inbox/in_1)");
      tally.add("cut-off", "Stops at a paywall, left in the Gmail inbox: \"Two\" from Ada");
      throw new Error("bad or missing token");
    }),
    /bad or missing token/,
  );
  const { last: failed } = last(dir, "newsletters");
  assert.equal(failed.outcome, "failed");
  assert.deepEqual(failed.counts, { staged: 1, "cut-off": 1 });
  assert.equal(failed.lines.length, 2);
  assert.equal(failed.error, "bad or missing token");
});

test("the last 10 outcomes are kept, newest first, beside the last run whole", async (t) => {
  const dir = folder(t);
  for (let i = 0; i < 12; i++) {
    const day = String(i + 1).padStart(2, "0");
    await recordRun(dir, "newsletters", async () => result(i % 2 ? ["x"] : []), clock(`2026-12-${day}T01:00:00.000Z`, `2026-12-${day}T01:01:00.000Z`));
  }
  const { outcomes, last: run } = last(dir, "newsletters");
  assert.equal(outcomes.length, 10);
  assert.deepEqual(outcomes[0], { started: "2026-12-12T01:00:00.000Z", finished: "2026-12-12T01:01:00.000Z", outcome: "changed" });
  assert.equal(outcomes[9]!.started, "2026-12-03T01:00:00.000Z");
  assert.equal(run.started, "2026-12-12T01:00:00.000Z");
});

test("runs that overlap lose no outcome, and a lock left by a dead writer does not stop the next", async (t) => {
  const dir = folder(t);
  const runs = Array.from({ length: 6 }, (_, i) => recordRun(dir, "videos", async () => result([]), clock(`2026-12-0${i + 1}T01:00:00.000Z`, `2026-12-0${i + 1}T01:01:00.000Z`)));
  await Promise.all(runs);
  assert.equal(last(dir, "videos").outcomes.length, 6);

  const lock = join(dir, "newsletters.json.lock");
  writeFileSync(lock, "");
  const old = new Date(Date.now() - 60_000);
  (await import("node:fs")).utimesSync(lock, old, old);
  await recordRun(dir, "newsletters", async () => result([]));
  assert.equal(last(dir, "newsletters").outcomes.length, 1);
});

test("a file in the folder is closed to others, open to the group, and no temporary or lock file is left", async (t) => {
  const dir = folder(t);
  const mask = process.umask(0o077);
  try {
    await recordRun(dir, "videos", async () => result([]));
  } finally {
    process.umask(mask);
  }
  assert.deepEqual(readdirSync(dir), ["videos.json"]);
  assert.equal(statSync(join(dir, "videos.json")).mode & 0o777, 0o640);
});

test("a file that is not whole reads as unreadable, not as a job that never ran", (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "videos.json"), '{"last":');
  writeFileSync(join(dir, "newsletters.json"), JSON.stringify({ last: { job: "videos" }, outcomes: [] }));
  assert.equal(readJob(dir, "videos").state, "unreadable");
  assert.equal(readJob(dir, "newsletters").state, "unreadable");
});

test("a record that cannot be written does not fail the sweep", async () => {
  const done = await recordRun("/nonexistent/tuber-status", "videos", async () => result(["a line"]));
  assert.deepEqual(done.lines, ["a line"]);
});
