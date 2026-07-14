export type HutType = 'alpine_hut' | 'wilderness_hut';

export interface Hut {
  id: string;
  name: string;
  lat: number;
  lng: number;
  elevation?: number;
  hutType: HutType;
  operator?: string;
}

export interface HutGeoJsonProperties {
  name: string;
  osmId: string;
  hutType: HutType;
  ele?: number;
  operator?: string;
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
