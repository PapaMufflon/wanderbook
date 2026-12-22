import {
  AfterViewInit,
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  ViewChild,
  computed,
  effect,
  inject,
  signal,
  untracked,
  NgZone,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
// Default import, not `* as L`: in the production bundle the namespace is a copy made before
// markercluster adds L.markerClusterGroup to the real object.
import L from 'leaflet';
import 'leaflet.markercluster';
import {
  Hut,
  HutGeoJsonCollection,
  HutResearch,
  HutType,
} from '../../models/hut.model';
import { RouteSegment, SavedRoute, Waypoint, WaypointLink } from '../../models/route.model';
import {
  SacScale,
  TrailGeoJsonCollection,
  TrailGeoJsonFeature,
} from '../../models/trail.model';
import { RoutePlannerService, ROUTE_MIN_ZOOM } from '../../services/route-planner.service';
import { RoutingService } from '../../services/routing.service';
import { ElevationService } from '../../services/elevation.service';
import { MeasureService } from '../../services/measure.service';
import { SavedRoutesService } from '../../services/saved-routes.service';
import { BookNavigationService } from '../../services/book-navigation.service';
import { MapCommandsService } from '../../services/map-commands.service';
import { RouteHoverService } from '../../services/route-hover.service';
import { RoadsService } from '../../services/roads.service';
import { MapBounds } from '../../models/road.model';
import { midpoint } from '../../utils/geo.utils';
import { overnightWaypointIndexes } from '../../utils/route-profile.utils';
import {
  isOvernightHut,
  overnightHutMessage,
  toggleOvernightHut,
} from '../../utils/overnight-hut.utils';
import { getRouteSegmentColor, SAC_COLORS } from '../../utils/sac-colors';
import { HutResearchProgressComponent } from '../hut-research-progress/hut-research-progress.component';
import { MapProgressOverlayComponent } from '../map-progress-overlay/map-progress-overlay.component';
import { RouteInfoPanelComponent } from '../route-info-panel/route-info-panel.component';
import { RouteDraftStatsComponent } from '../route-draft-stats/route-draft-stats.component';
import { SplitterComponent, SplitterSide } from '../splitter/splitter.component';
import { DEFAULT_TOP_SIZE, PanelLayoutService } from '../../services/panel-layout.service';
import { API_BASE } from '../../api-base';
import { createHutMarkerIcon, declutterRank, isClusteredHut } from './hut-marker.icon';
import { spreadOut } from './hut-declutter';

const EASTERN_ALPS_CENTER: L.LatLngExpression = [47.3, 12.8];
/** west,south,east,north — matches Overpass fetch bbox */
const EASTERN_ALPS_BBOX = '9.5,45.5,16.5,48.5';
const DEFAULT_ZOOM = 8;
/** px: smallest top row (map + elevation chart) and smallest room left for the details below it. */
const TOP_MIN_SIZE = 120;
const DETAILS_MIN_SIZE = 180;
const TRAIL_MIN_ZOOM = 11;
/** From this zoom, researched huts show rating, popularity and beds under their pin. */
const HUT_STATS_MIN_ZOOM = 12;
/** Huts stop clustering here, so the stats of neighbouring huts can be seen. */
const HUT_CLUSTER_MAX_ZOOM = 13;
/** Pixels: huts closer than this cluster (or, if they don't cluster, are hidden). */
const HUT_CLUSTER_RADIUS = 50;
const TRAIL_MAX_FEATURES = 20000;
const TRAIL_FETCH_PAD = 0.25;
const TRAIL_FETCH_DEBOUNCE_MS = 350;
/** Trails load in fixed tiles of this size (degrees), each well under the backend's per-request cap. */
const TRAIL_TILE_DEG = 0.25;
const TRAIL_TILE_CONCURRENCY = 4;
/**
 * Unrated paths and tracks (no SAC grade) are many times more numerous than graded trails, so
 * they are loaded and drawn only from the zoom where route planning starts.
 */
const UNRATED_TRAIL_MIN_ZOOM = ROUTE_MIN_ZOOM;
const ROUTE_BOUNDS_PADDING = 0.15;
const ROAD_OVERLAY_COLOR = '#94a3b8';
const MEASURE_COLOR = '#111827';
const ROUTE_LINE_WEIGHT = 6;
const ROUTE_LINE_WEIGHT_SELECTED = 8;
/** Very low zoom (≤6) — chunky enough to spot routes region-wide. */
const ROUTE_LINE_WEIGHT_FAR = 20;
const ROUTE_LINE_WEIGHT_FAR_SELECTED = 22;
/** Default overview (~z8). */
const ROUTE_LINE_WEIGHT_OVERVIEW = 16;
const ROUTE_LINE_WEIGHT_OVERVIEW_SELECTED = 18;
const ROUTE_WEIGHT_ZOOM_FAR = 6;
const ROUTE_WEIGHT_ZOOM_OVERVIEW = 8;
const ROUTE_WEIGHT_ZOOM_DETAIL = 14;
/**
 * Overnight stops of routes that are not selected appear from this zoom; below it the map shows a
 * whole region and a moon on every saved route would clutter it. The selected route always shows them.
 */
const OVERNIGHT_MARKER_MIN_ZOOM = 10;
/** How close (px) the pointer must come to the open tour for its spot to show in the profile. */
const ROUTE_HOVER_SNAP_PX = 24;
/** px along the route between direction arrows; a route shorter than this on screen gets one, mid-way. */
const ROUTE_ARROW_SPACING_PX = 260;
/** A route shorter than this on screen gets no arrow: it would cover the whole line. */
const ROUTE_ARROW_MIN_LENGTH_PX = 40;
/** Light halo drawn under the SAC-colored stroke so it separates from the same-colored trail net. */
const ROUTE_CASING_COLOR = '#ffffff';
/** How much thicker a route gets while hovered here or in the sidebar. */
const ROUTE_HOVER_EXTRA_WEIGHT = 4;
const TOOLS_STORAGE_KEY = 'wanderbook.map.toolsExpanded';

function readToolsExpanded(): boolean {
  try {
    return localStorage.getItem(TOOLS_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Thicker strokes when zoomed out; current weights from z14+. */
function routeLineWeight(zoom: number, selected: boolean): number {
  const far = selected ? ROUTE_LINE_WEIGHT_FAR_SELECTED : ROUTE_LINE_WEIGHT_FAR;
  const overview = selected ? ROUTE_LINE_WEIGHT_OVERVIEW_SELECTED : ROUTE_LINE_WEIGHT_OVERVIEW;
  const detail = selected ? ROUTE_LINE_WEIGHT_SELECTED : ROUTE_LINE_WEIGHT;

  if (zoom <= ROUTE_WEIGHT_ZOOM_FAR) {
    return far;
  }
  if (zoom <= ROUTE_WEIGHT_ZOOM_OVERVIEW) {
    const t =
      (zoom - ROUTE_WEIGHT_ZOOM_FAR) / (ROUTE_WEIGHT_ZOOM_OVERVIEW - ROUTE_WEIGHT_ZOOM_FAR);
    return lerp(far, overview, t);
  }
  if (zoom >= ROUTE_WEIGHT_ZOOM_DETAIL) {
    return detail;
  }

  const t =
    (zoom - ROUTE_WEIGHT_ZOOM_OVERVIEW) / (ROUTE_WEIGHT_ZOOM_DETAIL - ROUTE_WEIGHT_ZOOM_OVERVIEW);
  return lerp(overview, detail, t);
}

/** Wider than the colored stroke. Scales up a little when the line itself is already thick. */
function routeCasingWeight(lineWeight: number): number {
  const halo = Math.max(4, Math.min(7, Math.round(lineWeight * 0.3)));
  return lineWeight + halo;
}

interface IndexedTrail {
  feature: TrailGeoJsonFeature;
  bounds: L.LatLngBounds;
}

interface MapContextMenu {
  x: number;
  y: number;
  lat: number;
  lng: number;
}

interface WaypointContextMenu {
  x: number;
  y: number;
  waypointId: string;
}

interface MeasureLabelPosition {
  id: string;
  x: number;
  y: number;
  distanceKm: number;
  pinned: boolean;
}

interface MapProgressState {
  message: string;
  progress: number | null;
}

@Component({
  selector: 'app-hut-map',
  imports: [
    FormsModule,
    RouteInfoPanelComponent,
    MapProgressOverlayComponent,
    HutResearchProgressComponent,
    RouteDraftStatsComponent,
    SplitterComponent,
  ],
  templateUrl: './hut-map.component.html',
  styleUrl: './hut-map.component.scss',
})
export class HutMapComponent implements AfterViewInit, OnDestroy {
  @ViewChild('mapContainer', { static: true })
  private mapContainer!: ElementRef<HTMLDivElement>;

  @ViewChild('mapArea', { static: true })
  private mapArea!: ElementRef<HTMLDivElement>;

  protected readonly layout = inject(PanelLayoutService);
  /** Height of the map area, so the top row can't squeeze the details below away. */
  private readonly mapAreaHeight = signal(0);
  private mapAreaObserver?: ResizeObserver;
  protected readonly topMin = TOP_MIN_SIZE;
  /** Leaves room below for the name, stats and a few lines of the article. */
  protected readonly topMax = computed(() =>
    this.mapAreaHeight() > 0
      ? Math.max(TOP_MIN_SIZE, this.mapAreaHeight() - DETAILS_MIN_SIZE)
      : Number.POSITIVE_INFINITY,
  );
  /** Map and elevation chart collapsed with the divider, to give the details all the room. */
  protected readonly topHidden = computed(() => this.layout.hidden().has('top'));
  /** The top row as dragged, within what fits; the map is as wide as it is tall. */
  protected readonly topSize = computed(() =>
    this.topHidden()
      ? 0
      : Math.min(Math.max(this.layout.topSize(), TOP_MIN_SIZE), this.topMax()),
  );

  protected readonly planner = inject(RoutePlannerService);
  protected readonly measure = inject(MeasureService);
  protected readonly savedRoutes = inject(SavedRoutesService);
  private readonly navigation = inject(BookNavigationService);
  private readonly routeHover = inject(RouteHoverService);
  private readonly mapCommands = inject(MapCommandsService);
  /** The map tools panel (status, legend, huts toggle, research) is open; kept across reloads. */
  protected readonly toolsExpanded = signal(readToolsExpanded());
  protected readonly roads = inject(RoadsService);
  protected readonly elevationService = inject(ElevationService);
  private readonly ngZone = inject(NgZone);
  private readonly routing = inject(RoutingService);

  protected huts: Hut[] = [];
  protected readonly hutCount = signal(0);
  protected readonly trailCount = signal(0);
  protected loadError: string | null = null;
  protected readonly loading = signal(true);
  protected readonly showHuts = signal(true);
  protected readonly routeActionLoading = signal(false);
  protected routeName = '';
  protected contextMenu = signal<MapContextMenu | null>(null);
  protected waypointContextMenu = signal<WaypointContextMenu | null>(null);
  protected measureLabels = signal<MeasureLabelPosition[]>([]);
  protected mapNotice = signal<string | null>(null);

  protected readonly mapProgress = computed((): MapProgressState | null => {
    if (this.loading()) {
      return { message: 'Hütten und Wege werden geladen …', progress: null };
    }

    if (this.planner.preparing()) {
      return {
        message: this.planner.isEditing()
          ? 'Route wird zum Bearbeiten vorbereitet …'
          : 'Neue Route wird vorbereitet …',
        progress: null,
      };
    }


    if (this.routeActionLoading()) {
      return { message: this.routeActionMessage(), progress: null };
    }

    const elevationProgress = this.elevationService.fetchProgress();
    if (elevationProgress != null && this.selectedRoute() && !this.planner.planning()) {
      return {
        message: `Höhenprofil wird geladen (${elevationProgress} %) …`,
        progress: elevationProgress / 100,
      };
    }

    return null;
  });

  private readonly routeActionMessage = computed(() => {
    if (this.pendingRouteAction() === 'edit') {
      return 'Routeneditor wird geöffnet …';
    }
    return 'Route wird gestartet …';
  });

  private readonly pendingRouteAction = signal<'edit' | 'plan' | null>(null);

  protected readonly legendItems = [
    { label: 'T1–T2', color: SAC_COLORS.T1 },
    { label: 'T3', color: SAC_COLORS.T3 },
    { label: 'T4–T6', color: SAC_COLORS.T4 },
    { label: 'Ohne Grad', color: SAC_COLORS.unknown },
  ] as const;

  private map?: L.Map;
  private clusterGroup?: L.MarkerClusterGroup;
  /** Huts that don't cluster (see isClusteredHut); hidden where they would join a cluster. */
  private unclusteredHutLayer?: L.LayerGroup;
  private hutMarkers = new Map<string, L.Marker>();
  /** Huts Claude is researching right now. */
  private researchingHuts = new Set<string>();
  /** The hut the backend is researching in the background right now. */
  private backgroundResearchHutId: string | null = null;
  private hutResearchErrors = new Map<string, string>();
  private trailPaneName = 'sacTrails';
  private roadPaneName = 'roadOverlay';
  private routeCasingPaneName = 'routeCasing';
  private routePaneName = 'routeOverlay';
  /** Above hut markers (600) so endpoint waypoints on huts stay draggable. */
  private waypointPaneName = 'waypointOverlay';
  private trailRenderer?: L.Renderer;
  private trailLayer?: L.GeoJSON;
  private roadLayer?: L.GeoJSON;
  private trailIndex: IndexedTrail[] = [];
  private loadedTrailIds = new Set<string>();
  /** Trail tiles fetched completely ("rated:row,col" / "unrated:row,col"). */
  private loadedTrailTiles = new Set<string>();
  private trailFetchTimer: ReturnType<typeof setTimeout> | null = null;
  private trailFetchInFlight = false;
  private draftRouteLayer?: L.LayerGroup;
  private draftMarkersLayer?: L.LayerGroup;
  private savedRouteLayer?: L.LayerGroup;
  private measureLayer?: L.LayerGroup;
  /** Drawn lines of each saved route, to highlight one on hover without redrawing. */
  private savedRoutePolylines = new Map<string, Array<{ line: L.Polyline; weight: number }>>();
  /** Dot on the open tour for the spot hovered in the altitude profile (or on the map). */
  private routeHoverMarker?: L.CircleMarker;
  /** The open tour's lines in world pixels at one zoom, to snap the pointer to them cheaply. */
  private routeHoverTrack: { route: SavedRoute; zoom: number; lines: L.Point[][] } | null = null;
  /** Route the map last flew to; null while the overview shows. */
  private shownRouteId: string | null = null;
  /** Overview view before opening a route, shown again when going back to the map. */
  private overviewView: { center: L.LatLng; zoom: number } | null = null;
  private restoreOverviewPending = false;
  private suppressDocumentMenuClose = false;
  private draggingWaypointId: string | null = null;
  private draftWaypointMarkers = new Map<string, L.Marker>();
  private onMapMove = (): void => {
    this.refreshVisibleTrails();
    this.scheduleTrailFetch();
    this.syncSavedRouteLayers();
    this.updateMeasureLabelPositions();
  };
  private onMapMouseMove = (event: L.LeafletMouseEvent): void => {
    this.updateRouteHoverFromMap(event.latlng);
    if (!this.measure.active()) {
      return;
    }
    this.measure.updateEnd(event.latlng.lat, event.latlng.lng);
  };
  private onMapMouseOut = (): void => {
    this.routeHover.clear('map');
  };
  private onMapClick = (event: L.LeafletMouseEvent): void => {
    this.ngZone.run(() => {
      if (this.contextMenu()) {
        this.closeContextMenu();
        return;
      }

      if (this.waypointContextMenu()) {
        this.closeWaypointContextMenu();
        return;
      }

      if (this.planner.planning()) {
        this.planner.addWaypointAt(event.latlng.lat, event.latlng.lng);
        return;
      }

      if (this.measure.active()) {
        this.measure.pinAt(event.latlng.lat, event.latlng.lng);
        return;
      }

      this.openContextMenu(event);
    });
  };

  constructor() {
    effect(() => {
      this.planner.planning();
      this.planner.waypoints();
      this.planner.geometry();
      this.planner.segments();
      this.roads.lastFeatures();
      this.syncDraftLayers();
      this.syncRoadOverlay();
      this.syncMapPlanningCursor();
    });

    effect(() => {
      this.savedRoutes.routes();
      this.savedRoutes.selectedRouteId();
      this.planner.editingRouteId();
      this.planner.planning();
      this.syncSavedRouteLayers();
    });

    effect(() => {
      this.savedRoutes.selectedRouteId();
      this.planner.planning();
      this.topSize();
      this.invalidateMapSize();
    });

    effect(() => {
      this.measure.active();
      this.measure.pinned();
      this.syncMeasureLayers();
    });

    // Altitude profile <-> map: show the hovered spot of the open tour as a dot.
    effect(() => {
      const point = this.routeHover.point();
      const show = point != null && this.hoverRoute() != null;
      untracked(() => this.syncRouteHoverMarker(show ? point : null));
    });

    // Opening a route (sidebar, URL, map) flies to it; back to the map shows the old view.
    effect(() => {
      const id = this.savedRoutes.selectedRouteId();
      const routes = this.savedRoutes.routes();
      untracked(() => this.onSelectedRouteChange(id, routes));
    });

    // The map is hidden while a text chapter is open; it needs its size again when it comes back.
    effect(() => {
      this.navigation.selection();
      this.invalidateMapSize();
    });

    effect(() => {
      const hovered = this.navigation.hoveredTourId();
      untracked(() => this.applyRouteHover(hovered));
    });

    this.mapCommands.commands.subscribe((command) => {
      if (command.type === 'plan') {
        void this.startPlanning();
        return;
      }
      const route = this.savedRoutes.routes().find((entry) => entry.id === command.routeId);
      if (route) {
        void this.startEditing(null, route);
      }
    });
  }

  protected toggleTools(): void {
    const expanded = !this.toolsExpanded();
    this.toolsExpanded.set(expanded);
    try {
      localStorage.setItem(TOOLS_STORAGE_KEY, JSON.stringify(expanded));
    } catch {
      // private mode: not kept
    }
  }

  private onSelectedRouteChange(id: string | null, routes: SavedRoute[]): void {
    if (id === this.shownRouteId) {
      return;
    }
    if (!id) {
      this.shownRouteId = null;
      if (this.overviewView && !this.planner.planning()) {
        this.restoreOverviewPending = true;
        this.invalidateMapSize();
      }
      return;
    }
    const route = routes.find((entry) => entry.id === id);
    if (!route) {
      return; // not loaded yet; runs again when the routes arrive
    }
    if (this.shownRouteId == null && this.map && !this.restoreOverviewPending) {
      this.overviewView = { center: this.map.getCenter(), zoom: this.map.getZoom() };
    }
    this.restoreOverviewPending = false;
    this.shownRouteId = id;
    if (!this.planner.planning()) {
      // After the details layout has resized the map.
      requestAnimationFrame(() => requestAnimationFrame(() => this.flyToRoute(route)));
    }
  }

  private applyRouteHover(hoveredId: string | null): void {
    for (const [routeId, lines] of this.savedRoutePolylines) {
      for (const { line, weight } of lines) {
        line.setStyle({ weight: routeId === hoveredId ? weight + ROUTE_HOVER_EXTRA_WEIGHT : weight });
      }
    }
  }

  protected onTopSizeChange(size: number): void {
    this.layout.show('top');
    this.layout.setTopSize(size);
  }

  protected resetTopSize(): void {
    this.layout.show('top');
    this.layout.setTopSize(DEFAULT_TOP_SIZE);
  }

  protected onTopCollapse(side: SplitterSide): void {
    if (side === 'before') {
      this.layout.hide('top');
    }
  }

  protected showTop(): void {
    this.layout.show('top');
  }

  ngAfterViewInit(): void {
    if (typeof ResizeObserver !== 'undefined') {
      this.mapAreaObserver = new ResizeObserver(([entry]) =>
        this.mapAreaHeight.set(entry.contentRect.height),
      );
      this.mapAreaObserver.observe(this.mapArea.nativeElement);
    }
    this.initMap();
    void this.loadData();
    requestAnimationFrame(() => this.map?.invalidateSize());
  }

  ngOnDestroy(): void {
    this.mapAreaObserver?.disconnect();
    if (this.trailFetchTimer != null) {
      clearTimeout(this.trailFetchTimer);
      this.trailFetchTimer = null;
    }
    this.map?.off('moveend', this.onMapMove);
    this.map?.off('zoomend', this.onMapMove);
    this.map?.off('mousemove', this.onMapMouseMove);
    this.map?.off('mouseout', this.onMapMouseOut);
    this.routeHover.clear('map');
    this.routeHoverMarker = undefined;
    this.routeHoverTrack = null;
    this.map?.off('click', this.onMapClick);
    this.clusterGroup?.clearLayers();
    this.unclusteredHutLayer?.clearLayers();
    this.trailLayer?.clearLayers();
    this.roadLayer?.clearLayers();
    this.draftRouteLayer?.clearLayers();
    this.draftMarkersLayer?.clearLayers();
    this.savedRouteLayer?.clearLayers();
    this.measureLayer?.clearLayers();
    this.map?.remove();
    this.map = undefined;
    this.clusterGroup = undefined;
    this.unclusteredHutLayer = undefined;
    this.hutMarkers.clear();
    this.trailLayer = undefined;
    this.roadLayer = undefined;
    this.trailRenderer = undefined;
    this.trailIndex = [];
  }

  @HostListener('document:click', ['$event'])
  protected onDocumentClick(event: MouseEvent): void {
    if (this.suppressDocumentMenuClose) {
      this.suppressDocumentMenuClose = false;
      return;
    }

    const target = event.target as HTMLElement | null;
    if (target?.closest('.map-context-menu')) {
      return;
    }

    if (this.contextMenu()) {
      this.closeContextMenu();
    }

    if (this.waypointContextMenu()) {
      this.closeWaypointContextMenu();
    }
  }

  protected onShowHutsChange(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.showHuts.set(input.checked);
    this.syncHutLayerVisibility();
  }

  @HostListener('window:keydown', ['$event'])
  protected onWindowKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (this.contextMenu()) {
        this.closeContextMenu();
        return;
      }
      if (this.waypointContextMenu()) {
        this.closeWaypointContextMenu();
        return;
      }
      if (this.measure.active()) {
        this.measure.cancelActive();
        return;
      }
    }

    if (!this.planner.planning() || this.planner.showNameDialog()) {
      return;
    }

    const key = event.key.toLowerCase();
    const mod = event.metaKey || event.ctrlKey;

    if (mod && key === 'z' && !event.shiftKey) {
      event.preventDefault();
      this.planner.undo();
      return;
    }

    if (mod && (key === 'y' || (key === 'z' && event.shiftKey))) {
      event.preventDefault();
      this.planner.redo();
    }
  }

  protected async startPlanning(): Promise<void> {
    this.closeContextMenu();
    this.measure.cancelActive();
    this.savedRoutes.selectRoute(null);

    if (!this.map) {
      return;
    }

    if (this.map.getZoom() < ROUTE_MIN_ZOOM) {
      this.showMapNotice(`Zum Starten einer Route näher heranzoomen (Stufe ${ROUTE_MIN_ZOOM}+).`);
      return;
    }

    const ok = await this.runRouteAction('plan', () =>
      this.planner.preparePlanning(this.getRoutingBounds(), this.map!.getZoom()),
    );
    if (!ok) {
      this.showMapNotice(this.planner.statusMessage() ?? 'Routing konnte nicht gestartet werden.');
    }
  }

  protected async startRouteFromMenu(): Promise<void> {
    const menu = this.contextMenu();
    if (!menu) {
      return;
    }

    const { lat, lng } = menu;
    this.closeContextMenu();
    this.measure.cancelActive();
    this.savedRoutes.selectRoute(null);

    if (!this.map) {
      return;
    }

    if (this.map.getZoom() < ROUTE_MIN_ZOOM) {
      this.showMapNotice(`Zum Starten einer Route näher heranzoomen (Stufe ${ROUTE_MIN_ZOOM}+).`);
      return;
    }

    const ok = await this.runRouteAction('plan', () =>
      this.planner.preparePlanningAt(
        lat,
        lng,
        this.getRoutingBounds(),
        this.map!.getZoom(),
      ),
    );
    if (!ok) {
      this.showMapNotice(this.planner.statusMessage() ?? 'Route konnte hier nicht gestartet werden.');
    }
  }

  protected startMeasureFromMenu(): void {
    const menu = this.contextMenu();
    if (!menu) {
      return;
    }

    const { lat, lng } = menu;
    this.closeContextMenu();
    this.measure.startAt(lat, lng);
  }

  protected removePinnedMeasure(event: MouseEvent, id: string): void {
    event.stopPropagation();
    this.measure.removePinned(id);
  }

  protected formatDistanceKm(distanceKm: number): string {
    if (distanceKm < 10) {
      return `${distanceKm.toFixed(2)} km`;
    }
    return `${distanceKm.toFixed(1)} km`;
  }

  protected closeContextMenu(): void {
    this.contextMenu.set(null);
  }

  protected closeWaypointContextMenu(): void {
    this.waypointContextMenu.set(null);
  }

  protected deleteWaypointFromMenu(): void {
    const menu = this.waypointContextMenu();
    if (!menu) {
      return;
    }

    this.planner.removeWaypoint(menu.waypointId);
    this.closeWaypointContextMenu();
  }

  protected isRouteActionDisabled(): boolean {
    return (
      this.routeActionLoading() ||
      this.planner.preparing()
    );
  }

  protected async startEditing(event: MouseEvent | null, route: SavedRoute): Promise<void> {
    event?.stopPropagation();
    this.closeContextMenu();
    this.closeWaypointContextMenu();
    this.measure.cancelActive();
    this.savedRoutes.selectRoute(route.id);

    if (!this.map) {
      return;
    }

    this.flyToRoute(route);

    const bounds = this.getRouteBounds(route);
    const ok = await this.runRouteAction('edit', () =>
      this.planner.prepareEditPlanning(
        route,
        bounds,
        Math.max(this.map!.getZoom(), ROUTE_MIN_ZOOM),
      ),
    );
    if (!ok) {
      this.showMapNotice(this.planner.statusMessage() ?? 'Route konnte nicht zum Bearbeiten geöffnet werden.');
    }
  }

  private async runRouteAction(
    action: 'edit' | 'plan',
    task: () => Promise<boolean>,
  ): Promise<boolean> {
    this.pendingRouteAction.set(action);
    this.routeActionLoading.set(true);
    try {
      return await task();
    } finally {
      this.routeActionLoading.set(false);
      this.pendingRouteAction.set(null);
    }
  }

  private showMapNotice(message: string): void {
    this.mapNotice.set(message);
    window.setTimeout(() => {
      if (this.mapNotice() === message) {
        this.mapNotice.set(null);
      }
    }, 4000);
  }

  protected cancelPlanning(): void {
    this.planner.cancelPlanning();
    this.syncRoadOverlay();
  }

  protected finishPlanning(): void {
    if (this.planner.isEditing()) {
      this.finishEditing();
      return;
    }

    this.planner.openFinishDialog();
  }

  protected finishEditing(): void {
    const edited = this.planner.saveEditedRoute();
    if (!edited) {
      return;
    }
    // The planner only knows the path; keep everything else of the stored tour
    // (article, research, aiGenerated, ...), or saving the edit would wipe it.
    const existing = this.savedRoutes.routes().find((saved) => saved.id === edited.id);
    const route: SavedRoute = { ...existing, ...edited };
    if (!edited.imageFolder) {
      delete route.imageFolder;
    }

    void this.savedRoutes.updateRoute(route).then(() => {
      this.savedRoutes.selectRoute(route.id);
      this.planner.completeSave();
    });
  }

  protected saveRoute(): void {
    const route = this.planner.buildSavedRoute(this.routeName);
    if (!route) {
      return;
    }

    void this.savedRoutes.saveRoute(route).then(() => {
      this.savedRoutes.selectRoute(route.id);
      this.routeName = '';
      this.planner.completeSave();
    });
  }

  protected cancelSaveDialog(): void {
    this.routeName = '';
    this.planner.closeFinishDialog();
  }

  protected setNextLinkMode(mode: WaypointLink): void {
    this.planner.setNextLinkMode(mode);
  }

  protected waypointIncomingLink(waypointId: string): WaypointLink {
    const waypoints = this.planner.waypoints();
    const index = waypoints.findIndex((waypoint) => waypoint.id === waypointId);
    if (index <= 0) {
      return 'hike';
    }
    return waypoints[index].link === 'transit' ? 'transit' : 'hike';
  }

  protected isFirstWaypoint(waypointId: string): boolean {
    return this.planner.waypoints()[0]?.id === waypointId;
  }

  protected isLastWaypoint(waypointId: string): boolean {
    return this.planner.waypoints().at(-1)?.id === waypointId;
  }

  protected isWaypointOvernight(waypointId: string): boolean {
    return this.planner.waypoints().some(
      (waypoint) => waypoint.id === waypointId && waypoint.overnight === true,
    );
  }

  protected toggleWaypointOvernightFromMenu(): void {
    const menu = this.waypointContextMenu();
    if (!menu || this.isFirstWaypoint(menu.waypointId)) {
      this.closeWaypointContextMenu();
      return;
    }
    this.planner.setWaypointOvernight(menu.waypointId, !this.isWaypointOvernight(menu.waypointId));
    this.closeWaypointContextMenu();
  }

  protected toggleWaypointLinkFromMenu(): void {
    const menu = this.waypointContextMenu();
    if (!menu || this.isFirstWaypoint(menu.waypointId)) {
      return;
    }

    const next: WaypointLink =
      this.waypointIncomingLink(menu.waypointId) === 'transit' ? 'hike' : 'transit';
    this.planner.setWaypointLink(menu.waypointId, next);
    this.closeWaypointContextMenu();
  }

  protected selectedRoute(): SavedRoute | null {
    const selectedId = this.savedRoutes.selectedRouteId();
    if (!selectedId) {
      return null;
    }
    return this.savedRoutes.routes().find((route) => route.id === selectedId) ?? null;
  }

  /** The tour in the detail view, when its profile and the map are linked (not while planning). */
  private hoverRoute(): SavedRoute | null {
    if (this.planner.planning()) {
      return null;
    }
    return this.selectedRoute();
  }

  private syncRouteHoverMarker(point: { lat: number; lng: number } | null): void {
    if (!this.map) {
      return;
    }
    if (!point) {
      this.routeHoverMarker?.remove();
      return;
    }
    if (!this.routeHoverMarker) {
      this.routeHoverMarker = L.circleMarker([point.lat, point.lng], {
        pane: this.waypointPaneName,
        radius: 7,
        color: '#ffffff',
        weight: 3,
        fillColor: '#dc2626',
        fillOpacity: 1,
        interactive: false,
      });
    }
    this.routeHoverMarker.setLatLng([point.lat, point.lng]);
    if (!this.map.hasLayer(this.routeHoverMarker)) {
      this.routeHoverMarker.addTo(this.map);
    }
  }

  /** Pointer near the open tour's line: snap to it and share the spot with the altitude profile. */
  private updateRouteHoverFromMap(latlng: L.LatLng): void {
    const route = this.hoverRoute();
    if (!this.map || !route || this.measure.active()) {
      this.routeHover.clear('map');
      return;
    }
    const zoom = this.map.getZoom();
    if (this.routeHoverTrack?.route !== route || this.routeHoverTrack.zoom !== zoom) {
      this.routeHoverTrack = {
        route,
        zoom,
        lines: this.getRouteSegments(route)
          .filter((segment) => segment.geometry.length >= 2)
          .map((segment) =>
            segment.geometry.map(([lat, lng]) => this.map!.project([lat, lng], zoom)),
          ),
      };
    }

    const pointer = this.map.project(latlng, zoom);
    let best: L.Point | null = null;
    let bestDistance = ROUTE_HOVER_SNAP_PX;
    for (const line of this.routeHoverTrack.lines) {
      for (let i = 1; i < line.length; i++) {
        const closest = L.LineUtil.closestPointOnSegment(pointer, line[i - 1], line[i]);
        const distance = closest.distanceTo(pointer);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = closest;
        }
      }
    }

    if (!best) {
      this.routeHover.clear('map');
      return;
    }
    const snapped = this.map.unproject(best, zoom);
    this.routeHover.set({ lat: snapped.lat, lng: snapped.lng, source: 'map' });
  }

  protected closeRouteInfo(): void {
    this.savedRoutes.selectRoute(null);
  }

  private invalidateMapSize(): void {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        this.map?.invalidateSize();
        this.restoreOverview();
      });
    });
  }

  /** Shows the overview again once the map is visible (not while a chapter hides it). */
  private restoreOverview(): void {
    const map = this.map;
    if (!this.restoreOverviewPending || !map || !this.overviewView) {
      return;
    }
    if (map.getContainer().offsetWidth === 0 || this.savedRoutes.selectedRouteId()) {
      return;
    }
    this.restoreOverviewPending = false;
    map.setView(this.overviewView.center, this.overviewView.zoom, { animate: false });
  }

  private initMap(): void {
    this.map = L.map(this.mapContainer.nativeElement, {
      center: EASTERN_ALPS_CENTER,
      zoom: DEFAULT_ZOOM,
      preferCanvas: true,
    });

    L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
      attribution:
        'Map data: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, SRTM | Map style: &copy; <a href="https://opentopomap.org">OpenTopoMap</a> | Huts &amp; trails (sac_scale): OSM',
      maxZoom: 17,
    }).addTo(this.map);

    this.map.createPane(this.trailPaneName);
    const trailPane = this.map.getPane(this.trailPaneName);
    if (trailPane) {
      trailPane.style.zIndex = '350';
    }

    this.map.createPane(this.roadPaneName);
    const roadPane = this.map.getPane(this.roadPaneName);
    if (roadPane) {
      roadPane.style.zIndex = '340';
    }

    this.map.createPane(this.routeCasingPaneName);
    const routeCasingPane = this.map.getPane(this.routeCasingPaneName);
    if (routeCasingPane) {
      routeCasingPane.style.zIndex = '440';
    }

    this.map.createPane(this.routePaneName);
    const routePane = this.map.getPane(this.routePaneName);
    if (routePane) {
      routePane.style.zIndex = '450';
    }

    this.map.createPane(this.waypointPaneName);
    const waypointPane = this.map.getPane(this.waypointPaneName);
    if (waypointPane) {
      waypointPane.style.zIndex = '650';
    }

    this.trailRenderer = L.canvas({ padding: 0.5, pane: this.trailPaneName });
    this.trailLayer = L.geoJSON(undefined, {
      pane: this.trailPaneName,
      renderer: this.trailRenderer,
      style: (feature) => {
        const scale = feature?.properties?.['sacScale'] as SacScale | undefined;
        if (!scale) {
          // Unrated path/track: shown (and routable) but kept in the background.
          return {
            color: SAC_COLORS.unknown,
            weight: 2,
            opacity: 0.7,
            dashArray: '4 5',
            lineCap: 'butt',
            lineJoin: 'round',
          };
        }
        return {
          color: SAC_COLORS[scale],
          weight: 3,
          opacity: 0.85,
          lineCap: 'round',
          lineJoin: 'round',
        };
      },
      onEachFeature: (feature, layer) => {
        const props = feature.properties as TrailGeoJsonFeature['properties'] | undefined;
        const name = props?.name || 'Weg ohne Namen';
        const rating = props?.sacScale ?? `Unrated ${props?.highway ?? 'way'}`;
        layer.bindPopup(`
          <div class="hut-popup">
            <strong class="hut-popup__name">${escapeHtml(name)}</strong>
            <div class="hut-popup__type">${escapeHtml(rating)}</div>
          </div>
        `);
      },
    } as L.GeoJSONOptions).addTo(this.map);

    this.roadLayer = L.geoJSON(undefined, {
      pane: this.roadPaneName,
      style: () => ({
        color: ROAD_OVERLAY_COLOR,
        weight: 2,
        opacity: 0.6,
        lineCap: 'round',
        lineJoin: 'round',
      }),
    }).addTo(this.map);

    this.draftRouteLayer = L.layerGroup([], { pane: this.routePaneName }).addTo(this.map);
    this.savedRouteLayer = L.layerGroup([], { pane: this.routePaneName }).addTo(this.map);
    this.measureLayer = L.layerGroup([], { pane: this.routePaneName }).addTo(this.map);
    this.draftMarkersLayer = L.layerGroup([], { pane: this.waypointPaneName }).addTo(this.map);

    this.clusterGroup = L.markerClusterGroup({
      maxClusterRadius: HUT_CLUSTER_RADIUS,
      showCoverageOnHover: false,
      spiderfyOnMaxZoom: true,
      disableClusteringAtZoom: HUT_CLUSTER_MAX_ZOOM,
    });
    this.map.addLayer(this.clusterGroup);
    this.unclusteredHutLayer = L.layerGroup().addTo(this.map);
    this.map.on('zoomend', () => this.syncUnclusteredHuts());
    this.syncHutStatsVisibility();
    this.map.on('zoomend', () => this.syncHutStatsVisibility());

    this.map.on('moveend', this.onMapMove);
    this.map.on('zoomend', this.onMapMove);
    this.map.on('move', () => this.updateMeasureLabelPositions());
    this.map.on('zoom', () => this.updateMeasureLabelPositions());
    this.map.on('mousemove', this.onMapMouseMove);
    this.map.on('mouseout', this.onMapMouseOut);
    this.map.on('click', this.onMapClick);
  }

  private openContextMenu(event: L.LeafletMouseEvent): void {
    if (!this.map) {
      return;
    }

    const target = event.originalEvent.target as HTMLElement | null;
    if (target?.closest('.leaflet-marker-icon, .leaflet-popup, .leaflet-control')) {
      return;
    }

    this.contextMenu.set({
      x: event.containerPoint.x,
      y: event.containerPoint.y,
      lat: event.latlng.lat,
      lng: event.latlng.lng,
    });
    this.suppressDocumentMenuClose = true;
  }

  private async loadData(): Promise<void> {
    this.loading.set(true);
    this.loadError = null;

    try {
      const shouldLoadTrails = (this.map?.getZoom() ?? 0) >= TRAIL_MIN_ZOOM;
      const [hutResult, trailResult] = await Promise.allSettled([
        this.fetchHuts(EASTERN_ALPS_BBOX),
        shouldLoadTrails
          ? this.fetchTrailsForMapBounds()
          : Promise.resolve({ features: [] as TrailGeoJsonFeature[] }),
      ]);

      const errors: string[] = [];

      if (hutResult.status === 'fulfilled') {
        this.huts = hutResult.value;
        this.renderHuts(hutResult.value);
        this.hutCount.set(hutResult.value.length);
      } else {
        this.hutCount.set(0);
        errors.push(
          hutResult.reason instanceof Error
            ? hutResult.reason.message
            : 'Hütten konnten nicht geladen werden',
        );
      }

      if (shouldLoadTrails) {
        if (trailResult.status === 'fulfilled') {
          this.mergeTrails(trailResult.value.features);
          this.refreshVisibleTrails();
        } else {
          this.trailCount.set(0);
          errors.push(
            trailResult.reason instanceof Error
              ? trailResult.reason.message
              : 'Wege konnten nicht geladen werden',
          );
        }
      }

      if (errors.length === 2) {
        this.loadError = errors.join('; ');
      } else if (errors.length === 1) {
        this.loadError = errors[0];
      }
    } finally {
      this.loading.set(false);
    }
  }

  private scheduleTrailFetch(): void {
    if (!this.map || this.map.getZoom() < TRAIL_MIN_ZOOM) {
      return;
    }

    if (this.trailFetchTimer != null) {
      clearTimeout(this.trailFetchTimer);
    }

    this.trailFetchTimer = setTimeout(() => {
      this.trailFetchTimer = null;
      void this.fetchAndExtendTrails();
    }, TRAIL_FETCH_DEBOUNCE_MS);
  }

  private async fetchAndExtendTrails(): Promise<void> {
    if (!this.map || this.trailFetchInFlight || this.map.getZoom() < TRAIL_MIN_ZOOM) {
      return;
    }

    this.trailFetchInFlight = true;
    try {
      const { features } = await this.fetchTrailsForMapBounds();

      const newFeatures = features.filter(
        (feature) => !this.loadedTrailIds.has(feature.properties.osmId),
      );
      if (newFeatures.length === 0) {
        this.refreshVisibleTrails();
        return;
      }

      this.mergeTrails(newFeatures);
      this.refreshVisibleTrails();
    } catch {
      // Soft-fail: keep the trails shown if a pan fetch fails or hits the cap.
    } finally {
      this.trailFetchInFlight = false;
    }
  }

  private mergeTrails(features: TrailGeoJsonFeature[]): void {
    for (const feature of features) {
      const osmId = feature.properties.osmId;
      if (!osmId || this.loadedTrailIds.has(osmId)) {
        continue;
      }
      if (feature.geometry?.type !== 'LineString' || feature.geometry.coordinates.length < 2) {
        continue;
      }
      const bounds = lineBounds(feature.geometry.coordinates);
      if (!bounds) {
        continue;
      }
      this.loadedTrailIds.add(osmId);
      this.trailIndex.push({ feature, bounds });
    }
    this.trailCount.set(this.trailIndex.length);
  }

  private async fetchHuts(bbox: string): Promise<Hut[]> {
    const response = await fetch(`${API_BASE}/huts?bbox=${encodeURIComponent(bbox)}`);
    if (!response.ok) {
      throw new Error(`Hütten konnten nicht geladen werden (${response.status})`);
    }

    const collection = (await response.json()) as HutGeoJsonCollection;
    return collection.features
      .map((feature) => this.featureToHut(feature))
      .filter((hut): hut is Hut => hut != null);
  }

  /** Keys of the trail tiles that cover the padded view and are not loaded yet. */
  private missingTrailTiles(): string[] {
    if (!this.map) {
      return [];
    }

    const bounds = this.map.getBounds().pad(TRAIL_FETCH_PAD);
    const kinds = this.map.getZoom() >= UNRATED_TRAIL_MIN_ZOOM ? ['rated', 'unrated'] : ['rated'];
    const tileIndex = (value: number) => Math.floor(value / TRAIL_TILE_DEG);
    const keys: string[] = [];
    for (const kind of kinds) {
      for (let row = tileIndex(bounds.getSouth()); row <= tileIndex(bounds.getNorth()); row += 1) {
        for (let col = tileIndex(bounds.getWest()); col <= tileIndex(bounds.getEast()); col += 1) {
          const key = `${kind}:${row},${col}`;
          if (!this.loadedTrailTiles.has(key)) {
            keys.push(key);
          }
        }
      }
    }
    return keys;
  }

  /**
   * Trails of the view's tiles that are not loaded yet. Fixed tiles keep every request under the
   * backend cap (one big bbox got silently truncated in dense areas, dropping random trails from
   * the map and the routing graph) and avoid refetching on pan.
   */
  private async fetchTrailsForMapBounds(): Promise<{
    features: TrailGeoJsonFeature[];
  }> {
    const tiles = this.missingTrailTiles();
    const features: TrailGeoJsonFeature[] = [];
    let failure: unknown = null;

    for (let start = 0; start < tiles.length; start += TRAIL_TILE_CONCURRENCY) {
      const chunk = tiles.slice(start, start + TRAIL_TILE_CONCURRENCY);
      const results = await Promise.allSettled(chunk.map((key) => this.fetchTrailTile(key)));
      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          failure = result.reason;
          return;
        }
        this.loadedTrailTiles.add(chunk[index]);
        features.push(...result.value);
      });
    }

    if (failure && features.length === 0) {
      throw failure instanceof Error ? failure : new Error('Wege konnten nicht geladen werden');
    }
    return { features };
  }

  private async fetchTrailTile(key: string): Promise<TrailGeoJsonFeature[]> {
    const [kind, cell] = key.split(':');
    const [row, col] = cell.split(',').map(Number);
    const south = row * TRAIL_TILE_DEG;
    const west = col * TRAIL_TILE_DEG;
    const bbox = `${west},${south},${west + TRAIL_TILE_DEG},${south + TRAIL_TILE_DEG}`;

    const response = await fetch(
      `${API_BASE}/trails?bbox=${encodeURIComponent(bbox)}&kind=${kind}`,
    );
    if (!response.ok) {
      throw new Error(`Wege konnten nicht geladen werden (${response.status})`);
    }

    const collection = (await response.json()) as TrailGeoJsonCollection & {
      truncated?: boolean;
    };
    if (collection.truncated) {
      console.warn(`[trails] tile ${bbox} hit the backend cap; some trails are missing`);
    }

    return collection.features.filter(
      (feature) =>
        feature.geometry?.type === 'LineString' && feature.geometry.coordinates.length >= 2,
    );
  }

  private featureToHut(
    feature: HutGeoJsonCollection['features'][number],
  ): Hut | null {
    const [lng, lat] = feature.geometry.coordinates;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return null;
    }

    const hutType = feature.properties.hutType as HutType;
    if (hutType !== 'alpine_hut' && hutType !== 'wilderness_hut') {
      return null;
    }

    return {
      id: feature.properties.osmId,
      name: feature.properties.name || 'Hütte ohne Namen',
      lat,
      lng,
      elevation: feature.properties.ele,
      hutType,
      operator: feature.properties.operator,
      research: feature.properties.research,
    };
  }

  private renderHuts(huts: Hut[]): void {
    if (!this.map || !this.clusterGroup || !this.unclusteredHutLayer) {
      return;
    }

    this.clusterGroup.clearLayers();
    this.unclusteredHutLayer.clearLayers();
    this.hutMarkers.clear();

    const markers = huts.map((hut) => {
      const marker = L.marker([hut.lat, hut.lng], {
        icon: createHutMarkerIcon(hut),
        title: hut.name,
      });
      marker.bindPopup(() => this.buildHutPopupHtml(hut), { maxWidth: 320, minWidth: 220 });
      marker.on('popupopen', (event: L.PopupEvent) => this.wireHutPopup(hut, event.popup));
      this.hutMarkers.set(hut.id, marker);
      return { hut, marker };
    });

    this.clusterGroup.addLayers(markers.filter(({ hut }) => isClusteredHut(hut)).map(({ marker }) => marker));
    this.syncUnclusteredHuts();
    this.syncHutLayerVisibility();
  }

  /**
   * Shows the huts that don't cluster, except where they would have joined a cluster at this zoom:
   * near a clustering hut, or near one of them already shown. From HUT_CLUSTER_MAX_ZOOM nothing
   * clusters, so all are shown. A hut with an open popup always stays.
   */
  private syncUnclusteredHuts(): void {
    const map = this.map;
    const layer = this.unclusteredHutLayer;
    if (!map || !layer) {
      return;
    }
    const zoom = map.getZoom();
    const blockers: L.Point[] = [];
    const candidates: Array<{ hut: Hut; marker: L.Marker }> = [];
    for (const hut of this.huts) {
      const marker = this.hutMarkers.get(hut.id);
      if (!marker) {
        continue;
      }
      if (isClusteredHut(hut)) {
        blockers.push(map.project(marker.getLatLng(), zoom));
      } else {
        candidates.push({ hut, marker });
      }
    }
    candidates.sort((a, b) => declutterRank(a.hut) - declutterRank(b.hut));
    // An open popup's hut goes first, so it is never the one hidden.
    candidates.sort((a, b) => Number(b.marker.isPopupOpen()) - Number(a.marker.isPopupOpen()));

    const shown =
      zoom >= HUT_CLUSTER_MAX_ZOOM
        ? candidates.map(() => true)
        : spreadOut(
            blockers,
            candidates.map(({ marker }) => map.project(marker.getLatLng(), zoom)),
            HUT_CLUSTER_RADIUS,
          );
    candidates.forEach(({ marker }, i) => {
      const keep = shown[i] || marker.isPopupOpen();
      if (keep && !layer.hasLayer(marker)) {
        layer.addLayer(marker);
      } else if (!keep && layer.hasLayer(marker)) {
        layer.removeLayer(marker);
      }
    });
  }

  /** New research can change a hut's icon, and so whether it clusters. */
  private updateHutMarker(hut: Hut): void {
    const marker = this.hutMarkers.get(hut.id);
    if (!marker || !this.clusterGroup || !this.unclusteredHutLayer) {
      return;
    }
    const wasClustered = this.clusterGroup.hasLayer(marker);
    marker.setIcon(createHutMarkerIcon(hut));
    const clustered = isClusteredHut(hut);
    if (clustered !== wasClustered) {
      const popupOpen = marker.isPopupOpen();
      if (clustered) {
        this.unclusteredHutLayer.removeLayer(marker);
        this.clusterGroup.addLayer(marker);
      } else {
        this.clusterGroup.removeLayer(marker);
      }
      this.syncUnclusteredHuts();
      if (popupOpen && this.map?.hasLayer(marker)) {
        marker.openPopup();
      }
    }
  }

  /** The stats labels under researched huts only show when zoomed in (CSS on the map container). */
  private syncHutStatsVisibility(): void {
    if (!this.map) {
      return;
    }
    this.map.getContainer().classList.toggle('hut-stats-visible', this.map.getZoom() >= HUT_STATS_MIN_ZOOM);
  }

  private wireHutPopup(hut: Hut, popup: L.Popup): void {
    const button = popup.getElement()?.querySelector<HTMLButtonElement>('[data-hut-research]');
    button?.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.researchHut(hut);
    });

    const fade = popup.getElement()?.querySelector<HTMLButtonElement>('[data-hut-fade]');
    fade?.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.setHutFaded(hut, true);
    });

    const unfade = popup.getElement()?.querySelector<HTMLButtonElement>('[data-hut-unfade]');
    unfade?.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.setHutFaded(hut, false);
    });

    const overnight = popup.getElement()?.querySelector<HTMLButtonElement>('[data-hut-overnight]');
    overnight?.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.hutMarkers.get(hut.id)?.closePopup();
      this.ngZone.run(() => {
        if (this.planner.planning()) {
          this.planner.setOvernightHut(hut.name, hut.lat, hut.lng);
        } else {
          void this.toggleSelectedRouteOvernightHut(hut);
        }
      });
    });
  }

  /** Makes the hut an overnight stop of the selected saved route (or stops it being one) and saves it. */
  private async toggleSelectedRouteOvernightHut(hut: Hut): Promise<void> {
    const route = this.selectedRoute();
    if (!route) {
      return;
    }
    const change = toggleOvernightHut(route.waypoints, hut.name, hut.lat, hut.lng);
    if (change.kind === 'refused') {
      this.showMapNotice(change.message);
      return;
    }

    try {
      let next: SavedRoute = { ...route, waypoints: change.waypoints };
      if (change.kind === 'inserted') {
        // Only the hops next to the new waypoint are routed again; the rest keeps its path.
        const result = await this.routing.route(change.waypoints, {
          waypoints: route.waypoints,
          geometry: route.geometry,
          segments:
            route.segments && route.segments.length > 0
              ? route.segments
              : [{ geometry: route.geometry, sacScale: 'unknown' }],
        });
        // Keep our waypoints (with their overnight marks); take only the snapped positions.
        const snapped = new Map(result.waypoints.map((waypoint) => [waypoint.id, waypoint]));
        const waypoints = change.waypoints.map((waypoint) => {
          const point = snapped.get(waypoint.id);
          return point ? { ...waypoint, lat: point.lat, lng: point.lng } : waypoint;
        });
        next = { ...next, waypoints, geometry: result.geometry, segments: result.segments };
      }
      await this.savedRoutes.updateRoute(next);
      this.showMapNotice(overnightHutMessage(change, hut.name));
    } catch (err) {
      this.showMapNotice(err instanceof Error ? err.message : 'Route konnte nicht geändert werden.');
    }
  }

  /** Sends Claude off to research the hut on the web; the backend saves what it finds. */
  private async researchHut(hut: Hut): Promise<void> {
    if (this.researchingHuts.has(hut.id)) {
      return;
    }
    this.researchingHuts.add(hut.id);
    this.hutResearchErrors.delete(hut.id);
    this.refreshHutPopup(hut);

    try {
      const response = await fetch(`${API_BASE}/huts/${hut.id}/research`, { method: 'POST' });
      const body = (await response.json().catch(() => null)) as
        | { research?: HutResearch; error?: string }
        | null;
      if (!response.ok || !body?.research) {
        throw new Error(body?.error ?? `Recherche fehlgeschlagen (${response.status})`);
      }
      hut.research = body.research;
      this.updateHutMarker(hut);
    } catch (err) {
      this.hutResearchErrors.set(hut.id, err instanceof Error ? err.message : 'Recherche fehlgeschlagen');
    } finally {
      this.researchingHuts.delete(hut.id);
      this.refreshHutPopup(hut);
    }
  }

  /**
   * Fades the hut out by hand (at once, researched or not; e.g. beds only in winter), or takes
   * that back: research keeps what it found, a hand-made record without research goes.
   */
  private async setHutFaded(hut: Hut, faded: boolean): Promise<void> {
    this.hutResearchErrors.delete(hut.id);
    try {
      const response = await fetch(`${API_BASE}/huts/${hut.id}/fade`, { method: faded ? 'POST' : 'DELETE' });
      const body = (await response.json().catch(() => null)) as
        | { research?: HutResearch | null; error?: string }
        | null;
      if (!response.ok || !body || (faded && !body.research)) {
        throw new Error(body?.error ?? `Nicht gespeichert (${response.status})`);
      }
      hut.research = body.research ?? undefined;
      this.updateHutMarker(hut);
    } catch (err) {
      this.hutResearchErrors.set(hut.id, err instanceof Error ? err.message : 'Nicht gespeichert');
    } finally {
      this.refreshHutPopup(hut);
    }
  }

  /** The background research moved on to another hut: show it as busy in its popup. */
  protected onBackgroundResearchHutChange(osmId: string | null): void {
    const previous = this.backgroundResearchHutId;
    this.backgroundResearchHutId = osmId;
    for (const id of [previous, osmId]) {
      const hut = id ? this.huts.find((h) => h.id === id) : undefined;
      if (hut) {
        this.refreshHutPopup(hut);
      }
    }
  }

  /** The background research saved a hut: load it and update the marker. */
  protected async onBackgroundHutResearched(osmId: string): Promise<void> {
    const hut = this.huts.find((h) => h.id === osmId);
    if (!hut) {
      return;
    }
    try {
      const response = await fetch(`${API_BASE}/huts/${osmId}/research`);
      const body = (await response.json()) as { research: HutResearch | null };
      if (!response.ok || !body.research) {
        return;
      }
      hut.research = body.research;
      this.updateHutMarker(hut);
      this.refreshHutPopup(hut);
    } catch {
      // The next full load of the huts brings it.
    }
  }

  /** Zoom to a hut (out of its cluster) and open its popup. */
  protected showHutById(osmId: string): void {
    const marker = this.hutMarkers.get(osmId);
    const map = this.map;
    if (!marker || !map || !this.clusterGroup) {
      return;
    }
    if (!this.showHuts()) {
      this.showHuts.set(true);
      this.syncHutLayerVisibility();
    }
    if (this.clusterGroup.hasLayer(marker)) {
      this.clusterGroup.zoomToShowLayer(marker, () => marker.openPopup());
    } else if (map.hasLayer(marker)) {
      map.panTo(marker.getLatLng());
      marker.openPopup();
    } else {
      // Hidden because it is crowded: zoom in to where nothing clusters, which shows it.
      map.once('moveend', () => marker.openPopup());
      map.setView(marker.getLatLng(), HUT_CLUSTER_MAX_ZOOM);
    }
  }

  private refreshHutPopup(hut: Hut): void {
    const marker = this.hutMarkers.get(hut.id);
    const popup = marker?.getPopup();
    if (!marker || !popup?.isOpen()) {
      return;
    }
    popup.setContent(this.buildHutPopupHtml(hut));
    this.wireHutPopup(hut, popup);
  }

  private syncHutLayerVisibility(): void {
    if (!this.map || !this.clusterGroup) {
      return;
    }

    const visible = this.showHuts();
    for (const layer of [this.clusterGroup, this.unclusteredHutLayer]) {
      if (!layer) {
        continue;
      }
      const onMap = this.map.hasLayer(layer);
      if (visible && !onMap) {
        this.map.addLayer(layer);
      } else if (!visible && onMap) {
        this.map.removeLayer(layer);
      }
    }
  }

  private refreshVisibleTrails(): void {
    if (!this.map || !this.trailLayer) {
      return;
    }

    this.trailLayer.clearLayers();

    if (this.trailIndex.length === 0 || this.map.getZoom() < TRAIL_MIN_ZOOM) {
      return;
    }

    const viewBounds = this.map.getBounds().pad(0.1);
    const showUnrated = this.map.getZoom() >= UNRATED_TRAIL_MIN_ZOOM;
    const visible: TrailGeoJsonFeature[] = [];

    for (const entry of this.trailIndex) {
      if (!viewBounds.intersects(entry.bounds)) {
        continue;
      }
      if (!showUnrated && !entry.feature.properties.sacScale) {
        continue;
      }
      visible.push(entry.feature);
      if (visible.length >= TRAIL_MAX_FEATURES) {
        break;
      }
    }

    this.trailLayer.addData({
      type: 'FeatureCollection',
      features: visible,
    } as GeoJSON.FeatureCollection);
  }

  private syncDraftLayers(): void {
    if (!this.draftRouteLayer || !this.draftMarkersLayer) {
      return;
    }

    this.draftRouteLayer.clearLayers();
    this.renderRouteSegments(this.draftRouteLayer, this.planner.segments(), {
      weight: ROUTE_LINE_WEIGHT,
      opacity: 1,
      interactive: false,
    });

    if (this.draggingWaypointId) {
      return;
    }

    this.draftMarkersLayer.clearLayers();
    this.draftWaypointMarkers.clear();
    const waypoints = this.planner.waypoints();
    const nights = overnightNumbers(waypoints);

    waypoints.forEach((waypoint, index) => {
      const night = nights.get(waypoint.id);
      const marker = L.marker([waypoint.lat, waypoint.lng], {
        pane: this.waypointPaneName,
        draggable: this.planner.planning(),
        icon: this.createWaypointMarkerIcon(index + 1, night !== undefined),
        zIndexOffset: 1000,
        title: night !== undefined ? `Wegpunkt ${index + 1} · Ende von Tag ${night}, Übernachtung` : '',
      });

      marker.on('click', (event) => {
        L.DomEvent.stopPropagation(event);
        this.ngZone.run(() => this.openWaypointContextMenu(event, waypoint.id));
      });

      marker.on('dragstart', () => {
        this.draggingWaypointId = waypoint.id;
        this.closeWaypointContextMenu();
      });

      marker.on('drag', (event) => {
        const { lat, lng } = event.target.getLatLng();
        this.ngZone.run(() => this.planner.moveWaypointDuringDrag(waypoint.id, lat, lng));
      });

      marker.on('dragend', (event) => {
        const { lat, lng } = event.target.getLatLng();
        this.draggingWaypointId = null;
        this.ngZone.run(() => this.planner.finishWaypointDrag(waypoint.id, lat, lng));
      });

      this.draftWaypointMarkers.set(waypoint.id, marker);
      this.draftMarkersLayer?.addLayer(marker);
    });
  }

  private createWaypointMarkerIcon(label: number, overnight = false): L.DivIcon {
    const badge = overnight ? `<span class="route-waypoint-marker__night">${MOON_SVG}</span>` : '';
    return L.divIcon({
      className: overnight ? 'route-waypoint-marker route-waypoint-marker--overnight' : 'route-waypoint-marker',
      html: `<span class="route-waypoint-marker__circle">${label}</span>${badge}`,
      iconSize: [20, 20],
      iconAnchor: [10, 10],
    });
  }

  /** Overnight stops of the selected saved route, so its days are visible without editing. */
  private renderOvernightMarkers(route: SavedRoute): void {
    const nights = overnightNumbers(route.waypoints);
    for (const [index, waypoint] of route.waypoints.entries()) {
      const night = nights.get(waypoint.id);
      if (night === undefined) {
        continue;
      }
      const marker = L.marker([waypoint.lat, waypoint.lng], {
        pane: this.waypointPaneName,
        interactive: true,
        keyboard: false,
        icon: L.divIcon({
          className: 'route-overnight-marker',
          html: `<span class="route-overnight-marker__circle">${MOON_SVG}</span>`,
          iconSize: [18, 18],
          iconAnchor: [9, 9],
        }),
      });
      marker.bindTooltip(`Nacht ${night} · Ende von Tag ${night} (Wegpunkt ${index + 1})`, {
        direction: 'top',
        offset: [0, -8],
      });
      this.savedRouteLayer?.addLayer(marker);
    }
  }

  /** Arrowheads along a saved route, pointing from its start towards its end. */
  private renderDirectionArrows(route: SavedRoute, segments: RouteSegment[]): void {
    if (!this.map || !this.savedRouteLayer) {
      return;
    }

    const latLngs: L.LatLngExpression[] =
      segments.length > 0
        ? segments.flatMap((segment) => segment.geometry)
        : route.waypoints.map((waypoint) => [waypoint.lat, waypoint.lng] as L.LatLngTuple);
    const points = latLngs.map((latLng) => this.map!.latLngToLayerPoint(latLng));
    if (points.length < 2) {
      return;
    }

    const cumulative = [0];
    for (let i = 1; i < points.length; i++) {
      cumulative.push(cumulative[i - 1] + points[i].distanceTo(points[i - 1]));
    }
    const total = cumulative[cumulative.length - 1];
    if (total < ROUTE_ARROW_MIN_LENGTH_PX) {
      return;
    }

    const count = Math.max(1, Math.floor(total / ROUTE_ARROW_SPACING_PX));
    let index = 1;
    for (let n = 0; n < count; n++) {
      const target = ((n + 0.5) / count) * total;
      while (index < points.length - 1 && cumulative[index] < target) {
        index++;
      }
      const from = points[index - 1];
      const to = points[index];
      const length = cumulative[index] - cumulative[index - 1];
      if (length === 0) {
        continue;
      }
      const t = (target - cumulative[index - 1]) / length;
      const at = this.map.layerPointToLatLng(
        L.point(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t),
      );
      const angle = (Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI;

      this.savedRouteLayer.addLayer(
        L.marker(at, {
          pane: this.waypointPaneName,
          interactive: false,
          keyboard: false,
          icon: L.divIcon({
            className: 'route-direction-arrow',
            html: `<span class="route-direction-arrow__icon" style="transform: rotate(${angle.toFixed(1)}deg)">${ARROW_SVG}</span>`,
            iconSize: [16, 16],
            iconAnchor: [8, 8],
          }),
        }),
      );
    }
  }

  private openWaypointContextMenu(event: L.LeafletMouseEvent, waypointId: string): void {
    this.closeContextMenu();
    this.waypointContextMenu.set({
      x: event.containerPoint.x,
      y: event.containerPoint.y,
      waypointId,
    });
    this.suppressDocumentMenuClose = true;
  }

  private syncRoadOverlay(): void {
    if (!this.roadLayer) {
      return;
    }

    this.roadLayer.clearLayers();

    if (!this.planner.planning()) {
      return;
    }

    const features = this.roads.lastFeatures();
    if (features.length === 0) {
      return;
    }

    this.roadLayer.addData({
      type: 'FeatureCollection',
      features,
    } as GeoJSON.FeatureCollection);
  }

  private getRoutingBounds(): MapBounds {
    const bounds = this.map!.getBounds().pad(ROUTE_BOUNDS_PADDING);
    return {
      south: bounds.getSouth(),
      west: bounds.getWest(),
      north: bounds.getNorth(),
      east: bounds.getEast(),
    };
  }

  private getRouteBounds(route: SavedRoute): MapBounds {
    const bounds =
      route.geometry.length > 0
        ? L.latLngBounds(route.geometry).pad(ROUTE_BOUNDS_PADDING)
        : L.latLngBounds(route.waypoints.map((waypoint) => [waypoint.lat, waypoint.lng])).pad(
            ROUTE_BOUNDS_PADDING,
          );

    return {
      south: bounds.getSouth(),
      west: bounds.getWest(),
      north: bounds.getNorth(),
      east: bounds.getEast(),
    };
  }

  private syncSavedRouteLayers(): void {
    if (!this.savedRouteLayer) {
      return;
    }

    this.savedRouteLayer.clearLayers();
    this.savedRoutePolylines.clear();
    // Untracked: hover only restyles the lines (applyRouteHover), redrawing would end the hover.
    const hoveredId = untracked(() => this.navigation.hoveredTourId());
    const selectedId = this.savedRoutes.selectedRouteId();
    const editingRouteId = this.planner.editingRouteId();
    const zoom = this.map?.getZoom() ?? DEFAULT_ZOOM;
    // In the route detail view (a route selected, not planning) only that route is drawn.
    const detailOnly = selectedId != null && !this.planner.planning();
    const routes = [...this.savedRoutes.routes()]
      .filter((route) => !detailOnly || route.id === selectedId)
      .sort((a, b) => {
      if (a.id === selectedId) {
        return 1;
      }
      if (b.id === selectedId) {
        return -1;
      }
      return 0;
    });

    for (const route of routes) {
      if (route.id === editingRouteId) {
        continue;
      }

      const selected = route.id === selectedId;
      const segments = this.getRouteSegments(route);

      const weight = routeLineWeight(zoom, selected);
      const lines = this.renderRouteSegments(this.savedRouteLayer!, segments, {
        weight,
        opacity: 1,
        tooltip: route.name,
      });
      this.savedRoutePolylines.set(
        route.id,
        lines.map((line) => ({ line, weight })),
      );
      for (const line of lines) {
        if (route.id === hoveredId) {
          line.setStyle({ weight: weight + ROUTE_HOVER_EXTRA_WEIGHT });
        }
        this.bindSavedRouteEvents(line, route.id);
      }

      this.renderDirectionArrows(route, segments);

      if (selected || zoom >= OVERNIGHT_MARKER_MIN_ZOOM) {
        this.renderOvernightMarkers(route);
      }
    }
  }

  private getRouteSegments(route: SavedRoute): RouteSegment[] {
    if (route.segments && route.segments.length > 0) {
      return route.segments;
    }

    if (route.geometry.length === 0) {
      return [];
    }

    return [{ geometry: route.geometry, sacScale: 'unknown' }];
  }

  private renderRouteSegments(
    layer: L.LayerGroup,
    segments: RouteSegment[],
    options: { weight: number; opacity: number; tooltip?: string; interactive?: boolean },
  ): L.Polyline[] {
    const lines: L.Polyline[] = [];
    for (const segment of segments) {
      if (segment.geometry.length < 2) {
        continue;
      }

      const dashArray = segment.transit ? '8 8' : undefined;
      const casing = L.polyline(segment.geometry, {
        pane: this.routeCasingPaneName,
        color: ROUTE_CASING_COLOR,
        weight: routeCasingWeight(options.weight),
        opacity: 1,
        dashArray,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false,
      });
      const polyline = L.polyline(segment.geometry, {
        pane: this.routePaneName,
        color: getRouteSegmentColor(segment.sacScale, segment.transit === true),
        weight: options.weight,
        opacity: options.opacity,
        dashArray,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: options.interactive !== false,
      });

      layer.addLayer(casing);

      if (options.tooltip) {
        polyline.bindTooltip(options.tooltip, { sticky: true });
      }

      layer.addLayer(polyline);
      lines.push(polyline);
    }
    return lines;
  }

  /** Click opens the tour; hover highlights it here and in the sidebar. */
  private bindSavedRouteEvents(line: L.Polyline, routeId: string): void {
    line.on('click', (event: L.LeafletMouseEvent) => {
      // While planning or measuring a click on a route belongs to the map as before.
      if (this.planner.planning() || this.measure.active()) {
        return;
      }
      L.DomEvent.stop(event);
      this.ngZone.run(() => this.navigation.openTour(routeId));
    });
    line.on('mouseover', () => this.ngZone.run(() => this.navigation.hoveredTourId.set(routeId)));
    line.on('mouseout', () =>
      this.ngZone.run(() => {
        if (this.navigation.hoveredTourId() === routeId) {
          this.navigation.hoveredTourId.set(null);
        }
      }),
    );
  }

  private syncMapPlanningCursor(): void {
    const container = this.map?.getContainer();
    if (!container) {
      return;
    }

    container.classList.toggle('map-container--planning', this.planner.planning());
    container.classList.toggle('map-container--measuring', this.measure.isMeasuring());
  }

  private syncMeasureLayers(): void {
    if (!this.measureLayer) {
      return;
    }

    this.measureLayer.clearLayers();

    const active = this.measure.active();
    if (active) {
      this.addMeasureLine(active.start, active.end, true);
    }

    for (const pinned of this.measure.pinned()) {
      this.addMeasureLine(pinned.start, pinned.end, false);
    }

    this.updateMeasureLabelPositions();
    this.syncMapPlanningCursor();
  }

  private addMeasureLine(start: { lat: number; lng: number }, end: { lat: number; lng: number }, dashed: boolean): void {
    const line = L.polyline(
      [
        [start.lat, start.lng],
        [end.lat, end.lng],
      ],
      {
        pane: this.routePaneName,
        color: MEASURE_COLOR,
        weight: 3,
        opacity: 0.9,
        dashArray: dashed ? '8 8' : undefined,
        lineCap: 'round',
      },
    );

    const endpointStyle = {
      pane: this.routePaneName,
      radius: 5,
      color: '#ffffff',
      weight: 2,
      fillColor: MEASURE_COLOR,
      fillOpacity: 1,
    };

    this.measureLayer?.addLayer(line);
    this.measureLayer?.addLayer(L.circleMarker([start.lat, start.lng], endpointStyle));
    this.measureLayer?.addLayer(L.circleMarker([end.lat, end.lng], endpointStyle));
  }

  private updateMeasureLabelPositions(): void {
    if (!this.map) {
      this.measureLabels.set([]);
      return;
    }

    const labels: MeasureLabelPosition[] = [];

    const active = this.measure.active();
    if (active) {
      const mid = midpoint(active.start.lat, active.start.lng, active.end.lat, active.end.lng);
      const point = this.map.latLngToContainerPoint([mid.lat, mid.lng]);
      labels.push({
        id: 'active',
        x: point.x,
        y: point.y,
        distanceKm: this.measure.activeDistanceKm(),
        pinned: false,
      });
    }

    for (const pinned of this.measure.pinned()) {
      const mid = midpoint(pinned.start.lat, pinned.start.lng, pinned.end.lat, pinned.end.lng);
      const point = this.map.latLngToContainerPoint([mid.lat, mid.lng]);
      labels.push({
        id: pinned.id,
        x: point.x,
        y: point.y,
        distanceKm: pinned.distanceKm,
        pinned: true,
      });
    }

    this.measureLabels.set(labels);
  }

  private flyToRoute(route: SavedRoute): void {
    if (!this.map || route.geometry.length === 0) {
      return;
    }

    const bounds = L.latLngBounds(route.geometry);
    this.map.flyToBounds(bounds, { padding: [48, 48], maxZoom: 14 });
  }

  private buildHutPopupHtml(hut: Hut): string {
    const typeLabel = hut.hutType === 'alpine_hut' ? 'Alpenhütte' : 'Biwak / Selbstversorgerhütte';
    const elevation =
      hut.elevation != null ? `<div class="hut-popup__meta">${Math.round(hut.elevation)} m</div>` : '';
    const operator = hut.operator
      ? `<div class="hut-popup__meta">${escapeHtml(hut.operator)}</div>`
      : '';

    return `
      <div class="hut-popup">
        <strong class="hut-popup__name">${escapeHtml(hut.name)}</strong>
        <div class="hut-popup__type">${typeLabel}</div>
        ${elevation}
        ${operator}
        ${this.buildHutOvernightHtml(hut)}
        ${this.buildHutResearchHtml(hut)}
      </div>
    `;
  }

  /** While planning, editing or viewing a route: a button to end a day at this hut. */
  private buildHutOvernightHtml(hut: Hut): string {
    let overnight: boolean;
    if (this.planner.planning()) {
      overnight = this.planner.isOvernightHut(hut.lat, hut.lng);
    } else {
      const route = this.selectedRoute();
      if (!route) {
        return '';
      }
      overnight = isOvernightHut(route.waypoints, hut.lat, hut.lng);
    }
    return `
      <div class="hut-popup__overnight">
        <button type="button" class="hut-research__button" data-hut-overnight>
          ${MOON_SVG}${overnight ? 'Übernachtung entfernen' : 'Hier übernachten'}
        </button>
      </div>
    `;
  }

  private buildHutResearchHtml(hut: Hut): string {
    const research = hut.research;
    const busy = this.researchingHuts.has(hut.id) || this.backgroundResearchHutId === hut.id;
    const error = this.hutResearchErrors.get(hut.id);

    const button = busy
      ? `<div class="hut-research__status"><span class="hut-research__spinner"></span>Claude recherchiert … (1–3 Min.)</div>`
      : `<button type="button" class="hut-research__button" data-hut-research>
           ${research ? 'Neu recherchieren' : 'Mit Claude recherchieren'}
         </button>`;
    const errorHtml = error ? `<div class="hut-research__error">${escapeHtml(error)}</div>` : '';
    // Fading by hand works whatever research found (e.g. beds only in winter); research keeps it.
    const fadeButton = `<button type="button" class="hut-research__button" data-hut-fade
      title="Hütte jetzt ausblenden, z. B. wenn sie zur gewünschten Zeit keine Betten hat">Ausblenden</button>`;
    const unfadeButton = `<button type="button" class="hut-research__button" data-hut-unfade>Wieder anzeigen</button>`;
    const fadedNote = `<div class="hut-research__muted hut-research__faded">Von dir ausgeblendet</div>`;

    if (!research) {
      return `<div class="hut-research"><div class="hut-research__actions">${button}${fadeButton}</div>${errorHtml}</div>`;
    }

    if (research.manual) {
      return `
        <div class="hut-research">
          ${fadedNote}
          <div class="hut-research__actions">${unfadeButton}${button}</div>
          ${errorHtml}
        </div>
      `;
    }

    const beds = (n: number | null) => (n == null ? '–' : String(n));
    const bedsUnknown = research.dormBeds == null && research.roomBeds == null && research.totalBeds == null;
    // Research that found no beds fades the hut already: nothing to fade by hand.
    const fadeAction = research.fadedByHand ? unfadeButton : research.totalBeds === 0 ? '' : fadeButton;
    const stars =
      research.rating == null
        ? '<span class="hut-research__muted">keine Bewertungen gefunden</span>'
        : `<span class="hut-research__stars" style="--rating:${research.rating}"></span>
           ${research.rating.toFixed(1)}${research.ratingCount != null ? ` <span class="hut-research__muted">(${research.ratingCount})</span>` : ''}`;
    const link = (url: string, label: string) =>
      /^https?:\/\//i.test(url)
        ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
        : escapeHtml(label);
    const host = (url: string) => {
      try {
        return new URL(url).hostname.replace(/^www\./, '');
      } catch {
        return url;
      }
    };
    const date = new Date(research.researchedAt).toLocaleDateString('de-CH');

    return `
      <div class="hut-research">
        ${research.fadedByHand ? fadedNote : ''}
        <dl class="hut-research__facts">
          <dt>Bekanntheit</dt>
          <dd title="${escapeHtml(research.popularityNote)}">
            <span class="hut-research__bar"><span style="width:${research.popularity}%"></span></span>
            ${research.popularity}
          </dd>
          <dt>Betten</dt>
          <dd>${
            bedsUnknown
              ? '<span class="hut-research__muted">unbekannt</span>'
              : `${beds(research.dormBeds)} Lager · ${beds(research.roomBeds)} Zimmer${
                  research.totalBeds != null ? ` · ${research.totalBeds} insgesamt` : ''
                }`
          }</dd>
          <dt>Bewertung</dt>
          <dd title="${escapeHtml(research.ratingNote)}">${stars}</dd>
          ${research.season ? `<dt>Saison</dt><dd>${escapeHtml(research.season)}</dd>` : ''}
          ${research.website ? `<dt>Webseite</dt><dd>${link(research.website, host(research.website))}</dd>` : ''}
        </dl>
        ${research.summary ? `<p class="hut-research__summary">${escapeHtml(research.summary)}</p>` : ''}
        <details class="hut-research__details">
          <summary>Notizen &amp; Quellen</summary>
          ${research.popularityNote ? `<p>${escapeHtml(research.popularityNote)}</p>` : ''}
          ${research.ratingNote ? `<p>${escapeHtml(research.ratingNote)}</p>` : ''}
          <ul>${research.sources.map((url) => `<li>${link(url, host(url))}</li>`).join('')}</ul>
        </details>
        <div class="hut-research__footer">
          <span class="hut-research__muted">Recherchiert am ${escapeHtml(date)}</span>
          <div class="hut-research__actions">
            ${button}${fadeAction}
          </div>
        </div>
        ${errorHtml}
      </div>
    `;
  }
}

function lineBounds(coordinates: [number, number][]): L.LatLngBounds | null {
  let minLat = Infinity;
  let minLng = Infinity;
  let maxLat = -Infinity;
  let maxLng = -Infinity;

  for (const [lng, lat] of coordinates) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      continue;
    }
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }

  if (!Number.isFinite(minLat) || !Number.isFinite(minLng)) {
    return null;
  }

  return L.latLngBounds([minLat, minLng], [maxLat, maxLng]);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

const MOON_SVG =
  '<svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path fill="currentColor" d="M10.8 1.6a6.4 6.4 0 1 0 3.6 10.6A5.6 5.6 0 0 1 10.8 1.6Z"/></svg>';

/** Chevron pointing right (east); rotated to the route's heading. */
const ARROW_SVG =
  '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 2.5 11.5 8 4 13.5" fill="none" stroke="#1f2937" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 2.5 11.5 8 4 13.5" fill="none" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** Night number (1-based) per overnight waypoint; the first and last waypoints never count. */
function overnightNumbers(waypoints: readonly Waypoint[]): Map<string, number> {
  return new Map(
    overnightWaypointIndexes(waypoints).map((index, night) => [waypoints[index].id, night + 1]),
  );
}
