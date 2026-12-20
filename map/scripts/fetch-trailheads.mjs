import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Fetches trailheads in the Eastern Alps from Overpass into data/trailheads.geojson: public
 * transport stops (bus stops, train stations and halts, cable car and gondola stations) and
 * public parking places. The hut-tour planner starts and ends tours at them.
 *
 * Fetched in 1° tiles; each finished tile is cached under scripts/.cache/trailheads, so a rerun
 * after an Overpass failure only fetches the missing tiles (--fresh refetches all).
 */

/** Southern Eastern Alps approx. bbox, the same as fetch-huts and fetch-trails. */
const BBOX = { south: 45.5, west: 9.5, north: 48.5, east: 16.5 };
const TILE_DEG = 1;

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const RETRY_DELAYS_MS = [15_000, 60_000, 180_000];
/** Pause between tiles, to be polite to the public Overpass servers. */
const TILE_PAUSE_MS = 2_000;

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = join(__dirname, '..', 'data', 'trailheads.geojson');
const CACHE_DIR = join(__dirname, '.cache', 'trailheads');

function tileQuery(tile) {
  const bbox = `${tile.south},${tile.west},${tile.north},${tile.east}`;
  return `
[out:json][timeout:300];
(
  node["highway"="bus_stop"](${bbox});
  node["railway"~"^(station|halt)$"](${bbox});
  nwr["amenity"="parking"]["access"!~"^(private|no|customers|permit|delivery)$"]["parking"!~"^(underground|multi-storey|rooftop)$"](${bbox});
);
out center tags;
`.trim();
}

/**
 * Cable cars and gondolas (not chair or drag lifts, which mostly run in winter only), with the
 * station nodes for their names. Small enough to fetch for the whole area at once.
 */
function liftQuery() {
  const bbox = `${BBOX.south},${BBOX.west},${BBOX.north},${BBOX.east}`;
  return `
[out:json][timeout:300];
way["aerialway"~"^(cable_car|gondola|mixed_lift)$"](${bbox})->.lifts;
.lifts out body geom;
node(w.lifts)["aerialway"="station"];
out tags;
`.trim();
}

/**
 * Both ends of each lift as transit trailheads, named after the station node there or the lift.
 * @param {Array<{ type: string, id: number, nodes?: number[], geometry?: { lat: number, lon: number }[], tags?: Record<string, string> }>} elements
 */
function liftFeatures(elements) {
  const stationNames = new Map();
  for (const el of elements) {
    if (el.type === 'node' && el.tags?.name) {
      stationNames.set(el.id, el.tags.name);
    }
  }
  const features = [];
  for (const el of elements) {
    if (el.type !== 'way' || !el.nodes?.length || !el.geometry?.length) {
      continue;
    }
    const liftName = el.tags?.name ?? 'Cable car';
    const ends = [
      { node: el.nodes[0], point: el.geometry[0], label: 'valley station' },
      { node: el.nodes.at(-1), point: el.geometry.at(-1), label: 'top station' },
    ];
    for (const { node, point, label } of ends) {
      if (!point || point.lat == null || point.lon == null) {
        continue;
      }
      features.push({
        type: 'Feature',
        geometry: {
          type: 'Point',
          coordinates: [Math.round(point.lon * 1e5) / 1e5, Math.round(point.lat * 1e5) / 1e5],
        },
        properties: {
          name: stationNames.get(node) ?? `${liftName} ${label}`,
          osmId: `node/${node}`,
          kind: 'transit',
          transitMode: 'cable_car',
        },
      });
    }
  }
  return features;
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
  return `${tile.south.toFixed(2)}_${tile.west.toFixed(2)}.json`;
}

/**
 * @param {{ type: string, id: number, lat?: number, lon?: number, center?: { lat: number, lon: number }, tags?: Record<string, string> }} el
 */
function toFeature(el) {
  const lat = el.lat ?? el.center?.lat;
  const lon = el.lon ?? el.center?.lon;
  if (lat == null || lon == null) {
    return null;
  }

  const tags = el.tags ?? {};
  const kind =
    tags.highway === 'bus_stop' || tags.railway === 'station' || tags.railway === 'halt'
      ? 'transit'
      : tags.amenity === 'parking'
        ? 'parking'
        : null;
  if (!kind) {
    return null;
  }

  const name =
    tags.name ?? tags['name:de'] ?? tags['name:it'] ?? tags['name:en'] ?? tags['name:sl'] ?? '';

  /** @type {Record<string, string>} */
  const properties = {
    name: name || (kind === 'transit' ? 'Unnamed stop' : 'Parking'),
    osmId: `${el.type}/${el.id}`,
    kind,
  };
  if (tags.railway === 'station' || tags.railway === 'halt') {
    properties.transitMode = 'train';
  } else if (kind === 'transit') {
    properties.transitMode = 'bus';
  }

  return {
    type: 'Feature',
    geometry: {
      type: 'Point',
      coordinates: [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5],
    },
    properties,
  };
}

async function queryOverpass(url, query) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      Accept: 'application/json',
      'User-Agent': 'wanderbook-map/0.1 (local trailhead fetch; contact: local-dev)',
    },
    body: `data=${encodeURIComponent(query)}`,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Overpass HTTP ${response.status} @ ${url}: ${text.slice(0, 300)}`);
  }
  return response.json();
}

async function fetchElements(query) {
  /** @type {Error | undefined} */
  let lastError;
  for (const delay of [0, ...RETRY_DELAYS_MS]) {
    if (delay > 0) {
      console.warn(`  retrying in ${delay / 1000} s…`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    for (const url of OVERPASS_ENDPOINTS) {
      try {
        const data = await queryOverpass(url, query);
        return Array.isArray(data.elements) ? data.elements : [];
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        console.warn(`  ${lastError.message}`);
      }
    }
  }
  throw lastError ?? new Error('All Overpass endpoints failed');
}

async function main() {
  const fresh = process.argv.includes('--fresh');
  await mkdir(CACHE_DIR, { recursive: true });

  const features = [];
  const seen = new Set();
  const all = tiles();
  for (const [index, tile] of all.entries()) {
    const cachePath = join(CACHE_DIR, tileName(tile));
    /** @type {unknown[] | null} */
    let elements = null;
    if (!fresh) {
      elements = await readFile(cachePath, 'utf8').then(JSON.parse).catch(() => null);
    }
    if (!elements) {
      console.log(`Tile ${index + 1}/${all.length} (${tileName(tile)})…`);
      elements = await fetchElements(tileQuery(tile));
      await writeFile(cachePath, JSON.stringify(elements), 'utf8');
      await new Promise((resolve) => setTimeout(resolve, TILE_PAUSE_MS));
    }

    for (const el of elements) {
      const feature = toFeature(el);
      if (!feature || seen.has(feature.properties.osmId)) {
        continue;
      }
      seen.add(feature.properties.osmId);
      features.push(feature);
    }
  }

  const liftCache = join(CACHE_DIR, 'lifts.json');
  let liftElements = fresh ? null : await readFile(liftCache, 'utf8').then(JSON.parse).catch(() => null);
  if (!liftElements) {
    console.log('Cable cars and gondolas…');
    liftElements = await fetchElements(liftQuery());
    await writeFile(liftCache, JSON.stringify(liftElements), 'utf8');
  }
  let lifts = 0;
  for (const feature of liftFeatures(liftElements)) {
    // A station node that is also a bus stop keeps its first entry.
    if (!seen.has(feature.properties.osmId)) {
      seen.add(feature.properties.osmId);
      features.push(feature);
      lifts += 1;
    }
  }

  await mkdir(dirname(OUT_PATH), { recursive: true });
  await writeFile(OUT_PATH, `${JSON.stringify({ type: 'FeatureCollection', features })}\n`, 'utf8');

  const transit = features.filter((feature) => feature.properties.kind === 'transit').length;
  console.log(
    `Wrote ${features.length} trailheads (${transit - lifts} bus/train stops, ${lifts} cable car stations, ${features.length - transit} parking) → ${OUT_PATH}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
