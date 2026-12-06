import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS hosts (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  host_id TEXT NOT NULL REFERENCES hosts(id), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS login_codes (
  code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS spaces (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('personal', 'team')),
  name TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS members (
  space_id TEXT NOT NULL REFERENCES spaces(id), user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  PRIMARY KEY (space_id, user_id));
CREATE TABLE IF NOT EXISTS invites (
  code_hash TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id),
  created_by TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL, used_by TEXT);
CREATE TABLE IF NOT EXISTS streams (
  id INTEGER PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id),
  host_id TEXT NOT NULL REFERENCES hosts(id), provider TEXT NOT NULL, path TEXT NOT NULL,
  gen INTEGER NOT NULL, size INTEGER NOT NULL, project TEXT,
  UNIQUE (space_id, host_id, provider, path));
CREATE TABLE IF NOT EXISTS chunks (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, space_id TEXT NOT NULL,
  stream_id INTEGER NOT NULL REFERENCES streams(id),
  gen INTEGER NOT NULL, offset INTEGER NOT NULL, raw_len INTEGER NOT NULL,
  codec TEXT NOT NULL, enc TEXT NOT NULL, key_id TEXT,
  blob_key TEXT NOT NULL, blob_len INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_chunks_space_seq ON chunks(space_id, seq);
CREATE INDEX IF NOT EXISTS idx_chunks_stream ON chunks(stream_id, gen);
`;

/** Columns added for end-to-end encryption; a database created before them gains them on open. */
const ADDED_COLUMNS = [
  ['users', 'key_check'], ['login_codes', 'wrapped_key'], ['invites', 'wrapped_key'],
  ['members', 'wrapped_key'], ['chunks', 'meta'],
] as const;

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  for (const [table, column] of ADDED_COLUMNS) {
    const existing = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!existing.some((row) => row.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
  }
  return db;
}

/** Runs `fn` in one write transaction and rolls back when it throws. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
