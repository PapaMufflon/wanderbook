export interface LatLngTuple {
  lat: number;
  lng: number;
}

export interface Waypoint {
  id: string;
  lat: number;
  lng: number;
}

export interface SavedRoute {
  id: string;
  name: string;
  waypoints: Waypoint[];
  geometry: [number, number][];
  createdAt: string;
}

export interface RoutePathResult {
  geometry: [number, number][];
  found: boolean;
}
