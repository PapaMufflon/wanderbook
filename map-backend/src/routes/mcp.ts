import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { getElevations } from '../elevation.js';
import { sacCode, type WalkLimits } from '../hut-graph/graph.js';
import {
  bboxAround,
  bboxOfPoints,
  findTrailhead,
  loadAllHuts,
  loadRegion,
  type HutInfo,
  type Region,
  type TrailheadInfo,
} from '../hut-graph/region.js';
import {
  climbOf,
  gradeBreakdown,
  hardestGrade,
  isUsableHut,
  MAX_DAY_UNRATED_SHARE,
  MAX_SHARED_M,
  NEAR_SAVED_RADIUS_M,
  planTours,
  SHORT_ENDS_FROM_DAYS,
  stagesFrom,
  type Climb,
  type Stage,
} from '../hut-graph/tours.js';

/** A hut, or a trailhead (public transport stop, public parking) at the start or end of a tour. */
type Stop = HutInfo | TrailheadInfo;

function isHut(stop: Stop): stop is HutInfo {
  return 'hutType' in stop;
}
import type { BBox, ResearchItem, RouteSegment, SavedRoute } from '../types.js';
import { isValidSavedRoute } from '../utils.js';
import { insertRoute, loadAllRoutes } from './routes.js';
import { NearIndex } from '../hut-graph/near-index.js';

/**
 * MCP server (Streamable HTTP, stateless) with tools for finding hut-to-hut hikes in the
 * trail data and saving them as map routes. Register it in Claude Code with
 *   claude mcp add --transport http wanderbook http://localhost:3001/mcp
 */

const PORT = Number(process.env.PORT ?? 3001);
const ALLOWED_HOSTS = new Set([
  `localhost:${PORT}`,
  `127.0.0.1:${PORT}`,
  `[::1]:${PORT}`,
  // The server's own name on the home network, e.g. mac.fritz.box:8092
  ...(process.env.PUBLIC_HOST ? [process.env.PUBLIC_HOST] : []),
]);

const INSTRUCTIONS = `Wanderbook's hut and trail data for the Eastern Alps (lat 45.5–48.5, lng 9.5–16.5), from OpenStreetMap.

Typical use: search_huts to find hut ids for a place, hut_stages to see easy stages from one hut, plan_hut_tour for multi-day tours, save_tour to put a chosen tour on the user's map.

Tours start and end at a trailhead (a bus stop, train station, cable car or gondola station, or public parking place from OSM) unless fromTrailhead is false, and never walk a stretch of trail back and forth. Trailheads say nothing about timetables, seasonal buses, lift operating seasons or parking fees: check them before recommending a start.

Know the limits of the data:
- Difficulty is the OSM sac_scale (T1–T6). Many paths and tracks have none ("unrated"); results list the unrated km. Unrated tracks are usually easy, unrated paths may not be.
- OSM has no opening seasons, booking or staffing status. Check the hut's own website before recommending it.
- Many "alpine huts" in OSM are alpine pastures (Almen) without beds. Huts with an operator (an Alpine Club section, a family) are more likely real overnight huts; tours prefer them.
- Ascent comes from a 90 m elevation model and times from the DAV/SAC rule: both are estimates.
- Huts more than 300 m from any trail in the data cannot be routed.`;

/** The user's rule: no planned day shorter than this, except the ends of 4+ day tours. */
const MIN_DAILY_KM = 7;

const sacEnum = z.enum(['T1', 'T2', 'T3', 'T4', 'T5', 'T6']);
const bboxSchema = z
  .object({ west: z.number(), south: z.number(), east: z.number(), north: z.number() })
  .describe('Area in degrees (WGS84).');
const nearSchema = z
  .object({ lat: z.number(), lng: z.number(), radiusKm: z.number().positive().max(60) })
  .describe('Circle around a point, e.g. a village.');

const walkInputs = {
  maxSac: sacEnum.default('T2').describe('Hardest SAC grade allowed on any part of the path.'),
  allowUnrated: z
    .boolean()
    .default(true)
    .describe('Allow paths/tracks without a SAC grade. Without them many huts are unreachable.'),
  includeWilderness: z
    .boolean()
    .default(false)
    .describe('Also use wilderness huts (unstaffed bivouacs) as stops.'),
  requireOperator: z
    .boolean()
    .default(false)
    .describe(
      'Only use huts with an operator (Alpine Club section etc.) as stops; skips Almen without beds. Applies to wilderness huts too. An explicit start hut is kept.',
    ),
};

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function text(lines: string | string[]): ToolResult {
  return { content: [{ type: 'text', text: Array.isArray(lines) ? lines.join('\n') : lines }] };
}

function failure(message: string): ToolResult {
  return { ...text(message), isError: true };
}

async function guarded(run: () => Promise<ToolResult> | ToolResult): Promise<ToolResult> {
  try {
    return await run();
  } catch (err) {
    console.error('[mcp] tool failed:', err);
    return failure(err instanceof Error ? err.message : String(err));
  }
}

function createServer(): McpServer {
  const server = new McpServer(
    { name: 'wanderbook', version: '1.0.0' },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    'search_huts',
    {
      description:
        'Find huts by name and/or area. Returns hut ids (OSM ids such as "node/123") for the other tools, with elevation, type and operator.',
      inputSchema: {
        query: z.string().optional().describe('Part of the hut name, e.g. "Pforzheimer".'),
        bbox: bboxSchema.optional(),
        near: nearSchema.optional(),
        minEle: z.number().optional().describe('Minimum hut elevation in m.'),
        maxEle: z.number().optional(),
        includeWilderness: walkInputs.includeWilderness,
        requireOperator: walkInputs.requireOperator,
        limit: z.number().int().min(1).max(200).default(40),
      },
    },
    (input) =>
      guarded(() => {
        const query = input.query ? fold(input.query) : null;
        const matches = loadAllHuts()
          .filter((hut) => isUsableHut(hut, input))
          .filter((hut) => !query || fold(hut.name).includes(query))
          .filter((hut) => !input.bbox || inBox(hut, input.bbox))
          .filter((hut) => input.minEle == null || (hut.ele ?? -Infinity) >= input.minEle)
          .filter((hut) => input.maxEle == null || (hut.ele ?? Infinity) <= input.maxEle)
          .map((hut) => ({
            hut,
            km: input.near ? distanceKm(input.near, hut) : null,
          }))
          .filter(({ km }) => km == null || km <= input.near!.radiusKm)
          .sort((a, b) =>
            a.km != null && b.km != null ? a.km - b.km : a.hut.name.localeCompare(b.hut.name),
          );

        if (matches.length === 0) {
          return text('No huts match.');
        }
        const shown = matches.slice(0, input.limit);
        return text([
          `${matches.length} huts match${matches.length > shown.length ? `, showing ${shown.length}` : ''}:`,
          ...shown.map(
            ({ hut, km }) =>
              `${hutLine(hut)} | ${hut.lat.toFixed(5)},${hut.lng.toFixed(5)}${km != null ? ` | ${km.toFixed(1)} km away` : ''}`,
          ),
        ]);
      }),
  );

  server.registerTool(
    'hut_stages',
    {
      description:
        'One-day stages from a hut to the huts reachable from it within the grade and distance limits, shortest first, with ascent, descent, walking time and the km per SAC grade.',
      inputSchema: {
        hutId: z.string().describe('Hut id from search_huts, e.g. "node/123".'),
        ...walkInputs,
        maxKm: z.number().positive().max(40).default(15).describe('Longest stage in km.'),
        minKm: z.number().min(0).default(2).describe('Shortest stage in km (skips huts next door).'),
        limit: z.number().int().min(1).max(40).default(15),
      },
    },
    (input) =>
      guarded(async () => {
        const hut = findHut(input.hutId);
        const region = loadRegion(bboxAround(hut.lat, hut.lng, input.maxKm + 3));
        const snap = region.graph.snaps.get(hut.id);
        if (!snap) {
          return failure(`${hut.name} is more than 300 m from any trail in the data; it cannot be routed.`);
        }

        const options = {
          limits: limitsOf(input),
          maxKm: input.maxKm,
          minKm: input.minKm,
          includeWilderness: input.includeWilderness,
          requireOperator: input.requireOperator,
        };
        const stages = stagesFrom(region, hut.id, options).slice(0, input.limit);
        const header = `From ${hutLine(hut)}; stages ${input.minKm}–${input.maxKm} km, up to ${input.maxSac}${input.allowUnrated ? ', unrated ways allowed' : ', graded ways only'}:`;
        if (stages.length === 0) {
          return text(`${header}\nNo other hut is reachable within these limits.`);
        }

        const lines = [header];
        for (const stage of stages) {
          const climb = await climbOrNull(region, stage);
          lines.push(`→ ${hutLine(region.huts.get(stage.to)!)}: ${stageSummary(stage, climb)}`);
        }
        return text(lines);
      }),
  );

  server.registerTool(
    'plan_hut_tour',
    {
      description:
        'Multi-day hut tours (one stage per day, no hut visited twice, no stretch of trail walked back and forth), routed along marked trails where possible and best first by grade mix (T2 best, then T1, T3, unrated worst), then huts with an operator (Alpine Club sections etc.; huts without one are often Almen with no beds), least unrated, evenest days. By default day 1 walks in from a trailhead (bus stop, train station or public parking) and the last day out to one. Give a first hut, or an area to start from any hut in it.',
      inputSchema: {
        days: z
          .number()
          .int()
          .min(1)
          .max(10)
          .describe('Walking days. From a trailhead that is days − 1 hut nights; otherwise one hut-to-hut stage per day.'),
        fromTrailhead: z
          .boolean()
          .default(true)
          .describe('Walk in from a trailhead on day 1 and out to one on the last day. False: hut to hut only.'),
        startHutId: z.string().optional().describe('Hut id of the first hut (and for loops without trailheads, the last).'),
        bbox: bboxSchema.optional().describe('Area whose huts may be the first hut.'),
        near: nearSchema.optional().describe('Circle whose huts may be the first hut.'),
        loop: z
          .boolean()
          .default(false)
          .describe('End where the tour started: the start trailhead, or the start hut without trailheads.'),
        ...walkInputs,
        maxDailyKm: z.number().positive().max(40).default(15),
        minDailyKm: z
          .number()
          .min(MIN_DAILY_KM)
          .default(MIN_DAILY_KM)
          .describe(
            `Shortest day, at least ${MIN_DAILY_KM} km. Tours of ${SHORT_ENDS_FROM_DAYS} days or more may have a shorter first and last day; shorter tours may not.`,
          ),
        maxDailyAscent: z.number().positive().default(1000).describe('Most ascent per day in m.'),
        avoidSaved: z
          .boolean()
          .default(true)
          .describe(
            `Rank tours lower the more of them runs within ${NEAR_SAVED_RADIUS_M / 1000} km of a route the user already saved, so new areas come first.`,
          ),
        maxUnratedShare: z
          .number()
          .min(0)
          .max(1)
          .default(0.25)
          .describe(
            `Most of the tour on unrated ways (mostly forest roads and tracks), 0–1. No single day may be over ${MAX_DAY_UNRATED_SHARE * 100} % unrated.`,
          ),
        limit: z.number().int().min(1).max(10).default(5),
      },
    },
    (input) =>
      guarded(async () => {
        if (input.loop && input.days < (input.fromTrailhead ? 3 : 2)) {
          return failure(`A loop needs at least ${input.fromTrailhead ? 3 : 2} days.`);
        }
        if (input.fromTrailhead && input.days < 2) {
          return failure('From a trailhead a tour needs at least 2 days (in to a hut, out the next day).');
        }

        let area: BBox | undefined;
        let regionBox: BBox;
        let start: HutInfo | undefined;
        if (input.startHutId) {
          start = findHut(input.startHutId);
          const reachKm = Math.min(input.days * input.maxDailyKm * (input.loop ? 0.5 : 0.8), 60);
          regionBox = bboxAround(start.lat, start.lng, reachKm + 3);
        } else if (input.bbox || input.near) {
          area = input.bbox ?? bboxAround(input.near!.lat, input.near!.lng, input.near!.radiusKm);
          regionBox = grow(area, Math.min(input.days * input.maxDailyKm * 0.5, 40));
        } else {
          return failure('Give startHutId, bbox or near.');
        }

        const region = loadRegion(clampRegion(regionBox, area ?? regionBox));
        if (start && !region.graph.snaps.has(start.id)) {
          return failure(`${start.name} is more than 300 m from any trail in the data; it cannot be routed.`);
        }

        const result = await planTours(
          region,
          {
            limits: limitsOf(input),
            maxKm: input.maxDailyKm,
            minKm: input.minDailyKm,
            includeWilderness: input.includeWilderness,
            requireOperator: input.requireOperator,
            days: input.days,
            startHutId: start?.id,
            area,
            loop: input.loop,
            trailheads: input.fromTrailhead,
            maxUnratedShare: input.maxUnratedShare,
            nearSaved: input.avoidSaved
              ? new NearIndex(
                  loadAllRoutes().map((route) => route.geometry),
                  NEAR_SAVED_RADIUS_M,
                )
              : undefined,
            maxDailyAscentM: input.maxDailyAscent,
            limit: input.limit,
          },
          getElevations,
        );

        const lines: string[] = [];
        result.tours.forEach((tour, index) => {
          const km = tour.stages.reduce((sum, stage) => sum + stage.stats.lengthM, 0) / 1000;
          const ascent = tour.climbs.every((climb) => climb != null)
            ? `↑${tour.climbs.reduce((sum, climb) => sum + climb!.ascentM, 0)} m`
            : 'ascent unchecked';
          const stops = tour.stopIds.map((id) => regionStop(region, id));
          const names = stops.map(stopName);
          lines.push(
            `Tour ${index + 1}: ${names.join(' → ')} (${tour.stages.length} days, ${km.toFixed(1)} km, ${ascent}${tour.sharedM >= 50 ? `, ${Math.round(tour.sharedM)} m walked twice` : ''}${tour.nearSavedShare >= 0.05 ? `, ${Math.round(tour.nearSavedShare * 100)} % near saved routes` : ''})`,
          );
          tour.stages.forEach((stage, day) => {
            lines.push(
              `  Day ${day + 1}: ${names[day]} → ${names[day + 1]}: ${stageSummary(stage, tour.climbs[day])}`,
            );
          });
          lines.push(`  stopIds (for save_tour): ${JSON.stringify(tour.stopIds)}`);
          lines.push(
            `  stops: ${stops
              .filter((stop, i) => tour.stopIds.indexOf(stop.id) === i)
              .map(stopLine)
              .join('; ')}`,
          );
        });

        if (result.tours.length === 0) {
          lines.push(
            `No tour fits these limits${input.fromTrailhead ? ' (each must start and end at a trailhead within maxDailyKm of its first and last hut; walks in from the valley often climb more than maxDailyAscent)' : ''}.`,
          );
        }
        if (result.elevationError) {
          lines.push(
            `Warning: the elevation service failed (${result.elevationError}), so tours marked "ascent unchecked" may exceed maxDailyAscent. Try again in a minute to check them.`,
          );
        }
        lines.push(
          `(${result.candidates} tours met the distance and grade limits and walk at most ${MAX_SHARED_M} m of trail twice; ${result.tooSteep} rejected for daily ascent${result.unchecked ? `; ${result.unchecked} not checked for ascent (lookup budget)` : ''}${result.searchCapped ? '; the search was capped, so a smaller area or fewer days may find others' : ''}.)`,
        );
        return text(lines);
      }),
  );

  server.registerTool(
    'save_tour',
    {
      description:
        "Save a hut-to-hut tour as a route on the user's map (it appears in the route list after a reload), with the stage table in the route's research notes and each hut between the first and last stop marked as an overnight stop (the end of a day). Routes each stage again with the given limits.",
      inputSchema: {
        name: z.string().min(1).max(200).describe('Route name, e.g. "Ötztal hut tour, 4 days".'),
        hutIds: z
          .array(z.string())
          .min(2)
          .describe(
            'Stops in walking order: hut ids, with a trailhead id first and last as plan_hut_tour gives them in stopIds (repeat the first to close a loop).',
          ),
        maxSac: walkInputs.maxSac,
        allowUnrated: walkInputs.allowUnrated,
        notes: z
          .array(z.string().max(500))
          .max(50)
          .optional()
          .describe('Extra research lines, e.g. opening seasons and how to get to the start, each with its source URL.'),
      },
    },
    (input) =>
      guarded(async () => {
        const huts = input.hutIds.map(findStop);
        const region = loadRegion(bboxOfPoints(huts, 10));
        const limits = limitsOf(input);

        const stageList: Stage[] = [];
        for (let i = 1; i < huts.length; i += 1) {
          const from = region.graph.snaps.get(huts[i - 1].id);
          const to = region.graph.snaps.get(huts[i].id);
          const unroutable = !from ? huts[i - 1] : !to ? huts[i] : null;
          if (unroutable || !from || !to) {
            return failure(`${unroutable!.name} is more than 300 m from any trail; it cannot be routed.`);
          }
          const steps = region.graph.findPath(from.node, to.node, limits);
          if (!steps || steps.length === 0) {
            return failure(
              `No path from ${huts[i - 1].name} to ${huts[i].name} within ${input.maxSac}${input.allowUnrated ? ' (unrated allowed)' : ''}.`,
            );
          }
          stageList.push({
            from: huts[i - 1].id,
            to: huts[i].id,
            steps,
            stats: region.graph.stats(steps),
            accessM: from.distanceM + to.distanceM,
          });
        }

        const climbs: Array<Climb | null> = [];
        for (const stage of stageList) {
          climbs.push(await climbOrNull(region, stage));
        }

        const route = buildRoute(input.name, huts, stageList, climbs, region, input, input.notes ?? []);
        if (!isValidSavedRoute(route) || !insertRoute(route)) {
          return failure('Could not save the route.');
        }

        const km = stageList.reduce((sum, stage) => sum + stage.stats.lengthM, 0) / 1000;
        return text([
          `Saved "${route.name}" (route id ${route.id}): ${stageList.length} stages, ${km.toFixed(1)} km. Reload the map to see it in the route list.`,
          ...stageList.map(
            (stage, i) => `  ${huts[i].name} → ${huts[i + 1].name}: ${stageSummary(stage, climbs[i])}`,
          ),
        ]);
      }),
  );

  return server;
}

function buildRoute(
  name: string,
  huts: Stop[],
  stages: Stage[],
  climbs: Array<Climb | null>,
  region: Region,
  limits: { maxSac: string; allowUnrated: boolean },
  notes: string[],
): SavedRoute {
  const segments: RouteSegment[] = [];
  for (const stage of stages) {
    for (const segment of region.graph.segments(stage.steps)) {
      const last = segments.at(-1);
      if (last && last.sacScale === segment.sacScale) {
        last.geometry.push(...segment.geometry.slice(1));
      } else {
        segments.push({ geometry: [...segment.geometry], sacScale: segment.sacScale });
      }
    }
  }
  const geometry = segments.flatMap((segment, i) => (i === 0 ? segment.geometry : segment.geometry.slice(1)));

  const item = (text: string, children: ResearchItem[] = []): ResearchItem => ({
    id: randomUUID(),
    text,
    children,
  });
  const research: ResearchItem[] = [
    item(
      `Hut tour from the hut-tour tools (up to ${limits.maxSac}${limits.allowUnrated ? ', unrated ways allowed' : ''}); ascent from a 90 m DEM, times by the DAV/SAC rule`,
      stages.map((stage, i) =>
        item(`Day ${i + 1}: ${stopName(huts[i])} → ${stopName(huts[i + 1])}: ${stageSummary(stage, climbs[i])}`),
      ),
    ),
    item(
      'Huts and trailheads',
      huts
        .filter((hut, i) => huts.findIndex((other) => other.id === hut.id) === i)
        .map((hut) => item(`${stopLine(hut)} https://www.openstreetmap.org/${hut.id}`)),
    ),
  ];
  if (notes.length > 0) {
    research.push(item('Notes', notes.map((note) => item(note.replace(/\s*\n\s*/g, ' ')))));
  }

  return {
    id: randomUUID(),
    name,
    waypoints: huts.map((hut, i) => {
      const snap = region.graph.snaps.get(hut.id)!;
      return {
        id: randomUUID(),
        lat: region.graph.nodeLat(snap.node),
        lng: region.graph.nodeLng(snap.node),
        // One stage per day: every stop between the first and the last is a night's stay.
        ...(i > 0 && i < huts.length - 1 ? { overnight: true } : {}),
      };
    }),
    geometry,
    segments,
    createdAt: new Date().toISOString(),
    marks: { hike: false, photo: false, text: false },
    research,
    aiGenerated: true,
  };
}

async function climbOrNull(region: Region, stage: Stage): Promise<Climb | null> {
  try {
    return await climbOf(region, stage, getElevations);
  } catch (err) {
    console.warn('[mcp] elevation lookup failed:', err);
    return null;
  }
}

/** "9.8 km, ↑620 ↓810 m, ~3:40 h, hardest T2 (T1 2.0 km, T2 7.1 km, unrated 0.7 km), 120 m off-trail" */
function stageSummary(stage: Stage, climb: Climb | null): string {
  const parts = [`${(stage.stats.lengthM / 1000).toFixed(1)} km`];
  if (climb) {
    parts.push(`↑${climb.ascentM} ↓${climb.descentM} m${climb.complete ? '' : ' (partial elevation data)'}`);
    parts.push(`~${formatHours(climb.hours)} h`);
  } else {
    parts.push('ascent unknown (elevation service unavailable)');
  }
  parts.push(`hardest ${hardestGrade(stage.stats)} (${gradeBreakdown(stage.stats)})`);
  if (stage.accessM >= 50) {
    parts.push(`${Math.round(stage.accessM)} m off-trail to/from the huts`);
  }
  return parts.join(', ');
}

function hutLine(hut: HutInfo): string {
  return [
    hut.id,
    hut.name,
    hut.ele != null ? `${Math.round(hut.ele)} m` : 'elevation n/a',
    hut.hutType === 'wilderness_hut' ? 'wilderness hut (unstaffed)' : 'alpine hut',
    ...(hut.operator ? [hut.operator] : []),
  ].join(' | ');
}

function findHut(id: string): HutInfo {
  const hut = loadAllHuts().find((candidate) => candidate.id === id);
  if (!hut) {
    throw new Error(`Unknown hut id "${id}". Use search_huts to find hut ids.`);
  }
  return hut;
}

function findStop(id: string): Stop {
  const stop = loadAllHuts().find((candidate) => candidate.id === id) ?? findTrailhead(id);
  if (!stop) {
    throw new Error(`Unknown hut or trailhead id "${id}". Use search_huts or plan_hut_tour to find ids.`);
  }
  return stop;
}

function regionStop(region: Region, id: string): Stop {
  return region.huts.get(id) ?? region.trailheads.get(id)!;
}

function trailheadKind(trailhead: TrailheadInfo): string {
  if (trailhead.kind === 'parking') {
    return 'parking';
  }
  switch (trailhead.transitMode) {
    case 'train':
      return 'train station';
    case 'cable_car':
      return 'cable car station';
    default:
      return 'bus stop';
  }
}

/** "Schlegeis Stausee (bus stop)" for a trailhead, the plain name for a hut. */
function stopName(stop: Stop): string {
  return isHut(stop) ? stop.name : `${stop.name} (${trailheadKind(stop)})`;
}

function stopLine(stop: Stop): string {
  return isHut(stop) ? hutLine(stop) : [stop.id, stop.name, `trailhead: ${trailheadKind(stop)}`].join(' | ');
}

function limitsOf(input: { maxSac: string; allowUnrated: boolean }): WalkLimits {
  return { maxSac: sacCode(input.maxSac), allowUnrated: input.allowUnrated };
}

function formatHours(hours: number): string {
  const minutes = Math.round((hours * 60) / 5) * 5;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}

/** Lowercase without diacritics, so "otztal" finds "Ötztal". */
function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function inBox(point: { lat: number; lng: number }, box: BBox): boolean {
  return point.lng >= box.west && point.lng <= box.east && point.lat >= box.south && point.lat <= box.north;
}

function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLng = (b.lng - a.lng) * toRad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function grow(box: BBox, km: number): BBox {
  const dLat = km / 111.2;
  const dLng = km / (111.2 * Math.cos((((box.south + box.north) / 2) * Math.PI) / 180));
  return { west: box.west - dLng, south: box.south - dLat, east: box.east + dLng, north: box.north + dLat };
}

/** Shrinks a region around its core area so it stays under loadRegion's size limit. */
function clampRegion(box: BBox, core: BBox): BBox {
  const maxLat = 1.6 - 0.5; // leave room for grid alignment
  const maxLng = 2.4 - 0.5;
  const centerLat = (core.south + core.north) / 2;
  const centerLng = (core.west + core.east) / 2;
  return {
    south: Math.max(box.south, centerLat - maxLat / 2),
    north: Math.min(box.north, centerLat + maxLat / 2),
    west: Math.max(box.west, centerLng - maxLng / 2),
    east: Math.min(box.east, centerLng + maxLng / 2),
  };
}

export const mcpApp = new Hono();

mcpApp.all('/', async (c) => {
  // Only known hosts and no browsers: a web page must not be able to drive the tools through the browser
  // (DNS rebinding), so check the Host and refuse requests a browser marks with an Origin.
  const host = c.req.header('host') ?? '';
  if (!ALLOWED_HOSTS.has(host) || c.req.header('origin')) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  const server = createServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(c.req.raw);
  } finally {
    void server.close();
  }
});
