import { haversineM, type PointOnWay, type WalkLimits } from './hut-graph/graph.js';
import { bboxOfPoints, loadRegion } from './hut-graph/region.js';
import type { HikeRouter } from './route-edit.js';

/**
 * The one router for saved routes: the map's planner (POST /api/routing/route) and the route
 * assistant's edits both use it, on the trails and roads in the database. It takes the shortest
 * way over every trail grade, unrated ways and roads: the waypoints say where the route goes.
 */
export const ROUTING_LIMITS: WalkLimits = { maxSac: 6, allowUnrated: true, allowRoads: true };

/** A click this close to a trail or road snaps onto it; further away the hop is a straight line. */
export const PLANNER_SNAP_M = 75;

export interface RouterOptions {
  /** How far a waypoint may be from a way and still be routed along ways. */
  snapM: number;
  /** A waypoint this close to a hut or station starts at the hut's own point on the trail. */
  placeSnapM?: number;
}

/** A router over the area around `points` (loaded with roads; throws when the area is too large). */
export function createRouter(points: Array<{ lat: number; lng: number }>, options: RouterOptions): HikeRouter {
  const region = loadRegion(bboxOfPoints(points, 2), { roads: true });
  const graph = region.graph;

  const resolve = (lat: number, lng: number): PointOnWay | null => {
    if (options.placeSnapM) {
      let best: { lat: number; lng: number; distanceM: number } | null = null;
      for (const place of [...region.huts.values(), ...region.trailheads.values()]) {
        const distanceM = haversineM(lat, lng, place.lat, place.lng);
        const snap = graph.snaps.get(place.id);
        if (snap && distanceM <= options.placeSnapM && (!best || distanceM < best.distanceM)) {
          best = { lat: graph.nodeLat(snap.node), lng: graph.nodeLng(snap.node), distanceM };
        }
      }
      const atPlace = best && graph.locate(best.lat, best.lng, 1, ROUTING_LIMITS);
      if (atPlace) {
        return atPlace;
      }
    }
    return graph.locate(lat, lng, options.snapM, ROUTING_LIMITS);
  };

  return {
    snap(lat, lng) {
      const point = resolve(lat, lng);
      return point ? [point.lat, point.lng] : null;
    },
    path(from, to) {
      const start = resolve(from[0], from[1]);
      const end = resolve(to[0], to[1]);
      return start && end ? graph.routeBetween(start, end, ROUTING_LIMITS, 'distance') : null;
    },
  };
}
