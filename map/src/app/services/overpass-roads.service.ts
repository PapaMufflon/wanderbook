import { Injectable, signal } from '@angular/core';
import { MapBounds, RoadGeoJsonFeature } from '../models/road.model';
import {
  boundsContains,
  buildRoadsQuery,
  boundsToOverpassBbox,
  featureIntersectsBounds,
  parseOverpassBbox,
  queryOverpass,
} from '../utils/overpass.utils';

interface OverpassWayElement {
  type: string;
  id: number;
  geometry?: { lat: number; lon: number }[];
  tags?: Record<string, string>;
}

interface OverpassResponse {
  elements?: OverpassWayElement[];
}

interface CacheEntry {
  bounds: MapBounds;
  features: RoadGeoJsonFeature[];
}

@Injectable({ providedIn: 'root' })
export class OverpassRoadsService {
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly lastFeatures = signal<RoadGeoJsonFeature[]>([]);

  private cache: CacheEntry[] = [];

  async fetchForBounds(bounds: MapBounds): Promise<RoadGeoJsonFeature[]> {
    const cached = this.findCoveringCache(bounds);
    if (cached) {
      const features = this.filterFeaturesForBounds(cached.features, bounds);
      this.lastFeatures.set(features);
      this.error.set(null);
      return features;
    }

    this.loading.set(true);
    this.error.set(null);

    try {
      const query = buildRoadsQuery(bounds);
      const data = (await queryOverpass(query)) as OverpassResponse;
      const features = parseOverpassElements(data.elements ?? []);

      this.cache.push({
        bounds: parseOverpassBbox(boundsToOverpassBbox(bounds)),
        features,
      });

      this.lastFeatures.set(features);
      return features;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to download local roads';
      this.error.set(message);
      throw error instanceof Error ? error : new Error(message);
    } finally {
      this.loading.set(false);
    }
  }

  clearCache(): void {
    this.cache = [];
    this.lastFeatures.set([]);
    this.error.set(null);
  }

  private findCoveringCache(bounds: MapBounds): CacheEntry | undefined {
    return this.cache.find((entry) => boundsContains(entry.bounds, bounds));
  }

  private filterFeaturesForBounds(
    features: RoadGeoJsonFeature[],
    bounds: MapBounds,
  ): RoadGeoJsonFeature[] {
    return features.filter((feature) =>
      featureIntersectsBounds(feature.geometry.coordinates, bounds),
    );
  }
}

export function parseOverpassElements(elements: OverpassWayElement[]): RoadGeoJsonFeature[] {
  const features: RoadGeoJsonFeature[] = [];
  const seen = new Set<string>();

  for (const element of elements) {
    const feature = toRoadFeature(element);
    if (!feature) {
      continue;
    }

    const id = feature.properties.osmId;
    if (seen.has(id)) {
      continue;
    }

    seen.add(id);
    features.push(feature);
  }

  return features;
}

function toRoadFeature(element: OverpassWayElement): RoadGeoJsonFeature | null {
  if (element.type !== 'way' || !Array.isArray(element.geometry) || element.geometry.length < 2) {
    return null;
  }

  const coordinates: [number, number][] = [];

  for (const point of element.geometry) {
    if (point.lat == null || point.lon == null) {
      continue;
    }

    coordinates.push([
      Math.round(point.lon * 1e5) / 1e5,
      Math.round(point.lat * 1e5) / 1e5,
    ]);
  }

  if (coordinates.length < 2) {
    return null;
  }

    const tags = element.tags ?? {};
    const highway = tags['highway'];
    if (!highway) {
      return null;
    }

    const name =
      tags['name'] ??
    tags['name:de'] ??
    tags['name:it'] ??
    tags['name:en'] ??
    tags['name:sl'] ??
    formatHighwayLabel(highway);

  return {
    type: 'Feature',
    geometry: {
      type: 'LineString',
      coordinates,
    },
    properties: {
      name,
      osmId: `${element.type}/${element.id}`,
      highway,
    },
  };
}

function formatHighwayLabel(highway: string): string {
  return highway.replace(/_/g, ' ');
}
