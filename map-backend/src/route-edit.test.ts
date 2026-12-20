import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyWaypointOps,
  isRouteOp,
  rebuildRoute,
  renderWaypoints,
  splitIntoHops,
  type HikeRouter,
  type RouteOp,
} from './route-edit.js';
import type { RouteSegment, SavedRoute, Waypoint } from './types.js';

const op = (fields: Partial<RouteOp> & Pick<RouteOp, 'op'>): RouteOp => ({
  id: null,
  afterId: null,
  lat: null,
  lng: null,
  link: null,
  overnight: null,
  ref: null,
  ...fields,
});

const LAT = 47;
/** A point on the test line, `lng` hundredths east. */
const at = (lng: number): [number, number] => [LAT, 10 + lng / 100];

/** a — b — c along one latitude; a→b on a T2 trail, b→c on a road. */
function sample(): SavedRoute {
  const waypoints: Waypoint[] = [
    { id: 'a', lat: at(0)[0], lng: at(0)[1] },
    { id: 'b', lat: at(2)[0], lng: at(2)[1], overnight: true },
    { id: 'c', lat: at(4)[0], lng: at(4)[1] },
  ];
  const segments: RouteSegment[] = [
    { geometry: [at(0)], sacScale: 'unknown' },
    { geometry: [at(0), at(1), at(2)], sacScale: 'T2' },
    { geometry: [at(2), at(3), at(4)], sacScale: 'road' },
  ];
  return {
    id: 'r',
    name: 'Test',
    waypoints,
    segments,
    geometry: [at(0), at(1), at(2), at(3), at(4)],
    createdAt: '2026-01-01T00:00:00.000Z',
    marks: { hike: false, photo: false, text: false },
  };
}

/** Routes in a straight line with grade T3, so rerouted hops are easy to tell apart. */
const lineRouter = (calls: unknown[][]) => (points: unknown[]): HikeRouter => {
  calls.push(points);
  return {
    snap: (lat, lng) => [lat, lng],
    path: (from, to) => [{ geometry: [from, to], sacScale: 'T3' }],
  };
};

function ok(result: ReturnType<typeof applyWaypointOps>): Waypoint[] {
  assert.equal(result.ok, true, result.ok ? '' : result.error);
  return (result as { waypoints: Waypoint[] }).waypoints;
}

test('isRouteOp checks the shape', () => {
  assert.equal(isRouteOp({ op: 'insert', afterId: 'a', lat: 47, lng: 10, link: 'transit' }), true);
  assert.equal(isRouteOp({ op: 'insert', lat: 'x' }), false);
  assert.equal(isRouteOp({ op: 'insert', link: 'boat' }), false);
  assert.equal(isRouteOp({ op: 'move' }), false);
});

test('insert, update and delete waypoints, with refs', () => {
  const waypoints = ok(
    applyWaypointOps(sample().waypoints, [
      op({ op: 'insert', afterId: 'a', lat: 47.1, lng: 10.1, link: 'transit', ref: 'station' }),
      op({ op: 'update', id: 'station', overnight: true }),
      op({ op: 'delete', id: 'b' }),
      op({ op: 'update', id: 'c', link: 'transit' }),
    ]),
  );
  assert.deepEqual(
    waypoints.map((w) => [w.lat, w.link ?? 'hike', Boolean(w.overnight)]),
    [
      [47, 'hike', false],
      [47.1, 'transit', true],
      [47, 'transit', false],
    ],
  );
});

test('keeps the first and last waypoint clean and refuses bad edits', () => {
  const waypoints = ok(
    applyWaypointOps(sample().waypoints, [op({ op: 'insert', afterId: 'start', lat: 46, lng: 9, link: 'transit', overnight: true })]),
  );
  assert.equal(waypoints[0].link, undefined);
  assert.equal(waypoints[0].overnight, undefined);

  const unknown = applyWaypointOps(sample().waypoints, [op({ op: 'delete', id: 'zz' })]);
  assert.equal(unknown.ok, false);
  const tooFew = applyWaypointOps(sample().waypoints, [op({ op: 'delete', id: 'a' }), op({ op: 'delete', id: 'b' })]);
  assert.equal(tooFew.ok, false);
  const halfPosition = applyWaypointOps(sample().waypoints, [op({ op: 'update', id: 'a', lat: 47 })]);
  assert.equal(halfPosition.ok, false);
});

test('splits the geometry at the waypoints', () => {
  const hops = splitIntoHops(sample());
  assert.deepEqual(
    hops.map((hop) => hop?.map((segment) => [segment.sacScale, segment.geometry.length])),
    [[['T2', 3]], [['road', 3]]],
  );
});

test('a stretch by train keeps the unchanged hops and reroutes the new one', () => {
  const route = sample();
  // Ride from a to a station halfway to b, then walk on to b.
  const waypoints = ok(
    applyWaypointOps(route.waypoints, [
      op({ op: 'insert', afterId: 'a', lat: at(1)[0], lng: at(1)[1], link: 'transit' }),
    ]),
  );
  const calls: unknown[][] = [];
  const rebuilt = rebuildRoute(route, waypoints, lineRouter(calls));

  assert.equal(calls.length, 1);
  assert.deepEqual(
    rebuilt.hops.map((hop) => [hop.to, hop.rerouted, hop.transit]),
    [
      [2, true, true],
      [3, true, false],
      [4, false, false],
    ],
  );
  assert.deepEqual(
    rebuilt.segments.map((segment) => [segment.sacScale, Boolean(segment.transit)]),
    [
      ['unknown', true],
      ['T3', false],
      ['road', false],
    ],
  );
  assert.deepEqual(rebuilt.geometry, [at(0), at(1), at(2), at(3), at(4)]);
  assert.equal(rebuilt.waypoints[2].overnight, true);
});

test('an overnight change alone reroutes nothing', () => {
  const route = sample();
  const waypoints = ok(applyWaypointOps(route.waypoints, [op({ op: 'update', id: 'b', overnight: false })]));
  const calls: unknown[][] = [];
  const rebuilt = rebuildRoute(route, waypoints, lineRouter(calls));
  assert.equal(calls.length, 0);
  assert.deepEqual(rebuilt.geometry, route.geometry);
  assert.deepEqual(
    rebuilt.segments.map((segment) => segment.sacScale),
    ['T2', 'road'],
  );
});

test('a hop without a trail connection becomes a straight line', () => {
  const route = sample();
  const waypoints = ok(applyWaypointOps(route.waypoints, [op({ op: 'update', id: 'c', lat: 47.01, lng: 10.04 })]));
  const rebuilt = rebuildRoute(route, waypoints, () => ({ snap: () => null, path: () => null }));
  assert.equal(rebuilt.hops[1].straight, true);
  assert.equal(rebuilt.segments.at(-1)?.sacScale, 'unknown');
});

test('renders waypoints with how they are reached and where they are', () => {
  const text = renderWaypoints(sample(), (_lat, lng) => (lng === 10.02 ? 'Hut (hut, 10 m)' : null));
  const lines = text.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^1\. \[a\] .* · start$/);
  assert.match(lines[1], /reached on foot, 1\.5 km \(T2 1\.5 km\) · overnight stop .* · at Hut/);
  assert.match(lines[2], /· end$/);
});
