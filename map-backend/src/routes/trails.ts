import { Hono } from 'hono';
import { getDb } from '../db.js';
import type { TrailGeoJsonProperties } from '../types.js';
import { bboxQueryError, parseBbox } from '../utils.js';

const TRAIL_SOFT_CAP = 10000;

export const trailsApp = new Hono();

trailsApp.get('/', (c) => {
  const bbox = parseBbox(c.req.query('bbox'));
  if (!bbox) {
    return bboxQueryError(c, 'Query bbox=west,south,east,north is required');
  }

  const db = getDb();
  const rows = db
    .prepare(
      `
      SELECT t.props, t.geometry
      FROM trails_rtree AS r
      JOIN trails AS t ON t.id = r.id
      WHERE r.maxX >= ? AND r.minX <= ?
        AND r.maxY >= ? AND r.minY <= ?
      LIMIT ?
      `,
    )
    .all(bbox.west, bbox.east, bbox.south, bbox.north, TRAIL_SOFT_CAP) as Array<{
    props: string;
    geometry: string;
  }>;

  const features = rows.map((row) => {
    const properties = JSON.parse(row.props) as TrailGeoJsonProperties;
    const geometry = JSON.parse(row.geometry) as {
      type: 'LineString';
      coordinates: [number, number][];
    };
    return {
      type: 'Feature' as const,
      geometry,
      properties,
    };
  });

  return c.json({
    type: 'FeatureCollection',
    features,
    truncated: features.length >= TRAIL_SOFT_CAP,
  });
});
