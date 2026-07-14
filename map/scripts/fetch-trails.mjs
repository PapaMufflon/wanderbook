import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Southern Eastern Alps approx. bbox: south,west,north,east */
const BBOX = '45.5,9.5,48.5,16.5';

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

/** OSM sac_scale → SAC T-rating */
const SAC_SCALE_MAP = {
  hiking: 'T1',
  mountain_hiking: 'T2',
  demanding_mountain_hiking: 'T3',
  alpine_hiking: 'T4',
  demanding_alpine_hiking: 'T5',
  difficult_alpine_hiking: 'T6',
};

const QUERY = `
[out:json][timeout:300];
way["sac_scale"](${BBOX});
out geom tags;
`.trim();

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = join(__dirname, '..', 'public', 'trails.geojson');

/**
 * @param {string | undefined} value
 * @returns {'T1' | 'T2' | 'T3' | 'T4' | 'T5' | 'T6' | undefined}
 */
function mapSacScale(value) {
  if (!value) {
    return undefined;
  }
  return SAC_SCALE_MAP[value];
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
    if (point.lat == null || point.lon == null) {
      continue;
    }
    // ~1 m precision — keeps the GeoJSON tractable for Leaflet
    coordinates.push([
      Math.round(point.lon * 1e5) / 1e5,
      Math.round(point.lat * 1e5) / 1e5,
    ]);
  }

  if (coordinates.length < 2) {
    return null;
  }

  const tags = el.tags ?? {};
  const name =
    tags.name ??
    tags['name:de'] ??
    tags['name:it'] ??
    tags['name:en'] ??
    tags['name:sl'] ??
    'Unnamed trail';

  /** @type {Record<string, string>} */
  const properties = {
    name,
    osmId: `${el.type}/${el.id}`,
  };

  const sacScale = mapSacScale(tags.sac_scale);
  if (sacScale) {
    properties.sacScale = sacScale;
  }

  return {
    type: 'Feature',
    geometry: {
      type: 'LineString',
      coordinates,
    },
    properties,
  };
}

/**
 * @param {string} url
 */
async function queryOverpass(url) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      Accept: 'application/json',
      'User-Agent': 'wanderbook-map/0.1 (local trail fetch; contact: local-dev)',
    },
    body: `data=${encodeURIComponent(QUERY)}`,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Overpass HTTP ${response.status} @ ${url}: ${text.slice(0, 300)}`);
  }

  return response.json();
}

async function main() {
  console.log(`Fetching sac_scale trails for bbox ${BBOX}…`);

  let data;
  /** @type {Error | undefined} */
  let lastError;
  for (const url of OVERPASS_ENDPOINTS) {
    try {
      console.log(`Trying ${url}`);
      data = await queryOverpass(url);
      break;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      console.warn(lastError.message);
    }
  }

  if (!data) {
    throw lastError ?? new Error('All Overpass endpoints failed');
  }

  const elements = Array.isArray(data.elements) ? data.elements : [];
  const features = [];
  const seen = new Set();

  for (const el of elements) {
    const feature = toFeature(el);
    if (!feature) {
      continue;
    }
    const id = feature.properties.osmId;
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    features.push(feature);
  }

  features.sort((a, b) => String(a.properties.name).localeCompare(String(b.properties.name)));

  const collection = {
    type: 'FeatureCollection',
    features,
  };

  await mkdir(dirname(OUT_PATH), { recursive: true });
  await writeFile(OUT_PATH, `${JSON.stringify(collection)}\n`, 'utf8');

  const byScale = {};
  for (const f of features) {
    const key = f.properties.sacScale ?? 'unknown';
    byScale[key] = (byScale[key] ?? 0) + 1;
  }
  console.log(`Wrote ${features.length} trails → ${OUT_PATH}`);
  console.log('By scale:', byScale);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
