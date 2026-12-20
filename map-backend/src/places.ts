import { bboxAround, hutsInBox, trailheadsInBox, type TrailheadInfo } from './hut-graph/region.js';
import { haversineM } from './route-edit.js';

/** A named place the route assistant can put a waypoint on: a hut or a trailhead. */
export interface Place {
  id: string;
  name: string;
  /** "hut", "train station", "cable car station", "bus stop" or "parking". */
  kind: string;
  lat: number;
  lng: number;
  ele?: number;
  distanceM: number;
}

export const MAX_PLACE_RADIUS_KM = 30;

/** Huts and trailheads within `radiusKm` of a point, optionally matching `query`, nearest first. */
export function searchPlaces(options: {
  lat: number;
  lng: number;
  radiusKm: number;
  query?: string | null;
  limit?: number;
}): Place[] {
  const radiusKm = Math.min(Math.max(options.radiusKm, 0.05), MAX_PLACE_RADIUS_KM);
  const box = bboxAround(options.lat, options.lng, radiusKm);
  const query = options.query?.trim() ? fold(options.query) : null;
  const distance = (place: { lat: number; lng: number }) =>
    haversineM(options.lat, options.lng, place.lat, place.lng);

  const places: Place[] = [
    ...hutsInBox(box).map((hut) => ({
      id: hut.id,
      name: hut.name,
      kind: hut.hutType === 'wilderness_hut' ? 'wilderness hut' : 'hut',
      lat: hut.lat,
      lng: hut.lng,
      ele: hut.ele,
      distanceM: distance(hut),
    })),
    ...trailheadsInBox(box).map((trailhead) => ({
      id: trailhead.id,
      name: trailhead.name,
      kind: trailheadKind(trailhead),
      lat: trailhead.lat,
      lng: trailhead.lng,
      distanceM: distance(trailhead),
    })),
  ];

  return places
    .filter((place) => place.distanceM <= radiusKm * 1000)
    .filter((place) => !query || fold(`${place.name} ${place.kind}`).includes(query))
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, options.limit ?? 30);
}

/** "Zugspitzplatt (train station)" when a named place lies within `radiusM`, else null. */
export function placeAt(lat: number, lng: number, radiusM = 150): string | null {
  const [place] = searchPlaces({ lat, lng, radiusKm: radiusM / 1000, limit: 5 }).filter(
    (candidate) => candidate.name && candidate.name !== 'Parking',
  );
  return place ? `${place.name} (${place.kind}, ${Math.round(place.distanceM)} m)` : null;
}

export function formatPlace(place: Place): string {
  return [
    place.name || '(unnamed)',
    place.kind,
    `${place.lat.toFixed(5)}, ${place.lng.toFixed(5)}`,
    place.ele != null ? `${Math.round(place.ele)} m` : null,
    `${(place.distanceM / 1000).toFixed(1)} km away`,
  ]
    .filter(Boolean)
    .join(' | ');
}

function trailheadKind(trailhead: TrailheadInfo): string {
  if (trailhead.kind === 'parking') {
    return 'parking';
  }
  switch (trailhead.transitMode) {
    case 'train':
      return 'train station';
    case 'cable_car':
      return 'cable car station';
    default:
      return 'bus stop';
  }
}

/** Lowercase without diacritics, so "otztal" finds "Ötztal". */
function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}
