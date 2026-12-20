import { Injectable, signal } from '@angular/core';
import { API_BASE } from '../api-base';

const BATCH_SIZE = 100;

@Injectable({ providedIn: 'root' })
export class ElevationService {
  readonly fetchProgress = signal<number | null>(null);
  private readonly cache = new Map<string, number>();

  async fetchElevations(points: { lat: number; lng: number }[]): Promise<(number | null)[]> {
    if (points.length === 0) {
      return [];
    }

    const results: (number | null)[] = new Array(points.length);
    const uncached: { index: number; lat: number; lng: number }[] = [];

    for (let index = 0; index < points.length; index++) {
      const { lat, lng } = points[index];
      const cached = this.cache.get(cacheKey(lat, lng));
      if (cached != null) {
        results[index] = cached;
      } else {
        uncached.push({ index, lat, lng });
      }
    }

    if (uncached.length === 0) {
      return results;
    }

    this.fetchProgress.set(0);

    try {
      for (let start = 0; start < uncached.length; start += BATCH_SIZE) {
        const batch = uncached.slice(start, start + BATCH_SIZE);
        const batchResults = await this.fetchBatch(
          batch.map((entry) => ({ lat: entry.lat, lng: entry.lng })),
        );

        for (let batchIndex = 0; batchIndex < batch.length; batchIndex++) {
          const entry = batch[batchIndex];
          const elevation = batchResults[batchIndex];
          results[entry.index] = elevation;
          if (elevation != null) {
            this.cache.set(cacheKey(entry.lat, entry.lng), elevation);
          }
        }

        this.fetchProgress.set(
          Math.min(100, Math.round(((start + batch.length) / uncached.length) * 100)),
        );
      }

      return results;
    } finally {
      this.fetchProgress.set(null);
    }
  }

  private async fetchBatch(points: { lat: number; lng: number }[]): Promise<(number | null)[]> {
    const response = await fetch(`${API_BASE}/elevation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ points }),
    });
    if (!response.ok) {
      throw new Error(`Höhendaten konnten nicht geladen werden (${response.status})`);
    }

    const payload = (await response.json()) as { elevations?: (number | null)[] };
    if (!Array.isArray(payload.elevations)) {
      throw new Error('Ungültige Antwort beim Laden der Höhendaten');
    }

    return payload.elevations.map((value) =>
      typeof value === 'number' && Number.isFinite(value) ? value : null,
    );
  }
}

function cacheKey(lat: number, lng: number): string {
  return `${lat.toFixed(6)},${lng.toFixed(6)}`;
}
