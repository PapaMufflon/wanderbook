import { describe, expect, it, vi } from 'vitest';
import { OverpassRoadsService, parseOverpassElements } from './overpass-roads.service';
import { boundsContains, buildRoadsQuery } from '../utils/overpass.utils';

describe('parseOverpassElements', () => {
  it('converts Overpass way elements to road GeoJSON features', () => {
    const features = parseOverpassElements([
      {
        type: 'way',
        id: 42,
        geometry: [
          { lat: 47.123456, lon: 12.654321 },
          { lat: 47.123556, lon: 12.654421 },
        ],
        tags: {
          highway: 'residential',
          name: 'Dorfstraße',
        },
      },
    ]);

    expect(features).toHaveLength(1);
    expect(features[0].properties).toEqual({
      name: 'Dorfstraße',
      osmId: 'way/42',
      highway: 'residential',
    });
    expect(features[0].geometry.coordinates).toEqual([
      [12.65432, 47.12346],
      [12.65442, 47.12356],
    ]);
  });

  it('deduplicates features by osmId', () => {
    const element = {
      type: 'way',
      id: 7,
      geometry: [
        { lat: 47, lon: 12 },
        { lat: 47.001, lon: 12.001 },
      ],
      tags: { highway: 'footway' },
    };

    const features = parseOverpassElements([element, element]);
    expect(features).toHaveLength(1);
  });

  it('skips ways without highway tag', () => {
    const features = parseOverpassElements([
      {
        type: 'way',
        id: 1,
        geometry: [
          { lat: 47, lon: 12 },
          { lat: 47.001, lon: 12.001 },
        ],
        tags: {},
      },
    ]);

    expect(features).toHaveLength(0);
  });
});

describe('buildRoadsQuery', () => {
  it('includes routable highway types and viewport bbox', () => {
    const query = buildRoadsQuery({
      south: 47.1,
      west: 12.2,
      north: 47.3,
      east: 12.4,
    });

    expect(query).toContain('footway|path|pedestrian');
    expect(query).toContain('bridleway|cycleway');
    expect(query).toContain('residential|living_street');
    expect(query).toContain('tertiary|secondary');
    expect(query).toContain('(47.1,12.2,47.3,12.4)');
    expect(query).toContain('["access"!~"private|no"]');
    expect(query).toContain('["foot"~"^(yes|designated|permissive)$"]');
  });
});

describe('boundsContains', () => {
  it('returns true when inner bbox is inside outer bbox', () => {
    expect(
      boundsContains(
        { south: 47, west: 12, north: 48, east: 13 },
        { south: 47.2, west: 12.2, north: 47.8, east: 12.8 },
      ),
    ).toBe(true);
  });

  it('returns false when inner bbox extends outside outer bbox', () => {
    expect(
      boundsContains(
        { south: 47, west: 12, north: 48, east: 13 },
        { south: 46.9, west: 12.2, north: 47.8, east: 12.8 },
      ),
    ).toBe(false);
  });
});

describe('OverpassRoadsService bbox cache', () => {
  it('returns cached features without a second fetch when viewport is covered', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        elements: [
          {
            type: 'way',
            id: 100,
            geometry: [
              { lat: 47.2, lon: 12.3 },
              { lat: 47.21, lon: 12.31 },
            ],
            tags: { highway: 'footway', name: 'Cached path' },
          },
        ],
      }),
    });

    vi.stubGlobal('fetch', fetchMock);

    const service = new OverpassRoadsService();
    const outerBounds = { south: 47.1, west: 12.2, north: 47.3, east: 12.4 };
    const innerBounds = { south: 47.15, west: 12.25, north: 47.25, east: 12.35 };

    const first = await service.fetchForBounds(outerBounds);
    const second = await service.fetchForBounds(innerBounds);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(second[0].properties.name).toBe('Cached path');

    vi.unstubAllGlobals();
  });
});
