import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = join(__dirname, '..', 'data');
export const DB_PATH = join(DATA_DIR, 'map.sqlite');

let db: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (db) {
    return db;
  }

  mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  migrate(db);
  return db;
}

export function migrate(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS routes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS elevation_cache (
      key TEXT PRIMARY KEY,
      elevation REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS huts (
      id INTEGER PRIMARY KEY,
      osm_id TEXT NOT NULL UNIQUE,
      lng REAL NOT NULL,
      lat REAL NOT NULL,
      props TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS huts_rtree USING rtree(
      id,
      minX, maxX,
      minY, maxY
    );

    CREATE TABLE IF NOT EXISTS trails (
      id INTEGER PRIMARY KEY,
      osm_id TEXT NOT NULL UNIQUE,
      props TEXT NOT NULL,
      geometry TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS trails_rtree USING rtree(
      id,
      minX, maxX,
      minY, maxY
    );
  `);
}

export function withTransaction<T>(database: DatabaseSync, fn: () => T): T {
  database.exec('BEGIN');
  try {
    const result = fn();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
