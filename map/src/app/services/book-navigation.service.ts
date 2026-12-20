import { Injectable, Injector, computed, effect, inject, signal, untracked } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { filter } from 'rxjs';
import { ResearchItem } from '../models/route.model';
import { ChaptersService } from './chapters.service';
import { SavedRoutesService } from './saved-routes.service';

/** What the main area shows; the URL says which (/, /tour/:id, /kapitel/:id). */
export type BookSelection =
  | { kind: 'map' }
  | { kind: 'tour'; id: string }
  | { kind: 'chapter'; id: string };

/** Sidebar sections. Fixed: they can't be renamed, removed or moved. */
export type BookSectionKey = 'front' | 'tours' | 'back';

/** The text being typed in the open editor, so the sidebar counts what the header counts. */
export interface LiveDraft {
  key: string;
  text: string;
  /** Chapter notes not saved yet (for the removal snapshot). */
  notes?: ResearchItem[];
}

const SECTIONS_STORAGE_KEY = 'wanderbook.sidebar.sections';

export function entryKey(kind: 'tour' | 'chapter', id: string): string {
  return `${kind}:${id}`;
}

/**
 * Selection of the book (from the URL), the sidebar's folded sections, the live draft and the
 * tour hovered in the sidebar or on the map.
 */
@Injectable({ providedIn: 'root' })
export class BookNavigationService {
  private readonly router = inject(Router);
  private readonly savedRoutes = inject(SavedRoutesService);
  private readonly chaptersService = inject(ChaptersService);
  private readonly injector = inject(Injector);

  readonly selection = signal<BookSelection>({ kind: 'map' });
  readonly selectedKey = computed(() => {
    const selection = this.selection();
    return selection.kind === 'map' ? null : entryKey(selection.kind, selection.id);
  });
  /** Collapsed sections; kept across reloads. */
  readonly collapsed = signal<ReadonlySet<BookSectionKey>>(readCollapsed());
  readonly liveDraft = signal<LiveDraft | null>(null);
  readonly hoveredTourId = signal<string | null>(null);
  /** A chapter just created with "+": its editor selects the title for overwriting. */
  readonly freshChapterId = signal<string | null>(null);
  /** Narrow screens: the sidebar can be hidden. */
  readonly sidebarOpen = signal(true);

  constructor() {
    this.router.events
      .pipe(filter((event): event is NavigationEnd => event instanceof NavigationEnd))
      .subscribe((event) => this.selection.set(parseUrl(event.urlAfterRedirects)));

    // URL → the map's selected route (hut-map draws and opens the details from it).
    effect(() => {
      const selection = this.selection();
      const id = selection.kind === 'tour' ? selection.id : null;
      untracked(() => {
        if (this.savedRoutes.selectedRouteId() !== id) {
          this.savedRoutes.selectRoute(id);
        }
      });
    });

    // The map selects or closes routes too (after saving, closing the details, deleting).
    effect(() => {
      const id = this.savedRoutes.selectedRouteId();
      untracked(() => {
        const selection = this.selection();
        if (id && !(selection.kind === 'tour' && selection.id === id)) {
          void this.router.navigate(['/tour', id]);
        } else if (!id && selection.kind === 'tour') {
          void this.router.navigate(['/']);
        }
      });
    });

    // A bookmark or old link to something that no longer exists opens the map.
    void Promise.all([this.savedRoutes.whenReady(), this.chaptersService.whenReady()]).then(() => {
      effect(
        () => {
          const selection = this.selection();
          if (this.savedRoutes.loading() || this.chaptersService.loading()) {
            return;
          }
          const missing =
            (selection.kind === 'tour' &&
              !this.savedRoutes.routes().some((route) => route.id === selection.id) &&
              !this.savedRoutes.error()) ||
            (selection.kind === 'chapter' &&
              !this.chaptersService.find(selection.id) &&
              !this.chaptersService.error());
          if (missing) {
            untracked(() => void this.router.navigate(['/'], { replaceUrl: true }));
          }
        },
        { injector: this.injector },
      );
    });
  }

  openMap(): void {
    void this.router.navigate(['/']);
  }

  openTour(id: string): void {
    this.expand('tours');
    void this.router.navigate(['/tour', id]);
  }

  openChapter(id: string): void {
    const chapter = this.chaptersService.find(id);
    if (chapter) {
      this.expand(chapter.section);
    }
    void this.router.navigate(['/kapitel', id]);
  }

  isCollapsed(section: BookSectionKey): boolean {
    return this.collapsed().has(section);
  }

  toggle(section: BookSectionKey): void {
    this.setCollapsed(section, !this.isCollapsed(section));
  }

  expand(section: BookSectionKey): void {
    this.setCollapsed(section, false);
  }

  collapse(section: BookSectionKey): void {
    this.setCollapsed(section, true);
  }

  /** The draft for `key` if that entry is open in an editor, else the stored text. */
  liveText(key: string, stored: string | undefined): string {
    const draft = this.liveDraft();
    return draft && draft.key === key ? draft.text : (stored ?? '');
  }

  /** Publishes the open editor's draft; fields not given are kept. */
  setLiveDraft(key: string, change: { text?: string; notes?: ResearchItem[] }): void {
    const current = this.liveDraft();
    const base = current && current.key === key ? current : { key, text: change.text ?? '' };
    this.liveDraft.set({ ...base, ...change });
  }

  clearLiveDraft(key: string): void {
    if (this.liveDraft()?.key === key) {
      this.liveDraft.set(null);
    }
  }

  private setCollapsed(section: BookSectionKey, collapsed: boolean): void {
    if (this.collapsed().has(section) === collapsed) {
      return;
    }
    const next = new Set(this.collapsed());
    if (collapsed) {
      next.add(section);
    } else {
      next.delete(section);
    }
    this.collapsed.set(next);
    try {
      localStorage.setItem(SECTIONS_STORAGE_KEY, JSON.stringify([...next]));
    } catch {
      // private mode: the state just doesn't survive a reload
    }
  }
}

export function parseUrl(url: string): BookSelection {
  const path = url.split(/[?#]/)[0];
  const match = /^\/(tour|kapitel)\/([^/]+)\/?$/.exec(path);
  if (!match) {
    return { kind: 'map' };
  }
  const id = decodeURIComponent(match[2]);
  return match[1] === 'tour' ? { kind: 'tour', id } : { kind: 'chapter', id };
}

function readCollapsed(): ReadonlySet<BookSectionKey> {
  try {
    const parsed = JSON.parse(localStorage.getItem(SECTIONS_STORAGE_KEY) ?? '[]') as unknown;
    const known: BookSectionKey[] = ['front', 'tours', 'back'];
    return new Set(
      Array.isArray(parsed) ? known.filter((section) => parsed.includes(section)) : [],
    );
  } catch {
    return new Set();
  }
}
