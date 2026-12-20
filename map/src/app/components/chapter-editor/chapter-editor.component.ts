import {
  Component,
  ElementRef,
  HostListener,
  Injector,
  OnDestroy,
  ViewChild,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { Chapter } from '../../models/chapter.model';
import { ResearchItem } from '../../models/route.model';
import { BookActionsService } from '../../services/book-actions.service';
import { BookNavigationService, entryKey } from '../../services/book-navigation.service';
import { ChaptersService } from '../../services/chapters.service';
import { ToastService } from '../../services/toast.service';
import { countBookChars } from '../../utils/book.utils';
import { countLines } from '../../utils/outline.utils';
import {
  ArticleEditorComponent,
  SaveState,
  SaveStatus,
} from '../article-editor/article-editor.component';
import { EditorHeaderComponent } from '../editor-header/editor-header.component';
import {
  RESEARCH_KEY_HINTS,
  ResearchOutlineComponent,
} from '../research-outline/research-outline.component';

/** Idle time after the last notes edit before they autosave (as the tour research). */
const NOTES_AUTOSAVE_MS = 800;
const NOTES_STORAGE_KEY = 'wanderbook.chapter.notesOpen';
/** Below this width the notes start folded. */
const NARROW_QUERY = '(max-width: 1100px)';
const NO_NOTES: ResearchItem[] = [];

/** A text chapter: header, a calm writing column of ~70 characters and foldable notes. */
@Component({
  selector: 'app-chapter-editor',
  imports: [ArticleEditorComponent, EditorHeaderComponent, ResearchOutlineComponent],
  templateUrl: './chapter-editor.component.html',
  styleUrl: './chapter-editor.component.scss',
})
export class ChapterEditorComponent implements OnDestroy {
  readonly chapterId = input.required<string>();

  private readonly chapters = inject(ChaptersService);
  private readonly navigation = inject(BookNavigationService);
  protected readonly actions = inject(BookActionsService);
  private readonly toast = inject(ToastService);
  private readonly injector = inject(Injector);

  @ViewChild(ArticleEditorComponent)
  private editor?: ArticleEditorComponent;

  @ViewChild(ResearchOutlineComponent)
  private outline?: ResearchOutlineComponent;

  @ViewChild('targetInput')
  private targetInput?: ElementRef<HTMLInputElement>;

  protected readonly chapter = computed<Chapter | undefined>(() =>
    this.chapters.chapters().find((chapter) => chapter.id === this.chapterId()),
  );
  protected readonly key = computed(() => entryKey('chapter', this.chapterId()));
  protected readonly draft = signal('');
  protected readonly chars = computed(() => countBookChars(this.draft()));
  protected readonly textStatus = signal<SaveStatus>({ state: 'idle', error: null });
  protected readonly selectTitle = computed(
    () => this.navigation.freshChapterId() === this.chapterId(),
  );
  protected readonly saveText = (id: string, text: string) => this.chapters.saveText(id, text);

  // Notes
  protected readonly notesOpen = signal(readNotesOpen());
  protected readonly notesDraft = signal<ResearchItem[]>(NO_NOTES);
  protected readonly notesState = signal<SaveState>('idle');
  protected readonly notesError = signal<string | null>(null);
  protected readonly notesCount = computed(() => countLines(this.notesDraft()));
  protected readonly notesKeyHints = RESEARCH_KEY_HINTS;
  protected notesChapterId: string | null = null;
  private notesTimer: ReturnType<typeof setTimeout> | undefined;
  private notesSeq = 0;

  // Title and target
  protected readonly titleState = signal<SaveState>('idle');
  protected readonly titleError = signal<string | null>(null);
  protected readonly editingTarget = signal(false);

  /** One save status for text, notes and title. */
  protected readonly saveState = computed<SaveState>(() => {
    const states = [this.textStatus().state, this.notesState(), this.titleState()];
    if (states.includes('error')) return 'error';
    if (states.includes('saving')) return 'saving';
    if (states.includes('dirty')) return 'dirty';
    return states.includes('saved') ? 'saved' : 'idle';
  });
  protected readonly saveError = computed(
    () => this.textStatus().error ?? this.notesError() ?? this.titleError(),
  );

  constructor() {
    effect(() => {
      const chapter = this.chapter();
      if (chapter) {
        untracked(() => this.syncNotes(chapter));
      }
    });

    // Publish the draft for the sidebar's count and the removal snapshot.
    effect(() => {
      const key = this.key();
      const text = this.draft();
      untracked(() => this.navigation.setLiveDraft(key, { text }));
    });
  }

  ngOnDestroy(): void {
    void this.flushNotes();
    this.navigation.clearLiveDraft(this.key());
  }

  @HostListener('window:beforeunload', ['$event'])
  protected onBeforeUnload(event: BeforeUnloadEvent): void {
    const state = this.notesState();
    if (state === 'dirty' || state === 'saving' || state === 'error') {
      void this.flushNotes();
      event.preventDefault();
    }
  }

  // --- Header --------------------------------------------------------------------------------

  protected onTitleInput(title: string): void {
    this.chapters.setLocalTitle(this.chapterId(), title);
  }

  protected async onTitleCommit(title: string): Promise<void> {
    const id = this.chapterId();
    const stored = this.storedTitle;
    this.titleState.set('saving');
    this.titleError.set(null);
    try {
      await this.chapters.patch(id, { title });
      this.storedTitle = title;
      this.titleState.set('saved');
    } catch (err) {
      this.titleState.set('error');
      this.titleError.set(err instanceof Error ? err.message : 'Titel nicht gespeichert');
      if (stored) {
        this.chapters.setLocalTitle(id, stored);
      }
    }
  }

  protected onTitleCancel(): void {
    if (this.storedTitle) {
      this.chapters.setLocalTitle(this.chapterId(), this.storedTitle);
    }
  }

  protected onTitleSelected(): void {
    this.navigation.freshChapterId.set(null);
  }

  protected async onDoneChange(done: boolean): Promise<void> {
    try {
      await this.chapters.patch(this.chapterId(), { done });
    } catch (err) {
      this.toast.show(err instanceof Error ? err.message : 'Status nicht gespeichert');
    }
  }

  protected onTextStatus(status: SaveStatus): void {
    this.textStatus.set(status);
  }

  protected retry(): void {
    this.editor?.retry();
    if (this.notesState() === 'error') {
      void this.flushNotes();
    }
    if (this.titleState() === 'error') {
      const title = this.chapter()?.title;
      if (title) {
        void this.onTitleCommit(title);
      }
    }
  }

  protected startTarget(): void {
    this.editingTarget.set(true);
    afterNextRender(
      () => {
        this.targetInput?.nativeElement.focus();
        this.targetInput?.nativeElement.select();
      },
      { injector: this.injector },
    );
  }

  protected onTargetKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      (event.target as HTMLInputElement).blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      this.editingTarget.set(false);
    }
  }

  protected async commitTarget(value: string): Promise<void> {
    if (!this.editingTarget()) {
      return;
    }
    this.editingTarget.set(false);
    const number = Math.round(Number(value.replace(/[’'\s]/g, '')));
    const targetChars = value.trim() && Number.isFinite(number) && number > 0 ? number : null;
    if ((this.chapter()?.targetChars ?? null) === targetChars) {
      return;
    }
    try {
      await this.chapters.patch(this.chapterId(), { targetChars });
    } catch (err) {
      this.toast.show(err instanceof Error ? err.message : 'Ziel nicht gespeichert');
    }
  }

  protected async removeTarget(): Promise<void> {
    try {
      await this.chapters.patch(this.chapterId(), { targetChars: null });
    } catch (err) {
      this.toast.show(err instanceof Error ? err.message : 'Ziel nicht gespeichert');
    }
  }

  // --- Notes ---------------------------------------------------------------------------------

  protected toggleNotes(): void {
    const open = !this.notesOpen();
    this.notesOpen.set(open);
    try {
      localStorage.setItem(NOTES_STORAGE_KEY, JSON.stringify(open));
    } catch {
      // not kept
    }
    if (open && this.notesCount() === 0) {
      afterNextRender(() => this.outline?.add(), { injector: this.injector });
    }
  }

  protected onNotesChange(items: ResearchItem[]): void {
    this.notesDraft.set(items);
    this.navigation.setLiveDraft(this.key(), { notes: items });
    this.notesState.set('dirty');
    clearTimeout(this.notesTimer);
    this.notesTimer = setTimeout(() => void this.flushNotes(), NOTES_AUTOSAVE_MS);
  }

  private flushNotes(): Promise<void> {
    clearTimeout(this.notesTimer);
    this.notesTimer = undefined;
    const id = this.notesChapterId;
    const state = this.notesState();
    if (!id || (state !== 'dirty' && state !== 'error')) {
      return Promise.resolve();
    }
    const notes = this.notesDraft();
    const seq = ++this.notesSeq;
    const isCurrent = () => this.notesChapterId === id && seq === this.notesSeq;
    this.notesState.set('saving');
    this.notesError.set(null);
    return this.chapters.saveNotes(id, notes).then(
      () => {
        if (isCurrent() && this.notesState() === 'saving') {
          this.notesState.set('saved');
        }
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : 'Notizen nicht gespeichert';
        if (isCurrent()) {
          this.notesState.set('error');
          this.notesError.set(message);
        } else {
          console.error(`Notizen für Kapitel ${id} nicht gespeichert:`, message);
        }
      },
    );
  }

  private storedTitle: string | null = null;

  private syncNotes(chapter: Chapter): void {
    if (chapter.id !== this.notesChapterId) {
      // Another chapter: save the old notes to their own chapter first.
      void this.flushNotes();
      this.navigation.clearLiveDraft(entryKey('chapter', this.notesChapterId ?? ''));
      this.notesSeq++;
      this.notesChapterId = chapter.id;
      this.notesDraft.set(chapter.notes);
      this.notesState.set('idle');
      this.notesError.set(null);
      this.titleState.set('idle');
      this.titleError.set(null);
      this.storedTitle = chapter.title;
      this.editingTarget.set(false);
      return;
    }
    const state = this.notesState();
    if ((state === 'idle' || state === 'saved') && chapter.notes !== this.notesDraft()) {
      this.notesDraft.set(chapter.notes);
    }
  }
}

function readNotesOpen(): boolean {
  if (typeof window !== 'undefined' && window.matchMedia?.(NARROW_QUERY).matches) {
    return false;
  }
  try {
    return localStorage.getItem(NOTES_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}
