import {
  AfterViewInit,
  Component,
  ElementRef,
  OnDestroy,
  ViewChild,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { Hut } from '../../models/hut.model';
import { SavedRoute } from '../../models/route.model';
import { ElevationService } from '../../services/elevation.service';
import { SavedRoutesService } from '../../services/saved-routes.service';
import {
  ProfileSample,
  RouteMarkerOnProfile,
  buildRouteMarkers,
  interpolateElevationAtDistance,
  sampleRouteGeometry,
  totalRouteLengthKm,
} from '../../utils/route-profile.utils';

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

  private readonly elevationService = inject(ElevationService);
  private readonly savedRoutes = inject(SavedRoutesService);
  private readonly resizeObserver = new ResizeObserver(() => this.updateChartLayout());
  private loadGeneration = 0;
  private profileRouteKey: string | null = null;
  private renaming = false;

  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly editingName = signal(false);
  protected readonly draftName = signal('');
  protected readonly renameError = signal<string | null>(null);
  protected readonly profileSamples = signal<ProfileSample[]>([]);
  protected readonly routeMarkers = signal<RouteMarkerOnProfile[]>([]);
  protected readonly totalKm = signal(0);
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
  }

  protected formatDistanceKm(distanceKm: number): string {
    if (distanceKm < 10) {
      return `${distanceKm.toFixed(2)} km`;
    }
    return `${distanceKm.toFixed(1)} km`;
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

  protected startNameEdit(): void {
    this.draftName.set(this.route().name);
    this.renameError.set(null);
    this.editingName.set(true);
    queueMicrotask(() => {
      const input = this.nameInput?.nativeElement;
      if (!input) {
        return;
      }
      input.focus();
      input.select();
    });
  }

  protected onDraftNameInput(event: Event): void {
    const target = event.target as HTMLInputElement;
    this.draftName.set(target.value);
  }

  protected onNameKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      void this.commitNameEdit();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      this.cancelNameEdit();
    }
  }

  protected cancelNameEdit(): void {
    this.editingName.set(false);
    this.renameError.set(null);
  }

  protected async commitNameEdit(): Promise<void> {
    if (!this.editingName() || this.renaming) {
      return;
    }

    const name = this.draftName().trim();
    const current = this.route();
    if (!name || name === current.name) {
      this.cancelNameEdit();
      return;
    }

    this.renaming = true;
    this.renameError.set(null);
    try {
      await this.savedRoutes.updateRoute({ ...current, name });
      this.editingName.set(false);
    } catch (err) {
      this.renameError.set(err instanceof Error ? err.message : 'Failed to rename route');
    } finally {
      this.renaming = false;
    }
  }

  private async loadProfile(route: SavedRoute, huts: Hut[]): Promise<void> {
    const routeKey = profileRouteKey(route);
    if (routeKey !== this.profileRouteKey) {
      this.cancelNameEdit();
    }

    const geometry = route.geometry;
    const markers = buildRouteMarkers(route, huts);
    this.routeMarkers.set(markers);
    this.totalKm.set(totalRouteLengthKm(geometry));

    if (routeKey === this.profileRouteKey) {
      return;
    }

    this.profileRouteKey = routeKey;
    const generation = ++this.loadGeneration;
    this.loading.set(true);
    this.error.set(null);

    if (geometry.length < 2) {
      this.profileSamples.set([]);
      this.loading.set(false);
      return;
    }

    try {
      const samples = sampleRouteGeometry(geometry);
      const elevations = await this.elevationService.fetchElevations(samples);
      if (generation !== this.loadGeneration) {
        return;
      }

      const enriched = samples.map((sample, index) => ({
        ...sample,
        elevation: elevations[index] ?? undefined,
      }));

      this.profileSamples.set(enriched);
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
  const waypointKey = route.waypoints.map((waypoint) => `${waypoint.id}:${waypoint.lat},${waypoint.lng}`).join(';');
  return `${route.id}|${route.geometry.length}|${waypointKey}`;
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
