import { Injectable, computed, signal } from '@angular/core';
import { SavedRoute, Waypoint } from '../models/route.model';
import { TrailGraphService } from './trail-graph.service';

interface PlannerWaypoint extends Waypoint {
  nodeId: number;
}

interface PlannerSnapshot {
  waypoints: PlannerWaypoint[];
}

@Injectable({ providedIn: 'root' })
export class RoutePlannerService {
  readonly planning = signal(false);
  readonly waypoints = signal<PlannerWaypoint[]>([]);
  readonly geometry = signal<[number, number][]>([]);
  readonly statusMessage = signal<string | null>(null);
  readonly canUndo = signal(false);
  readonly canRedo = signal(false);
  readonly showNameDialog = signal(false);

  readonly hasDraft = computed(() => this.waypoints().length > 0);

  private undoStack: PlannerSnapshot[] = [];
  private redoStack: PlannerSnapshot[] = [];

  constructor(private readonly trailGraph: TrailGraphService) {}

  startPlanning(): void {
    this.planning.set(true);
    this.clearDraft(false);
    this.statusMessage.set('Click the map to add waypoints on trails.');
  }

  startPlanningAt(lat: number, lng: number): boolean {
    if (!this.trailGraph.ready()) {
      this.statusMessage.set('Trail graph is still loading — try again in a moment.');
      return false;
    }

    const snap = this.trailGraph.snap(lat, lng);
    if (!snap) {
      this.statusMessage.set('No trail nearby — pick a point closer to a trail (within 75 m).');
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
    if (!this.planning() || !this.trailGraph.ready()) {
      return;
    }

    const snap = this.trailGraph.snap(lat, lng);
    if (!snap) {
      this.statusMessage.set('No trail nearby — click closer to a trail (within 75 m).');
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
      this.statusMessage.set('Route geometry is incomplete. Add more waypoints on connected trails.');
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
    this.showNameDialog.set(false);
    this.clearDraft(false);
    this.statusMessage.set(null);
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
        this.statusMessage.set('Could not route between waypoints — trails may be disconnected.');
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
