export interface LatLngTuple {
  lat: number;
  lng: number;
}

export type WaypointLink = 'hike' | 'transit';

export interface Waypoint {
  id: string;
  lat: number;
  lng: number;
  /** How this waypoint is reached from the previous one. Defaults to `hike`. */
  link?: WaypointLink;
}

export type SacScale = 'T1' | 'T2' | 'T3' | 'T4' | 'T5' | 'T6';
export type RouteSegmentScale = SacScale | 'road' | 'unknown';

export interface RouteSegment {
  geometry: [number, number][];
  sacScale: RouteSegmentScale;
  /** Straight public-transport hop; excluded from distance / ascent / descent. */
  transit?: boolean;
}

export interface RouteMarks {
  hike: boolean;
  photo: boolean;
  text: boolean;
}

export interface SavedRoute {
  id: string;
  name: string;
  waypoints: Waypoint[];
  geometry: [number, number][];
  segments?: RouteSegment[];
  createdAt: string;
  /** Independent workflow checkboxes for this route. */
  marks: RouteMarks;
  /** Absolute or UNC path to a folder of images for this route. */
  imageFolder?: string;
  /** Markdown article about the hike (soft target 5000 chars). */
  article?: string;
}

export interface HutGeoJsonProperties {
  name: string;
  osmId: string;
  hutType: 'alpine_hut' | 'wilderness_hut';
  ele?: number;
  operator?: string;
}

export interface TrailGeoJsonProperties {
  name: string;
  osmId: string;
  sacScale?: SacScale;
}

export type BBox = {
  west: number;
  south: number;
  east: number;
  north: number;
};
