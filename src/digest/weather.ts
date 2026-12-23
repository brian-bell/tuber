// The Weather part, written by code from the National Weather Service's own JSON for one point. Rain, snow and wind are
// reported only when notable. Sunset and the moon are computed in astro.ts, so they stay when the forecast cannot be read.
import { USER_AGENT } from "../sources/web.js";
import { etInstant, etParts, addDays } from "../briefings/time.js";
import { moon, sunset } from "./astro.js";

export const RAIN_NOTABLE = 30;
export const RAIN_TIMED = 50;
export const WIND_NOTABLE = 20;
export const GUST_NOTABLE = 30;

export interface Point {
  lat: number;
  lon: number;
}

interface Period {
  name: string;
  startTime: string;
  endTime: string;
  isDaytime: boolean;
  temperature: number;
  probabilityOfPrecipitation?: { value: number | null };
  windSpeed?: string;
  windDirection?: string;
  shortForecast?: string;
  detailedForecast?: string;
}

export class ForecastError extends Error {}

const get = async (url: string, send: typeof fetch): Promise<unknown> => {
  let res: Response;
  try {
    res = await send(url, { headers: { "user-agent": USER_AGENT, accept: "application/geo+json" }, signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new ForecastError("the forecast service did not answer");
  }
  if (!res.ok) throw new ForecastError(`the forecast service answered HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new ForecastError("the forecast service sent something unreadable");
  }
};

// The two forecast addresses of a point; only addresses on api.weather.gov are followed.
export async function gridOf(point: Point, send: typeof fetch): Promise<{ forecast: string; hourly: string }> {
  const body = (await get(`https://api.weather.gov/points/${point.lat},${point.lon}`, send)) as { properties?: { forecast?: string; forecastHourly?: string } };
  const { forecast, forecastHourly } = body.properties ?? {};
  const ok = (url: unknown): url is string => typeof url === "string" && url.startsWith("https://api.weather.gov/");
  if (!ok(forecast) || !ok(forecastHourly)) throw new ForecastError("the forecast service gave no forecast for that point");
  return { forecast, hourly: forecastHourly };
}

export interface Forecast {
  day?: Period;
  night?: Period;
  // The hours of today, from now, whose chance of precipitation is high enough to give a time.
  wet: { start: Date; end: Date }[];
}

export async function readForecast(point: Point, send: typeof fetch, now: Date): Promise<Forecast> {
  const grid = await gridOf(point, send);
  const body = (await get(grid.forecast, send)) as { properties?: { periods?: Period[] } };
  const periods = body.properties?.periods;
  if (!Array.isArray(periods) || periods.length === 0) throw new ForecastError("the forecast had no periods");
  const open = periods.filter((period) => Date.parse(period.endTime) > now.getTime());
  const today = etParts(now).date;
  // Today's daytime period, whose start can be earlier than now ("This Afternoon"), and the first night after it.
  const day = open.find((period) => period.isDaytime && etParts(new Date(period.startTime)).date <= today);
  const night = open.find((period) => !period.isDaytime && (!day || Date.parse(period.startTime) >= Date.parse(day.startTime)));
  if (!day && !night) throw new ForecastError("the forecast had nothing for today");
  const wet: Forecast["wet"] = [];
  const until = Date.parse((night ?? day)!.endTime);
  try {
    const hours = ((await get(grid.hourly, send)) as { properties?: { periods?: Period[] } }).properties?.periods ?? [];
    for (const hour of hours) {
      const start = Date.parse(hour.startTime);
      // Only today's hours are given a time; the night's forecast says the rest.
      if (Date.parse(hour.endTime) <= now.getTime() || start >= until || etParts(new Date(start)).date !== today) continue;
      if ((hour.probabilityOfPrecipitation?.value ?? 0) >= RAIN_TIMED) wet.push({ start: new Date(start), end: new Date(hour.endTime) });
    }
  } catch {
    // The hourly read only adds a time; the forecast stands without it.
  }
  return { ...(day ? { day } : {}), ...(night ? { night } : {}), wet };
}

const clockFormat = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
export const clockET = (at: Date): string => clockFormat.format(at).replace(/\u202f/g, " ");
const hourFormat = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric" });
const hourET = (at: Date): string => hourFormat.format(at).replace(/\u202f/g, " ");

// Hours that run on into each other are one span: 1 PM to 3 PM and 7 PM to 9 PM stay two.
function spansOf(hours: { start: Date; end: Date }[]): string {
  const spans: { start: Date; end: Date }[] = [];
  for (const hour of hours) {
    const last = spans.at(-1);
    if (last && last.end.getTime() === hour.start.getTime()) last.end = hour.end;
    else spans.push({ start: hour.start, end: hour.end });
  }
  return spans.length ? ` ${spans.map((span) => `from ${hourET(span.start)} to ${hourET(span.end)}`).join(" and ")}` : "";
}

const lower = (text: string): string => (text ? text.charAt(0).toLowerCase() + text.slice(1) : text);

// "13 to 17 mph" and "gusts as high as 33 mph": the strongest sustained and gust speeds the periods give.
export function windOf(periods: Period[]): { sustained: number; gust: number; direction: string } {
  let sustained = 0;
  let gust = 0;
  let direction = "";
  for (const period of periods) {
    const speeds = (period.windSpeed ?? "").match(/\d+/g)?.map(Number) ?? [];
    const top = Math.max(0, ...speeds);
    if (top >= sustained) {
      sustained = top;
      direction = period.windDirection ?? "";
    }
    const gusts = [...(period.detailedForecast ?? "").matchAll(/gusts as high as (\d+) mph/gi)].map((m) => Number(m[1]));
    gust = Math.max(gust, 0, ...gusts);
  }
  return { sustained, gust, direction };
}

export function forecastLines(forecast: Forecast): string[] {
  const { day, night } = forecast;
  const first = [
    day ? `${day.shortForecast ?? "Forecast"}, high ${day.temperature}°F` : "",
    night ? `${day ? "low" : (night.shortForecast ?? "Forecast") + ", low"} ${night.temperature}°F${day ? " tonight" : ""}` : "",
  ].filter(Boolean);
  const lines = [`${first.join(", ")}.`];
  const periods = [day, night].filter((period): period is Period => period !== undefined);
  const kindOf = (period: Period) => {
    const text = `${period.shortForecast ?? ""} ${period.detailedForecast ?? ""}`;
    return /snow|flurr/i.test(text) ? "Snow" : /sleet|freezing rain|wintry/i.test(text) ? "Wintry mix" : "Rain";
  };
  const notes: string[] = [];
  // Each period keeps its own chance and its own kind of precipitation, and only the hours inside it are given as times.
  for (const [period, tonight] of [[day, false], [night, true]] as const) {
    const chance = period?.probabilityOfPrecipitation?.value ?? 0;
    if (!period || chance < RAIN_NOTABLE) continue;
    const inside = forecast.wet.filter((hour) => hour.start.getTime() >= Date.parse(period.startTime) && hour.start.getTime() < Date.parse(period.endTime));
    notes.push(`${kindOf(period)} ${chance >= 70 ? "likely" : "possible"} (${chance}%)${tonight ? " tonight" : ""}${spansOf(inside)}`);
  }
  const wind = windOf(periods);
  if (wind.sustained >= WIND_NOTABLE || wind.gust >= GUST_NOTABLE) {
    notes.push(`wind ${wind.direction} ${wind.sustained} mph${wind.gust > wind.sustained ? `, gusts to ${wind.gust} mph` : ""}`);
  }
  if (notes.length) lines.push(`${notes.join("; ")}.`.replace(/^./, (c) => c.toUpperCase()));
  return lines;
}

// Sunset and the moon for the New York day of `now`.
export function skyLine(point: Point, now: Date): string {
  const date = etParts(now).date;
  const set = sunset(date, point.lat, point.lon);
  const phase = moon(etInstant(date, "00:00"), etInstant(addDays(date, 1), "00:00"));
  const phaseText = phase.principal ? `${phase.name} at ${clockET(phase.principal.at)}` : lower(phase.name) + " moon";
  return `${set ? `Sunset ${clockET(set)} ET` : "No sunset today"}; ${phase.principal ? phaseText : `${phaseText}`}.`;
}

// The Weather part. A forecast that cannot be read says so in one line and keeps the sky line.
export async function weatherPart(point: Point, send: typeof fetch, now: Date): Promise<{ lines: string[]; read: boolean }> {
  try {
    return { lines: [...forecastLines(await readForecast(point, send, now)), skyLine(point, now)], read: true };
  } catch (err) {
    const why = err instanceof ForecastError ? err.message : "the forecast could not be read";
    return { lines: [`I could not get the forecast this morning (${why}).`, skyLine(point, now)], read: false };
  }
}
