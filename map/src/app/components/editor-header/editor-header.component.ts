import {
  Component,
  ElementRef,
  HostListener,
  Injector,
  ViewChild,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { SaveState } from '../article-editor/article-editor.component';
import { formatCount } from '../../utils/article.utils';
import {
  EntryStatus,
  counterState,
  entryStatusLabel,
  entryStatusSymbol,
} from '../../utils/book.utils';

/**
 * Header shared by tours and text chapters: editable title, status, character count with
 * target, save status and a «…» menu (items projected with the `menuItems` attribute).
 */
@Component({
  selector: 'app-editor-header',
  templateUrl: './editor-header.component.html',
  styleUrl: './editor-header.component.scss',
})
export class EditorHeaderComponent {
  readonly title = input.required<string>();
  readonly titleLabel = input('Titel');
  /** Text present? Decides the automatic status (empty / in progress). */
  readonly hasText = input(false);
  readonly done = input(false);
  readonly chars = input(0);
  readonly target = input<number | null>(null);
  readonly saveState = input<SaveState>('idle');
  readonly saveError = input<string | null>(null);
  /** Select the title for overwriting once (a chapter just created with "+"). */
  readonly selectTitle = input(false);
  readonly menuLabel = input('Weitere Aktionen');

  /** While typing, so the sidebar follows at once. */
  readonly titleInput = output<string>();
  /** Enter or leaving the field with a changed, non-empty title. */
  readonly titleCommit = output<string>();
  /** Escape: back to the stored title. */
  readonly titleCancel = output<void>();
  readonly doneChange = output<boolean>();
  readonly retry = output<void>();
  readonly titleSelected = output<void>();

  @ViewChild('titleField')
  private titleField?: ElementRef<HTMLInputElement>;

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  protected readonly titleFocused = signal(false);
  protected readonly draftTitle = signal('');
  protected readonly menuOpen = signal(false);

  protected readonly status = computed<EntryStatus>(() =>
    this.done() ? 'done' : this.hasText() ? 'progress' : 'empty',
  );
  protected readonly autoStatusLabel = computed(() =>
    entryStatusLabel(this.hasText() ? 'progress' : 'empty'),
  );
  protected readonly statusSymbol = computed(() => entryStatusSymbol(this.status()));
  protected readonly counter = computed(() => counterState(this.chars(), this.target()));
  protected readonly charsLabel = computed(() => {
    const chars = formatCount(this.chars());
    const target = this.target();
    return target ? `${chars} / ${formatCount(target)} Zeichen` : `${chars} Zeichen`;
  });

  constructor() {
    effect(() => {
      const title = this.title();
      if (!this.titleFocused()) {
        this.draftTitle.set(title);
      }
    });

    effect(() => {
      if (this.selectTitle()) {
        afterNextRender(
          () => {
            const field = this.titleField?.nativeElement;
            field?.focus();
            field?.select();
            this.titleSelected.emit();
          },
          { injector: this.injector },
        );
      }
    });
  }

  protected onTitleFocus(): void {
    this.titleFocused.set(true);
  }

  protected onTitleInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.draftTitle.set(value);
    if (value.trim()) {
      this.titleInput.emit(value);
    }
  }

  protected onTitleKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      (event.target as HTMLInputElement).blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      this.draftTitle.set(this.title());
      this.titleCancel.emit();
      this.titleFocused.set(false);
      (event.target as HTMLInputElement).blur();
    }
  }

  protected onTitleBlur(): void {
    if (!this.titleFocused()) {
      return; // cancelled with Escape
    }
    this.titleFocused.set(false);
    const title = this.draftTitle().trim();
    if (!title) {
      this.draftTitle.set(this.title());
      this.titleCancel.emit();
      return;
    }
    this.titleCommit.emit(title);
  }

  protected onStatusChange(event: Event): void {
    this.doneChange.emit((event.target as HTMLSelectElement).value === 'done');
  }

  protected toggleMenu(event: MouseEvent): void {
    event.stopPropagation();
    const open = !this.menuOpen();
    this.menuOpen.set(open);
    if (open) {
      afterNextRender(
        () =>
          this.host.nativeElement
            .querySelector<HTMLElement>('.editor-header__menu button:not(:disabled)')
            ?.focus(),
        { injector: this.injector },
      );
    }
  }

  @HostListener('document:click')
  protected closeMenu(): void {
    this.menuOpen.set(false);
  }

  @HostListener('document:keydown.escape')
  protected onEscape(): void {
    if (this.menuOpen()) {
      this.menuOpen.set(false);
      this.host.nativeElement.querySelector<HTMLElement>('.editor-header__more')?.focus();
    }
  }

  protected onMenuKeydown(event: KeyboardEvent): void {
    const items = Array.from(
      this.host.nativeElement.querySelectorAll<HTMLButtonElement>(
        '.editor-header__menu button:not(:disabled)',
      ),
    );
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      items[(index + delta + items.length) % items.length]?.focus();
    } else if (event.key === 'Tab') {
      this.menuOpen.set(false);
    }
  }
}
