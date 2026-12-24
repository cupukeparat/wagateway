import { DatabaseSync } from 'node:sqlite';

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT UNIQUE,
      session TEXT NOT NULL,
      phone TEXT NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      wa_id TEXT,
      sent_day TEXT,
      created_at INTEGER NOT NULL,
      not_before INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      sent_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS messages_queue ON messages (session, status, not_before);
    CREATE INDEX IF NOT EXISTS messages_wa ON messages (wa_id);
    CREATE INDEX IF NOT EXISTS messages_phone ON messages (phone, created_at);
    CREATE TABLE IF NOT EXISTS opt_outs (phone TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS bot_state (conversation_id INTEGER PRIMARY KEY, misses INTEGER NOT NULL, last_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS order_state (conversation_id INTEGER PRIMARY KEY, data TEXT NOT NULL, last_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS order_notices (id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS bot_handled (message_id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
  `);
  return db;
}
