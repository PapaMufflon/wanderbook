import { Injectable, signal } from '@angular/core';

/** A spot on the open tour that the pointer is over, in the altitude profile or on the map. */
export interface RouteHoverPoint {
  lat: number;
  lng: number;
  /** Who set it: each side shows the other's point and its own pointer position. */
  source: 'profile' | 'map';
}

/** Links the tour detail view's altitude profile and the map: hover one, see the spot on the other. */
@Injectable({ providedIn: 'root' })
export class RouteHoverService {
  readonly point = signal<RouteHoverPoint | null>(null);

  set(point: RouteHoverPoint): void {
    const current = this.point();
    if (
      current &&
      current.source === point.source &&
      current.lat === point.lat &&
      current.lng === point.lng
    ) {
      return;
    }
    this.point.set(point);
  }

  clear(source: RouteHoverPoint['source']): void {
    if (this.point()?.source === source) {
      this.point.set(null);
    }
  }
}
