export interface LatLngTuple {
  lat: number;
  lng: number;
}

export interface Waypoint {
  id: string;
  lat: number;
  lng: number;
}

import { SacScale } from './trail.model';

export type RouteSegmentScale = SacScale | 'road' | 'unknown';

export interface RouteSegment {
  geometry: [number, number][];
  sacScale: RouteSegmentScale;
}

export interface SavedRoute {
  id: string;
  name: string;
  waypoints: Waypoint[];
  geometry: [number, number][];
  segments?: RouteSegment[];
  createdAt: string;
}

export interface RoutePathResult {
  geometry: [number, number][];
  segments: RouteSegment[];
  found: boolean;
}
