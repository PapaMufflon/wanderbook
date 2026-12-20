import { Hono } from 'hono';
import { getDb } from '../db.js';
import type { TrailGeoJsonProperties } from '../types.js';
import { bboxQueryError, parseBbox } from '../utils.js';

/** Per request; the map asks for 0.25° tiles, so this only bounds a runaway bbox. */
const TRAIL_SOFT_CAP = 40000;

/** `kind=rated` returns only ways with a SAC grade, `kind=unrated` only those without; default both. */
const KIND_FILTERS: Record<string, string> = {
  rated: "AND json_extract(t.props, '$.sacScale') IS NOT NULL",
  unrated: "AND json_extract(t.props, '$.sacScale') IS NULL",
};

export const trailsApp = new Hono();

trailsApp.get('/', (c) => {
  const bbox = parseBbox(c.req.query('bbox'));
  if (!bbox) {
    return bboxQueryError(c, 'Query bbox=west,south,east,north is required');
  }
  const kind = c.req.query('kind');
  if (kind !== undefined && !(kind in KIND_FILTERS)) {
    return bboxQueryError(c, 'kind must be rated or unrated');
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
        ${kind ? KIND_FILTERS[kind] : ''}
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
