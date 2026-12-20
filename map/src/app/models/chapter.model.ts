import { ResearchItem } from './route.model';

/** Book section of a text chapter: before (front) or after (back) the tours. */
export type ChapterSection = 'front' | 'back';

/** A text chapter of the book (foreword, how to use the book, …). None are fixed in code. */
export interface Chapter {
  id: string;
  section: ChapterSection;
  title: string;
  /** Markdown book text. */
  text: string;
  /** Notes and research; not part of the book text and not counted. */
  notes: ResearchItem[];
  /** Set by the author; "empty" and "in progress" follow from the text. */
  done: boolean;
  /** Optional soft length target; without it only the count shows. */
  targetChars?: number;
  createdAt: string;
  updatedAt: string;
}

export const NEW_CHAPTER_TITLE = 'Neues Kapitel';

/** Starter chapters offered while the front section is empty; ordinary chapters once added. */
export const FRONT_SUGGESTIONS = ['Vorwort', 'Anleitung', 'Ausrüstung', 'Sicherheit', 'Hüttenregeln'];

/** Keep in sync with CHAPTER_TITLE_MAX_CHARS in map-backend. */
export const CHAPTER_TITLE_MAX_CHARS = 200;
