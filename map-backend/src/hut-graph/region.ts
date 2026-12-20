import { getDb } from '../db.js';
import type {
  BBox,
  HutGeoJsonProperties,
  TrailGeoJsonProperties,
  TrailheadGeoJsonProperties,
} from '../types.js';
import { buildHutGraph, type HutGraph, type WayInput } from './graph.js';

export interface HutInfo {
  /** OSM id such as "node/123": stable across re-imports, used as the hut id in the tools. */
  id: string;
  name: string;
  lat: number;
  lng: number;
  ele?: number;
  hutType: HutGeoJsonProperties['hutType'];
  operator?: string;
}

/** A public transport stop or public parking place where a tour can start or end. */
export interface TrailheadInfo {
  /** OSM id such as "node/123". */
  id: string;
  name: string;
  lat: number;
  lng: number;
  kind: TrailheadGeoJsonProperties['kind'];
  transitMode?: TrailheadGeoJsonProperties['transitMode'];
}

export interface Region {
  bbox: BBox;
  /** Whether the graph holds the roads too (for the planner), not only the trails. */
  roads: boolean;
  /** Huts and trailheads are both snapped into `graph.snaps`, keyed by their OSM ids. */
  graph: HutGraph;
  huts: Map<string, HutInfo>;
  trailheads: Map<string, TrailheadInfo>;
}

/** Regions are built on demand; a larger area would not fit in memory with all tracks loaded. */
export const MAX_REGION_DEG = { lat: 1.6, lng: 2.4 };
const GRID_DEG = 0.25;
const CACHE_SIZE = 3;

const cache = new Map<string, Region>();

/**
 * The walking graph for `bbox` (grown to the 0.25° grid so nearby queries share a cached
 * region), with the roads when `options.roads`. Throws when the area is too large.
 */
export function loadRegion(bbox: BBox, options: { roads?: boolean } = {}): Region {
  const roads = options.roads === true;
  const aligned: BBox = {
    west: Math.floor(bbox.west / GRID_DEG) * GRID_DEG,
    south: Math.floor(bbox.south / GRID_DEG) * GRID_DEG,
    east: Math.ceil(bbox.east / GRID_DEG) * GRID_DEG,
    north: Math.ceil(bbox.north / GRID_DEG) * GRID_DEG,
  };
  if (
    aligned.north - aligned.south > MAX_REGION_DEG.lat + 1e-9 ||
    aligned.east - aligned.west > MAX_REGION_DEG.lng + 1e-9
  ) {
    throw new Error(
      `Area too large (${(aligned.north - aligned.south).toFixed(2)}° × ${(aligned.east - aligned.west).toFixed(2)}°); at most ${MAX_REGION_DEG.lat}° north–south × ${MAX_REGION_DEG.lng}° east–west. Use a smaller area or radius.`,
    );
  }

  // A cached region that already covers the area will do (one with roads serves both).
  for (const [key, region] of cache) {
    if (contains(region.bbox, aligned) && (region.roads || !roads)) {
      cache.delete(key);
      cache.set(key, region);
      return region;
    }
  }

  const started = performance.now();
  const region = buildRegion(aligned, roads);
  const key = `${aligned.west},${aligned.south},${aligned.east},${aligned.north}${roads ? ',roads' : ''}`;
  cache.set(key, region);
  while (cache.size > CACHE_SIZE) {
    cache.delete(cache.keys().next().value!);
  }
  console.log(
    `[hut-graph] region ${key}: ${region.graph.nodeCount} nodes, ${region.graph.edgeCount} edges, ${region.huts.size} huts, ${region.trailheads.size} trailheads in ${Math.round(performance.now() - started)} ms`,
  );
  return region;
}

/** Drops cached regions (after the trail data was re-imported). */
export function clearRegionCache(): void {
  cache.clear();
}

/** All huts in the database (a few thousand; small enough to scan). */
export function loadAllHuts(): HutInfo[] {
  const rows = getDb().prepare('SELECT lng, lat, props FROM huts').all() as Array<{
    lng: number;
    lat: number;
    props: string;
  }>;
  return rows.map((row) => hutFromRow(row));
}

/** One trailhead by OSM id, or undefined. */
export function findTrailhead(id: string): TrailheadInfo | undefined {
  const row = getDb().prepare('SELECT lng, lat, props FROM trailheads WHERE osm_id = ?').get(id) as
    | { lng: number; lat: number; props: string }
    | undefined;
  return row ? trailheadFromRow(row) : undefined;
}

/** Huts inside `bbox`. */
export function hutsInBox(bbox: BBox): HutInfo[] {
  const rows = getDb()
    .prepare(
      `SELECT h.lng, h.lat, h.props
       FROM huts_rtree AS r JOIN huts AS h ON h.id = r.id
       WHERE r.maxX >= ? AND r.minX <= ? AND r.maxY >= ? AND r.minY <= ?`,
    )
    .all(bbox.west, bbox.east, bbox.south, bbox.north) as Array<{
    lng: number;
    lat: number;
    props: string;
  }>;
  return rows.map((row) => hutFromRow(row));
}

/** Trailheads (stations, stops, parking) inside `bbox`. */
export function trailheadsInBox(bbox: BBox): TrailheadInfo[] {
  const rows = getDb()
    .prepare(
      `SELECT h.lng, h.lat, h.props
       FROM trailheads_rtree AS r JOIN trailheads AS h ON h.id = r.id
       WHERE r.maxX >= ? AND r.minX <= ? AND r.maxY >= ? AND r.minY <= ?`,
    )
    .all(bbox.west, bbox.east, bbox.south, bbox.north) as Array<{
    lng: number;
    lat: number;
    props: string;
  }>;
  return rows.map((row) => trailheadFromRow(row));
}

export function bboxAround(lat: number, lng: number, radiusKm: number): BBox {
  const dLat = radiusKm / 111.2;
  const dLng = radiusKm / (111.2 * Math.cos((lat * Math.PI) / 180));
  return { west: lng - dLng, south: lat - dLat, east: lng + dLng, north: lat + dLat };
}

export function bboxOfPoints(points: Array<{ lat: number; lng: number }>, marginKm: number): BBox {
  const lats = points.map((point) => point.lat);
  const lngs = points.map((point) => point.lng);
  const south = Math.min(...lats);
  const north = Math.max(...lats);
  const dLat = marginKm / 111.2;
  const dLng = marginKm / (111.2 * Math.cos((((south + north) / 2) * Math.PI) / 180));
  return {
    west: Math.min(...lngs) - dLng,
    south: south - dLat,
    east: Math.max(...lngs) + dLng,
    north: north + dLat,
  };
}

function buildRegion(bbox: BBox, withRoads: boolean): Region {
  const db = getDb();
  const trailRows = db
    .prepare(
      `SELECT t.props, t.geometry
       FROM trails_rtree AS r JOIN trails AS t ON t.id = r.id
       WHERE r.maxX >= ? AND r.minX <= ? AND r.maxY >= ? AND r.minY <= ?`,
    )
    .all(bbox.west, bbox.east, bbox.south, bbox.north) as Array<{ props: string; geometry: string }>;

  const ways: WayInput[] = trailRows.map((row) => ({
    coordinates: (JSON.parse(row.geometry) as { coordinates: [number, number][] }).coordinates,
    sacScale: (JSON.parse(row.props) as TrailGeoJsonProperties).sacScale,
  }));
  if (withRoads) {
    const roadRows = db
      .prepare(
        `SELECT t.geometry
         FROM roads_rtree AS r JOIN roads AS t ON t.id = r.id
         WHERE r.maxX >= ? AND r.minX <= ? AND r.maxY >= ? AND r.minY <= ?`,
      )
      .all(bbox.west, bbox.east, bbox.south, bbox.north) as Array<{ geometry: string }>;
    for (const row of roadRows) {
      ways.push({
        coordinates: (JSON.parse(row.geometry) as { coordinates: [number, number][] }).coordinates,
        road: true,
      });
    }
  }

  const hutRows = db
    .prepare(
      `SELECT h.lng, h.lat, h.props
       FROM huts_rtree AS r JOIN huts AS h ON h.id = r.id
       WHERE r.maxX >= ? AND r.minX <= ? AND r.maxY >= ? AND r.minY <= ?`,
    )
    .all(bbox.west, bbox.east, bbox.south, bbox.north) as Array<{
    lng: number;
    lat: number;
    props: string;
  }>;
  const huts = new Map<string, HutInfo>();
  for (const row of hutRows) {
    const hut = hutFromRow(row);
    huts.set(hut.id, hut);
  }

  const trailheadRows = db
    .prepare(
      `SELECT h.lng, h.lat, h.props
       FROM trailheads_rtree AS r JOIN trailheads AS h ON h.id = r.id
       WHERE r.maxX >= ? AND r.minX <= ? AND r.maxY >= ? AND r.minY <= ?`,
    )
    .all(bbox.west, bbox.east, bbox.south, bbox.north) as Array<{
    lng: number;
    lat: number;
    props: string;
  }>;
  const trailheads = new Map<string, TrailheadInfo>();
  for (const row of trailheadRows) {
    const trailhead = trailheadFromRow(row);
    if (!huts.has(trailhead.id)) {
      trailheads.set(trailhead.id, trailhead);
    }
  }

  const graph = buildHutGraph(ways, [...huts.values(), ...trailheads.values()]);
  return { bbox, roads: withRoads, graph, huts, trailheads };
}

function trailheadFromRow(row: { lng: number; lat: number; props: string }): TrailheadInfo {
  const props = JSON.parse(row.props) as TrailheadGeoJsonProperties;
  return {
    id: props.osmId,
    name: props.name,
    lat: row.lat,
    lng: row.lng,
    kind: props.kind,
    transitMode: props.transitMode,
  };
}

function hutFromRow(row: { lng: number; lat: number; props: string }): HutInfo {
  const props = JSON.parse(row.props) as HutGeoJsonProperties;
  return {
    id: props.osmId,
    name: props.name,
    lat: row.lat,
    lng: row.lng,
    ele: props.ele,
    hutType: props.hutType,
    operator: props.operator,
  };
}

function contains(outer: BBox, inner: BBox): boolean {
  return (
    outer.west <= inner.west &&
    outer.south <= inner.south &&
    outer.east >= inner.east &&
    outer.north >= inner.north
  );
}
