import { Injectable } from '@angular/core';
import { Subject } from 'rxjs';

/** Map actions started outside the map (sidebar, details header). */
export type MapCommand = { type: 'plan' } | { type: 'edit'; routeId: string };

@Injectable({ providedIn: 'root' })
export class MapCommandsService {
  readonly commands = new Subject<MapCommand>();

  /** Starts the existing flow for planning a new tour. */
  planNewTour(): void {
    this.commands.next({ type: 'plan' });
  }

  /** Opens a saved tour in the route editor. */
  editRoute(routeId: string): void {
    this.commands.next({ type: 'edit', routeId });
  }
}
