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

const QUERY = `
[out:json][timeout:180];
(
  node["tourism"="alpine_hut"](${BBOX});
  way["tourism"="alpine_hut"](${BBOX});
  node["tourism"="wilderness_hut"](${BBOX});
  way["tourism"="wilderness_hut"](${BBOX});
);
out center tags;
`.trim();

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = join(__dirname, '..', 'public', 'huts.geojson');

/**
 * @param {unknown} value
 * @returns {number | undefined}
 */
function parseElevation(value) {
  if (value == null || value === '') {
    return undefined;
  }
  const match = String(value).match(/-?\d+(?:\.\d+)?/);
  if (!match) {
    return undefined;
  }
  const n = Number(match[0]);
  return Number.isFinite(n) ? n : undefined;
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
  const hutType = tags.tourism;
  if (hutType !== 'alpine_hut' && hutType !== 'wilderness_hut') {
    return null;
  }

  const name =
    tags.name ??
    tags['name:de'] ??
    tags['name:it'] ??
    tags['name:en'] ??
    tags['name:sl'] ??
    'Unnamed hut';

  /** @type {Record<string, string | number>} */
  const properties = {
    name,
    osmId: `${el.type}/${el.id}`,
    hutType,
  };

  const ele = parseElevation(tags.ele);
  if (ele != null) {
    properties.ele = ele;
  }
  if (tags.operator) {
    properties.operator = tags.operator;
  }

  return {
    type: 'Feature',
    geometry: {
      type: 'Point',
      coordinates: [lon, lat],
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
      'User-Agent': 'wanderbook-map/0.1 (local hut fetch; contact: local-dev)',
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
  console.log(`Fetching alpine/wilderness huts for bbox ${BBOX}…`);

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

  console.log(`Wrote ${features.length} huts → ${OUT_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
