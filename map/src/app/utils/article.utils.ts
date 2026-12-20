import { ARTICLE_TARGET_CHARS } from '../models/route.model';

/** Average silent reading speed used for the reading-time estimate. */
const WORDS_PER_MINUTE = 200;
/** Fraction of the target at which the counter starts warning. */
const WARN_RATIO = 0.9;

export type ArticleCountState = 'ok' | 'warn' | 'over';

export interface ArticleStats {
  chars: number;
  words: number;
  readMinutes: number;
  state: ArticleCountState;
}

/** Characters as the user perceives them (code points, so emoji count once). */
export function countArticleChars(text: string): number {
  return Array.from(text).length;
}

export function countArticleWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/u).length : 0;
}

export function articleReadMinutes(words: number): number {
  return words === 0 ? 0 : Math.max(1, Math.round(words / WORDS_PER_MINUTE));
}

export function articleCountState(chars: number, target = ARTICLE_TARGET_CHARS): ArticleCountState {
  if (chars > target) {
    return 'over';
  }
  if (chars >= target * WARN_RATIO) {
    return 'warn';
  }
  return 'ok';
}

export function articleStats(text: string, target = ARTICLE_TARGET_CHARS): ArticleStats {
  const chars = countArticleChars(text);
  const words = countArticleWords(text);
  return {
    chars,
    words,
    readMinutes: articleReadMinutes(words),
    state: articleCountState(chars, target),
  };
}

/** Swiss-style thousands separator, e.g. 5000 → "5’000". */
export function formatCount(value: number): string {
  return value.toLocaleString('de-CH');
}
