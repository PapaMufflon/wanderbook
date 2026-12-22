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
  Injector,
  afterNextRender,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { API_BASE } from '../../api-base';
import { copyText } from '../../utils/clipboard.utils';
import { Hut } from '../../models/hut.model';
import {
  ARTICLE_TARGET_CHARS,
  ResearchItem,
  RouteGeometry,
  RouteMarks,
  SavedRoute,
} from '../../models/route.model';
import { countBookChars } from '../../utils/book.utils';
import { countLines, outlineText } from '../../utils/outline.utils';
import { ElevationService } from '../../services/elevation.service';
import { SavedRoutesService } from '../../services/saved-routes.service';
import { RouteHoverService } from '../../services/route-hover.service';
import {
  ProfileSample,
  RouteElevationStats,
  RouteMarkerOnProfile,
  RouteDay,
  buildRouteMarkers,
  countedRouteLengthKm,
  formatWalkingHours,
  interpolateElevationAtDistance,
  routeElevationChange,
  routeElevationStats,
  sampleCountedRoute,
  splitRouteIntoDays,
} from '../../utils/route-profile.utils';
import { ArticleEditorComponent, SaveStatus } from '../article-editor/article-editor.component';
import { EditorHeaderComponent } from '../editor-header/editor-header.component';
import { BookActionsService } from '../../services/book-actions.service';
import { BookNavigationService, entryKey } from '../../services/book-navigation.service';
import { ResearchChatComponent } from '../research-chat/research-chat.component';
import { RouteMarksComponent } from '../route-marks/route-marks.component';
import {
  RESEARCH_KEY_HINTS,
  ResearchOutlineComponent,
} from '../research-outline/research-outline.component';
import { SplitterComponent, SplitterSide } from '../splitter/splitter.component';
import {
  DEFAULT_WRITE_COL_SIZE,
  PanelLayoutService,
} from '../../services/panel-layout.service';

interface RouteImageItem {
  name: string;
  url: string;
  kind: 'image' | 'video' | 'raw';
  note: string;
}

/** Keep in sync with IMAGE_NOTE_MAX_CHARS in map-backend. */
const IMAGE_NOTE_MAX_CHARS = 500;

type NoteSaveState = 'idle' | 'saving' | 'saved' | 'error';

type ArticleSaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

/** Idle time after the last research edit before it autosaves. */
const RESEARCH_AUTOSAVE_MS = 800;
const NO_RESEARCH: ResearchItem[] = [];

/** px limits for the dividers: metadata height, writing column width, room left for the others. */
const META_MIN_SIZE = 80;
const ARTICLE_MIN_SIZE = 120;
const WRITE_COL_MIN_SIZE = 280;
const MEDIA_COL_MIN_SIZE = 256;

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
  lat: number;
  lng: number;
}

/** The spot under the pointer, in the profile or on the map, drawn on the profile. */
interface ProfileHover {
  x: number;
  y: number;
  label: string;
  /** Caption anchor, so it stays inside the chart near the edges. */
  anchor: 'start' | 'middle' | 'end';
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

/** Vertical divider in the profile where one day ends and the next starts. */
interface DayBoundary {
  x: number;
  label: string;
}

/** "Day n" caption centred over a day's stretch of the profile. */
interface DayCaption {
  x: number;
  label: string;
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
  imports: [
    RouteMarksComponent,
    ResearchOutlineComponent,
    ResearchChatComponent,
    SplitterComponent,
    ArticleEditorComponent,
    EditorHeaderComponent,
  ],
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

  @ViewChild('folderInput')
  private folderInput?: ElementRef<HTMLInputElement>;

  @ViewChild(ArticleEditorComponent)
  private articleEditor?: ArticleEditorComponent;

  @ViewChild('columns')
  private columnsElement?: ElementRef<HTMLElement>;

  @ViewChild('info')
  private infoElement?: ElementRef<HTMLElement>;

  @ViewChild(ResearchOutlineComponent)
  private researchOutline?: ResearchOutlineComponent;

  private readonly elevationService = inject(ElevationService);
  private readonly routeHover = inject(RouteHoverService);
  private readonly navigation = inject(BookNavigationService);
  protected readonly actions = inject(BookActionsService);

  // --- Header and book text (shared with the text chapters) ----------------------------------
  protected readonly articleTarget = ARTICLE_TARGET_CHARS;
  /** The article as typed, for the header's count and the sidebar. */
  protected readonly draftArticle = signal('');
  protected readonly articleChars = computed(() => countBookChars(this.draftArticle()));
  protected readonly articleStatus = signal<SaveStatus>({ state: 'idle', error: null });
  protected readonly saveArticle = (id: string, text: string) =>
    this.savedRoutes.saveArticle(id, text);
  /** Photos for the book (images and raw files, no videos). */
  protected readonly imageCount = computed(
    () => this.images().filter((image) => image.kind !== 'video').length,
  );
  /** Name before typing started, to go back to on Escape or a failed save. */
  private storedName: string | null = null;
  private readonly savedRoutes = inject(SavedRoutesService);
  private readonly resizeObserver = new ResizeObserver(() => this.updateChartLayout());
  private readonly injector = inject(Injector);
  private readonly layout = inject(PanelLayoutService);
  private readonly columnsSize = signal({ width: 0, height: 0 });
  /** Height of the metadata section as rendered, the divider's starting point. */
  protected readonly infoHeight = signal(0);
  private readonly sectionObserver = new ResizeObserver(() => this.measureSections());
  private loadGeneration = 0;
  private imagesLoadGeneration = 0;
  private profileRouteKey: string | null = null;
  private savingFolder = false;
  protected savingMarks = false;

  private readonly imageSource = computed(
    () => ({ id: this.route().id, folder: this.route().imageFolder }),
    { equal: (a, b) => a.id === b.id && a.folder === b.folder },
  );

  /** Id of the route the research draft belongs to; also resets the outline's undo history. */
  protected researchRouteId: string | null = null;
  private researchTimer: ReturnType<typeof setTimeout> | undefined;
  private researchSaveSeq = 0;
  protected readonly researchKeyHints = RESEARCH_KEY_HINTS;
  protected readonly draftResearch = signal<ResearchItem[]>(NO_RESEARCH);
  protected readonly researchSaveState = signal<ArticleSaveState>('idle');
  protected readonly researchError = signal<string | null>(null);
  protected readonly researchOpen = signal(false);
  /** The research assistant chat beside the outline; session only, like its conversation. */
  protected readonly researchChatOpen = signal(false);
  /** The assistant is working: the outline is locked so its edits and yours don't collide. */
  protected readonly researchChatBusy = signal(false);
  protected readonly researchHasNotes = computed(() => countLines(this.draftResearch()) > 0);
  /** Feedback on the copy button, back to "Copy" after a moment. */
  protected readonly researchCopyState = signal<'idle' | 'copied' | 'failed'>('idle');
  private researchCopyTimer: ReturnType<typeof setTimeout> | undefined;
  /** Unsaved outline edits are saved before the assistant sees (and edits) the outline. */
  protected readonly flushResearchForChat = () => this.flushResearch();
  /** What the folded research section shows next to its label. */
  protected readonly researchClosedHint = computed(() => {
    const count = countLines(this.draftResearch());
    if (count === 0) {
      return '+ Recherche hinzufügen';
    }
    return count === 1 ? '1 Notiz' : `${count} Notizen`;
  });

  protected readonly metaMin = META_MIN_SIZE;
  protected readonly writeColMin = WRITE_COL_MIN_SIZE;
  protected readonly metaMax = computed(() =>
    Math.max(META_MIN_SIZE, this.columnsSize().height - ARTICLE_MIN_SIZE),
  );
  protected readonly writeColMax = computed(() =>
    Math.max(WRITE_COL_MIN_SIZE, this.columnsSize().width - MEDIA_COL_MIN_SIZE),
  );
  /** The writing column as dragged, within what fits next to the images. */
  /** Sections collapsed with a divider (only on wide panels, where the dividers are). */
  protected readonly metaHidden = computed(() => this.layout.hidden().has('meta'));
  protected readonly articleHidden = computed(() => this.layout.hidden().has('article'));
  protected readonly writeColHidden = computed(() => this.layout.hidden().has('writeCol'));
  protected readonly imagesHidden = computed(() => this.layout.hidden().has('images'));
  /** Top row collapsed in hut-map: the chart block hides with it. */
  protected readonly topHidden = computed(() => this.layout.hidden().has('top'));

  /** Where the metadata divider is: at the top or bottom edge while a side is collapsed. */
  protected readonly metaSplitSize = computed(() =>
    this.metaHidden() ? 0 : this.articleHidden() ? this.columnsSize().height : this.infoHeight(),
  );
  protected readonly metaCollapsed = computed<SplitterSide | null>(() =>
    this.metaHidden() ? 'before' : this.articleHidden() ? 'after' : null,
  );
  protected readonly colSplitSize = computed(() =>
    this.writeColHidden() ? 0 : this.imagesHidden() ? this.columnsSize().width : this.writeColSize(),
  );
  protected readonly colCollapsed = computed<SplitterSide | null>(() =>
    this.writeColHidden() ? 'before' : this.imagesHidden() ? 'after' : null,
  );

  protected readonly writeColSize = computed(() => {
    const max = this.columnsSize().width > 0 ? this.writeColMax() : Number.POSITIVE_INFINITY;
    return Math.min(Math.max(this.layout.writeColSize(), WRITE_COL_MIN_SIZE), max);
  });
  /** Row size of the metadata section: as dragged, or as tall as its content (at most about half). */
  protected readonly metaSizeCss = computed(() => {
    if (this.metaHidden()) {
      return '0px';
    }
    const size = this.layout.metaSize();
    if (size == null) {
      return null;
    }
    const max = this.columnsSize().height > 0 ? this.metaMax() : Number.POSITIVE_INFINITY;
    return `${Math.min(Math.max(size, META_MIN_SIZE), max)}px`;
  });

  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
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
  protected readonly noteMaxChars = IMAGE_NOTE_MAX_CHARS;
  protected readonly noteDraft = signal('');
  protected readonly noteSaveState = signal<NoteSaveState>('idle');
  protected readonly noteError = signal<string | null>(null);
  /** Route the open lightbox image belongs to; the panel can switch routes underneath it. */
  private lightboxRouteId: string | null = null;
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
  /** Days of a multi-day hike, split at overnight waypoints; empty for a one-day route. */
  protected readonly days = computed<RouteDay[]>(() =>
    splitRouteIntoDays(this.route(), this.profileSamples()),
  );
  protected readonly dayBoundaries = signal<DayBoundary[]>([]);
  protected readonly dayCaptions = signal<DayCaption[]>([]);
  protected readonly formatWalkingHours = formatWalkingHours;
  /** Where the pointer is over the profile, in chart coordinates. */
  private readonly pointerHover = signal<ChartPoint | null>(null);
  /** The hovered spot: under the pointer here, or the profile point nearest the map's. */
  protected readonly hover = computed<ProfileHover | null>(() => {
    const shared = this.routeHover.point();
    const points = this.chartPoints();
    if (!shared || points.length < 2) {
      return null;
    }
    const point =
      shared.source === 'profile'
        ? this.pointerHover()
        : nearestChartPoint(points, shared.lat, shared.lng);
    if (!point) {
      return null;
    }
    const layout = this.chartLayout();
    const anchor =
      point.x < layout.padding.left + 50
        ? 'start'
        : point.x > layout.width - layout.padding.right - 50
          ? 'end'
          : 'middle';
    return {
      x: point.x,
      y: point.y,
      label: `${Math.round(point.elevation)} m · ${formatAxisDistanceKm(point.distanceKm)}`,
      anchor,
    };
  });

  constructor() {
    effect(() => {
      const route = this.route();
      const huts = this.huts();
      void this.loadProfile(route, huts);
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

    // Publish the draft for the sidebar's count.
    effect(() => {
      const key = entryKey('tour', this.route().id);
      const text = this.draftArticle();
      untracked(() => this.navigation.setLiveDraft(key, { text }));
    });

    effect(() => {
      const route = this.route();
      untracked(() => this.syncResearchFromRoute(route));
    });

    effect(() => {
      this.profileSamples();
      this.routeMarkers();
      this.days();
      this.chartLayout();
      this.rebuildChart();
    });
  }

  ngAfterViewInit(): void {
    if (this.chartContainer) {
      this.resizeObserver.observe(this.chartContainer.nativeElement);
      this.updateChartLayout();
    }
    if (this.columnsElement && this.infoElement) {
      this.sectionObserver.observe(this.columnsElement.nativeElement);
      this.sectionObserver.observe(this.infoElement.nativeElement);
      this.measureSections();
    }
  }

  ngOnDestroy(): void {
    this.routeHover.clear('profile');
    this.resizeObserver.disconnect();
    this.sectionObserver.disconnect();
    clearTimeout(this.researchCopyTimer);
    // The saves run in the root service, so they complete after the panel closes.
    // (The article editor saves its own draft when it goes.)
    void this.flushResearch();
    this.navigation.clearLiveDraft(entryKey('tour', this.route().id));
  }

  @HostListener('window:beforeunload', ['$event'])
  protected onBeforeUnload(event: BeforeUnloadEvent): void {
    const pending = (state: ArticleSaveState) =>
      state === 'dirty' || state === 'saving' || state === 'error';
    if (pending(this.researchSaveState())) {
      void this.flushResearch();
      event.preventDefault();
    }
  }

  // --- Research ------------------------------------------------------------------------------

  protected toggleResearch(): void {
    const open = !this.researchOpen();
    this.researchOpen.set(open);
    if (open && countLines(this.draftResearch()) === 0) {
      // Nothing to show yet: start the first note right away.
      afterNextRender(() => this.researchOutline?.add(), { injector: this.injector });
    }
  }

  /** Copies all research notes, folded ones too, as an indented bullet list. */
  protected async copyResearch(): Promise<void> {
    clearTimeout(this.researchCopyTimer);
    try {
      await copyText(outlineText(this.draftResearch()));
      this.researchCopyState.set('copied');
    } catch {
      this.researchCopyState.set('failed');
    }
    this.researchCopyTimer = setTimeout(() => this.researchCopyState.set('idle'), 2000);
  }

  protected toggleResearchChat(): void {
    const open = !this.researchChatOpen();
    this.researchChatOpen.set(open);
    if (open) {
      this.researchOpen.set(true);
    }
  }

  /** The assistant changed the outline; the backend has already saved it. */
  protected onChatResearch(items: ResearchItem[]): void {
    const routeId = this.researchRouteId;
    if (!routeId) {
      return;
    }
    clearTimeout(this.researchTimer);
    this.researchTimer = undefined;
    this.researchSaveSeq++;
    this.researchOutline?.applyExternal(items);
    this.draftResearch.set(items);
    this.savedRoutes.setLocalResearch(routeId, items);
    this.researchSaveState.set('saved');
    this.researchError.set(null);
  }

  /** The assistant changed the route's path; the backend has already saved it. */
  protected onChatRoute(change: RouteGeometry): void {
    const routeId = this.researchRouteId;
    if (routeId) {
      this.savedRoutes.setLocalGeometry(routeId, change);
    }
  }

  /** Undo of an assistant route change: save the earlier path again. */
  protected onChatRouteUndo(previous: RouteGeometry): void {
    const routeId = this.researchRouteId;
    if (!routeId) {
      return;
    }
    this.savedRoutes
      .patchRoute(routeId, (route) => ({
        ...route,
        waypoints: previous.waypoints,
        geometry: previous.geometry,
        segments: previous.segments,
      }))
      .catch((err: unknown) =>
        console.error('Could not undo the route change:', err instanceof Error ? err.message : err),
      );
  }

  protected onResearchChange(items: ResearchItem[]): void {
    this.draftResearch.set(items);
    this.researchSaveState.set('dirty');
    clearTimeout(this.researchTimer);
    this.researchTimer = setTimeout(() => void this.flushResearch(), RESEARCH_AUTOSAVE_MS);
  }

  protected retryResearchSave(): void {
    void this.flushResearch();
  }

  /** Saves the research draft to the route it belongs to, if there is anything unsaved. */
  private flushResearch(): Promise<void> {
    clearTimeout(this.researchTimer);
    this.researchTimer = undefined;

    const routeId = this.researchRouteId;
    const state = this.researchSaveState();
    if (!routeId || (state !== 'dirty' && state !== 'error')) {
      return Promise.resolve();
    }

    const research = this.draftResearch();
    const seq = ++this.researchSaveSeq;
    const isCurrent = () => this.researchRouteId === routeId && seq === this.researchSaveSeq;

    this.researchSaveState.set('saving');
    this.researchError.set(null);

    return this.savedRoutes.saveResearch(routeId, research).then(
      () => {
        if (isCurrent() && this.researchSaveState() === 'saving') {
          this.researchSaveState.set('saved');
        }
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : 'Recherche nicht gespeichert';
        if (isCurrent()) {
          this.researchSaveState.set('error');
          this.researchError.set(message);
        } else {
          console.error(`Research for route ${routeId} could not be saved:`, message);
        }
      },
    );
  }

  private syncResearchFromRoute(route: SavedRoute): void {
    const stored = route.research ?? NO_RESEARCH;
    if (route.id !== this.researchRouteId) {
      // Switching routes: save the previous draft to its own route first.
      void this.flushResearch();
      this.researchSaveSeq++;
      this.researchRouteId = route.id;
      this.draftResearch.set(stored);
      this.researchSaveState.set('idle');
      this.researchError.set(null);
      this.researchOpen.set(countLines(stored) > 0);
      return;
    }

    const state = this.researchSaveState();
    if ((state === 'idle' || state === 'saved') && stored !== this.draftResearch()) {
      this.draftResearch.set(stored);
    }
  }

  // --- Section sizes -------------------------------------------------------------------------

  protected onMetaSizeChange(size: number): void {
    this.layout.show('meta', 'article');
    this.layout.setMetaSize(size);
  }

  protected resetMetaSize(): void {
    this.layout.show('meta', 'article');
    this.layout.setMetaSize(null);
  }

  protected onMetaCollapse(side: SplitterSide): void {
    this.layout.hide(side === 'before' ? 'meta' : 'article');
  }

  protected onWriteColSizeChange(size: number): void {
    this.layout.show('writeCol', 'images');
    this.layout.setWriteColSize(size);
  }

  protected resetWriteColSize(): void {
    this.layout.show('writeCol', 'images');
    this.layout.setWriteColSize(DEFAULT_WRITE_COL_SIZE);
  }

  protected onColCollapse(side: SplitterSide): void {
    this.layout.hide(side === 'before' ? 'writeCol' : 'images');
  }

  protected showSections(...sections: ('meta' | 'article' | 'writeCol' | 'images')[]): void {
    this.layout.show(...sections);
  }

  private measureSections(): void {
    const columns = this.columnsElement?.nativeElement;
    const info = this.infoElement?.nativeElement;
    if (columns) {
      const next = { width: columns.clientWidth, height: columns.clientHeight };
      const current = this.columnsSize();
      if (next.width !== current.width || next.height !== current.height) {
        this.columnsSize.set(next);
      }
    }
    if (info) {
      this.infoHeight.set(info.getBoundingClientRect().height);
    }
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
      return 'Höhenprofil';
    }
    return `Höhenprofil mit ${huts.map((marker) => marker.label).join(', ')}`;
  }

  protected closePanel(): void {
    this.closed.emit();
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
      this.folderError.set(err instanceof Error ? err.message : 'Bildordner nicht gespeichert');
      this.draftFolder.set(currentFolder);
    } finally {
      this.savingFolder = false;
    }
  }

  // --- Header --------------------------------------------------------------------------------

  protected onTitleInput(name: string): void {
    const route = this.route();
    this.storedName ??= route.name;
    this.savedRoutes.setLocalName(route.id, name);
  }

  protected async onTitleCommit(name: string): Promise<void> {
    const route = this.route();
    const stored = this.storedName ?? route.name;
    this.storedName = null;
    if (name === stored) {
      this.savedRoutes.setLocalName(route.id, stored);
      return;
    }
    try {
      await this.savedRoutes.patchRoute(route.id, (current) => ({ ...current, name }));
    } catch (err) {
      this.savedRoutes.setLocalName(route.id, stored);
      this.marksError.set(err instanceof Error ? err.message : 'Name nicht gespeichert');
    }
  }

  protected onTitleCancel(): void {
    if (this.storedName != null) {
      this.savedRoutes.setLocalName(this.route().id, this.storedName);
      this.storedName = null;
    }
  }

  protected onDoneChange(done: boolean): void {
    void this.onMarksChange({ ...this.route().marks, text: done });
  }

  protected retryArticleSave(): void {
    this.articleEditor?.retry();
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
      this.marksError.set(err instanceof Error ? err.message : 'Häkchen nicht gespeichert');
    } finally {
      this.savingMarks = false;
    }
  }

  protected openLightbox(image: RouteImageItem): void {
    this.lightboxRouteId = this.route().id;
    this.lightboxUrl.set(image.url);
    this.lightboxName.set(image.name);
    this.lightboxKind.set(image.kind);
    this.noteDraft.set(image.note);
    this.noteSaveState.set('idle');
    this.noteError.set(null);
  }

  protected closeLightbox(): void {
    void this.commitNote();
    this.lightboxRouteId = null;
    this.lightboxUrl.set(null);
    this.lightboxName.set(null);
    this.lightboxKind.set(null);
  }

  protected onNoteInput(event: Event): void {
    this.noteDraft.set((event.target as HTMLTextAreaElement).value);
    if (this.noteSaveState() !== 'saving') {
      this.noteSaveState.set('idle');
    }
  }

  protected onNoteKeydown(event: KeyboardEvent): void {
    const saveShortcut =
      (event.key === 'Enter' || event.key.toLowerCase() === 's') && (event.ctrlKey || event.metaKey);
    if (saveShortcut) {
      event.preventDefault();
      void this.commitNote();
    }
  }

  /** Saves the lightbox note if it differs from the stored one. Safe to call repeatedly. */
  protected async commitNote(): Promise<void> {
    const routeId = this.lightboxRouteId;
    const name = this.lightboxName();
    if (!routeId || !name) {
      return;
    }

    const note = this.noteDraft().trim();
    const stored = this.images().find((image) => image.name === name)?.note ?? '';
    if (note === stored) {
      return;
    }

    // Store optimistically so a second commit (blur, then close) doesn't resend.
    this.setImageNote(routeId, name, note);
    this.noteSaveState.set('saving');
    this.noteError.set(null);

    try {
      const response = await fetch(
        `${API_BASE}/routes/${encodeURIComponent(routeId)}/images/${encodeURIComponent(name)}/note`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note }),
        },
      );
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Notiz nicht gespeichert (${response.status})`);
      }
      if (this.isLightboxFor(routeId, name)) {
        this.noteSaveState.set('saved');
      }
    } catch (err) {
      this.setImageNote(routeId, name, stored);
      if (this.isLightboxFor(routeId, name)) {
        this.noteSaveState.set('error');
        this.noteError.set(err instanceof Error ? err.message : 'Notiz nicht gespeichert');
      }
    }
  }

  private isLightboxFor(routeId: string, name: string): boolean {
    return this.lightboxRouteId === routeId && this.lightboxName() === name;
  }

  private setImageNote(routeId: string, name: string, note: string): void {
    if (this.route().id !== routeId) {
      return;
    }
    this.images.update((images) =>
      images.map((image) => (image.name === name ? { ...image, note } : image)),
    );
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
        throw new Error(body?.error ?? `Bilder konnten nicht geladen werden (${response.status})`);
      }

      const parsed = (await response.json()) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error('Ungültige Antwort beim Laden der Bilder');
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
        const note = typeof item.note === 'string' ? item.note : '';
        items.push({ name: item.name, url: item.url, kind, note });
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
      this.imagesError.set(err instanceof Error ? err.message : 'Bilder konnten nicht geladen werden');
    } finally {
      if (generation === this.imagesLoadGeneration) {
        this.imagesLoading.set(false);
      }
    }
  }

  private async loadProfile(route: SavedRoute, huts: Hut[]): Promise<void> {
    const routeKey = profileRouteKey(route);
    if (routeKey !== this.profileRouteKey) {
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
      this.error.set(err instanceof Error ? err.message : 'Höhenprofil konnte nicht geladen werden');
    } finally {
      if (generation === this.loadGeneration) {
        this.loading.set(false);
        queueMicrotask(() => this.updateChartLayout());
      }
    }
  }

  // --- Profile hover, linked to the map ----------------------------------------------------

  protected onChartPointerMove(event: PointerEvent): void {
    const svg = event.currentTarget as SVGSVGElement;
    const points = this.chartPoints();
    const rect = svg.getBoundingClientRect();
    if (points.length < 2 || rect.width === 0) {
      return;
    }
    const x = ((event.clientX - rect.left) / rect.width) * this.chartLayout().width;
    const point = interpolateChartPoint(points, x);
    this.pointerHover.set(point);
    this.routeHover.set({ lat: point.lat, lng: point.lng, source: 'profile' });
  }

  protected onChartPointerLeave(): void {
    this.pointerHover.set(null);
    this.routeHover.clear('profile');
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
      this.dayBoundaries.set([]);
      this.dayCaptions.set([]);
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
      lat: sample.lat,
      lng: sample.lng,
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

    const days = this.days();
    this.dayBoundaries.set(
      days
        .filter((day) => day.overnight)
        .map((day) => ({ x: toX(day.toKm), label: `Night ${day.day}` })),
    );
    this.dayCaptions.set(
      days.map((day) => ({ x: toX((day.fromKm + day.toKm) / 2), label: `Tag ${day.day}` })),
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

/** The profile point at chart x, interpolated between the samples either side (clamped to the ends). */
function interpolateChartPoint(points: ChartPoint[], x: number): ChartPoint {
  if (x <= points[0].x) {
    return points[0];
  }
  const last = points[points.length - 1];
  if (x >= last.x) {
    return last;
  }
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid].x <= x) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const a = points[lo];
  const b = points[hi];
  const t = b.x === a.x ? 0 : (x - a.x) / (b.x - a.x);
  const mix = (from: number, to: number) => from + (to - from) * t;
  return {
    x,
    y: mix(a.y, b.y),
    distanceKm: mix(a.distanceKm, b.distanceKm),
    elevation: mix(a.elevation, b.elevation),
    lat: mix(a.lat, b.lat),
    lng: mix(a.lng, b.lng),
  };
}

/** The profile point closest to a map position (flat approximation, fine at hiking scale). */
function nearestChartPoint(points: ChartPoint[], lat: number, lng: number): ChartPoint | null {
  const lngScale = Math.cos((lat * Math.PI) / 180);
  let best: ChartPoint | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const point of points) {
    const dLat = point.lat - lat;
    const dLng = (point.lng - lng) * lngScale;
    const distance = dLat * dLat + dLng * dLng;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = point;
    }
  }
  return best;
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
