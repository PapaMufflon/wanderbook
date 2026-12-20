import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb, getDb, withTransaction } from '../src/db.js';
import type {
  HutGeoJsonProperties,
  RoadGeoJsonProperties,
  TrailGeoJsonProperties,
  TrailheadGeoJsonProperties,
} from '../src/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Written by map/scripts/fetch-*.mjs; kept out of map/public so Angular does not bundle them.
const MAP_DATA = join(__dirname, '..', '..', 'map', 'data');
const HUTS_PATH = join(MAP_DATA, 'huts.geojson');
const TRAILS_PATH = join(MAP_DATA, 'trails.geojson');
const TRAILHEADS_PATH = join(MAP_DATA, 'trailheads.geojson');
const ROADS_PATH = join(MAP_DATA, 'roads.geojson');

/** `--only huts,trailheads` imports just those datasets (the trails file takes a while). */
const DATASETS = ['huts', 'trails', 'roads', 'trailheads'] as const;
const onlyIndex = process.argv.indexOf('--only');
const selected = new Set(
  onlyIndex === -1 ? DATASETS : (process.argv[onlyIndex + 1] ?? '').split(',').map((name) => name.trim()),
);
for (const name of selected) {
  if (!(DATASETS as readonly string[]).includes(name)) {
    throw new Error(`Unknown dataset "${name}"; use ${DATASETS.join(', ')}.`);
  }
}

interface PointFeature<P = HutGeoJsonProperties> {
  type: 'Feature';
  geometry: { type: 'Point'; coordinates: [number, number] };
  properties: P;
}

interface LineFeature {
  type: 'Feature';
  geometry: { type: 'LineString'; coordinates: [number, number][] };
  properties: TrailGeoJsonProperties | RoadGeoJsonProperties;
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

/**
 * Trail features from trails.geojson. fetch-trails writes one feature per line (the file is
 * too big to parse as one string); an older single-line file is parsed whole.
 */
async function* readLineFeatures(path: string): AsyncGenerator<LineFeature> {
  const lines = createInterface({
    input: createReadStream(path, 'utf8'),
    crlfDelay: Infinity,
  });
  for await (const raw of lines) {
    const line = raw.trim().replace(/,$/, '');
    if (line.startsWith('{"type":"Feature",')) {
      yield JSON.parse(line) as LineFeature;
    } else if (line.startsWith('{"type":"FeatureCollection"') && line.endsWith('}')) {
      const collection = JSON.parse(line) as { features: LineFeature[] };
      yield* collection.features;
    }
  }
}

/** Replaces the `table` (trails or roads) with the line features in `path`. */
async function importLines(table: 'trails' | 'roads', path: string): Promise<number> {
  console.log(`Reading ${path}…`);

  const db = getDb();
  withTransaction(db, () => {
    db.exec(`DELETE FROM ${table}_rtree`);
    db.exec(`DELETE FROM ${table}`);
  });

  const insertTrail = db.prepare(
    `INSERT OR IGNORE INTO ${table} (osm_id, props, geometry) VALUES (?, ?, ?)`,
  );
  const insertRtree = db.prepare(
    `INSERT INTO ${table}_rtree (id, minX, maxX, minY, maxY) VALUES (?, ?, ?, ?, ?)`,
  );

  const BATCH = 5000;
  let count = 0;
  let batch: LineFeature[] = [];

  const flush = () => {
    withTransaction(db, () => {
      for (const feature of batch) {
        if (feature.geometry?.type !== 'LineString') {
          continue;
        }
        const bounds = lineBounds(feature.geometry.coordinates);
        const osmId = feature.properties?.osmId;
        if (!bounds || !osmId) {
          continue;
        }

        const result = insertTrail.run(
          osmId,
          JSON.stringify(feature.properties),
          JSON.stringify(feature.geometry),
        );
        if (result.changes === 0) {
          continue; // duplicate osm id
        }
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
    batch = [];
  };

  for await (const feature of readLineFeatures(path)) {
    batch.push(feature);
    if (batch.length >= BATCH) {
      flush();
      if (count % 100_000 < BATCH) {
        console.log(`  imported ${count} ${table}…`);
      }
    }
  }
  flush();

  return count;
}

function importTrailheads(): number {
  console.log(`Reading ${TRAILHEADS_PATH}…`);
  const collection = JSON.parse(readFileSync(TRAILHEADS_PATH, 'utf8')) as {
    features: PointFeature<TrailheadGeoJsonProperties>[];
  };

  const db = getDb();
  const insertTrailhead = db.prepare(
    'INSERT OR IGNORE INTO trailheads (osm_id, lng, lat, props) VALUES (?, ?, ?, ?)',
  );
  const insertRtree = db.prepare(
    'INSERT INTO trailheads_rtree (id, minX, maxX, minY, maxY) VALUES (?, ?, ?, ?, ?)',
  );

  return withTransaction(db, () => {
    db.exec('DELETE FROM trailheads_rtree');
    db.exec('DELETE FROM trailheads');
    let count = 0;
    for (const feature of collection.features) {
      if (feature.geometry?.type !== 'Point') {
        continue;
      }
      const [lng, lat] = feature.geometry.coordinates;
      const { osmId, kind } = feature.properties ?? {};
      if (!Number.isFinite(lng) || !Number.isFinite(lat) || !osmId || (kind !== 'transit' && kind !== 'parking')) {
        continue;
      }
      const result = insertTrailhead.run(osmId, lng, lat, JSON.stringify(feature.properties));
      if (result.changes === 0) {
        continue; // duplicate osm id
      }
      insertRtree.run(Number(result.lastInsertRowid), lng, lng, lat, lat);
      count += 1;
    }
    return count;
  });
}

if (selected.has('huts')) {
  const hutCount = importHuts();
  console.log(`Imported ${hutCount} huts`);
}

if (selected.has('trails')) {
  const trailCount = await importLines('trails', TRAILS_PATH);
  console.log(`Imported ${trailCount} trails`);
}

if (selected.has('roads')) {
  if (existsSync(ROADS_PATH)) {
    const roadCount = await importLines('roads', ROADS_PATH);
    console.log(`Imported ${roadCount} roads`);
  } else {
    console.warn(`Skipped roads: ${ROADS_PATH} is missing (run npm run fetch-roads in map/).`);
  }
}

if (selected.has('trailheads')) {
  if (existsSync(TRAILHEADS_PATH)) {
    const trailheadCount = importTrailheads();
    console.log(`Imported ${trailheadCount} trailheads`);
  } else {
    console.warn(`Skipped trailheads: ${TRAILHEADS_PATH} is missing (run npm run fetch-trailheads in map/).`);
  }
}

closeDb();
console.log('Done.');
