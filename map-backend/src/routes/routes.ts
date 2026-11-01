import { Hono } from 'hono';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { getDb } from '../db.js';
import {
  assertReadableFile,
  createFileBodyStream,
  getRawPreviewPath,
  listMediaNames,
  mediaKindForName,
  mimeTypeForMedia,
  parseByteRange,
  resolveMediaPath,
} from '../route-images.js';
import { ARTICLE_MAX_CHARS, isValidSavedRoute } from '../utils.js';
import type { SavedRoute } from '../types.js';

export const routesApp = new Hono();

function loadRouteById(id: string): SavedRoute | null {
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

routesApp.get('/', (c) => {
  const db = getDb();
  const rows = db
    .prepare('SELECT payload FROM routes ORDER BY created_at ASC')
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

  return c.json(routes);
});

routesApp.post('/', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!isValidSavedRoute(body)) {
    return c.json({ error: 'Invalid SavedRoute body' }, 400);
  }

  const db = getDb();
  const existing = db.prepare('SELECT id FROM routes WHERE id = ?').get(body.id);
  if (existing) {
    return c.json({ error: 'Route already exists' }, 409);
  }

  db.prepare('INSERT INTO routes (id, name, payload, created_at) VALUES (?, ?, ?, ?)').run(
    body.id,
    body.name,
    JSON.stringify(body),
    body.createdAt,
  );

  return c.json(body, 201);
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
    const names = await listMediaNames(folder);
    const images = names.map((name) => {
      const kind = mediaKindForName(name)!;
      return {
        name,
        kind,
        url: `/api/routes/${encodeURIComponent(id)}/images/${encodeURIComponent(name)}`,
      };
    });
    return c.json(images);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to read image folder';
    return c.json({ error: message }, 502);
  }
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

  const filePath = resolveMediaPath(folder, name);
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

routesApp.delete('/:id', (c) => {
  const id = c.req.param('id');
  const db = getDb();
  const result = db.prepare('DELETE FROM routes WHERE id = ?').run(id);

  if (result.changes === 0) {
    return c.json({ error: 'Route not found' }, 404);
  }

  return c.body(null, 204);
});
