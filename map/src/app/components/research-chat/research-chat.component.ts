import {
  Component,
  ElementRef,
  Injector,
  OnDestroy,
  afterNextRender,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ResearchItem, RouteGeometry, SavedRoute } from '../../models/route.model';
import { ResearchChatService } from '../../services/research-chat.service';
import { splitLinks } from '../../utils/outline.utils';

interface ChatEntry {
  role: 'user' | 'assistant';
  text: string;
  /** A failure or note from the app itself, not from Claude. */
  error?: boolean;
  /** A route change by Claude: the route as it was before, for Undo. */
  routeBefore?: RouteGeometry;
  undone?: boolean;
}

/**
 * Chat with Claude about the route: Claude can edit the research outline and the route itself
 * (its waypoints, e.g. taking a train for a stretch) while you talk.
 * The conversation lives only here: it starts over for another route or after a reload.
 */
@Component({
  selector: 'app-research-chat',
  templateUrl: './research-chat.component.html',
  styleUrl: './research-chat.component.scss',
})
export class ResearchChatComponent implements OnDestroy {
  readonly routeId = input.required<string | null>();
  readonly research = input.required<ResearchItem[]>();
  /** The route as shown, so a route change by Claude can be undone. */
  readonly route = input<SavedRoute | null>(null);
  /** Runs before each message is sent, e.g. to save unsaved outline edits first. */
  readonly beforeSend = input<() => Promise<void>>(() => Promise.resolve());
  /** The outline after an edit by Claude (already saved by the backend). */
  readonly researchChange = output<ResearchItem[]>();
  /** The route's path after an edit by Claude (already saved by the backend). */
  readonly routeChange = output<RouteGeometry>();
  /** Put the route back as it was before an edit by Claude (not saved yet). */
  readonly routeUndo = output<RouteGeometry>();
  readonly busyChange = output<boolean>();

  private readonly chat = inject(ResearchChatService);
  private readonly injector = inject(Injector);
  private readonly log = viewChild<ElementRef<HTMLElement>>('log');
  private readonly inputBox = viewChild<ElementRef<HTMLTextAreaElement>>('inputBox');

  protected readonly entries = signal<ChatEntry[]>([]);
  protected readonly draft = signal('');
  protected readonly busy = signal(false);
  protected readonly status = signal<string | null>(null);

  private abort: AbortController | null = null;
  /** The Claude Code session that holds this conversation; null starts a new one. */
  private sessionId: string | null = null;
  private lastRouteId: string | null = null;

  constructor() {
    effect(() => {
      const id = this.routeId();
      untracked(() => {
        if (id !== this.lastRouteId) {
          this.lastRouteId = id;
          this.stop();
          this.entries.set([]);
          this.status.set(null);
          this.sessionId = null;
        }
      });
    });
  }

  ngOnDestroy(): void {
    this.stop();
  }

  focus(): void {
    this.inputBox()?.nativeElement.focus();
  }

  stop(): void {
    this.abort?.abort();
    this.abort = null;
  }

  protected segments(text: string) {
    return splitLinks(text);
  }

  protected onInput(event: Event): void {
    this.draft.set((event.target as HTMLTextAreaElement).value);
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void this.send();
    }
  }

  protected clear(): void {
    this.stop();
    this.sessionId = null;
    this.entries.set([]);
    this.status.set(null);
    this.focus();
  }

  protected async send(): Promise<void> {
    const text = this.draft().trim();
    const routeId = this.routeId();
    if (!text || !routeId || this.busy()) {
      return;
    }

    this.draft.set('');
    this.entries.update((list) => [...list, { role: 'user', text }]);
    this.scrollToEnd();

    const abort = new AbortController();
    this.abort = abort;
    this.setBusy(true);
    this.status.set('Denkt nach …');
    let answer = -1;

    try {
      await this.beforeSend()();
      const message = { text, sessionId: this.sessionId };
      for await (const event of this.chat.send(routeId, message, this.research(), abort.signal)) {
        if (abort.signal.aborted) {
          break;
        }
        switch (event.type) {
          case 'session':
            this.sessionId = event.sessionId;
            break;
          case 'text':
            if (answer < 0) {
              this.entries.update((list) => [...list, { role: 'assistant', text: '' }]);
              answer = this.entries().length - 1;
            }
            this.entries.update((list) =>
              list.map((entry, i) =>
                i === answer ? { ...entry, text: entry.text + event.text } : entry,
              ),
            );
            this.status.set(null);
            this.scrollToEnd();
            break;
          case 'status':
            this.status.set(event.text);
            this.scrollToEnd();
            break;
          case 'research':
            this.researchChange.emit(event.research);
            break;
          case 'route': {
            const before = this.route();
            this.routeChange.emit(event.route);
            this.entries.update((list) => [
              ...list,
              {
                role: 'assistant',
                text: `Route geändert: ${describeChange(before, event.route)}.`,
                ...(before && before.id === routeId
                  ? {
                      routeBefore: {
                        waypoints: before.waypoints,
                        geometry: before.geometry,
                        segments: before.segments ?? [],
                      },
                    }
                  : {}),
              },
            ]);
            // Claude's next words go below the note.
            answer = -1;
            this.scrollToEnd();
            break;
          }
          case 'error':
            this.addError(event.message);
            break;
          case 'done':
            break;
        }
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        this.addError(err instanceof Error ? err.message : 'Chat fehlgeschlagen');
      }
    } finally {
      if (this.abort === abort) {
        this.abort = null;
      }
      if (abort.signal.aborted && this.routeId() === routeId) {
        this.addError('Gestoppt.');
      }
      this.status.set(null);
      this.setBusy(false);
    }
  }

  protected undoRoute(index: number): void {
    const entry = this.entries()[index];
    if (!entry?.routeBefore || entry.undone || this.busy()) {
      return;
    }
    this.routeUndo.emit(entry.routeBefore);
    this.entries.update((list) => list.map((item, i) => (i === index ? { ...item, undone: true } : item)));
  }

  private addError(message: string): void {
    this.entries.update((list) => [...list, { role: 'assistant', text: message, error: true }]);
    this.scrollToEnd();
  }

  private setBusy(busy: boolean): void {
    this.busy.set(busy);
    this.busyChange.emit(busy);
  }

  private scrollToEnd(): void {
    afterNextRender(
      () => {
        const log = this.log()?.nativeElement;
        if (log) {
          log.scrollTop = log.scrollHeight;
        }
      },
      { injector: this.injector },
    );
  }
}

/** "4 → 5 waypoints, 23.2 → 22.4 km on foot" for the note after a route change. */
function describeChange(before: SavedRoute | null, after: RouteGeometry): string {
  const km = (route: RouteGeometry) => walkedKm(route).toFixed(1);
  const parts: string[] = [];
  if (before) {
    const beforeGeometry = { ...before, segments: before.segments ?? [] };
    parts.push(`${before.waypoints.length} → ${after.waypoints.length} Wegpunkte`);
    parts.push(`${km(beforeGeometry)} → ${km(after)} km zu Fuss`);
  } else {
    parts.push(`${after.waypoints.length} Wegpunkte, ${km(after)} km zu Fuss`);
  }
  return parts.join(', ');
}

function walkedKm(route: RouteGeometry): number {
  const rad = Math.PI / 180;
  let total = 0;
  const segments = route.segments.length > 0 ? route.segments : [{ geometry: route.geometry }];
  for (const segment of segments) {
    if ('transit' in segment && segment.transit) {
      continue;
    }
    for (let i = 1; i < segment.geometry.length; i += 1) {
      const [lat1, lng1] = segment.geometry[i - 1];
      const [lat2, lng2] = segment.geometry[i];
      const a =
        Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
        Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
      total += 2 * 6371 * Math.asin(Math.sqrt(a));
    }
  }
  return total;
}
