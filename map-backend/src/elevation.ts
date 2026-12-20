import { getDb, withTransaction } from './db.js';
import { elevationCacheKey } from './utils.js';

const OPEN_METEO_ELEVATION_URL = 'https://api.open-meteo.com/v1/elevation';
const BATCH_SIZE = 100;
/** Retries after a 429 (Open-Meteo's per-minute limit), honouring Retry-After up to this wait. */
const RATE_LIMIT_RETRIES = 2;
const MAX_RETRY_WAIT_S = 30;

/**
 * Elevations (m) for the points, from the SQLite cache or else Open-Meteo (Copernicus DEM, 90 m).
 * Null where Open-Meteo has none. Throws when Open-Meteo cannot be reached.
 */
export async function getElevations(
  points: ReadonlyArray<{ lat: number; lng: number }>,
): Promise<(number | null)[]> {
  const db = getDb();
  const getCached = db.prepare('SELECT elevation FROM elevation_cache WHERE key = ?');
  const insertCached = db.prepare(
    'INSERT OR REPLACE INTO elevation_cache (key, elevation) VALUES (?, ?)',
  );

  const elevations: (number | null)[] = new Array(points.length).fill(null);
  const uncached: Array<{ index: number; lat: number; lng: number }> = [];

  points.forEach(({ lat, lng }, index) => {
    const row = getCached.get(elevationCacheKey(lat, lng)) as { elevation: number } | undefined;
    if (row) {
      elevations[index] = row.elevation;
    } else {
      uncached.push({ index, lat, lng });
    }
  });

  for (let start = 0; start < uncached.length; start += BATCH_SIZE) {
    const batch = uncached.slice(start, start + BATCH_SIZE);
    const batchResults = await fetchOpenMeteoBatch(batch);

    withTransaction(db, () => {
      batch.forEach((entry, i) => {
        const elevation = batchResults[i];
        elevations[entry.index] = elevation;
        if (elevation != null) {
          insertCached.run(elevationCacheKey(entry.lat, entry.lng), elevation);
        }
      });
    });
  }

  return elevations;
}

async function fetchOpenMeteoBatch(
  points: Array<{ lat: number; lng: number }>,
): Promise<(number | null)[]> {
  const params = new URLSearchParams({
    latitude: points.map((point) => point.lat.toFixed(6)).join(','),
    longitude: points.map((point) => point.lng.toFixed(6)).join(','),
  });

  const url = `${OPEN_METEO_ELEVATION_URL}?${params.toString()}`;
  let response = await fetch(url);
  for (let retry = 0; response.status === 429 && retry < RATE_LIMIT_RETRIES; retry += 1) {
    const waitS = Math.min(MAX_RETRY_WAIT_S, Number(response.headers.get('retry-after')) || 10);
    await new Promise((resolve) => setTimeout(resolve, waitS * 1000));
    response = await fetch(url);
  }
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
