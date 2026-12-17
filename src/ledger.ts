import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface CheckRecord {
  suite: string;
  passed: boolean;
  at: string;
}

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
    `);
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

  setSetting(name: string, value: string): void {
    this.db
      .prepare("INSERT INTO settings (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value")
      .run(name, value);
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

  close(): void {
    this.db.close();
  }
}
