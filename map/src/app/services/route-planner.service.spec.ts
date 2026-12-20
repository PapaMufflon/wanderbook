import { describe, expect, it, vi } from 'vitest';
import { RouteGeometry, SavedRoute, Waypoint } from '../models/route.model';
import { RoadsService } from './roads.service';
import { RoutePlannerService } from './route-planner.service';
import { RoutingResult, RoutingService } from './routing.service';

const BOUNDS = { south: 47, west: 11, north: 47.1, east: 11.1 };

function snapLat(lat: number): number {
  return Math.round((Math.floor(lat * 1000) / 1000 + 0.0005) * 1e5) / 1e5;
}

/** Snaps waypoints onto a 0.001° grid (+0.0005°), idempotent like the backend, joined by T2 lines. */
function fakeRouting() {
  const calls: Array<{ waypoints: Waypoint[]; previous: RouteGeometry | null }> = [];
  const pending: Array<() => void> = [];
  const service = {
    route: vi.fn((waypoints: Waypoint[], previous: RouteGeometry | null) => {
      calls.push({ waypoints, previous });
      const snapped = waypoints.map((w) => ({ ...w, lat: snapLat(w.lat) }));
      const result: RoutingResult = {
        waypoints: snapped,
        geometry: snapped.map((w) => [w.lat, w.lng] as [number, number]),
        segments: [{ geometry: snapped.map((w) => [w.lat, w.lng] as [number, number]), sacScale: 'T2' }],
        straightHops: [],
        unsnapped: [],
      };
      return new Promise<RoutingResult>((resolve) => pending.push(() => resolve(result)));
    }),
  };
  const flush = async () => {
    while (pending.length > 0) {
      pending.shift()!();
      await Promise.resolve();
      await Promise.resolve();
    }
  };
  return { service, calls, flush };
}

function planner(routing: ReturnType<typeof fakeRouting>) {
  const roads = { fetchForBounds: vi.fn(() => Promise.resolve([])), clear: vi.fn() };
  return new RoutePlannerService(
    routing.service as unknown as RoutingService,
    roads as unknown as RoadsService,
  );
}

describe('RoutePlannerService', () => {
  it('routes in the backend and moves waypoints onto the snapped points', async () => {
    const routing = fakeRouting();
    const service = planner(routing);
    await service.preparePlanning(BOUNDS, 13);

    service.addWaypointAt(47.01, 11.01);
    await routing.flush();
    service.addWaypointAt(47.02, 11.02);
    expect(service.routing()).toBe(true);
    await routing.flush();

    expect(service.routing()).toBe(false);
    expect(service.waypoints().map((w) => w.lat)).toEqual([47.0105, 47.0205]);
    expect(service.geometry()).toHaveLength(2);
    // With one waypoint routed there is no path to keep yet.
    expect(routing.calls[1].previous).toBeNull();
  });

  it('ignores an answer for waypoints that changed meanwhile', async () => {
    const routing = fakeRouting();
    const service = planner(routing);
    await service.preparePlanning(BOUNDS, 13);

    service.addWaypointAt(47.01, 11.01);
    service.addWaypointAt(47.02, 11.02);
    await routing.flush();

    // The first answer was dropped; the second covers both waypoints.
    expect(service.waypoints()).toHaveLength(2);
    expect(service.geometry()).toHaveLength(2);
    expect(service.waypoints()[1].lat).toBe(47.0205);
  });

  it('starts editing from the saved path without routing, then sends it as previous', async () => {
    const routing = fakeRouting();
    const service = planner(routing);
    const route: SavedRoute = {
      id: 'r',
      name: 'Saved',
      waypoints: [
        { id: 'a', lat: 47, lng: 11 },
        { id: 'b', lat: 47.01, lng: 11.01 },
      ],
      geometry: [
        [47, 11],
        [47.005, 11.002],
        [47.01, 11.01],
      ],
      segments: [{ geometry: [[47, 11], [47.005, 11.002], [47.01, 11.01]], sacScale: 'road' }],
      createdAt: '2026-01-01T00:00:00.000Z',
      marks: { hike: false, photo: false, text: false },
    };

    await service.prepareEditPlanning(route, BOUNDS, 13);
    expect(routing.calls).toHaveLength(0);
    expect(service.geometry()).toEqual(route.geometry);

    service.addWaypointAt(47.02, 11.02);
    await routing.flush();
    expect(routing.calls[0].previous?.geometry).toEqual(route.geometry);
    expect(routing.calls[0].previous?.waypoints.map((w) => w.id)).toEqual(['a', 'b']);
  });

  it('inserts a clicked hut as an overnight stop in the hop with the shortest detour', async () => {
    const routing = fakeRouting();
    const service = planner(routing);
    await service.preparePlanning(BOUNDS, 13);
    service.addWaypointAt(47.01, 11.0);
    service.addWaypointAt(47.03, 11.0);
    service.addWaypointAt(47.05, 11.0);
    await routing.flush();

    service.setOvernightHut('Hut', 47.04, 11.001);
    await routing.flush();

    const waypoints = service.waypoints();
    expect(waypoints).toHaveLength(4);
    expect(waypoints[3].lng).toBe(11.0);
    expect(waypoints[2].overnight).toBe(true);
    expect(waypoints[2].lng).toBe(11.001);
  });

  it('toggles the overnight mark of a waypoint already at the clicked hut', async () => {
    const routing = fakeRouting();
    const service = planner(routing);
    await service.preparePlanning(BOUNDS, 13);
    service.addWaypointAt(47.01, 11.0);
    service.addWaypointAt(47.03, 11.0);
    service.addWaypointAt(47.05, 11.0);
    await routing.flush();

    service.setOvernightHut('Hut', 47.0305, 11.0005);
    expect(service.waypoints()).toHaveLength(3);
    expect(service.waypoints()[1].overnight).toBe(true);

    service.setOvernightHut('Hut', 47.0305, 11.0005);
    expect(service.waypoints()[1].overnight).toBeUndefined();

    // The start of the route cannot be an overnight stop.
    service.setOvernightHut('Hut', 47.0105, 11.0);
    expect(service.waypoints()[0].overnight).toBeUndefined();
    expect(service.waypoints()).toHaveLength(3);
  });

  it('will not save while a routing answer is outstanding', async () => {
    const routing = fakeRouting();
    const service = planner(routing);
    await service.preparePlanning(BOUNDS, 13);
    service.addWaypointAt(47.01, 11.01);
    await routing.flush();
    service.addWaypointAt(47.02, 11.02);

    expect(service.buildSavedRoute('Test')).toBeNull();
    expect(service.statusMessage()).toContain('Route wird noch berechnet');
    await routing.flush();
    expect(service.buildSavedRoute('Test')?.waypoints).toHaveLength(2);
  });
});
