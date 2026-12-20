import { Component, OnDestroy, computed, effect, inject, input, signal } from '@angular/core';
import { RouteSegment, SavedRoute } from '../../models/route.model';
import { ElevationService } from '../../services/elevation.service';
import {
  countedRouteLengthKm,
  formatWalkingHours,
  routeElevationChange,
  RouteElevationChange,
  sampleCountedRoute,
  walkingHours,
} from '../../utils/route-profile.utils';

/** Wait for the line to settle (dragging, quick clicks) before asking for elevation. */
const ELEVATION_DEBOUNCE_MS = 400;

/**
 * Running totals for the route being planned: distance as soon as the line is routed,
 * ascent / descent once its elevation has loaded. Transit hops are not counted, the same
 * as in the route info panel.
 */
@Component({
  selector: 'app-route-draft-stats',
  template: `
    @if (distanceKm() > 0) {
      <dl class="draft-stats" [class.draft-stats--stale]="routing()" aria-live="polite">
        <div class="draft-stats__item">
          <dt>Distanz</dt>
          <dd>{{ formatKm(distanceKm()) }}</dd>
        </div>
        <div class="draft-stats__item">
          <dt>Aufstieg</dt>
          <dd [class.draft-stats__pending]="elevationPending()">
            {{ change() ? '↑ ' + round(change()!.ascentM) + ' m' : '…' }}
          </dd>
        </div>
        <div class="draft-stats__item">
          <dt>Abstieg</dt>
          <dd [class.draft-stats__pending]="elevationPending()">
            {{ change() ? '↓ ' + round(change()!.descentM) + ' m' : '…' }}
          </dd>
        </div>
        @if (change(); as c) {
          <div class="draft-stats__item">
            <dt>Zeit</dt>
            <dd [class.draft-stats__pending]="elevationPending()">
              {{ formatWalkingHours(walkingHours(distanceKm(), c.ascentM, c.descentM)) }} h
            </dd>
          </div>
        }
      </dl>
    }
  `,
  styles: `
    .draft-stats {
      display: grid;
      grid-template-columns: repeat(4, auto);
      justify-content: start;
      gap: 0.75rem;
      margin: 0.5rem 0 0;
      font-size: 0.75rem;
      color: #1a2b36;
      transition: opacity 0.15s;
    }
    .draft-stats--stale {
      opacity: 0.55;
    }
    .draft-stats__item {
      display: flex;
      flex-direction: column;
    }
    dt {
      font-size: 0.65rem;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: #5a6e7c;
    }
    dd {
      margin: 0;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .draft-stats__pending {
      opacity: 0.55;
    }
  `,
})
export class RouteDraftStatsComponent implements OnDestroy {
  readonly segments = input.required<RouteSegment[]>();
  /** The line is being routed again, so the numbers shown are for the previous line. */
  readonly routing = input(false);

  private readonly elevationService = inject(ElevationService);

  private readonly draftRoute = computed(
    (): SavedRoute => ({
      id: '',
      name: '',
      createdAt: '',
      marks: { hike: false, photo: false, text: false },
      waypoints: [],
      geometry: [],
      segments: this.segments(),
    }),
  );

  protected readonly distanceKm = computed(() => countedRouteLengthKm(this.draftRoute()));
  /** Ascent / descent of the last line whose elevation loaded; kept while the next one loads. */
  protected readonly change = signal<RouteElevationChange | null>(null);
  protected readonly elevationPending = signal(false);

  protected readonly walkingHours = walkingHours;
  protected readonly formatWalkingHours = formatWalkingHours;

  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    effect(() => {
      const route = this.draftRoute();
      this.scheduleElevation(route);
    });
  }

  ngOnDestroy(): void {
    this.generation++;
    this.clearTimer();
  }

  protected formatKm(km: number): string {
    return km < 10 ? `${km.toFixed(2)} km` : `${km.toFixed(1)} km`;
  }

  protected round(meters: number): string {
    return String(Math.round(meters));
  }

  private scheduleElevation(route: SavedRoute): void {
    const generation = ++this.generation;
    this.clearTimer();

    const samples = sampleCountedRoute(route);
    if (samples.length < 2) {
      this.change.set(null);
      this.elevationPending.set(false);
      return;
    }

    this.elevationPending.set(true);
    this.timer = setTimeout(async () => {
      this.timer = null;
      try {
        const elevations = await this.elevationService.fetchElevations(samples);
        if (generation !== this.generation) {
          return;
        }
        const enriched = samples.map((sample, index) => ({
          ...sample,
          elevation: elevations[index] ?? undefined,
        }));
        this.change.set(routeElevationChange(enriched));
      } catch {
        if (generation === this.generation) {
          this.change.set(null);
        }
      } finally {
        if (generation === this.generation) {
          this.elevationPending.set(false);
        }
      }
    }, ELEVATION_DEBOUNCE_MS);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
