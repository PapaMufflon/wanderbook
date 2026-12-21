import { Waypoint } from '../models/route.model';
import { haversineKm } from './geo.utils';
import { newUuid } from './id.utils';

/** A waypoint this close to a hut is taken to be at the hut. */
const HUT_WAYPOINT_MATCH_KM = 0.15;

export type OvernightHutChange =
  /** Only the overnight mark of an existing waypoint changed: the path stays as it is. */
  | { kind: 'toggled'; waypoints: Waypoint[]; index: number; overnight: boolean }
  /** A new overnight waypoint at the hut: the hops around it need routing. */
  | { kind: 'inserted'; waypoints: Waypoint[]; index: number }
  | { kind: 'refused'; message: string };

/** Index of the waypoint nearest to (lat, lng) that counts as being at a hut there, or -1. */
export function waypointIndexAtHut(waypoints: readonly Waypoint[], lat: number, lng: number): number {
  let nearestIndex = -1;
  let nearestKm = HUT_WAYPOINT_MATCH_KM;
  waypoints.forEach((waypoint, index) => {
    const km = haversineKm(lat, lng, waypoint.lat, waypoint.lng);
    if (km <= nearestKm) {
      nearestKm = km;
      nearestIndex = index;
    }
  });
  return nearestIndex;
}

/** True when a waypoint at the hut at (lat, lng) is an overnight stop. */
export function isOvernightHut(waypoints: readonly Waypoint[], lat: number, lng: number): boolean {
  const index = waypointIndexAtHut(waypoints, lat, lng);
  return index >= 0 && waypoints[index].overnight === true;
}

/**
 * Make the hut at (lat, lng) an overnight stop, or stop being one. A waypoint already at the hut
 * has its overnight mark toggled; otherwise a new overnight waypoint is put at the hut, in the hop
 * where it adds the shortest detour.
 */
export function toggleOvernightHut(
  waypoints: readonly Waypoint[],
  name: string,
  lat: number,
  lng: number,
): OvernightHutChange {
  if (waypoints.length < 2) {
    return { kind: 'refused', message: 'Vor der Wahl einer Übernachtungshütte Start und Ziel setzen.' };
  }

  const atHut = waypointIndexAtHut(waypoints, lat, lng);
  if (atHut >= 0) {
    if (atHut === 0 || atHut === waypoints.length - 1) {
      return { kind: 'refused', message: `${name} is the start or end of the route, not an overnight stop.` };
    }
    const overnight = waypoints[atHut].overnight !== true;
    const next = waypoints.map((waypoint, index) => {
      if (index !== atHut) {
        return waypoint;
      }
      const { overnight: _removed, ...rest } = waypoint;
      return overnight ? { ...rest, overnight: true } : rest;
    });
    return { kind: 'toggled', waypoints: next, index: atHut, overnight };
  }

  let insertAt = 1;
  let bestDetour = Infinity;
  for (let i = 1; i < waypoints.length; i++) {
    const prev = waypoints[i - 1];
    const next = waypoints[i];
    const detour =
      haversineKm(prev.lat, prev.lng, lat, lng) +
      haversineKm(lat, lng, next.lat, next.lng) -
      haversineKm(prev.lat, prev.lng, next.lat, next.lng);
    if (detour < bestDetour) {
      bestDetour = detour;
      insertAt = i;
    }
  }

  const hut: Waypoint = { id: newUuid(), lat, lng, overnight: true };
  return {
    kind: 'inserted',
    waypoints: [...waypoints.slice(0, insertAt), hut, ...waypoints.slice(insertAt)],
    index: insertAt,
  };
}

/** Status line for a change made by toggleOvernightHut. */
export function overnightHutMessage(change: OvernightHutChange, name: string): string {
  if (change.kind === 'refused') {
    return change.message;
  }
  if (change.kind === 'toggled' && !change.overnight) {
    return `${name} is no longer an overnight stop.`;
  }
  return `Tag endet bei ${name} (Wegpunkt ${change.index + 1}).`;
}
