// What the chat remembers between messages, kept in two separate places: the
// exchanges (what was said, word for word) and the topics (typed references: only
// the kind and the briefing it came from, never a transcript or words taken from
// one). A message carries the recent exchanges whole; the topic only says which briefing a run of them began with).
// Both are scoped to one bot, chat and provider identity, and nothing is read
// across a provider change. On disk they live in the ledger's file; in RAM mode
// they live in a database that goes with the process.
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
  CREATE TABLE IF NOT EXISTS chat_topics (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, kind TEXT NOT NULL, snapshot INTEGER, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS chat_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, topic INTEGER NOT NULL, user_message INTEGER NOT NULL, reply_message INTEGER NOT NULL, user_text TEXT NOT NULL, reply_text TEXT NOT NULL, at INTEGER NOT NULL);
`;
export const CLEAR_CHAT = "DELETE FROM chat_turns; DELETE FROM chat_topics; DELETE FROM chat_scope;";

export interface Topic {
  id: number;
  chatId: number;
  kind: "chat" | "briefing";
  // The Telegram message number of the briefing this topic is about.
  snapshot: number | null;
  at: number;
}

export interface Turn {
  id: number;
  topic: number;
  // Telegram's numbers for the owner's message and for the reply that was sent.
  userMessage: number;
  replyMessage: number;
  user: string;
  reply: string;
  at: number;
}

export class ChatMemory {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(CHAT_SCHEMA);
  }

  static ram(): ChatMemory {
    return new ChatMemory(new DatabaseSync(":memory:"));
  }

  // Everything kept belongs to one bot, chat and provider, named by `key`. Asked
  // for another, the old one's turns are gone for good: switching back does not
  // bring them back.
  scope(key: string): void {
    const held = this.db.prepare("SELECT provider FROM chat_scope WHERE id = 1").get();
    if (held && String(held.provider) === key) return;
    this.clear();
    this.db.prepare("INSERT INTO chat_scope (id, provider) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET provider = excluded.provider").run(key);
  }

  // /new, and a provider change: no turn and no topic survives.
  clear(): void {
    this.db.exec("DELETE FROM chat_turns; DELETE FROM chat_topics;");
  }

  // Run on every read and on a timer, so nothing outlives its day because the owner went quiet.
  expire(now: number): void {
    this.db.prepare("DELETE FROM chat_turns WHERE at < ?").run(now - CHAT_LIMITS.ttlMs);
    this.db.prepare("DELETE FROM chat_topics WHERE at < ?").run(now - CHAT_LIMITS.ttlMs);
    this.db.exec("DELETE FROM chat_topics WHERE snapshot IS NULL AND id NOT IN (SELECT topic FROM chat_turns)");
  }

  // Newest topic first, and only the ones still holding turns or a briefing.
  topics(chatId: number, now: number): Topic[] {
    this.expire(now);
    return this.db
      .prepare("SELECT id, chat_id, kind, snapshot, at FROM chat_topics WHERE chat_id = ? ORDER BY at DESC, id DESC")
      .all(chatId)
      .map((row) => ({
        id: Number(row.id),
        chatId: Number(row.chat_id),
        kind: String(row.kind) as Topic["kind"],
        snapshot: row.snapshot === null ? null : Number(row.snapshot),
        at: Number(row.at),
      }));
  }

  // Oldest first; only exchanges whose question came before `before` was sent. A reply that
  // came after it had not been read yet, so such a turn carries the question alone.
  turns(chatId: number, now: number, before = Number.MAX_SAFE_INTEGER): Turn[] {
    this.expire(now);
    return this.db
      .prepare("SELECT id, topic, user_message, reply_message, user_text, reply_text, at FROM chat_turns WHERE chat_id = ? AND user_message < ? ORDER BY user_message ASC")
      .all(chatId, before)
      .map((row) => ({
        id: Number(row.id),
        topic: Number(row.topic),
        userMessage: Number(row.user_message),
        replyMessage: Number(row.reply_message),
        user: String(row.user_text),
        reply: Number(row.reply_message) < before ? String(row.reply_text) : "",
        at: Number(row.at),
      }));
  }

  openTopic(chatId: number, kind: Topic["kind"], snapshot: number | null, now: number): number {
    const run = this.db.prepare("INSERT INTO chat_topics (chat_id, kind, snapshot, at) VALUES (?, ?, ?, ?)").run(chatId, kind, snapshot, now);
    return Number(run.lastInsertRowid);
  }

  // A completed exchange: written only once the reply is sent, so its number is known.
  record(chatId: number, topic: number, turn: Omit<Turn, "id" | "topic">, now: number): void {
    if (!this.db.prepare("SELECT 1 FROM chat_topics WHERE id = ?").get(topic)) return;
    this.db.prepare("UPDATE chat_topics SET at = ? WHERE id = ?").run(now, topic);
    this.db
      .prepare("INSERT INTO chat_turns (chat_id, topic, user_message, reply_message, user_text, reply_text, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(chatId, topic, turn.userMessage, turn.replyMessage, turn.user, turn.reply, turn.at);
    this.db
      .prepare("DELETE FROM chat_turns WHERE chat_id = ? AND id NOT IN (SELECT id FROM chat_turns WHERE chat_id = ? ORDER BY user_message DESC LIMIT ?)")
      .run(chatId, chatId, CHAT_LIMITS.exchanges);
    this.db.exec("DELETE FROM chat_topics WHERE snapshot IS NULL AND id NOT IN (SELECT topic FROM chat_turns)");
  }
}
