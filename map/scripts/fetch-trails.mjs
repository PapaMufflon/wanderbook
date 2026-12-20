import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Fetches walkable ways in the Eastern Alps from Overpass into data/trails.geojson:
 * every way with `sac_scale`, plus unrated paths and tracks (no `sac_scale`) so the
 * network connects — hut access tracks and valley connectors are often untagged.
 *
 * With --roads it fetches the walkable roads instead (quiet streets, service roads, cycleways,
 * anything signed for walkers) into data/roads.geojson. Trails and roads together are the
 * routing network of the map's planner and of the backend's route edits.
 *
 * The area is fetched in tiles; each finished tile is cached under scripts/.cache/trails,
 * so a rerun after an Overpass failure only fetches the missing tiles (--fresh refetches all).
 * With --partial the output is written even when some tiles could not be fetched.
 * The output is a FeatureCollection with one feature per line, which import-geo reads
 * line by line (the file is too big to parse as one string).
 */

/** Southern Eastern Alps approx. bbox */
const BBOX = { south: 45.5, west: 9.5, north: 48.5, east: 16.5 };
const TILE_DEG = 0.5;

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const RETRY_DELAYS_MS = [15_000, 60_000, 180_000];
/** Pause between tiles, to be polite to the public Overpass servers. */
const TILE_PAUSE_MS = 2_000;

/** Unrated ways that are walkable trails; everything else walkable is a road (--roads). */
const UNRATED_HIGHWAYS = '^(path|footway|track|steps|bridleway)$';
/** Roads usable on foot: quiet streets, service roads and valley approaches. */
const ROAD_HIGHWAYS =
  '^(pedestrian|cycleway|residential|living_street|unclassified|service|tertiary|secondary)$';
/** Service roads that only lead into a parking lot or a yard. */
const SKIPPED_SERVICE = '^(parking_aisle|driveway|drive-through)$';

const ROADS = process.argv.includes('--roads');

/** OSM sac_scale → SAC T-rating */
const SAC_SCALE_MAP = {
  hiking: 'T1',
  mountain_hiking: 'T2',
  demanding_mountain_hiking: 'T3',
  alpine_hiking: 'T4',
  demanding_alpine_hiking: 'T5',
  difficult_alpine_hiking: 'T6',
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATASET = ROADS ? 'roads' : 'trails';
const OUT_PATH = join(__dirname, '..', 'data', `${DATASET}.geojson`);
const CACHE_DIR = join(__dirname, '.cache', DATASET);

function tileQuery(tile) {
  const bbox = `${tile.south},${tile.west},${tile.north},${tile.east}`;
  if (ROADS) {
    // Ways with sac_scale and unrated trails are in trails.geojson already.
    return `
[out:json][timeout:600][maxsize:1073741824];
(
  way["highway"~"${ROAD_HIGHWAYS}"][!"sac_scale"]["access"!~"^(private|no)$"]["foot"!~"^(private|no)$"]["service"!~"${SKIPPED_SERVICE}"](${bbox});
  way["highway"]["highway"!~"${UNRATED_HIGHWAYS}"][!"sac_scale"]["foot"~"^(yes|designated|permissive)$"](${bbox});
);
out geom tags;
`.trim();
  }
  return `
[out:json][timeout:600][maxsize:1073741824];
(
  way["sac_scale"](${bbox});
  way["highway"~"${UNRATED_HIGHWAYS}"][!"sac_scale"]["access"!~"^(private|no)$"]["foot"!~"^(private|no)$"](${bbox});
);
out geom tags;
`.trim();
}

function tiles() {
  const result = [];
  for (let south = BBOX.south; south < BBOX.north; south += TILE_DEG) {
    for (let west = BBOX.west; west < BBOX.east; west += TILE_DEG) {
      result.push({
        south,
        west,
        north: Math.min(south + TILE_DEG, BBOX.north),
        east: Math.min(west + TILE_DEG, BBOX.east),
      });
    }
  }
  return result;
}

function tileName(tile) {
  return `${tile.south.toFixed(2)}_${tile.west.toFixed(2)}.ndjson`;
}

/**
 * @param {{ type: string, id: number, geometry?: { lat: number, lon: number }[], tags?: Record<string, string> }} el
 */
function toFeature(el) {
  if (el.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 2) {
    return null;
  }

  const coordinates = [];
  for (const point of el.geometry) {
    if (point?.lat == null || point?.lon == null) {
      continue;
    }
    // ~1 m precision — keeps the GeoJSON tractable; shared OSM nodes still match exactly
    coordinates.push([Math.round(point.lon * 1e5) / 1e5, Math.round(point.lat * 1e5) / 1e5]);
  }
  if (coordinates.length < 2) {
    return null;
  }

  const tags = el.tags ?? {};
  const name =
    tags.name ?? tags['name:de'] ?? tags['name:it'] ?? tags['name:en'] ?? tags['name:sl'] ?? '';

  /** @type {Record<string, string>} */
  const properties = {
    name: name || (ROADS ? (tags.highway ?? 'road').replace(/_/g, ' ') : 'Unnamed trail'),
    osmId: `${el.type}/${el.id}`,
  };
  const sacScale = SAC_SCALE_MAP[tags.sac_scale];
  if (sacScale) {
    properties.sacScale = sacScale;
  }
  if (tags.highway) {
    properties.highway = tags.highway;
  }

  return { type: 'Feature', geometry: { type: 'LineString', coordinates }, properties };
}

async function queryOverpass(url, query) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      Accept: 'application/json',
      'User-Agent': `wanderbook-map/0.1 (local ${DATASET} fetch)`,
    },
    body: `data=${encodeURIComponent(query)}`,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Overpass HTTP ${response.status} @ ${url}: ${text.slice(0, 300)}`);
  }
  const data = JSON.parse(text);
  // Overpass reports timeouts / out-of-memory as a 200 with a remark and partial data.
  if (typeof data.remark === 'string' && /error|timed out|out of memory/i.test(data.remark)) {
    throw new Error(`Overpass remark @ ${url}: ${data.remark.slice(0, 300)}`);
  }
  return data;
}

async function fetchTile(tile, retries = RETRY_DELAYS_MS.length) {
  const query = tileQuery(tile);
  const errors = [];
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) {
      await delay(RETRY_DELAYS_MS[attempt - 1]);
    }
    for (const url of OVERPASS_ENDPOINTS) {
      try {
        return await queryOverpass(url, query);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(message);
        console.warn(`  ${message}`);
      }
    }
  }
  throw new Error(`Tile ${tileName(tile)} failed:\n${errors.join('\n')}`);
}

/** Smallest piece a tile is split into when Overpass keeps timing out on it. */
const MIN_PIECE_DEG = TILE_DEG / 8;

/**
 * Elements of a tile. Dense tiles (cities) can take longer than the Overpass gateways allow,
 * so a tile that fails one round over the endpoints is split into quarters, down to
 * MIN_PIECE_DEG; only the smallest pieces go through the full retry ladder.
 */
async function fetchElements(tile) {
  const size = tile.north - tile.south;
  if (size <= MIN_PIECE_DEG + 1e-9) {
    return (await fetchTile(tile)).elements ?? [];
  }
  try {
    return (await fetchTile(tile, 0)).elements ?? [];
  } catch {
    console.warn(`  splitting ${tile.south.toFixed(3)},${tile.west.toFixed(3)} (${size}°) into quarters`);
  }
  const midLat = (tile.south + tile.north) / 2;
  const midLng = (tile.west + tile.east) / 2;
  const quarters = [
    { south: tile.south, west: tile.west, north: midLat, east: midLng },
    { south: tile.south, west: midLng, north: midLat, east: tile.east },
    { south: midLat, west: tile.west, north: tile.north, east: midLng },
    { south: midLat, west: midLng, north: tile.north, east: tile.east },
  ];
  const byId = new Map();
  for (const quarter of quarters) {
    await delay(TILE_PAUSE_MS);
    for (const el of await fetchElements(quarter)) {
      byId.set(`${el.type}/${el.id}`, el);
    }
  }
  return [...byId.values()];
}

/** Features of one tile as NDJSON lines, from the cache or else from Overpass. */
async function tileLines(tile, fresh) {
  const cachePath = join(CACHE_DIR, tileName(tile));
  if (!fresh) {
    try {
      const lines = (await readFile(cachePath, 'utf8')).split('\n').filter(Boolean);
      return { lines, fromCache: true };
    } catch {
      // not cached yet
    }
  }

  const elements = await fetchElements(tile);
  const lines = [];
  for (const el of elements) {
    const feature = toFeature(el);
    if (feature) {
      lines.push(JSON.stringify(feature));
    }
  }
  await writeFile(cachePath, lines.length ? `${lines.join('\n')}\n` : '', 'utf8');
  return { lines, fromCache: false };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const fresh = process.argv.includes('--fresh');
  const all = tiles();
  await mkdir(CACHE_DIR, { recursive: true });
  await mkdir(dirname(OUT_PATH), { recursive: true });

  // Phase 1: get every tile into the cache. A tile that keeps failing is skipped so the others
  // still get fetched; the next run only asks for the missing ones.
  const failed = [];
  for (const [index, tile] of all.entries()) {
    console.log(`Tile ${index + 1}/${all.length} ${tileName(tile)}…`);
    try {
      const { lines, fromCache } = await tileLines(tile, fresh);
      console.log(`  ${lines.length} ways${fromCache ? ' (cached)' : ''}`);
      if (!fromCache) {
        await delay(TILE_PAUSE_MS);
      }
    } catch (err) {
      failed.push(tileName(tile));
      console.warn(`  skipped: ${err instanceof Error ? err.message.split('\n')[0] : err}`);
    }
  }

  const partial = process.argv.includes('--partial');
  if (failed.length > 0 && partial) {
    console.warn(`
${failed.length} of ${all.length} tiles missing: ${failed.join(', ')}; writing the rest (--partial).`);
  } else if (failed.length > 0) {
    console.error(
      `\n${failed.length} of ${all.length} tiles failed (Overpass busy?): ${failed.join(', ')}\n` +
        `${DATASET}.geojson was left unchanged. Run the script again later; cached tiles are not refetched.`,
    );
    process.exitCode = 1;
    return;
  }

  // Phase 2: all tiles cached; write trails.geojson. Written to a temp file and swapped at the
  // end, so a failure keeps the old trails.
  const tmpPath = `${OUT_PATH}.tmp`;
  const out = createWriteStream(tmpPath, 'utf8');
  const write = (chunk) =>
    new Promise((resolve, reject) => {
      if (out.write(chunk)) {
        resolve();
      } else {
        out.once('drain', resolve);
        out.once('error', reject);
      }
    });

  const seen = new Set();
  const byScale = {};
  let count = 0;
  await write('{"type":"FeatureCollection","features":[\n');
  const missing = new Set(failed);
  for (const tile of all) {
    if (missing.has(tileName(tile))) {
      continue;
    }
    const { lines } = await tileLines(tile, false);
    for (const line of lines) {
      const feature = JSON.parse(line);
      const id = feature.properties.osmId;
      if (seen.has(id)) {
        continue; // ways crossing a tile edge come back from both tiles
      }
      seen.add(id);
      await write(`${count > 0 ? ',\n' : ''}${line}`);
      count += 1;
      const key = feature.properties.sacScale ?? `unrated ${feature.properties.highway ?? '?'}`;
      byScale[key] = (byScale[key] ?? 0) + 1;
    }
  }
  await write('\n]}\n');
  await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  await rename(tmpPath, OUT_PATH);

  console.log(`Wrote ${count} ${DATASET} → ${OUT_PATH}`);
  console.log('By scale:', byScale);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
