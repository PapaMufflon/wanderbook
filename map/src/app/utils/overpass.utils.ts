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

export async function queryOverpass(query: string): Promise<unknown> {
  let lastError: Error | undefined;

  for (const url of OVERPASS_ENDPOINTS) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          Accept: 'application/json',
          'User-Agent': 'wanderbook-map/0.1 (viewport road routing; contact: local-dev)',
        },
        body: `data=${encodeURIComponent(query)}`,
      });

      if (!response.ok) {
        const text = await response.text();
        throw new Error(`Overpass HTTP ${response.status} @ ${url}: ${text.slice(0, 300)}`);
      }

      return response.json();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }

  throw lastError ?? new Error('All Overpass endpoints failed');
}

function roundCoord(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}
