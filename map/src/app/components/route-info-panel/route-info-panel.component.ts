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
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { API_BASE } from '../../api-base';
import { Hut } from '../../models/hut.model';
import { ARTICLE_TARGET_CHARS, RouteMarks, SavedRoute } from '../../models/route.model';
import { articleStats, formatCount } from '../../utils/article.utils';
import { ElevationService } from '../../services/elevation.service';
import { SavedRoutesService } from '../../services/saved-routes.service';
import {
  ProfileSample,
  RouteElevationStats,
  RouteMarkerOnProfile,
  buildRouteMarkers,
  countedRouteLengthKm,
  interpolateElevationAtDistance,
  routeElevationChange,
  routeElevationStats,
  sampleCountedRoute,
} from '../../utils/route-profile.utils';
import { RouteMarksComponent } from '../route-marks/route-marks.component';

interface RouteImageItem {
  name: string;
  url: string;
  kind: 'image' | 'video' | 'raw';
}

type ArticleSaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

/** Idle time after the last keystroke before the article autosaves. */
const ARTICLE_AUTOSAVE_MS = 1200;
/** Idle time before the screen-reader character count is announced. */
const ARTICLE_ANNOUNCE_MS = 1000;

const SUPPORTS_FIELD_SIZING =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
    ? CSS.supports('field-sizing', 'content')
    : false;

interface ChartLayout {
  width: number;
  height: number;
  padding: { top: number; right: number; bottom: number; left: number };
}

interface ChartPoint {
  x: number;
  y: number;
  distanceKm: number;
  elevation: number;
}

interface AxisTick {
  value: number;
  position: number;
  label: string;
}

interface MarkerPoint {
  marker: RouteMarkerOnProfile;
  x: number;
  y: number;
  axisY: number;
  label: string;
  labelX: number;
  labelY: number;
  distanceLabel: string;
  distanceLabelX: number;
}

interface ChartMarkerLabel {
  id: string;
  label: string;
  leftPct: number;
  topPct: number;
  kind: 'waypoint' | 'hut';
}

@Component({
  selector: 'app-route-info-panel',
  imports: [RouteMarksComponent],
  templateUrl: './route-info-panel.component.html',
  styleUrl: './route-info-panel.component.scss',
})
export class RouteInfoPanelComponent implements AfterViewInit, OnDestroy {
  readonly route = input.required<SavedRoute>();
  readonly huts = input<Hut[]>([]);
  readonly closed = output<void>();

  @ViewChild('chartContainer')
  private chartContainer?: ElementRef<HTMLElement>;

  @ViewChild('chartSvg')
  private chartSvg?: ElementRef<SVGSVGElement>;

  @ViewChild('nameInput')
  private nameInput?: ElementRef<HTMLInputElement>;

  @ViewChild('folderInput')
  private folderInput?: ElementRef<HTMLInputElement>;

  @ViewChild('articleInput')
  private articleInput?: ElementRef<HTMLTextAreaElement>;

  private readonly elevationService = inject(ElevationService);
  private readonly savedRoutes = inject(SavedRoutesService);
  private readonly resizeObserver = new ResizeObserver(() => this.updateChartLayout());
  private loadGeneration = 0;
  private imagesLoadGeneration = 0;
  private profileRouteKey: string | null = null;
  private renaming = false;
  private savingFolder = false;
  protected savingMarks = false;

  /** Id of the route the article draft belongs to. */
  private articleRouteId: string | null = null;
  private articleTimer: ReturnType<typeof setTimeout> | undefined;
  private articleAnnounceTimer: ReturnType<typeof setTimeout> | undefined;
  private articleSaveSeq = 0;

  private readonly imageSource = computed(
    () => ({ id: this.route().id, folder: this.route().imageFolder }),
    { equal: (a, b) => a.id === b.id && a.folder === b.folder },
  );

  protected readonly articleTarget = ARTICLE_TARGET_CHARS;
  protected readonly articleTargetLabel = formatCount(ARTICLE_TARGET_CHARS);
  protected readonly draftArticle = signal('');
  protected readonly articleFocused = signal(false);
  protected readonly articleSaveState = signal<ArticleSaveState>('idle');
  protected readonly articleError = signal<string | null>(null);
  protected readonly articleAnnouncement = signal('');
  protected readonly articleStats = computed(() => articleStats(this.draftArticle()));
  protected readonly articleCharsLabel = computed(() => formatCount(this.articleStats().chars));
  protected readonly articleWordsLabel = computed(() => formatCount(this.articleStats().words));

  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly nameFocused = signal(false);
  protected readonly draftName = signal('');
  protected readonly renameError = signal<string | null>(null);
  protected readonly folderFocused = signal(false);
  protected readonly draftFolder = signal('');
  protected readonly folderError = signal<string | null>(null);
  protected readonly marksError = signal<string | null>(null);
  protected readonly imagesLoading = signal(false);
  protected readonly imagesError = signal<string | null>(null);
  protected readonly images = signal<RouteImageItem[]>([]);
  protected readonly lightboxUrl = signal<string | null>(null);
  protected readonly lightboxName = signal<string | null>(null);
  protected readonly lightboxKind = signal<'image' | 'video' | 'raw' | null>(null);
  protected readonly profileSamples = signal<ProfileSample[]>([]);
  protected readonly routeMarkers = signal<RouteMarkerOnProfile[]>([]);
  protected readonly totalKm = signal(0);
  protected readonly ascentM = signal(0);
  protected readonly descentM = signal(0);
  protected readonly elevationStats = signal<RouteElevationStats | null>(null);
  protected readonly chartLayout = signal<ChartLayout>({
    width: 640,
    height: 180,
    padding: { top: 28, right: 16, bottom: 28, left: 44 },
  });
  protected readonly chartLine = signal<string>('');
  protected readonly chartArea = signal<string>('');
  protected readonly chartPoints = signal<ChartPoint[]>([]);
  protected readonly yTicks = signal<AxisTick[]>([]);
  protected readonly xTicks = signal<AxisTick[]>([]);
  protected readonly hutDistanceLabels = signal<AxisTick[]>([]);
  protected readonly markerPoints = signal<MarkerPoint[]>([]);
  protected readonly markerLabels = signal<ChartMarkerLabel[]>([]);

  constructor() {
    effect(() => {
      const route = this.route();
      const huts = this.huts();
      void this.loadProfile(route, huts);
    });

    effect(() => {
      const name = this.route().name;
      if (!this.nameFocused()) {
        this.draftName.set(name);
      }
    });

    effect(() => {
      const folder = this.route().imageFolder ?? '';
      if (!this.folderFocused()) {
        this.draftFolder.set(folder);
      }
    });

    // Only id + folder matter for the gallery; other edits (article, name, marks)
    // replace the route object and must not reload every image.
    effect(() => {
      const { id, folder } = this.imageSource();
      untracked(() => void this.loadImages(id, folder));
    });

    effect(() => {
      const route = this.route();
      untracked(() => this.syncArticleFromRoute(route));
    });

    effect(() => {
      this.profileSamples();
      this.routeMarkers();
      this.chartLayout();
      this.rebuildChart();
    });
  }

  ngAfterViewInit(): void {
    if (this.chartContainer) {
      this.resizeObserver.observe(this.chartContainer.nativeElement);
      this.updateChartLayout();
    }
  }

  ngOnDestroy(): void {
    this.resizeObserver.disconnect();
    clearTimeout(this.articleAnnounceTimer);
    // The save runs in the root service, so it completes after the panel closes.
    void this.flushArticle();
  }

  @HostListener('window:beforeunload', ['$event'])
  protected onBeforeUnload(event: BeforeUnloadEvent): void {
    const state = this.articleSaveState();
    if (state === 'dirty' || state === 'saving' || state === 'error') {
      void this.flushArticle();
      event.preventDefault();
    }
  }

  protected onArticleFocus(): void {
    this.articleFocused.set(true);
  }

  protected onArticleInput(event: Event): void {
    const target = event.target as HTMLTextAreaElement;
    this.draftArticle.set(target.value);
    this.articleSaveState.set('dirty');
    this.autosizeArticle();

    clearTimeout(this.articleTimer);
    this.articleTimer = setTimeout(() => void this.flushArticle(), ARTICLE_AUTOSAVE_MS);

    clearTimeout(this.articleAnnounceTimer);
    this.articleAnnounceTimer = setTimeout(() => {
      const stats = this.articleStats();
      this.articleAnnouncement.set(
        `${this.articleCharsLabel()} of ${this.articleTargetLabel} characters` +
          (stats.state === 'over' ? ', over the target length' : ''),
      );
    }, ARTICLE_ANNOUNCE_MS);
  }

  protected onArticleKeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void this.flushArticle();
    }
  }

  protected onArticleBlur(): void {
    this.articleFocused.set(false);
    void this.flushArticle();
  }

  protected retryArticleSave(): void {
    void this.flushArticle();
  }

  /** Saves the current draft to the route it belongs to, if there is anything unsaved. */
  private flushArticle(): Promise<void> {
    clearTimeout(this.articleTimer);
    this.articleTimer = undefined;

    const routeId = this.articleRouteId;
    const state = this.articleSaveState();
    if (!routeId || (state !== 'dirty' && state !== 'error')) {
      return Promise.resolve();
    }

    const text = this.draftArticle();
    const seq = ++this.articleSaveSeq;
    const isCurrent = () => this.articleRouteId === routeId && seq === this.articleSaveSeq;

    this.articleSaveState.set('saving');
    this.articleError.set(null);

    return this.savedRoutes.saveArticle(routeId, text).then(
      () => {
        if (isCurrent() && this.articleSaveState() === 'saving') {
          this.articleSaveState.set('saved');
        }
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : 'Failed to save article';
        if (isCurrent()) {
          this.articleSaveState.set('error');
          this.articleError.set(message);
        } else {
          console.error(`Article for route ${routeId} could not be saved:`, message);
        }
      },
    );
  }

  private syncArticleFromRoute(route: SavedRoute): void {
    if (route.id !== this.articleRouteId) {
      // Switching routes: save the previous draft to its own route first.
      void this.flushArticle();
      this.articleSaveSeq++;
      this.articleRouteId = route.id;
      this.draftArticle.set(route.article ?? '');
      this.articleSaveState.set('idle');
      this.articleError.set(null);
      this.articleAnnouncement.set('');
      queueMicrotask(() => this.autosizeArticle());
      return;
    }

    const state = this.articleSaveState();
    if (!this.articleFocused() && (state === 'idle' || state === 'saved')) {
      this.draftArticle.set(route.article ?? '');
      queueMicrotask(() => this.autosizeArticle());
    }
  }

  /** Fallback for browsers without `field-sizing: content`. */
  private autosizeArticle(): void {
    const textarea = this.articleInput?.nativeElement;
    if (SUPPORTS_FIELD_SIZING || !textarea) {
      return;
    }
    textarea.style.height = 'auto';
    textarea.style.height = `${textarea.scrollHeight + 2}px`;
  }

  protected formatDistanceKm(distanceKm: number): string {
    if (distanceKm < 10) {
      return `${distanceKm.toFixed(2)} km`;
    }
    return `${distanceKm.toFixed(1)} km`;
  }

  protected formatElevationM(meters: number): string {
    return `${Math.round(meters)} m`;
  }

  protected chartAriaLabel(): string {
    const huts = this.routeMarkers().filter((marker) => marker.kind === 'hut');
    if (huts.length === 0) {
      return 'Elevation profile';
    }
    return `Elevation profile with ${huts.map((marker) => marker.label).join(', ')}`;
  }

  protected closePanel(): void {
    this.closed.emit();
  }

  protected onNameFocus(): void {
    this.nameFocused.set(true);
    this.renameError.set(null);
  }

  protected onDraftNameInput(event: Event): void {
    const target = event.target as HTMLInputElement;
    this.draftName.set(target.value);
  }

  protected onNameKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      this.nameInput?.nativeElement.blur();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      this.cancelNameEdit();
      this.nameInput?.nativeElement.blur();
    }
  }

  protected cancelNameEdit(): void {
    this.draftName.set(this.route().name);
    this.nameFocused.set(false);
    this.renameError.set(null);
  }

  protected async commitNameEdit(): Promise<void> {
    if (this.renaming) {
      return;
    }

    this.nameFocused.set(false);

    const name = this.draftName().trim();
    const current = this.route();
    if (!name || name === current.name) {
      this.draftName.set(current.name);
      this.renameError.set(null);
      return;
    }

    this.renaming = true;
    this.renameError.set(null);
    try {
      await this.savedRoutes.patchRoute(current.id, (route) => ({ ...route, name }));
    } catch (err) {
      this.renameError.set(err instanceof Error ? err.message : 'Failed to rename route');
      this.draftName.set(current.name);
    } finally {
      this.renaming = false;
    }
  }

  protected onFolderFocus(): void {
    this.folderFocused.set(true);
    this.folderError.set(null);
  }

  protected onDraftFolderInput(event: Event): void {
    const target = event.target as HTMLInputElement;
    this.draftFolder.set(target.value);
  }

  protected onFolderKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      this.folderInput?.nativeElement.blur();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      this.cancelFolderEdit();
      this.folderInput?.nativeElement.blur();
    }
  }

  protected cancelFolderEdit(): void {
    this.draftFolder.set(this.route().imageFolder ?? '');
    this.folderFocused.set(false);
    this.folderError.set(null);
  }

  protected async commitFolderEdit(): Promise<void> {
    if (this.savingFolder) {
      return;
    }

    this.folderFocused.set(false);

    const folder = this.draftFolder().trim();
    const current = this.route();
    const currentFolder = current.imageFolder ?? '';
    if (folder === currentFolder) {
      this.draftFolder.set(currentFolder);
      this.folderError.set(null);
      return;
    }

    this.savingFolder = true;
    this.folderError.set(null);
    try {
      await this.savedRoutes.patchRoute(current.id, (route) => {
        const next: SavedRoute = { ...route };
        if (folder) {
          next.imageFolder = folder;
        } else {
          delete next.imageFolder;
        }
        return next;
      });
    } catch (err) {
      this.folderError.set(err instanceof Error ? err.message : 'Failed to update image folder');
      this.draftFolder.set(currentFolder);
    } finally {
      this.savingFolder = false;
    }
  }

  protected currentMarks(): RouteMarks {
    return this.route().marks;
  }

  protected async onMarksChange(marks: RouteMarks): Promise<void> {
    if (this.savingMarks) {
      return;
    }

    const current = this.route();
    const previous = current.marks;
    if (
      marks.hike === previous.hike &&
      marks.photo === previous.photo &&
      marks.text === previous.text
    ) {
      this.marksError.set(null);
      return;
    }

    this.savingMarks = true;
    this.marksError.set(null);
    try {
      await this.savedRoutes.patchRoute(current.id, (route) => ({ ...route, marks }));
    } catch (err) {
      this.marksError.set(err instanceof Error ? err.message : 'Failed to update marks');
    } finally {
      this.savingMarks = false;
    }
  }

  protected openLightbox(image: RouteImageItem): void {
    this.lightboxUrl.set(image.url);
    this.lightboxName.set(image.name);
    this.lightboxKind.set(image.kind);
  }

  protected closeLightbox(): void {
    this.lightboxUrl.set(null);
    this.lightboxName.set(null);
    this.lightboxKind.set(null);
  }

  protected lightboxDownloadUrl(): string | null {
    const url = this.lightboxUrl();
    if (!url || this.lightboxKind() !== 'raw') {
      return null;
    }
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}download=1`;
  }

  @HostListener('document:keydown.escape')
  protected onDocumentEscape(): void {
    if (this.lightboxUrl()) {
      this.closeLightbox();
    }
  }

  private async loadImages(routeId: string, imageFolder: string | undefined): Promise<void> {
    const generation = ++this.imagesLoadGeneration;
    this.closeLightbox();

    if (!imageFolder?.trim()) {
      this.images.set([]);
      this.imagesError.set(null);
      this.imagesLoading.set(false);
      return;
    }

    this.imagesLoading.set(true);
    this.imagesError.set(null);

    try {
      const response = await fetch(`${API_BASE}/routes/${encodeURIComponent(routeId)}/images`);
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to load images (${response.status})`);
      }

      const parsed = (await response.json()) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error('Invalid images response');
      }

      const items: RouteImageItem[] = [];
      for (const entry of parsed) {
        if (!entry || typeof entry !== 'object') {
          continue;
        }
        const item = entry as Partial<RouteImageItem>;
        if (typeof item.name !== 'string' || typeof item.url !== 'string') {
          continue;
        }
        const kind =
          item.kind === 'image' || item.kind === 'video' || item.kind === 'raw'
            ? item.kind
            : 'image';
        items.push({ name: item.name, url: item.url, kind });
      }

      if (generation !== this.imagesLoadGeneration) {
        return;
      }
      this.images.set(items);
    } catch (err) {
      if (generation !== this.imagesLoadGeneration) {
        return;
      }
      this.images.set([]);
      this.imagesError.set(err instanceof Error ? err.message : 'Failed to load images');
    } finally {
      if (generation === this.imagesLoadGeneration) {
        this.imagesLoading.set(false);
      }
    }
  }

  private async loadProfile(route: SavedRoute, huts: Hut[]): Promise<void> {
    const routeKey = profileRouteKey(route);
    if (routeKey !== this.profileRouteKey) {
      this.cancelNameEdit();
      this.cancelFolderEdit();
    }

    const markers = buildRouteMarkers(route, huts);
    this.routeMarkers.set(markers);
    this.totalKm.set(countedRouteLengthKm(route));

    if (routeKey === this.profileRouteKey) {
      return;
    }

    this.profileRouteKey = routeKey;
    const generation = ++this.loadGeneration;
    this.loading.set(true);
    this.error.set(null);
    this.ascentM.set(0);
    this.descentM.set(0);
    this.elevationStats.set(null);

    const samples = sampleCountedRoute(route);
    if (samples.length < 2) {
      this.profileSamples.set([]);
      this.loading.set(false);
      return;
    }

    try {
      const elevations = await this.elevationService.fetchElevations(samples);
      if (generation !== this.loadGeneration) {
        return;
      }

      const enriched = samples.map((sample, index) => ({
        ...sample,
        elevation: elevations[index] ?? undefined,
      }));

      this.profileSamples.set(enriched);
      const change = routeElevationChange(enriched);
      this.ascentM.set(change.ascentM);
      this.descentM.set(change.descentM);
      this.elevationStats.set(routeElevationStats(enriched));
    } catch (err) {
      if (generation !== this.loadGeneration) {
        return;
      }
      this.profileSamples.set([]);
      this.error.set(err instanceof Error ? err.message : 'Failed to load elevation profile');
    } finally {
      if (generation === this.loadGeneration) {
        this.loading.set(false);
        queueMicrotask(() => this.updateChartLayout());
      }
    }
  }

  private updateChartLayout(): void {
    const wrap = this.chartContainer?.nativeElement;
    const svg = this.chartSvg?.nativeElement;
    const width = svg?.clientWidth || wrap?.clientWidth || 640;
    const height = svg?.clientHeight || 168;
    this.chartLayout.update((layout) => ({
      ...layout,
      width: Math.max(width, 240),
      height: Math.max(height, 120),
    }));
  }

  private rebuildChart(): void {
    const samples = this.profileSamples().filter(
      (sample): sample is ProfileSample & { elevation: number } =>
        sample.elevation != null && Number.isFinite(sample.elevation),
    );
    const markers = this.routeMarkers();
    const layout = this.chartLayout();

    if (samples.length < 2) {
      this.chartLine.set('');
      this.chartArea.set('');
      this.chartPoints.set([]);
      this.yTicks.set([]);
      this.xTicks.set([]);
      this.hutDistanceLabels.set([]);
      this.markerPoints.set([]);
      this.markerLabels.set([]);
      return;
    }

    const plotWidth = layout.width - layout.padding.left - layout.padding.right;
    const plotHeight = layout.height - layout.padding.top - layout.padding.bottom;
    const maxDistance = Math.max(
      this.totalKm(),
      samples[samples.length - 1].distanceKm,
      ...markers.map((marker) => marker.distanceKm),
      1,
    );
    const elevations = samples.map((sample) => sample.elevation);
    const minElevation = Math.min(...elevations);
    const maxElevation = Math.max(...elevations);
    const elevationSpan = Math.max(maxElevation - minElevation, 50);
    const paddedMin = minElevation - elevationSpan * 0.08;
    const paddedMax = maxElevation + elevationSpan * 0.08;
    const elevationRange = paddedMax - paddedMin;

    const toX = (distanceKm: number): number =>
      layout.padding.left + (distanceKm / maxDistance) * plotWidth;
    const toY = (elevation: number): number =>
      layout.padding.top + plotHeight - ((elevation - paddedMin) / elevationRange) * plotHeight;

    const points = samples.map((sample) => ({
      x: toX(sample.distanceKm),
      y: toY(sample.elevation),
      distanceKm: sample.distanceKm,
      elevation: sample.elevation,
    }));

    this.chartPoints.set(points);
    this.chartLine.set(points.map((point) => `${point.x},${point.y}`).join(' '));
    this.chartArea.set(
      [
        `${points[0].x},${layout.padding.top + plotHeight}`,
        ...points.map((point) => `${point.x},${point.y}`),
        `${points[points.length - 1].x},${layout.padding.top + plotHeight}`,
      ].join(' '),
    );

    this.yTicks.set(
      buildTicks(paddedMin, paddedMax, 4, (value) => `${Math.round(value)} m`, toY),
    );

    const axisY = layout.padding.top + plotHeight;
    const markerPoints = markers
      .map((marker) => {
        const elevation =
          marker.elevation ?? interpolateElevationAtDistance(this.profileSamples(), marker.distanceKm);
        if (elevation == null) {
          return null;
        }
        return {
          marker,
          x: toX(marker.distanceKm),
          y: toY(elevation),
          axisY,
          label: marker.label,
          labelX: 0,
          labelY: 0,
          distanceLabel: formatAxisDistanceKm(marker.distanceKm),
          distanceLabelX: toX(marker.distanceKm),
        };
      })
      .filter((point): point is MarkerPoint => point != null);

    const hutPoints = markerPoints.filter((point) => point.marker.kind === 'hut');
    layoutMarkerLabels(
      hutPoints,
      layout.padding.top,
      axisY,
      layout.width - layout.padding.right,
    );
    layoutDistanceLabels(
      hutPoints,
      layout.padding.left,
      layout.width - layout.padding.right,
    );

    const hutDistanceLabels = hutPoints.map((point) => ({
      value: point.marker.distanceKm,
      position: point.distanceLabelX,
      label: point.distanceLabel,
    }));
    this.hutDistanceLabels.set(hutDistanceLabels);

    const evenTicks = buildTicks(0, maxDistance, 4, (value) => formatAxisDistanceKm(value), toX);
    this.xTicks.set(
      evenTicks.filter((tick) =>
        hutDistanceLabels.every(
          (hutTick) => Math.abs(hutTick.position - tick.position) > 36,
        ),
      ),
    );

    this.markerPoints.set(markerPoints);
    this.markerLabels.set(
      hutPoints.map((point) => ({
        id: `${point.marker.id}-${point.marker.kind}`,
        label: point.label,
        leftPct: (point.labelX / layout.width) * 100,
        topPct: (point.labelY / layout.height) * 100,
        kind: point.marker.kind,
      })),
    );
  }
}

function profileRouteKey(route: SavedRoute): string {
  const waypointKey = route.waypoints
    .map((waypoint) => `${waypoint.id}:${waypoint.lat},${waypoint.lng}:${waypoint.link ?? 'hike'}`)
    .join(';');
  const segmentKey = (route.segments ?? [])
    .map((segment) => `${segment.geometry.length}:${segment.transit ? 't' : 'h'}`)
    .join(';');
  return `${route.id}|${route.geometry.length}|${waypointKey}|${segmentKey}`;
}

function formatAxisDistanceKm(distanceKm: number): string {
  return `${distanceKm.toFixed(1)} km`;
}

function layoutDistanceLabels(points: MarkerPoint[], plotLeft: number, plotRight: number): void {
  const sorted = [...points].sort((a, b) => a.x - b.x);
  let lastRight = -Infinity;

  for (const point of sorted) {
    const width = estimateLabelWidth(point.distanceLabel);
    let x = point.x;
    const half = width / 2;
    if (x - half < lastRight + 4) {
      x = lastRight + 4 + half;
    }
    x = Math.max(plotLeft + half, Math.min(plotRight - half, x));
    point.distanceLabelX = x;
    lastRight = x + half;
  }
}

function layoutMarkerLabels(
  points: MarkerPoint[],
  plotTop: number,
  plotBottom: number,
  plotRight: number,
): void {
  interface LabelCandidate {
    x: number;
    y: number;
    anchorEnd?: boolean;
  }

  const sorted = [...points].sort((a, b) => a.x - b.x);
  const placed: { x: number; y: number }[] = [];
  const labelHeight = 12;
  const minVerticalGap = 2;

  for (const point of sorted) {
    const candidates: LabelCandidate[] = [
      { x: point.x + 8, y: point.y - 10 },
      { x: point.x + 8, y: point.y + 12 },
      { x: point.x - 8, y: point.y - 10, anchorEnd: true },
      { x: point.x - 8, y: point.y + 12, anchorEnd: true },
      { x: point.x + 8, y: point.y - 22 },
      { x: point.x + 8, y: point.y + 24 },
    ];

    let best = candidates[0];
    let bestScore = Infinity;

    for (const candidate of candidates) {
      const labelX = candidate.anchorEnd ? candidate.x - estimateLabelWidth(point.label) : candidate.x;
      const labelY = Math.max(plotTop + 6, Math.min(plotBottom - 6, candidate.y));
      const score = collisionScore(labelX, labelY, point.label, placed, labelHeight, minVerticalGap);

      if (score < bestScore) {
        bestScore = score;
        best = { ...candidate, y: labelY };
      }
    }

    const labelX = best.anchorEnd ? best.x - estimateLabelWidth(point.label) : best.x;
    point.labelX = Math.min(labelX, plotRight - estimateLabelWidth(point.label));
    point.labelY = best.y;
    placed.push({ x: labelX, y: best.y });
  }
}

function estimateLabelWidth(label: string): number {
  return Math.max(36, label.length * 5.5);
}

function collisionScore(
  x: number,
  y: number,
  label: string,
  placed: { x: number; y: number }[],
  labelHeight: number,
  minVerticalGap: number,
): number {
  const width = estimateLabelWidth(label);
  let score = 0;

  for (const other of placed) {
    const overlapX = x < other.x + width + 4 && x + width + 4 > other.x;
    const overlapY = Math.abs(y - other.y) < labelHeight + minVerticalGap;
    if (overlapX && overlapY) {
      score += 100;
    }
    score += Math.max(0, 24 - Math.hypot(x - other.x, y - other.y));
  }

  return score;
}

function buildTicks(
  min: number,
  max: number,
  count: number,
  format: (value: number) => string,
  toPosition: (value: number) => number,
): AxisTick[] {
  if (max <= min) {
    return [{ value: min, position: toPosition(min), label: format(min) }];
  }

  const step = (max - min) / count;
  const ticks: AxisTick[] = [];
  for (let i = 0; i <= count; i++) {
    const value = min + step * i;
    ticks.push({
      value,
      position: toPosition(value),
      label: format(value),
    });
  }
  return ticks;
}
