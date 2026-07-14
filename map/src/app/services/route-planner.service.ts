import { Injectable, computed, signal } from '@angular/core';
import { MapBounds } from '../models/road.model';
import { SavedRoute, Waypoint } from '../models/route.model';
import { OverpassRoadsService } from './overpass-roads.service';
import { TrailGraphService } from './trail-graph.service';

export const ROUTE_MIN_ZOOM = 12;

interface PlannerWaypoint extends Waypoint {
  nodeId: number;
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
  readonly statusMessage = signal<string | null>(null);
  readonly canUndo = signal(false);
  readonly canRedo = signal(false);
  readonly showNameDialog = signal(false);

  readonly hasDraft = computed(() => this.waypoints().length > 0);

  private undoStack: PlannerSnapshot[] = [];
  private redoStack: PlannerSnapshot[] = [];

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

  cancelPlanning(): void {
    this.planning.set(false);
    this.preparing.set(false);
    this.showNameDialog.set(false);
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

  undo(): void {
    const snapshot = this.undoStack.pop();
    if (!snapshot) {
      return;
    }

    this.redoStack.push({ waypoints: this.cloneWaypoints(this.waypoints()) });
    this.applyWaypoints(snapshot.waypoints, false);
    this.updateHistoryFlags();
  }

  redo(): void {
    const snapshot = this.redoStack.pop();
    if (!snapshot) {
      return;
    }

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
      createdAt: new Date().toISOString(),
    };
  }

  completeSave(): void {
    this.planning.set(false);
    this.preparing.set(false);
    this.showNameDialog.set(false);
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
      await this.trailGraph.extend(roadFeatures);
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
    this.waypoints.set([]);
    this.geometry.set([]);
    this.undoStack = [];
    this.redoStack = [];
    if (updateHistory) {
      this.updateHistoryFlags();
    } else {
      this.canUndo.set(false);
      this.canRedo.set(false);
    }
  }

  private pushUndoSnapshot(): void {
    this.undoStack.push({ waypoints: this.cloneWaypoints(this.waypoints()) });
    this.redoStack = [];
    this.updateHistoryFlags();
  }

  private applyWaypoints(waypoints: PlannerWaypoint[], updateHistory = true): void {
    this.waypoints.set(waypoints);

    if (waypoints.length === 0) {
      this.geometry.set([]);
    } else if (waypoints.length === 1) {
      this.geometry.set([[waypoints[0].lat, waypoints[0].lng]]);
    } else {
      const result = this.trailGraph.routeThroughWaypoints(waypoints);
      this.geometry.set(result.found ? result.geometry : []);
      if (!result.found) {
        this.statusMessage.set('Could not route between waypoints — trails or roads may be disconnected.');
      }
    }

    if (updateHistory) {
      this.updateHistoryFlags();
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
