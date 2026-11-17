// SQLite storage (Node built-in node:sqlite). Original PDFs live on disk; everything else here.
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { config } from './config.ts';

export const db = new DatabaseSync(path.join(config.dataDir, 'paper-reader.sqlite'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pw TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS docs (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL, filename TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
  pages INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, progress TEXT, error TEXT, kind TEXT,
  locked INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS doc_structure (doc_id TEXT PRIMARY KEY REFERENCES docs(id) ON DELETE CASCADE, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS page_items (doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE, page INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (doc_id, page));
CREATE TABLE IF NOT EXISTS chunks (
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE, id TEXT NOT NULL, ord INTEGER NOT NULL,
  section TEXT, title TEXT NOT NULL, sids TEXT NOT NULL, status TEXT NOT NULL, error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (doc_id, id));
CREATE TABLE IF NOT EXISTS translations (
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE, sid TEXT NOT NULL, text TEXT NOT NULL,
  version INTEGER NOT NULL, flags TEXT NOT NULL, note TEXT, rev INTEGER NOT NULL, PRIMARY KEY (doc_id, sid));
CREATE TABLE IF NOT EXISTS glossary (doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE, term TEXT NOT NULL, ko TEXT NOT NULL, PRIMARY KEY (doc_id, term));
CREATE TABLE IF NOT EXISTS doc_tasks (doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE, kind TEXT NOT NULL, status TEXT NOT NULL, error TEXT, PRIMARY KEY (doc_id, kind));
CREATE TABLE IF NOT EXISTS summaries (
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE, node TEXT NOT NULL, ord INTEGER NOT NULL,
  status TEXT NOT NULL, error TEXT, json TEXT, rev INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (doc_id, node));
CREATE TABLE IF NOT EXISTS annotations (
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE, id TEXT NOT NULL, json TEXT NOT NULL,
  updated_at INTEGER NOT NULL, rev INTEGER NOT NULL, PRIMARY KEY (doc_id, id));
CREATE TABLE IF NOT EXISTS reading_state (doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE, user_id TEXT NOT NULL, sid TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (doc_id, user_id));
`);

// --- additive migrations (older databases) ---
const addColumn = (table: string, col: string, def: string) => {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
};
addColumn('translations', 'engine', 'TEXT');          // 'anthropic' | 'local' | 'mock' | 'claude-code'
addColumn('docs', 'engine_pref', "TEXT DEFAULT 'auto'"); // 'claude-code' = reserved for the Claude Code skill
db.exec(`CREATE TABLE IF NOT EXISTS fixes (
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE, target TEXT NOT NULL, id TEXT NOT NULL,
  kind TEXT NOT NULL, text TEXT NOT NULL, note TEXT, rev INTEGER NOT NULL, PRIMARY KEY (doc_id, target, id))`);
db.exec('PRAGMA busy_timeout = 5000');

export const now = () => Date.now();

/** Increment and return the document revision counter (used for incremental sync). */
export function bumpRev(docId: string): number {
  const row = db.prepare('UPDATE docs SET rev = rev + 1 WHERE id = ? RETURNING rev').get(docId) as { rev: number } | undefined;
  return row?.rev ?? 0;
}

export function tx<T>(fn: () => T): T {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
