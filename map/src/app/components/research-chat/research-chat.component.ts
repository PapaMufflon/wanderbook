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
import { ResearchItem } from '../../models/route.model';
import { ResearchChatService } from '../../services/research-chat.service';
import { splitLinks } from '../../utils/outline.utils';

interface ChatEntry {
  role: 'user' | 'assistant';
  text: string;
  /** A failure or note from the app itself, not from Claude. */
  error?: boolean;
}

/**
 * Chat with Claude about the route's research; Claude can edit the outline while you talk.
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
  /** Runs before each message is sent, e.g. to save unsaved outline edits first. */
  readonly beforeSend = input<() => Promise<void>>(() => Promise.resolve());
  /** The outline after an edit by Claude (already saved by the backend). */
  readonly researchChange = output<ResearchItem[]>();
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
    this.status.set('Thinking…');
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
          case 'error':
            this.addError(event.message);
            break;
          case 'done':
            break;
        }
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        this.addError(err instanceof Error ? err.message : 'Chat failed');
      }
    } finally {
      if (this.abort === abort) {
        this.abort = null;
      }
      if (abort.signal.aborted && this.routeId() === routeId) {
        this.addError('Stopped.');
      }
      this.status.set(null);
      this.setBusy(false);
    }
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
