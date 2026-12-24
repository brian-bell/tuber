// America/New_York wall-clock helpers. Briefing slots are given in New York time
// whatever zone the machine is set to, and daylight saving moves them against UTC.
const ZONE = "America/New_York";
export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const formatter = new Intl.DateTimeFormat("en-US", {
  timeZone: ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  weekday: "short",
});

export interface EtParts {
  // YYYY-MM-DD in New York.
  date: string;
  // Minutes since midnight in New York.
  minutes: number;
  // 0 is Sunday.
  weekday: number;
}

export function etParts(at: Date): EtParts {
  const parts = Object.fromEntries(formatter.formatToParts(at).map((part) => [part.type, part.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    weekday: WEEKDAYS.indexOf(parts.weekday as (typeof WEEKDAYS)[number]),
  };
}

// A publication day as the owner counts days, in New York: NHL.com stamps a recap posted at 11:23 PM Eastern with the next
// day's UTC date. A stamp of exactly midnight UTC is a page that gave only a day (a bare "2026-12-23" parses to it), and keeps that
// day, as the briefings' readers do; read in New York it would fall on the evening before.
export function publishedDay(iso: string): string {
  const at = Date.parse(iso);
  return at % 86_400_000 === 0 ? new Date(at).toISOString().slice(0, 10) : etParts(new Date(at)).date;
}

// The weekday of a YYYY-MM-DD date, which is the same in every zone.
export function weekdayOf(date: string): number {
  return new Date(`${date}T12:00:00Z`).getUTCDay();
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function parseClock(time: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) throw new Error(`not a time of day (HH:MM): ${time}`);
  return Number(match[1]) * 60 + Number(match[2]);
}

// The instant a New York wall-clock time is. Two passes settle the offset on the
// day the clocks change.
export function etInstant(date: string, time: string): Date {
  const wall = Date.parse(`${date}T${time}:00Z`);
  const offset = (at: number) => {
    const p = etParts(new Date(at));
    return Date.parse(`${p.date}T00:00:00Z`) + p.minutes * 60_000 - Math.floor(at / 60_000) * 60_000;
  };
  const first = wall - offset(wall);
  return new Date(wall - offset(first));
}

// "Dec 12", the form briefings give a date in, from an instant or a date.
export function etShort(at: Date | string): string {
  const date = typeof at === "string" ? (/^\d{4}-\d\d-\d\d$/.test(at) ? at : etParts(new Date(at)).date) : etParts(at).date;
  return `${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}`;
}

export function etLong(date: string): string {
  return `${WEEKDAYS[weekdayOf(date)]}, ${etShort(date)}`;
}

// How early a slot opens before its time.
export const OPENS_BEFORE_MIN = 10;

// Whether a routine's slot falls on a New York day: its one date, or one of its weekdays.
export function scheduledOn(def: { days: number[]; date?: string | undefined }, date: string): boolean {
  return def.date !== undefined ? def.date === date : def.days.includes(weekdayOf(date));
}
