import {
  Component,
  ElementRef,
  HostListener,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { ChapterSection, FRONT_SUGGESTIONS } from '../../models/chapter.model';
import { REGION_MAX_CHARS } from '../../models/route.model';
import { BookActionsService } from '../../services/book-actions.service';
import {
  BookNavigationService,
  BookSectionKey,
  entryKey,
} from '../../services/book-navigation.service';
import { ChaptersService } from '../../services/chapters.service';
import { SavedRoutesService } from '../../services/saved-routes.service';
import {
  EntryStatus,
  countBookChars,
  entryStatus,
  entryStatusLabel,
  entryStatusSymbol,
} from '../../utils/book.utils';
import { formatCount } from '../../utils/article.utils';
import { routeDifficultyBackground } from '../../utils/difficulty-bar.utils';

export interface TocEntry {
  kind: 'tour' | 'chapter';
  id: string;
  key: string;
  section: BookSectionKey;
  title: string;
  /** Tours only: their number in the book, from the order. */
  number: number | null;
  chars: number;
  status: EntryStatus;
  aiGenerated: boolean;
  difficulty: string | null;
  /** Tours only: the region heading they are listed under; null: none. */
  region: string | null;
  /** Set on the first tour of a region: the heading shown above it. */
  regionHeading: string | null;
}

interface TocSection {
  key: BookSectionKey;
  label: string;
  entries: TocEntry[];
}

interface ContextMenu {
  entry: TocEntry;
  x: number;
  y: number;
}

interface DropTarget {
  section: BookSectionKey;
  /** Index among the section's entries without the dragged one. */
  index: number;
  /** Entry the line is drawn at, and on which side; null: end of an empty section. */
  key: string | null;
  side: 'before' | 'after';
}

const SECTION_LABELS: Record<BookSectionKey, string> = {
  front: 'Vorspann',
  tours: 'Touren',
  back: 'Anhang',
};

/** Heading over tours without a region, shown once other tours have one. */
const NO_REGION_LABEL = 'Ohne Region';

const MENU_WIDTH = 200;
const MENU_HEIGHT = 262;

/** The book's table of contents in print order: front section, tours, back section. */
@Component({
  selector: 'app-book-sidebar',
  templateUrl: './book-sidebar.component.html',
  styleUrl: './book-sidebar.component.scss',
})
export class BookSidebarComponent {
  protected readonly navigation = inject(BookNavigationService);
  protected readonly actions = inject(BookActionsService);
  private readonly chapters = inject(ChaptersService);
  private readonly savedRoutes = inject(SavedRoutesService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  protected readonly frontSuggestions = FRONT_SUGGESTIONS;
  protected readonly statusLabel = entryStatusLabel;
  protected readonly statusSymbol = entryStatusSymbol;
  protected readonly formatCount = formatCount;
  protected readonly regionMaxChars = REGION_MAX_CHARS;
  protected readonly regionListId = 'toc-region-names';

  protected readonly sections = computed<TocSection[]>(() => {
    const chapterEntry = (section: ChapterSection) =>
      this.chapters
        .chapters()
        .filter((chapter) => chapter.section === section)
        .map((chapter): TocEntry => {
          const key = entryKey('chapter', chapter.id);
          const text = this.navigation.liveText(key, chapter.text);
          return {
            kind: 'chapter',
            id: chapter.id,
            key,
            section,
            title: chapter.title,
            number: null,
            chars: countBookChars(text),
            status: entryStatus(text, chapter.done),
            aiGenerated: false,
            difficulty: null,
            region: null,
            regionHeading: null,
          };
        });
    const routes = this.savedRoutes.routes();
    const headings = routes.some((route) => route.region);
    const tours = routes.map((route, index): TocEntry => {
      const key = entryKey('tour', route.id);
      const region = route.region ?? null;
      const startsRegion = headings && (index === 0 || (routes[index - 1].region ?? null) !== region);
      const text = this.navigation.liveText(key, route.article);
      return {
        kind: 'tour',
        id: route.id,
        key,
        section: 'tours',
        title: route.name,
        number: index + 1,
        chars: countBookChars(text),
        status: entryStatus(text, route.marks.text),
        aiGenerated: route.aiGenerated === true,
        difficulty: this.difficulty().get(route.id) ?? null,
        region,
        regionHeading: startsRegion ? (region ?? NO_REGION_LABEL) : null,
      };
    });
    return [
      { key: 'front', label: SECTION_LABELS.front, entries: chapterEntry('front') },
      { key: 'tours', label: SECTION_LABELS.tours, entries: tours },
      { key: 'back', label: SECTION_LABELS.back, entries: chapterEntry('back') },
    ];
  });

  /** Per tour the T1–T2 / T3 / T4+ bar; only recomputed when the routes change. */
  private readonly difficulty = computed(
    () =>
      new Map(this.savedRoutes.routes().map((route) => [route.id, routeDifficultyBackground(route)])),
  );

  protected readonly toursDone = computed(
    () => this.savedRoutes.routes().filter((route) => route.marks.text).length,
  );

  /** The regions in use, offered while typing one. */
  protected readonly regionNames = computed(() => [
    ...new Set(this.savedRoutes.routes().flatMap((route) => (route.region ? [route.region] : []))),
  ]);

  protected readonly menu = signal<ContextMenu | null>(null);
  protected readonly renamingKey = signal<string | null>(null);
  /** What the inline input in the row being renamed edits. */
  protected readonly renamingField = signal<'title' | 'region'>('title');
  /** Key of the first tour under the region heading being renamed. */
  protected readonly renamingRegionKey = signal<string | null>(null);
  protected readonly dragging = signal<TocEntry | null>(null);
  protected readonly drop = signal<DropTarget | null>(null);
  /** Roving tabindex: the one tree item reachable with Tab. */
  protected readonly focusKey = signal<string | null>(null);

  /** Keys of the tree items as shown (section heads and entries of open sections). */
  private readonly visibleKeys = computed(() => {
    const keys: string[] = [];
    for (const section of this.sections()) {
      keys.push(sectionKey(section.key));
      if (!this.navigation.isCollapsed(section.key)) {
        keys.push(...section.entries.map((entry) => entry.key));
      }
    }
    return keys;
  });

  protected readonly tabStop = computed(() => {
    const keys = this.visibleKeys();
    const wanted = this.focusKey() ?? this.navigation.selectedKey();
    return wanted && keys.includes(wanted) ? wanted : keys[0];
  });

  constructor() {
    // Something chosen out of view (on the map, by URL): open its section and scroll to it.
    effect(() => {
      const key = this.navigation.selectedKey();
      if (!key) {
        return;
      }
      const entry = untracked(() =>
        this.sections()
          .flatMap((section) => section.entries)
          .find((candidate) => candidate.key === key),
      );
      if (!entry) {
        return;
      }
      untracked(() => this.navigation.expand(entry.section));
      afterNextRender(
        () => this.rowElement(key)?.scrollIntoView({ block: 'nearest' }),
        { injector: this.injector },
      );
    });
  }

  // --- Selection -----------------------------------------------------------------------------

  protected open(entry: TocEntry): void {
    if (entry.kind === 'tour') {
      this.navigation.openTour(entry.id);
    } else {
      this.navigation.openChapter(entry.id);
    }
  }

  protected onSectionTitle(section: BookSectionKey): void {
    if (section === 'tours') {
      this.navigation.openMap();
    } else {
      this.navigation.toggle(section);
    }
  }

  protected add(section: BookSectionKey): void {
    if (section === 'tours') {
      this.actions.addTour();
    } else {
      this.navigation.expand(section);
      void this.actions.addChapter(section);
    }
  }

  protected isSelected(entry: TocEntry): boolean {
    return this.navigation.selectedKey() === entry.key;
  }

  protected isMapSelected(): boolean {
    return this.navigation.selection().kind === 'map';
  }

  protected onRowEnter(entry: TocEntry): void {
    if (entry.kind === 'tour') {
      this.navigation.hoveredTourId.set(entry.id);
    }
  }

  protected onRowLeave(entry: TocEntry): void {
    if (entry.kind === 'tour' && this.navigation.hoveredTourId() === entry.id) {
      this.navigation.hoveredTourId.set(null);
    }
  }

  protected isHovered(entry: TocEntry): boolean {
    return entry.kind === 'tour' && this.navigation.hoveredTourId() === entry.id;
  }

  protected countLabel(entry: TocEntry): string {
    return entry.chars > 0 ? formatCount(entry.chars) : '–';
  }

  protected rowLabel(entry: TocEntry): string {
    const number = entry.number != null ? `Tour ${entry.number}: ` : '';
    const chars = entry.chars > 0 ? `${formatCount(entry.chars)} Zeichen` : 'kein Text';
    const region = entry.region ? `, Region ${entry.region}` : '';
    return `${number}${entry.title}${region}, ${entryStatusLabel(entry.status)}, ${chars}`;
  }

  // --- Context menu --------------------------------------------------------------------------

  protected openMenu(event: MouseEvent, entry: TocEntry): void {
    event.preventDefault();
    event.stopPropagation();
    const anchor =
      event.type === 'contextmenu'
        ? { x: event.clientX, y: event.clientY }
        : (() => {
            const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
            return { x: rect.right - MENU_WIDTH, y: rect.bottom + 2 };
          })();
    this.menu.set({
      entry,
      x: Math.max(4, Math.min(anchor.x, window.innerWidth - MENU_WIDTH - 4)),
      y: Math.max(4, Math.min(anchor.y, window.innerHeight - MENU_HEIGHT - 4)),
    });
    afterNextRender(
      () => this.host.nativeElement.querySelector<HTMLElement>('.toc-menu__item')?.focus(),
      { injector: this.injector },
    );
  }

  protected closeMenu(): void {
    this.menu.set(null);
  }

  protected menuRename(): void {
    const menu = this.menu();
    this.closeMenu();
    if (menu) {
      this.startRename(menu.entry);
    }
  }

  protected menuRegion(): void {
    const menu = this.menu();
    this.closeMenu();
    if (menu) {
      this.startRename(menu.entry, 'region');
    }
  }

  protected menuStep(delta: -1 | 1): void {
    const menu = this.menu();
    this.closeMenu();
    if (menu) {
      this.actions.step(menu.entry.kind, menu.entry.id, delta);
      this.focusRowSoon(menu.entry.key);
    }
  }

  protected menuSwitchSection(): void {
    const menu = this.menu();
    this.closeMenu();
    if (menu) {
      this.actions.switchSection(menu.entry.id);
      this.focusRowSoon(menu.entry.key);
    }
  }

  protected menuEditRoute(): void {
    const menu = this.menu();
    this.closeMenu();
    if (menu) {
      this.actions.editRoute(menu.entry.id);
    }
  }

  protected menuRemove(): void {
    const menu = this.menu();
    this.closeMenu();
    if (!menu) {
      return;
    }
    if (menu.entry.kind === 'tour') {
      void this.actions.removeTour(menu.entry.id);
    } else {
      void this.actions.removeChapter(menu.entry.id);
    }
  }

  protected isFirst(entry: TocEntry): boolean {
    return this.sectionOf(entry)?.entries[0]?.key === entry.key;
  }

  protected isLast(entry: TocEntry): boolean {
    return this.sectionOf(entry)?.entries.at(-1)?.key === entry.key;
  }

  @HostListener('document:click')
  protected onDocumentClick(): void {
    this.closeMenu();
  }

  @HostListener('document:keydown.escape')
  protected onEscape(): void {
    const menu = this.menu();
    if (menu) {
      this.closeMenu();
      this.focusRowSoon(menu.entry.key);
    }
  }

  // --- Rename --------------------------------------------------------------------------------

  protected startRename(entry: TocEntry, field: 'title' | 'region' = 'title'): void {
    this.renamingField.set(field);
    this.renamingKey.set(entry.key);
    afterNextRender(
      () => {
        const input = this.host.nativeElement.querySelector<HTMLInputElement>('.toc-row__rename');
        input?.focus();
        input?.select();
      },
      { injector: this.injector },
    );
  }

  protected onRenameKeydown(event: KeyboardEvent, entry: TocEntry): void {
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      this.commitRename(entry, (event.target as HTMLInputElement).value);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      this.renamingKey.set(null);
      this.focusRowSoon(entry.key);
    }
  }

  protected commitRename(entry: TocEntry, value: string): void {
    if (this.renamingKey() !== entry.key) {
      return;
    }
    this.renamingKey.set(null);
    if (this.renamingField() === 'region') {
      if ((value.trim() || null) !== entry.region) {
        this.actions.setTourRegion(entry.id, value);
      }
    } else if (entry.kind === 'tour') {
      void this.actions.renameTour(entry.id, value);
    } else {
      void this.actions.renameChapter(entry.id, value);
    }
    this.focusRowSoon(entry.key);
  }

  // --- Region headings -----------------------------------------------------------------------

  /** `first`: the first tour under the heading. */
  protected startRegionRename(first: TocEntry): void {
    this.renamingRegionKey.set(first.key);
    afterNextRender(
      () => {
        const input = this.host.nativeElement.querySelector<HTMLInputElement>('.toc-region__rename');
        input?.focus();
        input?.select();
      },
      { injector: this.injector },
    );
  }

  protected onRegionRenameKeydown(event: KeyboardEvent, first: TocEntry): void {
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      this.commitRegionRename(first, (event.target as HTMLInputElement).value);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      this.renamingRegionKey.set(null);
      this.focusRowSoon(first.key);
    }
  }

  /**
   * A named region is renamed on every tour that has it; the tours under «Ohne Region» get the
   * name only where this heading stands.
   */
  protected commitRegionRename(first: TocEntry, value: string): void {
    if (this.renamingRegionKey() !== first.key) {
      return;
    }
    this.renamingRegionKey.set(null);
    const name = value.trim();
    if (!name || name === first.region) {
      return;
    }
    const tours = this.sectionOf(first)!.entries;
    const ids = first.region
      ? tours.filter((entry) => entry.region === first.region).map((entry) => entry.id)
      : this.regionGroup(tours, first).map((entry) => entry.id);
    this.actions.renameRegion(ids, name);
  }

  /** The tours under the heading above `first`, in order. */
  private regionGroup(tours: TocEntry[], first: TocEntry): TocEntry[] {
    const start = tours.findIndex((entry) => entry.key === first.key);
    const group = [first];
    for (let i = start + 1; i < tours.length && tours[i].regionHeading === null; i++) {
      group.push(tours[i]);
    }
    return group;
  }

  // --- Drag and drop -------------------------------------------------------------------------

  protected onDragStart(event: DragEvent, entry: TocEntry): void {
    if (this.renamingKey()) {
      event.preventDefault();
      return;
    }
    this.dragging.set(entry);
    event.dataTransfer?.setData('text/plain', entry.title);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
    }
  }

  protected onDragEnd(): void {
    this.dragging.set(null);
    this.drop.set(null);
  }

  /** Over an entry: the line goes before or after it, by which half the pointer is in. */
  protected onRowDragOver(event: DragEvent, entry: TocEntry): void {
    const dragged = this.dragging();
    if (!dragged || !this.canDropIn(dragged, entry.section)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const side = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    const others = this.sectionOf(entry)!.entries.filter((candidate) => candidate.key !== dragged.key);
    const at = others.findIndex((candidate) => candidate.key === entry.key);
    const index = entry.key === dragged.key
      ? this.sectionOf(entry)!.entries.findIndex((candidate) => candidate.key === entry.key)
      : at + (side === 'after' ? 1 : 0);
    this.setDrop({ section: entry.section, index, key: entry.key, side });
  }

  /** Over a region heading: before the first tour under it, so into that region. */
  protected onRegionDragOver(event: DragEvent, first: TocEntry): void {
    const dragged = this.dragging();
    if (!dragged || !this.canDropIn(dragged, first.section)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    const entries = this.sectionOf(first)!.entries;
    const index =
      first.key === dragged.key
        ? entries.findIndex((candidate) => candidate.key === first.key)
        : entries
            .filter((candidate) => candidate.key !== dragged.key)
            .findIndex((candidate) => candidate.key === first.key);
    this.setDrop({ section: first.section, index, key: first.key, side: 'before' });
  }

  /** Over a section head or its empty list: the end of that section. */
  protected onSectionDragOver(event: DragEvent, section: TocSection): void {
    const dragged = this.dragging();
    if (!dragged || !this.canDropIn(dragged, section.key)) {
      return;
    }
    event.preventDefault();
    const others = section.entries.filter((candidate) => candidate.key !== dragged.key);
    const last = others.at(-1);
    this.setDrop({
      section: section.key,
      index: others.length,
      key: last?.key ?? null,
      side: 'after',
    });
  }

  protected onDrop(event: DragEvent): void {
    event.preventDefault();
    const dragged = this.dragging();
    const target = this.drop();
    this.onDragEnd();
    if (!dragged || !target) {
      return;
    }
    if (dragged.kind === 'tour') {
      // A tour dropped next to another one goes under that one's region heading.
      const neighbour = target.key === dragged.key ? undefined : this.entryByKey(target.key ?? undefined);
      this.actions.moveTour(dragged.id, target.index, neighbour ? neighbour.region : undefined);
    } else if (target.section !== 'tours') {
      this.actions.moveChapter(dragged.id, target.section, target.index);
    }
  }

  protected dropLine(entry: TocEntry): 'before' | 'after' | null {
    const target = this.drop();
    return target && target.key === entry.key ? target.side : null;
  }

  protected dropAtEmpty(section: BookSectionKey): boolean {
    const target = this.drop();
    return !!target && target.section === section && target.key === null;
  }

  private setDrop(target: DropTarget): void {
    const current = this.drop();
    if (
      !current ||
      current.section !== target.section ||
      current.index !== target.index ||
      current.key !== target.key ||
      current.side !== target.side
    ) {
      this.drop.set(target);
    }
  }

  /** Tours stay among the tours; chapters go to the front or back section. */
  private canDropIn(entry: TocEntry, section: BookSectionKey): boolean {
    return entry.kind === 'tour' ? section === 'tours' : section !== 'tours';
  }

  // --- Keyboard ------------------------------------------------------------------------------

  protected onTreeKeydown(event: KeyboardEvent): void {
    if (this.renamingKey() || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    const keys = this.visibleKeys();
    const current = this.tabStop();
    const index = current ? keys.indexOf(current) : -1;
    const section = current?.startsWith('section:')
      ? (current.slice('section:'.length) as BookSectionKey)
      : null;
    const entry = section ? null : this.entryByKey(current);

    switch (event.key) {
      case 'ArrowDown':
        this.focusTreeItem(keys[Math.min(index + 1, keys.length - 1)]);
        break;
      case 'ArrowUp':
        this.focusTreeItem(keys[Math.max(index - 1, 0)]);
        break;
      case 'Home':
        this.focusTreeItem(keys[0]);
        break;
      case 'End':
        this.focusTreeItem(keys[keys.length - 1]);
        break;
      case 'ArrowRight':
        if (section) {
          if (this.navigation.isCollapsed(section)) {
            this.navigation.expand(section);
          } else if (keys[index + 1] && !keys[index + 1].startsWith('section:')) {
            this.focusTreeItem(keys[index + 1]);
          }
        }
        break;
      case 'ArrowLeft':
        if (section) {
          this.navigation.collapse(section);
        } else if (entry) {
          this.focusTreeItem(sectionKey(entry.section));
        }
        break;
      case 'Enter':
      case ' ':
        if (section) {
          this.onSectionTitle(section);
        } else if (entry) {
          this.open(entry);
        }
        break;
      case 'F2':
        if (entry) {
          this.startRename(entry);
        }
        break;
      case 'ContextMenu':
        if (entry) {
          const row = this.rowElement(entry.key);
          const rect = row?.getBoundingClientRect();
          this.menu.set({ entry, x: rect ? rect.left + 24 : 24, y: rect ? rect.bottom : 24 });
          afterNextRender(
            () => this.host.nativeElement.querySelector<HTMLElement>('.toc-menu__item')?.focus(),
            { injector: this.injector },
          );
        }
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  protected onItemFocus(key: string): void {
    this.focusKey.set(key);
  }

  protected onMenuKeydown(event: KeyboardEvent): void {
    const items = Array.from(
      this.host.nativeElement.querySelectorAll<HTMLButtonElement>('.toc-menu__item:not(:disabled)'),
    );
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      items[(index + delta + items.length) % items.length]?.focus();
    } else if (event.key === 'Tab') {
      this.closeMenu();
    }
  }

  protected sectionKey = sectionKey;

  private focusTreeItem(key: string | undefined): void {
    if (!key) {
      return;
    }
    this.focusKey.set(key);
    afterNextRender(() => this.rowElement(key)?.focus(), { injector: this.injector });
  }

  private focusRowSoon(key: string): void {
    this.focusTreeItem(key);
  }

  private rowElement(key: string): HTMLElement | null {
    return this.host.nativeElement.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
  }

  private entryByKey(key: string | undefined): TocEntry | undefined {
    return this.sections()
      .flatMap((section) => section.entries)
      .find((entry) => entry.key === key);
  }

  private sectionOf(entry: TocEntry): TocSection | undefined {
    return this.sections().find((section) => section.key === entry.section);
  }
}

function sectionKey(section: BookSectionKey): string {
  return `section:${section}`;
}
