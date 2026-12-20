import { Injectable, signal } from '@angular/core';

const STORAGE_KEY = 'wanderbook.routePanelLayout';

/** px; 16rem, 39.5rem at the default 16px root size. */
export const DEFAULT_TOP_SIZE = 256;
export const DEFAULT_WRITE_COL_SIZE = 632;

/** Sections a divider can collapse to nothing to give the others the room. */
export type PanelSection = 'top' | 'meta' | 'article' | 'writeCol' | 'images';

/** Sections that share a divider: collapsing one brings the other back. */
const OPPOSITE: Partial<Record<PanelSection, PanelSection>> = {
  meta: 'article',
  article: 'meta',
  writeCol: 'images',
  images: 'writeCol',
};

const SECTIONS: readonly PanelSection[] = ['top', 'meta', 'article', 'writeCol', 'images'];

interface StoredLayout {
  topSize?: number;
  metaSize?: number | null;
  writeColSize?: number;
  hidden?: unknown;
}

/**
 * Sizes of the route details sections, as set with the dividers. Shared by every
 * route and kept in localStorage. Components clamp them to the space they have.
 */
@Injectable({ providedIn: 'root' })
export class PanelLayoutService {
  /** Height of the top row (map and elevation chart); the map stays square. */
  readonly topSize = signal(DEFAULT_TOP_SIZE);
  /** Height of the metadata section above the article; null: as tall as its content. */
  readonly metaSize = signal<number | null>(null);
  /** Width of the writing column (metadata + article) next to the images. */
  readonly writeColSize = signal(DEFAULT_WRITE_COL_SIZE);
  /** Sections collapsed with a divider. */
  readonly hidden = signal<ReadonlySet<PanelSection>>(new Set());

  constructor() {
    const stored = this.read();
    if (isSize(stored.topSize)) {
      this.topSize.set(stored.topSize);
    }
    if (isSize(stored.metaSize)) {
      this.metaSize.set(stored.metaSize);
    }
    if (isSize(stored.writeColSize)) {
      this.writeColSize.set(stored.writeColSize);
    }
    if (Array.isArray(stored.hidden)) {
      const hidden = new Set<PanelSection>();
      for (const value of stored.hidden as unknown[]) {
        const section = SECTIONS.find((known) => known === value);
        const opposite = section && OPPOSITE[section];
        if (section && !(opposite && hidden.has(opposite))) {
          hidden.add(section);
        }
      }
      this.hidden.set(hidden);
    }
  }

  isHidden(section: PanelSection): boolean {
    return this.hidden().has(section);
  }

  /** Collapses a section; the one on the other side of its divider comes back. */
  hide(section: PanelSection): void {
    const hidden = new Set(this.hidden());
    hidden.add(section);
    const opposite = OPPOSITE[section];
    if (opposite) {
      hidden.delete(opposite);
    }
    this.hidden.set(hidden);
    this.write();
  }

  /** Brings back the given sections (no-op for those already showing). */
  show(...sections: PanelSection[]): void {
    if (!sections.some((section) => this.hidden().has(section))) {
      return;
    }
    const hidden = new Set(this.hidden());
    sections.forEach((section) => hidden.delete(section));
    this.hidden.set(hidden);
    this.write();
  }

  setTopSize(size: number): void {
    this.topSize.set(Math.round(size));
    this.write();
  }

  setMetaSize(size: number | null): void {
    this.metaSize.set(size == null ? null : Math.round(size));
    this.write();
  }

  setWriteColSize(size: number): void {
    this.writeColSize.set(Math.round(size));
    this.write();
  }

  private read(): StoredLayout {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      return parsed && typeof parsed === 'object' ? (parsed as StoredLayout) : {};
    } catch {
      return {};
    }
  }

  private write(): void {
    const layout: StoredLayout = {
      topSize: this.topSize(),
      metaSize: this.metaSize(),
      writeColSize: this.writeColSize(),
      hidden: [...this.hidden()],
    };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
    } catch {
      // Private mode or full storage: the sizes just don't survive a reload.
    }
  }
}

function isSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
