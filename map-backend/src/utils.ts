import type { Context } from 'hono';
import type { BBox, ResearchItem, RouteMarks, SavedRoute } from './types.js';

export function parseBbox(raw: string | undefined): BBox | null {
  if (!raw) {
    return null;
  }

  const parts = raw.split(',').map((part) => Number(part.trim()));
  if (parts.length !== 4 || parts.some((value) => !Number.isFinite(value))) {
    return null;
  }

  const [west, south, east, north] = parts;
  if (west > east || south > north) {
    return null;
  }

  return { west, south, east, north };
}

export function bboxQueryError(c: Context, message: string) {
  return c.json({ error: message }, 400);
}

const LEGACY_ROUTE_STATUSES = new Set(['hike', 'photos', 'text', 'done']);
const WAYPOINT_LINKS = new Set(['hike', 'transit']);
/** Sanity cap; the UI targets 5000 chars but never truncates. */
export const ARTICLE_MAX_CHARS = 50000;
/** Keep in sync with REGION_MAX_CHARS in map/src/app/models/route.model.ts. */
export const REGION_MAX_CHARS = 100;
/** Per-image notes are meant to be short captions. */
export const IMAGE_NOTE_MAX_CHARS = 500;

/** Keep in sync with RESEARCH_* in map/src/app/models/route.model.ts. */
export const RESEARCH_MAX_CHARS = 50000;
export const RESEARCH_MAX_DEPTH = 12;
export const RESEARCH_MAX_ITEMS = 2000;

/**
 * A clean copy of a research outline (only known fields, `children` always set),
 * or null when it is malformed or over the limits.
 */
export function normalizeResearch(value: unknown): ResearchItem[] | null {
  let items = 0;
  let chars = 0;
  const ids = new Set<string>();

  const walk = (list: unknown, depth: number): ResearchItem[] | null => {
    if (!Array.isArray(list) || depth > RESEARCH_MAX_DEPTH) {
      return null;
    }
    const result: ResearchItem[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') {
        return null;
      }
      const raw = entry as Record<string, unknown>;
      if (typeof raw.id !== 'string' || raw.id === '' || ids.has(raw.id) || typeof raw.text !== 'string') {
        return null;
      }
      ids.add(raw.id);
      items++;
      chars += raw.text.length;
      if (items > RESEARCH_MAX_ITEMS || chars > RESEARCH_MAX_CHARS) {
        return null;
      }
      const children = walk(raw.children ?? [], depth + 1);
      if (!children) {
        return null;
      }
      const item: ResearchItem = { id: raw.id, text: raw.text, children };
      if (raw.collapsed === true) {
        item.collapsed = true;
      }
      result.push(item);
    }
    return result;
  };

  return walk(value, 1);
}

function emptyRouteMarks(): RouteMarks {
  return { hike: false, photo: false, text: false };
}

function isRouteMarks(value: unknown): value is RouteMarks {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const marks = value as Record<string, unknown>;
  return (
    typeof marks['hike'] === 'boolean' &&
    typeof marks['photo'] === 'boolean' &&
    typeof marks['text'] === 'boolean'
  );
}

function marksFromLegacyStatus(status: unknown): RouteMarks {
  switch (status) {
    case 'hike':
      return { hike: true, photo: false, text: false };
    case 'photos':
      return { hike: false, photo: true, text: false };
    case 'text':
      return { hike: false, photo: false, text: true };
    case 'done':
      return { hike: true, photo: true, text: true };
    default:
      return emptyRouteMarks();
  }
}

function normalizeRouteMarks(route: Record<string, unknown>): RouteMarks {
  if (isRouteMarks(route.marks)) {
    return { hike: route.marks.hike, photo: route.marks.photo, text: route.marks.text };
  }
  if (route.status !== undefined) {
    return marksFromLegacyStatus(route.status);
  }
  return emptyRouteMarks();
}

export function isValidSavedRoute(value: unknown): value is SavedRoute {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const route = value as Record<string, unknown>;
  const hasRequired =
    typeof route.id === 'string' &&
    typeof route.name === 'string' &&
    Array.isArray(route.waypoints) &&
    Array.isArray(route.geometry) &&
    typeof route.createdAt === 'string';

  if (!hasRequired) {
    return false;
  }

  if (route.marks !== undefined && !isRouteMarks(route.marks)) {
    return false;
  }

  if (
    route.status !== undefined &&
    !LEGACY_ROUTE_STATUSES.has(route.status as string) &&
    route.marks === undefined
  ) {
    return false;
  }

  if (route.imageFolder !== undefined) {
    if (typeof route.imageFolder !== 'string' || route.imageFolder.trim() === '') {
      return false;
    }
  }

  if (route.article !== undefined) {
    if (typeof route.article !== 'string' || route.article.length > ARTICLE_MAX_CHARS) {
      return false;
    }
    if (route.article.trim() === '') {
      delete route.article;
    }
  }

  if (route.research !== undefined) {
    const research = normalizeResearch(route.research);
    if (!research) {
      return false;
    }
    if (research.length === 0) {
      delete route.research;
    } else {
      route.research = research;
    }
  }

  if (route.aiGenerated !== undefined) {
    if (typeof route.aiGenerated !== 'boolean') {
      return false;
    }
    if (!route.aiGenerated) {
      delete route.aiGenerated;
    }
  }

  if (route.region !== undefined) {
    if (typeof route.region !== 'string') {
      return false;
    }
    const region = route.region.trim();
    if (region.length > REGION_MAX_CHARS) {
      return false;
    }
    if (region) {
      route.region = region;
    } else {
      delete route.region;
    }
  }

  route.marks = normalizeRouteMarks(route);
  delete route.status;

  for (const waypoint of route.waypoints as unknown[]) {
    if (!waypoint || typeof waypoint !== 'object') {
      return false;
    }
    const point = waypoint as Record<string, unknown>;
    if (point.link !== undefined && !WAYPOINT_LINKS.has(point.link as string)) {
      return false;
    }
    if (point.link === 'hike') {
      delete point.link;
    }
    if (point.overnight !== undefined && typeof point.overnight !== 'boolean') {
      return false;
    }
    if (point.overnight === false) {
      delete point.overnight;
    }
  }

  if (Array.isArray(route.segments)) {
    for (const segment of route.segments) {
      if (!segment || typeof segment !== 'object') {
        return false;
      }
      const seg = segment as Record<string, unknown>;
      if (seg.transit !== undefined && typeof seg.transit !== 'boolean') {
        return false;
      }
    }
  }

  return true;
}

export function elevationCacheKey(lat: number, lng: number): string {
  return `${lat.toFixed(6)},${lng.toFixed(6)}`;
}
