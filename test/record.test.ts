import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerSecret } from "../src/log.js";
import { outcomeOf, readJob, reasonOf, recordRun, SetupFault, type SweepResult } from "../src/record.js";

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

test("a record keeps 20 lines, and a key in a line is redacted", async (t) => {
  const dir = folder(t);
  registerSecret("rl_s3cretvalue");
  const lines = Array.from({ length: 25 }, (_, i) => `line ${i} rl_s3cretvalue`);
  await recordRun(dir, "newsletters", async () => result(lines, { staged: 25 }));
  assert.equal(last(dir, "newsletters").last.lines.length, 20);
  assert.equal(last(dir, "newsletters").last.lines[19], "line 19 [redacted]");
  for (const name of readdirSync(dir)) assert.doesNotMatch(readFileSync(join(dir, name), "utf8"), /rl_s3cretvalue/);
});

test("a failed run names its cause by a fixed reason, never by the service's own words", async (t) => {
  const dir = folder(t);
  registerSecret("rl_s3cretvalue");
  await assert.rejects(
    recordRun(dir, "newsletters", async () => {
      throw new Error("Gmail said: Dear subscriber, your private invoice for rl_s3cretvalue at https://example.com/x?key=1 is attached");
    }),
    /Dear subscriber/,
  );
  const failed = last(dir, "newsletters").last;
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.error, "other");
  const written = readFileSync(join(dir, "newsletters.json"), "utf8");
  assert.doesNotMatch(written, /subscriber|invoice|rl_s3cretvalue|example\.com/);
});

test("a reason is a status code, sign-in, not set up, timeout, network or other, whatever the message says", () => {
  assert.equal(reasonOf(Object.assign(new Error("Dear reader, secret text"), { status: 429 })), "status 429");
  assert.equal(reasonOf(new Error("fetch failed: HTTP 403 for a page titled Private")), "status 403");
  assert.equal(reasonOf(new Error("The Google sign-in no longer works. Mail from Ada: hello")), "sign-in");
  assert.equal(reasonOf(new Error("read ETIMEDOUT while fetching an article")), "timeout");
  assert.equal(reasonOf(new Error("connect ECONNREFUSED 127.0.0.1:1")), "network");
  assert.equal(reasonOf(new SetupFault("TUBER_READINGLITE_TOKEN is not set")), "not set up");
  assert.equal(reasonOf(new Error("anything else, with a long article body ".repeat(20))), "other");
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
  assert.equal(failed.error, "sign-in");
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

test("a writer waits while another process holds the folder's lock, and a holder that dies frees it", async (t) => {
  const dir = folder(t);
  const record = pathToFileURL(fileURLToPath(new URL("../src/record.js", import.meta.url))).href;
  const writer = (job: string) =>
    spawn(process.execPath, ["--input-type=module", "-e", `const { recordRun } = await import(${JSON.stringify(record)}); await recordRun(${JSON.stringify(dir)}, ${JSON.stringify(job)}, async () => ({ lines: [], counts: {}, status: [] }));`], { stdio: "ignore" });
  const finished = (child: ReturnType<typeof writer>) => new Promise<number | null>((resolve) => child.on("exit", resolve));
  const holder = () =>
    new Promise<ReturnType<typeof spawn>>((resolve) => {
      const child = spawn("flock", ["-x", dir, "sh", "-c", "echo held; exec sleep 60"], { stdio: ["ignore", "pipe", "ignore"], detached: true });
      child.stdout.once("data", () => resolve(child));
    });

  const first = await holder();
  // flock runs the command as its child, so the holder is killed as a group.
  const kill = (child: ReturnType<typeof spawn>) => process.kill(-child.pid!, "SIGKILL");
  t.after(() => {
    try {
      kill(first);
    } catch {
      // Already gone.
    }
  });
  const child = writer("videos");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(existsSync(join(dir, "videos.json")), false, "the writer went ahead through a held lock");
  // Killed with no chance to clean up: the kernel frees the lock.
  kill(first);
  assert.equal(await finished(child), 0);
  assert.equal(last(dir, "videos").outcomes.length, 1);

  const second = await holder();
  kill(second);
  assert.equal(await finished(writer("newsletters")), 0);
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

test("a file with the right job name but not a whole run and history is unreadable", (t) => {
  const dir = folder(t);
  const summary = { started: "2026-12-17T17:00:00.000Z", finished: "2026-12-17T17:01:00.000Z", outcome: "quiet" };
  const whole = { last: { job: "videos", ...summary, counts: {}, lines: [] }, outcomes: [summary] };
  const file = join(dir, "videos.json");
  const reads = (value: unknown) => {
    writeFileSync(file, JSON.stringify(value));
    return readJob(dir, "videos").state;
  };
  assert.equal(reads(whole), "ok");
  assert.equal(reads({ last: { job: "videos" }, outcomes: [] }), "unreadable");
  assert.equal(reads({ ...whole, outcomes: [] }), "unreadable");
  assert.equal(reads({ ...whole, last: { ...whole.last, counts: undefined } }), "unreadable");
  assert.equal(reads({ ...whole, last: { ...whole.last, outcome: "great" } }), "unreadable");
  assert.equal(reads({ ...whole, last: { ...whole.last, lines: [1] } }), "unreadable");
  assert.equal(reads({ ...whole, outcomes: Array.from({ length: 11 }, () => summary) }), "unreadable");
  // A history whose newest outcome is not the last run's is two stories, not one.
  assert.equal(reads({ ...whole, outcomes: [{ ...summary, outcome: "failed" }] }), "unreadable");
  assert.equal(reads({ ...whole, outcomes: [{ ...summary, started: "2026-12-17T16:59:00.000Z" }] }), "unreadable");
  assert.equal(reads({ ...whole, outcomes: [{ ...summary, finished: "2026-12-17T17:02:00.000Z" }] }), "unreadable");
});

test("a long title is cut inside its link text, so the address after it stays whole", async (t) => {
  const dir = folder(t);
  const url = "https://reading.example.com/inbox/in_0123456789abcdef";
  const line = `Staged: [${"A very long title ".repeat(40)}](${url})`;
  await recordRun(dir, "videos", async () => result([line, "Staged: [Short](https://reading.example.com/inbox/in_1)"]));
  const [long, short] = last(dir, "videos").last.lines;
  assert.ok(long!.endsWith(`](${url})`), long);
  assert.ok(long!.length <= 500);
  assert.match(long!, /^Staged: \[A very long title/);
  assert.equal(short, "Staged: [Short](https://reading.example.com/inbox/in_1)");
});

test("a record that cannot be written does not fail the sweep", async () => {
  const done = await recordRun("/nonexistent/tuber-status", "videos", async () => result(["a line"]));
  assert.deepEqual(done.lines, ["a line"]);
});
