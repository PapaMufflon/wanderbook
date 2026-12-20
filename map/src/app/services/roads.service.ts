import { Injectable, signal } from '@angular/core';
import { API_BASE } from '../api-base';
import { MapBounds, RoadGeoJsonCollection, RoadGeoJsonFeature } from '../models/road.model';

interface CacheEntry {
  bounds: MapBounds;
  features: RoadGeoJsonFeature[];
}

/**
 * The walkable roads from the backend (imported from OSM with the trails), shown on the map
 * while planning. Routing on them happens in the backend; this is only for display.
 */
@Injectable({ providedIn: 'root' })
export class RoadsService {
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly lastFeatures = signal<RoadGeoJsonFeature[]>([]);

  private cache: CacheEntry[] = [];

  async fetchForBounds(bounds: MapBounds): Promise<RoadGeoJsonFeature[]> {
    const cached = this.cache.find((entry) => boundsContains(entry.bounds, bounds));
    if (cached) {
      this.lastFeatures.set(cached.features);
      this.error.set(null);
      return cached.features;
    }

    this.loading.set(true);
    this.error.set(null);
    try {
      const bbox = [bounds.west, bounds.south, bounds.east, bounds.north].map((v) => v.toFixed(5)).join(',');
      const response = await fetch(`${API_BASE}/roads?bbox=${encodeURIComponent(bbox)}`);
      if (!response.ok) {
        throw new Error(`Strassen konnten nicht geladen werden (${response.status})`);
      }
      const collection = (await response.json()) as RoadGeoJsonCollection;
      const features = collection.features.filter(
        (feature) => feature.geometry?.type === 'LineString' && feature.geometry.coordinates.length >= 2,
      );
      this.cache = [...this.cache.slice(-4), { bounds, features }];
      this.lastFeatures.set(features);
      return features;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Strassen konnten nicht geladen werden';
      this.error.set(message);
      throw error instanceof Error ? error : new Error(message);
    } finally {
      this.loading.set(false);
    }
  }

  clear(): void {
    this.lastFeatures.set([]);
    this.error.set(null);
  }
}

export function boundsContains(outer: MapBounds, inner: MapBounds): boolean {
  return (
    inner.south >= outer.south &&
    inner.west >= outer.west &&
    inner.north <= outer.north &&
    inner.east <= outer.east
  );
}
