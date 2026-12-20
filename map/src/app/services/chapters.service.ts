import { Injectable, signal } from '@angular/core';
import { API_BASE } from '../api-base';
import { Chapter, ChapterSection } from '../models/chapter.model';
import { ResearchItem } from '../models/route.model';

export type ChapterPatch = Partial<Pick<Chapter, 'title' | 'text' | 'notes' | 'done'>> & {
  targetChars?: number | null;
};

/** A removed chapter and where it was, to put it back with "Rückgängig". */
export interface RemovedChapter {
  chapter: Chapter;
  position: number;
}

async function errorMessage(response: Response, fallback: string): Promise<string> {
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  return body?.error ?? `${fallback} (${response.status})`;
}

/** The book's text chapters (front and back sections), kept in book order. */
@Injectable({ providedIn: 'root' })
export class ChaptersService {
  readonly chapters = signal<Chapter[]>([]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);

  private loadPromise: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor() {
    this.loadPromise = this.load();
  }

  whenReady(): Promise<void> {
    return this.loadPromise;
  }

  find(id: string): Chapter | undefined {
    return this.chapters().find((chapter) => chapter.id === id);
  }

  section(section: ChapterSection): Chapter[] {
    return this.chapters().filter((chapter) => chapter.section === section);
  }

  /** Creates a chapter at the end of a section. */
  create(section: ChapterSection, title?: string): Promise<Chapter> {
    return this.enqueue(async () => {
      const response = await fetch(`${API_BASE}/chapters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(title ? { section, title } : { section }),
      });
      if (!response.ok) {
        throw new Error(await errorMessage(response, 'Kapitel konnte nicht angelegt werden'));
      }
      const chapter = (await response.json()) as Chapter;
      this.chapters.update((chapters) => this.ordered([...chapters, chapter]));
      return chapter;
    });
  }

  /**
   * Saves some fields of a chapter. A chapter that was removed meanwhile is skipped (its last
   * text is in the removal snapshot), so a late autosave doesn't fail.
   */
  patch(id: string, patch: ChapterPatch): Promise<void> {
    return this.enqueue(async () => {
      if (!this.find(id)) {
        return;
      }
      const response = await fetch(`${API_BASE}/chapters/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (response.status === 404 && !this.find(id)) {
        return;
      }
      if (!response.ok) {
        throw new Error(await errorMessage(response, 'Nicht gespeichert'));
      }
      const saved = (await response.json()) as Chapter;
      this.chapters.update((chapters) =>
        chapters.map((chapter) => (chapter.id === id ? { ...chapter, ...pick(saved, patch) } : chapter)),
      );
    });
  }

  /** Shows a title while it is being typed, before it is saved. */
  setLocalTitle(id: string, title: string): void {
    this.chapters.update((chapters) =>
      chapters.map((chapter) => (chapter.id === id ? { ...chapter, title } : chapter)),
    );
  }

  saveText(id: string, text: string): Promise<void> {
    return this.patch(id, { text });
  }

  saveNotes(id: string, notes: ResearchItem[]): Promise<void> {
    return this.patch(id, { notes });
  }

  /**
   * Removes a chapter. `latest` overrides fields not saved yet (the open editor's draft), so
   * "Rückgängig" brings back exactly what was on screen.
   */
  remove(id: string, latest: Partial<Chapter> = {}): Promise<RemovedChapter> {
    const chapter = this.find(id);
    if (!chapter) {
      return Promise.reject(new Error('Kapitel nicht gefunden'));
    }
    const snapshot: RemovedChapter = {
      chapter: { ...chapter, ...latest },
      position: this.section(chapter.section).findIndex((entry) => entry.id === id),
    };
    // Gone at once on screen, so a pending autosave of it is skipped.
    this.chapters.update((chapters) => chapters.filter((entry) => entry.id !== id));
    return this.enqueue(async () => {
      const response = await fetch(`${API_BASE}/chapters/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!response.ok && response.status !== 404) {
        this.chapters.update((chapters) => this.insertAt(chapters, snapshot));
        throw new Error(await errorMessage(response, 'Kapitel konnte nicht entfernt werden'));
      }
      return snapshot;
    });
  }

  /** Puts a removed chapter back at its old place, with its text and notes. */
  restore(removed: RemovedChapter): Promise<Chapter> {
    return this.enqueue(async () => {
      const { chapter, position } = removed;
      const response = await fetch(`${API_BASE}/chapters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: chapter.id,
          section: chapter.section,
          position,
          title: chapter.title,
          text: chapter.text,
          notes: chapter.notes,
          done: chapter.done,
          targetChars: chapter.targetChars ?? null,
          createdAt: chapter.createdAt,
        }),
      });
      if (!response.ok) {
        throw new Error(await errorMessage(response, 'Kapitel konnte nicht wiederhergestellt werden'));
      }
      const restored = (await response.json()) as Chapter;
      this.chapters.update((chapters) => this.insertAt(chapters, { chapter: restored, position }));
      return restored;
    });
  }

  /**
   * Sets order and sections at once: shown right away, saved after; on failure the old order
   * comes back and the promise rejects.
   */
  setOrder(front: string[], back: string[]): Promise<void> {
    const previous = this.chapters();
    const byId = new Map(previous.map((chapter) => [chapter.id, chapter]));
    const next = [
      ...front.map((id) => ({ ...byId.get(id)!, section: 'front' as const })),
      ...back.map((id) => ({ ...byId.get(id)!, section: 'back' as const })),
    ].filter((chapter) => chapter.id);
    this.chapters.set(next);
    return this.enqueue(async () => {
      const response = await fetch(`${API_BASE}/chapters/order`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ front, back }),
      });
      if (!response.ok) {
        this.chapters.set(previous);
        throw new Error(await errorMessage(response, 'Reihenfolge nicht gespeichert'));
      }
    });
  }

  private insertAt(chapters: Chapter[], { chapter, position }: RemovedChapter): Chapter[] {
    const rest = chapters.filter((entry) => entry.id !== chapter.id);
    const front = rest.filter((entry) => entry.section === 'front');
    const back = rest.filter((entry) => entry.section === 'back');
    const target = chapter.section === 'front' ? front : back;
    target.splice(Math.min(position, target.length), 0, chapter);
    return [...front, ...back];
  }

  /** Front first; keeps the order within each section. */
  private ordered(chapters: Chapter[]): Chapter[] {
    return [
      ...chapters.filter((chapter) => chapter.section === 'front'),
      ...chapters.filter((chapter) => chapter.section === 'back'),
    ];
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const response = await fetch(`${API_BASE}/chapters`);
      if (!response.ok) {
        throw new Error(`Kapitel konnten nicht geladen werden (${response.status})`);
      }
      const parsed = (await response.json()) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error('Ungültige Antwort beim Laden der Kapitel');
      }
      this.chapters.set(this.ordered(parsed.filter(isChapter)));
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : 'Kapitel konnten nicht geladen werden');
    } finally {
      this.loading.set(false);
    }
  }
}

/** The fields of `saved` named in `patch` (the server's clean copy of what was sent). */
function pick(saved: Chapter, patch: ChapterPatch): Partial<Chapter> {
  const out: Partial<Chapter> = { updatedAt: saved.updatedAt };
  if (patch.title !== undefined) out.title = saved.title;
  if (patch.text !== undefined) out.text = saved.text;
  if (patch.notes !== undefined) out.notes = saved.notes;
  if (patch.done !== undefined) out.done = saved.done;
  if (patch.targetChars !== undefined) out.targetChars = saved.targetChars;
  return out;
}

function isChapter(value: unknown): value is Chapter {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const chapter = value as Chapter;
  return (
    typeof chapter.id === 'string' &&
    (chapter.section === 'front' || chapter.section === 'back') &&
    typeof chapter.title === 'string' &&
    typeof chapter.text === 'string' &&
    Array.isArray(chapter.notes) &&
    typeof chapter.done === 'boolean'
  );
}
