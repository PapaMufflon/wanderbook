import { Injectable, signal } from '@angular/core';
import { SavedRoute } from '../models/route.model';

const STORAGE_KEY = 'wanderbook.map.routes';

@Injectable({ providedIn: 'root' })
export class SavedRoutesService {
  readonly routes = signal<SavedRoute[]>([]);
  readonly selectedRouteId = signal<string | null>(null);

  constructor() {
    this.loadFromStorage();
  }

  saveRoute(route: SavedRoute): void {
    this.routes.update((routes) => [...routes, route]);
    this.persist();
  }

  updateRoute(route: SavedRoute): void {
    this.routes.update((routes) =>
      routes.map((existing) => (existing.id === route.id ? route : existing)),
    );
    this.persist();
  }

  deleteRoute(id: string): void {
    this.routes.update((routes) => routes.filter((route) => route.id !== id));
    if (this.selectedRouteId() === id) {
      this.selectedRouteId.set(null);
    }
    this.persist();
  }

  selectRoute(id: string | null): void {
    this.selectedRouteId.set(id);
  }

  private loadFromStorage(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        return;
      }

      const parsed = JSON.parse(raw) as SavedRoute[];
      if (!Array.isArray(parsed)) {
        return;
      }

      this.routes.set(parsed.filter(this.isValidRoute));
    } catch {
      this.routes.set([]);
    }
  }

  private persist(): void {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this.routes()));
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
