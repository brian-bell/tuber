// The Calendar part's facts. Google's calendar is read with GET only, for the New York day of the run, and what is kept of an event
// is its title, its times, the calendar it is on and whether the owner's own answer to it is still pending: never a description, a
// location, a guest, a link or an attachment.
import { addDays, etInstant, etParts } from "../briefings/time.js";
import { GoogleError } from "../google.js";
import { clockET } from "./weather.js";

const API = "https://www.googleapis.com/calendar/v3";
// Asked for by name, so what Google does not send back cannot be kept by mistake.
const EVENT_FIELDS = "nextPageToken,items(summary,status,eventType,start,end,attendees(self,responseStatus))";
const MAX_PAGES = 3;
const MAX_TITLE = 120;

// The one thing code asks of Google for the calendar: a GET. There is no way through this type to change anything.
export interface CalendarReader {
  call<T>(url: string): Promise<T>;
}

export interface CalItem {
  title: string;
  allDay: boolean;
  start: Date;
  end: Date;
  calendar: string;
  pending: boolean;
}

export interface CalendarRead {
  label: string;
  items: CalItem[];
  // The calendar was found by its title because its id no longer resolved.
  byTitle: boolean;
}

interface ApiEvent {
  summary?: string;
  status?: string;
  eventType?: string;
  start?: { date?: string; dateTime?: string };
  end?: { date?: string; dateTime?: string };
  attendees?: { self?: boolean; responseStatus?: string }[];
}

const encode = (id: string) => encodeURIComponent(id);

interface ListEntry {
  id?: string;
  summary?: string;
  summaryOverride?: string;
}

// The calendar-list entry whose id is `id`, or whose title is `title` when the id does not resolve.
export async function findCalendar(google: CalendarReader, id: string, title: string | undefined): Promise<{ id: string; label: string; byTitle: boolean }> {
  try {
    const entry = await google.call<ListEntry>(`${API}/users/me/calendarList/${encode(id)}?fields=id,summary,summaryOverride`);
    return { id, label: entry.summaryOverride ?? entry.summary ?? id, byTitle: false };
  } catch (err) {
    if (!(err instanceof GoogleError) || err.status !== 404 || !title) throw err;
  }
  const list = await google.call<{ items?: ListEntry[] }>(`${API}/users/me/calendarList?fields=items(id,summary,summaryOverride)&maxResults=250`);
  const same = (list.items ?? []).filter((entry) => [entry.summary, entry.summaryOverride].some((name) => name?.trim().toLowerCase() === title.trim().toLowerCase()));
  if (same.length !== 1 || !same[0]!.id) throw new GoogleError(404, same.length ? `more than one calendar is named ${title}` : `no calendar is named ${title}`);
  return { id: same[0]!.id, label: same[0]!.summaryOverride ?? same[0]!.summary ?? title, byTitle: true };
}

export async function readCalendar(google: CalendarReader, source: { id: string; title?: string | undefined; label: string }, now: Date): Promise<CalendarRead> {
  const today = etParts(now).date;
  const query = new URLSearchParams({
    timeMin: etInstant(today, "00:00").toISOString(),
    timeMax: etInstant(addDays(today, 1), "00:00").toISOString(),
    timeZone: "America/New_York",
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "100",
    fields: EVENT_FIELDS,
  });
  const found = await findCalendar(google, source.id, source.title);
  const raw: ApiEvent[] = [];
  let page: string | undefined;
  for (let n = 0; n < MAX_PAGES; n++) {
    const body = await google.call<{ items?: ApiEvent[]; nextPageToken?: string }>(`${API}/calendars/${encode(found.id)}/events?${query}${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
    raw.push(...(body.items ?? []));
    page = body.nextPageToken;
    if (!page) break;
  }
  return { label: found.label, byTitle: found.byTitle, items: raw.flatMap((event) => itemOf(event, found.label, today) ?? []) };
}

export function itemOf(event: ApiEvent, calendar: string, today: string): CalItem | undefined {
  if (event.status === "cancelled" || event.eventType === "workingLocation") return undefined;
  const mine = event.attendees?.find((guest) => guest.self);
  if (mine?.responseStatus === "declined") return undefined;
  const allDay = event.start?.date !== undefined;
  const start = allDay ? etInstant(event.start!.date!, "00:00") : event.start?.dateTime ? new Date(event.start.dateTime) : undefined;
  const end = allDay ? etInstant(event.end?.date ?? addDays(event.start!.date!, 1), "00:00") : event.end?.dateTime ? new Date(event.end.dateTime) : start;
  if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return undefined;
  // An event wholly outside the day can come back for a boundary reason; it is not today's.
  if (etParts(end).date < today && end.getTime() > start.getTime()) return undefined;
  const title = (event.summary ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_TITLE) || "(no title)";
  return { title, allDay, start, end, calendar, pending: mine?.responseStatus === "needsAction" };
}

// Every pair of timed events that overlap, from any calendars. All-day events do not conflict with anything.
export function overlaps(items: CalItem[]): [CalItem, CalItem][] {
  const timed = items.filter((item) => !item.allDay);
  const pairs: [CalItem, CalItem][] = [];
  for (let i = 0; i < timed.length; i++) {
    for (let j = i + 1; j < timed.length; j++) {
      if (timed[i]!.start < timed[j]!.end && timed[j]!.start < timed[i]!.end) pairs.push([timed[i]!, timed[j]!]);
    }
  }
  return pairs;
}

export const sorted = (items: CalItem[]): CalItem[] => [...items].sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.getTime() - b.start.getTime());

export const clockOf = (at: Date): string => clockET(at);

export const timesOf = (item: CalItem): string => (item.allDay ? "all day" : `${clockET(item.start)} to ${clockET(item.end)}`);

// Code's own lines, used when no model writes the part or nothing it wrote can be trusted.
export function calendarLines(items: CalItem[], many: boolean): string[] {
  if (items.length === 0) return ["Clear day: nothing on the calendar."];
  const named = (item: CalItem) => (many ? ` (${item.calendar})` : "");
  return sorted(items).map((item) => `• ${item.allDay ? "All day" : clockET(item.start)}: ${item.title}${named(item)}${item.pending ? " (RSVP pending)" : ""}`);
}

// The marks code puts on the calendar however the part was written: every overlap and every answer still pending.
export function markLines(items: CalItem[]): string[] {
  const lines: string[] = [];
  for (const [a, b] of overlaps(items)) lines.push(`Overlap: ${a.title} (${a.calendar}) and ${b.title} (${b.calendar}), ${clockET(a.start < b.start ? b.start : a.start)} to ${clockET(a.end < b.end ? a.end : b.end)}.`);
  const pending = sorted(items).filter((item) => item.pending);
  if (pending.length) lines.push(`Waiting on your answer: ${pending.map((item) => item.title).join("; ")}.`);
  return lines;
}
