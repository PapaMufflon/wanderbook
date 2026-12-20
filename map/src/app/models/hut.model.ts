export type HutType = 'alpine_hut' | 'wilderness_hut';

export interface Hut {
  id: string;
  name: string;
  lat: number;
  lng: number;
  elevation?: number;
  hutType: HutType;
  operator?: string;
  research?: HutResearch;
}

/** What Claude found on the web about a hut; saved by the backend. */
export interface HutResearch {
  /** 1–100: how well known and busy the hut is. */
  popularity: number;
  popularityNote: string;
  /** Sleeping places in the dormitory (Lager). */
  dormBeds: number | null;
  /** Sleeping places in rooms (Zimmer). */
  roomBeds: number | null;
  /**
   * All sleeping places, also when the sources don't split them; 0 = no overnight stays; null if
   * not found. Missing in research saved before this field existed.
   */
  totalBeds?: number | null;
  /** Typical user rating, 1–5 stars. */
  rating: number | null;
  ratingCount: number | null;
  ratingNote: string;
  season: string | null;
  website: string | null;
  summary: string;
  sources: string[];
  researchedAt: string;
  /** Set by hand on the map ("no beds"), not researched: only totalBeds (0) means anything. */
  manual?: true;
  /** Faded out on the map by hand (e.g. beds only in winter), whatever the research found. */
  fadedByHand?: true;
}

export interface HutGeoJsonProperties {
  name: string;
  osmId: string;
  hutType: HutType;
  ele?: number;
  operator?: string;
  research?: HutResearch;
}

export interface HutGeoJsonFeature {
  type: 'Feature';
  geometry: {
    type: 'Point';
    coordinates: [number, number];
  };
  properties: HutGeoJsonProperties;
}

export interface HutGeoJsonCollection {
  type: 'FeatureCollection';
  features: HutGeoJsonFeature[];
}
