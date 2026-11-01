import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb, getDb, withTransaction } from '../src/db.js';
import type { HutGeoJsonProperties, TrailGeoJsonProperties } from '../src/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAP_PUBLIC = join(__dirname, '..', '..', 'map', 'public');
const HUTS_PATH = join(MAP_PUBLIC, 'huts.geojson');
const TRAILS_PATH = join(MAP_PUBLIC, 'trails.geojson');

interface PointFeature {
  type: 'Feature';
  geometry: { type: 'Point'; coordinates: [number, number] };
  properties: HutGeoJsonProperties;
}

interface LineFeature {
  type: 'Feature';
  geometry: { type: 'LineString'; coordinates: [number, number][] };
  properties: TrailGeoJsonProperties;
}

function lineBounds(coordinates: [number, number][]): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} | null {
  if (coordinates.length < 2) {
    return null;
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const [lng, lat] of coordinates) {
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
      continue;
    }
    if (lng < minX) minX = lng;
    if (lng > maxX) maxX = lng;
    if (lat < minY) minY = lat;
    if (lat > maxY) maxY = lat;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return null;
  }

  return { minX, maxX, minY, maxY };
}

function importHuts(): number {
  console.log(`Reading ${HUTS_PATH}…`);
  const collection = JSON.parse(readFileSync(HUTS_PATH, 'utf8')) as {
    features: PointFeature[];
  };

  const db = getDb();
  withTransaction(db, () => {
    db.exec('DELETE FROM huts_rtree');
    db.exec('DELETE FROM huts');
  });

  const insertHut = db.prepare(
    'INSERT INTO huts (osm_id, lng, lat, props) VALUES (?, ?, ?, ?)',
  );
  const insertRtree = db.prepare(
    'INSERT INTO huts_rtree (id, minX, maxX, minY, maxY) VALUES (?, ?, ?, ?, ?)',
  );

  return withTransaction(db, () => {
    let count = 0;
    for (const feature of collection.features) {
      if (feature.geometry?.type !== 'Point') {
        continue;
      }
      const [lng, lat] = feature.geometry.coordinates;
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
        continue;
      }
      const osmId = feature.properties?.osmId;
      if (!osmId) {
        continue;
      }

      const result = insertHut.run(osmId, lng, lat, JSON.stringify(feature.properties));
      insertRtree.run(Number(result.lastInsertRowid), lng, lng, lat, lat);
      count += 1;
    }
    return count;
  });
}

function importTrails(): number {
  console.log(`Reading ${TRAILS_PATH}…`);
  const collection = JSON.parse(readFileSync(TRAILS_PATH, 'utf8')) as {
    features: LineFeature[];
  };
  console.log(`Parsed ${collection.features.length} trail features`);

  const db = getDb();
  withTransaction(db, () => {
    db.exec('DELETE FROM trails_rtree');
    db.exec('DELETE FROM trails');
  });

  const insertTrail = db.prepare(
    'INSERT INTO trails (osm_id, props, geometry) VALUES (?, ?, ?)',
  );
  const insertRtree = db.prepare(
    'INSERT INTO trails_rtree (id, minX, maxX, minY, maxY) VALUES (?, ?, ?, ?, ?)',
  );

  const BATCH = 2000;
  let count = 0;

  for (let start = 0; start < collection.features.length; start += BATCH) {
    const slice = collection.features.slice(start, start + BATCH);
    withTransaction(db, () => {
      for (const feature of slice) {
        if (feature.geometry?.type !== 'LineString') {
          continue;
        }
        const coordinates = feature.geometry.coordinates;
        const bounds = lineBounds(coordinates);
        if (!bounds) {
          continue;
        }
        const osmId = feature.properties?.osmId;
        if (!osmId) {
          continue;
        }

        const result = insertTrail.run(
          osmId,
          JSON.stringify(feature.properties),
          JSON.stringify(feature.geometry),
        );
        insertRtree.run(
          Number(result.lastInsertRowid),
          bounds.minX,
          bounds.maxX,
          bounds.minY,
          bounds.maxY,
        );
        count += 1;
      }
    });

    if ((start / BATCH) % 20 === 0) {
      console.log(`  imported ${count} trails…`);
    }
  }

  return count;
}

const hutCount = importHuts();
console.log(`Imported ${hutCount} huts`);

const trailCount = importTrails();
console.log(`Imported ${trailCount} trails`);

closeDb();
console.log('Done.');
