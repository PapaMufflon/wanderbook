import type { RouteSegment, RouteSegmentScale, SacScale } from '../types.js';

/**
 * A routable walking network for one region: for the hut-tour tools, and (with roads) for the
 * map's route planner and the route assistant's edits.
 *
 * Nodes are only the vertices where ways meet, way endpoints and the vertices huts snap to; the
 * stretches between them are edges whose geometry stays in one flat coordinate buffer. That
 * keeps a region with millions of vertices small enough to hold in memory. A point in the middle
 * of an edge is still routable: {@link HutGraph.locate} finds it, {@link HutGraph.routeBetween}
 * enters and leaves the edge there.
 *
 * Ways connect where they share a coordinate (OSM ways share nodes; fetch-trails rounds to
 * 1e-5°, the same precision used for the keys here).
 */

export const SAC_SCALES: readonly SacScale[] = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'];

/** Edge code of a road (a walkable street or service road, never graded). */
export const ROAD_CODE = 7;

/** 0 = unrated, 1–6 = T1–T6 (7 = road, see {@link ROAD_CODE}). */
export function sacCode(scale: string | undefined): number {
  const index = SAC_SCALES.indexOf(scale as SacScale);
  return index + 1;
}

export function sacName(code: number): RouteSegmentScale {
  if (code === ROAD_CODE) {
    return 'road';
  }
  return code === 0 ? 'unknown' : SAC_SCALES[code - 1];
}

export interface WayInput {
  /** [lng, lat] pairs, as in GeoJSON. */
  coordinates: [number, number][];
  sacScale?: SacScale;
  /** A road rather than a trail: routable only with `allowRoads`, never a hut's snap. */
  road?: boolean;
}

export interface SnapInput {
  id: string;
  lat: number;
  lng: number;
}

export interface Snap {
  node: number;
  /** Straight-line distance from the hut to the trail vertex it snapped to. */
  distanceM: number;
}

/** Which edges a search may use. */
export interface WalkLimits {
  /** Hardest SAC grade allowed, 1–6. */
  maxSac: number;
  /** Whether ways without a SAC grade may be used. */
  allowUnrated: boolean;
  /** Whether roads may be used (only in regions loaded with roads). */
  allowRoads?: boolean;
}

/** A point on a way, found by {@link HutGraph.locate}: where a route can start or end. */
export interface PointOnWay {
  vertex: number;
  /** The edge the vertex lies on. */
  edge: number;
  lat: number;
  lng: number;
  /** From the searched point to the vertex. */
  distanceM: number;
}

/**
 * How {@link HutGraph.routeBetween} weighs a path: `distance` takes the shortest (the planner's
 * rule: it goes where the waypoints say), `graded` weighs by GRADE_COST like the hut tours.
 */
export type RouteCost = 'distance' | 'graded';

export interface ShortestTree {
  dist: Float64Array;
  via: Int32Array;
  reached: readonly number[];
}

export interface PathStep {
  edge: number;
  /** True when the edge is walked from its A node to its B node. */
  forward: boolean;
}

export interface PathStats {
  lengthM: number;
  /** Metres per grade; key 'unknown' for unrated ways. */
  bySac: Partial<Record<RouteSegmentScale, number>>;
  /** Hardest graded stretch, 0 when the path is entirely unrated. */
  maxSac: number;
  unratedM: number;
}

/**
 * Routing cost per metre by grade (index 0 = unrated, 1–6 = T1–T6). Hikers prefer marked
 * mountain trails (T2) over easy valley paths (T1), and both over unrated ways, which are mostly
 * forest roads and tracks; so the search takes a somewhat longer marked trail over an unrated
 * shortcut. Mirrors the user's own routes: about 60 % T2, little unrated.
 */
export const GRADE_COST: readonly number[] = [1.6, 1.15, 1, 1.25, 1.6, 2, 2, 1.6];
/** The largest GRADE_COST: a search capped at `maxDistM` metres of length stops at this × the cap in cost. */
export const MAX_GRADE_COST = Math.max(...GRADE_COST);

/** Huts further than this from every trail vertex stay unconnected. */
export const HUT_SNAP_RADIUS_M = 300;
const SNAP_CELL_DEG = 0.005;
const NODE_CELL_DEG = 0.01;
/** About 550 m north–south, 380 m east–west in the Alps. */
const VERTEX_CELL_DEG = 0.005;

export class HutGraph {
  readonly nodeCount: number;
  readonly edgeCount: number;
  private nodeGrid: Map<string, number[]> | null = null;
  /** Lazily built for {@link locate}: the edge of each vertex (-1 = none), vertices by grid cell. */
  private vertexEdge: Int32Array | null = null;
  private vertexGrid: Map<number, number[]> | null = null;
  /** Search buffers, reused between searches; `touched` lists the entries to reset. */
  private dist: Float64Array | null = null;
  private via: Int32Array | null = null;
  private touched: number[] = [];

  constructor(
    /** Flat [lat, lng, lat, lng, …] of every way vertex. */
    private readonly coords: Float64Array,
    private readonly nodeVertex: Int32Array,
    private readonly edgeA: Int32Array,
    private readonly edgeB: Int32Array,
    private readonly edgeLen: Float64Array,
    private readonly edgeSac: Uint8Array,
    /** First and last vertex of the edge's geometry, walked from A to B. */
    private readonly edgeFrom: Int32Array,
    private readonly edgeTo: Int32Array,
    private readonly adjStart: Int32Array,
    private readonly adjEdge: Int32Array,
    readonly snaps: Map<string, Snap>,
  ) {
    this.nodeCount = nodeVertex.length;
    this.edgeCount = edgeA.length;
  }

  edgeLength(edge: number): number {
    return this.edgeLen[edge];
  }

  nodeLat(node: number): number {
    return this.coords[this.nodeVertex[node] * 2];
  }

  nodeLng(node: number): number {
    return this.coords[this.nodeVertex[node] * 2 + 1];
  }

  /**
   * Dijkstra from `source` over the edges `limits` allows, by GRADE_COST-weighted length, up to
   * `maxCost`. Returns costs (Infinity where unreached), the edge each node was reached by, and
   * the reached nodes. A path of length L costs between L and MAX_GRADE_COST × L.
   * The result is only valid until the next search on this graph.
   */
  shortestTree(source: number, limits: WalkLimits, maxCost = Infinity): ShortestTree {
    if (!this.dist || !this.via) {
      this.dist = new Float64Array(this.nodeCount).fill(Infinity);
      this.via = new Int32Array(this.nodeCount).fill(-1);
    }
    const dist = this.dist;
    const via = this.via;
    for (const node of this.touched) {
      dist[node] = Infinity;
      via[node] = -1;
    }
    const touched: number[] = [source];
    this.touched = touched;

    const heap = new MinHeap();
    dist[source] = 0;
    heap.push(source, 0);

    while (heap.size > 0) {
      const { node, key } = heap.pop();
      if (key > dist[node]) {
        continue;
      }
      for (let i = this.adjStart[node]; i < this.adjStart[node + 1]; i += 1) {
        const edge = this.adjEdge[i];
        if (!this.allows(edge, limits)) {
          continue;
        }
        const next = this.edgeA[edge] === node ? this.edgeB[edge] : this.edgeA[edge];
        const nextDist = key + this.edgeLen[edge] * GRADE_COST[this.edgeSac[edge]];
        if (nextDist < dist[next] && nextDist <= maxCost) {
          if (dist[next] === Infinity) {
            touched.push(next);
          }
          dist[next] = nextDist;
          via[next] = edge;
          heap.push(next, nextDist);
        }
      }
    }

    return { dist, via, reached: touched };
  }

  /** The path from the tree's source to `target`, or null when it was not reached. */
  pathFromTree(tree: ShortestTree, target: number): PathStep[] | null {
    if (!Number.isFinite(tree.dist[target])) {
      return null;
    }
    const steps: PathStep[] = [];
    let node = target;
    while (tree.via[node] !== -1) {
      const edge = tree.via[node];
      const forward = this.edgeB[edge] === node;
      steps.push({ edge, forward });
      node = forward ? this.edgeA[edge] : this.edgeB[edge];
    }
    return steps.reverse();
  }

  findPath(from: number, to: number, limits: WalkLimits): PathStep[] | null {
    return this.pathFromTree(this.shortestTree(from, limits), to);
  }

  stats(steps: PathStep[]): PathStats {
    const stats: PathStats = { lengthM: 0, bySac: {}, maxSac: 0, unratedM: 0 };
    for (const { edge } of steps) {
      const length = this.edgeLen[edge];
      const code = this.edgeSac[edge];
      const name = sacName(code);
      stats.lengthM += length;
      stats.bySac[name] = (stats.bySac[name] ?? 0) + length;
      if (code === 0 || code === ROAD_CODE) {
        stats.unratedM += length;
      } else if (code > stats.maxSac) {
        stats.maxSac = code;
      }
    }
    return stats;
  }

  /** [lat, lng] points along the path, consecutive duplicates removed. */
  geometry(steps: PathStep[]): [number, number][] {
    const points: [number, number][] = [];
    for (const step of steps) {
      this.forEachEdgePoint(step, (lat, lng) => pushPoint(points, lat, lng));
    }
    return points;
  }

  /** The path as route segments of one grade each, like the map's own router produces. */
  segments(steps: PathStep[]): RouteSegment[] {
    const segments: RouteSegment[] = [];
    for (const step of steps) {
      const sacScale = sacName(this.edgeSac[step.edge]);
      let segment = segments.at(-1);
      if (!segment || segment.sacScale !== sacScale) {
        const start = segment?.geometry.at(-1);
        segment = { geometry: start ? [start] : [], sacScale };
        segments.push(segment);
      }
      const geometry = segment.geometry;
      this.forEachEdgePoint(step, (lat, lng) => pushPoint(geometry, lat, lng));
    }
    return segments;
  }

  /**
   * Points about every `spacingM` metres along the path (always the first and last), at way
   * vertices so their elevations cache well across searches.
   */
  samplePoints(steps: PathStep[], spacingM: number): { lat: number; lng: number }[] {
    const samples: { lat: number; lng: number }[] = [];
    let previous: [number, number] | null = null;
    let sinceSample = 0;
    let last: [number, number] | null = null;
    for (const step of steps) {
      this.forEachEdgePoint(step, (lat, lng) => {
        if (previous) {
          sinceSample += haversineM(previous[0], previous[1], lat, lng);
        }
        if (!previous || sinceSample >= spacingM) {
          samples.push({ lat, lng });
          sinceSample = 0;
        }
        previous = [lat, lng];
        last = previous;
      });
    }
    const end = last as [number, number] | null;
    const tail = samples.at(-1);
    if (end && (!tail || tail.lat !== end[0] || tail.lng !== end[1])) {
      samples.push({ lat: end[0], lng: end[1] });
    }
    return samples;
  }

  /** Nearest node (junction or endpoint) to a point, within `maxDistM`. */
  nearestNode(lat: number, lng: number, maxDistM: number): Snap | null {
    const grid = this.getNodeGrid();
    const cellLat = Math.floor(lat / NODE_CELL_DEG);
    const cellLng = Math.floor(lng / NODE_CELL_DEG);
    const reach = Math.ceil(maxDistM / 700) + 1; // a cell is ≥ ~750 m across in the Alps
    let best: Snap | null = null;
    for (let dLat = -reach; dLat <= reach; dLat += 1) {
      for (let dLng = -reach; dLng <= reach; dLng += 1) {
        for (const node of grid.get(`${cellLat + dLat},${cellLng + dLng}`) ?? []) {
          const distanceM = haversineM(lat, lng, this.nodeLat(node), this.nodeLng(node));
          if (distanceM <= maxDistM && (!best || distanceM < best.distanceM)) {
            best = { node, distanceM };
          }
        }
      }
    }
    return best;
  }

  /** The nearest point on a way the limits allow, within `maxDistM`, or null. */
  locate(lat: number, lng: number, maxDistM: number, limits: WalkLimits): PointOnWay | null {
    const { edgeOf, grid } = this.getVertexIndex();
    const cellLat = Math.floor(lat / VERTEX_CELL_DEG);
    const cellLng = Math.floor(lng / VERTEX_CELL_DEG);
    const reach = Math.ceil(maxDistM / 350);
    let best: PointOnWay | null = null;
    for (let dLat = -reach; dLat <= reach; dLat += 1) {
      for (let dLng = -reach; dLng <= reach; dLng += 1) {
        for (const vertex of grid.get(vertexCellKey(cellLat + dLat, cellLng + dLng)) ?? []) {
          const edge = edgeOf[vertex];
          if (!this.allows(edge, limits)) {
            continue;
          }
          const vLat = this.coords[vertex * 2];
          const vLng = this.coords[vertex * 2 + 1];
          const distanceM = haversineM(lat, lng, vLat, vLng);
          if (distanceM <= maxDistM && (!best || distanceM < best.distanceM)) {
            best = { vertex, edge, lat: vLat, lng: vLng, distanceM };
          }
        }
      }
    }
    return best;
  }

  /**
   * The best path between two points on ways, as route segments of one grade each, or null when
   * they are not connected within the limits. The path may enter and leave edges midway.
   */
  routeBetween(
    from: PointOnWay,
    to: PointOnWay,
    limits: WalkLimits,
    cost: RouteCost = 'distance',
  ): RouteSegment[] | null {
    const weight = (edge: number) => (cost === 'graded' ? GRADE_COST[this.edgeSac[edge]] : 1);
    const fromAlong = this.alongEdge(from.edge, from.vertex);
    const toAlong = this.alongEdge(to.edge, to.vertex);
    const fromWeight = weight(from.edge);
    const toWeight = weight(to.edge);

    // Staying on one edge is a candidate too; the search below may find a shorter way round.
    let best = from.edge === to.edge ? Math.abs(toAlong - fromAlong) * fromWeight : Infinity;
    let bestEnd = -1;

    if (!this.dist || !this.via) {
      this.dist = new Float64Array(this.nodeCount).fill(Infinity);
      this.via = new Int32Array(this.nodeCount).fill(-1);
    }
    const dist = this.dist;
    const via = this.via;
    for (const node of this.touched) {
      dist[node] = Infinity;
      via[node] = -1;
    }
    const touched: number[] = [];
    this.touched = touched;
    const heap = new MinHeap();
    const start = (node: number, key: number) => {
      if (key < dist[node]) {
        if (dist[node] === Infinity) {
          touched.push(node);
        }
        dist[node] = key;
        heap.push(node, key);
      }
    };
    start(this.edgeA[from.edge], fromAlong * fromWeight);
    start(this.edgeB[from.edge], (this.edgeLen[from.edge] - fromAlong) * fromWeight);
    const endA = this.edgeA[to.edge];
    const endB = this.edgeB[to.edge];
    const restA = toAlong * toWeight;
    const restB = (this.edgeLen[to.edge] - toAlong) * toWeight;

    while (heap.size > 0) {
      const { node, key } = heap.pop();
      if (key > dist[node]) {
        continue;
      }
      if (key >= best) {
        break;
      }
      if (node === endA && key + restA < best) {
        best = key + restA;
        bestEnd = node;
      }
      if (node === endB && key + restB < best) {
        best = key + restB;
        bestEnd = node;
      }
      for (let i = this.adjStart[node]; i < this.adjStart[node + 1]; i += 1) {
        const edge = this.adjEdge[i];
        if (!this.allows(edge, limits)) {
          continue;
        }
        const next = this.edgeA[edge] === node ? this.edgeB[edge] : this.edgeA[edge];
        const nextDist = key + this.edgeLen[edge] * weight(edge);
        if (nextDist < dist[next]) {
          if (dist[next] === Infinity) {
            touched.push(next);
          }
          dist[next] = nextDist;
          via[next] = edge;
          heap.push(next, nextDist);
        }
      }
    }

    if (!Number.isFinite(best)) {
      return null;
    }
    const pieces: Array<{ code: number; points: [number, number][] }> = [];
    if (bestEnd === -1) {
      pieces.push({ code: this.edgeSac[from.edge], points: this.vertexRun(from.vertex, to.vertex) });
    } else {
      const steps: PathStep[] = [];
      let node = bestEnd;
      while (via[node] !== -1) {
        const edge = via[node];
        const forward = this.edgeB[edge] === node;
        steps.push({ edge, forward });
        node = forward ? this.edgeA[edge] : this.edgeB[edge];
      }
      steps.reverse();
      // `node` is now where the search started: one end of the start edge.
      const startVertex = node === this.edgeA[from.edge] ? this.edgeFrom[from.edge] : this.edgeTo[from.edge];
      pieces.push({ code: this.edgeSac[from.edge], points: this.vertexRun(from.vertex, startVertex) });
      for (const step of steps) {
        const points: [number, number][] = [];
        this.forEachEdgePoint(step, (lat, lng) => pushPoint(points, lat, lng));
        pieces.push({ code: this.edgeSac[step.edge], points });
      }
      const endVertex = bestEnd === endA ? this.edgeFrom[to.edge] : this.edgeTo[to.edge];
      pieces.push({ code: this.edgeSac[to.edge], points: this.vertexRun(endVertex, to.vertex) });
    }

    const segments: RouteSegment[] = [];
    for (const piece of pieces) {
      if (piece.points.length < 2) {
        continue;
      }
      const sacScale = sacName(piece.code);
      let segment = segments.at(-1);
      if (!segment || segment.sacScale !== sacScale) {
        const startPoint = segment?.geometry.at(-1);
        segment = { geometry: startPoint ? [startPoint] : [], sacScale };
        segments.push(segment);
      }
      for (const [lat, lng] of piece.points) {
        pushPoint(segment.geometry, lat, lng);
      }
    }
    if (segments.length === 0) {
      segments.push({ geometry: [[from.lat, from.lng]], sacScale: sacName(this.edgeSac[from.edge]) });
    }
    return segments;
  }

  /** Metres along `edge` from its A end to `vertex`. */
  private alongEdge(edge: number, vertex: number): number {
    let length = 0;
    for (let v = this.edgeFrom[edge] + 1; v <= vertex; v += 1) {
      length += haversineM(
        this.coords[(v - 1) * 2],
        this.coords[(v - 1) * 2 + 1],
        this.coords[v * 2],
        this.coords[v * 2 + 1],
      );
    }
    return length;
  }

  /** The vertices from `a` to `b` of one edge (either direction), as points. */
  private vertexRun(a: number, b: number): [number, number][] {
    const points: [number, number][] = [];
    const step = a <= b ? 1 : -1;
    for (let v = a; v !== b + step; v += step) {
      pushPoint(points, this.coords[v * 2], this.coords[v * 2 + 1]);
    }
    return points;
  }

  private getVertexIndex(): { edgeOf: Int32Array; grid: Map<number, number[]> } {
    if (!this.vertexEdge || !this.vertexGrid) {
      const edgeOf = new Int32Array(this.coords.length / 2).fill(-1);
      for (let edge = 0; edge < this.edgeCount; edge += 1) {
        for (let v = this.edgeFrom[edge]; v <= this.edgeTo[edge]; v += 1) {
          edgeOf[v] = edge;
        }
      }
      const grid = new Map<number, number[]>();
      for (let v = 0; v < edgeOf.length; v += 1) {
        if (edgeOf[v] === -1) {
          continue;
        }
        const key = vertexCellKey(
          Math.floor(this.coords[v * 2] / VERTEX_CELL_DEG),
          Math.floor(this.coords[v * 2 + 1] / VERTEX_CELL_DEG),
        );
        const bucket = grid.get(key);
        if (bucket) {
          bucket.push(v);
        } else {
          grid.set(key, [v]);
        }
      }
      this.vertexEdge = edgeOf;
      this.vertexGrid = grid;
    }
    return { edgeOf: this.vertexEdge, grid: this.vertexGrid };
  }

  private allows(edge: number, limits: WalkLimits): boolean {
    const code = this.edgeSac[edge];
    if (code === ROAD_CODE) {
      return limits.allowRoads === true;
    }
    return code === 0 ? limits.allowUnrated : code <= limits.maxSac;
  }

  private forEachEdgePoint(step: PathStep, visit: (lat: number, lng: number) => void): void {
    const from = this.edgeFrom[step.edge];
    const to = this.edgeTo[step.edge];
    if (step.forward) {
      for (let v = from; v <= to; v += 1) {
        visit(this.coords[v * 2], this.coords[v * 2 + 1]);
      }
    } else {
      for (let v = to; v >= from; v -= 1) {
        visit(this.coords[v * 2], this.coords[v * 2 + 1]);
      }
    }
  }

  private getNodeGrid(): Map<string, number[]> {
    if (!this.nodeGrid) {
      this.nodeGrid = new Map();
      for (let node = 0; node < this.nodeCount; node += 1) {
        const key = `${Math.floor(this.nodeLat(node) / NODE_CELL_DEG)},${Math.floor(this.nodeLng(node) / NODE_CELL_DEG)}`;
        const bucket = this.nodeGrid.get(key);
        if (bucket) {
          bucket.push(node);
        } else {
          this.nodeGrid.set(key, [node]);
        }
      }
    }
    return this.nodeGrid;
  }
}

/** Builds the graph of `ways`, snapping each of `huts` to its nearest way vertex. */
export function buildHutGraph(ways: WayInput[], huts: SnapInput[]): HutGraph {
  let vertexCount = 0;
  for (const way of ways) {
    vertexCount += way.coordinates.length;
  }

  // Flatten all vertices; count how many times each coordinate occurs.
  const coords = new Float64Array(vertexCount * 2);
  const keys = new Float64Array(vertexCount);
  const wayStart = new Int32Array(ways.length + 1);
  const occurrences = new Map<number, number>();
  /** 1 for the vertices of roads: huts snap to trails only. */
  const onRoad = new Uint8Array(vertexCount);
  let v = 0;
  ways.forEach((way, index) => {
    wayStart[index] = v;
    const last = way.coordinates.length - 1;
    way.coordinates.forEach(([lng, lat], i) => {
      coords[v * 2] = lat;
      coords[v * 2 + 1] = lng;
      const key = coordKey(lat, lng);
      keys[v] = key;
      // Way endpoints always become nodes.
      occurrences.set(key, (occurrences.get(key) ?? 0) + (i === 0 || i === last ? 2 : 1));
      onRoad[v] = way.road ? 1 : 0;
      v += 1;
    });
  });
  wayStart[ways.length] = v;

  // Snap huts to their nearest vertex; that vertex becomes a node.
  const hutGrid = new Map<string, number[]>();
  huts.forEach((hut, index) => {
    const key = `${Math.floor(hut.lat / SNAP_CELL_DEG)},${Math.floor(hut.lng / SNAP_CELL_DEG)}`;
    const bucket = hutGrid.get(key);
    if (bucket) {
      bucket.push(index);
    } else {
      hutGrid.set(key, [index]);
    }
  });
  const bestVertex = new Int32Array(huts.length).fill(-1);
  const bestDist = new Float64Array(huts.length).fill(HUT_SNAP_RADIUS_M);
  if (huts.length > 0) {
    for (let vertex = 0; vertex < vertexCount; vertex += 1) {
      if (onRoad[vertex]) {
        continue;
      }
      const lat = coords[vertex * 2];
      const lng = coords[vertex * 2 + 1];
      const cellLat = Math.floor(lat / SNAP_CELL_DEG);
      const cellLng = Math.floor(lng / SNAP_CELL_DEG);
      for (let dLat = -1; dLat <= 1; dLat += 1) {
        for (let dLng = -1; dLng <= 1; dLng += 1) {
          for (const hutIndex of hutGrid.get(`${cellLat + dLat},${cellLng + dLng}`) ?? []) {
            const hut = huts[hutIndex];
            const distance = haversineM(hut.lat, hut.lng, lat, lng);
            if (distance <= bestDist[hutIndex]) {
              bestDist[hutIndex] = distance;
              bestVertex[hutIndex] = vertex;
            }
          }
        }
      }
    }
  }
  for (const vertex of bestVertex) {
    if (vertex !== -1) {
      occurrences.set(keys[vertex], 2);
    }
  }

  // Nodes: shared coordinates, endpoints and snap vertices. Edges: way stretches between nodes.
  const nodeOfKey = new Map<number, number>();
  const nodeVertex: number[] = [];
  const nodeFor = (vertex: number): number => {
    const key = keys[vertex];
    let node = nodeOfKey.get(key);
    if (node === undefined) {
      node = nodeVertex.length;
      nodeOfKey.set(key, node);
      nodeVertex.push(vertex);
    }
    return node;
  };

  const edgeA: number[] = [];
  const edgeB: number[] = [];
  const edgeLen: number[] = [];
  const edgeSac: number[] = [];
  const edgeFrom: number[] = [];
  const edgeTo: number[] = [];

  ways.forEach((way, index) => {
    const start = wayStart[index];
    const end = wayStart[index + 1] - 1;
    if (end <= start) {
      return;
    }
    const sac = way.road ? ROAD_CODE : sacCode(way.sacScale);
    let fromVertex = start;
    let length = 0;
    for (let vertex = start + 1; vertex <= end; vertex += 1) {
      length += haversineM(
        coords[(vertex - 1) * 2],
        coords[(vertex - 1) * 2 + 1],
        coords[vertex * 2],
        coords[vertex * 2 + 1],
      );
      if (vertex !== end && (occurrences.get(keys[vertex]) ?? 0) < 2) {
        continue;
      }
      const a = nodeFor(fromVertex);
      const b = nodeFor(vertex);
      if (a !== b && length > 0) {
        edgeA.push(a);
        edgeB.push(b);
        edgeLen.push(length);
        edgeSac.push(sac);
        edgeFrom.push(fromVertex);
        edgeTo.push(vertex);
      }
      fromVertex = vertex;
      length = 0;
    }
  });

  // Adjacency in CSR form.
  const nodeCount = nodeVertex.length;
  const adjStart = new Int32Array(nodeCount + 1);
  for (let edge = 0; edge < edgeA.length; edge += 1) {
    adjStart[edgeA[edge] + 1] += 1;
    adjStart[edgeB[edge] + 1] += 1;
  }
  for (let node = 0; node < nodeCount; node += 1) {
    adjStart[node + 1] += adjStart[node];
  }
  const fill = adjStart.slice(0, nodeCount);
  const adjEdge = new Int32Array(edgeA.length * 2);
  for (let edge = 0; edge < edgeA.length; edge += 1) {
    adjEdge[fill[edgeA[edge]]++] = edge;
    adjEdge[fill[edgeB[edge]]++] = edge;
  }

  const snaps = new Map<string, Snap>();
  huts.forEach((hut, index) => {
    const vertex = bestVertex[index];
    if (vertex !== -1) {
      snaps.set(hut.id, { node: nodeOfKey.get(keys[vertex])!, distanceM: bestDist[index] });
    }
  });

  return new HutGraph(
    coords,
    Int32Array.from(nodeVertex),
    Int32Array.from(edgeA),
    Int32Array.from(edgeB),
    Float64Array.from(edgeLen),
    Uint8Array.from(edgeSac),
    Int32Array.from(edgeFrom),
    Int32Array.from(edgeTo),
    adjStart,
    adjEdge,
    snaps,
  );
}

function vertexCellKey(cellLat: number, cellLng: number): number {
  return cellLat * 100000 + cellLng;
}

/** Integer key of a coordinate at 1e-5° (the precision fetch-trails stores). */
function coordKey(lat: number, lng: number): number {
  return Math.round((lat + 90) * 1e5) * 1e8 + Math.round((lng + 180) * 1e5);
}

function pushPoint(points: [number, number][], lat: number, lng: number): void {
  const last = points.at(-1);
  if (!last || last[0] !== lat || last[1] !== lng) {
    points.push([lat, lng]);
  }
}

export function haversineM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLng = (lng2 - lng1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

class MinHeap {
  private nodes: number[] = [];
  private keys: number[] = [];

  get size(): number {
    return this.nodes.length;
  }

  push(node: number, key: number): void {
    this.nodes.push(node);
    this.keys.push(key);
    let index = this.nodes.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.keys[parent] <= this.keys[index]) {
        break;
      }
      this.swap(index, parent);
      index = parent;
    }
  }

  pop(): { node: number; key: number } {
    const top = { node: this.nodes[0], key: this.keys[0] };
    const lastNode = this.nodes.pop()!;
    const lastKey = this.keys.pop()!;
    if (this.nodes.length > 0) {
      this.nodes[0] = lastNode;
      this.keys[0] = lastKey;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < this.nodes.length && this.keys[left] < this.keys[smallest]) smallest = left;
        if (right < this.nodes.length && this.keys[right] < this.keys[smallest]) smallest = right;
        if (smallest === index) break;
        this.swap(index, smallest);
        index = smallest;
      }
    }
    return top;
  }

  private swap(i: number, j: number): void {
    [this.nodes[i], this.nodes[j]] = [this.nodes[j], this.nodes[i]];
    [this.keys[i], this.keys[j]] = [this.keys[j], this.keys[i]];
  }
}
