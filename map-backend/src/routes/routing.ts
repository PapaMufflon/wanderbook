import { Hono } from 'hono';
import { MAX_WAYPOINTS, rebuildRoute, type RebuiltRoute } from '../route-edit.js';
import { createRouter, PLANNER_SNAP_M } from '../routing.js';
import type { RouteSegment, SavedRoute, Waypoint } from '../types.js';

/** Bounds a request body; a long multi-day route has a few tens of thousands of points. */
const MAX_GEOMETRY_POINTS = 500_000;

export const routingApp = new Hono();

/**
 * Routes the planner's waypoints. With `previous` (the draft as it was), hops whose waypoints and
 * link did not change keep their geometry and only the others are routed. Moved and new
 * waypoints come back snapped onto the nearest trail or road.
 */
routingApp.post('/route', async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    waypoints?: unknown;
    previous?: unknown;
  } | null;
  const waypoints = parseWaypoints(body?.waypoints);
  if (!waypoints || waypoints.length === 0) {
    return c.json({ error: 'Invalid waypoints' }, 400);
  }
  const previous = body?.previous == null ? null : parsePrevious(body.previous);
  if (body?.previous != null && !previous) {
    return c.json({ error: 'Invalid previous route' }, 400);
  }

  try {
    if (waypoints.length === 1) {
      const [waypoint] = waypoints;
      const snapped = createRouter(waypoints, { snapM: PLANNER_SNAP_M }).snap(waypoint.lat, waypoint.lng);
      const point: [number, number] = snapped ?? [waypoint.lat, waypoint.lng];
      return c.json({
        waypoints: [{ ...waypoint, lat: point[0], lng: point[1] }],
        geometry: [point],
        segments: [{ geometry: [point], sacScale: 'unknown' }],
        straightHops: [],
        unsnapped: snapped ? [] : [1],
      });
    }

    const rebuilt: RebuiltRoute = rebuildRoute(
      previous ?? { waypoints: [], geometry: [], segments: [] },
      waypoints,
      (points) => createRouter(points, { snapM: PLANNER_SNAP_M }),
    );
    return c.json({
      waypoints: rebuilt.waypoints,
      geometry: rebuilt.geometry,
      segments: rebuilt.segments,
      straightHops: rebuilt.hops.filter((hop) => hop.straight).map((hop) => hop.to),
      unsnapped: rebuilt.unsnapped.sort((a, b) => a - b),
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Routing failed' }, 400);
  }
});

function parseWaypoints(value: unknown): Waypoint[] | null {
  if (!Array.isArray(value) || value.length > MAX_WAYPOINTS) {
    return null;
  }
  const waypoints: Waypoint[] = [];
  for (const raw of value as Array<Record<string, unknown>>) {
    if (
      !raw ||
      typeof raw.id !== 'string' ||
      !isCoordinate(raw.lat, 90) ||
      !isCoordinate(raw.lng, 180) ||
      (raw.link !== undefined && raw.link !== 'hike' && raw.link !== 'transit') ||
      (raw.overnight !== undefined && typeof raw.overnight !== 'boolean')
    ) {
      return null;
    }
    waypoints.push({
      id: raw.id,
      lat: raw.lat as number,
      lng: raw.lng as number,
      ...(raw.link === 'transit' ? { link: 'transit' as const } : {}),
      ...(raw.overnight ? { overnight: true } : {}),
    });
  }
  return waypoints;
}

function parsePrevious(value: unknown): Pick<SavedRoute, 'waypoints' | 'geometry' | 'segments'> | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const waypoints = parseWaypoints(raw.waypoints);
  const geometry = raw.geometry;
  const segments = raw.segments;
  if (!waypoints || !Array.isArray(geometry) || !Array.isArray(segments)) {
    return null;
  }
  let points = 0;
  for (const segment of segments as Array<Partial<RouteSegment>>) {
    if (!segment || !Array.isArray(segment.geometry) || typeof segment.sacScale !== 'string') {
      return null;
    }
    points += segment.geometry.length;
  }
  if (points + geometry.length > MAX_GEOMETRY_POINTS) {
    return null;
  }
  const isPoint = (point: unknown) =>
    Array.isArray(point) && point.length === 2 && isCoordinate(point[0], 90) && isCoordinate(point[1], 180);
  if (!geometry.every(isPoint) || !(segments as RouteSegment[]).every((segment) => segment.geometry.every(isPoint))) {
    return null;
  }
  return { waypoints, geometry: geometry as [number, number][], segments: segments as RouteSegment[] };
}

function isCoordinate(value: unknown, limit: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit;
}
