import { Hono } from 'hono';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { getDb, withTransaction } from '../db.js';
import { localMediaFolder } from '../media-folders.js';
import {
  assertReadableFile,
  createFileBodyStream,
  getRawPreviewPath,
  isMediaFileName,
  listMediaNames,
  mediaKindForName,
  mimeTypeForMedia,
  parseByteRange,
  resolveMediaPath,
} from '../route-images.js';
import {
  ARTICLE_MAX_CHARS,
  IMAGE_NOTE_MAX_CHARS,
  isValidSavedRoute,
  normalizeResearch,
} from '../utils.js';
import type { SavedRoute } from '../types.js';

export const routesApp = new Hono();

export function loadRouteById(id: string): SavedRoute | null {
  const db = getDb();
  const row = db.prepare('SELECT payload FROM routes WHERE id = ?').get(id) as
    | { payload: string }
    | undefined;

  if (!row) {
    return null;
  }

  try {
    const parsed = JSON.parse(row.payload) as unknown;
    return isValidSavedRoute(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function loadImageNotes(routeId: string): Map<string, string> {
  const rows = getDb()
    .prepare('SELECT name, note FROM image_notes WHERE route_id = ?')
    .all(routeId) as Array<{ name: string; note: string }>;
  return new Map(rows.map((row) => [row.name, row.note]));
}

/** Every saved route in book order; corrupt rows are skipped. */
export function loadAllRoutes(): SavedRoute[] {
  const rows = getDb()
    .prepare('SELECT payload FROM routes ORDER BY position ASC, created_at ASC')
    .all() as Array<{ payload: string }>;

  const routes: SavedRoute[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.payload) as SavedRoute;
      if (isValidSavedRoute(parsed)) {
        routes.push(parsed);
      }
    } catch {
      // skip corrupt rows
    }
  }
  return routes;
}

routesApp.get('/', (c) => c.json(loadAllRoutes()));

routesApp.post('/', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!isValidSavedRoute(body)) {
    return c.json({ error: 'Invalid SavedRoute body' }, 400);
  }

  if (!insertRoute(body)) {
    return c.json({ error: 'Route already exists' }, 409);
  }

  return c.json(body, 201);
});

/** Stores a new, already validated route; false when the id is taken. */
export function insertRoute(route: SavedRoute): boolean {
  const db = getDb();
  const existing = db.prepare('SELECT id FROM routes WHERE id = ?').get(route.id);
  if (existing) {
    return false;
  }

  const { next } = db.prepare('SELECT COALESCE(MAX(position) + 1, 0) AS next FROM routes').get() as {
    next: number;
  };
  db.prepare(
    'INSERT INTO routes (id, name, payload, created_at, position) VALUES (?, ?, ?, ?, ?)',
  ).run(route.id, route.name, JSON.stringify(route), route.createdAt, next);
  return true;
}

/**
 * Sets the book order of the tours. `ids` must name every route exactly once; returns false
 * (and changes nothing) otherwise.
 */
export function setRouteOrder(ids: unknown): boolean {
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
    return false;
  }
  const db = getDb();
  const existing = (db.prepare('SELECT id FROM routes').all() as Array<{ id: string }>).map(
    (row) => row.id,
  );
  const wanted = new Set(ids as string[]);
  if (wanted.size !== ids.length || wanted.size !== existing.length) {
    return false;
  }
  if (!existing.every((id) => wanted.has(id))) {
    return false;
  }
  withTransaction(db, () => {
    const update = db.prepare('UPDATE routes SET position = ? WHERE id = ?');
    (ids as string[]).forEach((id, index) => update.run(index, id));
  });
  return true;
}

routesApp.put('/order', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { ids?: unknown } | null;
  if (!setRouteOrder(body?.ids)) {
    return c.json({ error: 'Die Reihenfolge muss jede Tour genau einmal enthalten.' }, 400);
  }
  return c.body(null, 204);
});

routesApp.get('/:id/images', async (c) => {
  const id = c.req.param('id');
  const route = loadRouteById(id);
  if (!route) {
    return c.json({ error: 'Route not found' }, 404);
  }

  const folder = route.imageFolder?.trim();
  if (!folder) {
    return c.json([]);
  }

  try {
    const localFolder = localMediaFolder(folder);
    if (!localFolder) {
      return c.json({ error: 'Der Bilderordner liegt nicht auf der Foto-Freigabe.' }, 400);
    }
    const names = await listMediaNames(localFolder);
    const notes = loadImageNotes(id);
    const images = names.map((name) => {
      const kind = mediaKindForName(name)!;
      return {
        name,
        kind,
        url: `/api/routes/${encodeURIComponent(id)}/images/${encodeURIComponent(name)}`,
        note: notes.get(name) ?? '',
      };
    });
    return c.json(images);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to read image folder';
    return c.json({ error: message }, 502);
  }
});

routesApp.put('/:id/images/:name/note', async (c) => {
  const id = c.req.param('id');
  const name = c.req.param('name');
  if (path.basename(name) !== name || !isMediaFileName(name)) {
    return c.json({ error: 'Invalid media name' }, 400);
  }

  const body = (await c.req.json().catch(() => null)) as { note?: unknown } | null;
  const raw = body?.note;
  if (typeof raw !== 'string' || raw.length > IMAGE_NOTE_MAX_CHARS) {
    return c.json({ error: 'Invalid note body' }, 400);
  }

  const db = getDb();
  if (!db.prepare('SELECT id FROM routes WHERE id = ?').get(id)) {
    return c.json({ error: 'Route not found' }, 404);
  }

  const note = raw.trim();
  if (note) {
    db.prepare(
      `INSERT INTO image_notes (route_id, name, note) VALUES (?, ?, ?)
       ON CONFLICT (route_id, name) DO UPDATE SET note = excluded.note`,
    ).run(id, name, note);
  } else {
    db.prepare('DELETE FROM image_notes WHERE route_id = ? AND name = ?').run(id, name);
  }

  return c.json({ name, note });
});

routesApp.get('/:id/images/:name', async (c) => {
  const id = c.req.param('id');
  const name = c.req.param('name');
  const route = loadRouteById(id);
  if (!route) {
    return c.json({ error: 'Route not found' }, 404);
  }

  const folder = route.imageFolder?.trim();
  if (!folder) {
    return c.json({ error: 'No image folder configured' }, 404);
  }

  const localFolder = localMediaFolder(folder);
  const filePath = localFolder && resolveMediaPath(localFolder, name);
  if (!filePath) {
    return c.json({ error: 'Invalid media name' }, 400);
  }

  try {
    await assertReadableFile(filePath);
  } catch {
    return c.json({ error: 'Media not found' }, 404);
  }

  const kind = mediaKindForName(name)!;
  const wantRaw = c.req.query('raw') === '1' || c.req.query('download') === '1';

  if (kind === 'raw' && !wantRaw) {
    try {
      const previewPath = await getRawPreviewPath(filePath);
      return c.body(createFileBodyStream(previewPath), 200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'private, max-age=86400',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to generate preview';
      return c.json({ error: message }, 502);
    }
  }

  const contentType = mimeTypeForMedia(filePath);
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Cache-Control': 'private, max-age=300',
    'Accept-Ranges': 'bytes',
  };

  if (wantRaw || kind === 'raw') {
    headers['Content-Disposition'] =
      `attachment; filename="${path.basename(filePath).replace(/"/g, '')}"`;
  }

  const info = await stat(filePath);
  const range = parseByteRange(c.req.header('range'), info.size);

  if (range && kind === 'video') {
    const { start, end } = range;
    headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
    headers['Content-Length'] = String(end - start + 1);
    return c.body(createFileBodyStream(filePath, { start, end }), 206, headers);
  }

  headers['Content-Length'] = String(info.size);
  return c.body(createFileBodyStream(filePath), 200, headers);
});

routesApp.put('/:id', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => null);
  if (!isValidSavedRoute(body) || body.id !== id) {
    return c.json({ error: 'Invalid SavedRoute body' }, 400);
  }

  const db = getDb();
  const result = db
    .prepare('UPDATE routes SET name = ?, payload = ?, created_at = ? WHERE id = ?')
    .run(body.name, JSON.stringify(body), body.createdAt, id);

  if (result.changes === 0) {
    return c.json({ error: 'Route not found' }, 404);
  }

  return c.json(body);
});

routesApp.put('/:id/article', async (c) => {
  const id = c.req.param('id');
  const body = (await c.req.json().catch(() => null)) as { article?: unknown } | null;
  const article = body?.article;
  if (typeof article !== 'string' || article.length > ARTICLE_MAX_CHARS) {
    return c.json({ error: 'Invalid article body' }, 400);
  }

  const route = loadRouteById(id);
  if (!route) {
    return c.json({ error: 'Route not found' }, 404);
  }

  if (article.trim()) {
    route.article = article;
  } else {
    delete route.article;
  }

  getDb().prepare('UPDATE routes SET payload = ? WHERE id = ?').run(JSON.stringify(route), id);
  return c.body(null, 204);
});

routesApp.put('/:id/research', async (c) => {
  const id = c.req.param('id');
  const body = (await c.req.json().catch(() => null)) as { research?: unknown } | null;
  const research = normalizeResearch(body?.research);
  if (!research) {
    return c.json({ error: 'Invalid research body' }, 400);
  }

  const route = loadRouteById(id);
  if (!route) {
    return c.json({ error: 'Route not found' }, 404);
  }

  if (research.length > 0) {
    route.research = research;
  } else {
    delete route.research;
  }

  getDb().prepare('UPDATE routes SET payload = ? WHERE id = ?').run(JSON.stringify(route), id);
  return c.body(null, 204);
});

routesApp.delete('/:id', (c) => {
  const id = c.req.param('id');
  const db = getDb();
  const result = db.prepare('DELETE FROM routes WHERE id = ?').run(id);

  if (result.changes === 0) {
    return c.json({ error: 'Route not found' }, 404);
  }

  return c.body(null, 204);
});
