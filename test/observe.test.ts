import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseSpan, parseTime, sweepsAnswer, type Sources } from "../src/observe/answer.js";
import { recordRun } from "../src/record.js";
import { fixture } from "./sources.js";

// Intent: the approved plan for tuber's status panel, part 1: a stdio server
// with one read-only tool, sweeps, whose answer per job gives its schedule, last
// trigger, next run, unit result and exit status from `systemctl show`, whether
// it is late (the timer missed its time by over 30 minutes), its last record and
// its last 10 outcomes, and for the updater the release the live link names and
// when it switched. The fixtures are `systemctl show` taken on skynet9 under
// TZ=UTC: the updater's from the installed units, the calendar timer's from a
// transient timer made with the sweep timer's OnCalendar, since the sweep units
// were not installed there yet.

const shown = (name: string) => fixture(`systemctl/${name}.show`);
const FILES: Record<string, string> = {
  "tuber-update.timer": "update-timer",
  "tuber-update.service": "update-service",
  "tuber-sweep.timer": "calendar-timer",
  "tuber-sweep.service": "calendar-service",
  "tuber-videos.timer": "calendar-timer",
  "tuber-videos.service": "calendar-service",
};

function sources(dir: string, at: string, edit: (unit: string, text: string) => string = (_, text) => text): Sources {
  return {
    systemctl: async (unit) => edit(unit, shown(FILES[unit]!)),
    statusDir: dir,
    liveLink: join(dir, "live", "current"),
    now: () => new Date(at),
  };
}

function folder(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "tuber-observe-"));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "live"));
  symlinkSync("/opt/tuber/releases/0cf5d7da175dbac1120cd3fb611cc93a3bb0c331", join(dir, "live", "current"));
  return dir;
}

test("systemctl's times and spans are read in the form it prints under UTC", () => {
  assert.equal(parseTime("Thu 2026-12-17 08:35:27 UTC"), "2026-12-17T08:35:27.000Z");
  assert.equal(parseTime(""), undefined);
  assert.equal(parseTime("n/a"), undefined);
  assert.equal(parseSpan("2w 5d 8h 11min 25.161009s"), 2 * 604800 + 5 * 86400 + 8 * 3600 + 11 * 60 + 25.161009);
  assert.equal(parseSpan("5min"), 300);
  assert.equal(parseSpan("0"), undefined);
});

test("the updater is answered from systemd, with the release its link names and when it switched", async (t) => {
  const dir = folder(t);
  const { jobs } = await sweepsAnswer(sources(dir, "2026-12-17T08:38:00.000Z"));
  const updater = jobs.find((job) => job.name === "updater")!;

  assert.deepEqual(updater.schedule, ["OnUnitActiveUSec=5min", "OnBootUSec=2min"]);
  assert.equal(updater.lastTrigger, "2026-12-17T08:35:27.000Z");
  // The last trigger and the monotonic readings place the next run: 5 minutes on.
  assert.equal(updater.nextRun, "2026-12-17T08:40:27.022Z");
  assert.deepEqual(updater.unit, {
    result: "success",
    exitStatus: 0,
    state: "inactive (dead)",
    lastStart: "2026-12-17T08:35:28.000Z",
    lastExit: "2026-12-17T08:35:28.000Z",
  });
  assert.equal(updater.late, false);
  assert.equal(updater.release!.commit, "0cf5d7da175dbac1120cd3fb611cc93a3bb0c331");
  assert.match(updater.release!.switched, /^\d{4}-\d\d-\d\dT/);
  assert.equal(updater.last, null);
  assert.deepEqual(updater.outcomes, []);
});

test("a timer is late only once its next run is over 30 minutes past", async (t) => {
  const dir = folder(t);
  const lateAt = async (at: string) => (await sweepsAnswer(sources(dir, at))).jobs.find((job) => job.name === "newsletters")!;

  const early = await lateAt("2026-12-17T12:29:00.000Z");
  assert.equal(early.nextRun, "2026-12-17T12:00:00.000Z");
  assert.deepEqual(early.schedule, ["OnCalendar=*-*-* 01,07,13,19:00:00 America/New_York"]);
  assert.equal(early.late, false);
  assert.equal((await lateAt("2026-12-17T12:31:00.000Z")).late, true);
  assert.equal((await lateAt("2026-12-17T11:00:00.000Z")).late, false);
});

test("a unit that failed shows its result and exit status", async (t) => {
  const dir = folder(t);
  const failed = sources(dir, "2026-12-17T08:38:00.000Z", (unit, text) =>
    unit === "tuber-videos.service" ? text.replace("Result=success", "Result=exit-code").replace("ExecMainStatus=0", "ExecMainStatus=1") : text,
  );
  const { jobs } = await sweepsAnswer(failed);
  assert.deepEqual(jobs.map((job) => [job.name, job.unit.result, job.unit.exitStatus]), [
    ["newsletters", "success", 0],
    ["videos", "exit-code", 1],
    ["updater", "success", 0],
  ]);
});

test("each swept job carries its last record and last outcomes beside systemd's answer", async (t) => {
  const dir = folder(t);
  await recordRun(dir, "videos", async () => ({ lines: ["a line"], counts: { imported: 1 } }), () => new Date("2026-12-17T17:00:00.000Z"));
  const { jobs } = await sweepsAnswer(sources(dir, "2026-12-17T17:05:00.000Z"));
  const videos = jobs.find((job) => job.name === "videos")!;
  assert.equal(videos.last!.outcome, "changed");
  assert.deepEqual(videos.last!.counts, { imported: 1 });
  assert.deepEqual(videos.outcomes.map((o) => o.outcome), ["changed"]);
  assert.equal(jobs.find((job) => job.name === "newsletters")!.last, null);
});

test("units systemd does not know, or cannot be asked about, are answered with nothing rather than an error", async (t) => {
  const dir = folder(t);
  const { jobs } = await sweepsAnswer({
    ...sources(dir, "2026-12-17T08:38:00.000Z"),
    systemctl: async () => {
      throw new Error("systemctl is missing");
    },
  });
  assert.equal(jobs.length, 3);
  for (const job of jobs) {
    assert.deepEqual([job.nextRun, job.late, job.lastTrigger, job.timer.loaded, job.unit.result], [null, null, null, false, null]);
  }
});

test("the server over stdio offers one tool, which is read-only, and answers with the three jobs", async (t) => {
  const client = new Client({ name: "test", version: "1.0.0" });
  const server = fileURLToPath(new URL("../src/observe/server.js", import.meta.url));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: { PATH: process.env.PATH ?? "" } }));
  t.after(() => client.close());

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint]), [["sweeps", true]]);
  const answer = await client.callTool({ name: "sweeps", arguments: {} });
  const text = (answer.content as { type: string; text: string }[])[0]!.text;
  assert.deepEqual(JSON.parse(text).jobs.map((job: { name: string }) => job.name), ["newsletters", "videos", "updater"]);
});
