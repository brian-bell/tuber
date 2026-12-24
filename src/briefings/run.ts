// Decides which briefings are due, makes each one and sends it. A slot is due from
// ten minutes before its time until 11:59 PM New York time that day, is sent once,
// and is recorded failed if the day ends without it. Nothing falls back to another
// provider: with no usable model, a trial, or nothing that checks out, the dated
// list of what the sources said goes out instead.
import { digestSpentKey, digestSportsKey, type Ledger, type SourceStatus } from "../ledger.js";
import { errorText, log } from "../log.js";
import { reasonOf, type SweepResult, type Tally } from "../record.js";
import type { Chat } from "../telegram.js";
import { assemble, collect, versionsOf, windowStart } from "./collect.js";
import type { ReadDeps } from "./readers.js";
import { Deferred, holdingService } from "./admission.js";
import { openPage } from "../research/pages.js";
import { RESEARCH_LIMITS } from "../research/limits.js";
import type { SearchDeps } from "./readers.js";
import { routineReserve, webStep, type RoutineWeb } from "./web.js";
import { escapeHtml, renderBriefing, renderList, renderLookup, renderPlain, type Cited, type Rendered } from "./render.js";
import { addDays, etLong, etParts, etShort, OPENS_BEFORE_MIN, parseClock, scheduledOn } from "./time.js";
import type { BriefingDef, BriefingSlot } from "./types.js";
import { verify } from "./verify.js";
import { composeDigest } from "../digest/compose.js";
import type { SportsPart } from "../digest/sports.js";
import type { CalendarReader } from "../digest/calendar.js";
import { isDigest } from "../digest/sources.js";
import { EARLIER_LINES, parseWriterOutput, plainPrompt, withoutAddresses, writerPrompt, type Write } from "./writer.js";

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
  // The key a snapshot is kept under (chat/scope.ts), chosen together with the writer, so a
  // briefing is indexed for the provider that wrote it even if the setting changes mid-run.
  scope?: string;
  // How a routine with no saved sources may look its prompt up on the web; absent where nothing may (a preview).
  web?: RoutineWeb;
  // The owner's Google sign-in, which a morning digest reads the calendars through; absent where there is none.
  google?: CalendarReader | undefined;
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

// A morning digest is served from its own time: it reads the weather and the games as of that morning, so its slot does not open early.
const opensAt = (def: BriefingDef): number => parseClock(def.time) - (isDigest(def) ? 0 : OPENS_BEFORE_MIN);

export function plan(ledger: Ledger, now: Date): Plan {
  const today = etParts(now);
  const seeded = ledger.setting("briefings_seeded") ?? today.date;
  const due: Due[] = [];
  const missed: Due[] = [];
  for (const def of ledger.briefings()) {
    if (!def.enabled) continue;
    const open = today.minutes >= opensAt(def);
    const state = ledger.slot(def.name, today.date)?.state;
    if (scheduledOn(def, today.date) && open && (state === undefined || state === "trying")) due.push({ def, day: today.date });
    for (const back of [1, 2]) {
      const day = addDays(today.date, -back);
      const earlier = ledger.slot(def.name, day)?.state;
      // A day before the routine was made, or before the briefings were first kept, was never due.
      if (day > seeded && (def.created === undefined || day >= def.created) && scheduledOn(def, day) && (earlier === undefined || earlier === "trying")) missed.push({ def, day });
    }
  }
  return { due, missed };
}

export const slotsOf = (ledger: Ledger): BriefingSlot[] =>
  ledger
    .briefings()
    .filter((def) => def.enabled)
    .map((def) => ({ name: def.name, days: def.days, time: def.time, ...(def.date ? { date: def.date } : {}), lastSent: ledger.lastBriefingSent(def.name) }));

export interface Composed extends Rendered {
  // Sent as plain text, split by Telegram's own rule, in place of the html.
  plain?: string;
  kind: "briefing" | "list" | "digest";
  notReached: string[];
  failed: string[];
  sources: SourceStatus[];
  // Why a list went out in place of a write-up.
  note?: string;
}

const REASON_CHARS = 120;

// A source's address as it is recorded: without credentials, query or fragment, which can hold secrets.
export function plainAddress(address: string): string {
  try {
    const url = new URL(address);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "";
  }
}

// A routine with no saved sources: its web run when its prompt calls for one (web.ts), otherwise one tool-free call from the
// prompt, the time and the first lines of its own last messages. That call fetches nothing, so nothing is checked against a
// source and the record says so.
async function composePlain(deps: BriefDeps, def: BriefingDef): Promise<Composed> {
  const looked = await webStep(deps.web, deps.ledger, def, deps.now);
  if (looked) {
    // A lookup's words are code's own, with links it wrote from pages it opened, and are sent whole. The record says only what the run showed.
    const rendered = renderLookup(def, looked.text, deps.now(), looked.facts, looked.line, looked.fit);
    // A notice that nothing fit is not a delivered checked answer, and the record says so.
    return { ...rendered, kind: "briefing", notReached: [], failed: [], sources: [], note: looked.fit ? looked.note : "not looked up: the answer was too long to send in one message" };
  }
  if ("unavailable" in deps.writer) throw new Error(`the ${def.title} routine was not run: ${deps.writer.unavailable}`);
  const now = deps.now();
  const since = new Date(now.getTime() - LOG_DAYS * 86_400_000).toISOString();
  const earlier = deps.ledger.briefingLog(def.name, since).slice(0, EARLIER_LINES).map((row) => row.entry.lead);
  const text = withoutAddresses(await deps.writer.write(plainPrompt(def, now, earlier), "plain"));
  if (!text) throw new Error(`the ${def.title} routine got no words from the model`);
  return { ...renderPlain(def, text, now), kind: "briefing", notReached: [], failed: [], sources: [], note: "not checked against sources" };
}

// What a routine's saved searches may use: the routine lookup's own search and public browser, under the same gates (never in a paid
// trial, only with search on and a ready model), spending from the routines' share. A preview has no web, so it spends nothing.
function searchDeps(deps: BriefDeps): SearchDeps | { blocked: string } {
  const web = deps.web;
  if (!web) return { blocked: "a preview makes no search" };
  if (web.searchBlocked || !web.lookup) return { blocked: web.searchBlocked ?? "search is not set up" };
  const { search, page, resolve } = web.lookup;
  const clock = () => deps.now().getTime();
  return {
    search,
    open: (url, signal) => openPage(page, resolve, url, clock, signal),
    reserve: () => deps.ledger.reserveRoutineSearch(clock(), RESEARCH_LIMITS.searchesPerWindow, RESEARCH_LIMITS.routineSearchesPerWindow, RESEARCH_LIMITS.windowMs),
    now: clock,
  };
}

// The titles earlier briefings of this routine were made from, newest first, so the writer can tell a page about the same work.
export const EARLIER_TITLES = 60;
const TITLE_CHARS = 160;
// A retry of an unsent digest reuses the morning's Sports for this long, never into another day's slot.
const MEMO_MS = 6 * 3_600_000;

// A morning digest: one plain message, sent every run. What is kept of it names no event: the log says how many there were, and chat
// recall keeps only the weather and sports lines code wrote.
async function composeDigestRun(deps: BriefDeps, def: BriefingDef): Promise<Composed> {
  const lookup = deps.web?.lookup;
  // The day the run began on: a run that crosses midnight spends against that morning, not the next.
  const day = etParts(deps.now()).date;
  const reserveOne = routineReserve(deps.ledger, () => deps.now().getTime());
  // The day's spend is recorded when its first search is reserved, under no save's guard: an edit or a stop partway through cannot give the
  // morning ten more.
  const spend: typeof reserveOne = () => {
    const taken = reserveOne();
    if (taken.ok) deps.ledger.setSetting(digestSpentKey(def.name), JSON.stringify({ day }));
    return taken;
  };
  const sports = deps.web?.searchBlocked || !lookup?.read ? { unavailable: deps.web?.searchBlocked ?? (lookup ? "pages are not read on this install" : "search is not set up here") } : { web: { ...lookup, reserve: spend, now: () => deps.now().getTime() } };
  const hold = "web" in sports && def.sources.some((source) => source.kind === "team") ? <T,>(run: () => Promise<T>) => holdingService(deps.ledger, "browser", () => deps.now().getTime(), run) : undefined;
  // Only the Sports lookup holds the public browser; a question or another routine using it leaves this run for the next poll.
  const memoKey = digestSportsKey(def.name);
  // What a morning's lookup found is kept for this save and day, its words for six hours. That its searches were spent is kept apart, for the
  // routine's day whatever save made them (an edit does not buy ten more), and outlives the send: any later run of the day, scheduled or explicit, shows the words or says so instead of
  // searching again, so a morning never spends more than ten. A run with search off never reads either. Every write is made only while the
  // routine is still the save the run began with.
  const spentLine = "I did not look up the games again: this morning's searches were already used.";
  const spentKey = digestSpentKey(def.name);
  const mine = (raw: string | undefined, rev: boolean): { day?: string; rev?: string; at?: number; part?: SportsPart } | undefined => {
    try {
      const kept = JSON.parse(raw ?? "") as { day?: string; rev?: string; at?: number; part?: SportsPart };
      return kept.day === day && (!rev || kept.rev === def.rev) ? kept : undefined;
    } catch {
      return undefined;
    }
  };
  const memo = {
    get: (): SportsPart | undefined => {
      if (!("web" in sports)) return undefined;
      const kept = mine(deps.ledger.setting(memoKey), true);
      if (!kept) deps.ledger.whileUnchanged(def, () => deps.ledger.forgetSetting(memoKey));
      if (kept?.part && deps.now().getTime() - (kept.at ?? 0) < MEMO_MS) return kept.part;
      if (kept?.part) deps.ledger.whileUnchanged(def, () => deps.ledger.forgetSetting(memoKey));
      return mine(deps.ledger.setting(spentKey), false) ? { lines: [spentLine], citations: [] } : undefined;
    },
    set: (part: SportsPart) => {
      deps.ledger.whileUnchanged(def, () => deps.ledger.setSetting(memoKey, JSON.stringify({ day, rev: def.rev, at: deps.now().getTime(), part })));
    },
  };
  const digest = await composeDigest(def, { fetch: deps.read.fetch, google: deps.google, writer: deps.writer, sports, ...(hold ? { hold } : {}), memo, now: deps.now });
  const lead = `${digest.events} event${digest.events === 1 ? "" : "s"} on ${digest.calendars} calendar${digest.calendars === 1 ? "" : "s"}`;
  const pages = [...new Set(digest.citations.flatMap((cite) => cite.urls))];
  const idOf = (url: string) => `page-${pages.indexOf(url) + 1}`;
  return {
    plain: digest.text,
    html: escapeHtml(digest.text),
    entry: { lead, versions: [], links: [], ids: [] },
    claims: [
      { text: `Calendar: ${lead}`, from: [] },
      ...digest.parts.weather.map((line) => ({ text: `Weather: ${line}`, from: [] as string[] })),
      ...digest.parts.sports.map((line) => ({ text: `Sports: ${line}`, from: (digest.citations.find((cite) => cite.text === line)?.urls ?? []).map(idOf) })),
    ],
    kind: "digest",
    notReached: [],
    failed: [],
    sources: pages.map((url) => ({ id: idOf(url), label: new URL(url).hostname, url: plainAddress(url), at: deps.now().toISOString(), status: "read" as const })),
    ...(digest.note ? { note: `the Calendar part is code's own lines: ${digest.note}` } : {}),
  };
}

export async function compose(deps: BriefDeps, def: BriefingDef): Promise<Composed> {
  if (def.sources.length === 0) return composePlain(deps, def);
  if (isDigest(def)) return composeDigestRun(deps, def);
  const now = deps.now();
  const since = windowStart(deps.ledger.lastBriefingSent(def.name), now);
  const logSince = new Date(now.getTime() - LOG_DAYS * 86_400_000).toISOString();
  const given = deps.ledger.briefingLog(def.name, logSince);
  const searching = def.sources.some((source) => source.kind === "search");
  const search = searching ? searchDeps(deps) : undefined;
  const read = () => collect(def, { ...deps.read, since, now: deps.now, ...(search ? { search, given: new Set(given.flatMap((row) => row.entry.links)) } : {}) });
  // A question typed in chat comes first on the public browser: a run with a search waits for the next poll while one holds it.
  const outcomes = search && !("blocked" in search) ? await holdingService(deps.ledger, "browser", () => deps.now().getTime(), read) : await read();
  const { items, notReached, failed } = assemble(outcomes, since, given);
  const earlier = given
    .flatMap((row) => (row.entry.titles ?? []).map((title) => ({ day: row.day, title: title.slice(0, TITLE_CHARS) })))
    .slice(0, EARLIER_TITLES);
  const footer = { versions: versionsOf(items), notReached };
  const sources: SourceStatus[] = outcomes.map(({ source, error, at }) => ({
    id: source.id,
    label: source.label,
    url: plainAddress(source.url),
    at: at ?? deps.now().toISOString(),
    status: error ? (error.refused ? "refused" : "failed") : "read",
    ...(error ? { reason: error.message.slice(0, REASON_CHARS) } : {}),
  }));
  const news = items.filter((item) => !item.version && !item.before);
  const done = (rendered: Rendered, kind: Composed["kind"], note?: string): Composed => ({ ...rendered, kind, notReached, failed, sources, ...(note ? { note } : {}) });
  // The items a claim cited: where each came from, its title and its date.
  const sourcesOf = (claim: { cites: number[] }): Cited[] =>
    claim.cites.flatMap((n) => {
      const item = items[n - 1];
      return item ? [{ source: item.source, title: item.title, ...(item.date ? { date: item.date } : {}) }] : [];
    });
  // Nothing new to write about, so no model is asked.
  if (news.length === 0 && items.every((item) => item.version || item.before)) {
    return done(renderBriefing(def, { sections: [], quiet: true, dropped: 0 }, since, footer, now, sourcesOf), "briefing");
  }
  if ("unavailable" in deps.writer) return done(renderList(def, items, deps.writer.unavailable, footer, now), "list", deps.writer.unavailable);
  let reason: string;
  try {
    const verified = verify(parseWriterOutput(await deps.writer.write(writerPrompt(def, items, since, now, earlier))), items);
    if (verified.lead || verified.sections.length > 0 || verified.quiet) return done(renderBriefing(def, verified, since, footer, now, sourcesOf), "briefing");
    reason = "nothing it wrote could be checked against the sources";
  } catch (err) {
    log(`the ${def.name} writer failed: ${errorText(err)}`);
    reason = "the model did not answer";
  }
  return done(renderList(def, items, reason, footer, now), "list", reason);
}

// A routine with a date goes out once: after its day's run, or when that day is recorded missed, it is off.
// Every write a run makes about its routine goes through whileUnchanged: a run that began before the owner confirmed an edit, a
// removal or a replacement must not undo it, mark the replacement sent or give it the old one's history.
function finishOnce(ledger: Ledger, def: BriefingDef): void {
  if (def.date) ledger.whileUnchanged(def, () => ledger.saveBriefing({ ...def, enabled: false }));
}
// The morning's saved Sports result goes when its slot ends, and only while the routine is still the save the run began with; the record
// that its searches were spent stays for the day.
function forgetSports(ledger: Ledger, def: BriefingDef, day: string): void {
  ledger.whileUnchanged(def, () => {
    // A slot that closes is for its own day: another day's early manual result is not its to delete.
    try {
      if ((JSON.parse(ledger.setting(digestSportsKey(def.name)) ?? "") as { day?: string }).day !== day) return;
    } catch {
      return;
    }
    ledger.forgetSetting(digestSportsKey(def.name));
  });
}
// False when the routine was edited, replaced or removed since the run's plan was made, and nothing was written.
function mark(ledger: Ledger, def: BriefingDef, day: string, state: Parameters<Ledger["setSlot"]>[2], attempts: number, at: string): boolean {
  return ledger.whileUnchanged(def, () => ledger.setSlot(def.name, day, state, attempts, at));
}

// The admission of a planned run, made in the same transaction as the routine check: the slot must not have been served meanwhile either.
function admit(ledger: Ledger, def: BriefingDef, day: string, attempts: number, at: string): boolean {
  let admitted = false;
  ledger.whileUnchanged(def, () => {
    if (ledger.slot(def.name, day)?.state === "sent") return;
    ledger.setSlot(def.name, day, "trying", attempts, at);
    admitted = true;
  });
  return admitted;
}

async function deliver(deps: BriefDeps, def: BriefingDef, day: string, tally: Tally): Promise<void> {
  if (!deps.chat || deps.ownerId === undefined) throw new Error("the Telegram token and account are not set");
  const composed = await compose(deps, def);
  const ids: number[] = [];
  const scope = deps.scope ?? "";
  const messageId = await deps.chat.sendMessage(deps.ownerId, composed.plain ?? composed.html, composed.plain === undefined ? { html: true, ids } : { plain: true, ids });
  // Saved only after the send: a briefing that did not go out is not one to dedupe against.
  const sentAt = deps.now().toISOString();
  // The message is out; a routine the owner removed, replaced or edited meanwhile gets no history or reply index from it.
  const written = deps.ledger.whileUnchanged(def, () => {
    deps.ledger.addBriefingLog({ name: def.name, day, sentAt, kind: composed.kind === "digest" ? "briefing" : composed.kind, entry: composed.entry });
    // Indexed by every number Telegram gave the message, so a reply to any part finds it.
    // The message is already out: a failure to index it is logged, never a reason to send it again.
    try {
      const sent = (ids.length ? ids : [messageId]).filter((id) => id > 0);
      if (sent.length > 0) {
        deps.ledger.addSnapshot({
          chatId: deps.ownerId!,
          messageId: sent[0]!,
          ids: sent,
          provider: scope,
          name: def.name,
          title: def.title,
          kind: composed.kind,
          sentAt,
          claims: composed.claims,
          sources: composed.sources,
          ...(composed.note ? { note: composed.note } : {}),
        });
      }
    } catch (err) {
      log(`could not index the ${def.name} briefing for questions about it: ${errorText(err)}`);
    }
  });
  if (!written) return;
  const quiet = composed.entry.links.length === 0 && composed.kind === "briefing" && def.sources.length > 0;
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
    if (!mark(deps.ledger, def, day, "failed", deps.ledger.slot(def.name, day)?.attempts ?? 0, now.toISOString())) continue;
    tally.add("missed", `The ${def.title} briefing for ${etShort(day)} was not sent`);
    forgetSports(deps.ledger, def, day);
    finishOnce(deps.ledger, def);
  }
  let sent = 0;
  let tried = 0;
  for (const { def, day } of work.due) {
    const attempts = (deps.ledger.slot(def.name, day)?.attempts ?? 0) + 1;
    // A routine the owner changed or removed since the plan was made, or one already sent, is not started.
    if (!admit(deps.ledger, def, day, attempts, now.toISOString())) continue;
    tried++;
    try {
      await deliver(deps, def, day, tally);
      mark(deps.ledger, def, day, "sent", attempts, deps.now().toISOString());
      forgetSports(deps.ledger, def, day);
      finishOnce(deps.ledger, def);
      sent++;
    } catch (err) {
      // Chat has the browser: the slot stays open and the next poll tries again, without using one of its attempts.
      if (err instanceof Deferred) {
        mark(deps.ledger, def, day, "trying", attempts - 1, now.toISOString());
        tried--;
        log(`the ${def.name} routine waits: ${err.message}`);
        tally.add("waiting", `The ${def.title} routine is waiting: ${err.message}`);
        continue;
      }
      log(`the ${def.name} briefing failed: ${errorText(err)}`);
      tally.add("problem", `The ${def.title} briefing could not be sent: ${reasonOf(err)}`);
      if (attempts >= MAX_ATTEMPTS) {
        if (!mark(deps.ledger, def, day, "failed", attempts, deps.now().toISOString())) continue;
        forgetSports(deps.ledger, def, day);
        finishOnce(deps.ledger, def);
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
  if (scheduledOn(def, today.date) && today.minutes >= opensAt(def) && (state === undefined || state === "trying")) {
    mark(deps.ledger, def, today.date, "sent", (deps.ledger.slot(def.name, today.date)?.attempts ?? 0) + 1, now.toISOString());
    forgetSports(deps.ledger, def, today.date);
  }
  if (def.date && def.date <= today.date) finishOnce(deps.ledger, def);
  tally.slots = slotsOf(deps.ledger);
  return { lines: [...tally.status], counts: tally.counts, status: tally.status, slots: tally.slots };
}
