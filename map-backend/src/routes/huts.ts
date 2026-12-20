import { Hono } from 'hono';
import { getDb } from '../db.js';
import type { HutGeoJsonProperties } from '../types.js';
import { bboxQueryError, parseBbox } from '../utils.js';
import { hutResearchProgress } from '../hut-research-worker.js';
import { hutResearchApp, loadAllHutResearch } from './hut-research.js';

export const hutsApp = new Hono();

/** How far the background hut research has got (see hut-research-worker.ts). */
hutsApp.get('/research-progress', (c) => c.json(hutResearchProgress(getDb())));

hutsApp.route('/', hutResearchApp);

hutsApp.get('/', (c) => {
  const bbox = parseBbox(c.req.query('bbox'));
  if (!bbox) {
    return bboxQueryError(c, 'Query bbox=west,south,east,north is required');
  }

  const db = getDb();
  const rows = db
    .prepare(
      `
      SELECT h.lng, h.lat, h.props
      FROM huts_rtree AS r
      JOIN huts AS h ON h.id = r.id
      WHERE r.maxX >= ? AND r.minX <= ?
        AND r.maxY >= ? AND r.minY <= ?
      `,
    )
    .all(bbox.west, bbox.east, bbox.south, bbox.north) as Array<{
    lng: number;
    lat: number;
    props: string;
  }>;

  const research = loadAllHutResearch();
  const features = rows.map((row) => {
    const properties = JSON.parse(row.props) as HutGeoJsonProperties;
    const found = research.get(properties.osmId);
    if (found) {
      properties.research = found;
    }
    return {
      type: 'Feature' as const,
      geometry: {
        type: 'Point' as const,
        coordinates: [row.lng, row.lat] as [number, number],
      },
      properties,
    };
  });

  return c.json({
    type: 'FeatureCollection',
    features,
  });
});
