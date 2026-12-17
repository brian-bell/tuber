// What the read-only reader tells about each scheduled job: what systemd says of
// its timer and service, joined with the record its last run left. It reads no
// token and no article text: the account it runs as cannot open them.
import { execFile } from "node:child_process";
import { lstatSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import { promisify } from "node:util";
import { JOBS, readLast, readOutcomes, type Job, type RunRecord, type RunSummary } from "../record.js";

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
  { name: "updater", timer: "tuber-update.timer", service: "tuber-update.service", release: true },
];

if (!JOBS.every((job) => UNITS.some((units) => units.record === job))) throw new Error("a job has no units");

const PROPERTIES = [
  "Id", "LoadState", "ActiveState", "SubState", "UnitFileState", "Result", "ExecMainStatus",
  "ExecMainStartTimestamp", "ExecMainExitTimestamp", "LastTriggerUSec", "LastTriggerUSecMonotonic",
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
// last run gives it on the monotonic clock: it is placed from the last trigger,
// which is told on both clocks.
function nextRun(show: Show): string | undefined {
  const calendar = parseTime(one(show, "NextElapseUSecRealtime"));
  if (calendar) return calendar;
  const next = parseSpan(one(show, "NextElapseUSecMonotonic"));
  const lastMonotonic = parseSpan(one(show, "LastTriggerUSecMonotonic"));
  const last = parseTime(one(show, "LastTriggerUSec"));
  if (next === undefined || lastMonotonic === undefined || !last || lastMonotonic === 0) return undefined;
  return new Date(Math.round(Date.parse(last) + (next - lastMonotonic) * 1000)).toISOString();
}

export interface JobAnswer {
  name: string;
  schedule: string[];
  lastTrigger: string | null;
  nextRun: string | null;
  // The timer is loaded and waiting.
  timer: { loaded: boolean; active: string | null; enabled: string | null };
  unit: { result: string | null; exitStatus: number | null; state: string | null; lastStart: string | null; lastExit: string | null };
  late: boolean | null;
  last: RunRecord | null;
  outcomes: RunSummary[];
  release?: { commit: string; switched: string } | null;
}

export interface Sources {
  systemctl: Systemctl;
  statusDir: string;
  liveLink: string;
  now: () => Date;
}

export const DEFAULTS: Sources = {
  systemctl,
  statusDir: "/var/lib/tuber-status",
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

async function show(source: Systemctl, unit: string): Promise<Show> {
  try {
    return parseShow(await source(unit));
  } catch {
    return new Map();
  }
}

export async function sweepsAnswer(sources: Sources = DEFAULTS): Promise<{ jobs: JobAnswer[] }> {
  const jobs = await Promise.all(
    UNITS.map(async (units): Promise<JobAnswer> => {
      const [timer, service] = await Promise.all([show(sources.systemctl, units.timer), show(sources.systemctl, units.service)]);
      const next = nextRun(timer);
      const status = one(service, "ExecMainStatus");
      return {
        name: units.name,
        schedule: schedules(timer),
        lastTrigger: parseTime(one(timer, "LastTriggerUSec")) ?? null,
        nextRun: next ?? null,
        timer: {
          loaded: one(timer, "LoadState") === "loaded",
          active: one(timer, "ActiveState") ?? null,
          enabled: one(timer, "UnitFileState") ?? null,
        },
        unit: {
          result: one(service, "Result") ?? null,
          exitStatus: status === undefined ? null : Number(status),
          state: one(service, "ActiveState") ? `${one(service, "ActiveState")} (${one(service, "SubState")})` : null,
          lastStart: parseTime(one(service, "ExecMainStartTimestamp")) ?? null,
          lastExit: parseTime(one(service, "ExecMainExitTimestamp")) ?? null,
        },
        late: next ? sources.now().getTime() - Date.parse(next) > LATE_AFTER_MS : null,
        last: units.record ? (readLast(sources.statusDir, units.record) ?? null) : null,
        outcomes: units.record ? readOutcomes(sources.statusDir, units.record) : [],
        ...(units.release ? { release: release(sources.liveLink) } : {}),
      };
    }),
  );
  return { jobs };
}
