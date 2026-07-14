export interface RoadGeoJsonProperties {
  name: string;
  osmId: string;
  highway: string;
}

export interface RoadGeoJsonFeature {
  type: 'Feature';
  geometry: {
    type: 'LineString';
    coordinates: [number, number][];
  };
  properties: RoadGeoJsonProperties;
}

export interface RoadGeoJsonCollection {
  type: 'FeatureCollection';
  features: RoadGeoJsonFeature[];
}

export interface MapBounds {
  south: number;
  west: number;
  north: number;
  east: number;
}
