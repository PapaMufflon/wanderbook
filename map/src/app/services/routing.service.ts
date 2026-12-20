import { Injectable } from '@angular/core';
import { API_BASE } from '../api-base';
import { RouteGeometry, RouteSegment, Waypoint } from '../models/route.model';

export interface RoutingResult {
  /** The waypoints as routed: moved and new ones snapped onto the nearest trail or road. */
  waypoints: Waypoint[];
  geometry: [number, number][];
  segments: RouteSegment[];
  /** 1-based numbers of the waypoints whose hop had no trail or road and is a straight line. */
  straightHops: number[];
  /** 1-based numbers of waypoints with no trail or road nearby (single-waypoint drafts only). */
  unsnapped: number[];
}

/**
 * Routes waypoints in the backend, on the trails and roads in its database: the same router the
 * route assistant uses, so a route comes out the same whoever edits it.
 */
@Injectable({ providedIn: 'root' })
export class RoutingService {
  /**
   * Routes `waypoints`. With `previous` (the path as last routed), unchanged hops keep their
   * geometry and only changed ones are routed.
   */
  async route(
    waypoints: Waypoint[],
    previous: RouteGeometry | null,
    signal?: AbortSignal,
  ): Promise<RoutingResult> {
    const response = await fetch(`${API_BASE}/routing/route`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ waypoints, previous }),
      signal,
    });
    const body = (await response.json().catch(() => null)) as (RoutingResult & { error?: string }) | null;
    if (!response.ok || !body || !Array.isArray(body.waypoints)) {
      throw new Error(body?.error ?? `Routing fehlgeschlagen (${response.status})`);
    }
    return body;
  }
}
