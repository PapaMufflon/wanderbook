// Backs up the user's own data (tours, photo notes, chapters, hut research) to a small SQLite file.
// Map data is left out: scripts/import-geo.ts rebuilds it, and it is 99 % of the database.
// Tables are excluded by name, so a new table is backed up unless it is listed here.
//
//   node scripts/backup.mjs [--db data/map.sqlite] [--out backups] [--keep 30]
//
// Safe while the app is running: everything is read in one transaction.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const MAP_DATA = /^(huts|trails|roads|trailheads)(_rtree(_\w+)?)?$|^elevation_cache$|^sqlite_/;
const FILE = /^wanderbook-\d{4}-\d{2}-\d{2}\.sqlite$/;

const { values } = parseArgs({
  options: {
    db: { type: 'string', default: join(import.meta.dirname, '..', 'data', 'map.sqlite') },
    out: { type: 'string', default: join(import.meta.dirname, '..', 'data', 'backups') },
    keep: { type: 'string', default: '30' },
  },
});
const source = resolve(values.db);
const outDir = resolve(values.out);
const keep = Number(values.keep);
if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep must be a whole number of at least 1');
if (!existsSync(source)) throw new Error(`No database at ${source}`);

mkdirSync(outDir, { recursive: true });
const now = new Date();
const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
const target = join(outDir, `wanderbook-${day}.sqlite`);
const temp = `${target}.tmp`;
rmSync(temp, { force: true });

const quote = (name) => `"${name.replaceAll('"', '""')}"`;
const db = new DatabaseSync(temp, { enableForeignKeyConstraints: false });
const counts = [];
try {
  db.prepare('ATTACH ? AS src').run(source);
  db.exec('BEGIN');
  const objects = db
    .prepare('SELECT type, name, tbl_name, sql FROM src.sqlite_master WHERE sql IS NOT NULL')
    .all()
    .filter((object) => !MAP_DATA.test(object.tbl_name));
  const tables = objects.filter((object) => object.type === 'table');
  if (!tables.some((table) => table.name === 'routes')) throw new Error('The database has no routes table');
  for (const { name, sql } of tables) {
    db.exec(sql);
    db.exec(`INSERT INTO main.${quote(name)} SELECT * FROM src.${quote(name)}`);
    const count = (schema) => db.prepare(`SELECT count(*) AS n FROM ${schema}.${quote(name)}`).get().n;
    if (count('main') !== count('src')) throw new Error(`Row counts differ for ${name}`);
    counts.push(`${name} ${count('main')}`);
  }
  for (const object of objects.filter((o) => o.type !== 'table')) db.exec(object.sql);
  db.exec('COMMIT');
  const check = db.prepare('PRAGMA main.integrity_check').get().integrity_check;
  if (check !== 'ok') throw new Error(`Integrity check failed: ${check}`);
  db.close();
} catch (err) {
  db.close();
  rmSync(temp, { force: true });
  throw err;
}
renameSync(temp, target);

for (const name of readdirSync(outDir).filter((n) => FILE.test(n)).sort().slice(0, -keep)) {
  rmSync(join(outDir, name));
}
console.log(`${now.toISOString()} ${target} (${(statSync(target).size / 1e6).toFixed(1)} MB): ${counts.join(', ')}`);
