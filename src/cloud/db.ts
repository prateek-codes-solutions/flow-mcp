// UGC Ad Maker Cloud: the SQLite database (node:sqlite, built into Node). Schema from docs/cloud-plan.md; each entry
// of MIGRATIONS runs once, in order, and is recorded in the migrations table.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

const MIGRATIONS = [
  `CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL, disabled INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE invites(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);
   CREATE TABLE brands(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, created INTEGER NOT NULL);
   CREATE TABLE user_brands(user_id INTEGER NOT NULL, brand_id INTEGER NOT NULL, PRIMARY KEY(user_id, brand_id));
   -- AUTOINCREMENT: an id is never reused, so a new account can never inherit a deleted one's Chrome profile folder.
   CREATE TABLE accounts(id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id INTEGER NOT NULL, label TEXT NOT NULL, position INTEGER NOT NULL,
     signed_in INTEGER NOT NULL DEFAULT 0, credits INTEGER NULL, checked INTEGER NULL, last_used INTEGER NULL, message TEXT NULL);
   CREATE TABLE codes(code_hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('ads','days')), amount INTEGER NOT NULL, created INTEGER NOT NULL,
     expires INTEGER NULL, redeemed_by INTEGER NULL, redeemed_at INTEGER NULL, note TEXT NULL);
   CREATE TABLE entitlements(user_id INTEGER PRIMARY KEY, ads_left INTEGER NOT NULL DEFAULT 0, until INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE jobs(id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, brand_id INTEGER NOT NULL, status TEXT NOT NULL, phase TEXT NOT NULL,
     input TEXT NOT NULL, plan TEXT NULL, script TEXT NULL, accounts TEXT NULL, credits_used INTEGER NOT NULL DEFAULT 0,
     charged INTEGER NOT NULL DEFAULT 0, refunded INTEGER NOT NULL DEFAULT 0, result TEXT NULL, error TEXT NULL, progress TEXT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL);
   CREATE INDEX jobs_user ON jobs(user_id, created);
   CREATE INDEX jobs_status ON jobs(status);`,
  // When the ad was started (confirmed); NULL when it never was, or ended with nothing spent. This is what the daily limit counts.
  `ALTER TABLE jobs ADD COLUMN confirmed INTEGER NULL;
   UPDATE jobs SET confirmed = created WHERE status = 'done' OR credits_used > 0 OR charged = 1;`,
  // An ID and password made by the owner, and who may make them. pass is "salt:scrypt", never the password.
  `ALTER TABLE users ADD COLUMN login TEXT NULL;
   ALTER TABLE users ADD COLUMN pass TEXT NULL;
   ALTER TABLE users ADD COLUMN admin INTEGER NOT NULL DEFAULT 0;
   CREATE UNIQUE INDEX users_login ON users(login);`,
  // On the owner's server: friends who have their own container.
  `CREATE TABLE friends(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, login TEXT NOT NULL, sandbox TEXT NOT NULL UNIQUE,
     url TEXT NOT NULL, off INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);`,
  `ALTER TABLE sessions ADD COLUMN media_hash TEXT NULL;
   CREATE INDEX sessions_media ON sessions(media_hash);`,
];

export function openDb(file: string): Db {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec("CREATE TABLE IF NOT EXISTS migrations(id INTEGER PRIMARY KEY, at INTEGER NOT NULL)");
  const done = Number((db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM migrations").get() as { n: number }).n);
  for (let i = done; i < MIGRATIONS.length; i++) {
    tx(db, () => {
      db.exec(MIGRATIONS[i]);
      db.prepare("INSERT INTO migrations(id, at) VALUES (?, ?)").run(i + 1, Date.now());
    });
  }
  return db;
}

// Runs fn in one write transaction (BEGIN IMMEDIATE takes the write lock up front, so the admin CLI and the server never
// interleave). Not re-entrant: never call tx inside tx.
export function tx<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;
export const one = (db: Db, sql: string, ...args: (string | number | null)[]): Row | undefined => db.prepare(sql).get(...args) as Row | undefined;
export const all = (db: Db, sql: string, ...args: (string | number | null)[]): Row[] => db.prepare(sql).all(...args) as Row[];
export const run = (db: Db, sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
