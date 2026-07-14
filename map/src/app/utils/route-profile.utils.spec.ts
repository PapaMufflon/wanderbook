import { describe, expect, it } from 'vitest';
import { Hut } from '../models/hut.model';
import { SavedRoute } from '../models/route.model';
import {
  buildRouteMarkers,
  distanceAlongRoute,
  hutsNearRoute,
  sampleRouteGeometry,
  totalRouteLengthKm,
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
});
