import { describe, expect, it } from 'vitest';
import { Hut } from '../models/hut.model';
import { SavedRoute } from '../models/route.model';
import {
  buildRouteMarkers,
  countedRouteGeometry,
  countedRouteLengthKm,
  distanceAlongRoute,
  hutsNearRoute,
  routeElevationChange,
  routeElevationStats,
  sampleCountedRoute,
  sampleRouteGeometry,
  splitRouteIntoDays,
  totalRouteLengthKm,
  walkingHours,
} from './route-profile.utils';

describe('route-profile.utils', () => {
  const geometry: [number, number][] = [
    [47.0, 12.0],
    [47.01, 12.01],
    [47.02, 12.02],
  ];

  it('computes total route length', () => {
    expect(totalRouteLengthKm(geometry)).toBeGreaterThan(0);
  });

  it('samples geometry with start and end points', () => {
    const samples = sampleRouteGeometry(geometry, 10, 0.2);
    expect(samples[0].distanceKm).toBe(0);
    expect(samples[samples.length - 1].distanceKm).toBeCloseTo(totalRouteLengthKm(geometry), 2);
  });

  it('samples long routes evenly instead of only the start', () => {
    const longGeometry: [number, number][] = [];
    let lat = 47.0;
    const lng = 10.0;
    longGeometry.push([lat, lng]);
    for (let i = 0; i < 1230; i++) {
      lat += 0.02 / 111;
      longGeometry.push([lat, lng]);
    }

    const samples = sampleRouteGeometry(longGeometry);
    const totalKm = totalRouteLengthKm(longGeometry);
    const gaps = samples.slice(1).map((sample, index) => sample.distanceKm - samples[index].distanceKm);
    const maxGap = Math.max(...gaps);

    expect(samples.length).toBeLessThanOrEqual(200);
    expect(samples.length).toBeGreaterThan(50);
    expect(samples[samples.length - 1].distanceKm).toBeCloseTo(totalKm, 1);
    expect(maxGap).toBeLessThan(totalKm / 10);
    expect(samples.some((sample) => sample.distanceKm > totalKm * 0.5)).toBe(true);
  });

  it('keeps later waypoints monotonic on routes that fold back on themselves', () => {
    const loopGeometry: [number, number][] = [
      [47.0, 12.0],
      [47.01, 12.0],
      [47.02, 12.0],
      [47.02, 12.01],
      [47.01, 12.01],
      [47.005, 12.005],
    ];
    const route: SavedRoute = {
      id: 'loop',
      name: 'Loop',
      createdAt: '2026-01-01T00:00:00.000Z',
      marks: { hike: false, photo: false, text: false },
      waypoints: [
        { id: 'wp-1', lat: 47.0, lng: 12.0 },
        { id: 'wp-2', lat: 47.02, lng: 12.0 },
        { id: 'wp-3', lat: 47.005, lng: 12.005 },
      ],
      geometry: loopGeometry,
    };

    const markers = buildRouteMarkers(route, []).filter((marker) => marker.kind === 'waypoint');
    expect(markers[0].distanceKm).toBeLessThan(markers[1].distanceKm);
    expect(markers[1].distanceKm).toBeLessThan(markers[2].distanceKm);
  });

  it('finds huts near the route', () => {
    const huts: Hut[] = [
      {
        id: 'near',
        name: 'Near hut',
        lat: 47.005,
        lng: 12.005,
        hutType: 'alpine_hut',
      },
      {
        id: 'far',
        name: 'Far hut',
        lat: 48,
        lng: 13,
        hutType: 'alpine_hut',
      },
    ];

    const nearby = hutsNearRoute(geometry, huts, 1.5);
    expect(nearby.map((hut) => hut.id)).toEqual(['near']);
  });

  it('builds waypoint and hut markers sorted by distance', () => {
    const route: SavedRoute = {
      id: 'route-1',
      name: 'Test',
      createdAt: '2026-01-01T00:00:00.000Z',
      marks: { hike: false, photo: false, text: false },
      waypoints: [
        { id: 'wp-1', lat: 47.0, lng: 12.0 },
        { id: 'wp-2', lat: 47.02, lng: 12.02 },
      ],
      geometry,
    };
    const huts: Hut[] = [
      {
        id: 'hut-1',
        name: 'Mid hut',
        lat: 47.01,
        lng: 12.01,
        elevation: 2100,
        hutType: 'alpine_hut',
      },
    ];

    const markers = buildRouteMarkers(route, huts);
    expect(markers).toHaveLength(3);
    expect(markers[0].kind).toBe('waypoint');
    expect(markers[markers.length - 1].kind).toBe('waypoint');
    expect(distanceAlongRoute(geometry, 47.01, 12.01)).toBeGreaterThan(0);
  });

  it('sums ascent and descent while ignoring small DEM noise', () => {
    const change = routeElevationChange([
      { lat: 47, lng: 12, distanceKm: 0, elevation: 1000 },
      { lat: 47, lng: 12, distanceKm: 0.1, elevation: 1001 },
      { lat: 47, lng: 12, distanceKm: 0.2, elevation: 1100 },
      { lat: 47, lng: 12, distanceKm: 0.3, elevation: 1099 },
      { lat: 47, lng: 12, distanceKm: 0.4, elevation: 1000 },
    ]);

    // 1000→1001 and 1100→1099 ignored; 1001→1100 = 99; 1099→1000 = 99
    expect(change.ascentM).toBeCloseTo(99, 5);
    expect(change.descentM).toBeCloseTo(99, 5);
  });

  it('excludes transit segments from counted length and elevation change', () => {
    const hikeA: [number, number][] = [
      [47.0, 12.0],
      [47.01, 12.0],
    ];
    const transit: [number, number][] = [
      [47.01, 12.0],
      [47.05, 12.0],
    ];
    const hikeB: [number, number][] = [
      [47.05, 12.0],
      [47.06, 12.0],
    ];

    const route: SavedRoute = {
      id: 'mixed',
      name: 'Mixed',
      createdAt: '2026-01-01T00:00:00.000Z',
      marks: { hike: false, photo: false, text: false },
      waypoints: [
        { id: 'wp-1', lat: 47.0, lng: 12.0 },
        { id: 'wp-2', lat: 47.01, lng: 12.0 },
        { id: 'wp-3', lat: 47.05, lng: 12.0, link: 'transit' },
        { id: 'wp-4', lat: 47.06, lng: 12.0 },
      ],
      geometry: [...hikeA, transit[1], hikeB[1]],
      segments: [
        { geometry: hikeA, sacScale: 'T2' },
        { geometry: transit, sacScale: 'unknown', transit: true },
        { geometry: hikeB, sacScale: 'T2' },
      ],
    };

    expect(countedRouteLengthKm(route)).toBeCloseTo(
      totalRouteLengthKm(hikeA) + totalRouteLengthKm(hikeB),
      5,
    );
    expect(countedRouteLengthKm(route)).toBeLessThan(totalRouteLengthKm(route.geometry));

    const counted = countedRouteGeometry(route);
    expect(counted).toEqual([
      [47.0, 12.0],
      [47.01, 12.0],
      [47.05, 12.0],
      [47.06, 12.0],
    ]);

    const samples = sampleCountedRoute(route).map((sample, index) => ({
      ...sample,
      elevation: 1000 + index * 10,
    }));
    expect(samples[samples.length - 1].distanceKm).toBeCloseTo(countedRouteLengthKm(route), 5);
    const change = routeElevationChange(samples);
    expect(change.ascentM).toBeGreaterThan(0);
    expect(change.descentM).toBe(0);

    const markers = buildRouteMarkers(route, []).filter((marker) => marker.kind === 'waypoint');
    expect(markers.map((marker) => marker.id)).toEqual(['wp-1', 'wp-2', 'wp-4']);
  });

  it('computes min, max and the 80% elevation band weighted by distance', () => {
    // Linear climb 1000 → 2000 m over 1 km: band is 10th–90th percentile.
    const stats = routeElevationStats([
      { lat: 47, lng: 12, distanceKm: 0, elevation: 1000 },
      { lat: 47, lng: 12, distanceKm: 0.5, elevation: 1500 },
      { lat: 47, lng: 12, distanceKm: 1, elevation: 2000 },
    ]);
    expect(stats?.minM).toBe(1000);
    expect(stats?.maxM).toBe(2000);
    expect(stats?.coreFromM).toBeCloseTo(1100, 3);
    expect(stats?.coreToM).toBeCloseTo(1900, 3);
  });

  it('keeps short spikes out of the 80% band', () => {
    // 9 km flat at 1000 m, then a 1 km climb to 2000 m.
    const stats = routeElevationStats([
      { lat: 47, lng: 12, distanceKm: 0, elevation: 1000 },
      { lat: 47, lng: 12, distanceKm: 9, elevation: 1000 },
      { lat: 47, lng: 12, distanceKm: 10, elevation: 2000 },
    ]);
    expect(stats?.maxM).toBe(2000);
    expect(stats?.coreFromM).toBeCloseTo(1000, 3);
    expect(stats?.coreToM).toBeCloseTo(1000, 3);
  });

  it('returns null when no elevations are known', () => {
    expect(routeElevationStats([{ lat: 47, lng: 12, distanceKm: 0 }])).toBeNull();
  });

  describe('splitRouteIntoDays', () => {
    const line: [number, number][] = [
      [47.0, 12.0],
      [47.01, 12.0],
      [47.02, 12.0],
      [47.03, 12.0],
    ];
    const tour = (overnight: boolean[]): SavedRoute => ({
      id: 'r',
      name: 'Tour',
      createdAt: '',
      marks: { hike: false, photo: false, text: false },
      geometry: line,
      waypoints: line.map(([lat, lng], i) => ({
        id: `w${i}`,
        lat,
        lng,
        ...(overnight[i] ? { overnight: true } : {}),
      })),
    });

    it('returns no days for a route without overnight stops', () => {
      expect(splitRouteIntoDays(tour([false, false, false, false]), [])).toEqual([]);
    });

    it('ignores overnight marks on the first and last waypoint', () => {
      expect(splitRouteIntoDays(tour([true, false, false, true]), [])).toEqual([]);
    });

    it('splits at overnight waypoints with distance per day', () => {
      const route = tour([false, true, false, false]);
      const days = splitRouteIntoDays(route, []);
      const total = countedRouteLengthKm(route);
      expect(days.map((day) => [day.day, day.endWaypoint, day.overnight])).toEqual([
        [1, 2, true],
        [2, 4, false],
      ]);
      expect(days[0].km).toBeCloseTo(total / 3, 2);
      expect(days[0].km + days[1].km).toBeCloseTo(total, 6);
      expect(days[0].ascentM).toBeUndefined();
      expect(days[0].hours).toBeUndefined();
    });

    it('adds ascent, descent and walking time per day from elevations', () => {
      const route = tour([false, false, true, false]);
      const samples = sampleCountedRoute(route, 31).map((sample) => ({
        ...sample,
        // Up 600 m over the first two thirds, then down 300 m.
        elevation:
          sample.distanceKm <= (2 * countedRouteLengthKm(route)) / 3
            ? 1000 + (sample.distanceKm / ((2 * countedRouteLengthKm(route)) / 3)) * 600
            : 1600 - ((sample.distanceKm - (2 * countedRouteLengthKm(route)) / 3) /
                (countedRouteLengthKm(route) / 3)) * 300,
      }));
      const [day1, day2] = splitRouteIntoDays(route, samples);
      expect(day1.ascentM).toBeCloseTo(600, 0);
      expect(day1.descentM).toBeCloseTo(0, 0);
      expect(day2.ascentM).toBeCloseTo(0, 0);
      expect(day2.descentM).toBeCloseTo(300, 0);
      expect(day1.hours).toBeCloseTo(walkingHours(day1.km, 600, 0), 1);
    });
  });

  it('computes walking time by the DAV/SAC rule', () => {
    // 8 km flat: 2 h; 900 m up: 3 h + 2 km / 4 / 2.
    expect(walkingHours(8, 0, 0)).toBeCloseTo(2);
    expect(walkingHours(2, 900, 0)).toBeCloseTo(3.25);
  });
});
