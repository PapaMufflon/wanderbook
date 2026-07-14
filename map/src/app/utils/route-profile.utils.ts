import { Hut } from '../models/hut.model';
import { SavedRoute, Waypoint } from '../models/route.model';
import { haversineKm } from './geo.utils';

export interface ProfileSample {
  lat: number;
  lng: number;
  distanceKm: number;
  elevation?: number;
}

export interface RouteMarkerOnProfile {
  id: string;
  label: string;
  distanceKm: number;
  elevation?: number;
  kind: 'waypoint' | 'hut';
}

const DEFAULT_MAX_SAMPLES = 200;
const DEFAULT_MIN_SAMPLE_SPACING_KM = 0.05;
export const HUT_ROUTE_MAX_DISTANCE_KM = 1.5;

export function totalRouteLengthKm(geometry: [number, number][]): number {
  let total = 0;
  for (let i = 1; i < geometry.length; i++) {
    const [lat1, lng1] = geometry[i - 1];
    const [lat2, lng2] = geometry[i];
    total += haversineKm(lat1, lng1, lat2, lng2);
  }
  return total;
}

/**
 * Sample the full route at roughly equal distance intervals.
 * Spacing grows for long routes so we never burn the sample budget on the start only.
 */
export function sampleRouteGeometry(
  geometry: [number, number][],
  maxSamples = DEFAULT_MAX_SAMPLES,
  minSpacingKm = DEFAULT_MIN_SAMPLE_SPACING_KM,
): ProfileSample[] {
  if (geometry.length === 0) {
    return [];
  }

  if (geometry.length === 1) {
    return [{ lat: geometry[0][0], lng: geometry[0][1], distanceKm: 0 }];
  }

  const totalKm = totalRouteLengthKm(geometry);
  if (totalKm === 0) {
    return [{ lat: geometry[0][0], lng: geometry[0][1], distanceKm: 0 }];
  }

  const sampleBudget = Math.max(2, maxSamples);
  const spacingKm = Math.max(minSpacingKm, totalKm / (sampleBudget - 1));
  const samples: ProfileSample[] = [
    { lat: geometry[0][0], lng: geometry[0][1], distanceKm: 0 },
  ];

  let nextSampleAt = spacingKm;
  let cumulativeKm = 0;

  for (let i = 1; i < geometry.length; i++) {
    const [lat1, lng1] = geometry[i - 1];
    const [lat2, lng2] = geometry[i];
    const segmentKm = haversineKm(lat1, lng1, lat2, lng2);

    if (segmentKm === 0) {
      continue;
    }

    while (nextSampleAt < cumulativeKm + segmentKm - 1e-9 && samples.length < sampleBudget - 1) {
      const t = (nextSampleAt - cumulativeKm) / segmentKm;
      samples.push({
        lat: lat1 + (lat2 - lat1) * t,
        lng: lng1 + (lng2 - lng1) * t,
        distanceKm: nextSampleAt,
      });
      nextSampleAt += spacingKm;
    }

    cumulativeKm += segmentKm;
  }

  const last = geometry[geometry.length - 1];
  const lastSample = samples[samples.length - 1];
  if (
    Math.abs(lastSample.distanceKm - cumulativeKm) > 1e-6 ||
    lastSample.lat !== last[0] ||
    lastSample.lng !== last[1]
  ) {
    samples.push({ lat: last[0], lng: last[1], distanceKm: cumulativeKm });
  }

  return samples;
}

export function distanceAlongRoute(
  geometry: [number, number][],
  lat: number,
  lng: number,
  minDistanceKm = 0,
): number {
  if (geometry.length === 0) {
    return 0;
  }

  if (geometry.length === 1) {
    return 0;
  }

  let bestDistanceKm = minDistanceKm;
  let bestOffsetKm = Infinity;
  let cumulativeKm = 0;

  for (let i = 1; i < geometry.length; i++) {
    const [lat1, lng1] = geometry[i - 1];
    const [lat2, lng2] = geometry[i];
    const segmentKm = haversineKm(lat1, lng1, lat2, lng2);
    const projection = projectPointOntoSegment(lat, lng, lat1, lng1, lat2, lng2, segmentKm);
    const alongKm = cumulativeKm + projection.alongKm;

    // Prefer projections at/after minDistance so ordered waypoints stay monotonic on loops.
    if (alongKm + 1e-6 >= minDistanceKm && projection.offsetKm < bestOffsetKm) {
      bestOffsetKm = projection.offsetKm;
      bestDistanceKm = alongKm;
    }
    cumulativeKm += segmentKm;
  }

  if (bestOffsetKm === Infinity) {
    return distanceAlongRoute(geometry, lat, lng, 0);
  }

  return bestDistanceKm;
}

export function minDistanceToRouteKm(
  geometry: [number, number][],
  lat: number,
  lng: number,
): number {
  if (geometry.length === 0) {
    return Infinity;
  }

  if (geometry.length === 1) {
    const [routeLat, routeLng] = geometry[0];
    return haversineKm(lat, lng, routeLat, routeLng);
  }

  let best = Infinity;
  for (let i = 1; i < geometry.length; i++) {
    const [lat1, lng1] = geometry[i - 1];
    const [lat2, lng2] = geometry[i];
    const segmentKm = haversineKm(lat1, lng1, lat2, lng2);
    const projection = projectPointOntoSegment(lat, lng, lat1, lng1, lat2, lng2, segmentKm);
    best = Math.min(best, projection.offsetKm);
  }

  return best;
}

export function hutsNearRoute(
  geometry: [number, number][],
  huts: Hut[],
  maxDistanceKm = HUT_ROUTE_MAX_DISTANCE_KM,
): Hut[] {
  if (geometry.length === 0) {
    return [];
  }

  return huts
    .filter((hut) => minDistanceToRouteKm(geometry, hut.lat, hut.lng) <= maxDistanceKm)
    .sort((a, b) => distanceAlongRoute(geometry, a.lat, a.lng) - distanceAlongRoute(geometry, b.lat, b.lng));
}

export function buildRouteMarkers(
  route: SavedRoute,
  huts: Hut[],
): RouteMarkerOnProfile[] {
  const geometry = route.geometry;
  const waypointMarkers: RouteMarkerOnProfile[] = [];
  let previousDistanceKm = 0;

  route.waypoints.forEach((waypoint, index) => {
    const marker = waypointToMarker(waypoint, index + 1, geometry, previousDistanceKm);
    previousDistanceKm = marker.distanceKm;
    waypointMarkers.push(marker);
  });

  const hutMarkers = hutsNearRoute(geometry, huts).map((hut) => hutToMarker(hut, geometry));
  return [...waypointMarkers, ...hutMarkers].sort((a, b) => a.distanceKm - b.distanceKm);
}

export function interpolateElevationAtDistance(
  samples: ProfileSample[],
  distanceKm: number,
): number | undefined {
  if (samples.length === 0) {
    return undefined;
  }

  if (distanceKm <= samples[0].distanceKm) {
    return samples[0].elevation;
  }

  const last = samples[samples.length - 1];
  if (distanceKm >= last.distanceKm) {
    return last.elevation;
  }

  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1];
    const next = samples[i];
    if (distanceKm <= next.distanceKm) {
      if (prev.elevation == null || next.elevation == null) {
        return prev.elevation ?? next.elevation;
      }
      const span = next.distanceKm - prev.distanceKm;
      if (span === 0) {
        return next.elevation;
      }
      const t = (distanceKm - prev.distanceKm) / span;
      return prev.elevation + (next.elevation - prev.elevation) * t;
    }
  }

  return undefined;
}

function waypointToMarker(
  waypoint: Waypoint,
  index: number,
  geometry: [number, number][],
  minDistanceKm: number,
): RouteMarkerOnProfile {
  return {
    id: waypoint.id,
    label: `Waypoint ${index}`,
    distanceKm: distanceAlongRoute(geometry, waypoint.lat, waypoint.lng, minDistanceKm),
    kind: 'waypoint',
  };
}

function hutToMarker(hut: Hut, geometry: [number, number][]): RouteMarkerOnProfile {
  return {
    id: hut.id,
    label: hut.name,
    distanceKm: distanceAlongRoute(geometry, hut.lat, hut.lng),
    elevation: hut.elevation,
    kind: 'hut',
  };
}

function projectPointOntoSegment(
  lat: number,
  lng: number,
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
  segmentKm: number,
): { alongKm: number; offsetKm: number } {
  if (segmentKm === 0) {
    return { alongKm: 0, offsetKm: haversineKm(lat, lng, lat1, lng1) };
  }

  const dx = lat2 - lat1;
  const dy = lng2 - lng1;
  const px = lat - lat1;
  const py = lng - lng1;
  const denom = dx * dx + dy * dy;
  const t = denom === 0 ? 0 : Math.max(0, Math.min(1, (px * dx + py * dy) / denom));
  const projLat = lat1 + dx * t;
  const projLng = lng1 + dy * t;
  return {
    alongKm: segmentKm * t,
    offsetKm: haversineKm(lat, lng, projLat, projLng),
  };
}
