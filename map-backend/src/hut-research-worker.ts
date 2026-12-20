import type { DatabaseSync } from 'node:sqlite';
import { getDb } from './db.js';
import { ClaudeNotFoundError, researchHutById } from './routes/hut-research.js';

/**
 * Background hut research: while the backend runs, research one hut that has an operator but no
 * up-to-date research, every HUT_RESEARCH_INTERVAL_MS (default 5 min). Off with HUT_RESEARCH_AUTO=0.
 * A hut whose research fails is retried after a day, at most MAX_ATTEMPTS times in all.
 */

const INTERVAL_MS = Number(process.env.HUT_RESEARCH_INTERVAL_MS) || 5 * 60 * 1000;
const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const LOG = '[hut-research]';

/**
 * Research saved before a field was added to it is outdated: it is researched again, and stays on
 * the map until the new research replaces it. json_type is NULL for a missing key, 'null' for null.
 */
const OUTDATED = `json_type(r.data, '$.totalBeds') IS NULL`;
/** No research, or outdated research. */
const NEEDS_RESEARCH = `(r.osm_id IS NULL OR ${OUTDATED})`;

const CANDIDATES = `
  FROM huts h
  LEFT JOIN hut_research r ON r.osm_id = h.osm_id
  LEFT JOIN hut_research_failures f ON f.osm_id = h.osm_id
  WHERE ${NEEDS_RESEARCH}
    AND trim(coalesce(json_extract(h.props, '$.operator'), '')) <> ''
    AND (f.osm_id IS NULL OR (f.attempts < ${MAX_ATTEMPTS} AND f.failed_at < ?))`;

export interface NextHut {
  osmId: string;
  name: string;
  /** Huts that could be researched now, this one included. */
  remaining: number;
}

/**
 * The next hut to research: never-failed huts first, then failed ones due for a retry; within
 * those, huts with outdated research before huts with none.
 */
export function pickNextHut(db: DatabaseSync, now = new Date()): NextHut | null {
  const retryBefore = new Date(now.getTime() - RETRY_AFTER_MS).toISOString();
  const row = db
    .prepare(
      `SELECT h.osm_id, json_extract(h.props, '$.name') AS name ${CANDIDATES}
       ORDER BY f.osm_id IS NOT NULL, r.osm_id IS NULL, h.id LIMIT 1`,
    )
    .get(retryBefore) as { osm_id: string; name: string | null } | undefined;
  if (!row) {
    return null;
  }
  const { n } = db.prepare(`SELECT count(*) AS n ${CANDIDATES}`).get(retryBefore) as { n: number };
  return { osmId: row.osm_id, name: row.name ?? row.osm_id, remaining: n };
}

export function recordFailure(db: DatabaseSync, osmId: string, error: string, now = new Date()): void {
  db.prepare(
    `INSERT INTO hut_research_failures (osm_id, failed_at, error, attempts) VALUES (?, ?, ?, 1)
     ON CONFLICT(osm_id) DO UPDATE SET
       failed_at = excluded.failed_at, error = excluded.error, attempts = attempts + 1`,
  ).run(osmId, now.toISOString(), error);
}

export interface HutResearchProgress {
  /** Whether the background loop is running. */
  enabled: boolean;
  /** Why it is not running, if it stopped by itself. */
  stoppedReason: string | null;
  intervalMs: number;
  /** Huts with an operator: the ones the worker researches. */
  total: number;
  /** Researched and up to date. */
  researched: number;
  /** Failed three times; the worker leaves these alone. */
  gaveUp: number;
  /** Failed recently; retried a day after the failure. */
  waitingForRetry: number;
  current: { osmId: string; name: string; startedAt: string } | null;
  nextRunAt: string | null;
  last: { osmId: string; name: string; researchedAt: string } | null;
}

const state = {
  enabled: false,
  stoppedReason: null as string | null,
  current: null as HutResearchProgress['current'],
  nextRunAt: null as string | null,
};

/** Counts from the database plus what the background loop is doing right now. */
export function hutResearchProgress(db: DatabaseSync, now = new Date()): HutResearchProgress {
  const retryBefore = new Date(now.getTime() - RETRY_AFTER_MS).toISOString();
  const counts = db
    .prepare(
      `SELECT count(*) AS total,
              count(CASE WHEN NOT ${NEEDS_RESEARCH} THEN 1 END) AS researched,
              count(CASE WHEN ${NEEDS_RESEARCH} AND f.attempts >= ${MAX_ATTEMPTS} THEN 1 END) AS gaveUp,
              count(CASE WHEN ${NEEDS_RESEARCH} AND f.attempts < ${MAX_ATTEMPTS} AND f.failed_at >= ? THEN 1 END)
                AS waiting
       FROM huts h
       LEFT JOIN hut_research r ON r.osm_id = h.osm_id
       LEFT JOIN hut_research_failures f ON f.osm_id = h.osm_id
       WHERE trim(coalesce(json_extract(h.props, '$.operator'), '')) <> ''`,
    )
    .get(retryBefore) as { total: number; researched: number; gaveUp: number; waiting: number };
  const last = db
    .prepare(
      `SELECT r.osm_id, r.researched_at, json_extract(h.props, '$.name') AS name
       FROM hut_research r LEFT JOIN huts h ON h.osm_id = r.osm_id
       ORDER BY r.researched_at DESC LIMIT 1`,
    )
    .get() as { osm_id: string; researched_at: string; name: string | null } | undefined;
  return {
    enabled: state.enabled,
    stoppedReason: state.stoppedReason,
    intervalMs: INTERVAL_MS,
    total: counts.total,
    researched: counts.researched,
    gaveUp: counts.gaveUp,
    waitingForRetry: counts.waiting,
    current: state.current,
    nextRunAt: state.nextRunAt,
    last: last ? { osmId: last.osm_id, name: last.name ?? last.osm_id, researchedAt: last.researched_at } : null,
  };
}

export type StepResult = 'researched' | 'failed' | 'idle' | 'stop';

/** Research the next hut. Never throws. */
export async function runStep(
  db: DatabaseSync,
  research: (osmId: string) => Promise<unknown>,
  now = new Date(),
): Promise<StepResult> {
  const next = pickNextHut(db, now);
  if (!next) {
    return 'idle';
  }
  state.current = { osmId: next.osmId, name: next.name, startedAt: new Date().toISOString() };
  try {
    await research(next.osmId);
    db.prepare('DELETE FROM hut_research_failures WHERE osm_id = ?').run(next.osmId);
    console.log(`${LOG} researched ${next.name} (${next.osmId}), ${next.remaining - 1} remaining`);
    return 'researched';
  } catch (err) {
    if (err instanceof ClaudeNotFoundError) {
      console.error(`${LOG} ${err.message} Background research stopped.`);
      return 'stop';
    }
    const message = err instanceof Error ? err.message : String(err);
    recordFailure(db, next.osmId, message, now);
    console.error(`${LOG} research for ${next.name} (${next.osmId}) failed: ${message}`);
    return 'failed';
  } finally {
    state.current = null;
  }
}

/** Start the background loop; returns a function that stops it. */
export function startHutResearchWorker(): () => void {
  if (process.env.HUT_RESEARCH_AUTO === '0') {
    console.log(`${LOG} background research off (HUT_RESEARCH_AUTO=0)`);
    state.stoppedReason = 'Turned off with HUT_RESEARCH_AUTO=0';
    return () => {};
  }

  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let wasIdle = false;

  const schedule = (delay: number) => {
    if (!stopped) {
      timer = setTimeout(() => void tick(), Math.max(0, delay));
      state.nextRunAt = new Date(Date.now() + Math.max(0, delay)).toISOString();
    }
  };

  const tick = async () => {
    const startedAt = Date.now();
    state.nextRunAt = null;
    // researchHutById returns null for a hut that vanished mid-pick; treat as done.
    const result = await runStep(getDb(), (osmId) => researchHutById(osmId));
    if (result === 'stop') {
      stopped = true;
      state.enabled = false;
      state.stoppedReason = 'Claude Code was not found. Install it or set CLAUDE_BIN, then restart the backend.';
      return;
    }
    if (result === 'idle' && !wasIdle) {
      console.log(`${LOG} all huts with an operator are researched; checking again later`);
    }
    wasIdle = result === 'idle';
    // Next run starts one interval after this one started, never overlapping it.
    schedule(INTERVAL_MS - (Date.now() - startedAt));
  };

  console.log(`${LOG} background research on, one hut every ${Math.round(INTERVAL_MS / 1000)} s`);
  state.enabled = true;
  state.stoppedReason = null;
  schedule(INTERVAL_MS);

  return () => {
    stopped = true;
    state.enabled = false;
    state.nextRunAt = null;
    if (timer) {
      clearTimeout(timer);
    }
  };
}
