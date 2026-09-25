import { Injectable, signal } from '@angular/core';
import { RoutePathResult, RouteSegment, RouteSegmentScale, WaypointLink } from '../models/route.model';

export interface GraphLineFeature {
  geometry: {
    coordinates: [number, number][];
  };
  sacScale?: RouteSegmentScale;
}

const COORD_PRECISION = 5;
const GRID_CELL_SIZE = 0.01;
const SNAP_RADIUS_METERS = 75;
const BUILD_CHUNK_SIZE = 5000;

interface GraphNode {
  id: number;
  lat: number;
  lng: number;
}

interface GraphEdge {
  to: number;
  weight: number;
  geometry: [number, number][];
  sacScale: RouteSegmentScale;
}

interface MinHeapItem {
  nodeId: number;
  distance: number;
}

@Injectable({ providedIn: 'root' })
export class TrailGraphService {
  readonly ready = signal(false);
  readonly building = signal(false);
  readonly extending = signal(false);

  private nodes: GraphNode[] = [];
  private adjacency = new Map<number, GraphEdge[]>();
  private grid = new Map<string, number[]>();
  private nodeKeyToId = new Map<string, number>();

  build(features: GraphLineFeature[]): void {
    if (this.building()) {
      return;
    }

    this.ready.set(false);
    this.building.set(true);
    this.resetGraph();

    let featureIndex = 0;

    const processChunk = (): void => {
      const end = Math.min(featureIndex + BUILD_CHUNK_SIZE, features.length);

      for (; featureIndex < end; featureIndex += 1) {
        this.addFeatureEdges(features[featureIndex]);
      }

      if (featureIndex < features.length) {
        requestAnimationFrame(processChunk);
        return;
      }

      this.building.set(false);
      this.ready.set(true);
    };

    requestAnimationFrame(processChunk);
  }

  extend(features: GraphLineFeature[]): Promise<void> {
    if (!this.ready() || features.length === 0) {
      return Promise.resolve();
    }

    if (this.extending()) {
      return Promise.resolve();
    }

    this.extending.set(true);

    return new Promise((resolve) => {
      let featureIndex = 0;

      const processChunk = (): void => {
        const end = Math.min(featureIndex + BUILD_CHUNK_SIZE, features.length);

        for (; featureIndex < end; featureIndex += 1) {
          this.addFeatureEdges(features[featureIndex]);
        }

        if (featureIndex < features.length) {
          requestAnimationFrame(processChunk);
          return;
        }

        this.extending.set(false);
        resolve();
      };

      requestAnimationFrame(processChunk);
    });
  }

  snap(lat: number, lng: number): { lat: number; lng: number; nodeId: number } | null {
    if (!this.ready()) {
      return null;
    }

    const nearest = this.findNearestNode(lat, lng);
    if (!nearest || nearest.distanceMeters > SNAP_RADIUS_METERS) {
      return null;
    }

    const node = this.nodes[nearest.nodeId];
    return { lat: node.lat, lng: node.lng, nodeId: nearest.nodeId };
  }

  findPath(fromNodeId: number, toNodeId: number): RoutePathResult {
    if (!this.ready() || fromNodeId === toNodeId) {
      const node = this.nodes[fromNodeId];
      if (!node) {
        return { geometry: [], segments: [], found: false };
      }
      const point: [number, number] = [node.lat, node.lng];
      return {
        geometry: [point],
        segments: [{ geometry: [point], sacScale: 'unknown' }],
        found: true,
      };
    }

    const previous = new Map<number, { from: number; edge: GraphEdge }>();
    const distances = new Map<number, number>();
    const heap: MinHeapItem[] = [{ nodeId: fromNodeId, distance: 0 }];
    distances.set(fromNodeId, 0);

    while (heap.length > 0) {
      const current = this.popHeap(heap);
      if (!current) {
        break;
      }

      if (current.distance > (distances.get(current.nodeId) ?? Infinity)) {
        continue;
      }

      if (current.nodeId === toNodeId) {
        break;
      }

      const edges = this.adjacency.get(current.nodeId) ?? [];
      for (const edge of edges) {
        const nextDistance = current.distance + edge.weight;
        const known = distances.get(edge.to);

        if (known != null && nextDistance >= known) {
          continue;
        }

        distances.set(edge.to, nextDistance);
        previous.set(edge.to, { from: current.nodeId, edge });
        this.pushHeap(heap, { nodeId: edge.to, distance: nextDistance });
      }
    }

    if (!previous.has(toNodeId) && fromNodeId !== toNodeId) {
      return { geometry: [], segments: [], found: false };
    }

    const segments = this.reconstructPath(fromNodeId, toNodeId, previous);
    return {
      geometry: flattenSegments(segments),
      segments,
      found: true,
    };
  }

  routeThroughWaypoints(
    waypoints: { lat: number; lng: number; nodeId?: number; link?: WaypointLink }[],
  ): RoutePathResult {
    if (waypoints.length === 0) {
      return { geometry: [], segments: [], found: true };
    }

    if (waypoints.length === 1) {
      const point: [number, number] = [waypoints[0].lat, waypoints[0].lng];
      return {
        geometry: [point],
        segments: [{ geometry: [point], sacScale: 'unknown' }],
        found: true,
      };
    }

    const segments: RouteSegment[] = [
      { geometry: [[waypoints[0].lat, waypoints[0].lng]], sacScale: 'unknown' },
    ];
    let usedDirectConnect = false;

    for (let index = 1; index < waypoints.length; index += 1) {
      const from = waypoints[index - 1];
      const to = waypoints[index];

      if (to.link === 'transit') {
        appendSegments(segments, [transitSegment(from.lat, from.lng, to.lat, to.lng)]);
        continue;
      }

      const fromNodeId = from.nodeId ?? this.snap(from.lat, from.lng)?.nodeId;
      const toNodeId = to.nodeId ?? this.snap(to.lat, to.lng)?.nodeId;

      if (fromNodeId == null || toNodeId == null) {
        appendSegments(segments, [directSegment(from.lat, from.lng, to.lat, to.lng)]);
        usedDirectConnect = true;
        continue;
      }

      const segment = this.findPath(fromNodeId, toNodeId);
      if (!segment.found) {
        const start = this.nodes[fromNodeId] ?? { lat: from.lat, lng: from.lng };
        const end = this.nodes[toNodeId] ?? { lat: to.lat, lng: to.lng };
        appendSegments(segments, [directSegment(start.lat, start.lng, end.lat, end.lng)]);
        usedDirectConnect = true;
        continue;
      }

      appendSegments(segments, segment.segments);
    }

    return {
      geometry: flattenSegments(segments),
      segments,
      found: true,
      usedDirectConnect,
    };
  }

  private resetGraph(): void {
    this.nodes = [];
    this.adjacency = new Map();
    this.grid = new Map();
    this.nodeKeyToId = new Map();
  }

  private addFeatureEdges(feature: GraphLineFeature): void {
    const coordinates = feature.geometry?.coordinates;
    if (!coordinates || coordinates.length < 2) {
      return;
    }

    const sacScale = feature.sacScale ?? 'unknown';
    let previousNodeId: number | null = null;

    for (const [lng, lat] of coordinates) {
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        continue;
      }

      const nodeId = this.getOrCreateNode(lat, lng);

      if (previousNodeId != null && previousNodeId !== nodeId) {
        const previous = this.nodes[previousNodeId];
        const current = this.nodes[nodeId];
        const weight = haversineMeters(previous.lat, previous.lng, current.lat, current.lng);

        if (weight > 0) {
          this.addEdge(previousNodeId, nodeId, weight, [
            [previous.lat, previous.lng],
            [current.lat, current.lng],
          ], sacScale);
          this.addEdge(nodeId, previousNodeId, weight, [
            [current.lat, current.lng],
            [previous.lat, previous.lng],
          ], sacScale);
        }
      }

      previousNodeId = nodeId;
    }
  }

  private getOrCreateNode(lat: number, lng: number): number {
    const key = nodeKey(lat, lng);
    const existing = this.nodeKeyToId.get(key);
    if (existing != null) {
      return existing;
    }

    const id = this.nodes.length;
    this.nodes.push({ id, lat, lng });
    this.nodeKeyToId.set(key, id);
    this.addNodeToGrid(id, lat, lng);
    this.adjacency.set(id, []);
    return id;
  }

  private addEdge(
    from: number,
    to: number,
    weight: number,
    geometry: [number, number][],
    sacScale: RouteSegmentScale,
  ): void {
    const edges = this.adjacency.get(from);
    if (!edges) {
      return;
    }

    const duplicate = edges.find((edge) => edge.to === to && Math.abs(edge.weight - weight) < 0.01);
    if (duplicate) {
      return;
    }

    edges.push({ to, weight, geometry, sacScale });
  }

  private addNodeToGrid(nodeId: number, lat: number, lng: number): void {
    const key = gridKey(lat, lng);
    const bucket = this.grid.get(key);
    if (bucket) {
      bucket.push(nodeId);
      return;
    }
    this.grid.set(key, [nodeId]);
  }

  private findNearestNode(
    lat: number,
    lng: number,
  ): { nodeId: number; distanceMeters: number } | null {
    const centerLat = Math.floor(lat / GRID_CELL_SIZE);
    const centerLng = Math.floor(lng / GRID_CELL_SIZE);

    let best: { nodeId: number; distanceMeters: number } | null = null;

    for (let latOffset = -1; latOffset <= 1; latOffset += 1) {
      for (let lngOffset = -1; lngOffset <= 1; lngOffset += 1) {
        const bucket = this.grid.get(`${centerLat + latOffset},${centerLng + lngOffset}`);
        if (!bucket) {
          continue;
        }

        for (const nodeId of bucket) {
          const node = this.nodes[nodeId];
          const distanceMeters = haversineMeters(lat, lng, node.lat, node.lng);
          if (!best || distanceMeters < best.distanceMeters) {
            best = { nodeId, distanceMeters };
          }
        }
      }
    }

    return best;
  }

  private reconstructPath(
    fromNodeId: number,
    toNodeId: number,
    previous: Map<number, { from: number; edge: GraphEdge }>,
  ): RouteSegment[] {
    const edgeSegments: GraphEdge[] = [];
    let current = toNodeId;

    while (current !== fromNodeId) {
      const step = previous.get(current);
      if (!step) {
        break;
      }
      edgeSegments.push(step.edge);
      current = step.from;
    }

    edgeSegments.reverse();

    const segments: RouteSegment[] = edgeSegments.map((edge) => ({
      geometry: edge.geometry,
      sacScale: edge.sacScale,
    }));

    if (segments.length === 0) {
      const start = this.nodes[fromNodeId];
      const end = this.nodes[toNodeId];
      return [
        {
          geometry: [
            [start.lat, start.lng],
            [end.lat, end.lng],
          ],
          sacScale: 'unknown',
        },
      ];
    }

    return mergeAdjacentSegments(segments);
  }

  private pushHeap(heap: MinHeapItem[], item: MinHeapItem): void {
    heap.push(item);
    this.bubbleUp(heap, heap.length - 1);
  }

  private popHeap(heap: MinHeapItem[]): MinHeapItem | undefined {
    if (heap.length === 0) {
      return undefined;
    }

    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0 && last) {
      heap[0] = last;
      this.bubbleDown(heap, 0);
    }
    return top;
  }

  private bubbleUp(heap: MinHeapItem[], index: number): void {
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (heap[parent].distance <= heap[index].distance) {
        break;
      }
      [heap[parent], heap[index]] = [heap[index], heap[parent]];
      index = parent;
    }
  }

  private bubbleDown(heap: MinHeapItem[], index: number): void {
    while (true) {
      const left = index * 2 + 1;
      const right = left + 1;
      let smallest = index;

      if (left < heap.length && heap[left].distance < heap[smallest].distance) {
        smallest = left;
      }
      if (right < heap.length && heap[right].distance < heap[smallest].distance) {
        smallest = right;
      }
      if (smallest === index) {
        break;
      }
      [heap[index], heap[smallest]] = [heap[smallest], heap[index]];
      index = smallest;
    }
  }
}

function directSegment(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
): RouteSegment {
  return {
    geometry: [
      [fromLat, fromLng],
      [toLat, toLng],
    ],
    sacScale: 'unknown',
  };
}

function transitSegment(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
): RouteSegment {
  return {
    geometry: [
      [fromLat, fromLng],
      [toLat, toLng],
    ],
    sacScale: 'unknown',
    transit: true,
  };
}

function sameSegmentKind(left: RouteSegment, right: RouteSegment): boolean {
  return left.sacScale === right.sacScale && Boolean(left.transit) === Boolean(right.transit);
}

function flattenSegments(segments: RouteSegment[]): [number, number][] {
  const geometry: [number, number][] = [];

  for (const segment of segments) {
    for (const point of segment.geometry) {
      const last = geometry.at(-1);
      if (last && last[0] === point[0] && last[1] === point[1]) {
        continue;
      }
      geometry.push(point);
    }
  }

  return geometry;
}

function appendSegments(target: RouteSegment[], next: RouteSegment[]): void {
  for (const segment of next) {
    const last = target.at(-1);
    if (last && sameSegmentKind(last, segment)) {
      last.geometry = mergeSegmentGeometry(last.geometry, segment.geometry);
      continue;
    }
    target.push({
      geometry: [...segment.geometry],
      sacScale: segment.sacScale,
      ...(segment.transit ? { transit: true } : {}),
    });
  }
}

function mergeAdjacentSegments(segments: RouteSegment[]): RouteSegment[] {
  const merged: RouteSegment[] = [];

  for (const segment of segments) {
    const last = merged.at(-1);
    if (last && sameSegmentKind(last, segment)) {
      last.geometry = mergeSegmentGeometry(last.geometry, segment.geometry);
      continue;
    }
    merged.push({
      geometry: [...segment.geometry],
      sacScale: segment.sacScale,
      ...(segment.transit ? { transit: true } : {}),
    });
  }

  return merged;
}

function mergeSegmentGeometry(
  left: [number, number][],
  right: [number, number][],
): [number, number][] {
  const geometry = [...left];
  for (const point of right) {
    const last = geometry.at(-1);
    if (last && last[0] === point[0] && last[1] === point[1]) {
      continue;
    }
    geometry.push(point);
  }
  return geometry;
}

function nodeKey(lat: number, lng: number): string {
  return `${lat.toFixed(COORD_PRECISION)},${lng.toFixed(COORD_PRECISION)}`;
}

function gridKey(lat: number, lng: number): string {
  return `${Math.floor(lat / GRID_CELL_SIZE)},${Math.floor(lng / GRID_CELL_SIZE)}`;
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const earthRadius = 6371000;
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  return earthRadius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function toRadians(value: number): number {
  return (value * Math.PI) / 180;
}
