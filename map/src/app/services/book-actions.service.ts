import { Injectable, inject } from '@angular/core';
import { ChapterSection } from '../models/chapter.model';
import { countLines } from '../utils/outline.utils';
import { moveItem, nextSelectionAfterRemove } from '../utils/book.utils';
import { BookNavigationService, entryKey } from './book-navigation.service';
import { ChaptersService, RemovedChapter } from './chapters.service';
import { ConfirmService } from './confirm.service';
import { MapCommandsService } from './map-commands.service';
import { SavedRoutesService } from './saved-routes.service';
import { ToastService } from './toast.service';

function message(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

/** What the sidebar and the editor headers do to the book: add, rename, remove, move. */
@Injectable({ providedIn: 'root' })
export class BookActionsService {
  private readonly chapters = inject(ChaptersService);
  private readonly savedRoutes = inject(SavedRoutesService);
  private readonly navigation = inject(BookNavigationService);
  private readonly confirm = inject(ConfirmService);
  private readonly toast = inject(ToastService);
  private readonly mapCommands = inject(MapCommandsService);

  /**
   * Adds a chapter at the end of a section and opens it. Without a title it is called
   * "Neues Kapitel" and its editor selects the title for overwriting.
   */
  async addChapter(section: ChapterSection, title?: string): Promise<void> {
    try {
      const chapter = await this.chapters.create(section, title);
      this.navigation.freshChapterId.set(title ? null : chapter.id);
      this.navigation.openChapter(chapter.id);
    } catch (err) {
      this.toast.show(message(err, 'Kapitel konnte nicht angelegt werden'));
    }
  }

  /** Starts the existing flow for a new tour on the map. */
  addTour(): void {
    this.navigation.openMap();
    // After the map is visible again and has its size.
    requestAnimationFrame(() => requestAnimationFrame(() => this.mapCommands.planNewTour()));
  }

  editRoute(routeId: string): void {
    this.navigation.openTour(routeId);
    this.mapCommands.editRoute(routeId);
  }

  async renameChapter(id: string, title: string): Promise<void> {
    const chapter = this.chapters.find(id);
    const trimmed = title.trim();
    if (!chapter || !trimmed || trimmed === chapter.title) {
      return;
    }
    try {
      await this.chapters.patch(id, { title: trimmed });
    } catch (err) {
      this.toast.show(message(err, 'Titel nicht gespeichert'));
    }
  }

  async renameTour(id: string, name: string): Promise<void> {
    const route = this.savedRoutes.routes().find((entry) => entry.id === id);
    const trimmed = name.trim();
    if (!route || !trimmed || trimmed === route.name) {
      return;
    }
    try {
      await this.savedRoutes.patchRoute(id, (current) => ({ ...current, name: trimmed }));
    } catch (err) {
      this.toast.show(message(err, 'Name nicht gespeichert'));
    }
  }

  /**
   * Removes a chapter: an empty one at once, one with text or notes after asking. Either way
   * "Rückgängig" brings it back with its content at its place. If it was open, the next chapter
   * of its section opens, else the previous one, else the map.
   */
  async removeChapter(id: string): Promise<void> {
    const chapter = this.chapters.find(id);
    if (!chapter) {
      return;
    }
    const key = entryKey('chapter', id);
    const draft = this.navigation.liveDraft();
    const live = draft?.key === key ? draft : null;
    const text = live ? live.text : chapter.text;
    const notes = live?.notes ?? chapter.notes;

    if (text.trim() || countLines(notes) > 0) {
      const ok = await this.confirm.ask({
        title: `«${chapter.title}» entfernen?`,
        message: 'Das Kapitel enthält Text oder Notizen. Du kannst das Entfernen danach rückgängig machen.',
        confirmLabel: 'Entfernen',
        danger: true,
      });
      if (!ok || !this.chapters.find(id)) {
        return;
      }
    }

    const sectionIds = this.chapters.section(chapter.section).map((entry) => entry.id);
    const next = nextSelectionAfterRemove(sectionIds, id);
    const wasOpen = this.navigation.selectedKey() === key;
    const removal = this.chapters.remove(id, { text, notes });
    if (wasOpen) {
      if (next) {
        this.navigation.openChapter(next);
      } else {
        this.navigation.openMap();
      }
    }

    let removed: RemovedChapter;
    try {
      removed = await removal;
    } catch (err) {
      this.toast.show(message(err, 'Kapitel konnte nicht entfernt werden'));
      return;
    }
    this.toast.show('Kapitel entfernt', {
      actionLabel: 'Rückgängig',
      action: () => void this.restoreChapter(removed, wasOpen),
    });
  }

  private async restoreChapter(removed: RemovedChapter, reopen: boolean): Promise<void> {
    try {
      const chapter = await this.chapters.restore(removed);
      if (reopen) {
        this.navigation.openChapter(chapter.id);
      }
    } catch (err) {
      this.toast.show(message(err, 'Kapitel konnte nicht wiederhergestellt werden'));
    }
  }

  /** Tours are deleted for good (as before), so this always asks first. */
  async removeTour(id: string): Promise<void> {
    const route = this.savedRoutes.routes().find((entry) => entry.id === id);
    if (!route) {
      return;
    }
    const ok = await this.confirm.ask({
      title: `«${route.name}» entfernen?`,
      message:
        'Die Tour wird mit Route, Buchtext, Recherche und Bildnotizen gelöscht. Das lässt sich nicht rückgängig machen.',
      confirmLabel: 'Tour löschen',
      danger: true,
    });
    if (!ok) {
      return;
    }
    try {
      await this.savedRoutes.deleteRoute(id);
    } catch (err) {
      this.toast.show(message(err, 'Tour konnte nicht gelöscht werden'));
    }
  }

  /**
   * Moves a tour to `index` among the other tours. With `region` (null: none) it also goes
   * under that region heading, e.g. the one of the tour it was dropped next to.
   */
  moveTour(id: string, index: number, region?: string | null): void {
    const ids = this.savedRoutes.routes().map((route) => route.id);
    const from = ids.indexOf(id);
    if (from < 0) {
      return;
    }
    const next = moveItem(ids, from, index);
    if (!next.every((entry, i) => entry === ids[i])) {
      this.savedRoutes.setOrder(next).catch((err: unknown) =>
        this.toast.show(message(err, 'Reihenfolge nicht gespeichert')),
      );
    }
    if (region !== undefined) {
      this.setTourRegion(id, region);
    }
  }

  /** Puts one tour under a region heading; null or blank: under none. */
  setTourRegion(id: string, region: string | null): void {
    this.savedRoutes.setRegion([id], region).catch((err: unknown) =>
      this.toast.show(message(err, 'Region nicht gespeichert')),
    );
  }

  /** Gives every tour of `ids` (the tours under one heading) the region `name`. */
  renameRegion(ids: readonly string[], name: string): void {
    const trimmed = name.trim();
    if (!trimmed) {
      return;
    }
    this.savedRoutes.setRegion(ids, trimmed).catch((err: unknown) =>
      this.toast.show(message(err, 'Region nicht gespeichert')),
    );
  }

  /** Moves a chapter to `index` of `section` (front or back), counted without the chapter. */
  moveChapter(id: string, section: ChapterSection, index: number): void {
    const chapter = this.chapters.find(id);
    if (!chapter) {
      return;
    }
    const front = this.chapters.section('front').map((entry) => entry.id).filter((entry) => entry !== id);
    const back = this.chapters.section('back').map((entry) => entry.id).filter((entry) => entry !== id);
    const target = section === 'front' ? front : back;
    target.splice(Math.max(0, Math.min(index, target.length)), 0, id);
    const unchanged =
      chapter.section === section &&
      this.chapters.section(section).every((entry, i) => entry.id === target[i]);
    if (unchanged) {
      return;
    }
    this.navigation.expand(section);
    this.chapters.setOrder(front, back).catch((err: unknown) =>
      this.toast.show(message(err, 'Reihenfolge nicht gespeichert')),
    );
  }

  /**
   * One place up (-1) or down (+1) within its section. A tour at the edge of its region first
   * crosses the heading: it joins the neighbouring region and keeps its place.
   */
  step(kind: 'tour' | 'chapter', id: string, delta: -1 | 1): void {
    if (kind === 'tour') {
      const routes = this.savedRoutes.routes();
      const index = routes.findIndex((route) => route.id === id);
      const neighbour = routes[index + delta];
      if (index >= 0 && neighbour && (neighbour.region ?? null) !== (routes[index].region ?? null)) {
        this.setTourRegion(id, neighbour.region ?? null);
        return;
      }
      this.moveTour(id, index + delta);
      return;
    }
    const chapter = this.chapters.find(id);
    if (!chapter) {
      return;
    }
    const index = this.chapters.section(chapter.section).findIndex((entry) => entry.id === id);
    this.moveChapter(id, chapter.section, index + delta);
  }

  /** To the end of the other section ("In den Anhang" / "In den Vorspann"). */
  switchSection(id: string): void {
    const chapter = this.chapters.find(id);
    if (!chapter) {
      return;
    }
    const target: ChapterSection = chapter.section === 'front' ? 'back' : 'front';
    this.moveChapter(id, target, this.chapters.section(target).length);
  }
}
