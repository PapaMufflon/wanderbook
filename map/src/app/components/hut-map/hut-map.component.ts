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
  NgZone,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import * as L from 'leaflet';
import 'leaflet.markercluster';
import {
  Hut,
  HutGeoJsonCollection,
  HutType,
} from '../../models/hut.model';
import { RouteMarks, RouteSegment, SavedRoute, WaypointLink } from '../../models/route.model';
import {
  SacScale,
  TrailGeoJsonCollection,
  TrailGeoJsonFeature,
} from '../../models/trail.model';
import { RoutePlannerService, ROUTE_MIN_ZOOM } from '../../services/route-planner.service';
import { ElevationService } from '../../services/elevation.service';
import { MeasureService } from '../../services/measure.service';
import { SavedRoutesService } from '../../services/saved-routes.service';
import { TrailGraphService } from '../../services/trail-graph.service';
import { OverpassRoadsService } from '../../services/overpass-roads.service';
import { MapBounds } from '../../models/road.model';
import { midpoint } from '../../utils/geo.utils';
import { getRouteSegmentColor, SAC_COLORS } from '../../utils/sac-colors';
import { MapProgressOverlayComponent } from '../map-progress-overlay/map-progress-overlay.component';
import { RouteInfoPanelComponent } from '../route-info-panel/route-info-panel.component';
import { RouteMarksComponent } from '../route-marks/route-marks.component';
import { SplitterComponent, SplitterSide } from '../splitter/splitter.component';
import { DEFAULT_TOP_SIZE, PanelLayoutService } from '../../services/panel-layout.service';
import { API_BASE } from '../../api-base';
import { createHutMarkerIcon } from './hut-marker.icon';

const EASTERN_ALPS_CENTER: L.LatLngExpression = [47.3, 12.8];
/** west,south,east,north — matches Overpass fetch bbox */
const EASTERN_ALPS_BBOX = '9.5,45.5,16.5,48.5';
const DEFAULT_ZOOM = 8;
/** px: smallest top row (map + elevation chart) and smallest room left for the details below it. */
const TOP_MIN_SIZE = 120;
const DETAILS_MIN_SIZE = 180;
const TRAIL_MIN_ZOOM = 11;
const TRAIL_MAX_FEATURES = 8000;
const TRAIL_FETCH_PAD = 0.25;
const TRAIL_FETCH_DEBOUNCE_MS = 350;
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
/** Light halo drawn under the SAC-colored stroke so it separates from the same-colored trail net. */
const ROUTE_CASING_COLOR = '#ffffff';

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
    RouteMarksComponent,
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
  protected readonly trailGraph = inject(TrailGraphService);
  protected readonly overpassRoads = inject(OverpassRoadsService);
  protected readonly elevationService = inject(ElevationService);
  private readonly ngZone = inject(NgZone);

  protected huts: Hut[] = [];
  protected hutCount = 0;
  protected trailCount = 0;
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
      return { message: 'Loading huts & trails…', progress: null };
    }

    if (this.trailGraph.building()) {
      return { message: 'Building trail graph…', progress: null };
    }

    if (this.planner.preparing()) {
      return {
        message: this.planner.isEditing()
          ? 'Preparing route for editing…'
          : 'Preparing new route…',
        progress: null,
      };
    }

    if (this.overpassRoads.loading()) {
      return { message: 'Downloading local roads…', progress: null };
    }

    if (this.trailGraph.extending()) {
      return { message: 'Merging roads into route graph…', progress: null };
    }

    if (this.routeActionLoading()) {
      return { message: this.routeActionMessage(), progress: null };
    }

    const elevationProgress = this.elevationService.fetchProgress();
    if (elevationProgress != null && this.selectedRoute() && !this.planner.planning()) {
      return {
        message: `Loading elevation profile (${elevationProgress}%)…`,
        progress: elevationProgress / 100,
      };
    }

    return null;
  });

  private readonly routeActionMessage = computed(() => {
    if (this.pendingRouteAction() === 'edit') {
      return 'Opening route editor…';
    }
    return 'Starting route…';
  });

  private readonly pendingRouteAction = signal<'edit' | 'plan' | null>(null);

  protected readonly legendItems = [
    { label: 'T1–T2', color: SAC_COLORS.T1 },
    { label: 'T3', color: SAC_COLORS.T3 },
    { label: 'T4–T6', color: SAC_COLORS.T4 },
    { label: 'Unknown', color: SAC_COLORS.unknown },
  ] as const;

  private map?: L.Map;
  private clusterGroup?: L.MarkerClusterGroup;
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
  private trailsBuilt = false;
  private trailFetchTimer: ReturnType<typeof setTimeout> | null = null;
  private trailFetchInFlight = false;
  private draftRouteLayer?: L.LayerGroup;
  private draftMarkersLayer?: L.LayerGroup;
  private savedRouteLayer?: L.LayerGroup;
  private measureLayer?: L.LayerGroup;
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
    if (!this.measure.active()) {
      return;
    }
    this.measure.updateEnd(event.latlng.lat, event.latlng.lng);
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
      this.overpassRoads.lastFeatures();
      this.syncDraftLayers();
      this.syncRoadOverlay();
      this.syncMapPlanningCursor();
    });

    effect(() => {
      this.savedRoutes.routes();
      this.savedRoutes.selectedRouteId();
      this.planner.editingRouteId();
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
    this.map?.off('click', this.onMapClick);
    this.clusterGroup?.clearLayers();
    this.trailLayer?.clearLayers();
    this.roadLayer?.clearLayers();
    this.draftRouteLayer?.clearLayers();
    this.draftMarkersLayer?.clearLayers();
    this.savedRouteLayer?.clearLayers();
    this.measureLayer?.clearLayers();
    this.map?.remove();
    this.map = undefined;
    this.clusterGroup = undefined;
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
      this.showMapNotice(`Zoom in closer (level ${ROUTE_MIN_ZOOM}+) before starting a route.`);
      return;
    }

    const ok = await this.runRouteAction('plan', () =>
      this.planner.preparePlanning(this.getRoutingBounds(), this.map!.getZoom()),
    );
    if (!ok) {
      this.showMapNotice(this.planner.statusMessage() ?? 'Could not start routing.');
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
      this.showMapNotice(`Zoom in closer (level ${ROUTE_MIN_ZOOM}+) before starting a route.`);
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
      this.showMapNotice(this.planner.statusMessage() ?? 'Could not start route here.');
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
      this.trailGraph.building() ||
      !this.trailGraph.ready() ||
      this.planner.preparing() ||
      this.trailGraph.extending() ||
      this.overpassRoads.loading()
    );
  }

  protected async startEditing(event: MouseEvent, route: SavedRoute): Promise<void> {
    event.stopPropagation();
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
      this.showMapNotice(this.planner.statusMessage() ?? 'Could not start editing route.');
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
    const route = this.planner.saveEditedRoute();
    if (!route) {
      return;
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

  protected onRouteSelect(route: SavedRoute): void {
    if (this.planner.planning()) {
      return;
    }

    const nextId = this.savedRoutes.selectedRouteId() === route.id ? null : route.id;
    this.savedRoutes.selectRoute(nextId);
    if (nextId) {
      this.flyToRoute(route);
    }
  }

  protected deleteRoute(event: MouseEvent, routeId: string): void {
    event.stopPropagation();
    void this.savedRoutes.deleteRoute(routeId);
  }

  protected async onRouteMarksChange(route: SavedRoute, marks: RouteMarks): Promise<void> {
    try {
      await this.savedRoutes.updateRoute({ ...route, marks });
    } catch {
      this.showMapNotice('Failed to update route marks.');
    }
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

  protected closeRouteInfo(): void {
    this.savedRoutes.selectRoute(null);
  }

  private invalidateMapSize(): void {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => this.map?.invalidateSize());
    });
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
        return {
          color: SAC_COLORS[scale ?? 'unknown'],
          weight: 3,
          opacity: 0.85,
          lineCap: 'round',
          lineJoin: 'round',
        };
      },
      onEachFeature: (feature, layer) => {
        const props = feature.properties as TrailGeoJsonFeature['properties'] | undefined;
        const name = props?.name || 'Unnamed trail';
        const rating = props?.sacScale ?? 'Unknown';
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
      maxClusterRadius: 50,
      showCoverageOnHover: false,
      spiderfyOnMaxZoom: true,
    });
    this.map.addLayer(this.clusterGroup);

    this.map.on('moveend', this.onMapMove);
    this.map.on('zoomend', this.onMapMove);
    this.map.on('move', () => this.updateMeasureLabelPositions());
    this.map.on('zoom', () => this.updateMeasureLabelPositions());
    this.map.on('mousemove', this.onMapMouseMove);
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
        this.hutCount = hutResult.value.length;
      } else {
        this.hutCount = 0;
        errors.push(
          hutResult.reason instanceof Error
            ? hutResult.reason.message
            : 'Failed to load huts',
        );
      }

      if (shouldLoadTrails) {
        if (trailResult.status === 'fulfilled') {
          this.mergeTrails(trailResult.value.features);
          this.refreshVisibleTrails();
          this.trailGraph.build(
            trailResult.value.features.map((feature) => ({
              geometry: feature.geometry,
              sacScale: feature.properties.sacScale ?? 'unknown',
            })),
          );
          this.trailsBuilt = true;
        } else {
          this.trailCount = 0;
          errors.push(
            trailResult.reason instanceof Error
              ? trailResult.reason.message
              : 'Failed to load trails',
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

      if (!this.trailsBuilt) {
        this.mergeTrails(features);
        this.refreshVisibleTrails();
        this.trailGraph.build(
          features.map((feature) => ({
            geometry: feature.geometry,
            sacScale: feature.properties.sacScale ?? 'unknown',
          })),
        );
        this.trailsBuilt = true;
        return;
      }

      const newFeatures = features.filter(
        (feature) => !this.loadedTrailIds.has(feature.properties.osmId),
      );
      if (newFeatures.length === 0) {
        this.refreshVisibleTrails();
        return;
      }

      this.mergeTrails(newFeatures);
      this.refreshVisibleTrails();
      await this.trailGraph.extend(
        newFeatures.map((feature) => ({
          geometry: feature.geometry,
          sacScale: feature.properties.sacScale ?? 'unknown',
        })),
      );
    } catch {
      // Soft-fail: keep existing trails/graph if a pan fetch fails or hits the cap.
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
    this.trailCount = this.trailIndex.length;
  }

  private async fetchHuts(bbox: string): Promise<Hut[]> {
    const response = await fetch(`${API_BASE}/huts?bbox=${encodeURIComponent(bbox)}`);
    if (!response.ok) {
      throw new Error(`Failed to load huts (${response.status})`);
    }

    const collection = (await response.json()) as HutGeoJsonCollection;
    return collection.features
      .map((feature) => this.featureToHut(feature))
      .filter((hut): hut is Hut => hut != null);
  }

  private currentTrailBbox(): string | null {
    if (!this.map) {
      return null;
    }

    const bounds = this.map.getBounds().pad(TRAIL_FETCH_PAD);
    const west = bounds.getWest();
    const south = bounds.getSouth();
    const east = bounds.getEast();
    const north = bounds.getNorth();
    return `${west},${south},${east},${north}`;
  }

  private async fetchTrailsForMapBounds(): Promise<{
    features: TrailGeoJsonFeature[];
  }> {
    const bbox = this.currentTrailBbox();
    if (!bbox) {
      return { features: [] };
    }

    const response = await fetch(`${API_BASE}/trails?bbox=${encodeURIComponent(bbox)}`);
    if (!response.ok) {
      throw new Error(`Failed to load trails (${response.status})`);
    }

    const collection = (await response.json()) as TrailGeoJsonCollection & {
      truncated?: boolean;
    };
    const features: TrailGeoJsonFeature[] = [];

    for (const feature of collection.features) {
      if (feature.geometry?.type !== 'LineString' || feature.geometry.coordinates.length < 2) {
        continue;
      }
      features.push(feature);
    }

    return { features };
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
      name: feature.properties.name || 'Unnamed hut',
      lat,
      lng,
      elevation: feature.properties.ele,
      hutType,
      operator: feature.properties.operator,
    };
  }

  private renderHuts(huts: Hut[]): void {
    if (!this.map || !this.clusterGroup) {
      return;
    }

    this.clusterGroup.clearLayers();

    const markers = huts.map((hut) => {
      const marker = L.marker([hut.lat, hut.lng], {
        icon: createHutMarkerIcon(hut.hutType),
        title: hut.name,
      });
      marker.bindPopup(this.buildHutPopupHtml(hut));
      return marker;
    });

    this.clusterGroup.addLayers(markers);
    this.syncHutLayerVisibility();
  }

  private syncHutLayerVisibility(): void {
    if (!this.map || !this.clusterGroup) {
      return;
    }

    const visible = this.showHuts();
    const onMap = this.map.hasLayer(this.clusterGroup);

    if (visible && !onMap) {
      this.map.addLayer(this.clusterGroup);
    } else if (!visible && onMap) {
      this.map.removeLayer(this.clusterGroup);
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
    const visible: TrailGeoJsonFeature[] = [];

    for (const entry of this.trailIndex) {
      if (!viewBounds.intersects(entry.bounds)) {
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

    waypoints.forEach((waypoint, index) => {
      const marker = L.marker([waypoint.lat, waypoint.lng], {
        pane: this.waypointPaneName,
        draggable: this.planner.planning(),
        icon: this.createWaypointMarkerIcon(index + 1),
        zIndexOffset: 1000,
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

  private createWaypointMarkerIcon(label: number): L.DivIcon {
    return L.divIcon({
      className: 'route-waypoint-marker',
      html: `<span class="route-waypoint-marker__circle">${label}</span>`,
      iconSize: [20, 20],
      iconAnchor: [10, 10],
    });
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

    const features = this.overpassRoads.lastFeatures();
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
    const selectedId = this.savedRoutes.selectedRouteId();
    const editingRouteId = this.planner.editingRouteId();
    const zoom = this.map?.getZoom() ?? DEFAULT_ZOOM;
    const routes = [...this.savedRoutes.routes()].sort((a, b) => {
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

      this.renderRouteSegments(this.savedRouteLayer!, segments, {
        weight: routeLineWeight(zoom, selected),
        opacity: 1,
        tooltip: route.name,
      });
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
  ): void {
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
    }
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
    const typeLabel = hut.hutType === 'alpine_hut' ? 'Alpine hut' : 'Wilderness hut';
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
