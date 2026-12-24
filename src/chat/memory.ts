// What the chat remembers between messages: the exchanges (what was said, word for word),
// each marked with the briefing it replied to or named, if any, so "the digest" keeps
// meaning the one the conversation last picked. Scoped to one bot, chat and gateway
// identity, and nothing is read across a change of gateway; a change of model, even of company, keeps it. On disk they live in the
// ledger's file; in RAM mode they live in a database that goes with the process.
import { DatabaseSync } from "node:sqlite";

export const CHAT_LIMITS = {
  // Completed exchanges kept per chat.
  exchanges: 12,
  ttlMs: 24 * 3_600_000,
  // What one request may carry of all of it, in bytes.
  carryBytes: 8 * 1024,
} as const;

// The ledger creates these too, so a change of model setting can clear them from the command line.
export const CHAT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS chat_scope (id INTEGER PRIMARY KEY CHECK (id = 1), provider TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS chat_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, snapshot INTEGER, user_message INTEGER NOT NULL, reply_message INTEGER NOT NULL, user_text TEXT NOT NULL, reply_text TEXT NOT NULL, at INTEGER NOT NULL, subject TEXT);
`;
export const CLEAR_CHAT = "DELETE FROM chat_turns; DELETE FROM chat_scope;";

export interface Turn {
  id: number;
  // The Telegram message number of the briefing this exchange replied to or named, if any.
  snapshot: number | null;
  // Telegram's numbers for the owner's message and for the reply that was sent.
  userMessage: number;
  replyMessage: number;
  user: string;
  reply: string;
  at: number;
  // The public subject of a lookup this exchange was, written by code from the query that was sent; null for any other exchange.
  subject: string | null;
}

// What a slow answer must still match when it is written: nothing may be kept after /new or a change of gateway.
export interface Guard {
  epoch: number;
  scope: string;
  // The company set that may read what the answer fetches (a fixed model's company, or "any"). A lookup
  // that began under another is not sent on: the completed conversation is kept, the pending work is not.
  reader?: string;
}

export class ChatMemory {
  private readonly db: DatabaseSync;
  // Moves on every clear, so an answer that was being written when /new came is not kept.
  private cleared = 0;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(CHAT_SCHEMA);
    // A table made before the subject was kept has no such column.
    if (!this.db.prepare("PRAGMA table_info(chat_turns)").all().some((column) => column.name === "subject")) this.db.exec("ALTER TABLE chat_turns ADD COLUMN subject TEXT");
  }

  static ram(): ChatMemory {
    return new ChatMemory(new DatabaseSync(":memory:"));
  }

  get epoch(): number {
    return this.cleared;
  }

  // Everything kept belongs to one bot, chat and gateway, named by `key`. Asked
  // for another, the old one's turns are gone for good: switching back does not
  // bring them back.
  // True when the turns were dropped because the scope is another one.
  scope(key: string): boolean {
    const held = this.db.prepare("SELECT provider FROM chat_scope WHERE id = 1").get();
    if (held && String(held.provider) === key) return false;
    this.clear();
    this.db.prepare("INSERT INTO chat_scope (id, provider) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET provider = excluded.provider").run(key);
    return true;
  }

  // /new, and a change of gateway: no turn survives.
  clear(): void {
    this.cleared++;
    this.db.exec("DELETE FROM chat_turns;");
  }

  // Run on every read and on a timer, so nothing outlives its day because the owner went quiet.
  expire(now: number): void {
    this.db.prepare("DELETE FROM chat_turns WHERE at < ?").run(now - CHAT_LIMITS.ttlMs);
  }

  // Oldest first; only exchanges whose question came before `before` was sent. A reply that
  // came after it had not been read yet, so such a turn carries the question alone.
  turns(chatId: number, now: number, before = Number.MAX_SAFE_INTEGER): Turn[] {
    this.expire(now);
    return this.db
      .prepare("SELECT id, snapshot, user_message, reply_message, user_text, reply_text, at, subject FROM chat_turns WHERE chat_id = ? AND user_message < ? ORDER BY user_message ASC")
      .all(chatId, before)
      .map((row) => ({
        id: Number(row.id),
        snapshot: row.snapshot === null ? null : Number(row.snapshot),
        userMessage: Number(row.user_message),
        replyMessage: Number(row.reply_message),
        user: String(row.user_text),
        reply: Number(row.reply_message) < before ? String(row.reply_text) : "",
        at: Number(row.at),
        // A reply not yet visible to the incoming message has not become the active topic either.
        subject: row.subject === null || Number(row.reply_message) >= before ? null : String(row.subject),
      }));
  }

  // A completed exchange: written only once the reply is sent, so its number is known. With a guard,
  // it is dropped when /new or a change of gateway came while it was being answered.
  record(chatId: number, turn: Omit<Turn, "id" | "subject"> & { subject?: string | null }, guard?: Guard): void {
    if (guard) {
      const held = this.db.prepare("SELECT provider FROM chat_scope WHERE id = 1").get();
      if (guard.epoch !== this.cleared || !held || String(held.provider) !== guard.scope) return;
    }
    this.db
      .prepare("INSERT INTO chat_turns (chat_id, snapshot, user_message, reply_message, user_text, reply_text, at, subject) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(chatId, turn.snapshot, turn.userMessage, turn.replyMessage, turn.user, turn.reply, turn.at, turn.subject ?? null);
    this.db
      .prepare("DELETE FROM chat_turns WHERE chat_id = ? AND id NOT IN (SELECT id FROM chat_turns WHERE chat_id = ? ORDER BY user_message DESC LIMIT ?)")
      .run(chatId, chatId, CHAT_LIMITS.exchanges);
  }
}
