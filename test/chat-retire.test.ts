import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "../src/ledger.js";

// Intent: the captain's answer on the living-chat plan retires `chat_turns` with a migration that deletes its rows, so no word of an old
// conversation stays in the ledger file or beside it.
test("opening a ledger that still has the old chat tables deletes their words from the file and drops the tables", () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-retire-"));
  try {
    const old = new DatabaseSync(join(dir, "ledger.sqlite"));
    old.exec("PRAGMA journal_mode = WAL");
    old.exec("CREATE TABLE chat_scope (id INTEGER PRIMARY KEY CHECK (id = 1), provider TEXT NOT NULL); CREATE TABLE chat_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, snapshot INTEGER, user_message INTEGER NOT NULL, reply_message INTEGER NOT NULL, user_text TEXT NOT NULL, reply_text TEXT NOT NULL, at INTEGER NOT NULL, subject TEXT)");
    old.prepare("INSERT INTO chat_scope (id, provider) VALUES (1, 'k')").run();
    old.prepare("INSERT INTO chat_turns (chat_id, snapshot, user_message, reply_message, user_text, reply_text, at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(7001, null, 10, 11, "my sister is called Ottoline", "A lovely name.", 1_800_000_000_000);
    old.close();

    const store = Ledger.open(dir);
    const tables = store.database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('chat_turns', 'chat_scope')").all();
    store.close();

    assert.deepEqual(tables, []);
    for (const name of readdirSync(dir)) assert.ok(!readFileSync(join(dir, name)).includes("Ottoline"), `${name} still holds the words`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
