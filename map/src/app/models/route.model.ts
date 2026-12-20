import { SacScale } from './trail.model';

export interface LatLngTuple {
  lat: number;
  lng: number;
}

export const WAYPOINT_LINKS = ['hike', 'transit'] as const;
export type WaypointLink = (typeof WAYPOINT_LINKS)[number];

export function isWaypointLink(value: unknown): value is WaypointLink {
  return typeof value === 'string' && (WAYPOINT_LINKS as readonly string[]).includes(value);
}

export function waypointLinkLabel(link: WaypointLink): string {
  switch (link) {
    case 'hike':
      return 'Zu Fuss';
    case 'transit':
      return 'ÖV';
  }
}

export interface Waypoint {
  id: string;
  lat: number;
  lng: number;
  /** How this waypoint is reached from the previous one. Defaults to `hike`. */
  link?: WaypointLink;
  /**
   * The day ends here: the hiker sleeps at this waypoint. Splits a multi-day
   * hike into days. Ignored on the first and last waypoint.
   */
  overnight?: boolean;
}

export type RouteSegmentScale = SacScale | 'road' | 'unknown';

export interface RouteSegment {
  geometry: [number, number][];
  sacScale: RouteSegmentScale;
  /** Straight public-transport hop; excluded from distance / ascent / descent. */
  transit?: boolean;
}

export const ROUTE_MARK_KEYS = ['hike', 'photo', 'text'] as const;
export type RouteMarkKey = (typeof ROUTE_MARK_KEYS)[number];

export interface RouteMarks {
  hike: boolean;
  photo: boolean;
  text: boolean;
}

export function emptyRouteMarks(): RouteMarks {
  return { hike: false, photo: false, text: false };
}

export function isRouteMarks(value: unknown): value is RouteMarks {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const marks = value as Record<string, unknown>;
  return (
    typeof marks['hike'] === 'boolean' &&
    typeof marks['photo'] === 'boolean' &&
    typeof marks['text'] === 'boolean'
  );
}

/** Map legacy single-status payloads onto independent marks. */
export function marksFromLegacyStatus(status: unknown): RouteMarks {
  switch (status) {
    case 'hike':
      return { hike: true, photo: false, text: false };
    case 'photos':
      return { hike: false, photo: true, text: false };
    case 'text':
      return { hike: false, photo: false, text: true };
    case 'done':
      return { hike: true, photo: true, text: true };
    default:
      return emptyRouteMarks();
  }
}

export function normalizeRouteMarks(route: {
  marks?: unknown;
  status?: unknown;
}): RouteMarks {
  if (isRouteMarks(route.marks)) {
    return { hike: route.marks.hike, photo: route.marks.photo, text: route.marks.text };
  }
  if (route.status !== undefined) {
    return marksFromLegacyStatus(route.status);
  }
  return emptyRouteMarks();
}

export function routeMarkLabel(key: RouteMarkKey): string {
  switch (key) {
    case 'hike':
      return 'Gewandert';
    case 'photo':
      return 'Fotos';
    case 'text':
      return 'Text fertig';
  }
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
  /** Markdown article about the hike. Soft target: {@link ARTICLE_TARGET_CHARS} characters. */
  article?: string;
  /** Research notes as a foldable outline, gathered before writing the article. */
  research?: ResearchItem[];
  /** Planned and saved by an AI assistant (the MCP save_tour tool); shown as an "AI" pill. */
  aiGenerated?: boolean;
  /** Region heading the tour is listed under in the book (e.g. «Allgäu & Lechtal»). */
  region?: string;
}

/** The parts of a route that change when its path changes (e.g. an edit by the route assistant). */
export type RouteGeometry = Pick<SavedRoute, 'waypoints' | 'geometry'> & { segments: RouteSegment[] };

/** One line of the research outline. */
export interface ResearchItem {
  id: string;
  text: string;
  children: ResearchItem[];
  collapsed?: boolean;
}

/** Keep in sync with RESEARCH_* in map-backend/src/utils.ts. */
export const RESEARCH_MAX_CHARS = 50000;
export const RESEARCH_MAX_DEPTH = 12;
export const RESEARCH_MAX_ITEMS = 2000;

/** Keep in sync with REGION_MAX_CHARS in map-backend/src/utils.ts. */
export const REGION_MAX_CHARS = 100;

/** Soft length target for a route article (counter warns, nothing is truncated). */
export const ARTICLE_TARGET_CHARS = 5000;
/** Hard sanity cap enforced on load / by the backend. */
export const ARTICLE_MAX_CHARS = 50000;
