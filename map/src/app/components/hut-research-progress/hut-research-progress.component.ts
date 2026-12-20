import { Component, OnDestroy, OnInit, computed, output, signal } from '@angular/core';
import { API_BASE } from '../../api-base';

/** GET /api/huts/research-progress (map-backend hut-research-worker.ts). */
export interface HutResearchProgress {
  enabled: boolean;
  stoppedReason: string | null;
  intervalMs: number;
  total: number;
  researched: number;
  gaveUp: number;
  waitingForRetry: number;
  current: { osmId: string; name: string; startedAt: string } | null;
  nextRunAt: string | null;
  last: { osmId: string; name: string; researchedAt: string } | null;
}

const POLL_MS = 15_000;
const CLOCK_MS = 5_000;

/**
 * Sidebar line for the backend's background hut research: how many huts with an operator are
 * researched, which hut Claude is on, and when the next one starts. Polls the backend.
 */
@Component({
  selector: 'app-hut-research-progress',
  template: `
    @if (progress(); as p) {
      <section class="research-progress" aria-label="Hüttenrecherche im Hintergrund" aria-live="polite">
        <div class="research-progress__head">
          <span>Hüttenrecherche</span>
          <span class="research-progress__count">
            {{ p.researched }} / {{ p.total }} · {{ percent() }} %
          </span>
        </div>
        <div
          class="research-progress__bar"
          role="progressbar"
          [attr.aria-valuenow]="p.researched"
          aria-valuemin="0"
          [attr.aria-valuemax]="p.total"
        >
          <span class="research-progress__fill" [style.width.%]="percent()"></span>
        </div>
        @if (p.current; as current) {
          <p class="research-progress__line">
            <span class="research-progress__spinner"></span>
            Recherchiert
            <button type="button" class="research-progress__hut" (click)="showHut.emit(current.osmId)">
              {{ current.name }}
            </button>
            · {{ since(current.startedAt) }}
          </p>
        } @else if (!p.enabled) {
          <p class="research-progress__line research-progress__line--off">
            {{ p.stoppedReason ?? 'Hintergrundrecherche ist aus.' }}
          </p>
        } @else if (p.researched + p.gaveUp >= p.total) {
          <p class="research-progress__line">Alle Hütten mit Betreiber sind recherchiert.</p>
        } @else if (p.nextRunAt) {
          <p class="research-progress__line">Nächste Hütte {{ until(p.nextRunAt) }}</p>
        }
        @if (p.last; as last) {
          <p class="research-progress__line research-progress__line--muted">
            Zuletzt:
            <button type="button" class="research-progress__hut" (click)="showHut.emit(last.osmId)">
              {{ last.name }}
            </button>
            · vor {{ since(last.researchedAt) }}
          </p>
        }
        @if (p.gaveUp > 0 || p.waitingForRetry > 0) {
          <p class="research-progress__line research-progress__line--muted">
            Fehlgeschlagen: {{ p.waitingForRetry }} zum Wiederholen, {{ p.gaveUp }} aufgegeben
          </p>
        }
      </section>
    }
  `,
  styleUrl: './hut-research-progress.component.scss',
})
export class HutResearchProgressComponent implements OnInit, OnDestroy {
  /** The osm id of a hut whose research was just saved, so the map can update its marker. */
  readonly hutResearched = output<string>();
  /** The hut Claude is researching in the background now, or null. */
  readonly currentHutChange = output<string | null>();
  /** The user clicked a hut name. */
  readonly showHut = output<string>();

  protected readonly progress = signal<HutResearchProgress | null>(null);
  private readonly now = signal(Date.now());

  protected readonly percent = computed(() => {
    const p = this.progress();
    return p && p.total > 0 ? Math.floor((p.researched / p.total) * 100) : 0;
  });

  private pollTimer?: ReturnType<typeof setInterval>;
  private clockTimer?: ReturnType<typeof setInterval>;

  ngOnInit(): void {
    void this.poll();
    this.pollTimer = setInterval(() => void this.poll(), POLL_MS);
    this.clockTimer = setInterval(() => this.now.set(Date.now()), CLOCK_MS);
  }

  ngOnDestroy(): void {
    clearInterval(this.pollTimer);
    clearInterval(this.clockTimer);
  }

  private async poll(): Promise<void> {
    let next: HutResearchProgress;
    try {
      const response = await fetch(`${API_BASE}/huts/research-progress`);
      if (!response.ok) {
        return;
      }
      next = (await response.json()) as HutResearchProgress;
    } catch {
      return; // backend restarting; keep showing the last state
    }

    const previous = this.progress();
    this.progress.set(next);
    this.now.set(Date.now());
    if (previous?.current?.osmId !== next.current?.osmId) {
      this.currentHutChange.emit(next.current?.osmId ?? null);
    }
    if (previous && next.last && previous.last?.researchedAt !== next.last.researchedAt) {
      this.hutResearched.emit(next.last.osmId);
    }
  }

  protected since(iso: string): string {
    return formatDuration(this.now() - Date.parse(iso));
  }

  protected until(iso: string): string {
    const ms = Date.parse(iso) - this.now();
    return ms <= 0 ? 'startet …' : `in ${formatDuration(ms)}`;
  }
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) {
    return `${seconds} s`;
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `${minutes} Min.`;
  }
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} Tagen`;
}
