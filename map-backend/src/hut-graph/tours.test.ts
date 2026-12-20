import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SacScale } from '../types.js';
import { buildHutGraph, sacCode, type WayInput } from './graph.js';
import { NearIndex } from './near-index.js';
import type { HutInfo, Region, TrailheadInfo } from './region.js';
import { climbFromProfile, planTours, stagesFrom, walkingHours, type ElevationLookup } from './tours.js';

const LAT = 47;
/** ~758 m east–west at 47° N. */
const STEP = 0.01;

/** A straight way along latitude `lat` from lng `from` to lng `to`, a vertex every 0.002°. */
function way(from: number, to: number, sacScale?: SacScale, lat = LAT): WayInput {
  const coordinates: [number, number][] = [];
  const n = Math.round(Math.abs(to - from) / 0.002);
  for (let i = 0; i <= n; i += 1) {
    coordinates.push([round5(from + ((to - from) * i) / n), lat]);
  }
  return { coordinates, sacScale };
}

/** A north–south way at lng `lng` from lat `from` to lat `to`. */
function north(lng: number, from: number, to: number, sacScale?: SacScale): WayInput {
  const coordinates: [number, number][] = [];
  const n = Math.round(Math.abs(to - from) / 0.002);
  for (let i = 0; i <= n; i += 1) {
    coordinates.push([lng, round5(from + ((to - from) * i) / n)]);
  }
  return { coordinates, sacScale };
}

function round5(value: number): number {
  return Math.round(value * 1e5) / 1e5;
}

function hut(id: string, lng: number, lat = LAT, hutType: HutInfo['hutType'] = 'alpine_hut'): HutInfo {
  return { id, name: id, lat, lng, hutType };
}

function trailhead(id: string, lng: number, lat = LAT, kind: TrailheadInfo['kind'] = 'transit'): TrailheadInfo {
  return { id, name: id, lat, lng, kind };
}

function region(ways: WayInput[], huts: HutInfo[], trailheads: TrailheadInfo[] = []): Region {
  return {
    bbox: { west: 10, south: 46, east: 12, north: 48 },
    roads: false,
    graph: buildHutGraph(ways, [...huts, ...trailheads]),
    huts: new Map(huts.map((h) => [h.id, h])),
    trailheads: new Map(trailheads.map((t) => [t.id, t])),
  };
}

const flat: ElevationLookup = async (points) => points.map(() => 1500);
const limits = (maxSac: SacScale, allowUnrated = true) => ({ maxSac: sacCode(maxSac), allowUnrated });
const stageOptions = (maxSac: SacScale, allowUnrated = true, maxKm = 20) => ({
  limits: limits(maxSac, allowUnrated),
  maxKm,
  minKm: 0,
  includeWilderness: false,
  requireOperator: false,
});

test('huts snap to a vertex in the middle of a way and split it', () => {
  // One way from 11.00 to 11.10; huts at 11.02 and 11.08, slightly off the line.
  const r = region([way(11.0, 11.1, 'T1')], [hut('a', 11.02, LAT + 0.0005), hut('b', 11.08, LAT - 0.0005)]);
  const stages = stagesFrom(r, 'a', stageOptions('T1'));
  assert.equal(stages.length, 1);
  assert.equal(stages[0].to, 'b');
  assert.ok(Math.abs(stages[0].stats.lengthM - 6 * 758) < 30, `length ${stages[0].stats.lengthM}`);
  assert.ok(stages[0].accessM > 100 && stages[0].accessM < 120);
});

test('a harder edge blocks the short way and the search takes the easy detour', () => {
  // Direct: a(11.00) — T3 — b(11.04). Detour: up 0.01° north, across T1, back down.
  const ways = [
    way(11.0, 11.04, 'T3'),
    north(11.0, LAT, LAT + 0.01, 'T1'),
    way(11.0, 11.04, 'T1', LAT + 0.01),
    north(11.04, LAT + 0.01, LAT, 'T1'),
  ];
  const r = region(ways, [hut('a', 11.0), hut('b', 11.04)]);

  const hard = stagesFrom(r, 'a', stageOptions('T3'));
  assert.equal(hard[0].stats.maxSac, 3);
  assert.ok(hard[0].stats.lengthM < 3100);

  const easy = stagesFrom(r, 'a', stageOptions('T2'));
  assert.equal(easy[0].stats.maxSac, 1);
  assert.ok(easy[0].stats.lengthM > 5000, `detour length ${easy[0].stats.lengthM}`);
});

test('unrated ways are used only when allowed', () => {
  const r = region([way(11.0, 11.02, 'T1'), way(11.02, 11.04)], [hut('a', 11.0), hut('b', 11.04)]);
  assert.equal(stagesFrom(r, 'a', stageOptions('T6', false)).length, 0);
  const stages = stagesFrom(r, 'a', stageOptions('T2', true));
  assert.equal(stages.length, 1);
  assert.ok(Math.abs(stages[0].stats.unratedM - 2 * 758) < 20);
  assert.equal(stages[0].stats.maxSac, 1);
});

test('stages respect the distance limit and skip wilderness huts unless asked', () => {
  const huts = [hut('a', 11.0), hut('b', 11.04), hut('w', 11.08, LAT, 'wilderness_hut'), hut('c', 11.2)];
  const r = region([way(11.0, 11.2, 'T2')], huts);
  const stages = stagesFrom(r, 'a', stageOptions('T2', true, 10));
  assert.deepEqual(stages.map((s) => s.to), ['b']);
  const withBivouacs = stagesFrom(r, 'a', { ...stageOptions('T2', true, 10), includeWilderness: true });
  assert.deepEqual(withBivouacs.map((s) => s.to), ['b', 'w']);
});

test('stages skip huts without an operator when one is required', () => {
  const huts: HutInfo[] = [hut('a', 11.0), hut('b', 11.02), { ...hut('c', 11.04), operator: 'DAV' }];
  const r = region([way(11.0, 11.04, 'T1')], huts);
  assert.deepEqual(stagesFrom(r, 'a', stageOptions('T2')).map((s) => s.to), ['b', 'c']);
  const operated = stagesFrom(r, 'a', { ...stageOptions('T2'), requireOperator: true });
  assert.deepEqual(operated.map((s) => s.to), ['c']);
});

test('a loop tour returns to its start without revisiting huts', async () => {
  // A square of T1 ways with a hut at each corner (~0.75–1.1 km sides).
  const ways = [
    way(11.0, 11.01, 'T1'),
    north(11.01, LAT, LAT + 0.01, 'T1'),
    way(11.01, 11.0, 'T1', LAT + 0.01),
    north(11.0, LAT + 0.01, LAT, 'T1'),
  ];
  const huts = [hut('a', 11.0), hut('b', 11.01), hut('c', 11.01, LAT + 0.01), hut('d', 11.0, LAT + 0.01)];
  const r = region(ways, huts);
  const result = await planTours(
    r,
    { ...stageOptions('T2', true, 1.5), days: 4, startHutId: 'a', loop: true, trailheads: false, maxUnratedShare: 1, maxDailyAscentM: 1000, limit: 5 },
    flat,
  );
  assert.ok(result.tours.length >= 1);
  for (const tour of result.tours) {
    assert.equal(tour.stopIds[0], 'a');
    assert.equal(tour.stopIds.at(-1), 'a');
    assert.equal(new Set(tour.stopIds.slice(0, -1)).size, 4);
    for (const stage of tour.stages) {
      assert.ok(stage.stats.lengthM <= 1500);
    }
  }
});

test('tours with a day over the ascent limit are rejected', async () => {
  const ways = [way(11.0, 11.08, 'T1')];
  const huts = [hut('a', 11.0), hut('b', 11.04), hut('c', 11.08)];
  const r = region(ways, huts);
  // Climbs 1 m per 1e-5° eastwards: a→b is +400 m, b→c another +400 m.
  const ramp: ElevationLookup = async (points) => points.map((p) => 1000 + (p.lng - 11) * 1e5 * 0.1);
  const options = { ...stageOptions('T2', true, 4), days: 2, startHutId: 'a', loop: false, trailheads: false, maxUnratedShare: 1, limit: 5 };

  const ok = await planTours(r, { ...options, maxDailyAscentM: 450 }, ramp);
  assert.deepEqual(ok.tours.map((t) => t.stopIds), [['a', 'b', 'c']]);
  assert.ok(Math.abs(ok.tours[0].climbs[0]!.ascentM - 400) < 10);

  const steep = await planTours(r, { ...options, maxDailyAscentM: 300 }, ramp);
  assert.equal(steep.tours.length, 0);
  assert.equal(steep.tooSteep, 1);
});

test('climb ignores DEM noise below the threshold', () => {
  assert.deepEqual(climbFromProfile([1000, 1003, 999, 1002, 1000]), { ascentM: 0, descentM: 0 });
  assert.deepEqual(climbFromProfile([1000, 1100, null, 1050, 1200]), { ascentM: 250, descentM: 50 });
});

test('walking time follows the DAV/SAC rule', () => {
  // 12 km = 3 h horizontal; 600 m up = 2 h vertical → 3 + 2/2 = 4 h.
  assert.equal(walkingHours(12, 600, 0), 4);
  // 4 km = 1 h; 900 m up + 500 m down = 4 h → 4 + 1/2.
  assert.equal(walkingHours(4, 900, 500), 4.5);
});

test('tours are still returned, unchecked, when the elevation lookup fails', async () => {
  const r = region([way(11.0, 11.08, 'T1')], [hut('a', 11.0), hut('b', 11.04), hut('c', 11.08)]);
  const failing: ElevationLookup = async () => {
    throw new Error('Open-Meteo elevation failed (429)');
  };
  const result = await planTours(
    r,
    { ...stageOptions('T2', true, 4), days: 2, startHutId: 'a', loop: false, trailheads: false, maxUnratedShare: 1, maxDailyAscentM: 500, limit: 5 },
    failing,
  );
  assert.deepEqual(result.tours.map((t) => t.stopIds), [['a', 'b', 'c']]);
  assert.deepEqual(result.tours[0].climbs, [null, null]);
  assert.match(result.elevationError ?? '', /429/);
});

test('tours prefer huts with an operator over equally easy ones without', async () => {
  // From a, two equally easy branches: b–c without operators (shorter), d–e with operators.
  const ways = [way(11.0, 11.06, 'T1'), north(11.0, LAT, LAT + 0.06, 'T1')];
  const huts: HutInfo[] = [
    { ...hut('a', 11.0), operator: 'DAV' },
    hut('b', 11.02),
    hut('c', 11.04),
    { ...hut('d', 11.0, LAT + 0.025), operator: 'ÖAV' },
    { ...hut('e', 11.0, LAT + 0.05), operator: 'ÖAV' },
  ];
  const result = await planTours(
    region(ways, huts),
    { ...stageOptions('T2', true, 3), days: 2, startHutId: 'a', loop: false, trailheads: false, maxUnratedShare: 1, maxDailyAscentM: 1000, limit: 1 },
    flat,
  );
  assert.deepEqual(result.tours[0].stopIds, ['a', 'd', 'e']);
});

test('tours do not walk a section back and forth', async () => {
  // A valley trail a(11.00) — c(11.08) with a side trail north from 11.04 up to hut b.
  // a → b → c walks the side trail up and back down again.
  const longSpur = [way(11.0, 11.08, 'T1'), north(11.04, LAT, LAT + 0.02, 'T1')];
  const options = { ...stageOptions('T2', true, 10), days: 2, startHutId: 'a', loop: false, trailheads: false, maxUnratedShare: 1, maxDailyAscentM: 1000, limit: 5 };
  const huts = (spurLat: number) => [hut('a', 11.0), hut('b', 11.04, spurLat), hut('c', 11.08)];

  const rejected = await planTours(region(longSpur, huts(LAT + 0.02)), options, flat);
  assert.deepEqual(rejected.tours, [], 'a 2.2 km side trail walked twice');

  // A hut 450 m up a short spur is fine: arriving and leaving on its access path is unavoidable.
  const shortSpur = [way(11.0, 11.08, 'T1'), north(11.04, LAT, LAT + 0.004, 'T1')];
  const accepted = await planTours(region(shortSpur, huts(LAT + 0.004)), options, flat);
  assert.deepEqual(accepted.tours.map((t) => t.stopIds), [['a', 'b', 'c']]);
  assert.ok(Math.abs(accepted.tours[0].sharedM - 445) < 20, `shared ${accepted.tours[0].sharedM}`);
});

test('tours from a trailhead walk in on day 1 and out on the last day', async () => {
  // p(11.00) — a(11.02) — b(11.06) — q(11.08): a bus stop at each end of the valley trail.
  const r = region(
    [way(11.0, 11.08, 'T1')],
    [hut('a', 11.02), hut('b', 11.06)],
    [trailhead('p', 11.0), trailhead('q', 11.08, LAT, 'parking')],
  );
  const result = await planTours(
    r,
    { ...stageOptions('T2', true, 10), days: 3, loop: false, trailheads: true, maxUnratedShare: 1, maxDailyAscentM: 1000, limit: 5 },
    flat,
  );
  assert.deepEqual(result.tours.map((t) => t.stopIds), [['p', 'a', 'b', 'q']]);
  const kms = result.tours[0].stages.map((stage) => Math.round(stage.stats.lengthM / 100) / 10);
  assert.deepEqual(kms, [1.5, 3, 1.5]);
  assert.equal(result.tours[0].sharedM, 0);
});

test('huts without a trailhead in reach cannot start or end a tour from a trailhead', async () => {
  const r = region([way(11.0, 11.08, 'T1')], [hut('a', 11.02), hut('b', 11.06)], [trailhead('p', 11.0)]);
  const options = { ...stageOptions('T2', true, 2), days: 3, loop: false, trailheads: true, maxUnratedShare: 1, maxDailyAscentM: 1000, limit: 5 };
  // From b the only trailhead p is 4.5 km away, over the 2 km daily limit.
  assert.deepEqual((await planTours(r, options, flat)).tours, []);
});

test('3-day tours keep every day over the minimum; 4-day tours may start and end shorter', async () => {
  // p(11.00) — a(11.03) — b(11.07) — c(11.11) — q(11.14): walks in and out of ~2.3 km,
  // hut-to-hut days of ~3 km.
  const r = region(
    [way(11.0, 11.14, 'T1')],
    [hut('a', 11.03), hut('b', 11.07), hut('c', 11.11)],
    [trailhead('p', 11.0), trailhead('q', 11.14)],
  );
  const options = { ...stageOptions('T2', true, 6), minKm: 2.5, loop: false, trailheads: true, maxUnratedShare: 1, maxDailyAscentM: 1000, limit: 5 };

  const fourDays = await planTours(r, { ...options, days: 4 }, flat);
  assert.deepEqual(fourDays.tours.map((t) => t.stopIds), [['p', 'a', 'b', 'c', 'q']]);

  // In three days the 2.3 km walks in and out are too short, and the longer ones too long.
  const threeDays = await planTours(r, { ...options, days: 3 }, flat);
  assert.deepEqual(threeDays.tours, []);
});

test('stages take a somewhat longer marked trail over an unrated shortcut', () => {
  // Direct unrated track a(11.00) — b(11.04), ~3 km; a T2 trail via 0.005° north, ~3.1 km.
  const ways = [
    way(11.0, 11.04),
    north(11.0, LAT, LAT + 0.005, 'T2'),
    way(11.0, 11.04, 'T2', LAT + 0.005),
    north(11.04, LAT + 0.005, LAT, 'T2'),
  ];
  const [stage] = stagesFrom(region(ways, [hut('a', 11.0), hut('b', 11.04)]), 'a', stageOptions('T2'));
  assert.equal(stage.stats.unratedM, 0);
  assert.ok(stage.stats.lengthM > 3500, `length ${stage.stats.lengthM}`);
});

test('tours prefer T2 trails over T1, and reject mostly unrated ones', async () => {
  // From a: east along T1 to b, c; north along T2 to d, e; west along unrated to f, g.
  const ways = [way(11.0, 11.06, 'T1'), north(11.0, LAT, LAT + 0.06, 'T2'), way(11.0, 10.94)];
  const huts = [
    hut('a', 11.0), hut('b', 11.02), hut('c', 11.04),
    hut('d', 11.0, LAT + 0.02), hut('e', 11.0, LAT + 0.04),
    hut('f', 10.98), hut('g', 10.96),
  ];
  const options = { ...stageOptions('T3', true, 2.5), days: 2, startHutId: 'a', loop: false, trailheads: false, maxDailyAscentM: 1000, limit: 5 };
  const result = await planTours(region(ways, huts), { ...options, maxUnratedShare: 0.25 }, flat);
  assert.deepEqual(result.tours.map((t) => t.stopIds), [['a', 'd', 'e'], ['a', 'b', 'c']]);
});

test('tours near routes already saved rank below fresh ones of the same quality', async () => {
  // From a, two equal T2 branches: east to b, c and north to d, e. A saved route runs east.
  const ways = [way(11.0, 11.06, 'T2'), north(11.0, LAT, LAT + 0.08, 'T2')];
  const huts = [hut('a', 11.0), hut('b', 11.02), hut('c', 11.04), hut('d', 11.0, LAT + 0.02), hut('e', 11.0, LAT + 0.04)];
  const options = { ...stageOptions('T2', true, 2.5), days: 2, startHutId: 'a', loop: false, trailheads: false, maxUnratedShare: 1, maxDailyAscentM: 1000, limit: 1 };
  const saved = new NearIndex([[[LAT, 11.0], [LAT, 11.06]]], 1000);

  const fresh = await planTours(region(ways, huts), { ...options, nearSaved: saved }, flat);
  assert.deepEqual(fresh.tours[0].stopIds, ['a', 'd', 'e']);
  assert.ok(fresh.tours[0].nearSavedShare < 0.3, `near share ${fresh.tours[0].nearSavedShare}`);

  const savedNorth = new NearIndex([[[LAT, 11.0], [LAT + 0.08, 11.0]]], 1000);
  const other = await planTours(region(ways, huts), { ...options, nearSaved: savedNorth }, flat);
  assert.deepEqual(other.tours[0].stopIds, ['a', 'b', 'c']);
});
