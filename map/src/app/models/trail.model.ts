export type SacScale = 'T1' | 'T2' | 'T3' | 'T4' | 'T5' | 'T6';

export interface Trail {
  id: string;
  name: string;
  latlngs: [number, number][];
  sacScale?: SacScale;
}

export interface TrailGeoJsonProperties {
  name: string;
  osmId: string;
  /** Missing on unrated ways (fetched without `sac_scale` so the network connects). */
  sacScale?: SacScale;
  /** OSM highway tag: path, footway, track, steps, bridleway, … */
  highway?: string;
}

export interface TrailGeoJsonFeature {
  type: 'Feature';
  geometry: {
    type: 'LineString';
    coordinates: [number, number][];
  };
  properties: TrailGeoJsonProperties;
}

export interface TrailGeoJsonCollection {
  type: 'FeatureCollection';
  features: TrailGeoJsonFeature[];
}
