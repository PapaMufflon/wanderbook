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

    CREATE TABLE IF NOT EXISTS image_notes (
      route_id TEXT NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      note TEXT NOT NULL,
      PRIMARY KEY (route_id, name)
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

    -- What Claude found on the web about a hut. Keyed by OSM id, not huts.id, so it
    -- survives a re-import of the huts.
    CREATE TABLE IF NOT EXISTS hut_research (
      osm_id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      researched_at TEXT NOT NULL
    );

    -- Failed background research runs, so the worker can retry a hut later but not forever.
    CREATE TABLE IF NOT EXISTS hut_research_failures (
      osm_id TEXT PRIMARY KEY,
      failed_at TEXT NOT NULL,
      error TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS trailheads (
      id INTEGER PRIMARY KEY,
      osm_id TEXT NOT NULL UNIQUE,
      lng REAL NOT NULL,
      lat REAL NOT NULL,
      props TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS trailheads_rtree USING rtree(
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

    -- Walkable roads (no SAC grade): with the trails, the routing network.
    CREATE TABLE IF NOT EXISTS roads (
      id INTEGER PRIMARY KEY,
      osm_id TEXT NOT NULL UNIQUE,
      props TEXT NOT NULL,
      geometry TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS roads_rtree USING rtree(
      id,
      minX, maxX,
      minY, maxY
    );

    -- Text chapters of the book before (front) and after (back) the tours. None are fixed:
    -- the author adds and removes them. notes is a JSON research outline (ResearchItem[]).
    CREATE TABLE IF NOT EXISTS chapters (
      id TEXT PRIMARY KEY,
      section TEXT NOT NULL CHECK (section IN ('front', 'back')),
      position INTEGER NOT NULL,
      title TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '[]',
      done INTEGER NOT NULL DEFAULT 0,
      target_chars INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  // Book order of the tours. A column, not part of the payload, so whole-route saves
  // (the map, the route assistant, MCP save_tour) never overwrite it.
  const routeColumns = database.prepare('PRAGMA table_info(routes)').all() as Array<{
    name: string;
  }>;
  if (!routeColumns.some((column) => column.name === 'position')) {
    withTransaction(database, () => {
      database.exec('ALTER TABLE routes ADD COLUMN position INTEGER');
      const ids = database
        .prepare('SELECT id FROM routes ORDER BY created_at ASC, id ASC')
        .all() as Array<{ id: string }>;
      const update = database.prepare('UPDATE routes SET position = ? WHERE id = ?');
      ids.forEach((row, index) => update.run(index, row.id));
    });
  }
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

/** Tests: make getDb() return this database (e.g. an in-memory one), or forget it with null. */
export function setDbForTesting(database: DatabaseSync | null): void {
  db = database;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
