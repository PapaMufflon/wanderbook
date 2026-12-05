import { MapBounds } from '../models/road.model';

export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
] as const;

/** Highways typically usable on foot (paths + quiet roads + valley approaches). */
export const ROUTABLE_HIGHWAY_REGEX =
  '^(footway|path|pedestrian|steps|track|bridleway|cycleway|residential|living_street|unclassified|service|tertiary|secondary)$';

/** Explicit foot access — catches primary/etc. and private tracks that still allow walking. */
export const FOOT_ALLOWED_REGEX = '^(yes|designated|permissive)$';

export function boundsToOverpassBbox(bounds: MapBounds): string {
  const south = roundCoord(bounds.south);
  const west = roundCoord(bounds.west);
  const north = roundCoord(bounds.north);
  const east = roundCoord(bounds.east);
  return `${south},${west},${north},${east}`;
}

export function buildRoadsQuery(bounds: MapBounds): string {
  const bbox = boundsToOverpassBbox(bounds);
  return `
[out:json][timeout:60];
(
  way["highway"~"${ROUTABLE_HIGHWAY_REGEX}"]["access"!~"private|no"](${bbox});
  way["highway"]["foot"~"${FOOT_ALLOWED_REGEX}"](${bbox});
);
out geom tags;
`.trim();
}

export function parseOverpassBbox(bbox: string): MapBounds {
  const [south, west, north, east] = bbox.split(',').map(Number);
  return { south, west, north, east };
}

export function boundsContains(outer: MapBounds, inner: MapBounds): boolean {
  return (
    inner.south >= outer.south &&
    inner.west >= outer.west &&
    inner.north <= outer.north &&
    inner.east <= outer.east
  );
}

export function featureIntersectsBounds(
  coordinates: [number, number][],
  bounds: MapBounds,
): boolean {
  for (const [lng, lat] of coordinates) {
    if (lat >= bounds.south && lat <= bounds.north && lng >= bounds.west && lng <= bounds.east) {
      return true;
    }
  }
  return false;
}

/** Per-request timeout; slightly above the `[timeout:60]` in the query itself. */
const OVERPASS_REQUEST_TIMEOUT_MS = 75_000;
/** Pause before each extra pass over the endpoint list (overpass-api.de 502/504s are usually brief). */
const OVERPASS_RETRY_DELAYS_MS = [2_000, 5_000];

/**
 * POSTs the query to each Overpass endpoint in turn and returns the first valid JSON response.
 * Any failure (HTTP error, timeout, non-JSON body, or a server-side `remark` error) falls through
 * to the next endpoint; if every endpoint fails, the whole list is retried after a short delay.
 */
export async function queryOverpass(query: string): Promise<unknown> {
  const errors: string[] = [];
  const attempts = OVERPASS_RETRY_DELAYS_MS.length + 1;

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      await delay(OVERPASS_RETRY_DELAYS_MS[attempt - 1]);
    }

    for (const url of OVERPASS_ENDPOINTS) {
      try {
        return await queryEndpoint(url, query);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
  }

  console.warn('[overpass] all endpoints failed', errors);
  throw new Error(
    'Road data servers (Overpass) are currently unavailable. Please try again in a minute.',
  );
}

async function queryEndpoint(url: string, query: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OVERPASS_REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Accept: 'application/json',
      },
      body: `data=${encodeURIComponent(query)}`,
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} @ ${url}`);
    }

    // Broken mirrors may answer 200 with an HTML error page, so parsing must fail inside this try.
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new Error(`Non-JSON response @ ${url}`);
    }

    const remark = (data as { remark?: unknown } | null)?.remark;
    if (typeof remark === 'string' && /error/i.test(remark)) {
      throw new Error(`Overpass error @ ${url}: ${remark.slice(0, 200)}`);
    }

    return data;
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`Timeout after ${OVERPASS_REQUEST_TIMEOUT_MS / 1000}s @ ${url}`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function roundCoord(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}
