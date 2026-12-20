import { randomUUID } from 'node:crypto';
import type { RouteSegment, RouteSegmentScale, SavedRoute, Waypoint, WaypointLink } from './types.js';

/**
 * Route edits by the chat assistant. The assistant edits the waypoints; the backend then rebuilds
 * the geometry, keeping every hop whose two waypoints and link did not change (so stretches the
 * user drew in the map, roads included, survive) and routing the others on the trail graph.
 */

/**
 * One edit to the waypoint list. Flat on purpose (every field present, unused ones null) like
 * the research ops.
 *
 * - insert: new waypoint at `lat`/`lng` after waypoint `afterId` ("start" = new first waypoint).
 *   `link` says how it is reached from the previous waypoint (null = hike); `ref` names it for
 *   later ops in the same call.
 * - update: change `id`: its position (`lat` and `lng` together), `link` and/or `overnight`;
 *   null fields stay as they are.
 * - delete: remove `id`.
 */
export interface RouteOp {
  op: 'insert' | 'update' | 'delete';
  id: string | null;
  afterId: string | null;
  lat: number | null;
  lng: number | null;
  link: WaypointLink | null;
  overnight: boolean | null;
  ref: string | null;
}

export const MAX_WAYPOINTS = 300;

/** The parts of a route that describe its path. */
export type RoutePath = Pick<SavedRoute, 'waypoints' | 'geometry' | 'segments'>;
/** A waypoint within this distance of the route line counts as lying on it. */
const MATCH_M = 25;

const OPS = new Set(['insert', 'update', 'delete']);

/** True when `value` has the shape of a RouteOp (the model's tool input is not trusted). */
export function isRouteOp(value: unknown): value is RouteOp {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const raw = value as Record<string, unknown>;
  const optional = (key: string, check: (v: unknown) => boolean) =>
    raw[key] === undefined || raw[key] === null || check(raw[key]);
  const isString = (v: unknown) => typeof v === 'string';
  const isNumber = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  return (
    typeof raw.op === 'string' &&
    OPS.has(raw.op) &&
    ['id', 'afterId', 'ref'].every((key) => optional(key, isString)) &&
    optional('lat', (v) => isNumber(v) && Math.abs(v as number) <= 90) &&
    optional('lng', (v) => isNumber(v) && Math.abs(v as number) <= 180) &&
    optional('link', (v) => v === 'hike' || v === 'transit') &&
    optional('overnight', (v) => typeof v === 'boolean')
  );
}

type WaypointsResult = { ok: true; waypoints: Waypoint[] } | { ok: false; error: string };

/** Applies the ops in order, all or nothing. */
export function applyWaypointOps(waypoints: Waypoint[], ops: RouteOp[]): WaypointsResult {
  const list = waypoints.map((waypoint) => ({ ...waypoint }));
  const refs = new Map<string, string>();
  const resolve = (id: string | null | undefined): string | null =>
    id == null ? null : (refs.get(id) ?? id);
  const indexOf = (id: string | null) => (id ? list.findIndex((waypoint) => waypoint.id === id) : -1);

  for (const [index, op] of ops.entries()) {
    const fail = (message: string): WaypointsResult => ({
      ok: false,
      error: `op ${index + 1} (${op.op}): ${message}. No changes were made.`,
    });
    const lat = op.lat ?? null;
    const lng = op.lng ?? null;
    if ((lat === null) !== (lng === null)) {
      return fail('give lat and lng together');
    }

    switch (op.op) {
      case 'insert': {
        if (lat === null || lng === null) {
          return fail('lat and lng are required');
        }
        const afterId = resolve(op.afterId);
        let at: number;
        if (afterId === 'start') {
          at = 0;
        } else {
          const after = indexOf(afterId);
          if (after < 0) {
            return fail(`no waypoint with id ${op.afterId}`);
          }
          at = after + 1;
        }
        const waypoint: Waypoint = { id: randomUUID(), lat, lng };
        if (op.link === 'transit') {
          waypoint.link = 'transit';
        }
        if (op.overnight) {
          waypoint.overnight = true;
        }
        list.splice(at, 0, waypoint);
        if (op.ref) {
          refs.set(op.ref, waypoint.id);
        }
        break;
      }
      case 'update': {
        const at = indexOf(resolve(op.id));
        if (at < 0) {
          return fail(`no waypoint with id ${op.id}`);
        }
        const waypoint = list[at];
        if (lat !== null && lng !== null) {
          waypoint.lat = lat;
          waypoint.lng = lng;
        }
        if (op.link === 'transit') {
          waypoint.link = 'transit';
        } else if (op.link === 'hike') {
          delete waypoint.link;
        }
        if (op.overnight === true) {
          waypoint.overnight = true;
        } else if (op.overnight === false) {
          delete waypoint.overnight;
        }
        break;
      }
      case 'delete': {
        const at = indexOf(resolve(op.id));
        if (at < 0) {
          return fail(`no waypoint with id ${op.id}`);
        }
        list.splice(at, 1);
        break;
      }
    }
  }

  if (list.length < 2) {
    return { ok: false, error: 'A route needs at least two waypoints. No changes were made.' };
  }
  if (list.length > MAX_WAYPOINTS) {
    return { ok: false, error: `At most ${MAX_WAYPOINTS} waypoints. No changes were made.` };
  }
  // The first waypoint is reached by nothing; days cannot end at the start or the end.
  delete list[0].link;
  delete list[0].overnight;
  delete list[list.length - 1].overnight;
  return { ok: true, waypoints: list };
}

// --- Geometry -------------------------------------------------------------------------------

type Point = [number, number];

interface SegmentKind {
  sacScale: RouteSegmentScale;
  transit: boolean;
}

/** The route line as points, with the kind of each stretch between consecutive points. */
interface Track {
  points: Point[];
  /** kinds[k] belongs to the stretch points[k] → points[k + 1]. */
  kinds: SegmentKind[];
}

function trackOf(route: Pick<RoutePath, 'geometry' | 'segments'>): Track {
  const segments: RouteSegment[] =
    route.segments && route.segments.length > 0
      ? route.segments
      : [{ geometry: route.geometry, sacScale: 'unknown' }];
  const points: Point[] = [];
  const kinds: SegmentKind[] = [];
  for (const segment of segments) {
    const kind = { sacScale: segment.sacScale, transit: Boolean(segment.transit) };
    for (const point of segment.geometry) {
      const last = points.at(-1);
      if (last && last[0] === point[0] && last[1] === point[1]) {
        continue;
      }
      if (last) {
        kinds.push(kind);
      }
      points.push(point);
    }
  }
  return { points, kinds };
}

/**
 * Where each waypoint lies on the track (point index), searching forward from the previous
 * waypoint; null when a waypoint is not on the line.
 */
function locateWaypoints(track: Track, waypoints: Waypoint[]): Array<number | null> {
  const { points } = track;
  let from = 0;
  return waypoints.map((waypoint, i) => {
    const distance = (j: number) => haversineM(points[j][0], points[j][1], waypoint.lat, waypoint.lng);
    if (i === waypoints.length - 1 && points.length > 0 && distance(points.length - 1) <= MATCH_M) {
      return points.length - 1;
    }
    for (let j = from; j < points.length; j += 1) {
      if (distance(j) <= MATCH_M) {
        // Settle on the closest point of this pass, not the first one in range.
        while (j + 1 < points.length && distance(j + 1) < distance(j)) {
          j += 1;
        }
        from = j;
        return j;
      }
    }
    return null;
  });
}

function sliceSegments(track: Track, start: number, end: number): RouteSegment[] {
  const segments: RouteSegment[] = [];
  for (let k = start; k < end; k += 1) {
    const kind = track.kinds[k];
    const last = segments.at(-1);
    if (last && last.sacScale === kind.sacScale && Boolean(last.transit) === kind.transit) {
      last.geometry.push(track.points[k + 1]);
    } else {
      segments.push({
        geometry: [track.points[k], track.points[k + 1]],
        sacScale: kind.sacScale,
        ...(kind.transit ? { transit: true } : {}),
      });
    }
  }
  return segments;
}

/** The route's geometry cut at its waypoints: entry i - 1 is the hop to waypoint i; null when unknown. */
export function splitIntoHops(route: RoutePath): Array<RouteSegment[] | null> {
  const track = trackOf(route);
  const at = locateWaypoints(track, route.waypoints);
  const hops: Array<RouteSegment[] | null> = [];
  for (let i = 1; i < route.waypoints.length; i += 1) {
    const start = at[i - 1];
    const end = at[i];
    hops.push(start != null && end != null && end >= start ? sliceSegments(track, start, end) : null);
  }
  return hops;
}

/** Routes hiking hops for {@link rebuildRoute}; built only when a hop needs it. */
export interface HikeRouter {
  /** The nearest routable point, or null when no trail is near. */
  snap(lat: number, lng: number): Point | null;
  /** Segments along trails from `from` to `to`, or null when they are not connected. */
  path(from: Point, to: Point): RouteSegment[] | null;
}

export interface HopReport {
  /** 1-based number of the waypoint this hop ends at. */
  to: number;
  rerouted: boolean;
  transit: boolean;
  lengthM: number;
  /** Set when a hiking hop could not follow trails and is a straight line. */
  straight?: boolean;
}

export interface RebuiltRoute {
  waypoints: Waypoint[];
  geometry: Point[];
  segments: RouteSegment[];
  hops: HopReport[];
  /** 1-based positions of waypoints that had to be snapped but were too far from any way. */
  unsnapped: number[];
}

/**
 * New geometry for `waypoints`, the edited waypoints of `route`. Hops whose ends and link are
 * unchanged keep their old geometry; the others are routed (`makeRouter` gets every point that
 * needs routing, to load the right area). Moved or new waypoints next to a hiking hop snap onto
 * the nearest trail.
 */
export function rebuildRoute(
  route: RoutePath,
  waypoints: Waypoint[],
  makeRouter: (points: Array<{ lat: number; lng: number }>) => HikeRouter,
): RebuiltRoute {
  const oldHops = new Map<string, { from: Waypoint; to: Waypoint; segments: RouteSegment[] | null }>();
  const oldSegments = splitIntoHops(route);
  for (let i = 1; i < route.waypoints.length; i += 1) {
    const from = route.waypoints[i - 1];
    const to = route.waypoints[i];
    oldHops.set(`${from.id}>${to.id}`, { from, to, segments: oldSegments[i - 1] });
  }
  const oldById = new Map(route.waypoints.map((waypoint) => [waypoint.id, waypoint]));
  const samePlace = (a: Waypoint, b: Waypoint) => a.lat === b.lat && a.lng === b.lng;

  const reusable = (i: number): RouteSegment[] | null => {
    const from = waypoints[i - 1];
    const to = waypoints[i];
    const old = oldHops.get(`${from.id}>${to.id}`);
    if (
      !old?.segments ||
      !samePlace(old.from, from) ||
      !samePlace(old.to, to) ||
      (old.to.link ?? 'hike') !== (to.link ?? 'hike')
    ) {
      return null;
    }
    return old.segments;
  };

  const next = waypoints.map((waypoint) => ({ ...waypoint }));
  const kept = next.map((_, i) => (i === 0 ? null : reusable(i)));
  const hikeHopsToRoute: number[] = [];
  for (let i = 1; i < next.length; i += 1) {
    if (!kept[i] && next[i].link !== 'transit') {
      hikeHopsToRoute.push(i);
    }
  }

  let router: HikeRouter | null = null;
  const unsnapped: number[] = [];
  if (hikeHopsToRoute.length > 0) {
    const points = hikeHopsToRoute.flatMap((i) => [next[i - 1], next[i]]);
    router = makeRouter(points);
    // Snap moved and new waypoints that start or end a hiking hop onto the trail network.
    const touchesHike = new Set(hikeHopsToRoute.flatMap((i) => [i - 1, i]));
    for (const i of touchesHike) {
      const old = oldById.get(next[i].id);
      if (old && samePlace(old, next[i])) {
        continue;
      }
      const snapped = router.snap(next[i].lat, next[i].lng);
      if (snapped) {
        next[i].lat = snapped[0];
        next[i].lng = snapped[1];
      } else {
        unsnapped.push(i + 1);
      }
    }
  }

  const segments: RouteSegment[] = [];
  const hops: HopReport[] = [];
  for (let i = 1; i < next.length; i += 1) {
    const from: Point = [next[i - 1].lat, next[i - 1].lng];
    const to: Point = [next[i].lat, next[i].lng];
    const transit = next[i].link === 'transit';
    let hop = kept[i];
    let straight = false;
    if (!hop) {
      if (transit) {
        hop = [{ geometry: [from, to], sacScale: 'unknown', transit: true }];
      } else {
        const path = router!.path(from, to);
        if (path) {
          hop = path.map((segment) => ({ ...segment, geometry: [...segment.geometry] }));
          if (hop.length > 0) {
            // The path runs between trail nodes; make it start and end at the waypoints.
            hop[0].geometry.unshift(from);
            hop[hop.length - 1].geometry.push(to);
          }
        } else {
          hop = [{ geometry: [from, to], sacScale: 'unknown' }];
          straight = true;
        }
      }
    }
    appendSegments(segments, hop);
    hops.push({
      to: i + 1,
      rerouted: !kept[i],
      transit,
      lengthM: transit ? 0 : lengthM(hop),
      ...(straight ? { straight: true } : {}),
    });
  }

  return { waypoints: next, geometry: flatten(segments), segments, hops, unsnapped };
}

function appendSegments(target: RouteSegment[], next: RouteSegment[]): void {
  for (const segment of next) {
    const last = target.at(-1);
    if (last && last.sacScale === segment.sacScale && Boolean(last.transit) === Boolean(segment.transit)) {
      for (const point of segment.geometry) {
        pushPoint(last.geometry, point);
      }
      continue;
    }
    const geometry: Point[] = [];
    for (const point of segment.geometry) {
      pushPoint(geometry, point);
    }
    target.push({ geometry, sacScale: segment.sacScale, ...(segment.transit ? { transit: true } : {}) });
  }
}

function flatten(segments: RouteSegment[]): Point[] {
  const points: Point[] = [];
  for (const segment of segments) {
    for (const point of segment.geometry) {
      pushPoint(points, point);
    }
  }
  return points;
}

function pushPoint(points: Point[], point: Point): void {
  const last = points.at(-1);
  if (!last || last[0] !== point[0] || last[1] !== point[1]) {
    points.push(point);
  }
}

// --- For the model --------------------------------------------------------------------------

/** Metres along the segments, transit stretches excluded. */
export function lengthM(segments: RouteSegment[]): number {
  let total = 0;
  for (const segment of segments) {
    if (segment.transit) {
      continue;
    }
    for (let k = 1; k < segment.geometry.length; k += 1) {
      const [lat1, lng1] = segment.geometry[k - 1];
      const [lat2, lng2] = segment.geometry[k];
      total += haversineM(lat1, lng1, lat2, lng2);
    }
  }
  return total;
}

/** "T2 5.1 km, T3 1.2 km": km per grade of a hop's hiking stretches. */
function gradeSummary(segments: RouteSegment[]): string {
  const byGrade = new Map<string, number>();
  for (const segment of segments) {
    if (!segment.transit) {
      const grade = segment.sacScale === 'unknown' ? 'unrated' : segment.sacScale;
      byGrade.set(grade, (byGrade.get(grade) ?? 0) + lengthM([segment]));
    }
  }
  return [...byGrade]
    .filter(([, metres]) => metres >= 50)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([grade, metres]) => `${grade} ${(metres / 1000).toFixed(1)} km`)
    .join(', ');
}

/**
 * The waypoints as a numbered list with ids, how each is reached, and the named place it lies
 * at (`placeAt` looks up huts and stations nearby).
 */
export function renderWaypoints(
  route: SavedRoute,
  placeAt: (lat: number, lng: number) => string | null,
): string {
  const hops = splitIntoHops(route);
  return route.waypoints
    .map((waypoint, i) => {
      const parts = [`${i + 1}. [${waypoint.id}] ${waypoint.lat.toFixed(5)}, ${waypoint.lng.toFixed(5)}`];
      if (i === 0) {
        parts.push('start');
      } else if (waypoint.link === 'transit') {
        parts.push('reached by public transport / lift');
      } else {
        const hop = hops[i - 1];
        parts.push(
          hop
            ? `reached on foot, ${(lengthM(hop) / 1000).toFixed(1)} km${gradeSummary(hop) ? ` (${gradeSummary(hop)})` : ''}`
            : 'reached on foot',
        );
      }
      if (waypoint.overnight) {
        parts.push('overnight stop (day ends here)');
      }
      if (i === route.waypoints.length - 1) {
        parts.push('end');
      }
      const place = placeAt(waypoint.lat, waypoint.lng);
      if (place) {
        parts.push(`at ${place}`);
      }
      return parts.join(' · ');
    })
    .join('\n');
}

export function haversineM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(a));
}
