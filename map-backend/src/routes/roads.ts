import { Hono } from 'hono';
import { getDb } from '../db.js';
import type { RoadGeoJsonProperties } from '../types.js';
import { bboxQueryError, parseBbox } from '../utils.js';

/** Per request; the planner asks for the area around the map view, this bounds a runaway bbox. */
const ROAD_SOFT_CAP = 60000;

export const roadsApp = new Hono();

/** Walkable roads in `bbox` as GeoJSON: the planner shows them while routing. */
roadsApp.get('/', (c) => {
  const bbox = parseBbox(c.req.query('bbox'));
  if (!bbox) {
    return bboxQueryError(c, 'Query bbox=west,south,east,north is required');
  }

  const rows = getDb()
    .prepare(
      `SELECT r.props, r.geometry
       FROM roads_rtree AS i JOIN roads AS r ON r.id = i.id
       WHERE i.maxX >= ? AND i.minX <= ? AND i.maxY >= ? AND i.minY <= ?
       LIMIT ?`,
    )
    .all(bbox.west, bbox.east, bbox.south, bbox.north, ROAD_SOFT_CAP) as Array<{
    props: string;
    geometry: string;
  }>;

  const features = rows.map((row) => ({
    type: 'Feature' as const,
    geometry: JSON.parse(row.geometry) as { type: 'LineString'; coordinates: [number, number][] },
    properties: JSON.parse(row.props) as RoadGeoJsonProperties,
  }));

  return c.json({ type: 'FeatureCollection', features, truncated: features.length >= ROAD_SOFT_CAP });
});
