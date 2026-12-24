// Sunset and the moon, computed here and never looked up. Sunset follows NOAA's solar formulas; the principal
// phases follow Meeus, Astronomical Algorithms, chapter 49, whose times agree with the Naval Observatory's to the minute.
const RAD = Math.PI / 180;

const julianDay = (at: Date): number => at.getTime() / 86_400_000 + 2440587.5;

// Sunset, as an instant, for the New York calendar day `date` (YYYY-MM-DD) at a place. Undefined where the sun does not set.
export function sunset(date: string, lat: number, lon: number): Date | undefined {
  const day = new Date(`${date}T12:00:00Z`);
  // The sun's position is taken at the sunset itself, found by two refinements from local noon.
  let guess = day.getTime() + (-lon / 15) * 3_600_000 + 6 * 3_600_000;
  let result: number | undefined;
  for (let pass = 0; pass < 3; pass++) {
    const jc = (julianDay(new Date(guess)) - 2451545) / 36525;
    const meanLong = (280.46646 + jc * (36000.76983 + jc * 0.0003032)) % 360;
    const meanAnom = 357.52911 + jc * (35999.05029 - 0.0001537 * jc);
    const ecc = 0.016708634 - jc * (0.000042037 + 0.0000001267 * jc);
    const center =
      Math.sin(meanAnom * RAD) * (1.914602 - jc * (0.004817 + 0.000014 * jc)) +
      Math.sin(2 * meanAnom * RAD) * (0.019993 - 0.000101 * jc) +
      Math.sin(3 * meanAnom * RAD) * 0.000289;
    const trueLong = meanLong + center;
    const apparent = trueLong - 0.00569 - 0.00478 * Math.sin((125.04 - 1934.136 * jc) * RAD);
    const obliq = 23 + (26 + (21.448 - jc * (46.815 + jc * (0.00059 - jc * 0.001813))) / 60) / 60 + 0.00256 * Math.cos((125.04 - 1934.136 * jc) * RAD);
    const declination = Math.asin(Math.sin(obliq * RAD) * Math.sin(apparent * RAD));
    const y = Math.tan((obliq / 2) * RAD) ** 2;
    const equation =
      4 *
      (y * Math.sin(2 * meanLong * RAD) - 2 * ecc * Math.sin(meanAnom * RAD) + 4 * ecc * y * Math.sin(meanAnom * RAD) * Math.cos(2 * meanLong * RAD) - 0.5 * y * y * Math.sin(4 * meanAnom * RAD) - 1.25 * ecc * ecc * Math.sin(2 * meanAnom * RAD)) /
      RAD;
    // 90.833 degrees: the sun's centre at the horizon, with refraction and its own radius.
    const cosHour = Math.cos(90.833 * RAD) / (Math.cos(lat * RAD) * Math.cos(declination)) - Math.tan(lat * RAD) * Math.tan(declination);
    if (cosHour > 1 || cosHour < -1) return undefined;
    const hourAngle = Math.acos(cosHour) / RAD;
    const minutesUtc = 720 - 4 * (lon - hourAngle) - equation;
    result = Date.parse(`${date}T00:00:00Z`) + minutesUtc * 60_000;
    guess = result;
  }
  return new Date(result!);
}

// Seconds that Terrestrial Time runs ahead of UT around 2026.
const DELTA_T = 69;

type Principal = 0 | 0.25 | 0.5 | 0.75;
export const PRINCIPAL_NAMES: Record<Principal, string> = { 0: "New Moon", 0.25: "First Quarter", 0.5: "Full Moon", 0.75: "Last Quarter" };

// The instant of the principal phase `fraction` of lunation number `lunation` (counted from 2000-01-06).
function principalPhase(lunation: number, fraction: Principal): Date {
  const k = lunation + fraction;
  const t = k / 1236.85;
  const e = 1 - 0.002516 * t - 0.0000074 * t * t;
  let jde = 2451550.09766 + 29.530588861 * k + 0.00015437 * t * t - 0.00000015 * t ** 3 + 0.00000000073 * t ** 4;
  const m = (2.5534 + 29.1053567 * k - 0.0000014 * t * t - 0.00000011 * t ** 3) * RAD;
  const mp = (201.5643 + 385.81693528 * k + 0.0107582 * t * t + 0.00001238 * t ** 3 - 0.000000058 * t ** 4) * RAD;
  const f = (160.7108 + 390.67050284 * k - 0.0016118 * t * t - 0.00000227 * t ** 3 + 0.000000011 * t ** 4) * RAD;
  const om = (124.7746 - 1.56375588 * k + 0.0020672 * t * t + 0.00000215 * t ** 3) * RAD;
  const s = Math.sin;
  let correction: number;
  if (fraction === 0 || fraction === 0.5) {
    const c = fraction === 0 ? [-0.4072, 0.17241, 0.01608, 0.01039, 0.00739, -0.00514, 0.00208, -0.00111, -0.00057, 0.00056, -0.00042, 0.00042, 0.00038, -0.00024, -0.00017] : [-0.40614, 0.17302, 0.01614, 0.01043, 0.00734, -0.00515, 0.00209, -0.00111, -0.00057, 0.00056, -0.00042, 0.00042, 0.00038, -0.00024, -0.00017];
    correction =
      c[0]! * s(mp) +
      c[1]! * e * s(m) +
      c[2]! * s(2 * mp) +
      c[3]! * s(2 * f) +
      c[4]! * e * s(mp - m) +
      c[5]! * e * s(mp + m) +
      c[6]! * e * e * s(2 * m) +
      c[7]! * s(mp - 2 * f) +
      c[8]! * s(mp + 2 * f) +
      c[9]! * s(2 * mp + m) +
      c[10]! * s(3 * mp) +
      c[11]! * e * s(m + 2 * f) +
      c[12]! * e * s(m - 2 * f) +
      c[13]! * e * s(2 * mp - m) +
      c[14]! * s(om) -
      0.00007 * s(mp + 2 * m) +
      0.00004 * s(2 * mp - 2 * f) +
      0.00004 * s(3 * m) +
      0.00003 * s(mp + m - 2 * f) +
      0.00003 * s(2 * mp + 2 * f) -
      0.00003 * s(mp + m + 2 * f) +
      0.00003 * s(mp - m + 2 * f) -
      0.00002 * s(mp - m - 2 * f) -
      0.00002 * s(3 * mp + m) +
      0.00002 * s(4 * mp);
  } else {
    correction =
      -0.62801 * s(mp) +
      0.17172 * e * s(m) -
      0.01183 * e * s(mp + m) +
      0.00862 * s(2 * mp) +
      0.00804 * s(2 * f) +
      0.00454 * e * s(mp - m) +
      0.00204 * e * e * s(2 * m) -
      0.0018 * s(mp - 2 * f) -
      0.0007 * s(mp + 2 * f) -
      0.0004 * s(3 * mp) -
      0.00034 * e * s(2 * mp - m) +
      0.00032 * e * s(m + 2 * f) +
      0.00032 * e * s(m - 2 * f) -
      0.00028 * e * e * s(mp + 2 * m) +
      0.00027 * e * s(2 * mp + m) -
      0.00017 * s(om) -
      0.00005 * s(mp - m - 2 * f) +
      0.00004 * s(2 * mp + 2 * f) -
      0.00004 * s(mp + m + 2 * f) +
      0.00004 * s(mp - 2 * m) +
      0.00003 * s(mp + m - 2 * f) +
      0.00003 * s(3 * m) +
      0.00002 * s(2 * mp - 2 * f) +
      0.00002 * s(mp - m + 2 * f) -
      0.00002 * s(3 * mp + m);
    const w = 0.00306 - 0.00038 * e * Math.cos(m) + 0.00026 * Math.cos(mp) - 0.00002 * Math.cos(mp - m) + 0.00002 * Math.cos(mp + m) + 0.00002 * Math.cos(2 * f);
    correction += fraction === 0.25 ? w : -w;
  }
  jde += correction;
  const planetary: [number, number, number][] = [
    [299.77 + 0.107408 * k - 0.009173 * t * t, 0.000325, 0],
    [251.88 + 0.016321 * k, 0.000165, 0],
    [251.83 + 26.651886 * k, 0.000164, 0],
    [349.42 + 36.412478 * k, 0.000126, 0],
    [84.66 + 18.206239 * k, 0.00011, 0],
    [141.74 + 53.303771 * k, 0.000062, 0],
    [207.14 + 2.453732 * k, 0.00006, 0],
    [154.84 + 7.30686 * k, 0.000056, 0],
    [34.52 + 27.261239 * k, 0.000047, 0],
    [207.19 + 0.121824 * k, 0.000042, 0],
    [291.34 + 1.844379 * k, 0.00004, 0],
    [161.72 + 24.198154 * k, 0.000037, 0],
    [239.56 + 25.513099 * k, 0.000035, 0],
    [331.55 + 3.592518 * k, 0.000023, 0],
  ];
  for (const [angle, size] of planetary) jde += size * s(angle * RAD);
  return new Date((jde - 2440587.5) * 86_400_000 - DELTA_T * 1000);
}

export interface Moon {
  // "Full Moon at 8:28 PM" is made by the caller from a principal phase on the day; otherwise a descriptive name.
  principal?: { name: string; at: Date };
  name: string;
}

// The moon on a New York day, `dayStart` to `dayEnd`. A principal phase is named on the New York day it falls on, as the Naval
// Observatory gives them; any other day has the name of the stretch between two principal phases.
export function moon(dayStart: Date, dayEnd: Date): Moon {
  const middle = new Date((dayStart.getTime() + dayEnd.getTime()) / 2);
  const around = Math.floor((middle.getTime() / 86_400_000 + 2440587.5 - 2451550.09766) / 29.530588861) - 1;
  const phases: { at: Date; fraction: Principal }[] = [];
  for (let lunation = around; lunation <= around + 3; lunation++) {
    for (const fraction of [0, 0.25, 0.5, 0.75] as Principal[]) phases.push({ at: principalPhase(lunation, fraction), fraction });
  }
  phases.sort((a, b) => a.at.getTime() - b.at.getTime());
  const today = phases.find((phase) => phase.at >= dayStart && phase.at < dayEnd);
  if (today) return { principal: { name: PRINCIPAL_NAMES[today.fraction], at: today.at }, name: PRINCIPAL_NAMES[today.fraction] };
  const before = phases.filter((phase) => phase.at < dayStart).at(-1)!;
  const names: Record<Principal, string> = { 0: "waxing crescent", 0.25: "waxing gibbous", 0.5: "waning gibbous", 0.75: "waning crescent" };
  return { name: names[before.fraction] };
}
