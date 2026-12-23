// What the read-only reader tells about each scheduled job: what systemd says of
// its timer and service, joined with the record its last run left. It reads no
// token and no article text: the account it runs as cannot open them.
import { execFile } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { slotView } from "../briefings/slots.js";
import { JOBS, readJob, type Job, type RunRecord, type RunSummary } from "../record.js";

const run = promisify(execFile);

// A timer this far past its next run has not fired.
export const LATE_AFTER_MS = 30 * 60_000;

interface JobUnits {
  name: string;
  timer: string;
  service: string;
  // The jobs that leave a record.
  record?: Job;
  // The updater has no record: what it installed is the release the link names.
  release?: boolean;
}

export const UNITS: JobUnits[] = [
  { name: "newsletters", timer: "tuber-sweep.timer", service: "tuber-sweep.service", record: "newsletters" },
  { name: "videos", timer: "tuber-videos.timer", service: "tuber-videos.service", record: "videos" },
  { name: "repairs", timer: "tuber-repairs.timer", service: "tuber-repairs.service", record: "repairs" },
  { name: "briefings", timer: "tuber-brief.timer", service: "tuber-brief.service", record: "briefings" },
  { name: "updater", timer: "tuber-update.timer", service: "tuber-update.service", release: true },
];

if (!JOBS.every((job) => UNITS.some((units) => units.record === job))) throw new Error("a job has no units");

const PROPERTIES = [
  "Id", "LoadState", "ActiveState", "SubState", "UnitFileState", "Result", "ExecMainStatus",
  "ExecMainStartTimestamp", "ExecMainExitTimestamp", "ActiveEnterTimestamp", "ActiveEnterTimestampMonotonic", "LastTriggerUSec", "LastTriggerUSecMonotonic",
  "NextElapseUSecRealtime", "NextElapseUSecMonotonic", "TimersCalendar", "TimersMonotonic",
];

// `systemctl show UNIT`, as properties. Many may share a name, as a timer's schedules do.
export type Show = Map<string, string[]>;
export type Systemctl = (unit: string) => Promise<string>;

export const systemctl: Systemctl = async (unit) => {
  // UTC and the C locale keep the times in one form this can read.
  const { stdout } = await run("systemctl", ["show", unit, "-p", PROPERTIES.join(",")], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TZ: "UTC", LC_ALL: "C" },
    timeout: 10_000,
  });
  return stdout;
};

export function parseShow(text: string): Show {
  const show: Show = new Map();
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) show.set(line.slice(0, at), [...(show.get(line.slice(0, at)) ?? []), line.slice(at + 1)]);
  }
  return show;
}

const one = (show: Show, name: string) => show.get(name)?.[0] || undefined;

// "Thu 2026-12-17 08:35:27 UTC", as systemctl prints it under TZ=UTC. Empty and
// "n/a" mean it never happened.
export function parseTime(text: string | undefined): string | undefined {
  const match = text?.match(/^\w{3} (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC$/);
  return match ? new Date(`${match[1]}T${match[2]}Z`).toISOString() : undefined;
}

const SECONDS: Record<string, number> = {
  y: 31_557_600, month: 2_629_800, w: 604_800, d: 86_400, h: 3_600, min: 60, s: 1, ms: 0.001, us: 0.000001,
};

// "2w 5d 8h 11min 25.161009s", in seconds.
export function parseSpan(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(month|min|ms|us|y|w|d|h|s)(?=\s|$)/g)];
  if (parts.length === 0 || parts.map((part) => part[0]).join(" ") !== text.trim()) return undefined;
  return parts.reduce((sum, [, amount, unit]) => sum + Number(amount) * SECONDS[unit!]!, 0);
}

// "{ OnCalendar=*-*-* 12:00:00 America/New_York ; next_elapse=... }" is one schedule.
function schedules(show: Show): string[] {
  return [...(show.get("TimersCalendar") ?? []), ...(show.get("TimersMonotonic") ?? [])].flatMap((entry) => {
    const match = entry.match(/^\{ (.+?) ; next_elapse=.*\}$/);
    return match ? [match[1]!] : [];
  });
}

// A calendar timer says its next time outright. A timer set from boot or from its
// last run gives it on the monotonic clock, which is placed on the wall clock from
// a moment told on both: the last trigger, or before any trigger the time the
// timer started.
function nextRun(show: Show): string | undefined {
  const calendar = parseTime(one(show, "NextElapseUSecRealtime"));
  if (calendar) return calendar;
  const next = parseSpan(one(show, "NextElapseUSecMonotonic"));
  if (next === undefined) return undefined;
  const lastMonotonic = parseSpan(one(show, "LastTriggerUSecMonotonic"));
  const last = parseTime(one(show, "LastTriggerUSec"));
  if (last && lastMonotonic) return new Date(Math.round(Date.parse(last) + (next - lastMonotonic) * 1000)).toISOString();
  const entered = parseTime(one(show, "ActiveEnterTimestamp"));
  const enteredMonotonic = Number(one(show, "ActiveEnterTimestampMonotonic"));
  if (!entered || !(enteredMonotonic > 0)) return undefined;
  return new Date(Math.round(Date.parse(entered) + next * 1000 - enteredMonotonic / 1000)).toISOString();
}

export interface JobAnswer {
  name: string;
  schedule: string[];
  lastTrigger: string | null;
  nextRun: string | null;
  // False when systemd could not be asked about the timer or its service.
  systemd: "ok" | "unavailable";
  timer: { loaded: boolean; active: string | null; enabled: string | null };
  // ran is false for a unit that never started, whose Result is still "success".
  unit: { ran: boolean; result: string | null; exitStatus: number | null; state: string | null; lastStart: string | null; lastExit: string | null };
  // A slot that was due over 30 minutes ago with no trigger since: the first such one counts. Null when
  // what it is judged from is not known.
  late: boolean | null;
  // "none": it has not run. "unreadable": the file is there and is not whole.
  record: "ok" | "none" | "unreadable" | "not-kept";
  last: RunRecord | null;
  outcomes: RunSummary[];
  release?: { commit: string; switched: string } | null;
  // The update the last switch went back from, until a later one comes up.
  failedInstall?: { commit: string; at: string } | null;
}

export interface Sources {
  systemctl: Systemctl;
  // The times an OnCalendar expression is due from `from` on, in order, as ISO times.
  calendar: Calendar;
  statusDir: string;
  // Root's own folder, which the sweeps cannot write to: activate.sh leaves the failed-install marker here.
  installDir: string;
  liveLink: string;
  now: () => Date;
}

export type Calendar = (expression: string, from: string) => Promise<string[]>;

// Only the first slot after the base is read; the second guards a slot that falls
// on the base itself.
const SLOTS = 2;

export function parseSlots(text: string): string[] {
  return [...text.matchAll(/(?:Next elapse|Iteration #\d+): (\w{3} \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC)/g)].map((match) => parseTime(match[1])!);
}

export const calendar: Calendar = async (expression, from) => {
  const { stdout } = await run("systemd-analyze", ["calendar", `--base-time=${from.slice(0, 19).replace("T", " ")} UTC`, `--iterations=${SLOTS}`, expression], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TZ: "UTC", LC_ALL: "C" },
    timeout: 10_000,
  });
  return parseSlots(stdout);
};

export const DEFAULTS: Sources = {
  systemctl,
  calendar,
  statusDir: "/var/lib/tuber-status",
  installDir: "/var/lib/tuber-status-home",
  liveLink: "/opt/tuber/live/current",
  now: () => new Date(),
};

// The release the link points to, and when the link was switched to it.
function release(link: string): { commit: string; switched: string } | null {
  try {
    return { commit: basename(readlinkSync(link)), switched: lstatSync(link).mtime.toISOString() };
  } catch {
    return null;
  }
}

// Left by activate.sh in the reader's root-owned home, not in the status folder
// that the sweeps write to, since root writes it.
export const FAILED_INSTALL_FILE = "updater-failed.json";

function failedInstall(dir: string): { commit: string; at: string } | null {
  try {
    const value = JSON.parse(readFileSync(join(dir, FAILED_INSTALL_FILE), "utf8")) as { commit?: unknown; at?: unknown };
    return typeof value.commit === "string" && typeof value.at === "string" ? { commit: value.commit.slice(0, 40), at: value.at } : null;
  } catch {
    return null;
  }
}

async function show(source: Systemctl, unit: string): Promise<Show | undefined> {
  try {
    return parseShow(await source(unit));
  } catch {
    return undefined;
  }
}

// The earliest time the timer was due that no trigger or start has served since, or null
// when none is owed yet, or undefined when that cannot be told: no schedule, or
// the timer never started. Systemd's own next time is no help: it moves on when a
// slot is missed, or is empty when the timer is stopped. The newest slot would
// not do either, since each new slot would hide an older one still unserved.
async function firstUnserved(timer: Show, service: Show | undefined, sources: Sources, now: Date): Promise<string | null | undefined> {
  const dues: string[] = [];
  const all = schedules(timer);
  if (all.length === 0) return undefined;
  // A timer that was never started owes nothing: it is off, not late.
  const entered = parseTime(one(timer, "ActiveEnterTimestamp"));
  if (!entered) return undefined;
  // For the updater the service's own start counts as well as the timer's trigger:
  // a start by hand re-arms OnUnitActiveSec from that moment. A calendar slot is
  // served only by the timer, so for the sweeps a start by hand hides nothing.
  const starts = [
    parseTime(one(timer, "LastTriggerUSec")),
    ...(service ? [parseTime(one(service, "ExecMainStartTimestamp")), parseTime(one(service, "ActiveEnterTimestamp"))] : []),
  ].filter((time) => time !== undefined);
  const last = starts.sort().at(-1);
  const enteredMono = Number(one(timer, "ActiveEnterTimestampMonotonic"));
  const base = new Date(Math.max(Date.parse(entered), last ? Date.parse(last) : 0)).toISOString();
  for (const entry of all) {
    const [name, value] = entry.split(/=(.*)/s, 2) as [string, string];
    if (name === "OnCalendar") {
      const slot = (await sources.calendar(value, base)).find((time) => time > base);
      if (slot) dues.push(slot);
      continue;
    }
    const span = parseSpan(value);
    if (span === undefined) continue;
    if ((name === "OnUnitActiveUSec" || name === "OnUnitInactiveUSec") && last) dues.push(new Date(Date.parse(last) + span * 1000).toISOString());
    if ((name === "OnBootUSec" || name === "OnStartupUSec") && enteredMono > 0) {
      const due = new Date(Date.parse(entered) - enteredMono / 1000 + span * 1000).toISOString();
      if (!last || last < due) dues.push(due);
    }
  }
  return dues.filter((due) => Date.parse(due) <= now.getTime()).sort()[0] ?? null;
}

// Late if either judgement says so; unknown only when neither can tell.
function lateOf(timer: boolean | null, slots: boolean | null): boolean | null {
  if (timer === true || slots === true) return true;
  return timer === null && slots === null ? null : false;
}

function directoryState(dir: string): "ok" | "unreadable" {
  try {
    readdirSync(dir);
    return "ok";
  } catch {
    return "unreadable";
  }
}

export async function sweepsAnswer(sources: Sources = DEFAULTS): Promise<{ statusDirectory: "ok" | "unreadable"; jobs: JobAnswer[] }> {
  const now = sources.now();
  const jobs = await Promise.all(
    UNITS.map(async (job): Promise<JobAnswer> => {
      const [timer, service] = await Promise.all([show(sources.systemctl, job.timer), show(sources.systemctl, job.service)]);
      const asked = timer !== undefined && service !== undefined;
      const t = timer ?? new Map<string, string[]>();
      const u = service ?? new Map<string, string[]>();
      const next = nextRun(t);
      const start = parseTime(one(u, "ExecMainStartTimestamp"));
      const result = one(u, "Result");
      const status = one(u, "ExecMainStatus");
      let due: string | null | undefined;
      try {
        due = asked ? await firstUnserved(t, job.release ? u : undefined, sources, now) : undefined;
      } catch {
        due = undefined;
      }
      const lastTrigger = parseTime(one(t, "LastTriggerUSec"));
      const read = job.record ? readJob(sources.statusDir, job.record) : undefined;
      // The briefings' own slots are the schedule worth reading: the timer only polls.
      const slots = read?.state === "ok" ? read.file.last.slots : undefined;
      const view = slots && slots.length > 0 ? slotView(slots, now) : undefined;
      return {
        name: job.name,
        schedule: view ? view.schedule : schedules(t),
        lastTrigger: lastTrigger ?? null,
        nextRun: view ? view.nextRun : (next ?? null),
        systemd: asked ? "ok" : "unavailable",
        timer: {
          loaded: one(t, "LoadState") === "loaded",
          active: one(t, "ActiveState") ?? null,
          enabled: one(t, "UnitFileState") ?? null,
        },
        unit: {
          ran: start !== undefined,
          // A unit that never started reports success, which says nothing.
          result: start === undefined && result === "success" ? null : (result ?? null),
          exitStatus: start === undefined || status === undefined ? null : Number(status),
          state: one(u, "ActiveState") ? `${one(u, "ActiveState")} (${one(u, "SubState")})` : null,
          lastStart: start ?? null,
          lastExit: parseTime(one(u, "ExecMainExitTimestamp")) ?? null,
        },
        late: lateOf(
          due === undefined ? null : due === null ? false : now.getTime() - Date.parse(due) > LATE_AFTER_MS,
          view?.late ?? null,
        ),
        record: read ? read.state : "not-kept",
        last: read?.state === "ok" ? read.file.last : null,
        outcomes: read?.state === "ok" ? read.file.outcomes : [],
        ...(job.release ? { release: release(sources.liveLink), failedInstall: failedInstall(sources.installDir) } : {}),
      };
    }),
  );
  return { statusDirectory: directoryState(sources.statusDir), jobs };
}
