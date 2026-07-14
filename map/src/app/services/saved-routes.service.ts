import { Injectable, signal } from '@angular/core';
import { API_BASE } from '../api-base';
import { SavedRoute } from '../models/route.model';

const STORAGE_KEY = 'wanderbook.map.routes';

@Injectable({ providedIn: 'root' })
export class SavedRoutesService {
  readonly routes = signal<SavedRoute[]>([]);
  readonly selectedRouteId = signal<string | null>(null);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);

  private loadPromise: Promise<void> | null = null;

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
      throw new Error(`Failed to save route (${response.status})`);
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
      throw new Error(`Failed to update route (${response.status})`);
    }

    this.routes.update((routes) =>
      routes.map((existing) => (existing.id === route.id ? route : existing)),
    );
  }

  async deleteRoute(id: string): Promise<void> {
    const response = await fetch(`${API_BASE}/routes/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(`Failed to delete route (${response.status})`);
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
        throw new Error(`Failed to load routes (${response.status})`);
      }

      const parsed = (await response.json()) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error('Invalid routes response');
      }

      let routes = parsed.filter(this.isValidRoute);

      if (routes.length === 0) {
        routes = await this.migrateFromLocalStorage();
      }

      this.routes.set(routes);
    } catch (err) {
      this.routes.set([]);
      this.error.set(err instanceof Error ? err.message : 'Failed to load routes');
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

    const route = value as SavedRoute;
    return (
      typeof route.id === 'string' &&
      typeof route.name === 'string' &&
      Array.isArray(route.waypoints) &&
      Array.isArray(route.geometry) &&
      typeof route.createdAt === 'string'
    );
  }
}
