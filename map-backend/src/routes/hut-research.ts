import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { getDb } from '../db.js';
import type { HutGeoJsonProperties, HutResearch } from '../types.js';

/**
 * Hut research: Claude Code in print mode (`claude -p`, the user's own subscription) searches the
 * web for one hut and answers in a fixed JSON shape (`--json-schema`). The result is kept in the
 * hut_research table and sent with the huts, so the map can show it on the markers.
 */

const CLAUDE_BIN = process.env.CLAUDE_BIN ?? 'claude';
/** Optional, e.g. "sonnet"; otherwise Claude Code's default model. */
const RESEARCH_MODEL = process.env.HUT_RESEARCH_MODEL;
const TIMEOUT_MS = 6 * 60 * 1000;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    popularity: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      description:
        '1–100: how well known and busy the hut is, compared with other huts in the Alps. ' +
        '90+ = famous, booked out months ahead (e.g. on a classic long-distance trail); ' +
        '50 = a well-visited, typical Alpine Club hut; 10 or less = remote, rarely visited.',
    },
    popularityNote: { type: 'string', description: 'One sentence: what the popularity is based on.' },
    dormBeds: {
      type: ['integer', 'null'],
      description: 'Sleeping places in the dormitory (Lager, Matratzenlager, Bettenlager). null if not found.',
    },
    roomBeds: {
      type: ['integer', 'null'],
      description: 'Sleeping places in rooms (Zimmer, Zimmerlager, Mehrbettzimmer). null if not found.',
    },
    totalBeds: {
      type: ['integer', 'null'],
      description:
        'All sleeping places of the hut, also when the sources do not split them. 0 if it has no ' +
        'overnight stays (e.g. an alpine pasture or a day-only restaurant): a source says so, or its own ' +
        'website or official tourism listing offers no accommodation. null if that is not clear.',
    },
    rating: {
      type: ['number', 'null'],
      minimum: 1,
      maximum: 5,
      description:
        'Typical user rating in stars (1–5), one decimal: the median, or else the count-weighted ' +
        'average, of the ratings found on review sites. null if none were found.',
    },
    ratingCount: { type: ['integer', 'null'], description: 'How many user ratings that is based on, in total.' },
    ratingNote: { type: 'string', description: 'Which sites the ratings came from, with their scores.' },
    season: { type: ['string', 'null'], description: 'Usual staffed season, e.g. "mid June – end of September".' },
    website: { type: ['string', 'null'], description: "The hut's own website." },
    summary: {
      type: 'string',
      description: 'Two or three sentences for a hiker: what the hut is known for, access, food, anything notable.',
    },
    sources: { type: 'array', items: { type: 'string' }, description: 'URLs of the pages used.' },
  },
  required: [
    'popularity',
    'popularityNote',
    'dormBeds',
    'roomBeds',
    'totalBeds',
    'rating',
    'ratingCount',
    'ratingNote',
    'season',
    'website',
    'summary',
    'sources',
  ],
};

const SYSTEM_PROMPT = `You research mountain huts in the Alps for Wanderbook, a hiking planner. You get one hut from OpenStreetMap: its name, coordinates, elevation and operator. Use WebSearch and WebFetch to find:
- How popular the hut is: is it on a well-known long-distance trail or summit route, how often is it fully booked, how present is it on hiking portals and in reviews.
- Its sleeping places, split into dormitory (Lager / Matratzenlager) and rooms (Zimmer). Prefer the hut's own website and its Alpine Club section (SAC, DAV, ÖAV, AVS, CAI), then alpenvereinaktiv.com and hut booking systems. If the sources only give a total, put it where it belongs if they say which kind; otherwise leave the split you cannot confirm as null. Always give the total number of sleeping places when you find it, also if you cannot split it; give 0 when the hut has no overnight stays: a source says so, or the hut's own website or its official listing (tourism office, Alpine Club section) describes it and offers no accommodation, as with day-only restaurants, ski huts and alpine pastures (Almen). If you found no such page, use null.
- User ratings from Google Maps, Tripadvisor, hut portals (e.g. huettenportal, alpenvereinaktiv, bergfex, outdooractive), and give the typical star rating on a 1–5 scale. Convert other scales to 5 stars.
Make sure every source is about this hut (many huts share names: check the region and elevation). Do not guess numbers: use null when you could not find them, and say so in the notes. Write the notes and summary in English.`;

const inFlight = new Map<string, Promise<HutResearch>>();

/** The `claude` binary is missing: retrying won't help until it is installed. */
export class ClaudeNotFoundError extends Error {}

export const hutResearchApp = new Hono();

/** Research one hut (OSM id "way/123") and save the result. Takes one to a few minutes. */
hutResearchApp.post('/:type/:id/research', async (c) => {
  const osmId = `${c.req.param('type')}/${c.req.param('id')}`;
  try {
    const research = await researchHutById(osmId);
    if (!research) {
      return c.json({ error: 'Hut not found' }, 404);
    }
    return c.json({ research });
  } catch (err) {
    console.error(`Hut research for ${osmId} failed:`, err);
    return c.json({ error: err instanceof Error ? err.message : 'Research failed' }, 502);
  }
});

/** Fade a hut out by hand (e.g. no summer beds), researched or not: it fades on the map at once. */
hutResearchApp.post('/:type/:id/fade', (c) => {
  const osmId = `${c.req.param('type')}/${c.req.param('id')}`;
  const research = fadeHut(getDb(), osmId);
  return research ? c.json({ research }) : c.json({ error: 'Hut not found' }, 404);
});

/** Take a hand fade back; answers with the research left over, or null. */
hutResearchApp.delete('/:type/:id/fade', (c) => {
  const osmId = `${c.req.param('type')}/${c.req.param('id')}`;
  return c.json({ research: unfadeHut(getDb(), osmId) });
});

/** The saved research of one hut, or null. */
hutResearchApp.get('/:type/:id/research', (c) => {
  const osmId = `${c.req.param('type')}/${c.req.param('id')}`;
  const row = getDb().prepare('SELECT data FROM hut_research WHERE osm_id = ?').get(osmId) as
    | { data: string }
    | undefined;
  return c.json({ research: row ? (JSON.parse(row.data) as HutResearch) : null });
});

hutResearchApp.delete('/:type/:id/research', (c) => {
  const osmId = `${c.req.param('type')}/${c.req.param('id')}`;
  getDb().prepare('DELETE FROM hut_research WHERE osm_id = ?').run(osmId);
  return c.json({ ok: true });
});

/** All saved research by OSM id, for merging into the huts response. */
export function loadAllHutResearch(): Map<string, HutResearch> {
  const rows = getDb().prepare('SELECT osm_id, data FROM hut_research').all() as Array<{
    osm_id: string;
    data: string;
  }>;
  return new Map(rows.map((row) => [row.osm_id, JSON.parse(row.data) as HutResearch]));
}

function loadResearch(db: DatabaseSync, osmId: string): HutResearch | null {
  const row = db.prepare('SELECT data FROM hut_research WHERE osm_id = ?').get(osmId) as
    | { data: string }
    | undefined;
  return row ? (JSON.parse(row.data) as HutResearch) : null;
}

/**
 * Fade a hut out by hand; null if there is no such hut. Research already saved keeps all it found
 * and gets `fadedByHand`. A hut without research gets a hand-made record (`manual`, totalBeds 0),
 * so the background worker treats it as researched.
 */
export function fadeHut(db: DatabaseSync, osmId: string, now = new Date()): HutResearch | null {
  if (!db.prepare('SELECT 1 FROM huts WHERE osm_id = ?').get(osmId)) {
    return null;
  }
  const existing = loadResearch(db, osmId);
  const research: HutResearch = existing ? { ...existing, fadedByHand: true } : {
    popularity: 1,
    popularityNote: '',
    dormBeds: null,
    roomBeds: null,
    totalBeds: 0,
    rating: null,
    ratingCount: null,
    ratingNote: '',
    season: null,
    website: null,
    summary: '',
    sources: [],
    researchedAt: now.toISOString(),
    manual: true,
    fadedByHand: true,
  };
  saveResearch(db, osmId, research);
  return research;
}

/** Take a hand fade back: a hand-made record goes, real research loses the flag. The research left, or null. */
export function unfadeHut(db: DatabaseSync, osmId: string): HutResearch | null {
  const existing = loadResearch(db, osmId);
  if (!existing || existing.manual) {
    db.prepare('DELETE FROM hut_research WHERE osm_id = ?').run(osmId);
    return null;
  }
  const { fadedByHand: _faded, ...research } = existing;
  saveResearch(db, osmId, research);
  return research;
}

function saveResearch(db: DatabaseSync, osmId: string, research: HutResearch): void {
  db.prepare(
    `INSERT INTO hut_research (osm_id, data, researched_at) VALUES (?, ?, ?)
     ON CONFLICT(osm_id) DO UPDATE SET data = excluded.data, researched_at = excluded.researched_at`,
  ).run(osmId, JSON.stringify(research), research.researchedAt);
  db.prepare('DELETE FROM hut_research_failures WHERE osm_id = ?').run(osmId);
}

interface HutRow {
  osmId: string;
  lat: number;
  lng: number;
  props: HutGeoJsonProperties;
}

function loadHut(osmId: string): HutRow | null {
  const row = getDb().prepare('SELECT osm_id, lat, lng, props FROM huts WHERE osm_id = ?').get(osmId) as
    | { osm_id: string; lat: number; lng: number; props: string }
    | undefined;
  return row ? { osmId: row.osm_id, lat: row.lat, lng: row.lng, props: JSON.parse(row.props) } : null;
}

/**
 * Research one hut and save the result; null if there is no such hut. Concurrent calls for the
 * same hut (the map's button and the background worker) share one Claude run.
 */
export function researchHutById(osmId: string): Promise<HutResearch | null> {
  const running = inFlight.get(osmId);
  if (running) {
    return running;
  }
  const hut = loadHut(osmId);
  if (!hut) {
    return Promise.resolve(null);
  }
  const job = researchHut(hut).finally(() => inFlight.delete(osmId));
  inFlight.set(osmId, job);
  return job;
}

async function researchHut(hut: HutRow): Promise<HutResearch> {
  const { name, ele, operator, hutType } = hut.props;
  const prompt = [
    `Hut: ${name}`,
    `Coordinates: ${hut.lat.toFixed(5)}, ${hut.lng.toFixed(5)}`,
    ele != null ? `Elevation: ${Math.round(ele)} m` : null,
    operator ? `Operator: ${operator}` : null,
    `OSM type: ${hutType === 'alpine_hut' ? 'alpine hut (staffed or unstaffed)' : 'wilderness hut / shelter'}`,
    `OSM id: ${hut.osmId}`,
  ]
    .filter(Boolean)
    .join('\n');

  const output = await runClaude(prompt);
  const research = normalize(output);
  // A hand fade is the user's call (e.g. no summer beds): new research keeps it.
  if (loadResearch(getDb(), hut.osmId)?.fadedByHand) {
    research.fadedByHand = true;
  }
  saveResearch(getDb(), hut.osmId, research);
  return research;
}

async function runClaude(prompt: string): Promise<unknown> {
  // An empty folder, so no project files or CLAUDE.md come along.
  const cwd = path.join(tmpdir(), 'wanderbook-hut-research');
  await mkdir(cwd, { recursive: true });

  const args = [
    '-p',
    '--output-format',
    'json',
    // Keep the user's hooks, plugins and MCP servers out of this run.
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--tools',
    'WebSearch,WebFetch',
    '--allowedTools',
    'WebSearch,WebFetch',
    '--json-schema',
    JSON.stringify(SCHEMA),
    '--append-system-prompt',
    SYSTEM_PROMPT,
    ...(RESEARCH_MODEL ? ['--model', RESEARCH_MODEL] : []),
  ];

  const child = spawn(CLAUDE_BIN, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const timer = setTimeout(() => child.kill(), TIMEOUT_MS);

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr = (stderr + chunk).slice(-4000)));
  child.stdin.end(prompt);

  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', (err) =>
      reject(
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? new ClaudeNotFoundError(`Claude Code (\`${CLAUDE_BIN}\`) was not found. Install it or set CLAUDE_BIN.`)
          : err,
      ),
    );
    child.on('close', resolve);
  }).finally(() => clearTimeout(timer));

  let result: Record<string, unknown> | null = null;
  try {
    result = JSON.parse(stdout.trim()) as Record<string, unknown>;
  } catch {
    // handled below
  }
  if (!result) {
    const detail = stderr.trim().split('\n').slice(-3).join(' ');
    throw new Error(`Claude Code stopped unexpectedly (exit ${code ?? 'killed'})${detail ? `: ${detail}` : ''}`);
  }
  if (result.is_error || result.subtype !== 'success' || result.structured_output == null) {
    const message = typeof result.result === 'string' && result.result.trim() ? result.result.trim() : null;
    throw new Error(message ?? `Claude Code ended with ${String(result.subtype ?? 'an error')}`);
  }
  return result.structured_output;
}

/** The schema is enforced by Claude Code, but clamp anyway: this goes straight onto the map. */
function normalize(raw: unknown): HutResearch {
  const o = (raw ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const count = (v: unknown) => {
    const n = num(v);
    return n != null && n >= 0 ? Math.round(n) : null;
  };
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

  const popularity = num(o.popularity);
  const rating = num(o.rating);
  const dormBeds = count(o.dormBeds);
  const roomBeds = count(o.roomBeds);
  return {
    popularity: popularity == null ? 1 : Math.round(clamp(popularity, 1, 100)),
    popularityNote: str(o.popularityNote) ?? '',
    dormBeds,
    roomBeds,
    totalBeds: totalBeds(count(o.totalBeds), dormBeds, roomBeds),
    rating: rating == null ? null : Math.round(clamp(rating, 1, 5) * 10) / 10,
    ratingCount: count(o.ratingCount),
    ratingNote: str(o.ratingNote) ?? '',
    season: str(o.season),
    website: str(o.website),
    summary: str(o.summary) ?? '',
    sources: Array.isArray(o.sources) ? o.sources.filter((s): s is string => typeof s === 'string').slice(0, 20) : [],
    researchedAt: new Date().toISOString(),
  };
}

/**
 * The total can never be less than the split counts found: when both are known it is at least
 * their sum, and a known split count above the total (or above a 0) wins. One split count alone
 * is not a total.
 */
export function totalBeds(total: number | null, dorm: number | null, room: number | null): number | null {
  if (dorm != null && room != null) {
    return Math.max(total ?? 0, dorm + room);
  }
  const known = dorm ?? room;
  return total == null || known == null ? total : Math.max(total, known);
}
