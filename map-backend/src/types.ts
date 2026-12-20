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
  /** The day ends here: the hiker sleeps at this waypoint (multi-day tours). */
  overnight?: boolean;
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
  /** Research notes as a foldable outline, gathered before writing the article. */
  research?: ResearchItem[];
  /** Planned and saved by an AI assistant (the MCP save_tour tool); shown as an "AI" pill. */
  aiGenerated?: boolean;
  /** Region heading the tour is listed under in the book (e.g. «Allgäu & Lechtal»). */
  region?: string;
}

export interface ResearchItem {
  id: string;
  text: string;
  children: ResearchItem[];
  collapsed?: boolean;
}

export interface HutGeoJsonProperties {
  name: string;
  osmId: string;
  hutType: 'alpine_hut' | 'wilderness_hut';
  ele?: number;
  operator?: string;
  /** Added by GET /api/huts when the hut has been researched. */
  research?: HutResearch;
}

/** What Claude found on the web about a hut (see routes/hut-research.ts). */
export interface HutResearch {
  /** 1–100: how well known and busy the hut is. */
  popularity: number;
  popularityNote: string;
  /** Sleeping places in the dormitory (Lager / Matratzenlager); null if not found. */
  dormBeds: number | null;
  /** Sleeping places in rooms (Zimmer / Zimmerlager); null if not found. */
  roomBeds: number | null;
  /**
   * All sleeping places, also when the sources don't split them; 0 = no overnight stays; null if
   * not found. Missing in research saved before this field existed.
   */
  totalBeds?: number | null;
  /** Median or average user rating, 1–5 stars; null if no ratings were found. */
  rating: number | null;
  ratingCount: number | null;
  ratingNote: string;
  season: string | null;
  website: string | null;
  summary: string;
  sources: string[];
  /** ISO time. */
  researchedAt: string;
  /** Set by hand on the map ("no beds"), not researched: only totalBeds (0) means anything. */
  manual?: true;
  /** Faded out on the map by hand (e.g. beds only in winter), whatever the research found. */
  fadedByHand?: true;
}

/** Where a tour can start or end: a public transport stop or a public parking place. */
export interface TrailheadGeoJsonProperties {
  name: string;
  osmId: string;
  kind: 'transit' | 'parking';
  /** Set for transit stops. Cable cars and gondolas often run in summer only, or not at all. */
  transitMode?: 'bus' | 'train' | 'cable_car';
}

export interface TrailGeoJsonProperties {
  name: string;
  osmId: string;
  /** Missing on unrated ways (fetched without `sac_scale` so the network connects). */
  sacScale?: SacScale;
  /** OSM highway tag: path, footway, track, steps, bridleway, … */
  highway?: string;
}

/** A walkable road (street, service road, cycleway); never has a SAC grade. */
export interface RoadGeoJsonProperties {
  name: string;
  osmId: string;
  highway: string;
}

export type BBox = {
  west: number;
  south: number;
  east: number;
  north: number;
};

/** Book section of a text chapter: before (front) or after (back) the tours. */
export type ChapterSection = 'front' | 'back';

/** A text chapter of the book (foreword, how to use the book, …); none are fixed. */
export interface Chapter {
  id: string;
  section: ChapterSection;
  title: string;
  /** Markdown book text. */
  text: string;
  /** Notes and research, not part of the book text. */
  notes: ResearchItem[];
  /** Set by the author; "empty" and "in progress" follow from the text. */
  done: boolean;
  /** Optional soft length target. */
  targetChars?: number;
  createdAt: string;
  updatedAt: string;
}
