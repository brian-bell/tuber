// What the briefings' slots say about the timer: when each comes, and whether one
// has gone unsent for over 30 minutes. Judged from the slots a run recorded, since
// the timer itself only ticks every five minutes.
import { addDays, etInstant, etParts, OPENS_BEFORE_MIN, WEEKDAYS } from "./time.js";
import type { BriefingSlot } from "./types.js";

export const SLOT_LATE_MS = 30 * 60_000;

export function scheduleLine(slot: BriefingSlot): string {
  return `${slot.name} ${slot.date ?? slot.days.map((day) => WEEKDAYS[day]).join(",")} ${slot.time} America/New_York`;
}

// Every time the slot comes, from eight days back to eight days ahead.
function occurrences(slot: BriefingSlot, now: Date): Date[] {
  const today = etParts(now).date;
  const times: Date[] = [];
  for (let offset = -8; offset <= 8; offset++) {
    const date = addDays(today, offset);
    if (slot.date ? slot.date === date : slot.days.includes(new Date(`${date}T12:00:00Z`).getUTCDay())) times.push(etInstant(date, slot.time));
  }
  return times;
}

export interface SlotView {
  schedule: string[];
  nextRun: string | null;
  // Null when no slot has ever been sent, since a slot before the first send may
  // predate the install.
  late: boolean | null;
}

export function slotView(slots: BriefingSlot[], now: Date): SlotView {
  const nexts: number[] = [];
  let late: boolean | null = null;
  for (const slot of slots) {
    const times = occurrences(slot, now);
    const next = times.find((time) => time.getTime() > now.getTime());
    if (next) nexts.push(next.getTime());
    const previous = times.filter((time) => time.getTime() <= now.getTime()).at(-1);
    if (!previous || slot.lastSent === null) continue;
    // Sent for this slot once it had opened.
    const served = Date.parse(slot.lastSent) >= previous.getTime() - OPENS_BEFORE_MIN * 60_000;
    late = (late ?? false) || (!served && now.getTime() - previous.getTime() > SLOT_LATE_MS);
  }
  return {
    schedule: slots.map(scheduleLine),
    nextRun: nexts.length ? new Date(Math.min(...nexts)).toISOString() : null,
    late,
  };
}
