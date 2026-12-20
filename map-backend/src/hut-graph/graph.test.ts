import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SacScale } from '../types.js';
import { buildHutGraph, type WalkLimits, type WayInput } from './graph.js';

const LAT = 47;
const ALL: WalkLimits = { maxSac: 6, allowUnrated: true, allowRoads: true };
const NO_ROADS: WalkLimits = { maxSac: 6, allowUnrated: true };

function round5(value: number): number {
  return Math.round(value * 1e5) / 1e5;
}

/** A straight way along `lat` from lng `from` to lng `to`, a vertex every 0.001°. */
function east(from: number, to: number, options: { sacScale?: SacScale; road?: boolean; lat?: number } = {}): WayInput {
  const lat = options.lat ?? LAT;
  const coordinates: [number, number][] = [];
  const n = Math.round(Math.abs(to - from) / 0.001);
  for (let i = 0; i <= n; i += 1) {
    coordinates.push([round5(from + ((to - from) * i) / n), lat]);
  }
  return { coordinates, sacScale: options.sacScale, road: options.road };
}

/** A north–south way at `lng` from lat `from` to lat `to`. */
function north(lng: number, from: number, to: number, options: { sacScale?: SacScale; road?: boolean } = {}): WayInput {
  const coordinates: [number, number][] = [];
  const n = Math.round(Math.abs(to - from) / 0.001);
  for (let i = 0; i <= n; i += 1) {
    coordinates.push([lng, round5(from + ((to - from) * i) / n)]);
  }
  return { coordinates, sacScale: options.sacScale, road: options.road };
}

test('locate finds the nearest vertex in the middle of an edge', () => {
  const graph = buildHutGraph([east(10, 10.02, { sacScale: 'T2' })], []);
  const point = graph.locate(LAT + 0.0003, 10.0052, 75, ALL);
  assert.ok(point);
  assert.equal(point.lat, LAT);
  assert.equal(point.lng, 10.005);
  assert.equal(graph.locate(LAT + 0.01, 10.005, 75, ALL), null);
});

test('routeBetween runs from mid-edge to mid-edge, on one edge and across junctions', () => {
  // An L: east along LAT, then north from 10.02.
  const graph = buildHutGraph([east(10, 10.02, { sacScale: 'T2' }), north(10.02, LAT, LAT + 0.02, { sacScale: 'T3' })], []);
  const a = graph.locate(LAT, 10.004, 10, ALL)!;
  const b = graph.locate(LAT, 10.012, 10, ALL)!;
  const same = graph.routeBetween(a, b, ALL)!;
  assert.deepEqual(same.map((s) => s.sacScale), ['T2']);
  assert.deepEqual(same[0].geometry[0], [LAT, 10.004]);
  assert.deepEqual(same[0].geometry.at(-1), [LAT, 10.012]);
  assert.equal(same[0].geometry.length, 9);

  const c = graph.locate(LAT + 0.01, 10.02, 10, ALL)!;
  const turn = graph.routeBetween(a, c, ALL)!;
  assert.deepEqual(turn.map((s) => s.sacScale), ['T2', 'T3']);
  assert.deepEqual(turn[0].geometry[0], [LAT, 10.004]);
  assert.deepEqual(turn[0].geometry.at(-1), [LAT, 10.02]);
  assert.deepEqual(turn[1].geometry[0], [LAT, 10.02]);
  assert.deepEqual(turn[1].geometry.at(-1), [LAT + 0.01, 10.02]);
});

test('roads route only when allowed and come back as road segments', () => {
  // Two trail stubs joined only by a road.
  const graph = buildHutGraph(
    [east(10, 10.01, { sacScale: 'T1' }), east(10.01, 10.02, { road: true }), east(10.02, 10.03, { sacScale: 'T1' })],
    [],
  );
  const a = graph.locate(LAT, 10.005, 10, ALL)!;
  const b = graph.locate(LAT, 10.025, 10, ALL)!;
  assert.deepEqual(
    graph.routeBetween(a, b, ALL)!.map((s) => s.sacScale),
    ['T1', 'road', 'T1'],
  );
  assert.equal(graph.routeBetween(a, b, NO_ROADS), null);
  // A point on the road is not found when roads are not allowed.
  assert.equal(graph.locate(LAT, 10.015, 10, NO_ROADS)?.lng === 10.015, false);
});

test('a shorter way round beats staying on a long edge', () => {
  // One long U-shaped way whose two ends are joined by a short connector.
  const u: WayInput = {
    coordinates: [
      ...north(10, LAT, LAT + 0.02).coordinates,
      ...east(10, 10.002, { lat: LAT + 0.02 }).coordinates.slice(1),
      ...north(10.002, LAT + 0.02, LAT).coordinates.slice(1),
    ],
  };
  const graph = buildHutGraph([u, east(10, 10.002)], []);
  const a = graph.locate(LAT + 0.001, 10, 10, ALL)!;
  const b = graph.locate(LAT + 0.001, 10.002, 10, ALL)!;
  const path = graph.routeBetween(a, b, ALL)!;
  const points = path.flatMap((s) => s.geometry);
  assert.ok(points.length < 10, `took the long way: ${points.length} points`);
});

test('huts snap to trails, never to roads', () => {
  const graph = buildHutGraph(
    [east(10, 10.01, { road: true }), east(10, 10.01, { sacScale: 'T2', lat: LAT + 0.002 })],
    [{ id: 'hut', lat: LAT + 0.0002, lng: 10.005 }],
  );
  const snap = graph.snaps.get('hut')!;
  assert.equal(graph.nodeLat(snap.node), LAT + 0.002);
});
