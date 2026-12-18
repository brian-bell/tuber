// Decides which briefings are due, makes each one and sends it. A slot is due from
// ten minutes before its time until 11:59 PM New York time that day, is sent once,
// and is recorded failed if the day ends without it. Nothing falls back to another
// provider: with no usable model, a trial, or nothing that checks out, the dated
// list of what the sources said goes out instead.
import type { Ledger, SourceStatus } from "../ledger.js";
import { errorText, log } from "../log.js";
import { reasonOf, type SweepResult, type Tally } from "../record.js";
import type { Chat } from "../telegram.js";
import { assemble, collect, versionsOf, windowStart } from "./collect.js";
import type { ReadDeps } from "./readers.js";
import { renderBriefing, renderList, type Rendered } from "./render.js";
import { addDays, etLong, etParts, etShort, OPENS_BEFORE_MIN, parseClock, weekdayOf } from "./time.js";
import type { BriefingDef, BriefingSlot } from "./types.js";
import { verify } from "./verify.js";
import { parseWriterOutput, writerPrompt, type Write } from "./writer.js";

// How often a failing slot is tried before it is given up.
export const MAX_ATTEMPTS = 3;
const LOG_DAYS = 30;

export interface BriefDeps {
  ledger: Ledger;
  // Absent when nothing is to be sent (a preview).
  chat: Pick<Chat, "sendMessage"> | undefined;
  ownerId: number | undefined;
  read: Omit<ReadDeps, "since">;
  // The model that writes, or why there is none.
  writer: { write: Write } | { unavailable: string };
  now: () => Date;
  // The provider whose model writes, for the snapshot that a later question reads.
  provider?: string;
}

export interface Due {
  def: BriefingDef;
  day: string;
}

export interface Plan {
  due: Due[];
  // Slots of earlier days that were never sent and are now recorded failed.
  missed: Due[];
}

export function plan(ledger: Ledger, now: Date): Plan {
  const today = etParts(now);
  const seeded = ledger.setting("briefings_seeded") ?? today.date;
  const due: Due[] = [];
  const missed: Due[] = [];
  for (const def of ledger.briefings()) {
    if (!def.enabled) continue;
    const open = today.minutes >= parseClock(def.time) - OPENS_BEFORE_MIN;
    const state = ledger.slot(def.name, today.date)?.state;
    if (def.days.includes(today.weekday) && open && (state === undefined || state === "trying")) due.push({ def, day: today.date });
    for (const back of [1, 2]) {
      const day = addDays(today.date, -back);
      const earlier = ledger.slot(def.name, day)?.state;
      if (day > seeded && def.days.includes(weekdayOf(day)) && (earlier === undefined || earlier === "trying")) missed.push({ def, day });
    }
  }
  return { due, missed };
}

export const slotsOf = (ledger: Ledger): BriefingSlot[] =>
  ledger
    .briefings()
    .filter((def) => def.enabled)
    .map((def) => ({ name: def.name, days: def.days, time: def.time, lastSent: ledger.lastBriefingSent(def.name) }));

export interface Composed extends Rendered {
  kind: "briefing" | "list";
  notReached: string[];
  failed: string[];
  sources: SourceStatus[];
  // Why a list went out in place of a write-up.
  note?: string;
}

const REASON_CHARS = 120;

export async function compose(deps: BriefDeps, def: BriefingDef): Promise<Composed> {
  const now = deps.now();
  const since = windowStart(deps.ledger.lastBriefingSent(def.name), now);
  const logSince = new Date(now.getTime() - LOG_DAYS * 86_400_000).toISOString();
  const outcomes = await collect(def, { ...deps.read, since });
  const { items, notReached, failed } = assemble(outcomes, since, deps.ledger.briefingLog(def.name, logSince));
  const footer = { versions: versionsOf(items), notReached };
  const sources: SourceStatus[] = outcomes.map(({ source, error }) => ({
    id: source.id,
    label: source.label,
    status: error ? (error.refused ? "refused" : "failed") : "read",
    ...(error ? { reason: error.message.slice(0, REASON_CHARS) } : {}),
  }));
  const news = items.filter((item) => !item.version && !item.before);
  const done = (rendered: Rendered, kind: Composed["kind"], note?: string): Composed => ({ ...rendered, kind, notReached, failed, sources, ...(note ? { note } : {}) });
  // The labels of the sources a claim cited, from the items it cited.
  const sourcesOf = (claim: { cites: number[] }) => [...new Set(claim.cites.map((n) => items[n - 1]?.source).filter((label): label is string => Boolean(label)))];
  // Nothing new to write about, so no model is asked.
  if (news.length === 0 && items.every((item) => item.version || item.before)) {
    return done(renderBriefing(def, { sections: [], quiet: true, dropped: 0 }, since, footer, now, sourcesOf), "briefing");
  }
  if ("unavailable" in deps.writer) return done(renderList(def, items, deps.writer.unavailable, footer, now), "list", deps.writer.unavailable);
  let reason: string;
  try {
    const verified = verify(parseWriterOutput(await deps.writer.write(writerPrompt(def, items, since, now))), items);
    if (verified.lead || verified.sections.length > 0 || verified.quiet) return done(renderBriefing(def, verified, since, footer, now, sourcesOf), "briefing");
    reason = "nothing it wrote could be checked against the sources";
  } catch (err) {
    log(`the ${def.name} writer failed: ${errorText(err)}`);
    reason = "the model did not answer";
  }
  return done(renderList(def, items, reason, footer, now), "list", reason);
}

async function deliver(deps: BriefDeps, def: BriefingDef, day: string, tally: Tally): Promise<void> {
  if (!deps.chat || deps.ownerId === undefined) throw new Error("the Telegram token and account are not set");
  const composed = await compose(deps, def);
  const messageId = await deps.chat.sendMessage(deps.ownerId, composed.html, { html: true });
  // Saved only after the send: a briefing that did not go out is not one to dedupe against.
  const sentAt = deps.now().toISOString();
  deps.ledger.addBriefingLog({ name: def.name, day, sentAt, kind: composed.kind, entry: composed.entry });
  // Indexed by the number Telegram gave the message, so a reply to it finds it.
  if (messageId > 0) {
    deps.ledger.addSnapshot({
      chatId: deps.ownerId,
      messageId,
      provider: composed.kind === "briefing" ? (deps.provider ?? "") : "",
      name: def.name,
      title: def.title,
      kind: composed.kind,
      sentAt,
      claims: composed.claims,
      sources: composed.sources,
      ...(composed.note ? { note: composed.note } : {}),
    });
  }
  const quiet = composed.entry.links.length === 0 && composed.kind === "briefing";
  tally.add(composed.kind === "list" ? "list-sent" : quiet ? "quiet-sent" : "sent", `Sent the ${def.title} briefing for ${etShort(day)}${composed.kind === "list" ? " as a list" : ""}`);
  for (let i = 0; i < composed.notReached.length; i++) tally.count("not-reached");
  for (const name of composed.failed) tally.add("source-failed", `${def.title}: could not read ${name}`);
}

// Sends what is due and records what was missed. A failure to send is tried again
// at the next poll until the attempts run out, then the owner is told once.
export async function runDue(deps: BriefDeps, work: Plan, tally: Tally): Promise<SweepResult> {
  const now = deps.now();
  tally.slots = slotsOf(deps.ledger);
  for (const { def, day } of work.missed) {
    deps.ledger.setSlot(def.name, day, "failed", deps.ledger.slot(def.name, day)?.attempts ?? 0, now.toISOString());
    tally.add("missed", `The ${def.title} briefing for ${etShort(day)} was not sent`);
  }
  let sent = 0;
  let tried = 0;
  for (const { def, day } of work.due) {
    const attempts = (deps.ledger.slot(def.name, day)?.attempts ?? 0) + 1;
    deps.ledger.setSlot(def.name, day, "trying", attempts, now.toISOString());
    tried++;
    try {
      await deliver(deps, def, day, tally);
      deps.ledger.setSlot(def.name, day, "sent", attempts, deps.now().toISOString());
      sent++;
    } catch (err) {
      log(`the ${def.name} briefing failed: ${errorText(err)}`);
      tally.add("problem", `The ${def.title} briefing could not be sent: ${reasonOf(err)}`);
      if (attempts >= MAX_ATTEMPTS) {
        deps.ledger.setSlot(def.name, day, "failed", attempts, deps.now().toISOString());
        await deps.chat?.sendMessage(deps.ownerId!, `The ${def.title} briefing for ${etLong(day)} was not sent: ${errorText(err)}`, { plain: true }).catch(() => undefined);
      }
    }
  }
  tally.slots = slotsOf(deps.ledger);
  if (tried > 0 && sent === 0) throw new Error(`no briefing could be sent (${tally.counts.problem ?? 0} failed)`);
  return { lines: [...tally.status], counts: tally.counts, status: tally.status, slots: tally.slots };
}

// Sends one briefing now, at the owner's word. A slot that is open today is
// counted as served, so the timer does not send the same briefing again.
export async function runNow(deps: BriefDeps, def: BriefingDef, tally: Tally): Promise<SweepResult> {
  const now = deps.now();
  const today = etParts(now);
  await deliver(deps, def, today.date, tally);
  const state = deps.ledger.slot(def.name, today.date)?.state;
  if (def.days.includes(today.weekday) && today.minutes >= parseClock(def.time) - OPENS_BEFORE_MIN && (state === undefined || state === "trying")) {
    deps.ledger.setSlot(def.name, today.date, "sent", (deps.ledger.slot(def.name, today.date)?.attempts ?? 0) + 1, now.toISOString());
  }
  tally.slots = slotsOf(deps.ledger);
  return { lines: [...tally.status], counts: tally.counts, status: tally.status, slots: tally.slots };
}
