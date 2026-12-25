import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export interface DbContext {
  sqlite: Database.Database;
  close: () => void;
}

const INIT_SQL = `
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  base_currency TEXT NOT NULL DEFAULT 'CNY',
  default_currency TEXT NOT NULL DEFAULT 'CNY',
  common_currencies_json TEXT NOT NULL DEFAULT '[]',
  pin_hash TEXT,
  pin_version INTEGER NOT NULL DEFAULT 0,
  ai_calls_today INTEGER NOT NULL DEFAULT 0,
  ai_calls_date TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_members_room ON members(room_id, sort_order);

CREATE TABLE IF NOT EXISTS expenses (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  client_request_id TEXT NOT NULL,
  title TEXT NOT NULL,
  occurred_on TEXT NOT NULL,
  category TEXT NOT NULL,
  split_mode TEXT NOT NULL,
  payer_id TEXT NOT NULL REFERENCES members(id),
  orig_currency TEXT NOT NULL,
  orig_amount_minor INTEGER NOT NULL,
  fx_rate REAL NOT NULL,
  fx_source TEXT NOT NULL DEFAULT 'live',
  base_amount_minor INTEGER NOT NULL,
  raw_text TEXT,
  note TEXT NOT NULL DEFAULT '',
  created_by_name TEXT NOT NULL,
  updated_by_name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE(room_id, client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_expenses_room_date ON expenses(room_id, occurred_on DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS expense_splits (
  id TEXT PRIMARY KEY,
  expense_id TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id),
  orig_share_minor INTEGER NOT NULL,
  base_share_minor INTEGER NOT NULL,
  extra_orig_minor INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_splits_expense ON expense_splits(expense_id);
CREATE INDEX IF NOT EXISTS idx_splits_member ON expense_splits(member_id);

CREATE TABLE IF NOT EXISTS settlements (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  client_request_id TEXT NOT NULL,
  from_member_id TEXT NOT NULL REFERENCES members(id),
  to_member_id TEXT NOT NULL REFERENCES members(id),
  base_amount_minor INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(room_id, client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_settlements_room ON settlements(room_id, created_at DESC);

CREATE TABLE IF NOT EXISTS room_custom_rates (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  currency TEXT NOT NULL,
  rate_to_base REAL NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (room_id, currency)
);

CREATE TABLE IF NOT EXISTS fx_rate_cache (
  base_currency TEXT NOT NULL,
  target_currency TEXT NOT NULL,
  rate_to_base REAL NOT NULL,
  fetched_at TEXT NOT NULL,
  provider TEXT NOT NULL,
  PRIMARY KEY (base_currency, target_currency)
);

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export function createDatabase(dbPath: string): DbContext {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.exec(INIT_SQL);

  return {
    sqlite,
    close: () => {
      sqlite.close();
    },
  };
}
