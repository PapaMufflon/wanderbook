import {
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  ViewChild,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { articleStats, formatCount } from '../../utils/article.utils';
import { countBookChars } from '../../utils/book.utils';
import { MarkdownPreviewComponent } from '../markdown-preview/markdown-preview.component';

export type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

export interface SaveStatus {
  state: SaveState;
  error: string | null;
}

/** Idle time after the last keystroke before the text autosaves. */
const AUTOSAVE_MS = 1200;
/** Idle time before the screen-reader character count is announced. */
const ANNOUNCE_MS = 1000;

const SUPPORTS_FIELD_SIZING =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
    ? CSS.supports('field-sizing', 'content')
    : false;

/**
 * The book text editor shared by tours and text chapters: Markdown textarea with preview,
 * autosave shortly after the last keystroke, on leaving the field, on switching to another
 * entry and with Ctrl+S. A failed save keeps the draft and can be retried.
 */
@Component({
  selector: 'app-article-editor',
  imports: [MarkdownPreviewComponent],
  templateUrl: './article-editor.component.html',
  styleUrl: './article-editor.component.scss',
})
export class ArticleEditorComponent implements OnDestroy {
  /** Id of the tour or chapter the text belongs to; a new id saves the old draft first. */
  readonly docId = input.required<string>();
  /** The stored text. */
  readonly text = input<string>('');
  /** Saves `text` to the entry `docId`. */
  readonly save = input.required<(docId: string, text: string) => Promise<void>>();
  readonly label = input('Buchtext');
  readonly placeholder = input('Hier schreiben …');
  /** Soft target for the screen-reader announcement; null: just the count. */
  readonly target = input<number | null>(null);

  readonly draftChange = output<string>();
  readonly statusChange = output<SaveStatus>();

  @ViewChild('textarea')
  private textarea?: ElementRef<HTMLTextAreaElement>;

  protected readonly draft = signal('');
  protected readonly focused = signal(false);
  protected readonly preview = signal(false);
  protected readonly announcement = signal('');
  readonly saveState = signal<SaveState>('idle');
  readonly saveError = signal<string | null>(null);
  protected readonly stats = computed(() => articleStats(this.draft()));
  protected readonly wordsLabel = computed(() => formatCount(this.stats().words));

  private currentDocId: string | null = null;
  private saveFn: ((docId: string, text: string) => Promise<void>) | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private announceTimer: ReturnType<typeof setTimeout> | undefined;
  private saveSeq = 0;

  constructor() {
    effect(() => {
      const docId = this.docId();
      const text = this.text();
      const save = this.save();
      untracked(() => this.sync(docId, text, save));
    });

    effect(() => {
      this.statusChange.emit({ state: this.saveState(), error: this.saveError() });
    });
  }

  ngOnDestroy(): void {
    clearTimeout(this.announceTimer);
    // The save runs in a root service, so it completes after the editor is gone.
    void this.flush();
  }

  @HostListener('window:beforeunload', ['$event'])
  protected onBeforeUnload(event: BeforeUnloadEvent): void {
    const state = this.saveState();
    if (state === 'dirty' || state === 'saving' || state === 'error') {
      void this.flush();
      event.preventDefault();
    }
  }

  focus(): void {
    this.preview.set(false);
    queueMicrotask(() => this.textarea?.nativeElement.focus());
  }

  retry(): void {
    void this.flush();
  }

  /** Saves the draft to the entry it belongs to, if there is anything unsaved. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;

    const docId = this.currentDocId;
    const save = this.saveFn;
    const state = this.saveState();
    if (!docId || !save || (state !== 'dirty' && state !== 'error')) {
      return Promise.resolve();
    }

    const text = this.draft();
    const seq = ++this.saveSeq;
    const isCurrent = () => this.currentDocId === docId && seq === this.saveSeq;

    this.saveState.set('saving');
    this.saveError.set(null);

    return save(docId, text).then(
      () => {
        if (isCurrent() && this.saveState() === 'saving') {
          this.saveState.set('saved');
        }
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : 'Nicht gespeichert';
        if (isCurrent()) {
          this.saveState.set('error');
          this.saveError.set(message);
        } else {
          console.error(`Text für ${docId} nicht gespeichert:`, message);
        }
      },
    );
  }

  protected onInput(event: Event): void {
    const value = (event.target as HTMLTextAreaElement).value;
    this.draft.set(value);
    this.draftChange.emit(value);
    this.saveState.set('dirty');
    this.autosize();

    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), AUTOSAVE_MS);

    clearTimeout(this.announceTimer);
    this.announceTimer = setTimeout(() => {
      const chars = formatCount(countBookChars(this.draft()));
      const target = this.target();
      this.announcement.set(
        target ? `${chars} von ${formatCount(target)} Zeichen` : `${chars} Zeichen`,
      );
    }, ANNOUNCE_MS);
  }

  protected onKeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void this.flush();
    }
  }

  protected onFocus(): void {
    this.focused.set(true);
  }

  protected onBlur(): void {
    this.focused.set(false);
    void this.flush();
  }

  protected togglePreview(): void {
    const preview = !this.preview();
    this.preview.set(preview);
    if (preview) {
      void this.flush();
    } else {
      queueMicrotask(() => {
        this.autosize();
        this.textarea?.nativeElement.focus();
      });
    }
  }

  private sync(docId: string, text: string, save: (docId: string, text: string) => Promise<void>): void {
    if (docId !== this.currentDocId) {
      // Another entry: save the old draft to its own entry first.
      void this.flush();
      this.saveSeq++;
      this.currentDocId = docId;
      this.saveFn = save;
      this.draft.set(text);
      this.draftChange.emit(text);
      this.saveState.set('idle');
      this.saveError.set(null);
      this.announcement.set('');
      queueMicrotask(() => this.autosize());
      return;
    }
    this.saveFn = save;
    const state = this.saveState();
    if (!this.focused() && (state === 'idle' || state === 'saved') && text !== this.draft()) {
      this.draft.set(text);
      this.draftChange.emit(text);
      queueMicrotask(() => this.autosize());
    }
  }

  /** Fallback for browsers without `field-sizing: content`. */
  private autosize(): void {
    const textarea = this.textarea?.nativeElement;
    if (SUPPORTS_FIELD_SIZING || !textarea) {
      return;
    }
    textarea.style.height = 'auto';
    textarea.style.height = `${textarea.scrollHeight + 2}px`;
  }
}
