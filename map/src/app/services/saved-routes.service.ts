import { Injectable, signal } from '@angular/core';
import { API_BASE } from '../api-base';
import {
  ARTICLE_MAX_CHARS,
  isWaypointLink,
  normalizeRouteMarks,
  REGION_MAX_CHARS,
  ResearchItem,
  RouteGeometry,
  SavedRoute,
  isRouteMarks,
} from '../models/route.model';
import { normalizeResearch } from '../utils/outline.utils';

const STORAGE_KEY = 'wanderbook.map.routes';

@Injectable({ providedIn: 'root' })
export class SavedRoutesService {
  readonly routes = signal<SavedRoute[]>([]);
  readonly selectedRouteId = signal<string | null>(null);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);

  private loadPromise: Promise<void> | null = null;
  private patchQueue: Promise<unknown> = Promise.resolve();

  constructor() {
    this.loadPromise = this.loadFromApi();
  }

  whenReady(): Promise<void> {
    return this.loadPromise ?? Promise.resolve();
  }

  async saveRoute(route: SavedRoute): Promise<void> {
    const response = await fetch(`${API_BASE}/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(route),
    });
    if (!response.ok) {
      throw new Error(`Route nicht gespeichert (${response.status})`);
    }

    this.routes.update((routes) => [...routes, route]);
  }

  async updateRoute(route: SavedRoute): Promise<void> {
    const response = await fetch(`${API_BASE}/routes/${encodeURIComponent(route.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(route),
    });
    if (!response.ok) {
      throw new Error(`Route nicht gespeichert (${response.status})`);
    }

    this.routes.update((routes) =>
      routes.map((existing) => (existing.id === route.id ? route : existing)),
    );
  }

  /**
   * Applies `patch` to the latest stored version of a route and persists it.
   * Patches are serialized, so concurrent edits (e.g. article autosave + rename)
   * never overwrite each other with stale copies.
   */
  patchRoute(id: string, patch: (route: SavedRoute) => SavedRoute): Promise<SavedRoute> {
    const run = async (): Promise<SavedRoute> => {
      const current = this.routes().find((route) => route.id === id);
      if (!current) {
        throw new Error('Tour nicht gefunden');
      }
      const next = patch(current);
      await this.updateRoute(next);
      return next;
    };
    return this.enqueue(run);
  }

  /**
   * Saves only the article text (no geometry round-trip). Queued with the other
   * patches so a concurrent full-route update can't resurrect an older article.
   */
  saveArticle(id: string, article: string): Promise<void> {
    return this.enqueue(async () => {
      const response = await fetch(`${API_BASE}/routes/${encodeURIComponent(id)}/article`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ article }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Nicht gespeichert (${response.status})`);
      }

      const trimmed = article.trim() ? article : undefined;
      this.routes.update((routes) =>
        routes.map((route) => {
          if (route.id !== id || route.article === trimmed) {
            return route;
          }
          const next: SavedRoute = { ...route };
          if (trimmed === undefined) {
            delete next.article;
          } else {
            next.article = trimmed;
          }
          return next;
        }),
      );
    });
  }

  /** Saves only the research outline; queued with the other patches like {@link saveArticle}. */
  saveResearch(id: string, research: ResearchItem[]): Promise<void> {
    return this.enqueue(async () => {
      const response = await fetch(`${API_BASE}/routes/${encodeURIComponent(id)}/research`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ research }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Recherche nicht gespeichert (${response.status})`);
      }

      this.setLocalResearch(id, research);
    });
  }

  /**
   * Takes research the backend already saved (the research assistant's edits) into the local
   * copy, so later full-route saves don't write the old outline back.
   */
  setLocalResearch(id: string, research: ResearchItem[]): void {
    this.routes.update((routes) =>
      routes.map((route) => {
        if (route.id !== id) {
          return route;
        }
        const next: SavedRoute = { ...route };
        if (research.length === 0) {
          delete next.research;
        } else {
          next.research = research;
        }
        return next;
      }),
    );
  }

  /** Shows a name while it is being typed, before it is saved. */
  setLocalName(id: string, name: string): void {
    this.routes.update((routes) =>
      routes.map((route) => (route.id === id && route.name !== name ? { ...route, name } : route)),
    );
  }

  /** Takes a route path the backend already saved (a route assistant edit) into the local copy. */
  setLocalGeometry(id: string, change: RouteGeometry): void {
    this.routes.update((routes) =>
      routes.map((route) =>
        route.id === id
          ? { ...route, waypoints: change.waypoints, geometry: change.geometry, segments: change.segments }
          : route,
      ),
    );
  }

  /**
   * Puts tours under a region heading (null: none): shown right away, saved after. On failure
   * the tours that were not saved get their old region back and the promise rejects.
   */
  setRegion(ids: readonly string[], region: string | null): Promise<void> {
    const wanted = new Set(ids);
    const previous = new Map<string, string | undefined>();
    const withRegion = (route: SavedRoute, value: string | undefined): SavedRoute => {
      const next: SavedRoute = { ...route };
      if (value === undefined) {
        delete next.region;
      } else {
        next.region = value;
      }
      return next;
    };
    const value = region?.trim() || undefined;
    this.routes.update((routes) =>
      routes.map((route) => {
        if (!wanted.has(route.id) || route.region === value) {
          return route;
        }
        previous.set(route.id, route.region);
        return withRegion(route, value);
      }),
    );
    if (previous.size === 0) {
      return Promise.resolve();
    }
    return this.enqueue(async () => {
      const pending = new Set(previous.keys());
      try {
        for (const id of previous.keys()) {
          const current = this.routes().find((route) => route.id === id);
          if (current) {
            await this.updateRoute(current);
          }
          pending.delete(id);
        }
      } catch (err) {
        this.routes.update((routes) =>
          routes.map((route) =>
            pending.has(route.id) && route.region === value
              ? withRegion(route, previous.get(route.id))
              : route,
          ),
        );
        throw err;
      }
    });
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.patchQueue.then(run, run);
    this.patchQueue = result.catch(() => undefined);
    return result;
  }

  /**
   * Sets the book order of the tours: shown right away, saved after; on failure the old order
   * comes back and the promise rejects.
   */
  setOrder(ids: string[]): Promise<void> {
    const previous = this.routes();
    const byId = new Map(previous.map((route) => [route.id, route]));
    this.routes.set(ids.map((id) => byId.get(id)).filter((route): route is SavedRoute => !!route));
    return this.enqueue(async () => {
      const response = await fetch(`${API_BASE}/routes/order`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      if (!response.ok) {
        this.routes.set(previous);
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Reihenfolge nicht gespeichert (${response.status})`);
      }
    });
  }

  async deleteRoute(id: string): Promise<void> {
    const response = await fetch(`${API_BASE}/routes/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(`Tour konnte nicht gelöscht werden (${response.status})`);
    }

    this.routes.update((routes) => routes.filter((route) => route.id !== id));
    if (this.selectedRouteId() === id) {
      this.selectedRouteId.set(null);
    }
  }

  selectRoute(id: string | null): void {
    this.selectedRouteId.set(id);
  }

  private async loadFromApi(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);

    try {
      const response = await fetch(`${API_BASE}/routes`);
      if (!response.ok) {
        throw new Error(`Touren konnten nicht geladen werden (${response.status})`);
      }

      const parsed = (await response.json()) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error('Ungültige Antwort beim Laden der Touren');
      }

      let routes = parsed.filter(this.isValidRoute);

      if (routes.length === 0) {
        routes = await this.migrateFromLocalStorage();
      }

      // The backend sends the tours in book order.
      this.routes.set(routes);
    } catch (err) {
      this.routes.set([]);
      this.error.set(err instanceof Error ? err.message : 'Touren konnten nicht geladen werden');
    } finally {
      this.loading.set(false);
    }
  }

  private async migrateFromLocalStorage(): Promise<SavedRoute[]> {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        return [];
      }

      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        return [];
      }

      const localRoutes = parsed.filter(this.isValidRoute);
      if (localRoutes.length === 0) {
        return [];
      }

      const migrated: SavedRoute[] = [];
      for (const route of localRoutes) {
        const response = await fetch(`${API_BASE}/routes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(route),
        });
        if (response.ok || response.status === 409) {
          migrated.push(route);
        }
      }

      if (migrated.length === localRoutes.length) {
        localStorage.removeItem(STORAGE_KEY);
      }

      return migrated;
    } catch {
      return [];
    }
  }

  private isValidRoute(value: unknown): value is SavedRoute {
    if (!value || typeof value !== 'object') {
      return false;
    }

    const route = value as SavedRoute & { status?: unknown; marks?: unknown };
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

    const legacyStatuses = new Set(['hike', 'photos', 'text', 'done']);
    if (
      route.status !== undefined &&
      !legacyStatuses.has(route.status as string) &&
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
      if (typeof route.region !== 'string' || route.region.trim().length > REGION_MAX_CHARS) {
        return false;
      }
      const region = route.region.trim();
      if (region) {
        route.region = region;
      } else {
        delete route.region;
      }
    }

    route.marks = normalizeRouteMarks(route);
    delete (route as { status?: unknown }).status;

    for (const waypoint of route.waypoints) {
      if (!waypoint || typeof waypoint !== 'object') {
        return false;
      }
      const point = waypoint as { link?: unknown };
      if (point.link !== undefined && !isWaypointLink(point.link)) {
        return false;
      }
      if (point.link === 'hike') {
        delete point.link;
      }
    }

    if (Array.isArray(route.segments)) {
      for (const segment of route.segments) {
        if (!segment || typeof segment !== 'object') {
          return false;
        }
        const seg = segment as { transit?: unknown };
        if (seg.transit !== undefined && typeof seg.transit !== 'boolean') {
          return false;
        }
      }
    }

    return true;
  }
}
