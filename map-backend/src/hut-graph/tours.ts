import type { BBox } from '../types.js';
import {
  MAX_GRADE_COST,
  sacCode,
  sacName,
  type PathStats,
  type PathStep,
  type WalkLimits,
} from './graph.js';
import type { NearIndex } from './near-index.js';
import type { HutInfo, Region } from './region.js';

export type ElevationLookup = (
  points: ReadonlyArray<{ lat: number; lng: number }>,
) => Promise<(number | null)[]>;

export interface StageOptions {
  limits: WalkLimits;
  maxKm: number;
  minKm: number;
  /** Also stop at wilderness huts (unstaffed bivouacs). */
  includeWilderness: boolean;
  /** Only stop at huts with an operator, skipping Almen and other huts without one. */
  requireOperator: boolean;
}

export interface Stage {
  from: string;
  to: string;
  steps: PathStep[];
  stats: PathStats;
  /** Off-trail metres between the huts and the trail vertices they snapped to. */
  accessM: number;
}

export interface Climb {
  ascentM: number;
  descentM: number;
  /** Walking time by the DAV/SAC rule. */
  hours: number;
  /** False when some elevations were missing. */
  complete: boolean;
}

export interface TourOptions extends StageOptions {
  /**
   * Number of walking days. With `trailheads`, day 1 walks in from a trailhead and the last day
   * out to one, so the tour has `days - 1` huts; without, every day is a hut-to-hut stage.
   */
  days: number;
  /** The first hut. */
  startHutId?: string;
  /** First huts are taken from here when no start hut is given. */
  area?: BBox;
  /** End where the tour started: at the start trailhead, or at the start hut without trailheads. */
  loop: boolean;
  /** Start and end at a public transport stop or public parking place. */
  trailheads: boolean;
  /** Most of the tour's length on unrated ways (0–1); no single day may exceed MAX_DAY_UNRATED_SHARE. */
  maxUnratedShare: number;
  /** Routes already saved: tours that run near them score worse, so the user gets new areas. */
  nearSaved?: NearIndex;
  maxDailyAscentM: number;
  limit: number;
}

export interface Tour {
  /** Stops in walking order: huts, with a trailhead first and last when the tour uses them. */
  stopIds: string[];
  /** One per day; the first and last walk in from and out to the trailheads when there are any. */
  stages: Stage[];
  /** Null for every stage when the elevation lookup failed and the ascent was not checked. */
  climbs: Array<Climb | null>;
  /** Metres of trail the tour walks more than once (a short shared hut access path, at most). */
  sharedM: number;
  /** Share of the tour's length within NEAR_SAVED_RADIUS_M of a route already saved (0–1). */
  nearSavedShare: number;
}

export interface TourResult {
  tours: Tour[];
  /** Tours that met the distance and grade limits. */
  candidates: number;
  /** Candidates rejected because a day climbs more than maxDailyAscentM. */
  tooSteep: number;
  /** Candidates left unchecked because the elevation lookup budget ran out. */
  unchecked: number;
  /** True when the search stopped early on its own limits. */
  searchCapped: boolean;
  /** Set when the elevation lookup failed: the later tours are ranked but not checked for ascent. */
  elevationError?: string;
}

/** Elevation sample spacing along a stage. */
const SAMPLE_SPACING_M = 200;
/** Changes smaller than this between samples are DEM noise, not climbing. */
const CLIMB_THRESHOLD_M = 5;
/** Neighbours per hut tried when extending a tour. */
const BRANCHING = 10;
const MAX_EXPANSIONS = 200_000;
const MAX_CANDIDATES = 20_000;
/** Distinct stages whose elevation profile one tour search may look up. */
const CLIMB_BUDGET = 80;
/**
 * Score penalty, in grade steps, for a tour whose huts all lack an operator (scaled by the share
 * that do). Huts without one are often alpine pastures (Almen) that take no overnight guests.
 * At 1.2 a T2 tour between operated huts beats a T1 tour between Almen, but not the reverse a
 * grade up.
 */
const NO_OPERATOR_PENALTY = 1.2;
/**
 * Most trail a tour may walk twice, in metres. Some is unavoidable: arriving at a hut on a spur
 * path and leaving on it again. More than this is a section walked back and forth.
 */
export const MAX_SHARED_M = 800;
/** Score penalty, in grade steps, per km walked twice. */
const SHARED_PENALTY_PER_KM = 1;
/**
 * Score penalty, in score points, per share of the tour on each grade (index 0 = unrated,
 * 1–6 = T1–T6): T2 is best, then T1, then T3, and unrated ways (forest roads, tracks) worst.
 * An all-T1 tour scores 0.5 worse than an all-T2 one; 20 % unrated costs 0.6.
 */
const GRADE_SHARE_PENALTY: readonly number[] = [3, 0.5, 0, 1, 2, 3, 3];
/** How close, in metres, a tour may come to a saved route before it counts as near it. */
export const NEAR_SAVED_RADIUS_M = 1000;
/**
 * Score penalty for a tour entirely near saved routes (scaled by the share that is). A tour
 * that repeats a saved one loses to a fresh tour of the same quality, but not to a much worse one.
 */
const NEAR_SAVED_PENALTY = 1.5;
const NEAR_SAMPLE_SPACING_M = 250;
/** Most of one day on unrated ways, even when the whole tour stays under maxUnratedShare. */
export const MAX_DAY_UNRATED_SHARE = 0.5;
/** From this many days on, the first and last day may be shorter than the daily minimum. */
export const SHORT_ENDS_FROM_DAYS = 4;
/** Shortest first or last day when those may be short, so a day is not a stroll next door. */
const SHORT_END_DAY_MIN_KM = 2;
/** Nearest trailheads tried at each end of a tour. */
const TRAILHEAD_CHOICES = 6;

interface RegionMemo {
  stages: Map<string, Stage[]>;
  trailheadLegs: Map<string, Stage[]>;
  /** Trailhead id per graph node; a transit stop wins over parking on the same node. */
  trailheadsByNode: Map<number, string> | null;
  climbs: Map<string, Climb>;
  /** Stage lists reordered for the tour search: huts with an operator first. */
  branchOrder: WeakMap<Stage[], Stage[]>;
}

const memos = new WeakMap<Region, RegionMemo>();

function memoFor(region: Region): RegionMemo {
  let memo = memos.get(region);
  if (!memo) {
    memo = {
      stages: new Map(),
      trailheadLegs: new Map(),
      trailheadsByNode: null,
      climbs: new Map(),
      branchOrder: new WeakMap(),
    };
    memos.set(region, memo);
  }
  return memo;
}

function stageOptionsKey(options: StageOptions): string {
  const { limits } = options;
  return `${limits.maxSac}|${limits.allowUnrated}|${options.maxKm}|${options.minKm}|${options.includeWilderness}|${options.requireOperator}`;
}

/** True when OSM names an operator, e.g. an Alpine Club section: a staffed hut, not an Alm. */
export function hasOperator(hut: HutInfo | undefined): boolean {
  return Boolean(hut?.operator?.trim());
}

export function isUsableHut(
  hut: HutInfo,
  options: Pick<StageOptions, 'includeWilderness' | 'requireOperator'>,
): boolean {
  return (
    (options.includeWilderness || hut.hutType !== 'wilderness_hut') &&
    (!options.requireOperator || hasOperator(hut))
  );
}

/**
 * Stages from one hut to every other hut reachable within the limits, shortest first.
 * A stage may pass other huts on the way. Huts on the same trail vertex count once.
 */
export function stagesFrom(region: Region, hutId: string, options: StageOptions): Stage[] {
  const memo = memoFor(region);
  const key = `${hutId}|${stageOptionsKey(options)}`;
  const cached = memo.stages.get(key);
  if (cached) {
    return cached;
  }

  const start = region.graph.snaps.get(hutId);
  if (!start) {
    memo.stages.set(key, []);
    return [];
  }

  const hutsByNode = new Map<number, string>();
  for (const [id, snap] of region.graph.snaps) {
    const hut = region.huts.get(id);
    if (!hut || id === hutId || snap.node === start.node || !isUsableHut(hut, options)) {
      continue;
    }
    const existing = hutsByNode.get(snap.node);
    // Prefer the entry with an elevation (OSM often has a hut both as node and as building).
    if (!existing || (region.huts.get(existing)?.ele == null && hut.ele != null)) {
      hutsByNode.set(snap.node, id);
    }
  }

  const tree = region.graph.shortestTree(start.node, options.limits, options.maxKm * 1000 * MAX_GRADE_COST);
  const stages: Stage[] = [];
  for (const node of tree.reached) {
    const to = hutsByNode.get(node);
    if (!to) {
      continue;
    }
    const steps = region.graph.pathFromTree(tree, node)!;
    const stats = region.graph.stats(steps);
    if (stats.lengthM < options.minKm * 1000 || stats.lengthM > options.maxKm * 1000) {
      continue;
    }
    stages.push({
      from: hutId,
      to,
      steps,
      stats,
      accessM: start.distanceM + region.graph.snaps.get(to)!.distanceM,
    });
  }
  stages.sort((a, b) => a.stats.lengthM - b.stats.lengthM);

  memo.stages.set(key, stages);
  return stages;
}

/**
 * Walks from a hut to the trailheads (public transport stops, public parking) reachable within
 * the grade and distance limits, shortest first. `reverseStage` turns one into a walk in.
 */
export function trailheadLegs(region: Region, hutId: string, options: StageOptions): Stage[] {
  const memo = memoFor(region);
  const key = `${hutId}|${options.limits.maxSac}|${options.limits.allowUnrated}|${options.maxKm}`;
  const cached = memo.trailheadLegs.get(key);
  if (cached) {
    return cached;
  }

  const start = region.graph.snaps.get(hutId);
  if (!start || region.trailheads.size === 0) {
    memo.trailheadLegs.set(key, []);
    return [];
  }

  if (!memo.trailheadsByNode) {
    memo.trailheadsByNode = new Map();
    for (const trailhead of region.trailheads.values()) {
      const snap = region.graph.snaps.get(trailhead.id);
      if (!snap) {
        continue;
      }
      const existing = memo.trailheadsByNode.get(snap.node);
      if (!existing || (trailhead.kind === 'transit' && region.trailheads.get(existing)?.kind !== 'transit')) {
        memo.trailheadsByNode.set(snap.node, trailhead.id);
      }
    }
  }

  const tree = region.graph.shortestTree(start.node, options.limits, options.maxKm * 1000 * MAX_GRADE_COST);
  const legs: Stage[] = [];
  for (const node of tree.reached) {
    const to = memo.trailheadsByNode.get(node);
    if (!to) {
      continue;
    }
    const steps = region.graph.pathFromTree(tree, node)!;
    const stats = region.graph.stats(steps);
    if (stats.lengthM > options.maxKm * 1000) {
      continue;
    }
    legs.push({
      from: hutId,
      to,
      steps,
      stats,
      accessM: start.distanceM + region.graph.snaps.get(to)!.distanceM,
    });
  }
  legs.sort((a, b) => a.stats.lengthM - b.stats.lengthM);

  memo.trailheadLegs.set(key, legs);
  return legs;
}

/** The same path walked the other way. */
export function reverseStage(stage: Stage): Stage {
  return {
    from: stage.to,
    to: stage.from,
    steps: stage.steps.map((step) => ({ edge: step.edge, forward: !step.forward })).reverse(),
    stats: stage.stats,
    accessM: stage.accessM,
  };
}

/** Ascent, descent and walking time of a stage, from elevations sampled along it. */
export async function climbOf(
  region: Region,
  stage: Stage,
  lookup: ElevationLookup,
): Promise<Climb> {
  const memo = memoFor(region);
  const key = `${stage.from}>${stage.to}|${stage.steps.map((step) => step.edge).join(',')}`;
  const cached = memo.climbs.get(key);
  if (cached) {
    return cached;
  }

  const samples = region.graph.samplePoints(stage.steps, SAMPLE_SPACING_M);
  const elevations = await lookup(samples);
  const { ascentM, descentM } = climbFromProfile(elevations);
  const climb: Climb = {
    ascentM,
    descentM,
    hours: walkingHours(stage.stats.lengthM / 1000, ascentM, descentM),
    complete: elevations.every((value) => value != null),
  };
  memo.climbs.set(key, climb);
  return climb;
}

/** Total ascent and descent, ignoring changes under the noise threshold. */
export function climbFromProfile(elevations: ReadonlyArray<number | null>): {
  ascentM: number;
  descentM: number;
} {
  let ascentM = 0;
  let descentM = 0;
  let reference: number | null = null;
  for (const elevation of elevations) {
    if (elevation == null) {
      continue;
    }
    if (reference == null) {
      reference = elevation;
      continue;
    }
    const change = elevation - reference;
    if (change >= CLIMB_THRESHOLD_M) {
      ascentM += change;
      reference = elevation;
    } else if (change <= -CLIMB_THRESHOLD_M) {
      descentM -= change;
      reference = elevation;
    }
  }
  return { ascentM: Math.round(ascentM), descentM: Math.round(descentM) };
}

/**
 * DAV/SAC walking time: 4 km/h on the flat, 300 m/h up, 500 m/h down; the larger of the
 * horizontal and vertical times plus half the smaller.
 */
export function walkingHours(km: number, ascentM: number, descentM: number): number {
  const horizontal = km / 4;
  const vertical = ascentM / 300 + descentM / 500;
  return Math.max(horizontal, vertical) + Math.min(horizontal, vertical) / 2;
}

/**
 * Multi-day hut tours within the limits. Tours are first found on distance, grade and repeated
 * trail alone, ranked (easiest grade, least unrated, evenest days first), then checked for daily
 * ascent in that order until `limit` tours pass. No tour walks more than MAX_SHARED_M of trail
 * twice.
 */
export async function planTours(
  region: Region,
  options: TourOptions,
  lookup: ElevationLookup,
): Promise<TourResult> {
  const hutStageCount = options.trailheads ? options.days - 2 : options.days;
  if (hutStageCount < 0) {
    throw new Error('A tour from a trailhead needs at least 2 days (in to a hut, out the next day).');
  }
  // `options.minKm` holds for every day, except that tours of SHORT_ENDS_FROM_DAYS days or more
  // may have a shorter first and last day.
  const shortEnds = options.days >= SHORT_ENDS_FROM_DAYS;
  const endMinKm = shortEnds ? Math.min(options.minKm, SHORT_END_DAY_MIN_KM) : options.minKm;
  const minKmOfDay = (day: number) => (day === 0 || day === options.days - 1 ? endMinKm : options.minKm);
  const dayOptions = (day: number): StageOptions =>
    minKmOfDay(day) === options.minKm ? options : { ...options, minKm: minKmOfDay(day) };
  const dayIsMarked = (stage: Stage) => stage.stats.unratedM <= MAX_DAY_UNRATED_SHARE * stage.stats.lengthM;
  const endLegs = (hutId: string): Stage[] =>
    trailheadLegs(region, hutId, options).filter(
      (leg) => leg.stats.lengthM >= endMinKm * 1000 && dayIsMarked(leg),
    );
  const tourIsMarked = (stages: Stage[]): boolean => {
    let unrated = 0;
    let length = 0;
    for (const stage of stages) {
      unrated += stage.stats.unratedM;
      length += stage.stats.lengthM;
    }
    return unrated <= options.maxUnratedShare * length;
  };
  const reachesTrailhead = (hutId: string) => endLegs(hutId).length > 0;

  const starts = (
    options.startHutId
      ? [options.startHutId]
      : [...region.huts.values()]
          .filter(
            (hut) =>
              region.graph.snaps.has(hut.id) &&
              isUsableHut(hut, options) &&
              (!options.area || inBox(hut, options.area)),
          )
          .map((hut) => hut.id)
  ).filter((id) => !options.trailheads || reachesTrailhead(id));

  const candidates: Array<{
    stopIds: string[];
    stages: Stage[];
    sharedM: number;
    nearSavedShare: number;
    score: number;
  }> = [];
  const memo = memoFor(region);

  /** Metres of each stage near a saved route, keyed by its two ends (the same both ways). */
  const nearMetres = new Map<string, number>();
  /** Share of the tour's length within the near radius of a route already saved. */
  const nearSaved = (stages: Stage[]): number => {
    const index = options.nearSaved;
    if (!index || index.isEmpty) {
      return 0;
    }
    let near = 0;
    let length = 0;
    for (const stage of stages) {
      const key = [stage.from, stage.to].sort().join('|');
      let metres = nearMetres.get(key);
      if (metres === undefined) {
        const samples = region.graph.samplePoints(stage.steps, NEAR_SAMPLE_SPACING_M);
        const hits = samples.filter((point) => index.isNear(point.lat, point.lng)).length;
        metres = samples.length > 0 ? (stage.stats.lengthM * hits) / samples.length : 0;
        nearMetres.set(key, metres);
      }
      near += metres;
      length += stage.stats.lengthM;
    }
    return length > 0 ? near / length : 0;
  };

  /** How many of the current partial tour's stages use each edge (backtracked as it goes). */
  const edgeUse = new Uint8Array(region.graph.edgeCount);
  const sharedWith = (stage: Stage): number => {
    let metres = 0;
    for (const { edge } of stage.steps) {
      if (edgeUse[edge] > 0) {
        metres += region.graph.edgeLength(edge);
      }
    }
    return metres;
  };
  const use = (stage: Stage, delta: 1 | -1): void => {
    for (const { edge } of stage.steps) {
      edgeUse[edge] += delta;
    }
  };

  /** Adds the walk in and out to a finished chain of huts, choosing the shortest pair that fits. */
  const finishAtTrailheads = (hutIds: string[], stages: Stage[], sharedM: number): void => {
    const ins = endLegs(hutIds[0]).slice(0, TRAILHEAD_CHOICES).map(reverseStage);
    const outs = endLegs(hutIds.at(-1)!).slice(0, TRAILHEAD_CHOICES);
    let best: { walkIn: Stage; walkOut: Stage; sharedM: number; cost: number } | null = null;
    for (const walkIn of ins) {
      const inShared = sharedWith(walkIn);
      if (sharedM + inShared > MAX_SHARED_M) {
        continue;
      }
      use(walkIn, 1);
      for (const walkOut of outs) {
        if (options.loop && walkOut.to !== walkIn.from) {
          continue;
        }
        const total = sharedM + inShared + sharedWith(walkOut);
        if (total > MAX_SHARED_M) {
          continue;
        }
        const cost = walkIn.stats.lengthM + walkOut.stats.lengthM + 2 * total;
        if (!best || cost < best.cost) {
          best = { walkIn, walkOut, sharedM: total, cost };
        }
      }
      use(walkIn, -1);
    }
    if (best && tourIsMarked([best.walkIn, ...stages, best.walkOut])) {
      const stopIds = [best.walkIn.from, ...hutIds, best.walkOut.to];
      const allStages = [best.walkIn, ...stages, best.walkOut];
      const nearSavedShare = nearSaved(allStages);
      candidates.push({
        stopIds,
        stages: allStages,
        sharedM: best.sharedM,
        nearSavedShare,
        score: tourScore(region, stopIds, allStages, options, best.sharedM, nearSavedShare),
      });
    }
  };
  /** Next stages, huts with an operator first and each group shortest first, so BRANCHING
   * does not spend itself on nearby Almen. */
  const branchOrder = (stages: Stage[]): Stage[] => {
    let ordered = memo.branchOrder.get(stages);
    if (!ordered) {
      const operated = (stage: Stage) => hasOperator(region.huts.get(stage.to));
      ordered = [...stages.filter(operated), ...stages.filter((stage) => !operated(stage))];
      memo.branchOrder.set(stages, ordered);
    }
    return ordered;
  };
  let expansions = 0;
  /** Each start hut gets an equal share of the search, so no part of the area is starved. */
  let budgetEnd = 0;
  let searchCapped = false;

  /** Depth-first over chains of huts; `edgeUse` holds the edges of `stages`. */
  const extend = (hutIds: string[], stages: Stage[], sharedM: number): void => {
    if (expansions >= budgetEnd || candidates.length >= MAX_CANDIDATES) {
      searchCapped = true;
      return;
    }
    expansions += 1;
    if (stages.length === hutStageCount) {
      if (options.trailheads) {
        finishAtTrailheads(hutIds, stages, sharedM);
      } else if (tourIsMarked(stages)) {
        const nearSavedShare = nearSaved(stages);
        candidates.push({
          stopIds: hutIds,
          stages,
          sharedM,
          nearSavedShare,
          score: tourScore(region, hutIds, stages, options, sharedM, nearSavedShare),
        });
      }
      return;
    }

    const last = hutIds.at(-1)!;
    const lastStage = stages.length === hutStageCount - 1;
    // With trailheads, day 1 is the walk in, so hut stage i is day i + 1.
    const next = stagesFrom(region, last, dayOptions(stages.length + (options.trailheads ? 1 : 0)));
    const tryStage = (stage: Stage): boolean => {
      if (!dayIsMarked(stage)) {
        return false;
      }
      const shared = sharedWith(stage);
      if (sharedM + shared > MAX_SHARED_M) {
        return false;
      }
      use(stage, 1);
      extend([...hutIds, stage.to], [...stages, stage], sharedM + shared);
      use(stage, -1);
      return true;
    };

    if (options.loop && lastStage && !options.trailheads) {
      const home = next.find((stage) => stage.to === hutIds[0]);
      if (home) {
        tryStage(home);
      }
      return;
    }
    let tried = 0;
    for (const stage of branchOrder(next)) {
      if (tried >= BRANCHING) {
        break;
      }
      if (hutIds.includes(stage.to) || (options.trailheads && lastStage && !reachesTrailhead(stage.to))) {
        continue;
      }
      if (tryStage(stage)) {
        tried += 1;
      }
    }
  };

  const perStart = Math.max(50, Math.floor(MAX_EXPANSIONS / Math.max(1, starts.length)));
  for (const start of starts) {
    budgetEnd = expansions + perStart;
    extend([start], [], 0);
  }

  candidates.sort((a, b) => a.score - b.score);

  const tours: Tour[] = [];
  const acceptedHutSets = new Set<string>();
  const lookedUp = new Set<string>();
  let tooSteep = 0;
  let unchecked = 0;
  let elevationError: string | undefined;

  for (const [index, candidate] of candidates.entries()) {
    if (tours.length >= options.limit) {
      break;
    }
    const hutSet = [...new Set(candidate.stopIds.filter((id) => region.huts.has(id)))].sort().join('|');
    if (acceptedHutSets.has(hutSet)) {
      continue; // the same huts in another order or direction
    }
    const withoutClimbs = (): Tour => ({
      stopIds: candidate.stopIds,
      stages: candidate.stages,
      climbs: candidate.stages.map(() => null),
      sharedM: candidate.sharedM,
      nearSavedShare: candidate.nearSavedShare,
    });
    if (elevationError) {
      acceptedHutSets.add(hutSet);
      tours.push(withoutClimbs());
      continue;
    }
    const newLookups = candidate.stages.filter((stage) => !lookedUp.has(stageKey(stage))).length;
    if (lookedUp.size + newLookups > CLIMB_BUDGET) {
      unchecked = candidates.length - index;
      break;
    }

    const climbs: Climb[] = [];
    let fits = true;
    try {
      for (const stage of candidate.stages) {
        lookedUp.add(stageKey(stage));
        const climb = await climbOf(region, stage, lookup);
        climbs.push(climb);
        if (climb.ascentM > options.maxDailyAscentM) {
          fits = false;
          break;
        }
      }
    } catch (err) {
      elevationError = err instanceof Error ? err.message : String(err);
      acceptedHutSets.add(hutSet);
      tours.push(withoutClimbs());
      continue;
    }
    if (!fits) {
      tooSteep += 1;
      continue;
    }
    acceptedHutSets.add(hutSet);
    tours.push({
      stopIds: candidate.stopIds,
      stages: candidate.stages,
      climbs,
      sharedM: candidate.sharedM,
      nearSavedShare: candidate.nearSavedShare,
    });
  }

  return { tours, candidates: candidates.length, tooSteep, unchecked, searchCapped, elevationError };
}

function stageKey(stage: Stage): string {
  return `${stage.from}>${stage.to}`;
}

/**
 * Lower is better: the grade mix (T2 best, then T1, T3, unrated), huts without an operator,
 * trail walked twice, uneven hut-to-hut days, walks in and out longer than those days, and
 * long days.
 */
function tourScore(
  region: Region,
  stopIds: string[],
  stages: Stage[],
  options: TourOptions,
  sharedM: number,
  nearSavedShare: number,
): number {
  const kms = stages.map((stage) => stage.stats.lengthM / 1000);
  const total = kms.reduce((sum, km) => sum + km, 0);
  // The walks in and out are meant to be shorter days, so evenness counts the hut-to-hut days.
  const hutKms = options.trailheads && kms.length > 2 ? kms.slice(1, -1) : kms;
  const mean = hutKms.reduce((sum, km) => sum + km, 0) / hutKms.length;
  const spread = Math.sqrt(hutKms.reduce((sum, km) => sum + (km - mean) ** 2, 0) / hutKms.length);
  const longAccess = options.trailheads
    ? (Math.max(0, kms[0] - mean) + Math.max(0, kms.at(-1)! - mean)) / mean
    : 0;
  let gradeMix = 0;
  for (const stage of stages) {
    for (const [scale, metres] of Object.entries(stage.stats.bySac)) {
      gradeMix += GRADE_SHARE_PENALTY[sacCode(scale)] * (metres! / 1000);
    }
  }
  const huts = [...new Set(stopIds.filter((id) => region.huts.has(id)))];
  const unoperated = huts.filter((id) => !hasOperator(region.huts.get(id))).length / huts.length;
  return (
    gradeMix / total +
    NO_OPERATOR_PENALTY * unoperated +
    (SHARED_PENALTY_PER_KM * sharedM) / 1000 +
    NEAR_SAVED_PENALTY * nearSavedShare +
    spread / mean +
    0.5 * longAccess +
    (0.5 * Math.max(...kms)) / options.maxKm
  );
}

function inBox(point: { lat: number; lng: number }, box: BBox): boolean {
  return (
    point.lng >= box.west && point.lng <= box.east && point.lat >= box.south && point.lat <= box.north
  );
}

/** "T2 7.1 km, T1 2.0 km, unrated 0.8 km" */
export function gradeBreakdown(stats: PathStats): string {
  return Object.entries(stats.bySac)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([scale, metres]) => `${scale === 'unknown' ? 'unrated' : scale} ${(metres! / 1000).toFixed(1)} km`)
    .join(', ');
}

export function hardestGrade(stats: PathStats): string {
  return stats.maxSac === 0 ? 'unrated only' : sacName(stats.maxSac);
}
