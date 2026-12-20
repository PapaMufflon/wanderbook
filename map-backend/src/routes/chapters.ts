import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { getDb, withTransaction } from '../db.js';
import { ARTICLE_MAX_CHARS, normalizeResearch } from '../utils.js';
import type { Chapter, ChapterSection, ResearchItem } from '../types.js';

export const chaptersApp = new Hono();

export const CHAPTER_TITLE_MAX_CHARS = 200;
const SECTIONS: readonly ChapterSection[] = ['front', 'back'];

interface ChapterRow {
  id: string;
  section: ChapterSection;
  position: number;
  title: string;
  text: string;
  notes: string;
  done: number;
  target_chars: number | null;
  created_at: string;
  updated_at: string;
}

function rowToChapter(row: ChapterRow): Chapter {
  let notes: ResearchItem[] = [];
  try {
    notes = normalizeResearch(JSON.parse(row.notes)) ?? [];
  } catch {
    // corrupt notes: show the chapter without them
  }
  const chapter: Chapter = {
    id: row.id,
    section: row.section,
    title: row.title,
    text: row.text,
    notes,
    done: row.done === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.target_chars != null) {
    chapter.targetChars = row.target_chars;
  }
  return chapter;
}

/** Every chapter, front section first, each section in book order. */
export function loadAllChapters(): Chapter[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM chapters
       ORDER BY CASE section WHEN 'front' THEN 0 ELSE 1 END, position ASC, created_at ASC`,
    )
    .all() as unknown as ChapterRow[];
  return rows.map(rowToChapter);
}

export function loadChapter(id: string): Chapter | null {
  const row = getDb().prepare('SELECT * FROM chapters WHERE id = ?').get(id) as
    | ChapterRow
    | undefined;
  return row ? rowToChapter(row) : null;
}

function isSection(value: unknown): value is ChapterSection {
  return typeof value === 'string' && (SECTIONS as readonly string[]).includes(value);
}

function validTitle(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const title = value.trim();
  return title && title.length <= CHAPTER_TITLE_MAX_CHARS ? title : null;
}

function validText(value: unknown): string | null {
  return typeof value === 'string' && value.length <= ARTICLE_MAX_CHARS ? value : null;
}

function validTarget(value: unknown): number | null | undefined {
  if (value === null) {
    return null;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= ARTICLE_MAX_CHARS) {
    return value;
  }
  return undefined;
}

export type CreateChapterInput = {
  id?: unknown;
  section?: unknown;
  position?: unknown;
  title?: unknown;
  text?: unknown;
  notes?: unknown;
  done?: unknown;
  targetChars?: unknown;
  createdAt?: unknown;
};

/**
 * Creates a chapter at the end of its section, or at `position` (used to restore a removed
 * chapter where it was: the chapters from there on move down one place). Returns null when the
 * input is invalid or the id is taken.
 */
export function createChapter(input: CreateChapterInput): Chapter | null {
  const section = input.section ?? 'front';
  if (!isSection(section)) {
    return null;
  }
  const title = input.title === undefined ? 'Neues Kapitel' : validTitle(input.title);
  const text = input.text === undefined ? '' : validText(input.text);
  const notes = input.notes === undefined ? [] : normalizeResearch(input.notes);
  const target = input.targetChars === undefined ? null : validTarget(input.targetChars);
  if (title == null || text == null || notes == null || target === undefined) {
    return null;
  }
  if (input.done !== undefined && typeof input.done !== 'boolean') {
    return null;
  }
  if (input.id !== undefined && (typeof input.id !== 'string' || input.id === '')) {
    return null;
  }
  if (input.position !== undefined && (!Number.isInteger(input.position) || (input.position as number) < 0)) {
    return null;
  }

  const db = getDb();
  const id = (input.id as string | undefined) ?? randomUUID();
  if (db.prepare('SELECT id FROM chapters WHERE id = ?').get(id)) {
    return null;
  }
  const now = new Date().toISOString();
  const createdAt = typeof input.createdAt === 'string' ? input.createdAt : now;

  withTransaction(db, () => {
    const ids = (
      db
        .prepare('SELECT id FROM chapters WHERE section = ? ORDER BY position ASC, created_at ASC')
        .all(section) as Array<{ id: string }>
    ).map((row) => row.id);
    const at = Math.min((input.position as number | undefined) ?? ids.length, ids.length);
    ids.splice(at, 0, id);
    db.prepare(
      `INSERT INTO chapters (id, section, position, title, text, notes, done, target_chars, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, section, at, title, text, JSON.stringify(notes), input.done ? 1 : 0, target, createdAt, now);
    const update = db.prepare('UPDATE chapters SET position = ? WHERE id = ?');
    ids.forEach((chapterId, index) => update.run(index, chapterId));
  });
  return loadChapter(id);
}

export type ChapterPatch = {
  title?: unknown;
  text?: unknown;
  notes?: unknown;
  done?: unknown;
  targetChars?: unknown;
};

/** Changes the given fields; 'invalid' for a bad patch, null when the chapter doesn't exist. */
export function patchChapter(id: string, patch: ChapterPatch): Chapter | null | 'invalid' {
  const sets: string[] = [];
  const values: Array<string | number | null> = [];

  if (patch.title !== undefined) {
    const title = validTitle(patch.title);
    if (title == null) return 'invalid';
    sets.push('title = ?');
    values.push(title);
  }
  if (patch.text !== undefined) {
    const text = validText(patch.text);
    if (text == null) return 'invalid';
    sets.push('text = ?');
    values.push(text);
  }
  if (patch.notes !== undefined) {
    const notes = normalizeResearch(patch.notes);
    if (notes == null) return 'invalid';
    sets.push('notes = ?');
    values.push(JSON.stringify(notes));
  }
  if (patch.done !== undefined) {
    if (typeof patch.done !== 'boolean') return 'invalid';
    sets.push('done = ?');
    values.push(patch.done ? 1 : 0);
  }
  if (patch.targetChars !== undefined) {
    const target = validTarget(patch.targetChars);
    if (target === undefined) return 'invalid';
    sets.push('target_chars = ?');
    values.push(target);
  }
  if (sets.length === 0) {
    return 'invalid';
  }

  sets.push('updated_at = ?');
  values.push(new Date().toISOString());
  const result = getDb()
    .prepare(`UPDATE chapters SET ${sets.join(', ')} WHERE id = ?`)
    .run(...values, id);
  return result.changes === 0 ? null : loadChapter(id);
}

export function deleteChapter(id: string): boolean {
  const db = getDb();
  const row = db.prepare('SELECT section FROM chapters WHERE id = ?').get(id) as
    | { section: ChapterSection }
    | undefined;
  if (!row) {
    return false;
  }
  withTransaction(db, () => {
    db.prepare('DELETE FROM chapters WHERE id = ?').run(id);
    const ids = db
      .prepare('SELECT id FROM chapters WHERE section = ? ORDER BY position ASC, created_at ASC')
      .all(row.section) as Array<{ id: string }>;
    const update = db.prepare('UPDATE chapters SET position = ? WHERE id = ?');
    ids.forEach((chapter, index) => update.run(index, chapter.id));
  });
  return true;
}

/**
 * Sets order and section of all chapters. Together the lists must name every chapter exactly
 * once; returns false (and changes nothing) otherwise.
 */
export function setChapterOrder(front: unknown, back: unknown): boolean {
  const isIdList = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((id) => typeof id === 'string');
  if (!isIdList(front) || !isIdList(back)) {
    return false;
  }
  const db = getDb();
  const existing = (db.prepare('SELECT id FROM chapters').all() as Array<{ id: string }>).map(
    (row) => row.id,
  );
  const wanted = new Set([...front, ...back]);
  if (wanted.size !== front.length + back.length || wanted.size !== existing.length) {
    return false;
  }
  if (!existing.every((id) => wanted.has(id))) {
    return false;
  }
  withTransaction(db, () => {
    const update = db.prepare('UPDATE chapters SET section = ?, position = ? WHERE id = ?');
    front.forEach((id, index) => update.run('front', index, id));
    back.forEach((id, index) => update.run('back', index, id));
  });
  return true;
}

chaptersApp.get('/', (c) => c.json(loadAllChapters()));

chaptersApp.post('/', async (c) => {
  const body = (await c.req.json().catch(() => null)) as CreateChapterInput | null;
  const chapter = body ? createChapter(body) : null;
  if (!chapter) {
    return c.json({ error: 'Ungültiges Kapitel' }, 400);
  }
  return c.json(chapter, 201);
});

chaptersApp.put('/order', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { front?: unknown; back?: unknown } | null;
  if (!setChapterOrder(body?.front, body?.back)) {
    return c.json({ error: 'Die Reihenfolge muss jedes Kapitel genau einmal enthalten.' }, 400);
  }
  return c.body(null, 204);
});

chaptersApp.patch('/:id', async (c) => {
  const body = (await c.req.json().catch(() => null)) as ChapterPatch | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'Ungültige Änderung' }, 400);
  }
  const result = patchChapter(c.req.param('id'), body);
  if (result === 'invalid') {
    return c.json({ error: 'Ungültige Änderung' }, 400);
  }
  if (!result) {
    return c.json({ error: 'Kapitel nicht gefunden' }, 404);
  }
  return c.json(result);
});

chaptersApp.delete('/:id', (c) => {
  if (!deleteChapter(c.req.param('id'))) {
    return c.json({ error: 'Kapitel nicht gefunden' }, 404);
  }
  return c.body(null, 204);
});
