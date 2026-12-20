import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrate } from './db.js';
import { hutResearchProgress, pickNextHut, recordFailure, runStep } from './hut-research-worker.js';
import { ClaudeNotFoundError, fadeHut, unfadeHut } from './routes/hut-research.js';

const NOW = new Date('2026-12-12T12:00:00Z');
const HOUR = 60 * 60 * 1000;

function setup(huts: Array<{ osmId: string; operator?: string }>): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  const insert = db.prepare('INSERT INTO huts (osm_id, lng, lat, props) VALUES (?, 11, 47, ?)');
  for (const hut of huts) {
    insert.run(hut.osmId, JSON.stringify({ name: `Hut ${hut.osmId}`, operator: hut.operator }));
  }
  return db;
}

/** Up-to-date research; outdated research lacks fields added since, such as totalBeds. */
function addResearch(db: DatabaseSync, osmId: string, data: object = { totalBeds: null }): void {
  db.prepare(
    `INSERT INTO hut_research (osm_id, data, researched_at) VALUES (?, ?, ?)
     ON CONFLICT(osm_id) DO UPDATE SET data = excluded.data`,
  ).run(osmId, JSON.stringify(data), NOW.toISOString());
}

function failures(db: DatabaseSync): Array<{ osm_id: string; attempts: number }> {
  return db.prepare('SELECT osm_id, attempts FROM hut_research_failures ORDER BY osm_id').all() as Array<{
    osm_id: string;
    attempts: number;
  }>;
}

test('skips researched huts and huts without an operator', () => {
  const db = setup([
    { osmId: 'node/1', operator: 'DAV Sektion München' },
    { osmId: 'node/2' },
    { osmId: 'node/3', operator: '  ' },
    { osmId: 'node/4', operator: 'Familie Huber' },
  ]);
  addResearch(db, 'node/1');
  assert.deepEqual(pickNextHut(db, NOW), { osmId: 'node/4', name: 'Hut node/4', remaining: 1 });
  addResearch(db, 'node/4');
  assert.equal(pickNextHut(db, NOW), null);
});

test('researches outdated research again, before huts with none', () => {
  const db = setup([
    { osmId: 'node/1', operator: 'A' },
    { osmId: 'node/2', operator: 'B' },
    { osmId: 'node/3', operator: 'C' },
  ]);
  addResearch(db, 'node/2', { dormBeds: 0, roomBeds: 0 });
  addResearch(db, 'node/3', { totalBeds: 0 });
  assert.deepEqual(pickNextHut(db, NOW), { osmId: 'node/2', name: 'Hut node/2', remaining: 2 });
  assert.deepEqual(
    (({ researched, total }) => ({ researched, total }))(hutResearchProgress(db, NOW)),
    { researched: 1, total: 3 },
  );
  addResearch(db, 'node/2');
  assert.equal(pickNextHut(db, NOW)?.osmId, 'node/1');
});

test('a hut faded by hand without research is saved and not researched by the worker', () => {
  const db = setup([
    { osmId: 'node/1', operator: 'A' },
    { osmId: 'node/2', operator: 'B' },
  ]);
  recordFailure(db, 'node/1', 'boom', new Date(NOW.getTime() - 48 * HOUR));
  const research = fadeHut(db, 'node/1', NOW);
  assert.equal(research?.totalBeds, 0);
  assert.equal(research?.manual, true);
  assert.equal(research?.fadedByHand, true);
  assert.equal(fadeHut(db, 'node/9', NOW), null, 'unknown hut');
  assert.deepEqual(failures(db), []);
  assert.equal(pickNextHut(db, NOW)?.osmId, 'node/2');
  fadeHut(db, 'node/2', NOW);
  assert.equal(pickNextHut(db, NOW), null);

  assert.equal(unfadeHut(db, 'node/1'), null, 'the hand-made record goes');
  assert.equal(pickNextHut(db, NOW)?.osmId, 'node/1');
});

test('fading a researched hut keeps its research, and unfading only drops the flag', () => {
  const db = setup([{ osmId: 'node/1', operator: 'A' }]);
  const found = { totalBeds: 40, season: 'winter only', researchedAt: NOW.toISOString() };
  addResearch(db, 'node/1', found);
  assert.deepEqual(fadeHut(db, 'node/1', NOW), { ...found, fadedByHand: true });
  assert.deepEqual(unfadeHut(db, 'node/1'), found);
  assert.equal(pickNextHut(db, NOW), null, 'still researched');
});

test('retries failed huts after a day, at most three attempts, after never-failed huts', () => {
  const db = setup([
    { osmId: 'node/1', operator: 'A' },
    { osmId: 'node/2', operator: 'B' },
    { osmId: 'node/3', operator: 'C' },
  ]);
  recordFailure(db, 'node/1', 'boom', new Date(NOW.getTime() - 25 * HOUR));
  assert.equal(pickNextHut(db, NOW)?.osmId, 'node/2', 'never-failed huts come first');

  addResearch(db, 'node/2');
  recordFailure(db, 'node/3', 'boom', new Date(NOW.getTime() - HOUR));
  assert.equal(pickNextHut(db, NOW)?.osmId, 'node/1', 'old failure is due, recent one is not');

  recordFailure(db, 'node/1', 'boom', new Date(NOW.getTime() - 48 * HOUR));
  recordFailure(db, 'node/1', 'boom', new Date(NOW.getTime() - 48 * HOUR));
  assert.equal(pickNextHut(db, NOW), null, 'three attempts is the limit');
});

test('runStep records failures and clears them on success', async () => {
  const db = setup([{ osmId: 'node/1', operator: 'A' }]);
  const later = new Date(NOW.getTime() + 25 * HOUR);

  assert.equal(await runStep(db, async () => Promise.reject(new Error('no luck')), NOW), 'failed');
  assert.deepEqual(failures(db).map((f) => ({ ...f })), [{ osm_id: 'node/1', attempts: 1 }]);
  assert.equal(await runStep(db, async () => {}, NOW), 'idle', 'not retried within a day');

  assert.equal(
    await runStep(db, async (osmId) => addResearch(db, osmId), later),
    'researched',
  );
  assert.deepEqual(failures(db), []);
  assert.equal(await runStep(db, async () => {}, later), 'idle');
});

test('runStep stops when Claude Code is missing, without recording a failure', async () => {
  const db = setup([{ osmId: 'node/1', operator: 'A' }]);
  assert.equal(await runStep(db, async () => Promise.reject(new ClaudeNotFoundError('missing')), NOW), 'stop');
  assert.deepEqual(failures(db), []);
});

test('hutResearchProgress counts huts with an operator by state', () => {
  const db = setup([
    { osmId: 'node/1', operator: 'A' },
    { osmId: 'node/2', operator: 'B' },
    { osmId: 'node/3', operator: 'C' },
    { osmId: 'node/4', operator: 'D' },
    { osmId: 'node/5' },
  ]);
  addResearch(db, 'node/1');
  addResearch(db, 'node/5');
  recordFailure(db, 'node/2', 'boom', new Date(NOW.getTime() - HOUR));
  for (let i = 0; i < 3; i += 1) {
    recordFailure(db, 'node/3', 'boom', new Date(NOW.getTime() - 48 * HOUR));
  }
  const progress = hutResearchProgress(db, NOW);
  assert.deepEqual(
    { total: progress.total, researched: progress.researched, gaveUp: progress.gaveUp, waiting: progress.waitingForRetry },
    { total: 4, researched: 1, gaveUp: 1, waiting: 1 },
  );
  assert.equal(progress.last?.osmId !== undefined, true);
});
