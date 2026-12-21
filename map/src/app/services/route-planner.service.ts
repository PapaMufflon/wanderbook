import { Injectable, computed, signal } from '@angular/core';
import { MapBounds } from '../models/road.model';
import {
  emptyRouteMarks,
  RouteGeometry,
  RouteMarks,
  RouteSegment,
  SavedRoute,
  Waypoint,
  WaypointLink,
} from '../models/route.model';
import { newUuid } from '../utils/id.utils';
import {
  isOvernightHut,
  overnightHutMessage,
  toggleOvernightHut,
} from '../utils/overnight-hut.utils';
import { RoadsService } from './roads.service';
import { RoutingService } from './routing.service';

export const ROUTE_MIN_ZOOM = 12;
const ROUTE_DEBOUNCE_MS = 200;

interface PlannerSnapshot {
  waypoints: Waypoint[];
}

/**
 * The draft route while planning or editing. Routing happens in the backend (RoutingService),
 * on the trails and roads in its database, so a route comes out the same as when the route
 * assistant edits it. Waypoints are placed where clicked and move onto the nearest trail or road
 * when the routing answer arrives.
 */
@Injectable({ providedIn: 'root' })
export class RoutePlannerService {
  readonly planning = signal(false);
  readonly preparing = signal(false);
  /** A routing request is under way; the draft line may be stale. */
  readonly routing = signal(false);
  readonly waypoints = signal<Waypoint[]>([]);
  readonly geometry = signal<[number, number][]>([]);
  readonly segments = signal<RouteSegment[]>([]);
  readonly statusMessage = signal<string | null>(null);
  readonly canUndo = signal(false);
  readonly canRedo = signal(false);
  readonly showNameDialog = signal(false);
  readonly editingRouteId = signal<string | null>(null);
  readonly editingRouteName = signal<string | null>(null);
  readonly editingRouteCreatedAt = signal<string | null>(null);
  readonly editingRouteMarks = signal<RouteMarks | null>(null);
  readonly editingRouteImageFolder = signal<string | null>(null);
  /** Sticky mode for the next waypoint hop. */
  readonly nextLinkMode = signal<WaypointLink>('hike');

  readonly hasDraft = computed(() => this.waypoints().length > 0);
  readonly isEditing = computed(() => this.editingRouteId() !== null);

  private undoStack: PlannerSnapshot[] = [];
  private redoStack: PlannerSnapshot[] = [];
  private routeGeneration = 0;
  private routeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private routeAbort: AbortController | null = null;
  /** The waypoints the current geometry was routed for; sent back so unchanged hops are kept. */
  private routedWaypoints: Waypoint[] = [];

  constructor(
    private readonly routingService: RoutingService,
    private readonly roads: RoadsService,
  ) {}

  setNextLinkMode(mode: WaypointLink): void {
    this.nextLinkMode.set(mode);
  }

  async preparePlanning(bounds: MapBounds, zoom: number): Promise<boolean> {
    if (zoom < ROUTE_MIN_ZOOM) {
      this.statusMessage.set(`Zum Starten einer Route näher heranzoomen (Stufe ${ROUTE_MIN_ZOOM}+).`);
      return false;
    }

    this.showRoads(bounds);
    this.clearEditMetadata();
    this.nextLinkMode.set('hike');
    this.planning.set(true);
    this.clearDraft(false);
    this.statusMessage.set('In die Karte klicken, um Wegpunkte auf Wegen oder Strassen zu setzen.');
    return true;
  }

  async preparePlanningAt(
    lat: number,
    lng: number,
    bounds: MapBounds,
    zoom: number,
  ): Promise<boolean> {
    if (zoom < ROUTE_MIN_ZOOM) {
      this.statusMessage.set(`Zum Starten einer Route näher heranzoomen (Stufe ${ROUTE_MIN_ZOOM}+).`);
      return false;
    }

    this.preparing.set(true);
    let first: Waypoint;
    try {
      const result = await this.routingService.route(
        [{ id: newUuid(), lat, lng }],
        null,
      );
      if (result.unsnapped.length > 0) {
        this.statusMessage.set('Kein Weg in der Nähe – einen Punkt höchstens 75 m neben einem Weg oder einer Strasse wählen.');
        return false;
      }
      first = result.waypoints[0];
    } catch (error) {
      this.statusMessage.set(error instanceof Error ? error.message : 'Routing fehlgeschlagen.');
      return false;
    } finally {
      this.preparing.set(false);
    }

    this.showRoads(bounds);
    this.clearEditMetadata();
    this.nextLinkMode.set('hike');
    this.planning.set(true);
    this.clearDraft(false);
    this.applyWaypoints([first]);
    this.statusMessage.set('Wegpunkt 1 gesetzt. In die Karte klicken, um weitere Wegpunkte zu setzen.');
    return true;
  }

  async prepareEditPlanning(
    route: SavedRoute,
    bounds: MapBounds,
    zoom: number,
  ): Promise<boolean> {
    if (zoom < ROUTE_MIN_ZOOM) {
      this.statusMessage.set(`Zum Bearbeiten einer Route näher heranzoomen (Stufe ${ROUTE_MIN_ZOOM}+).`);
      return false;
    }

    if (route.waypoints.length === 0) {
      this.statusMessage.set('Diese Route hat keine Wegpunkte zum Bearbeiten.');
      return false;
    }

    this.showRoads(bounds);
    this.editingRouteId.set(route.id);
    this.editingRouteName.set(route.name);
    this.editingRouteCreatedAt.set(route.createdAt);
    this.editingRouteMarks.set({ ...(route.marks ?? emptyRouteMarks()) });
    this.editingRouteImageFolder.set(route.imageFolder ?? null);
    this.nextLinkMode.set('hike');
    this.planning.set(true);
    this.clearDraft(false);

    // Start from the saved path as it is; only the hops you change get routed again.
    const waypoints = route.waypoints.map((waypoint) => ({ ...waypoint }));
    this.waypoints.set(waypoints);
    this.routedWaypoints = waypoints;
    this.geometry.set(route.geometry);
    this.segments.set(
      route.segments && route.segments.length > 0
        ? route.segments
        : [{ geometry: route.geometry, sacScale: 'unknown' }],
    );
    this.statusMessage.set(
      'Route bearbeiten: In die Karte klicken für neue Wegpunkte, ziehen zum Verschieben, Wegpunkt anklicken zum Löschen oder Hütte öffnen, um dort zu übernachten.',
    );
    return true;
  }

  cancelPlanning(): void {
    this.cancelPendingRouting();
    this.planning.set(false);
    this.preparing.set(false);
    this.showNameDialog.set(false);
    this.nextLinkMode.set('hike');
    this.clearEditMetadata();
    this.clearDraft(false);
    this.roads.clear();
    this.statusMessage.set(null);
  }

  openFinishDialog(): void {
    if (this.waypoints().length < 2) {
      this.statusMessage.set('Vor dem Abschliessen mindestens zwei Wegpunkte setzen.');
      return;
    }
    this.showNameDialog.set(true);
  }

  closeFinishDialog(): void {
    this.showNameDialog.set(false);
  }

  addWaypointAt(lat: number, lng: number): void {
    if (!this.planning()) {
      return;
    }

    const isFirst = this.waypoints().length === 0;
    const link: WaypointLink | undefined = isFirst ? undefined : this.nextLinkMode();

    this.pushUndoSnapshot();

    // Placed where clicked; the routing answer moves it onto the nearest trail or road.
    const waypoint: Waypoint = {
      id: newUuid(),
      lat,
      lng,
      ...(link === 'transit' ? { link: 'transit' as const } : {}),
    };

    const nextWaypoints = [...this.waypoints(), waypoint];
    this.applyWaypoints(nextWaypoints);

    this.statusMessage.set(
      link === 'transit'
        ? `Wegpunkt ${nextWaypoints.length} gesetzt (ÖV).`
        : `Wegpunkt ${nextWaypoints.length} gesetzt.`,
    );
  }

  setWaypointLink(id: string, link: WaypointLink): void {
    if (!this.planning()) {
      return;
    }

    const current = this.waypoints();
    const index = current.findIndex((waypoint) => waypoint.id === id);
    if (index <= 0) {
      return;
    }

    const existing = current[index];
    const nextLink = link === 'hike' ? undefined : link;
    if ((existing.link ?? 'hike') === (nextLink ?? 'hike')) {
      return;
    }

    this.pushUndoSnapshot();
    const nextWaypoints = current.map((waypoint, waypointIndex) => {
      if (waypointIndex !== index) {
        return waypoint;
      }

      const { link: _removed, ...rest } = waypoint;
      return nextLink ? { ...rest, link: nextLink } : rest;
    });
    this.applyWaypoints(nextWaypoints);
    this.statusMessage.set(
      nextLink === 'transit' ? 'Abschnitt mit ÖV.' : 'Abschnitt zu Fuss.',
    );
  }

  /** Mark or unmark a waypoint as the end of a day (overnight stop). */
  setWaypointOvernight(id: string, overnight: boolean): void {
    if (!this.planning()) {
      return;
    }

    const current = this.waypoints();
    const index = current.findIndex((waypoint) => waypoint.id === id);
    if (index <= 0 || (current[index].overnight === true) === overnight) {
      return;
    }

    this.pushUndoSnapshot();
    const nextWaypoints = current.map((waypoint, waypointIndex) => {
      if (waypointIndex !== index) {
        return waypoint;
      }
      const { overnight: _removed, ...rest } = waypoint;
      return overnight ? { ...rest, overnight: true } : rest;
    });
    // Same geometry: no re-routing needed, only the waypoint flags change.
    this.waypoints.set(nextWaypoints);
    this.updateHistoryFlags();
    this.statusMessage.set(
      overnight
        ? `Tag endet bei Wegpunkt ${index + 1} (Übernachtung).`
        : `Übernachtung bei Wegpunkt ${index + 1} entfernt.`,
    );
  }

  /** True when a waypoint at the hut at (lat, lng) is an overnight stop. */
  isOvernightHut(lat: number, lng: number): boolean {
    return isOvernightHut(this.waypoints(), lat, lng);
  }

  /** Make the hut at (lat, lng) an overnight stop, or stop being one (see toggleOvernightHut). */
  setOvernightHut(name: string, lat: number, lng: number): void {
    if (!this.planning()) {
      return;
    }

    const change = toggleOvernightHut(this.waypoints(), name, lat, lng);
    if (change.kind === 'toggled') {
      // Same geometry: no re-routing needed, only the waypoint flags change.
      this.pushUndoSnapshot();
      this.waypoints.set(change.waypoints);
    } else if (change.kind === 'inserted') {
      this.pushUndoSnapshot();
      this.applyWaypoints(change.waypoints);
    }
    this.statusMessage.set(overnightHutMessage(change, name));
  }

  removeWaypoint(id: string): void {
    if (!this.planning()) {
      return;
    }

    const current = this.waypoints();
    if (!current.some((waypoint) => waypoint.id === id)) {
      return;
    }

    this.pushUndoSnapshot();
    const nextWaypoints = current
      .filter((waypoint) => waypoint.id !== id)
      .map((waypoint, index) => {
        if (index === 0 && waypoint.link) {
          const { link: _removed, ...rest } = waypoint;
          return rest;
        }
        return waypoint;
      });
    this.applyWaypoints(nextWaypoints);
    this.statusMessage.set(
      nextWaypoints.length === 0
        ? 'Wegpunkt entfernt.'
        : `${nextWaypoints.length} waypoint${nextWaypoints.length === 1 ? '' : 's'} remaining.`,
    );
  }

  moveWaypointDuringDrag(id: string, lat: number, lng: number): void {
    if (!this.planning()) {
      return;
    }

    const current = this.waypoints();
    if (!current.some((waypoint) => waypoint.id === id)) {
      return;
    }

    const nextWaypoints = current.map((waypoint) =>
      waypoint.id === id ? { ...waypoint, lat, lng } : waypoint,
    );
    this.scheduleDebouncedRouting(nextWaypoints);
  }

  finishWaypointDrag(id: string, lat: number, lng: number): void {
    if (!this.planning()) {
      return;
    }

    this.pushUndoSnapshot();
    const nextWaypoints = this.waypoints().map((waypoint) =>
      waypoint.id === id ? { ...waypoint, lat, lng } : waypoint,
    );
    this.waypoints.set(nextWaypoints);
    this.scheduleDebouncedRouting(nextWaypoints);
  }

  undo(): void {
    const snapshot = this.undoStack.pop();
    if (!snapshot) {
      return;
    }

    this.cancelPendingRouting();
    this.redoStack.push({ waypoints: this.cloneWaypoints(this.waypoints()) });
    this.applyWaypoints(snapshot.waypoints, false);
    this.updateHistoryFlags();
  }

  redo(): void {
    const snapshot = this.redoStack.pop();
    if (!snapshot) {
      return;
    }

    this.cancelPendingRouting();
    this.undoStack.push({ waypoints: this.cloneWaypoints(this.waypoints()) });
    this.applyWaypoints(snapshot.waypoints, false);
    this.updateHistoryFlags();
  }

  buildSavedRoute(name: string): SavedRoute | null {
    const trimmed = name.trim();
    if (!trimmed || this.waypoints().length < 2 || !this.routeIsCurrent()) {
      return null;
    }

    const geometry = this.geometry();
    if (geometry.length < 2) {
      this.statusMessage.set(
        'Die Route ist unvollständig. Weitere Wegpunkte auf verbundenen Wegen oder Strassen setzen.',
      );
      return null;
    }

    return {
      id: newUuid(),
      name: trimmed,
      waypoints: this.waypoints().map(serializeWaypoint),
      geometry,
      segments: this.segments(),
      createdAt: new Date().toISOString(),
      marks: emptyRouteMarks(),
    };
  }

  saveEditedRoute(): SavedRoute | null {
    const id = this.editingRouteId();
    const name = this.editingRouteName();
    const createdAt = this.editingRouteCreatedAt();
    const marks = this.editingRouteMarks() ?? emptyRouteMarks();
    const imageFolder = this.editingRouteImageFolder();

    if (!id || !name || !createdAt || this.waypoints().length < 2 || !this.routeIsCurrent()) {
      return null;
    }

    const geometry = this.geometry();
    if (geometry.length < 2) {
      this.statusMessage.set(
        'Die Route ist unvollständig. Weitere Wegpunkte auf verbundenen Wegen oder Strassen setzen.',
      );
      return null;
    }

    const route: SavedRoute = {
      id,
      name,
      waypoints: this.waypoints().map(serializeWaypoint),
      geometry,
      segments: this.segments(),
      createdAt,
      marks: { ...marks },
    };

    if (imageFolder) {
      route.imageFolder = imageFolder;
    }

    return route;
  }

  completeSave(): void {
    this.cancelPendingRouting();
    this.planning.set(false);
    this.preparing.set(false);
    this.showNameDialog.set(false);
    this.nextLinkMode.set('hike');
    this.clearEditMetadata();
    this.clearDraft(false);
    this.roads.clear();
    this.statusMessage.set(null);
  }

  /** False (with a status message) while the line does not match the waypoints yet. */
  private routeIsCurrent(): boolean {
    if (this.routing() || this.routeDebounceTimer) {
      this.statusMessage.set('Route wird noch berechnet – gleich nochmals versuchen.');
      return false;
    }
    return true;
  }

  /** Loads the roads around the view for display; routing does not wait for them. */
  private showRoads(bounds: MapBounds): void {
    this.roads.fetchForBounds(bounds).catch(() => undefined);
  }

  private clearDraft(updateHistory: boolean): void {
    this.cancelPendingRouting();
    this.waypoints.set([]);
    this.routedWaypoints = [];
    this.geometry.set([]);
    this.segments.set([]);
    this.undoStack = [];
    this.redoStack = [];
    if (updateHistory) {
      this.updateHistoryFlags();
    } else {
      this.canUndo.set(false);
      this.canRedo.set(false);
    }
  }

  private clearEditMetadata(): void {
    this.editingRouteId.set(null);
    this.editingRouteName.set(null);
    this.editingRouteCreatedAt.set(null);
    this.editingRouteMarks.set(null);
    this.editingRouteImageFolder.set(null);
  }

  private pushUndoSnapshot(): void {
    this.undoStack.push({ waypoints: this.cloneWaypoints(this.waypoints()) });
    this.redoStack = [];
    this.updateHistoryFlags();
  }

  private applyWaypoints(waypoints: Waypoint[], updateHistory = true): void {
    this.cancelPendingRouting();
    this.waypoints.set(waypoints);
    void this.computeRoute(waypoints);

    if (updateHistory) {
      this.updateHistoryFlags();
    }
  }

  private scheduleDebouncedRouting(waypoints: Waypoint[]): void {
    this.cancelPendingRouting();
    const generation = this.routeGeneration;

    this.routeDebounceTimer = setTimeout(() => {
      this.routeDebounceTimer = null;
      if (generation === this.routeGeneration) {
        void this.computeRoute(waypoints);
      }
    }, ROUTE_DEBOUNCE_MS);
  }

  /** Drops a scheduled or running routing request; its answer is ignored. */
  private cancelPendingRouting(): void {
    this.routeGeneration += 1;
    if (this.routeDebounceTimer) {
      clearTimeout(this.routeDebounceTimer);
      this.routeDebounceTimer = null;
    }
    this.routeAbort?.abort();
    this.routeAbort = null;
    this.routing.set(false);
  }

  private async computeRoute(waypoints: Waypoint[]): Promise<void> {
    if (waypoints.length === 0) {
      this.routedWaypoints = [];
      this.geometry.set([]);
      this.segments.set([]);
      return;
    }

    this.routeAbort?.abort();
    const abort = new AbortController();
    this.routeAbort = abort;
    const generation = this.routeGeneration;
    const previous: RouteGeometry | null =
      this.routedWaypoints.length > 1
        ? { waypoints: this.routedWaypoints, geometry: this.geometry(), segments: this.segments() }
        : null;

    this.routing.set(true);
    try {
      const result = await this.routingService.route(
        waypoints.map(serializeWaypoint),
        previous,
        abort.signal,
      );
      if (generation !== this.routeGeneration || abort.signal.aborted) {
        return;
      }

      if (waypoints.length === 1 && result.unsnapped.length > 0) {
        // A route has to start on a trail or road.
        this.waypoints.set([]);
        this.routedWaypoints = [];
        this.geometry.set([]);
        this.segments.set([]);
        this.statusMessage.set('Kein Weg in der Nähe – höchstens 75 m neben einem Weg oder einer Strasse klicken.');
        return;
      }

      // Move each waypoint onto the point it was routed from, unless it moved again meanwhile.
      const sent = new Map(waypoints.map((waypoint) => [waypoint.id, waypoint]));
      const routed = new Map(result.waypoints.map((waypoint) => [waypoint.id, waypoint]));
      this.waypoints.update((current) =>
        current.map((waypoint) => {
          const asSent = sent.get(waypoint.id);
          const snapped = routed.get(waypoint.id);
          if (!asSent || !snapped || asSent.lat !== waypoint.lat || asSent.lng !== waypoint.lng) {
            return waypoint;
          }
          return { ...waypoint, lat: snapped.lat, lng: snapped.lng };
        }),
      );
      this.routedWaypoints = result.waypoints;
      this.geometry.set(result.geometry);
      this.segments.set(result.segments);
      if (result.unsnapped.length > 0) {
        const which = result.unsnapped.join(', ');
        this.statusMessage.set(
          `${result.unsnapped.length > 1 ? `Waypoints ${which} are` : `Waypoint ${which} is`} more than 75 m from any trail or road — connected directly.`,
        );
      } else if (result.straightHops.length > 0) {
        this.statusMessage.set(
          'Einige Abschnitte hatten keine Weg- oder Strassenverbindung – Wegpunkte direkt verbunden.',
        );
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        this.statusMessage.set(error instanceof Error ? error.message : 'Routing fehlgeschlagen.');
      }
    } finally {
      if (this.routeAbort === abort) {
        this.routeAbort = null;
        this.routing.set(false);
      }
    }
  }

  private updateHistoryFlags(): void {
    this.canUndo.set(this.undoStack.length > 0);
    this.canRedo.set(this.redoStack.length > 0);
  }

  private cloneWaypoints(waypoints: Waypoint[]): Waypoint[] {
    return waypoints.map((waypoint) => ({ ...waypoint }));
  }
}

function serializeWaypoint(waypoint: Waypoint): Waypoint {
  const serialized: Waypoint = {
    id: waypoint.id,
    lat: waypoint.lat,
    lng: waypoint.lng,
  };
  if (waypoint.link === 'transit') {
    serialized.link = 'transit';
  }
  if (waypoint.overnight) {
    serialized.overnight = true;
  }
  return serialized;
}
