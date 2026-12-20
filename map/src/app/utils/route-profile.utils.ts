import { Hut } from '../models/hut.model';
import { RouteSegment, SavedRoute, Waypoint } from '../models/route.model';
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

export interface RouteElevationChange {
  ascentM: number;
  descentM: number;
}

const DEFAULT_MAX_SAMPLES = 200;
const DEFAULT_MIN_SAMPLE_SPACING_KM = 0.05;
const ELEVATION_NOISE_THRESHOLD_M = 2;
export const HUT_ROUTE_MAX_DISTANCE_KM = 1.5;

/** Non-transit segments used for distance / elevation stats. */
export function countedRouteSegments(route: SavedRoute): RouteSegment[] {
  const segments = route.segments;
  if (!segments || segments.length === 0) {
    if (route.geometry.length === 0) {
      return [];
    }
    return [{ geometry: route.geometry, sacScale: 'unknown' }];
  }

  return segments.filter(
    (segment) => !segment.transit && segment.geometry.length > 0,
  );
}

/** Geometry used for distance / elevation stats (transit hops omitted). */
export function countedRouteGeometry(route: SavedRoute): [number, number][] {
  const geometry: [number, number][] = [];

  for (const segment of countedRouteSegments(route)) {
    for (const point of segment.geometry) {
      const last = geometry.at(-1);
      if (last && last[0] === point[0] && last[1] === point[1]) {
        continue;
      }
      geometry.push(point);
    }
  }

  return geometry;
}

export function totalRouteLengthKm(geometry: [number, number][]): number {
  let total = 0;
  for (let i = 1; i < geometry.length; i++) {
    const [lat1, lng1] = geometry[i - 1];
    const [lat2, lng2] = geometry[i];
    total += haversineKm(lat1, lng1, lat2, lng2);
  }
  return total;
}

export function countedRouteLengthKm(route: SavedRoute): number {
  return countedRouteSegments(route).reduce(
    (sum, segment) => sum + totalRouteLengthKm(segment.geometry),
    0,
  );
}

/**
 * Sample counted (non-transit) route parts at roughly equal distance intervals.
 * Parts are concatenated on the distance axis without counting gaps between them.
 */
export function sampleCountedRoute(
  route: SavedRoute,
  maxSamples = DEFAULT_MAX_SAMPLES,
  minSpacingKm = DEFAULT_MIN_SAMPLE_SPACING_KM,
): ProfileSample[] {
  const parts = countedRouteSegments(route);
  if (parts.length === 0) {
    return [];
  }

  const totalKm = countedRouteLengthKm(route);
  if (totalKm === 0) {
    const first = parts[0].geometry[0];
    return [{ lat: first[0], lng: first[1], distanceKm: 0 }];
  }

  const sampleBudget = Math.max(2, maxSamples);
  const spacingKm = Math.max(minSpacingKm, totalKm / (sampleBudget - 1));
  const samples: ProfileSample[] = [];
  let cumulativeKm = 0;
  let nextSampleAt = 0;

  for (const part of parts) {
    const geometry = part.geometry;
    if (geometry.length === 0) {
      continue;
    }

    if (samples.length === 0) {
      samples.push({ lat: geometry[0][0], lng: geometry[0][1], distanceKm: 0 });
      nextSampleAt = spacingKm;
    }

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
  }

  const lastPart = parts[parts.length - 1].geometry;
  const last = lastPart[lastPart.length - 1];
  const lastSample = samples[samples.length - 1];
  if (
    !lastSample ||
    Math.abs(lastSample.distanceKm - cumulativeKm) > 1e-6 ||
    lastSample.lat !== last[0] ||
    lastSample.lng !== last[1]
  ) {
    samples.push({ lat: last[0], lng: last[1], distanceKm: cumulativeKm });
  }

  return samples;
}

export function sampleRouteGeometry(
  geometry: [number, number][],
  maxSamples = DEFAULT_MAX_SAMPLES,
  minSpacingKm = DEFAULT_MIN_SAMPLE_SPACING_KM,
): ProfileSample[] {
  return sampleCountedRoute(
    {
      id: '',
      name: '',
      createdAt: '',
      marks: { hike: false, photo: false, text: false },
      waypoints: [],
      geometry,
    },
    maxSamples,
    minSpacingKm,
  );
}

export function routeElevationChange(
  samples: ProfileSample[],
  noiseThresholdM = ELEVATION_NOISE_THRESHOLD_M,
): RouteElevationChange {
  let ascentM = 0;
  let descentM = 0;

  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1].elevation;
    const next = samples[i].elevation;
    if (prev == null || next == null || !Number.isFinite(prev) || !Number.isFinite(next)) {
      continue;
    }

    const delta = next - prev;
    if (Math.abs(delta) < noiseThresholdM) {
      continue;
    }
    if (delta > 0) {
      ascentM += delta;
    } else {
      descentM += -delta;
    }
  }

  return { ascentM, descentM };
}

export interface RouteElevationStats {
  minM: number;
  maxM: number;
  /** Lower bound of the band that holds `coreShare` of the route distance. */
  coreFromM: number;
  /** Upper bound of the band that holds `coreShare` of the route distance. */
  coreToM: number;
}

/**
 * Lowest / highest point and the elevation band covering `coreShare` of the
 * route distance (default 80%: from the 10th to the 90th distance-weighted
 * percentile). Elevation is treated as linear between samples.
 */
export function routeElevationStats(
  samples: ProfileSample[],
  coreShare = 0.8,
): RouteElevationStats | null {
  const valid = samples.filter(
    (sample): sample is ProfileSample & { elevation: number } =>
      sample.elevation != null && Number.isFinite(sample.elevation),
  );
  if (valid.length === 0) {
    return null;
  }

  const elevations = valid.map((sample) => sample.elevation);
  const minM = Math.min(...elevations);
  const maxM = Math.max(...elevations);

  const intervals: { low: number; high: number; lengthKm: number }[] = [];
  for (let i = 1; i < valid.length; i++) {
    const lengthKm = valid[i].distanceKm - valid[i - 1].distanceKm;
    if (lengthKm <= 0) {
      continue;
    }
    const a = valid[i - 1].elevation;
    const b = valid[i].elevation;
    intervals.push({ low: Math.min(a, b), high: Math.max(a, b), lengthKm });
  }
  const totalKm = intervals.reduce((sum, interval) => sum + interval.lengthKm, 0);
  if (totalKm === 0 || maxM === minM) {
    return { minM, maxM, coreFromM: minM, coreToM: maxM };
  }

  /** Share of route distance at or below `height`. */
  const shareBelow = (height: number): number => {
    let km = 0;
    for (const { low, high, lengthKm } of intervals) {
      if (height >= high) {
        km += lengthKm;
      } else if (height > low) {
        km += (lengthKm * (height - low)) / (high - low);
      }
    }
    return km / totalKm;
  };

  const elevationAtShare = (share: number): number => {
    let lo = minM;
    let hi = maxM;
    for (let i = 0; i < 40; i++) {
      const mid = (lo + hi) / 2;
      if (shareBelow(mid) < share) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return (lo + hi) / 2;
  };

  const tail = (1 - coreShare) / 2;
  return {
    minM,
    maxM,
    coreFromM: elevationAtShare(tail),
    coreToM: elevationAtShare(1 - tail),
  };
}

export function distanceAlongRoute(
  geometry: [number, number][],
  lat: number,
  lng: number,
  minDistanceKm = 0,
): number {
  return distanceAlongParts([geometry], lat, lng, minDistanceKm);
}

export function distanceAlongCountedRoute(
  route: SavedRoute,
  lat: number,
  lng: number,
  minDistanceKm = 0,
): number {
  const parts = countedRouteSegments(route).map((segment) => segment.geometry);
  return distanceAlongParts(parts, lat, lng, minDistanceKm);
}

function distanceAlongParts(
  parts: [number, number][][],
  lat: number,
  lng: number,
  minDistanceKm = 0,
): number {
  if (parts.length === 0) {
    return 0;
  }

  let bestDistanceKm = minDistanceKm;
  let bestOffsetKm = Infinity;
  let cumulativeKm = 0;

  for (const geometry of parts) {
    if (geometry.length === 0) {
      continue;
    }

    if (geometry.length === 1) {
      const offsetKm = haversineKm(lat, lng, geometry[0][0], geometry[0][1]);
      if (cumulativeKm + 1e-6 >= minDistanceKm && offsetKm < bestOffsetKm) {
        bestOffsetKm = offsetKm;
        bestDistanceKm = cumulativeKm;
      }
      continue;
    }

    for (let i = 1; i < geometry.length; i++) {
      const [lat1, lng1] = geometry[i - 1];
      const [lat2, lng2] = geometry[i];
      const segmentKm = haversineKm(lat1, lng1, lat2, lng2);
      const projection = projectPointOntoSegment(lat, lng, lat1, lng1, lat2, lng2, segmentKm);
      const alongKm = cumulativeKm + projection.alongKm;

      if (alongKm + 1e-6 >= minDistanceKm && projection.offsetKm < bestOffsetKm) {
        bestOffsetKm = projection.offsetKm;
        bestDistanceKm = alongKm;
      }
      cumulativeKm += segmentKm;
    }
  }

  if (bestOffsetKm === Infinity) {
    return distanceAlongParts(parts, lat, lng, 0);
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
  const parts = countedRouteSegments(route).map((segment) => segment.geometry);
  const waypointMarkers: RouteMarkerOnProfile[] = [];
  let previousDistanceKm = 0;

  for (const waypoint of countedWaypoints(route)) {
    const marker = waypointToMarker(
      waypoint.waypoint,
      waypoint.displayIndex,
      parts,
      previousDistanceKm,
    );
    previousDistanceKm = marker.distanceKm;
    waypointMarkers.push(marker);
  }

  const hutMarkers = hutsNearRoute(route.geometry, huts).map((hut) => ({
    id: hut.id,
    label: hut.name,
    distanceKm: distanceAlongParts(parts, hut.lat, hut.lng),
    elevation: hut.elevation,
    kind: 'hut' as const,
  }));
  return [...waypointMarkers, ...hutMarkers].sort((a, b) => a.distanceKm - b.distanceKm);
}

/** One walking day of a multi-day hike, split at overnight waypoints. */
export interface RouteDay {
  /** 1-based day number. */
  day: number;
  /** Counted (non-transit) distance where the day starts / ends. */
  fromKm: number;
  toKm: number;
  km: number;
  /** Undefined while elevations are not loaded. */
  ascentM?: number;
  descentM?: number;
  /** Walking time by the DAV/SAC rule; undefined without elevations. */
  hours?: number;
  /** 1-based number of the waypoint the day ends at (the overnight stop or the last waypoint). */
  endWaypoint: number;
  /** True when the day ends at an overnight stop (every day but the last). */
  overnight: boolean;
}

/** Overnight waypoints that split the route: never the first or the last one. */
export function overnightWaypointIndexes(waypoints: readonly Waypoint[]): number[] {
  const indexes: number[] = [];
  waypoints.forEach((waypoint, index) => {
    if (waypoint.overnight && index > 0 && index < waypoints.length - 1) {
      indexes.push(index);
    }
  });
  return indexes;
}

/**
 * Split the route into days at its overnight waypoints. Returns an empty list
 * for a one-day route (no overnight stop). `samples` are the counted-route
 * profile samples; with elevations, each day also gets ascent, descent and time.
 */
export function splitRouteIntoDays(route: SavedRoute, samples: ProfileSample[]): RouteDay[] {
  const nights = overnightWaypointIndexes(route.waypoints);
  if (nights.length === 0) {
    return [];
  }

  const parts = countedRouteSegments(route).map((segment) => segment.geometry);
  const totalKm = countedRouteLengthKm(route);
  const boundaries: { km: number; waypointIndex: number }[] = [];
  let previousKm = 0;
  for (const index of nights) {
    const waypoint = route.waypoints[index];
    const km = Math.min(totalKm, distanceAlongParts(parts, waypoint.lat, waypoint.lng, previousKm));
    boundaries.push({ km, waypointIndex: index });
    previousKm = km;
  }
  boundaries.push({ km: totalKm, waypointIndex: route.waypoints.length - 1 });

  const hasElevation =
    samples.length >= 2 && samples.some((sample) => sample.elevation != null);
  const days: RouteDay[] = [];
  let fromKm = 0;
  boundaries.forEach((boundary, i) => {
    const toKm = Math.max(fromKm, boundary.km);
    const km = toKm - fromKm;
    const day: RouteDay = {
      day: i + 1,
      fromKm,
      toKm,
      km,
      endWaypoint: boundary.waypointIndex + 1,
      overnight: i < boundaries.length - 1,
    };
    if (hasElevation) {
      const change = routeElevationChange(samplesBetween(samples, fromKm, toKm));
      day.ascentM = change.ascentM;
      day.descentM = change.descentM;
      day.hours = walkingHours(km, change.ascentM, change.descentM);
    }
    days.push(day);
    fromKm = toKm;
  });
  return days;
}

/** DAV/SAC rule, as in map-backend walkingHours: 4 km/h, 300 m/h up, 500 m/h down. */
export function walkingHours(km: number, ascentM: number, descentM: number): number {
  const horizontal = km / 4;
  const vertical = ascentM / 300 + descentM / 500;
  return Math.max(horizontal, vertical) + Math.min(horizontal, vertical) / 2;
}

/** "4:35", rounded to 5 minutes. */
export function formatWalkingHours(hours: number): string {
  const minutes = Math.round((hours * 60) / 5) * 5;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}

/** Samples inside [fromKm, toKm], with interpolated end points. */
function samplesBetween(samples: ProfileSample[], fromKm: number, toKm: number): ProfileSample[] {
  const edge = (distanceKm: number): ProfileSample => ({
    lat: 0,
    lng: 0,
    distanceKm,
    elevation: interpolateElevationAtDistance(samples, distanceKm),
  });
  return [
    edge(fromKm),
    ...samples.filter((sample) => sample.distanceKm > fromKm && sample.distanceKm < toKm),
    edge(toKm),
  ];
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

function countedWaypoints(
  route: SavedRoute,
): { waypoint: Waypoint; displayIndex: number }[] {
  return route.waypoints
    .map((waypoint, index) => ({ waypoint, displayIndex: index + 1 }))
    .filter(({ waypoint }, index) => index === 0 || waypoint.link !== 'transit');
}

function waypointToMarker(
  waypoint: Waypoint,
  index: number,
  parts: [number, number][][],
  minDistanceKm: number,
): RouteMarkerOnProfile {
  return {
    id: waypoint.id,
    label: `Wegpunkt ${index}`,
    distanceKm: distanceAlongParts(parts, waypoint.lat, waypoint.lng, minDistanceKm),
    kind: 'waypoint',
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
