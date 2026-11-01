import { Hono } from 'hono';
import { getDb, withTransaction } from '../db.js';
import { elevationCacheKey } from '../utils.js';

const OPEN_METEO_ELEVATION_URL = 'https://api.open-meteo.com/v1/elevation';
const BATCH_SIZE = 100;

export const elevationApp = new Hono();

elevationApp.post('/', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || !Array.isArray((body as { points?: unknown }).points)) {
    return c.json({ error: 'Expected { points: { lat, lng }[] }' }, 400);
  }

  const points = (body as { points: unknown[] }).points;
  if (
    !points.every(
      (point) =>
        point &&
        typeof point === 'object' &&
        typeof (point as { lat: unknown }).lat === 'number' &&
        typeof (point as { lng: unknown }).lng === 'number' &&
        Number.isFinite((point as { lat: number }).lat) &&
        Number.isFinite((point as { lng: number }).lng),
    )
  ) {
    return c.json({ error: 'Invalid points' }, 400);
  }

  const typedPoints = points as Array<{ lat: number; lng: number }>;
  if (typedPoints.length === 0) {
    return c.json({ elevations: [] });
  }

  const db = getDb();
  const getCached = db.prepare('SELECT elevation FROM elevation_cache WHERE key = ?');
  const insertCached = db.prepare(
    'INSERT OR REPLACE INTO elevation_cache (key, elevation) VALUES (?, ?)',
  );

  const elevations: (number | null)[] = new Array(typedPoints.length);
  const uncached: Array<{ index: number; lat: number; lng: number }> = [];

  for (let index = 0; index < typedPoints.length; index++) {
    const { lat, lng } = typedPoints[index];
    const row = getCached.get(elevationCacheKey(lat, lng)) as { elevation: number } | undefined;
    if (row) {
      elevations[index] = row.elevation;
    } else {
      uncached.push({ index, lat, lng });
    }
  }

  try {
    for (let start = 0; start < uncached.length; start += BATCH_SIZE) {
      const batch = uncached.slice(start, start + BATCH_SIZE);
      const batchResults = await fetchOpenMeteoBatch(batch);

      withTransaction(db, () => {
        for (let i = 0; i < batch.length; i++) {
          const entry = batch[i];
          const elevation = batchResults[i];
          elevations[entry.index] = elevation;
          if (elevation != null) {
            insertCached.run(elevationCacheKey(entry.lat, entry.lng), elevation);
          }
        }
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Elevation lookup failed';
    return c.json({ error: message }, 502);
  }

  return c.json({ elevations });
});

async function fetchOpenMeteoBatch(
  points: Array<{ lat: number; lng: number }>,
): Promise<(number | null)[]> {
  const params = new URLSearchParams({
    latitude: points.map((point) => point.lat.toFixed(6)).join(','),
    longitude: points.map((point) => point.lng.toFixed(6)).join(','),
  });

  const response = await fetch(`${OPEN_METEO_ELEVATION_URL}?${params.toString()}`);
  if (!response.ok) {
    throw new Error(`Open-Meteo elevation failed (${response.status})`);
  }

  const payload = (await response.json()) as { elevation?: number[] };
  if (!Array.isArray(payload.elevation)) {
    throw new Error('Invalid Open-Meteo elevation response');
  }

  return payload.elevation.map((value) =>
    typeof value === 'number' && Number.isFinite(value) ? value : null,
  );
}
