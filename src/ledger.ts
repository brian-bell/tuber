import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BriefingDef } from "./briefings/types.js";

export interface CheckRecord {
  suite: string;
  passed: boolean;
  at: string;
}

// What a delivered briefing is remembered by, so that a later one does not give
// the same news again.
export interface BriefingLogEntry {
  lead: string;
  versions: string[];
  links: string[];
  ids: string[];
  // The titles of the fetched items it was made from, as the sources wrote them. Rows logged before this field have none.
  titles?: string[];
}

export interface BriefingLogRow {
  name: string;
  day: string;
  sentAt: string;
  kind: "briefing" | "list";
  entry: BriefingLogEntry;
}

// One source's recorded result when a briefing was made. Not a new check.
export interface SourceStatus {
  id: string;
  label: string;
  status: "read" | "failed" | "refused";
  reason?: string;
  // The address without its query, and when this machine tried it.
  url: string;
  at: string;
}

// What a delivered briefing said, indexed by the Telegram message that carried it,
// so a later question can be put against it. Claims are the ones that passed the
// checks against the fetched items; no source text is kept.
export interface BriefingSnapshot {
  chatId: number;
  messageId: number;
  // The bot, chat, gateway and settings epoch the briefing was made under (chat/scope.ts).
  provider: string;
  name: string;
  title: string;
  // A morning digest (src/digest) is recalled only when a message replies to it or names it.
  kind: "briefing" | "list" | "digest";
  sentAt: string;
  // Every Telegram message the delivery was sent as; messageId is the first of them.
  ids?: number[];
  claims: { text: string; from: string[]; cited?: { title: string; date?: string }[] }[];
  sources: SourceStatus[];
  // Why a list was sent instead of a write-up.
  note?: string;
}

export const GROK_NAMING_RULE = "Always call Grok Build by that name, never Cursor.";

function readRoutine(json: string): BriefingDef {
  const raw = JSON.parse(json) as Omit<BriefingDef, "prompt"> & { prompt?: string };
  const prompt = typeof raw.prompt === "string" ? raw.prompt : String(raw.scope ?? "");
  return { ...raw, prompt, scope: prompt };
}

export const SNAPSHOT_KEEP = 32;
export const SNAPSHOT_DAYS = 7;

export interface SlotRow {
  state: "sent" | "failed" | "trying";
  attempts: number;
}

export type WebService = "browser" | "engine";
const holdName = (service: WebService, who: "chat" | "routine"): string => `web_${service}_${who}_until`;

export interface RepairRow {
  failure: string;
  outcome: string;
  actions: number;
  tries: number;
}

// Where a digest keeps the Sports result of an unsent morning, so that a deleted routine takes it along.
export const digestSportsKey = (name: string): string => `digest-sports:${name}`;
export const digestSpentKey = (name: string): string => `digest-spent:${name}`;

export class Ledger {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    // The bot and a command-line import write the same file.
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS readings (key TEXT PRIMARY KEY, reading_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS checks (model TEXT PRIMARY KEY, suite TEXT NOT NULL, passed INTEGER NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mail (id TEXT PRIMARY KEY, outcome TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS videos (id TEXT PRIMARY KEY, outcome TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS repairs (reading_id TEXT PRIMARY KEY, failure TEXT NOT NULL, outcome TEXT NOT NULL, actions INTEGER NOT NULL, tries INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS briefings (name TEXT PRIMARY KEY, position INTEGER NOT NULL, definition TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS briefing_slots (name TEXT NOT NULL, day TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL, at TEXT NOT NULL, PRIMARY KEY (name, day));
      CREATE TABLE IF NOT EXISTS briefing_snapshots (chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, provider TEXT NOT NULL, name TEXT NOT NULL, sent_at TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY (provider, chat_id, message_id));
      CREATE TABLE IF NOT EXISTS search_log (at INTEGER NOT NULL, routine INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS pending_updates (bot TEXT NOT NULL, update_id INTEGER NOT NULL, body TEXT NOT NULL, turn_open INTEGER NOT NULL DEFAULT 0, cuts INTEGER NOT NULL DEFAULT 0, effect TEXT, unsent TEXT, PRIMARY KEY (bot, update_id));
      CREATE TABLE IF NOT EXISTS pending_lookups (bot TEXT NOT NULL, update_id INTEGER NOT NULL, body TEXT NOT NULL, runs INTEGER NOT NULL DEFAULT 0, checkpoint TEXT, PRIMARY KEY (bot, update_id));
      CREATE TABLE IF NOT EXISTS questions (kind TEXT PRIMARY KEY, scope TEXT NOT NULL, ref TEXT NOT NULL, details TEXT NOT NULL, expires INTEGER NOT NULL, message INTEGER, asked_by INTEGER, claimed_by INTEGER);
      CREATE TABLE IF NOT EXISTS briefing_log (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, day TEXT NOT NULL, sent_at TEXT NOT NULL, kind TEXT NOT NULL, entry TEXT NOT NULL);
    `);
    // Which searches a routine made. A column with a default, so the previous release's insert of `at` alone still works and counts as a chat
    // search. A new ledger is made with it; an old one is altered under one write lock after a recheck, since the bot and the timer open
    // the ledger together and both may see the old table, and a current ledger takes no lock.
    if (this.lacksRoutineColumn()) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (this.lacksRoutineColumn()) this.db.exec("ALTER TABLE search_log ADD COLUMN routine INTEGER NOT NULL DEFAULT 0");
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
    this.migrateRoutines();
    this.retireChatTurns();
  }

  // The chat's exchanges were rows here, with the words of both sides. The conversation now lives in a file of its own (chat/living.ts)
  // that is deleted whole, so the rows go and the tables with them. The previous release makes the empty tables again if it runs.
  // Under one write lock after a recheck, since the bot and the timer open the ledger together and both may see the old tables.
  private retireChatTurns(): void {
    const present = () => this.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('chat_turns', 'chat_scope')").get()!.n !== 0;
    if (!present()) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // SQLite leaves a dropped table's words in free pages unless it is told to overwrite them.
      if (present()) this.db.exec("PRAGMA secure_delete = ON; DELETE FROM chat_turns; DROP TABLE IF EXISTS chat_turns; DROP TABLE IF EXISTS chat_scope;");
      this.db.exec("COMMIT");
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // The build queue keeps its jobs in this same file.
  get database(): DatabaseSync {
    return this.db;
  }

  static open(stateDir: string): Ledger {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    return new Ledger(join(stateDir, "ledger.sqlite"));
  }

  readingFor(key: string): string | undefined {
    const row = this.db.prepare("SELECT reading_id FROM readings WHERE key = ?").get(key);
    return row ? String(row.reading_id) : undefined;
  }

  remember(key: string, readingId: string): void {
    this.db
      .prepare("INSERT INTO readings (key, reading_id) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET reading_id = excluded.reading_id")
      .run(key, readingId);
  }

  forgetReading(readingId: string): void {
    this.db.prepare("DELETE FROM readings WHERE reading_id = ?").run(readingId);
  }

  readingCount(): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM readings").get()!.n);
  }

  setting(name: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM settings WHERE name = ?").get(name);
    return row ? String(row.value) : undefined;
  }

  forgetSetting(name: string): void {
    this.db.prepare("DELETE FROM settings WHERE name = ?").run(name);
  }

  setSetting(name: string, value: string): void {
    this.db
      .prepare("INSERT INTO settings (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value")
      .run(name, value);
  }

  // Part durable-intake of TUBE-139: one write saves the update's words and moves the Telegram cursor, so no update is
  // ever past the cursor without its text saved, and one number is saved once. The words stay here, never in the kernel's file,
  // until the update's task ends.
  admitUpdate(bot: string, cursor: string, updateId: number, body: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const passed = Number(this.setting(cursor) ?? 0) > updateId;
      const saved = passed ? 0 : Number(this.db.prepare("INSERT OR IGNORE INTO pending_updates (bot, update_id, body) VALUES (?, ?, ?)").run(bot, updateId, body).changes);
      if (!passed) this.setSetting(cursor, String(updateId + 1));
      this.db.exec("COMMIT");
      return saved === 1;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // A cursor already past the update's number means Telegram delivered it again.
  updateSeen(cursor: string, updateId: number): boolean {
    return Number(this.setting(cursor) ?? 0) > updateId;
  }

  // A run of the update starts: if the run before it was inside a model turn when a restart cut it off, that is one cut-off. Returns how many.
  beginRun(bot: string, updateId: number): number {
    this.db.prepare("UPDATE pending_updates SET cuts = cuts + turn_open, turn_open = 0 WHERE bot = ? AND update_id = ?").run(bot, updateId);
    const row = this.db.prepare("SELECT cuts FROM pending_updates WHERE bot = ? AND update_id = ?").get(bot, updateId);
    return row ? Number(row.cuts) : 0;
  }

  // A command that cannot safely run twice (a briefing sent, a sweep) reaches its effect.
  // The words of any question this update claimed leave in the same write: once the mark is there the effect is never run again, so what it
  // would have run from must not outlive it.
  markEffect(bot: string, updateId: number, label: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE pending_updates SET effect = ? WHERE bot = ? AND update_id = ?").run(label, bot, updateId);
      this.db.prepare("UPDATE questions SET details = '{}' WHERE claimed_by = ? AND substr(scope, 1, ?) = ?").run(updateId, bot.length + 1, `${bot}:`);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // What an earlier run of the update started, when it reached an effect, so whether it finished is unknown.
  effectMarked(bot: string, updateId: number): string | undefined {
    const row = this.db.prepare("SELECT effect FROM pending_updates WHERE bot = ? AND update_id = ?").get(bot, updateId);
    return row && row.effect !== null ? String(row.effect) : undefined;
  }

  // The model turn of the run has ended, so a later run of the update is not one a restart cut off.
  turnEnded(bot: string, updateId: number): void {
    this.db.prepare("UPDATE pending_updates SET turn_open = 0 WHERE bot = ? AND update_id = ?").run(bot, updateId);
  }

  // The replies a finished run made and Telegram did not accept, kept so a later run sends those again and does not run the command again.
  // Cleared with the row.
  keepUnsent(bot: string, updateId: number, replies: string): void {
    this.db.prepare("UPDATE pending_updates SET unsent = ? WHERE bot = ? AND update_id = ?").run(replies, bot, updateId);
  }

  unsentOf(bot: string, updateId: number): string | undefined {
    const row = this.db.prepare("SELECT unsent FROM pending_updates WHERE bot = ? AND update_id = ?").get(bot, updateId);
    return row && row.unsent !== null ? String(row.unsent) : undefined;
  }

  turnBegun(bot: string, updateId: number): void {
    this.db.prepare("UPDATE pending_updates SET turn_open = 1 WHERE bot = ? AND update_id = ?").run(bot, updateId);
  }

  pendingUpdate(bot: string, updateId: number): string | undefined {
    const row = this.db.prepare("SELECT body FROM pending_updates WHERE bot = ? AND update_id = ?").get(bot, updateId);
    return row ? String(row.body) : undefined;
  }

  pendingUpdates(bot: string): { id: number; body: string }[] {
    return this.db
      .prepare("SELECT update_id, body FROM pending_updates WHERE bot = ? ORDER BY update_id")
      .all(bot)
      .map((row) => ({ id: Number(row.update_id), body: String(row.body) }));
  }

  deleteUpdate(bot: string, updateId: number): void {
    this.db.prepare("DELETE FROM pending_updates WHERE bot = ? AND update_id = ?").run(bot, updateId);
  }

  // Part durable-lookups of TUBE-139: a web or 30-day lookup in flight. `body` holds what the run needs again (the question, its fixed
  // choices and the conversation it began in) and `checkpoint` only what code wrote of its progress; both stay here, never in the
  // kernel's file, and both go when the lookup ends. One row per update, because an update starts at most one lookup.
  saveLookup(bot: string, updateId: number, body: string): void {
    this.db.prepare("INSERT OR IGNORE INTO pending_lookups (bot, update_id, body) VALUES (?, ?, ?)").run(bot, updateId, body);
  }

  lookupRow(bot: string, updateId: number): { body: string; checkpoint: string | undefined } | undefined {
    const row = this.db.prepare("SELECT body, checkpoint FROM pending_lookups WHERE bot = ? AND update_id = ?").get(bot, updateId);
    return row ? { body: String(row.body), checkpoint: row.checkpoint === null ? undefined : String(row.checkpoint) } : undefined;
  }

  // A run of the lookup starts: returns how many runs began before it, none of which ended it. A run that ended it deleted the row.
  beginLookupRun(bot: string, updateId: number): number {
    const row = this.db.prepare("UPDATE pending_lookups SET runs = runs + 1 WHERE bot = ? AND update_id = ? RETURNING runs").get(bot, updateId);
    return row ? Number(row.runs) - 1 : 0;
  }

  checkpointLookup(bot: string, updateId: number, checkpoint: string): void {
    this.db.prepare("UPDATE pending_lookups SET checkpoint = ? WHERE bot = ? AND update_id = ?").run(checkpoint, bot, updateId);
  }

  pendingLookups(bot: string): number[] {
    return this.db.prepare("SELECT update_id FROM pending_lookups WHERE bot = ? ORDER BY update_id").all(bot).map((row) => Number(row.update_id));
  }

  deleteLookup(bot: string, updateId: number): void {
    this.db.prepare("DELETE FROM pending_lookups WHERE bot = ? AND update_id = ?").run(bot, updateId);
  }

  deleteLookups(bot: string): void {
    this.db.prepare("DELETE FROM pending_lookups WHERE bot = ?").run(bot);
  }


  // Part durable-questions of TUBE-139: a question the owner is asked and may answer within ten minutes. One row per kind, the words and what a
  // yes would do as data in `details`, never in the kernel's file. Every operation names the scope the question was put in (bot, owner and, for a
  // deletion, the library), so a bot or owner set up afterwards cannot inherit it. A row is claimed by the one update that answers it, so a
  // replay of that update finds its own claim and no other can answer; its words are removed once the claim has read them, and the claim is
  // released in the write that removes the update.
  // A replay of the update that asked a question Telegram already accepted keeps that question, its ref and its deadline.
  askQuestion(q: { kind: string; scope: string; ref: string; details: string; expires: number; askedBy: number | undefined }): { ref: string; expires: number; kept: boolean } {
    const held = this.db.prepare("SELECT ref, expires, message, asked_by, scope FROM questions WHERE kind = ?").get(q.kind);
    if (held && q.askedBy !== undefined && Number(held.asked_by) === q.askedBy && held.scope === q.scope && held.message !== null) {
      return { ref: String(held.ref), expires: Number(held.expires), kept: true };
    }
    this.db.prepare("INSERT OR REPLACE INTO questions (kind, scope, ref, details, expires, message, asked_by, claimed_by) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)").run(q.kind, q.scope, q.ref, q.details, q.expires, q.askedBy ?? null);
    return { ref: q.ref, expires: q.expires, kept: false };
  }

  // Whether this bot's update put a question that Telegram accepted, so a replay of it has nothing left to show.
  askedAndShown(bot: string, update: number | undefined): boolean {
    return update !== undefined && this.db.prepare("SELECT 1 FROM questions WHERE asked_by = ? AND message IS NOT NULL AND substr(scope, 1, ?) = ?").get(update, bot.length + 1, `${bot}:`) !== undefined;
  }

  question(kind: string, scope: string): StoredQuestion | undefined {
    const row = this.db.prepare("SELECT kind, scope, ref, details, expires, message, claimed_by FROM questions WHERE kind = ? AND scope = ?").get(kind, scope);
    return row ? storedQuestion(row) : undefined;
  }

  questions(): StoredQuestion[] {
    return this.db.prepare("SELECT kind, scope, ref, details, expires, message, claimed_by FROM questions").all().map(storedQuestion);
  }

  // The number of the message that showed the question, so a yes typed before it is not taken for an answer.
  setQuestionMessage(kind: string, scope: string, message: number): void {
    this.db.prepare("UPDATE questions SET message = ? WHERE kind = ? AND scope = ? AND message IS NULL AND claimed_by IS NULL").run(message, kind, scope);
  }

  // One statement: the row is taken by the first update to claim it, and again by that same update, never by another or by the update that asked it.
  claimQuestion(kind: string, scope: string, claimant: number): StoredQuestion | undefined {
    const taken = this.db.prepare("UPDATE questions SET claimed_by = ? WHERE kind = ? AND scope = ? AND (claimed_by IS NULL OR claimed_by = ?) AND (asked_by IS NULL OR asked_by != ?)").run(claimant, kind, scope, claimant, claimant);
    return Number(taken.changes) === 1 ? this.question(kind, scope) : undefined;
  }

  // The words and doing of a question leave its row once they have been read, or when its ten minutes end; an empty row stays so a late yes is
  // told the question expired.
  scrubQuestion(kind: string, ref: string): void {
    this.db.prepare("UPDATE questions SET details = '{}' WHERE kind = ? AND ref = ?").run(kind, ref);
  }

  scrubClaimed(kind: string, scope: string, claimant: number): void {
    this.db.prepare("UPDATE questions SET details = '{}' WHERE kind = ? AND scope = ? AND claimed_by = ?").run(kind, scope, claimant);
  }

  // Closes an unclaimed question; the ref says which task to end.
  dropQuestion(kind: string, scope: string): string | undefined {
    const row = this.db.prepare("SELECT ref FROM questions WHERE kind = ? AND scope = ? AND claimed_by IS NULL").get(kind, scope);
    if (!row) return undefined;
    this.db.prepare("DELETE FROM questions WHERE kind = ? AND scope = ? AND claimed_by IS NULL").run(kind, scope);
    return String(row.ref);
  }

  // The claims an update made end with it, in the write that removes it, so neither outlives the other.
  finishUpdate(bot: string, updateId: number): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.deleteUpdate(bot, updateId);
      this.releaseQuestions(bot, updateId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  releaseQuestions(bot: string, claimant: number): void {
    this.db.prepare("DELETE FROM questions WHERE claimed_by = ? AND substr(scope, 1, ?) = ?").run(claimant, bot.length + 1, `${bot}:`);
  }

  // One statement, so the bot and a command beside it cannot both take the last
  // of a trial's limit.
  reserve(amount: number, limit: number): boolean {
    this.db.prepare("INSERT OR IGNORE INTO settings (name, value) VALUES ('trial_reserved', '0')").run();
    return (
      this.db
        .prepare(
          "UPDATE settings SET value = CAST(value AS INTEGER) + ? WHERE name = 'trial_reserved' AND CAST(value AS INTEGER) + ? <= ?",
        )
        .run(amount, amount, limit).changes === 1
    );
  }

  // A search is paid for the moment it is reserved, whether or not the provider answers. One
  // statement, so the bot and a command beside it cannot both take the last of the allowance.
  reserveSearch(now: number, limit: number, windowMs: number): boolean {
    this.db.prepare("DELETE FROM search_log WHERE at <= ?").run(now - windowMs);
    return this.db.prepare("INSERT INTO search_log (at) SELECT ? WHERE (SELECT COUNT(*) FROM search_log WHERE at > ?) < ?").run(now, now - windowMs, limit).changes === 1;
  }

  private lacksRoutineColumn(): boolean {
    return !this.db.prepare("PRAGMA table_info(search_log)").all().some((column) => column.name === "routine");
  }

  // Who is using one of the two services a web run needs, the public browser or the single 30-day engine connection, shared by the bot and
  // the timer through this file. Each service has its own hold, so a run that needs one never delays a question that needs the other.
  // A question typed in chat always takes its place; a routine's run takes it only when neither a question nor another routine holds that
  // service, and otherwise waits. A hold lapses after `ttlMs`, so a process that died holding one blocks nothing for long.
  // Returns the hold's token, which only its own release clears (a later question's hold is never cleared by an earlier one ending), or
  // who held it when a routine was refused, read in the same transaction as the refusal.
  holdWeb(service: WebService, who: "chat", now: number, ttlMs: number): { token: string };
  holdWeb(service: WebService, who: "routine", now: number, ttlMs: number): { token: string } | { blocker: "chat" | "routine" };
  holdWeb(service: WebService, who: "chat" | "routine", now: number, ttlMs: number): { token: string } | { blocker: "chat" | "routine" } {
    const token = randomUUID();
    const value = `${now + ttlMs}|${token}`;
    if (who === "chat") {
      this.setSetting(holdName(service, "chat"), value);
      return { token };
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const blocker = this.holdUntil(holdName(service, "chat")) > now ? "chat" : this.holdUntil(holdName(service, "routine")) > now ? "routine" : undefined;
      if (!blocker) this.setSetting(holdName(service, "routine"), value);
      this.db.exec("COMMIT");
      return blocker ? { blocker } : { token };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private holdUntil(name: string): number {
    return Number((this.setting(name) ?? "0").split("|")[0]);
  }

  // Whether a routine's run holds that service now: a question typed in chat that needs it waits for the run to end.
  routineHolding(service: WebService, now: number): boolean {
    return this.holdUntil(holdName(service, "routine")) > now;
  }

  // One conditional write, so a hold another connection took after this one lapsed is never cleared.
  releaseWeb(service: WebService, who: "chat" | "routine", token: string): void {
    this.db.prepare("UPDATE settings SET value = '0' WHERE name = ? AND value LIKE ?").run(holdName(service, who), `%|${token}`);
  }

  // A routine's search is taken only when the routines together have spent less than `routineLimit` and every search less than `limit`
  // in the window, in one statement; a routine can never use the share left for questions.
  reserveRoutineSearch(now: number, limit: number, routineLimit: number, windowMs: number): boolean {
    this.db.prepare("DELETE FROM search_log WHERE at <= ?").run(now - windowMs);
    return (
      this.db
        .prepare("INSERT INTO search_log (at, routine) SELECT ?, 1 WHERE (SELECT COUNT(*) FROM search_log WHERE at > ?) < ? AND (SELECT COUNT(*) FROM search_log WHERE at > ? AND routine = 1) < ?")
        .run(now, now - windowMs, limit, now - windowMs, routineLimit).changes === 1
    );
  }

  routineSearchesUsed(now: number, windowMs: number): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM search_log WHERE at > ? AND routine = 1").get(now - windowMs)!.n);
  }

  searchesUsed(now: number, windowMs: number): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM search_log WHERE at > ?").get(now - windowMs)!.n);
  }

  // When the oldest search in the window ages out, so a refusal can say when one is free again.
  nextSearchFree(now: number, windowMs: number): number | undefined {
    const row = this.db.prepare("SELECT MIN(at) AS at FROM search_log WHERE at > ?").get(now - windowMs);
    return row?.at === null || row?.at === undefined ? undefined : Number(row.at) + windowMs;
  }

  endTrial(): void {
    this.db.exec("DELETE FROM settings WHERE name = 'trial_reserved'");
  }

  check(model: string): CheckRecord | undefined {
    const row = this.db.prepare("SELECT suite, passed, at FROM checks WHERE model = ?").get(model);
    return row ? { suite: String(row.suite), passed: row.passed === 1, at: String(row.at) } : undefined;
  }

  recordCheck(model: string, suite: string, passed: boolean, at: string): void {
    this.db
      .prepare(
        "INSERT INTO checks (model, suite, passed, at) VALUES (?, ?, ?, ?) ON CONFLICT(model) DO UPDATE SET suite = excluded.suite, passed = excluded.passed, at = excluded.at",
      )
      .run(model, suite, passed ? 1 : 0, at);
  }

  // What a sweep last made of a message, so that it is not fetched, judged or
  // reported again.
  mail(id: string): string | undefined {
    const row = this.db.prepare("SELECT outcome FROM mail WHERE id = ?").get(id);
    return row ? String(row.outcome) : undefined;
  }

  recordMail(id: string, outcome: string): void {
    this.db
      .prepare("INSERT INTO mail (id, outcome) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET outcome = excluded.outcome")
      .run(id, outcome);
  }

  // What the last sweep made of a saved video, so that the same trouble is
  // reported once.
  video(id: string): string | undefined {
    const row = this.db.prepare("SELECT outcome FROM videos WHERE id = ?").get(id);
    return row ? String(row.outcome) : undefined;
  }

  recordVideo(id: string, outcome: string): void {
    this.db
      .prepare("INSERT INTO videos (id, outcome) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET outcome = excluded.outcome")
      .run(id, outcome);
  }

  // What a repair sweep did about a failed reading: the failure it last acted on (named
  // by reading-lite's last attempt), what came of it, how many failures of this reading it
  // has acted on, and how many tries this failure has had.
  repair(readingId: string): RepairRow | undefined {
    const row = this.db.prepare("SELECT failure, outcome, actions, tries FROM repairs WHERE reading_id = ?").get(readingId);
    return row
      ? { failure: String(row.failure), outcome: String(row.outcome), actions: Number(row.actions), tries: Number(row.tries) }
      : undefined;
  }

  recordRepair(readingId: string, row: RepairRow): void {
    this.db
      .prepare(
        `INSERT INTO repairs (reading_id, failure, outcome, actions, tries) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(reading_id) DO UPDATE SET failure = excluded.failure, outcome = excluded.outcome, actions = excluded.actions, tries = excluded.tries`,
      )
      .run(readingId, row.failure, row.outcome, row.actions, row.tries);
  }

  // A routine as the ledger holds it. A row written before routines has no prompt, so its
  // scope is the prompt; every write keeps scope equal to the prompt, which is what the
  // previous release reads.
  briefings(): BriefingDef[] {
    return this.db
      .prepare("SELECT definition FROM briefings ORDER BY position, name")
      .all()
      .map((row) => readRoutine(String(row.definition)));
  }

  // Runs `write` only while the routine is still the save a run began with (the same revision), and in the same write transaction as that check, so an
  // edit, deletion or replacement made through another connection cannot fall between the check and the write.
  whileUnchanged(def: BriefingDef, write: () => void): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = this.briefings().find((one) => one.name === def.name);
      const same = now !== undefined && now.rev === def.rev;
      if (same) write();
      this.db.exec("COMMIT");
      return same;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  saveBriefing(def: BriefingDef): void {
    const next = Number(this.db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS n FROM briefings").get()!.n);
    this.db
      .prepare(
        "INSERT INTO briefings (name, position, definition) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET definition = excluded.definition",
      )
      .run(def.name, next, JSON.stringify({ ...def, scope: def.prompt, rev: randomUUID() }));
  }

  // Gives each row written before routines a prompt, in one transaction. The Grok Build naming
  // rule used to sit in the writer's fixed instructions; it moves to the grok row's prompt.
  // A row that has a prompt is left alone, so running this again changes nothing.
  migrateRoutines(): void {
    const rows = this.db.prepare("SELECT name, definition FROM briefings").all();
    const old = rows.filter((row) => typeof (JSON.parse(String(row.definition)) as { prompt?: unknown }).prompt !== "string");
    if (old.length === 0) return;
    this.db.exec("BEGIN");
    try {
      for (const row of old) {
        const def = readRoutine(String(row.definition));
        const prompt = row.name === "grok" && !/never Cursor/i.test(def.prompt) ? `${def.prompt} ${GROK_NAMING_RULE}` : def.prompt;
        this.db.prepare("UPDATE briefings SET definition = ? WHERE name = ?").run(JSON.stringify({ ...def, prompt, scope: prompt }), String(row.name));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // The briefing and what was kept of it: its slots and its log of what was covered.
  deleteBriefing(name: string): void {
    this.db.prepare("DELETE FROM briefings WHERE name = ?").run(name);
    this.db.prepare("DELETE FROM briefing_slots WHERE name = ?").run(name);
    this.forgetSetting(digestSportsKey(name));
    this.forgetSetting(digestSpentKey(name));
    this.db.prepare("DELETE FROM briefing_log WHERE name = ?").run(name);
    this.db.prepare("DELETE FROM briefing_snapshots WHERE name = ?").run(name);
  }

  // One delivery is one row, keyed by the first message it was sent as; the snapshot lists every
  // message of it, which is how a reply to any of them finds it. Keeps the newest
  // SNAPSHOT_KEEP deliveries, none older than SNAPSHOT_DAYS. The key holds the
  // scope, so another bot's or gateway's entry with the same number is never replaced.
  addSnapshot(snapshot: BriefingSnapshot): void {
    this.db
      .prepare("INSERT OR REPLACE INTO briefing_snapshots (chat_id, message_id, provider, name, sent_at, snapshot) VALUES (?, ?, ?, ?, ?, ?)")
      .run(snapshot.chatId, snapshot.messageId, snapshot.provider, snapshot.name, snapshot.sentAt, JSON.stringify(snapshot));
    this.pruneSnapshots(Date.parse(snapshot.sentAt));
  }

  // Also run on a timer: a briefing is forgotten after its week though no new one comes.
  pruneSnapshots(now: number): void {
    this.db.prepare("DELETE FROM briefing_snapshots WHERE sent_at < ?").run(new Date(now - SNAPSHOT_DAYS * 86_400_000).toISOString());
    this.db
      .prepare("DELETE FROM briefing_snapshots WHERE rowid NOT IN (SELECT rowid FROM briefing_snapshots ORDER BY sent_at DESC, message_id DESC LIMIT ?)")
      .run(SNAPSHOT_KEEP);
  }

  // Newest first, of one scope only.
  snapshots(chatId: number, scope: string, since: string): BriefingSnapshot[] {
    return this.db
      .prepare("SELECT snapshot FROM briefing_snapshots WHERE chat_id = ? AND provider = ? AND sent_at >= ? ORDER BY sent_at DESC, message_id DESC")
      .all(chatId, scope, since)
      .map((row) => JSON.parse(String(row.snapshot)) as BriefingSnapshot);
  }

  // The conversation is kept for one gateway identity. When it changes (by the chat, by setup, or in the
  // configuration between runs) what was kept goes and the epoch moves, in one step, so
  // switching back never brings it back.
  reconcileChat(identity: string): void {
    const held = this.setting("chat_identity");
    if (held === identity) return;
    // Before company isolation was dropped the identity was company@gateway, or @gateway when the
    // setting could not be read. The same gateway under either form is the same conversation, so its
    // turns and briefing index move to the new key.
    if (held?.replace(/^[a-z0-9-]*@/, "") === identity && held !== identity) {
      this.db.exec("BEGIN");
      try {
        this.db.prepare("UPDATE settings SET value = REPLACE(value, ?, ?) WHERE name = 'chat_living'").run(held, identity);
        this.db.prepare("UPDATE briefing_snapshots SET provider = REPLACE(provider, ?, ?)").run(held, identity);
        this.db.prepare("UPDATE settings SET value = ? WHERE name = 'chat_identity'").run(identity);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
      return;
    }
    this.db.exec("BEGIN");
    try {
      if (held !== undefined) {
        // The conversation's file goes with its record: the bot deletes any file no record owns (chat/living.ts).
        this.db.prepare("DELETE FROM settings WHERE name = 'chat_living'").run();
        this.db
          .prepare("INSERT INTO settings (name, value) VALUES ('chat_epoch', '1') ON CONFLICT(name) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)")
          .run();
      }
      // Exchanges about a digest are conversation words too (chat/digest-turns.ts).
      this.db.prepare("DELETE FROM settings WHERE name = 'chat_digest_turns'").run();
      this.db.prepare("DELETE FROM settings WHERE name = 'chat_session'").run();
      this.db.prepare("INSERT INTO settings (name, value) VALUES ('chat_identity', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(identity);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // The random id Auto Router is given for the conversation `scope` names (bot, chat, gateway and
  // epoch, from chat/scope.ts). It is made from nothing about the chat or the person; another bot, chat
  // or gateway finds the held one is not its own and gets one of its own, and /new drops it.
  chatSession(scope: string): string {
    const held = this.setting("chat_session")?.split("\n");
    if (held?.[0] === scope && held[1]) return held[1];
    const id = randomUUID();
    this.setSetting("chat_session", `${scope}\n${id}`);
    return id;
  }

  renewChatSession(): void {
    this.db.prepare("DELETE FROM settings WHERE name = 'chat_session'").run();
  }

  // The model Auto Router last answered with, for the gateway that received that request. Each
  // gateway has its own, so a late answer on an old gateway never replaces the current one's.
  routedModel(gateway: string): string | undefined {
    return this.setting(`routed_model:${gateway}`) || undefined;
  }

  setRoutedModel(gateway: string, model: string | null): void {
    this.setSetting(`routed_model:${gateway}`, model ?? "");
  }

  slot(name: string, day: string): SlotRow | undefined {
    const row = this.db.prepare("SELECT state, attempts FROM briefing_slots WHERE name = ? AND day = ?").get(name, day);
    return row ? { state: String(row.state) as SlotRow["state"], attempts: Number(row.attempts) } : undefined;
  }

  setSlot(name: string, day: string, state: SlotRow["state"], attempts: number, at: string): void {
    this.db
      .prepare(
        "INSERT INTO briefing_slots (name, day, state, attempts, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name, day) DO UPDATE SET state = excluded.state, attempts = excluded.attempts, at = excluded.at",
      )
      .run(name, day, state, attempts, at);
  }

  addBriefingLog(row: BriefingLogRow): void {
    this.db
      .prepare("INSERT INTO briefing_log (name, day, sent_at, kind, entry) VALUES (?, ?, ?, ?, ?)")
      .run(row.name, row.day, row.sentAt, row.kind, JSON.stringify(row.entry));
  }

  // Newest first.
  briefingLog(name: string, since: string): BriefingLogRow[] {
    return this.db
      .prepare("SELECT name, day, sent_at, kind, entry FROM briefing_log WHERE name = ? AND sent_at >= ? ORDER BY sent_at DESC")
      .all(name, since)
      .map((row) => ({
        name: String(row.name),
        day: String(row.day),
        sentAt: String(row.sent_at),
        kind: String(row.kind) as BriefingLogRow["kind"],
        entry: JSON.parse(String(row.entry)) as BriefingLogEntry,
      }));
  }

  lastBriefingSent(name: string): string | null {
    const row = this.db.prepare("SELECT MAX(sent_at) AS at FROM briefing_log WHERE name = ?").get(name);
    return row?.at ? String(row.at) : null;
  }

  close(): void {
    this.db.close();
  }
}

export interface StoredQuestion {
  kind: string;
  scope: string;
  ref: string;
  details: string;
  expires: number;
  message: number | undefined;
  claimedBy: number | undefined;
}

function storedQuestion(row: Record<string, unknown>): StoredQuestion {
  return {
    kind: String(row.kind),
    scope: String(row.scope),
    ref: String(row.ref),
    details: String(row.details),
    expires: Number(row.expires),
    message: row.message === null ? undefined : Number(row.message),
    claimedBy: row.claimed_by === null ? undefined : Number(row.claimed_by),
  };
}
