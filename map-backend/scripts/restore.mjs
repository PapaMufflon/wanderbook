// Puts the tables of a backup (scripts/backup.mjs) back into the database, replacing what is there.
// Map data is not touched. Stop the app first.
//
//   node scripts/restore.mjs <backup.sqlite> [--db data/map.sqlite]
//
// Into a new database: start the app once so it creates the tables, stop it, restore, then load
// the map data with `npm run import-geo`.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { db: { type: 'string', default: join(import.meta.dirname, '..', 'data', 'map.sqlite') } },
});
if (positionals.length !== 1) throw new Error('Usage: node scripts/restore.mjs <backup.sqlite> [--db <file>]');
const backup = resolve(positionals[0]);
const target = resolve(values.db);
for (const file of [backup, target]) if (!existsSync(file)) throw new Error(`No file at ${file}`);

const quote = (name) => `"${name.replaceAll('"', '""')}"`;
const db = new DatabaseSync(target, { enableForeignKeyConstraints: false });
db.prepare('ATTACH ? AS backup').run(backup);
db.exec('BEGIN IMMEDIATE');
try {
  const tables = db.prepare("SELECT name FROM backup.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  for (const { name } of tables) {
    const columns = db.prepare(`PRAGMA backup.table_info(${quote(name)})`).all().map((c) => quote(c.name)).join(', ');
    db.exec(`DELETE FROM main.${quote(name)}`);
    db.exec(`INSERT INTO main.${quote(name)} (${columns}) SELECT ${columns} FROM backup.${quote(name)}`);
    console.log(`${name}: ${db.prepare(`SELECT count(*) AS n FROM main.${quote(name)}`).get().n}`);
  }
  if (db.prepare('PRAGMA main.foreign_key_check').all().length > 0) throw new Error('The restored rows do not fit together');
  db.exec('COMMIT');
} catch (err) {
  db.exec('ROLLBACK');
  throw err;
}
db.close();
