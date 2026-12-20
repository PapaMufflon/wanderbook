import {
  RESEARCH_MAX_CHARS,
  RESEARCH_MAX_DEPTH,
  RESEARCH_MAX_ITEMS,
  ResearchItem,
} from '../models/route.model';

/**
 * Outliner operations on an immutable tree of research lines, ported from the
 * EcoLogic Dashboard's todo outline. A no-op returns the same root instance, so
 * callers can skip undo snapshots and saves with `===`.
 */

export type OutlineItem = ResearchItem;
export type Outline = readonly OutlineItem[];

/** An outline after an operation, plus the line to edit next. A null caret keeps the current one. */
export interface OutlineEdit {
  root: Outline;
  focus: string | null;
  caret: number | null;
}

export interface VisibleLine {
  item: OutlineItem;
  depth: number;
}

/** Where a dragged line lands relative to the line it was dropped on. */
export type DropPlace = 'before' | 'after' | 'firstChild';

export function newItem(text = ''): OutlineItem {
  return { id: newId(), text, children: [] };
}

function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Lines in display order, collapsed children left out. */
export function visible(root: Outline): VisibleLine[] {
  const lines: VisibleLine[] = [];
  const walk = (items: Outline, depth: number): void => {
    for (const item of items) {
      lines.push({ item, depth });
      if (!item.collapsed) {
        walk(item.children, depth + 1);
      }
    }
  };
  walk(root, 0);
  return lines;
}

export function find(root: Outline, id: string): OutlineItem | null {
  const found = locate(root, id);
  return found ? found.siblings[found.index] : null;
}

export function all(root: Outline): OutlineItem[] {
  return root.flatMap((item) => [item, ...all(item.children)]);
}

export function change(
  root: Outline,
  id: string,
  update: (item: OutlineItem) => OutlineItem,
): Outline {
  return changeSiblings(root, id, (list, i) => {
    list[i] = update(list[i]);
  });
}

/**
 * Enter: the text after the caret moves to a new line below. That line is the first child when
 * the children are showing, so it appears right below. At the start of a non-empty line,
 * an empty line goes above instead.
 */
export function split(root: Outline, id: string, caret: number): OutlineEdit {
  const item = find(root, id);
  if (!item) {
    return { root, focus: null, caret: null };
  }
  caret = clamp(caret, 0, item.text.length);
  if (caret === 0 && item.text.length > 0) {
    return {
      root: changeSiblings(root, id, (list, i) => list.splice(i, 0, newItem())),
      focus: id,
      caret: 0,
    };
  }

  const next = newItem(item.text.slice(caret));
  const head = item.text.slice(0, caret);
  root =
    item.children.length > 0 && !item.collapsed
      ? change(root, id, (it) => ({ ...it, text: head, children: [next, ...it.children] }))
      : changeSiblings(root, id, (list, i) => {
          list[i] = { ...list[i], text: head };
          list.splice(i + 1, 0, next);
        });
  return { root, focus: next.id, caret: 0 };
}

/** New lines below `after`, or at the end when it is null or gone. */
export function insertAfter(root: Outline, after: string | null, items: OutlineItem[]): OutlineEdit {
  if (items.length === 0) {
    return { root, focus: after, caret: null };
  }
  root =
    after != null && find(root, after)
      ? changeSiblings(root, after, (list, i) => list.splice(i + 1, 0, ...items))
      : [...root, ...items];
  const last = items[items.length - 1];
  return { root, focus: last.id, caret: last.text.length };
}

/** Removes the line and everything below it; the previous line gets the focus, else the next. */
export function remove(root: Outline, id: string): OutlineEdit {
  if (!find(root, id)) {
    return { root, focus: null, caret: null };
  }
  const lines = visible(root);
  const at = indexOf(lines, id);
  const previous = at > 0 ? lines[at - 1].item : null;
  let next: OutlineItem | null = null;
  if (!previous && at >= 0) {
    next = lines.slice(at + 1).find((line) => line.depth <= lines[at].depth)?.item ?? null;
  }
  root = changeSiblings(root, id, (list, i) => list.splice(i, 1));
  const focus = previous ?? next;
  return focus
    ? { root, focus: focus.id, caret: previous ? previous.text.length : 0 }
    : { root, focus: null, caret: null };
}

/**
 * Backspace at the start of a line: its text joins the line above, its children take its place.
 * An empty line without children is just deleted.
 */
export function mergeWithPrevious(root: Outline, id: string): OutlineEdit {
  const lines = visible(root);
  const at = indexOf(lines, id);
  if (at < 0) {
    return { root, focus: null, caret: null };
  }
  const item = lines[at].item;
  if (item.text.length === 0 && item.children.length === 0) {
    return remove(root, id);
  }
  const previous = at > 0 ? lines[at - 1].item : null;
  if (!previous) {
    return { root, focus: id, caret: 0 };
  }

  root = changeSiblings(root, id, (list, i) => list.splice(i, 1, ...item.children));
  root = change(root, previous.id, (p) => ({ ...p, text: p.text + item.text }));
  return { root, focus: previous.id, caret: previous.text.length };
}

/** Tab: the line becomes the last child of the line above it on the same level. */
export function indent(root: Outline, id: string): OutlineEdit {
  const found = locate(root, id);
  if (!found || found.index === 0) {
    return { root, focus: id, caret: null };
  }
  root = changeSiblings(root, id, (list, i) => {
    const [item] = list.splice(i, 1);
    list[i - 1] = { ...list[i - 1], children: [...list[i - 1].children, item], collapsed: false };
  });
  return { root, focus: id, caret: null };
}

/**
 * Shift+Tab: the line moves below its parent. The lines that followed it become its children,
 * so nothing changes order on screen.
 */
export function outdent(root: Outline, id: string): OutlineEdit {
  const found = locate(root, id);
  if (!found || !found.parent) {
    return { root, focus: id, caret: null };
  }
  const { siblings, index, parent } = found;
  const following = siblings.slice(index + 1);
  const own = siblings[index];
  const moved: OutlineItem = {
    ...own,
    children: [...own.children, ...following],
    collapsed: !!own.collapsed && following.length === 0,
  };
  root = change(root, parent.id, (p) => ({ ...p, children: p.children.slice(0, index) }));
  root = changeSiblings(root, parent.id, (list, i) => list.splice(i + 1, 0, moved));
  return { root, focus: id, caret: null };
}

/** Alt+Shift+↑/↓: swaps the line with its neighbour on the same level. */
export function move(root: Outline, id: string, up: boolean): OutlineEdit {
  const found = locate(root, id);
  if (!found) {
    return { root, focus: id, caret: null };
  }
  const other = up ? found.index - 1 : found.index + 1;
  if (other < 0 || other >= found.siblings.length) {
    return { root, focus: id, caret: null };
  }
  root = changeSiblings(root, id, (list, i) => {
    [list[i], list[other]] = [list[other], list[i]];
  });
  return { root, focus: id, caret: null };
}

/**
 * Drag and drop: the line and everything below it move next to `target`, or become its first
 * child. Dropping a line onto itself or its own children does nothing.
 */
export function moveTo(root: Outline, id: string, target: string, place: DropPlace): OutlineEdit {
  const item = find(root, id);
  if (id === target || !item || !find(root, target) || find(item.children, target)) {
    return { root, focus: id, caret: null };
  }
  root = changeSiblings(root, id, (list, i) => list.splice(i, 1));
  switch (place) {
    case 'before':
      root = changeSiblings(root, target, (list, i) => list.splice(i, 0, item));
      break;
    case 'after':
      root = changeSiblings(root, target, (list, i) => list.splice(i + 1, 0, item));
      break;
    case 'firstChild':
      root = change(root, target, (t) => ({ ...t, children: [item, ...t.children], collapsed: false }));
      break;
  }
  return { root, focus: id, caret: null };
}

/** The line itself or one of the lines below it, at any depth. */
export function contains(item: OutlineItem, id: string): boolean {
  return item.id === id || item.children.some((child) => contains(child, id));
}

/** What a collapsed line hides, in one line: "Bus ab Brig 7:12 · Hütte reservieren". Null when there is nothing. */
export function collapsedSummary(item: OutlineItem): string | null {
  const parts = item.children.map((child) => firstLine(child.text)).filter((text) => text.length > 0);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function firstLine(text: string): string {
  const trimmed = text.trim();
  const end = trimmed.search(/[\r\n]/);
  return end < 0 ? trimmed : trimmed.slice(0, end).trimEnd();
}

export interface LinkSegment {
  text: string;
  isLink: boolean;
}

const TRAILING_PUNCTUATION = '.,;:!?\'"';

/** Splits a line into text and URLs so the URLs can be made clickable. */
export function splitLinks(text: string): LinkSegment[] {
  const segments: LinkSegment[] = [];
  let at = 0;
  for (const match of text.matchAll(/https?:\/\/\S+/gi)) {
    const index = match.index ?? 0;
    const url = trimUrlEnd(match[0]);
    if (index > at) {
      segments.push({ text: text.slice(at, index), isLink: false });
    }
    segments.push({ text: url, isLink: true });
    at = index + url.length;
  }
  if (at < text.length) {
    segments.push({ text: text.slice(at), isLink: false });
  }
  return segments;
}

/** "(see https://x.ch/a)." ends the URL before ")." — but keeps a ")" that closes a "(" inside it. */
function trimUrlEnd(url: string): string {
  while (url.length > 0) {
    const last = url[url.length - 1];
    const count = (c: string) => url.split(c).length - 1;
    const unbalanced = last === ')' && count('(') < count(')');
    if (!TRAILING_PUNCTUATION.includes(last) && !unbalanced) {
      break;
    }
    url = url.slice(0, -1);
  }
  return url;
}

const LIST_MARKER = /^(?:[-*•]\s+|\d+[.)]\s+)?(?:\[[ xX]?\]\s*)?/;

/** Multi-line pasted text becomes one line each, list markers dropped. */
export function pastedLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim().replace(LIST_MARKER, ''))
    .filter((line) => line.length > 0);
}

/**
 * A clean copy of a stored outline (only known fields, `children` always set),
 * or null when it is malformed or over the limits. Mirrors `normalizeResearch` in map-backend.
 */
export function normalizeResearch(value: unknown): ResearchItem[] | null {
  let items = 0;
  let chars = 0;
  const ids = new Set<string>();

  const walk = (list: unknown, depth: number): ResearchItem[] | null => {
    if (!Array.isArray(list) || depth > RESEARCH_MAX_DEPTH) {
      return null;
    }
    const result: ResearchItem[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') {
        return null;
      }
      const raw = entry as Record<string, unknown>;
      if (typeof raw['id'] !== 'string' || raw['id'] === '' || ids.has(raw['id'])) {
        return null;
      }
      if (typeof raw['text'] !== 'string') {
        return null;
      }
      ids.add(raw['id']);
      items++;
      chars += raw['text'].length;
      if (items > RESEARCH_MAX_ITEMS || chars > RESEARCH_MAX_CHARS) {
        return null;
      }
      const children = walk(raw['children'] ?? [], depth + 1);
      if (!children) {
        return null;
      }
      const item: ResearchItem = { id: raw['id'], text: raw['text'], children };
      if (raw['collapsed'] === true) {
        item.collapsed = true;
      }
      result.push(item);
    }
    return result;
  };

  return walk(value, 1);
}

/**
 * The whole outline as plain text for the clipboard: "- " bullets, two spaces per level,
 * folded lines included, empty lines left out. Line breaks within a note stay under its bullet.
 */
export function outlineText(root: Outline): string {
  const lines: string[] = [];
  const walk = (items: Outline, depth: number): void => {
    for (const item of items) {
      const text = item.text.trim();
      if (text) {
        const indent = '  '.repeat(depth);
        const [first, ...rest] = text.split(/\r?\n/);
        lines.push(`${indent}- ${first}`, ...rest.map((line) => `${indent}  ${line}`));
      }
      walk(item.children, text ? depth + 1 : depth);
    }
  };
  walk(root, 0);
  return lines.join('\n');
}

/** Lines with any text, at any depth. */
export function countLines(items: Outline): number {
  return items.reduce(
    (sum, item) => sum + (item.text.trim() ? 1 : 0) + countLines(item.children),
    0,
  );
}

/** Total characters over all lines, for the limit check before saving. */
export function outlineChars(root: Outline): number {
  return all(root).reduce((sum, item) => sum + item.text.length, 0);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function indexOf(lines: VisibleLine[], id: string): number {
  return lines.findIndex((line) => line.item.id === id);
}

interface Located {
  siblings: Outline;
  index: number;
  parent: OutlineItem | null;
}

/** The list that holds the line, its index there, and its parent (null at the top level). */
function locate(items: Outline, id: string, parent: OutlineItem | null = null): Located | null {
  for (let i = 0; i < items.length; i++) {
    if (items[i].id === id) {
      return { siblings: items, index: i, parent };
    }
    const found = locate(items[i].children, id, items[i]);
    if (found) {
      return found;
    }
  }
  return null;
}

/** Rebuilds the path down to the list that holds the line, letting `edit` change that list. */
function changeSiblings(
  items: Outline,
  id: string,
  edit: (list: OutlineItem[], index: number) => void,
): Outline {
  for (let i = 0; i < items.length; i++) {
    if (items[i].id === id) {
      const list = [...items];
      edit(list, i);
      return list;
    }
    const children = changeSiblings(items[i].children, id, edit);
    if (children !== items[i].children) {
      const list = [...items];
      list[i] = { ...items[i], children: children as OutlineItem[] };
      return list;
    }
  }
  return items;
}
