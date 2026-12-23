import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { FAILED_INSTALL_FILE, parseSlots, parseSpan, parseTime, sweepsAnswer, type Sources } from "../src/observe/answer.js";
import { buildServer } from "../src/observe/server.js";
import { recordRun } from "../src/record.js";
import { fixture } from "./sources.js";

// Intent: the approved plan for tuber's status panel, part 1: a stdio server
// with one read-only tool, sweeps, whose answer per job gives its schedule, last
// trigger, next run, unit result and exit status from `systemctl show`, whether
// it is late (the timer missed its time by over 30 minutes), its last record and
// its last 10 outcomes, and for the updater the release the live link names and
// when it switched. The review of this change settled that lateness is judged
// from the slot that was due and the trigger since, so a timer that moved on or
// stopped is still late, that unknown stays unknown, that an unstarted unit is
// not a success, and that a failed install stays visible. The fixtures are
// `systemctl show` and `systemd-analyze calendar` taken on skynet9 under TZ=UTC:
// the updater's from the installed units, the calendar timer's from a transient
// timer made with the sweep timer's OnCalendar, since the sweep units were not
// installed there yet.

const shown = (name: string) => fixture(`systemctl/${name}.show`);
const FILES: Record<string, string> = {
  "tuber-update.timer": "update-timer",
  "tuber-update.service": "update-service",
  "tuber-sweep.timer": "calendar-timer",
  "tuber-sweep.service": "calendar-service",
  "tuber-videos.timer": "calendar-timer",
  "tuber-videos.service": "calendar-service",
  "tuber-repairs.timer": "calendar-timer",
  "tuber-repairs.service": "calendar-service",
  "tuber-brief.timer": "calendar-timer",
  "tuber-brief.service": "calendar-service",
};

// Four slots a day, as the sweep timer's expression gives them, in UTC.
const SLOTS = ["2026-12-16T18:00:00.000Z", "2026-12-17T00:00:00.000Z", "2026-12-17T06:00:00.000Z", "2026-12-17T12:00:00.000Z", "2026-12-17T18:00:00.000Z"];

function sources(dir: string, at: string, edit: (unit: string, text: string) => string = (_, text) => text): Sources {
  return {
    systemctl: async (unit) => edit(unit, shown(FILES[unit]!)),
    calendar: async (_, from) => SLOTS.filter((slot) => slot >= from),
    statusDir: dir,
    installDir: join(dir, "home"),
    liveLink: join(dir, "live", "current"),
    now: () => new Date(at),
  };
}

function folder(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "tuber-observe-"));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "live"));
  mkdirSync(join(dir, "home"));
  symlinkSync("/opt/tuber/releases/0cf5d7da175dbac1120cd3fb611cc93a3bb0c331", join(dir, "live", "current"));
  return dir;
}

const job = async (dir: string, name: string, at: string, edit?: Parameters<typeof sources>[2]) =>
  (await sweepsAnswer(sources(dir, at, edit))).jobs.find((j) => j.name === name)!;
const without = (property: string) => (unit: string, text: string) =>
  unit.endsWith(".timer") ? text.split("\n").filter((line) => !line.startsWith(`${property}=`)).join("\n") : text;

test("systemctl's times, spans and calendar slots are read in the form it prints under UTC", () => {
  assert.equal(parseTime("Thu 2026-12-17 08:35:27 UTC"), "2026-12-17T08:35:27.000Z");
  assert.equal(parseTime(""), undefined);
  assert.equal(parseTime("n/a"), undefined);
  assert.equal(parseSpan("2w 5d 8h 11min 25.161009s"), 2 * 604800 + 5 * 86400 + 8 * 3600 + 11 * 60 + 25.161009);
  assert.equal(parseSpan("5min"), 300);
  assert.equal(parseSpan("0"), undefined);
  assert.deepEqual(parseSlots(fixture("systemctl/analyze-calendar.txt")).slice(0, 4), [
    "2026-12-14T06:00:00.000Z",
    "2026-12-14T12:00:00.000Z",
    "2026-12-14T18:00:00.000Z",
    "2026-12-15T00:00:00.000Z",
  ]);
});

test("the updater is answered from systemd, with the release its link names and when it switched", async (t) => {
  const dir = folder(t);
  const updater = await job(dir, "updater", "2026-12-17T08:58:00.000Z");

  assert.deepEqual(updater.schedule, ["OnUnitActiveUSec=5min", "OnBootUSec=2min"]);
  assert.equal(updater.lastTrigger, "2026-12-17T08:55:36.000Z");
  // The last trigger and the monotonic readings place the next run: 5 minutes on.
  assert.equal(updater.nextRun, "2026-12-17T09:00:36.010Z");
  assert.deepEqual(updater.unit, {
    ran: true,
    result: "success",
    exitStatus: 0,
    state: "inactive (dead)",
    lastStart: "2026-12-17T08:55:36.000Z",
    lastExit: "2026-12-17T08:55:36.000Z",
  });
  assert.equal(updater.systemd, "ok");
  assert.equal(updater.late, false);
  assert.equal(updater.release!.commit, "0cf5d7da175dbac1120cd3fb611cc93a3bb0c331");
  assert.match(updater.release!.switched, /^\d{4}-\d\d-\d\dT/);
  assert.equal(updater.failedInstall, null);
  assert.equal(updater.record, "not-kept");
});

test("a calendar timer is late once a slot was due over 30 minutes ago with no trigger since", async (t) => {
  const dir = folder(t);
  const early = await job(dir, "newsletters", "2026-12-17T12:29:00.000Z");
  assert.equal(early.nextRun, "2026-12-17T12:00:00.000Z");
  assert.deepEqual(early.schedule, ["OnCalendar=*-*-* 01,07,13,19:00:00 America/New_York"]);
  assert.equal(early.late, false);
  assert.equal((await job(dir, "newsletters", "2026-12-17T12:31:00.000Z")).late, true);
  // Nothing has been due since the timer started at 08:57.
  assert.equal((await job(dir, "newsletters", "2026-12-17T09:30:00.000Z")).late, false);
  // A timer setup left off, which never started, is off and not late.
  const never = (unit: string, text: string) => text.split("\n").filter((line) => !line.startsWith("ActiveEnterTimestamp")).join("\n");
  assert.equal((await job(dir, "newsletters", "2026-12-17T12:45:00.000Z", never)).late, null);
  const fired = (_: string, text: string) => text.replace("LastTriggerUSec=\n", "LastTriggerUSec=Thu 2026-12-17 12:00:01 UTC\n");
  assert.equal((await job(dir, "newsletters", "2026-12-17T13:30:00.000Z", fired)).late, false);
});

test("a timer that moved on past a missed slot, or was stopped, is still late", async (t) => {
  const dir = folder(t);
  // Systemd looks ahead once a slot is missed: its next time is in the future.
  const movedOn = (_: string, text: string) => text.replace(/NextElapseUSecRealtime=.*/, "NextElapseUSecRealtime=Thu 2026-12-17 18:00:00 UTC");
  const rolled = await job(dir, "newsletters", "2026-12-17T12:45:00.000Z", movedOn);
  assert.equal(rolled.nextRun, "2026-12-17T18:00:00.000Z");
  assert.equal(rolled.late, true);

  const stopped = (unit: string, text: string) =>
    unit.endsWith(".timer")
      ? text.replace("ActiveState=active", "ActiveState=inactive").replace("SubState=waiting", "SubState=dead").replace(/NextElapseUSecRealtime=.*/, "NextElapseUSecRealtime=")
      : text;
  const dead = await job(dir, "videos", "2026-12-17T12:45:00.000Z", stopped);
  assert.equal(dead.nextRun, null);
  assert.equal(dead.timer.active, "inactive");
  assert.equal(dead.late, true);
});

test("a newer slot does not hide an older one that was missed", async (t) => {
  const dir = folder(t);
  // Last fired for the 00:00 slot; the 06:00 slot was never served and the 12:00 one just came due.
  const running = (text: string) => text.replace(/ActiveEnterTimestamp=.*/, "ActiveEnterTimestamp=Wed 2026-12-16 20:00:00 UTC");
  const fired = (_: string, text: string) => running(text).replace("LastTriggerUSec=\n", "LastTriggerUSec=Thu 2026-12-17 00:00:02 UTC\n");
  assert.equal((await job(dir, "newsletters", "2026-12-17T12:10:00.000Z", fired)).late, true);
  // Served since 06:00, then only the 12:00 slot is owed and it is under 30 minutes old.
  const served = (_: string, text: string) => running(text).replace("LastTriggerUSec=\n", "LastTriggerUSec=Thu 2026-12-17 06:00:02 UTC\n");
  assert.equal((await job(dir, "newsletters", "2026-12-17T12:10:00.000Z", served)).late, false);
  assert.equal((await job(dir, "newsletters", "2026-12-17T12:40:00.000Z", served)).late, true);
});

test("the updater's first run after boot is its next run while it has never triggered", async (t) => {
  const dir = folder(t);
  const fresh = (unit: string, text: string) =>
    without("LastTriggerUSec")(unit, text).replace(/NextElapseUSecMonotonic=.*/, "NextElapseUSecMonotonic=2min");
  assert.equal((await job(dir, "updater", "2026-11-28T00:20:00.000Z", fresh)).nextRun, "2026-11-28T00:31:01.940Z");
});

test("the updater is late when its last trigger is over 35 minutes old, or its first deadline after boot passed", async (t) => {
  const dir = folder(t);
  assert.equal((await job(dir, "updater", "2026-12-17T09:30:00.000Z")).late, false);
  assert.equal((await job(dir, "updater", "2026-12-17T09:32:00.000Z")).late, true);

  // Booted 2026-11-28 about 00:29 UTC, with no trigger yet: due 2 minutes on.
  const fresh = (unit: string, text: string) =>
    without("LastTriggerUSec")(unit, text).replace(/ExecMainStartTimestamp=.*/, "ExecMainStartTimestamp=");
  assert.equal((await job(dir, "updater", "2026-11-28T00:55:00.000Z", fresh)).late, false);
  assert.equal((await job(dir, "updater", "2026-11-28T01:05:00.000Z", fresh)).late, true);
});

test("the updater's deadline counts from the service's own start, which a start by hand moves", async (t) => {
  const dir = folder(t);
  // The timer last fired at 08:55:36, but the service was started again at 09:30.
  const byHand = (unit: string, text: string) =>
    unit.endsWith(".service") ? text.replace("ExecMainStartTimestamp=Thu 2026-12-17 08:55:36 UTC", "ExecMainStartTimestamp=Thu 2026-12-17 09:30:00 UTC") : text;
  assert.equal((await job(dir, "updater", "2026-12-17T09:50:00.000Z")).late, true);
  assert.equal((await job(dir, "updater", "2026-12-17T09:50:00.000Z", byHand)).late, false);
  assert.equal((await job(dir, "updater", "2026-12-17T10:10:00.000Z", byHand)).late, true);
});

test("a start of a sweep's service by hand does not hide a calendar slot the timer missed", async (t) => {
  const dir = folder(t);
  const byHand = (unit: string, text: string) =>
    unit.endsWith(".service") ? text.replace(/ExecMainStartTimestamp=.*/, "ExecMainStartTimestamp=Thu 2026-12-17 12:20:00 UTC") : text;
  assert.equal((await job(dir, "newsletters", "2026-12-17T12:45:00.000Z", byHand)).late, true);
  assert.equal((await job(dir, "videos", "2026-12-17T12:45:00.000Z", byHand)).late, true);
});

test("what cannot be learned stays unknown, never late or on time", async (t) => {
  const dir = folder(t);
  const broken = { ...sources(dir, "2026-12-17T12:45:00.000Z"), calendar: async () => { throw new Error("systemd-analyze is missing"); } };
  const { jobs } = await sweepsAnswer(broken);
  const newsletters = jobs.find((j) => j.name === "newsletters")!;
  assert.equal(newsletters.systemd, "ok");
  assert.equal(newsletters.late, null);

  const gone = await sweepsAnswer({
    ...sources(dir, "2026-12-17T08:38:00.000Z"),
    systemctl: async () => {
      throw new Error("systemctl is missing");
    },
  });
  assert.equal(gone.jobs.length, 5);
  for (const j of gone.jobs) {
    assert.deepEqual([j.systemd, j.nextRun, j.late, j.lastTrigger, j.timer.loaded, j.unit.result], ["unavailable", null, null, null, false, null]);
  }
});

test("a unit that never started is not reported as a success, and one that failed shows its result and exit status", async (t) => {
  const dir = folder(t);
  const idle = await job(dir, "newsletters", "2026-12-17T09:00:00.000Z");
  assert.deepEqual([idle.unit.ran, idle.unit.result, idle.unit.exitStatus], [false, null, null]);

  const failed = (unit: string, text: string) =>
    unit === "tuber-videos.service"
      ? text
          .replace("Result=success", "Result=exit-code")
          .replace("ExecMainStatus=0", "ExecMainStatus=1")
          .replace("ExecMainStartTimestamp=", "ExecMainStartTimestamp=Thu 2026-12-17 08:00:00 UTC")
      : text;
  const videos = await job(dir, "videos", "2026-12-17T09:00:00.000Z", failed);
  assert.deepEqual([videos.unit.ran, videos.unit.result, videos.unit.exitStatus], [true, "exit-code", 1]);
});

test("each swept job carries its last record and last outcomes, and says whether its file is whole, absent or damaged", async (t) => {
  const dir = folder(t);
  await recordRun(dir, "videos", async () => ({ lines: ["a line"], counts: { imported: 1 }, status: ["Imported: [A](https://example.com)"] }), () => new Date("2026-12-17T17:00:00.000Z"));
  writeFileSync(join(dir, "newsletters.json"), '{"last":');
  const { jobs } = await sweepsAnswer(sources(dir, "2026-12-17T17:05:00.000Z"));
  const [newsletters, videos] = jobs;
  assert.deepEqual([videos!.record, videos!.last!.outcome, videos!.last!.counts, videos!.outcomes.map((o) => o.outcome)], ["ok", "changed", { imported: 1 }, ["changed"]]);
  assert.deepEqual([newsletters!.record, newsletters!.last], ["unreadable", null]);

  rmSync(join(dir, "newsletters.json"));
  assert.equal((await job(dir, "newsletters", "2026-12-17T17:05:00.000Z")).record, "none");
});

test("the answer shows the failed-install marker found in the root-owned folder, and none when it is gone", async (t) => {
  const dir = folder(t);
  assert.equal((await job(dir, "updater", "2026-12-17T09:00:00.000Z")).failedInstall, null);
  writeFileSync(join(dir, "home", FAILED_INSTALL_FILE), JSON.stringify({ commit: "abc123", at: "2026-12-17T08:50:00Z" }));
  assert.deepEqual((await job(dir, "updater", "2026-12-17T09:00:00.000Z")).failedInstall, { commit: "abc123", at: "2026-12-17T08:50:00Z" });
});

test("the server offers one tool, which is read-only, and answers with the three jobs from the sources it is given", async (t) => {
  const dir = folder(t);
  const server = buildServer(sources(dir, "2026-12-17T09:00:00.000Z"));
  const client = new Client({ name: "test", version: "1.0.0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  t.after(() => client.close());

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint]), [["sweeps", true]]);
  const answer = await client.callTool({ name: "sweeps", arguments: {} });
  const text = (answer.content as { type: string; text: string }[])[0]!.text;
  const parsed = JSON.parse(text) as { statusDirectory: string; jobs: { name: string }[] };
  assert.equal(parsed.statusDirectory, "ok");
  assert.deepEqual(parsed.jobs.map((j) => j.name), ["newsletters", "videos", "repairs", "briefings", "updater"]);
});

// Intent: the approved plan for tuber's scheduled technical briefings, part 1:
// "the record carries per-briefing slots, so the reader answers schedule,
// nextRun and late (30 min past an unsent slot)", and the reader lists four jobs.
test("the briefings job is answered from its slots: their schedule, the next one, and late 30 minutes after an unsent slot", async (t) => {
  const dir = folder(t);
  const slots = [
    { name: "rust", days: [3], time: "07:00", lastSent: "2026-12-16T12:01:00.000Z" },
    { name: "claude-code", days: [4], time: "07:00", lastSent: "2026-12-10T12:01:00.000Z" },
  ];
  await recordRun(dir, "briefings", async () => ({ lines: ["Sent"], counts: { sent: 1 }, status: ["Sent"], slots }), () => new Date("2026-12-16T12:02:00.000Z"));
  const read = (at: string) => job(dir, "briefings", at);

  // Thursday 7:25 AM: Claude Code's slot was due at 7:00 and is not yet 30 minutes old.
  const early = await read("2026-12-17T12:25:00.000Z");
  assert.deepEqual(early.schedule, ["rust Wed 07:00 America/New_York", "claude-code Thu 07:00 America/New_York"]);
  assert.equal(early.nextRun, "2026-12-23T12:00:00.000Z");
  assert.equal(early.record, "ok");
  const slotLate = async (at: string) => {
    const answer = await read(at);
    return answer.late;
  };
  // 7:31 AM: over 30 minutes with nothing sent since the slot opened.
  assert.equal(await slotLate("2026-12-17T12:31:00.000Z"), true);

  // Sent for that slot, so the same moment is on time as far as the slots go.
  const served = slots.map((slot) => (slot.name === "claude-code" ? { ...slot, lastSent: "2026-12-17T12:02:00.000Z" } : slot));
  await recordRun(dir, "briefings", async () => ({ lines: ["Sent"], counts: { sent: 1 }, status: ["Sent"], slots: served }), () => new Date("2026-12-17T12:03:00.000Z"));
  const after = await read("2026-12-17T12:31:00.000Z");
  assert.equal(after.record, "ok");
  assert.deepEqual(after.last?.slots, served);
  // The timer fixture is a six-hourly one, so only the slots' own judgement is asked here.
  const { slotView } = await import("../src/briefings/slots.js");
  assert.equal(slotView(served, new Date("2026-12-17T12:31:00.000Z")).late, false);
  // Never sent: nothing can be said, since the slot may predate the install.
  assert.equal(slotView([{ name: "x", days: [4], time: "07:00", lastSent: null }], new Date("2026-12-17T14:00:00.000Z")).late, null);
});
