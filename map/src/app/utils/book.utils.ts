import { marked, Token, Tokens } from 'marked';

/** Status of a book entry: empty and in progress follow from the text, done is set by hand. */
export type EntryStatus = 'empty' | 'progress' | 'done';

/** Counter colour: below the target, within ±10 % of it, or above that. */
export type CounterState = 'neutral' | 'good' | 'over';

const TARGET_TOLERANCE = 0.1;

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
};

function inlineText(tokens: Token[] | undefined): string {
  if (!tokens) {
    return '';
  }
  let out = '';
  for (const token of tokens) {
    switch (token.type) {
      case 'image':
      case 'html':
        break;
      case 'br':
        out += '\n';
        break;
      case 'escape':
      case 'codespan':
        out += (token as Tokens.Escape).text;
        break;
      default: {
        const nested = (token as { tokens?: Token[] }).tokens;
        out += nested ? inlineText(nested) : ((token as { text?: string }).text ?? '');
      }
    }
  }
  return out;
}

function blockText(token: Token): string {
  switch (token.type) {
    case 'space':
    case 'hr':
    case 'html':
    case 'def':
      return '';
    case 'code':
      return (token as Tokens.Code).text;
    case 'list':
      return (token as Tokens.List).items
        .map((item) => item.tokens.map(blockText).filter(Boolean).join('\n'))
        .join('\n');
    case 'table': {
      const table = token as Tokens.Table;
      return [table.header, ...table.rows]
        .map((row) => row.map((cell) => inlineText(cell.tokens)).join(' '))
        .join('\n');
    }
    case 'blockquote':
      return (token as Tokens.Blockquote).tokens.map(blockText).filter(Boolean).join('\n');
    default:
      return inlineText((token as { tokens?: Token[] }).tokens) || ((token as { text?: string }).text ?? '');
  }
}

/** The book text as a reader sees it: Markdown syntax removed, blocks on their own lines. */
export function plainTextFromMarkdown(markdown: string): string {
  if (!markdown.trim()) {
    return '';
  }
  const text = marked
    .lexer(markdown, { gfm: true, breaks: true })
    .map(blockText)
    .filter(Boolean)
    .join('\n');
  return text.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity] ?? entity);
}

/**
 * Characters of the book text including spaces, without formatting characters and line breaks.
 * Counts code points, so an emoji counts once.
 */
export function countBookChars(markdown: string): number {
  const cached = countCache.get(markdown);
  if (cached !== undefined) {
    return cached;
  }
  const count = Array.from(plainTextFromMarkdown(markdown).replace(/\n/g, '')).length;
  if (countCache.size >= COUNT_CACHE_SIZE) {
    countCache.delete(countCache.keys().next().value!);
  }
  countCache.set(markdown, count);
  return count;
}

/** The sidebar counts every entry on each keystroke; most texts haven't changed. */
const COUNT_CACHE_SIZE = 200;
const countCache = new Map<string, number>();

export function entryStatus(text: string | undefined, done: boolean): EntryStatus {
  if (done) {
    return 'done';
  }
  return text && text.trim() ? 'progress' : 'empty';
}

export function entryStatusLabel(status: EntryStatus): string {
  switch (status) {
    case 'empty':
      return 'Leer';
    case 'progress':
      return 'In Arbeit';
    case 'done':
      return 'Fertig';
  }
}

export function entryStatusSymbol(status: EntryStatus): string {
  switch (status) {
    case 'empty':
      return '○';
    case 'progress':
      return '◐';
    case 'done':
      return '●';
  }
}

export function counterState(chars: number, target: number | null | undefined): CounterState {
  if (!target) {
    return 'neutral';
  }
  if (chars > target * (1 + TARGET_TOLERANCE)) {
    return 'over';
  }
  if (chars >= target * (1 - TARGET_TOLERANCE)) {
    return 'good';
  }
  return 'neutral';
}

/**
 * What to open after removing the entry at `index` of a section with `ids` (still containing
 * it): the next entry, else the previous one, else nothing (the map).
 */
export function nextSelectionAfterRemove(ids: readonly string[], removedId: string): string | null {
  const index = ids.indexOf(removedId);
  if (index < 0) {
    return null;
  }
  return ids[index + 1] ?? ids[index - 1] ?? null;
}

/** Moves the item at `from` to `to` (index in the list without the item). */
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  const [item] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, item);
  return next;
}
