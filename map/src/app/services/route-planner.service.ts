import { Injectable, computed, signal } from '@angular/core';
import { MapBounds } from '../models/road.model';
import { SavedRoute, RouteSegment, Waypoint } from '../models/route.model';
import { OverpassRoadsService } from './overpass-roads.service';
import { TrailGraphService } from './trail-graph.service';

export const ROUTE_MIN_ZOOM = 12;
const ROUTE_DEBOUNCE_MS = 200;

interface PlannerWaypoint extends Waypoint {
  /** Cleared while dragging so routing re-snaps to the pointer position. */
  nodeId?: number;
}

interface PlannerSnapshot {
  waypoints: PlannerWaypoint[];
}

@Injectable({ providedIn: 'root' })
export class RoutePlannerService {
  readonly planning = signal(false);
  readonly preparing = signal(false);
  readonly waypoints = signal<PlannerWaypoint[]>([]);
  readonly geometry = signal<[number, number][]>([]);
  readonly segments = signal<RouteSegment[]>([]);
  readonly statusMessage = signal<string | null>(null);
  readonly canUndo = signal(false);
  readonly canRedo = signal(false);
  readonly showNameDialog = signal(false);
  readonly editingRouteId = signal<string | null>(null);
  readonly editingRouteName = signal<string | null>(null);
  readonly editingRouteCreatedAt = signal<string | null>(null);

  readonly hasDraft = computed(() => this.waypoints().length > 0);
  readonly isEditing = computed(() => this.editingRouteId() !== null);

  private undoStack: PlannerSnapshot[] = [];
  private redoStack: PlannerSnapshot[] = [];
  private routeGeneration = 0;
  private routeDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly trailGraph: TrailGraphService,
    private readonly overpassRoads: OverpassRoadsService,
  ) {}

  async preparePlanning(bounds: MapBounds, zoom: number): Promise<boolean> {
    if (!this.trailGraph.ready()) {
      this.statusMessage.set('Trail graph is still loading — try again in a moment.');
      return false;
    }

    if (zoom < ROUTE_MIN_ZOOM) {
      this.statusMessage.set(`Zoom in closer (level ${ROUTE_MIN_ZOOM}+) before starting a route.`);
      return false;
    }

    return this.prepareWithRoads(bounds, () => {
      this.clearEditMetadata();
      this.planning.set(true);
      this.clearDraft(false);
      this.statusMessage.set('Click the map to add waypoints on trails or roads.');
    });
  }

  async preparePlanningAt(
    lat: number,
    lng: number,
    bounds: MapBounds,
    zoom: number,
  ): Promise<boolean> {
    if (!this.trailGraph.ready()) {
      this.statusMessage.set('Trail graph is still loading — try again in a moment.');
      return false;
    }

    if (zoom < ROUTE_MIN_ZOOM) {
      this.statusMessage.set(`Zoom in closer (level ${ROUTE_MIN_ZOOM}+) before starting a route.`);
      return false;
    }

    const prepared = await this.prepareWithRoads(bounds, () => undefined);
    if (!prepared) {
      return false;
    }

    const snap = this.trailGraph.snap(lat, lng);
    if (!snap) {
      this.statusMessage.set('No path nearby — pick a point within 75 m of a trail or road.');
      return false;
    }

    this.clearEditMetadata();
    this.planning.set(true);
    this.clearDraft(false);

    const waypoint: PlannerWaypoint = {
      id: crypto.randomUUID(),
      lat: snap.lat,
      lng: snap.lng,
      nodeId: snap.nodeId,
    };

    this.applyWaypoints([waypoint]);
    this.statusMessage.set('Waypoint 1 set. Click the map to add more waypoints.');
    return true;
  }

  async prepareEditPlanning(
    route: SavedRoute,
    bounds: MapBounds,
    zoom: number,
  ): Promise<boolean> {
    if (!this.trailGraph.ready()) {
      this.statusMessage.set('Trail graph is still loading — try again in a moment.');
      return false;
    }

    if (zoom < ROUTE_MIN_ZOOM) {
      this.statusMessage.set(`Zoom in closer (level ${ROUTE_MIN_ZOOM}+) before editing a route.`);
      return false;
    }

    if (route.waypoints.length === 0) {
      this.statusMessage.set('This route has no waypoints to edit.');
      return false;
    }

    const prepared = await this.prepareWithRoads(bounds, () => undefined);
    if (!prepared) {
      return false;
    }

    const plannerWaypoints: PlannerWaypoint[] = [];

    for (const waypoint of route.waypoints) {
      const snap = this.trailGraph.snap(waypoint.lat, waypoint.lng);
      if (!snap) {
        this.statusMessage.set(
          'Could not snap a saved waypoint to the trail graph — try zooming in closer.',
        );
        return false;
      }

      plannerWaypoints.push({
        id: waypoint.id,
        lat: snap.lat,
        lng: snap.lng,
        nodeId: snap.nodeId,
      });
    }

    this.editingRouteId.set(route.id);
    this.editingRouteName.set(route.name);
    this.editingRouteCreatedAt.set(route.createdAt);
    this.planning.set(true);
    this.clearDraft(false);
    this.applyWaypoints(plannerWaypoints);
    this.statusMessage.set(
      'Editing route. Click the map to add waypoints, drag to move, or click a waypoint to delete.',
    );
    return true;
  }

  cancelPlanning(): void {
    this.cancelPendingRouting();
    this.planning.set(false);
    this.preparing.set(false);
    this.showNameDialog.set(false);
    this.clearEditMetadata();
    this.clearDraft(false);
    this.statusMessage.set(null);
  }

  openFinishDialog(): void {
    if (this.waypoints().length < 2) {
      this.statusMessage.set('Add at least two waypoints before finishing.');
      return;
    }
    this.showNameDialog.set(true);
  }

  closeFinishDialog(): void {
    this.showNameDialog.set(false);
  }

  addWaypointAt(lat: number, lng: number): void {
    if (!this.planning() || !this.trailGraph.ready() || this.trailGraph.extending()) {
      return;
    }

    const snap = this.trailGraph.snap(lat, lng);
    if (!snap) {
      this.statusMessage.set('No path nearby — click within 75 m of a trail or road.');
      return;
    }

    this.pushUndoSnapshot();

    const waypoint: PlannerWaypoint = {
      id: crypto.randomUUID(),
      lat: snap.lat,
      lng: snap.lng,
      nodeId: snap.nodeId,
    };

    const nextWaypoints = [...this.waypoints(), waypoint];
    this.applyWaypoints(nextWaypoints);
    this.statusMessage.set(`Waypoint ${nextWaypoints.length} added.`);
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
    const nextWaypoints = current.filter((waypoint) => waypoint.id !== id);
    this.applyWaypoints(nextWaypoints);
    this.statusMessage.set(
      nextWaypoints.length === 0
        ? 'Waypoint removed.'
        : `${nextWaypoints.length} waypoint${nextWaypoints.length === 1 ? '' : 's'} remaining.`,
    );
  }

  moveWaypointDuringDrag(id: string, lat: number, lng: number): void {
    if (!this.planning()) {
      return;
    }

    const current = this.waypoints();
    const index = current.findIndex((waypoint) => waypoint.id === id);
    if (index === -1) {
      return;
    }

    const nextWaypoints = current.map((waypoint) => {
      if (waypoint.id !== id) {
        return waypoint;
      }

      return { id: waypoint.id, lat, lng };
    });

    this.scheduleDebouncedRouting(nextWaypoints);
  }

  finishWaypointDrag(id: string, lat: number, lng: number): void {
    if (!this.planning()) {
      return;
    }

    this.pushUndoSnapshot();

    const snap = this.trailGraph.snap(lat, lng);
    const nextWaypoints = this.waypoints().map((waypoint) => {
      if (waypoint.id !== id) {
        return waypoint;
      }

      if (!snap) {
        return { id: waypoint.id, lat, lng };
      }

      return {
        id: waypoint.id,
        lat: snap.lat,
        lng: snap.lng,
        nodeId: snap.nodeId,
      };
    });

    this.waypoints.set(nextWaypoints);

    if (!snap) {
      this.statusMessage.set('No path nearby — drop within 75 m of a trail or road.');
    }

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
    if (!trimmed || this.waypoints().length < 2) {
      return null;
    }

    const geometry = this.geometry();
    if (geometry.length < 2) {
      this.statusMessage.set(
        'Route geometry is incomplete. Add more waypoints on connected trails or roads.',
      );
      return null;
    }

    return {
      id: crypto.randomUUID(),
      name: trimmed,
      waypoints: this.waypoints().map(({ id, lat, lng }) => ({ id, lat, lng })),
      geometry,
      segments: this.segments(),
      createdAt: new Date().toISOString(),
    };
  }

  saveEditedRoute(): SavedRoute | null {
    const id = this.editingRouteId();
    const name = this.editingRouteName();
    const createdAt = this.editingRouteCreatedAt();

    if (!id || !name || !createdAt || this.waypoints().length < 2) {
      return null;
    }

    const geometry = this.geometry();
    if (geometry.length < 2) {
      this.statusMessage.set(
        'Route geometry is incomplete. Add more waypoints on connected trails or roads.',
      );
      return null;
    }

    return {
      id,
      name,
      waypoints: this.waypoints().map(({ id: waypointId, lat, lng }) => ({
        id: waypointId,
        lat,
        lng,
      })),
      geometry,
      segments: this.segments(),
      createdAt,
    };
  }

  completeSave(): void {
    this.cancelPendingRouting();
    this.planning.set(false);
    this.preparing.set(false);
    this.showNameDialog.set(false);
    this.clearEditMetadata();
    this.clearDraft(false);
    this.statusMessage.set(null);
  }

  private async prepareWithRoads(
    bounds: MapBounds,
    onSuccess: () => void,
  ): Promise<boolean> {
    this.preparing.set(true);
    this.statusMessage.set('Downloading local roads…');

    try {
      const roadFeatures = await this.overpassRoads.fetchForBounds(bounds);
      await this.trailGraph.extend(
        roadFeatures.map((feature) => ({
          geometry: feature.geometry,
          sacScale: 'road' as const,
        })),
      );
      onSuccess();
      return true;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to download local roads for routing.';
      this.statusMessage.set(message);
      return false;
    } finally {
      this.preparing.set(false);
    }
  }

  private clearDraft(updateHistory: boolean): void {
    this.cancelPendingRouting();
    this.waypoints.set([]);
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
  }

  private pushUndoSnapshot(): void {
    this.undoStack.push({ waypoints: this.cloneWaypoints(this.waypoints()) });
    this.redoStack = [];
    this.updateHistoryFlags();
  }

  private applyWaypoints(waypoints: PlannerWaypoint[], updateHistory = true): void {
    this.cancelPendingRouting();
    this.waypoints.set(waypoints);
    this.computeRoute(waypoints);

    if (updateHistory) {
      this.updateHistoryFlags();
    }
  }

  private scheduleDebouncedRouting(waypoints: PlannerWaypoint[]): void {
    this.routeGeneration += 1;
    const generation = this.routeGeneration;

    if (this.routeDebounceTimer) {
      clearTimeout(this.routeDebounceTimer);
    }

    this.routeDebounceTimer = setTimeout(() => {
      this.routeDebounceTimer = null;
      if (generation !== this.routeGeneration) {
        return;
      }
      this.computeRoute(waypoints);
    }, ROUTE_DEBOUNCE_MS);
  }

  private cancelPendingRouting(): void {
    this.routeGeneration += 1;
    if (this.routeDebounceTimer) {
      clearTimeout(this.routeDebounceTimer);
      this.routeDebounceTimer = null;
    }
  }

  private computeRoute(waypoints: PlannerWaypoint[]): void {
    if (waypoints.length === 0) {
      this.geometry.set([]);
      this.segments.set([]);
      return;
    }

    if (waypoints.length === 1) {
      const point: [number, number] = [waypoints[0].lat, waypoints[0].lng];
      this.geometry.set([point]);
      this.segments.set([{ geometry: [point], sacScale: 'unknown' }]);
      return;
    }

    const result = this.trailGraph.routeThroughWaypoints(waypoints);
    this.geometry.set(result.found ? result.geometry : []);
    this.segments.set(result.found ? result.segments : []);
    if (!result.found) {
      this.statusMessage.set(
        'Could not route between waypoints — trails or roads may be disconnected.',
      );
    }
  }

  private updateHistoryFlags(): void {
    this.canUndo.set(this.undoStack.length > 0);
    this.canRedo.set(this.redoStack.length > 0);
  }

  private cloneWaypoints(waypoints: PlannerWaypoint[]): PlannerWaypoint[] {
    return waypoints.map((waypoint) => ({ ...waypoint }));
  }
}
