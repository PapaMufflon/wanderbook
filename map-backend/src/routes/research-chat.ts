import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { streamSSE, type SSEStreamingApi } from 'hono/streaming';
import { getDb } from '../db.js';
import { haversineM as graphDistanceM } from '../hut-graph/graph.js';
import { bboxOfPoints } from '../hut-graph/region.js';
import { createRouter } from '../routing.js';
import { formatPlace, MAX_PLACE_RADIUS_KM, placeAt, searchPlaces } from '../places.js';
import { applyResearchOps, isResearchOp, renderResearch } from '../research-ops.js';
import {
  applyWaypointOps,
  isRouteOp,
  rebuildRoute,
  renderWaypoints,
  type RebuiltRoute,
} from '../route-edit.js';
import type { ResearchItem, RouteSegment, SavedRoute, Waypoint } from '../types.js';
import { isValidSavedRoute, normalizeResearch } from '../utils.js';
import { loadRouteById } from './routes.js';

/**
 * The route assistant runs as Claude Code in print mode (`claude -p`), signed in with the
 * user's own Claude subscription. It gets web search/fetch and three MCP tools whose calls come
 * back to this backend (see scripts/research-mcp.mjs): `edit_research` for the research outline,
 * `edit_route` for the route's waypoints and `find_places` to look up huts and stations.
 */

const CLAUDE_BIN = process.env.CLAUDE_BIN ?? 'claude';
const PORT = Number(process.env.PORT ?? 3001);
const MAX_MESSAGE_CHARS = 20000;
const MCP_SCRIPT = fileURLToPath(new URL('../../scripts/research-mcp.mjs', import.meta.url));
const EDIT_TOOL = 'mcp__research__edit_research';
const ROUTE_TOOL = 'mcp__research__edit_route';
const PLACES_TOOL = 'mcp__research__find_places';
const ALLOWED_TOOLS = ['WebSearch', 'WebFetch', EDIT_TOOL, ROUTE_TOOL, PLACES_TOOL];
/**
 * How far from a trail or road a waypoint Claude places may be and still be routed: more than a
 * click in the planner, as coordinates from the web or a station are less exact.
 */
const CHAT_SNAP_M = 150;
/** A waypoint this close to a hut or station starts or ends at its snap on the trail. */
const PLACE_SNAP_M = 60;

const SYSTEM_PROMPT = `You are the route assistant in Wanderbook, a tool for planning and writing about hikes in the Alps. You help with one saved hiking route: its research notes and the route itself.

## Research notes
The user gathers research notes for the route before writing an article about it. The notes are an outline: nested one-line notes that fold. You see the current outline at the end of the user's latest message, each line tagged with its id in square brackets. Change it with the edit_research tool:
- Add findings where they belong in the existing structure; create a short heading line with children when a topic needs one.
- Keep each line short, factual and self-contained. Put the source URL at the end of the line it supports.
- Change or delete existing lines only when the user asks, or when you are fixing something that is clearly wrong; say what you changed.
- Several edits can go in one call; ops run in order, and "ref" lets a later op address a line added earlier in the same call. Unused op fields are null.

Use WebSearch and WebFetch to look up facts (huts and their opening times, public transport, trail conditions, closures, history, sights) instead of relying on memory, and prefer official sources (SAC, DAV, huts, cantons, SBB, tourism offices). Say when something could not be confirmed.

## The route
The route is a list of waypoints, shown at the end of the user's message with ids, coordinates, how each is reached from the previous one, and the hut or station it lies at. Between two waypoints the route either follows the trail network on foot ("hike", the default) or is one public-transport or lift ride ("transit": train, cog railway, bus, cable car, gondola), drawn as a straight line and not counted in distance or ascent. Waypoints marked overnight end a day. Change the route only when the user asks, with the edit_route tool:
- To ride instead of walk a stretch, put waypoints at the two stations and give the one at the end of the ride link "transit"; delete waypoints in between that the ride skips. The next waypoint is then reached on foot from the station again.
- Find the coordinates of huts, train and bus stations and lift stations with find_places, and use them as they are. Do not guess coordinates.
- After an edit the backend reroutes the changed hiking stretches along trails and roads (the shortest way, as the map's planner does) and keeps the unchanged ones. Check the hops it reports: a hiking stretch reported as a straight line has no trail connection, so fix or mention it. Tell the user what changed (which stretch, which lift or train, the new distance).
- The trail data covers the Eastern Alps; lift and railway timetables and seasons are not in it, so check them on the web when they matter and say so.

Reply in the language the user writes in. Keep chat replies brief and in plain text (no Markdown): the outline and the route are the deliverables, so summarise what you changed rather than repeating it.`;

/** The parts of a route that a route edit changes, as sent to the browser. */
export interface RouteGeometry {
  waypoints: Waypoint[];
  geometry: [number, number][];
  segments: RouteSegment[];
}

interface ActiveChat {
  routeId: string;
  research: ResearchItem[];
  onResearch: (research: ResearchItem[]) => Promise<void>;
  onRoute: (route: RouteGeometry) => Promise<void>;
}

/** Chats whose `claude` process is running, by the id handed to their MCP server. */
const activeChats = new Map<string, ActiveChat>();

export const researchChatApp = new Hono();

researchChatApp.post('/routes/:id/research/chat', async (c) => {
  const routeId = c.req.param('id');
  const body = (await c.req.json().catch(() => null)) as {
    text?: unknown;
    sessionId?: unknown;
    research?: unknown;
  } | null;
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  const sessionId = typeof body?.sessionId === 'string' && body.sessionId ? body.sessionId : null;
  const research = normalizeResearch(body?.research ?? []);
  if (!text || text.length > MAX_MESSAGE_CHARS || !research) {
    return c.json({ error: 'Invalid chat body' }, 400);
  }
  if (sessionId && !/^[\w-]{1,100}$/.test(sessionId)) {
    return c.json({ error: 'Invalid session id' }, 400);
  }

  const route = loadRouteById(routeId);
  if (!route) {
    return c.json({ error: 'Route not found' }, 404);
  }

  return streamSSE(c, async (stream) => {
    const chatId = randomUUID();
    activeChats.set(chatId, {
      routeId,
      research,
      onResearch: (next) => send(stream, 'research', { research: next }),
      onRoute: (next) => send(stream, 'route', { route: next }),
    });
    try {
      await runClaude(stream, chatId, route, text, sessionId, research);
    } catch (err) {
      console.error('Research chat failed:', err);
      await send(stream, 'error', { message: err instanceof Error ? err.message : 'Chat failed' });
    } finally {
      activeChats.delete(chatId);
    }
  });
});

/** Called by the MCP server inside a running chat. */
researchChatApp.post('/research-chat/:chatId/edit', async (c) => {
  const chat = activeChats.get(c.req.param('chatId'));
  if (!chat) {
    return c.json({ error: 'This chat is no longer running.' }, 404);
  }
  const body = (await c.req.json().catch(() => null)) as { ops?: unknown } | null;
  const ops = body?.ops;
  if (!Array.isArray(ops) || ops.length === 0 || !ops.every(isResearchOp)) {
    return c.json({ error: 'Invalid ops' }, 400);
  }

  const result = applyResearchOps(
    chat.research,
    ops.map((op) => ({
      op: op.op,
      id: op.id ?? null,
      text: op.text ?? null,
      parentId: op.parentId ?? null,
      afterId: op.afterId ?? null,
      ref: op.ref ?? null,
    })),
  );
  if (!result.ok) {
    return c.json({ error: result.error }, 422);
  }
  if (!saveResearch(chat.routeId, result.research)) {
    return c.json({ error: 'Route not found' }, 404);
  }
  chat.research = result.research;
  await chat.onResearch(result.research);
  return c.json({ outline: renderResearch(result.research) });
});

/** Called by the MCP server: edit the route's waypoints and reroute what changed. */
researchChatApp.post('/research-chat/:chatId/route', async (c) => {
  const chat = activeChats.get(c.req.param('chatId'));
  if (!chat) {
    return c.json({ error: 'This chat is no longer running.' }, 404);
  }
  const body = (await c.req.json().catch(() => null)) as { ops?: unknown } | null;
  const ops = body?.ops;
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > 100 || !ops.every(isRouteOp)) {
    return c.json({ error: 'Invalid ops' }, 400);
  }
  const route = loadRouteById(chat.routeId);
  if (!route) {
    return c.json({ error: 'Route not found' }, 404);
  }

  const edited = applyWaypointOps(
    route.waypoints,
    ops.map((op) => ({
      op: op.op,
      id: op.id ?? null,
      afterId: op.afterId ?? null,
      lat: op.lat ?? null,
      lng: op.lng ?? null,
      link: op.link ?? null,
      overnight: op.overnight ?? null,
      ref: op.ref ?? null,
    })),
  );
  if (!edited.ok) {
    return c.json({ error: edited.error }, 422);
  }

  let rebuilt: RebuiltRoute;
  try {
    rebuilt = rebuildRoute(route, edited.waypoints, (points) =>
      createRouter(points, { snapM: CHAT_SNAP_M, placeSnapM: PLACE_SNAP_M }),
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Routing failed';
    return c.json({ error: `${message} No changes were made.` }, 422);
  }

  const next: SavedRoute = {
    ...route,
    waypoints: rebuilt.waypoints,
    geometry: rebuilt.geometry,
    segments: rebuilt.segments,
  };
  if (!isValidSavedRoute(next)) {
    return c.json({ error: 'The edited route is not valid. No changes were made.' }, 422);
  }
  getDb().prepare('UPDATE routes SET payload = ? WHERE id = ?').run(JSON.stringify(next), next.id);
  await chat.onRoute({ waypoints: next.waypoints, geometry: next.geometry, segments: rebuilt.segments });

  const hopLines = rebuilt.hops
    .filter((hop) => hop.rerouted)
    .map((hop) => {
      if (hop.transit) {
        return `- to waypoint ${hop.to}: public transport / lift (straight line, not counted)`;
      }
      const km = (hop.lengthM / 1000).toFixed(1);
      return hop.straight
        ? `- to waypoint ${hop.to}: NO TRAIL CONNECTION, joined with a straight line of ${km} km`
        : `- to waypoint ${hop.to}: ${km} km along trails`;
    });
  const totalKm = rebuilt.hops.reduce((sum, hop) => sum + hop.lengthM, 0) / 1000;
  return c.json({
    report: [
      `Saved. The route is now ${totalKm.toFixed(1)} km on foot.`,
      hopLines.length > 0 ? `Rerouted stretches:\n${hopLines.join('\n')}` : 'No stretch needed rerouting.',
      `Waypoints now:\n${renderWaypoints(next, placeAt)}`,
    ].join('\n\n'),
  });
});

/** Called by the MCP server: huts and stations near the route or a point. */
researchChatApp.post('/research-chat/:chatId/places', async (c) => {
  const chat = activeChats.get(c.req.param('chatId'));
  if (!chat) {
    return c.json({ error: 'This chat is no longer running.' }, 404);
  }
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const query = typeof body?.query === 'string' ? body.query : null;
  let lat = number(body?.lat);
  let lng = number(body?.lng);
  let radiusKm = number(body?.radiusKm);

  if (lat === null || lng === null) {
    // Around the route: its centre, far enough to reach past both ends.
    const route = loadRouteById(chat.routeId);
    if (!route || route.waypoints.length === 0) {
      return c.json({ error: 'Give lat and lng.' }, 400);
    }
    const box = bboxOfPoints(route.waypoints, 0);
    lat = (box.south + box.north) / 2;
    lng = (box.west + box.east) / 2;
    const reachKm = graphDistanceM(box.south, box.west, box.north, box.east) / 2000;
    radiusKm ??= Math.min(reachKm + 5, MAX_PLACE_RADIUS_KM);
  }
  radiusKm ??= 5;

  const places = searchPlaces({ lat, lng, radiusKm, query, limit: 40 });
  const header = `Huts and stations within ${radiusKm.toFixed(1)} km of ${lat.toFixed(4)}, ${lng.toFixed(4)}${query ? ` matching "${query}"` : ''}:`;
  return c.json({
    places: places.length > 0 ? `${header}\n${places.map(formatPlace).join('\n')}` : `${header}\nnone found.`,
  });
});

async function runClaude(
  stream: SSEStreamingApi,
  chatId: string,
  route: SavedRoute,
  text: string,
  sessionId: string | null,
  research: ResearchItem[],
): Promise<void> {
  const workDir = await chatWorkDir();
  const files = await mkdtemp(path.join(tmpdir(), 'wanderbook-chat-'));
  try {
    const mcpConfig = path.join(files, 'mcp.json');
    const systemPrompt = path.join(files, 'system.md');
    await writeFile(
      mcpConfig,
      JSON.stringify({
        mcpServers: {
          research: {
            type: 'stdio',
            command: process.execPath,
            args: [MCP_SCRIPT],
            env: {
              RESEARCH_CHAT_URL: `http://127.0.0.1:${PORT}/api/research-chat/${chatId}`,
            },
          },
        },
      }),
    );
    await writeFile(systemPrompt, `${SYSTEM_PROMPT}\n\n${describeRoute(route)}`);

    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--verbose',
      // Keep the user's hooks, plugins and other MCP servers out of this chat.
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--mcp-config',
      mcpConfig,
      '--tools',
      'WebSearch,WebFetch',
      '--allowedTools',
      ALLOWED_TOOLS.join(','),
      '--system-prompt-file',
      systemPrompt,
      ...(sessionId ? ['--resume', sessionId] : []),
    ];

    const child = spawn(CLAUDE_BIN, args, {
      cwd: workDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    stream.onAbort(() => {
      child.kill();
    });

    const exited = new Promise<number | null>((resolve, reject) => {
      child.on('error', (err) =>
        reject(
          (err as NodeJS.ErrnoException).code === 'ENOENT'
            ? new Error(`Claude Code (\`${CLAUDE_BIN}\`) was not found. Install it or set CLAUDE_BIN.`)
            : err,
        ),
      );
      child.on('close', resolve);
    });
    exited.catch(() => undefined);

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4000);
    });

    child.stdin.end(
      `${text}\n\n<research_outline>\n${renderResearch(research)}\n</research_outline>\n\n` +
        `<route_waypoints>\n${renderWaypoints(loadRouteById(route.id) ?? route, placeAt)}\n</route_waypoints>\n`,
    );

    let wroteText = false;
    let finished = false;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    for await (const line of lines) {
      const message = parseLine(line);
      if (!message) {
        continue;
      }
      if (message.type === 'system' && message.subtype === 'init' && typeof message.session_id === 'string') {
        await send(stream, 'session', { sessionId: message.session_id });
      } else if (message.type === 'stream_event' && !message.parent_tool_use_id) {
        const event = message.event as StreamEvent | undefined;
        if (event?.type === 'content_block_start') {
          const block = event.content_block;
          if (block?.type === 'text' && wroteText) {
            await send(stream, 'text', { text: '\n\n' });
          } else if (block?.type === 'tool_use' || block?.type === 'server_tool_use') {
            await send(stream, 'status', { text: toolStatus(block.name) });
          }
        } else if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
          wroteText = true;
          await send(stream, 'text', { text: event.delta.text ?? '' });
        }
      } else if (message.type === 'result') {
        finished = true;
        if (message.is_error || message.subtype !== 'success') {
          await send(stream, 'error', { message: resultError(message) });
        } else {
          await send(stream, 'done', {});
        }
      }
    }

    const code = await exited;
    if (!finished && !stream.aborted) {
      const detail = stderr.trim().split('\n').slice(-3).join(' ');
      await send(stream, 'error', {
        message: `Claude Code stopped unexpectedly (exit ${code ?? 'killed'})${detail ? `: ${detail}` : ''}`,
      });
    }
  } finally {
    await rm(files, { recursive: true, force: true });
  }
}

interface StreamEvent {
  type: string;
  content_block?: { type: string; name?: string };
  delta?: { type: string; text?: string };
}

function parseLine(line: string): Record<string, unknown> | null {
  if (!line.startsWith('{')) {
    return null;
  }
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function toolStatus(name: string | undefined): string {
  switch (name) {
    case 'WebSearch':
    case 'web_search':
      return 'Searching the web…';
    case 'WebFetch':
    case 'web_fetch':
      return 'Reading a page…';
    case EDIT_TOOL:
      return 'Updating research…';
    case ROUTE_TOOL:
      return 'Changing the route…';
    case PLACES_TOOL:
      return 'Looking up huts and stations…';
    default:
      return 'Working…';
  }
}

function resultError(message: Record<string, unknown>): string {
  if (typeof message.result === 'string' && message.result.trim()) {
    return message.result.trim();
  }
  if (Array.isArray(message.errors) && message.errors.length > 0) {
    return message.errors.map(String).join('; ');
  }
  return `Claude Code ended with ${String(message.subtype ?? 'an error')}`;
}

/** An empty folder to run in, so no project files or CLAUDE.md come along. */
async function chatWorkDir(): Promise<string> {
  const dir = path.join(tmpdir(), 'wanderbook-research-chat');
  await mkdir(dir, { recursive: true });
  return dir;
}

function saveResearch(routeId: string, research: ResearchItem[]): boolean {
  const route = loadRouteById(routeId);
  if (!route) {
    return false;
  }
  if (research.length > 0) {
    route.research = research;
  } else {
    delete route.research;
  }
  getDb().prepare('UPDATE routes SET payload = ? WHERE id = ?').run(JSON.stringify(route), routeId);
  return true;
}

function describeRoute(route: SavedRoute): string {
  const lines = [`Route: ${route.name}`];
  const points = route.geometry;
  if (points.length > 1) {
    lines.push(`Length: about ${lengthKm(points).toFixed(1)} km`);
    const [startLat, startLng] = points[0];
    const [endLat, endLng] = points[points.length - 1];
    lines.push(`Start: ${startLat.toFixed(5)}, ${startLng.toFixed(5)}`);
    lines.push(`End: ${endLat.toFixed(5)}, ${endLng.toFixed(5)}`);
  }
  if (route.article?.trim()) {
    lines.push(`\nArticle draft so far:\n${route.article.trim()}`);
  }
  return `<route>\n${lines.join('\n')}\n</route>`;
}

/** Geometry points are [lat, lng]. */
function lengthKm(points: [number, number][]): number {
  let total = 0;
  const rad = Math.PI / 180;
  for (let i = 1; i < points.length; i++) {
    const [lat1, lng1] = points[i - 1];
    const [lat2, lng2] = points[i];
    const dLat = (lat2 - lat1) * rad;
    const dLng = (lng2 - lng1) * rad;
    const a =
      Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
    total += 2 * 6371 * Math.asin(Math.sqrt(a));
  }
  return total;
}

async function send(stream: SSEStreamingApi, event: string, data: unknown): Promise<void> {
  if (!stream.aborted) {
    await stream.writeSSE({ event, data: JSON.stringify(data) });
  }
}
