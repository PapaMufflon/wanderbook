import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, test } from 'node:test';
import { migrate, setDbForTesting } from '../db.js';
import {
  createChapter,
  deleteChapter,
  loadAllChapters,
  patchChapter,
  setChapterOrder,
} from './chapters.js';
import { insertRoute, loadAllRoutes, setRouteOrder } from './routes.js';
import type { SavedRoute } from '../types.js';

beforeEach(() => {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  setDbForTesting(db);
});

const titles = (section: 'front' | 'back') =>
  loadAllChapters()
    .filter((chapter) => chapter.section === section)
    .map((chapter) => chapter.title);

test('a new chapter is called "Neues Kapitel" and goes to the end of its section', () => {
  createChapter({ section: 'front', title: 'Vorwort' });
  const created = createChapter({ section: 'front' });
  createChapter({ section: 'back', title: 'Register' });
  assert.equal(created?.title, 'Neues Kapitel');
  assert.equal(created?.done, false);
  assert.deepEqual(created?.notes, []);
  assert.deepEqual(titles('front'), ['Vorwort', 'Neues Kapitel']);
  assert.deepEqual(titles('back'), ['Register']);
});

test('invalid chapters are refused', () => {
  assert.equal(createChapter({ section: 'middle' }), null);
  assert.equal(createChapter({ title: '   ' }), null);
  assert.equal(createChapter({ notes: 'nope' }), null);
  const first = createChapter({ title: 'A' });
  assert.equal(createChapter({ id: first!.id, title: 'B' }), null);
});

test('patch changes only the given fields', () => {
  const chapter = createChapter({ title: 'Vorwort' })!;
  const patched = patchChapter(chapter.id, {
    text: 'Hallo',
    done: true,
    notes: [{ id: 'n1', text: 'GPS erklären', children: [] }],
  });
  assert.ok(patched && patched !== 'invalid');
  assert.equal(patched.title, 'Vorwort');
  assert.equal(patched.text, 'Hallo');
  assert.equal(patched.done, true);
  assert.equal(patched.notes[0].text, 'GPS erklären');
  assert.equal(patchChapter(chapter.id, { targetChars: 3000 }) !== 'invalid', true);
  assert.equal(loadAllChapters()[0].targetChars, 3000);
  patchChapter(chapter.id, { targetChars: null });
  assert.equal(loadAllChapters()[0].targetChars, undefined);
  assert.equal(patchChapter(chapter.id, { done: 'yes' }), 'invalid');
  assert.equal(patchChapter(chapter.id, {}), 'invalid');
  assert.equal(patchChapter('missing', { text: 'x' }), null);
});

test('a removed chapter comes back at its old place with text and notes', () => {
  createChapter({ title: 'A' });
  const removed = createChapter({ title: 'B', text: 'Text' })!;
  patchChapter(removed.id, { notes: [{ id: 'n', text: 'Notiz', children: [] }] });
  createChapter({ title: 'C' });
  const before = loadAllChapters().find((chapter) => chapter.id === removed.id)!;

  assert.equal(deleteChapter(removed.id), true);
  assert.deepEqual(titles('front'), ['A', 'C']);

  const restored = createChapter({ ...before, position: 1 });
  assert.deepEqual(titles('front'), ['A', 'B', 'C']);
  assert.equal(restored?.id, removed.id);
  assert.equal(restored?.text, 'Text');
  assert.equal(restored?.notes[0].text, 'Notiz');
  assert.equal(deleteChapter('missing'), false);
});

test('chapters move between front and back sections', () => {
  const a = createChapter({ title: 'A' })!;
  const b = createChapter({ title: 'B' })!;
  const c = createChapter({ section: 'back', title: 'C' })!;
  assert.equal(setChapterOrder([b.id], [c.id, a.id]), true);
  assert.deepEqual(titles('front'), ['B']);
  assert.deepEqual(titles('back'), ['C', 'A']);
  // Every chapter exactly once.
  assert.equal(setChapterOrder([b.id], [c.id]), false);
  assert.equal(setChapterOrder([b.id, b.id], [c.id, a.id]), false);
});

function route(id: string, createdAt: string): SavedRoute {
  return {
    id,
    name: `Tour ${id}`,
    waypoints: [],
    geometry: [],
    createdAt,
    marks: { hike: false, photo: false, text: false },
  };
}

test('tours keep the book order set for them; new tours go to the end', () => {
  insertRoute(route('a', '2026-01-03T00:00:00Z'));
  insertRoute(route('b', '2026-01-01T00:00:00Z'));
  insertRoute(route('c', '2026-01-02T00:00:00Z'));
  assert.deepEqual(loadAllRoutes().map((r) => r.id), ['a', 'b', 'c']);
  assert.equal(setRouteOrder(['c', 'a', 'b']), true);
  assert.deepEqual(loadAllRoutes().map((r) => r.id), ['c', 'a', 'b']);
  insertRoute(route('d', '2025-01-01T00:00:00Z'));
  assert.deepEqual(loadAllRoutes().map((r) => r.id), ['c', 'a', 'b', 'd']);
  assert.equal(setRouteOrder(['c', 'a']), false);
  assert.equal(setRouteOrder(['c', 'a', 'b', 'x']), false);
});

test('the migration orders existing tours by creation time', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE routes (id TEXT PRIMARY KEY, name TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO routes VALUES (?, ?, ?, ?)');
  insert.run('late', 'Late', JSON.stringify(route('late', '2026-02-01T00:00:00Z')), '2026-02-01T00:00:00Z');
  insert.run('early', 'Early', JSON.stringify(route('early', '2026-01-01T00:00:00Z')), '2026-01-01T00:00:00Z');
  migrate(db);
  migrate(db); // runs once
  setDbForTesting(db);
  assert.deepEqual(loadAllRoutes().map((r) => r.id), ['early', 'late']);
});
