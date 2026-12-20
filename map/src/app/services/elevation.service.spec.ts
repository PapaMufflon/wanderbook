import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ElevationService } from './elevation.service';

function createService(): ElevationService {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({});
  return TestBed.inject(ElevationService);
}

describe('ElevationService', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns in-memory cached elevations without calling the API', async () => {
    const service = createService();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ elevations: [1800, 1900] }),
      }),
    );

    await service.fetchElevations([
      { lat: 47, lng: 12 },
      { lat: 47.01, lng: 12.01 },
    ]);

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const elevations = await service.fetchElevations([
      { lat: 47, lng: 12 },
      { lat: 47.01, lng: 12.01 },
    ]);

    expect(elevations).toEqual([1800, 1900]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts uncached points to the backend elevation API', async () => {
    const service = createService();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ elevations: [2100] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const elevations = await service.fetchElevations([{ lat: 47.123456, lng: 12.654321 }]);

    expect(elevations).toEqual([2100]);
    expect(service.fetchProgress()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/elevation');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST' });
  });

  it('only fetches uncached points', async () => {
    const service = createService();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ elevations: [1800] }),
      }),
    );
    await service.fetchElevations([{ lat: 47, lng: 12 }]);

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ elevations: [2000] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const elevations = await service.fetchElevations([
      { lat: 47, lng: 12 },
      { lat: 47.02, lng: 12.02 },
    ]);

    expect(elevations).toEqual([1800, 2000]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string) as {
      points: Array<{ lat: number; lng: number }>;
    };
    expect(body.points).toEqual([{ lat: 47.02, lng: 12.02 }]);
  });
});
