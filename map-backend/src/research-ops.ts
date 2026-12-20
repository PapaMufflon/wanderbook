import { randomUUID } from 'node:crypto';
import type { ResearchItem } from './types.js';
import { normalizeResearch } from './utils.js';

/**
 * One edit the research assistant makes to the outline. Flat on purpose (every field present,
 * unused ones null) so the tool schema works with strict tool use.
 *
 * - add: new line `text` under `parentId` (null = top level), after `afterId` (null = last; "start" = first).
 *   `ref` names the new line so later ops in the same call can address it (as id or parentId).
 * - update: replace the text of `id`.
 * - delete: remove `id` and everything under it.
 * - move: put `id` under `parentId`, after `afterId`.
 * - collapse / expand: fold or unfold `id`.
 */
export interface ResearchOp {
  op: 'add' | 'update' | 'delete' | 'move' | 'collapse' | 'expand';
  id: string | null;
  text: string | null;
  parentId: string | null;
  afterId: string | null;
  ref: string | null;
}

const OPS = new Set(['add', 'update', 'delete', 'move', 'collapse', 'expand']);

/** True when `value` has the shape of a ResearchOp (the model's tool input is not trusted). */
export function isResearchOp(value: unknown): value is ResearchOp {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const raw = value as Record<string, unknown>;
  const nullableString = (key: string) =>
    raw[key] === undefined || raw[key] === null || typeof raw[key] === 'string';
  return (
    typeof raw.op === 'string' &&
    OPS.has(raw.op) &&
    ['id', 'text', 'parentId', 'afterId', 'ref'].every(nullableString)
  );
}

type Result = { ok: true; research: ResearchItem[] } | { ok: false; error: string };

/**
 * Applies the ops in order. All or nothing: the first failing op aborts with an error naming it,
 * and the result must still pass the stored-outline limits.
 */
export function applyResearchOps(research: ResearchItem[], ops: ResearchOp[]): Result {
  let root = structuredClone(research);
  const refs = new Map<string, string>();
  const resolve = (id: string | null | undefined): string | null =>
    id == null ? null : (refs.get(id) ?? id);

  for (const [index, op] of ops.entries()) {
    const fail = (message: string): Result => ({
      ok: false,
      error: `op ${index + 1} (${op.op}): ${message}. No changes were made.`,
    });
    const id = resolve(op.id);
    const parentId = resolve(op.parentId);
    const afterId = resolve(op.afterId);

    switch (op.op) {
      case 'add': {
        const text = cleanText(op.text);
        if (text === null) {
          return fail('text is required');
        }
        const item: ResearchItem = { id: randomUUID(), text, children: [] };
        const error = insert(root, item, parentId, afterId);
        if (error) {
          return fail(error);
        }
        if (op.ref) {
          refs.set(op.ref, item.id);
        }
        break;
      }
      case 'update': {
        const text = cleanText(op.text);
        const item = id ? findItem(root, id) : null;
        if (!item) {
          return fail(`no line with id ${op.id}`);
        }
        if (text === null) {
          return fail('text is required');
        }
        item.text = text;
        break;
      }
      case 'delete': {
        if (!id || !detach(root, id)) {
          return fail(`no line with id ${op.id}`);
        }
        break;
      }
      case 'move': {
        const item = id ? findItem(root, id) : null;
        if (!item) {
          return fail(`no line with id ${op.id}`);
        }
        if (parentId && (parentId === item.id || findItem(item.children, parentId))) {
          return fail('cannot move a line under itself');
        }
        if (afterId === item.id) {
          return fail('afterId cannot be the moved line');
        }
        const before = structuredClone(root);
        detach(root, item.id);
        const error = insert(root, item, parentId, afterId);
        if (error) {
          root = before;
          return fail(error);
        }
        break;
      }
      case 'collapse':
      case 'expand': {
        const item = id ? findItem(root, id) : null;
        if (!item) {
          return fail(`no line with id ${op.id}`);
        }
        if (op.op === 'collapse' && item.children.length > 0) {
          item.collapsed = true;
        } else {
          delete item.collapsed;
        }
        break;
      }
    }
  }

  const normalized = normalizeResearch(root);
  if (!normalized) {
    return { ok: false, error: 'The outline would exceed its size limits. No changes were made.' };
  }
  return { ok: true, research: normalized };
}

/** The outline as an indented list with ids, for the model to read. */
export function renderResearch(research: ResearchItem[]): string {
  if (research.length === 0) {
    return '(empty)';
  }
  const lines: string[] = [];
  const walk = (items: ResearchItem[], depth: number) => {
    for (const item of items) {
      const folded = item.collapsed ? ' (folded)' : '';
      lines.push(`${'  '.repeat(depth)}- [${item.id}]${folded} ${item.text}`);
      walk(item.children, depth + 1);
    }
  };
  walk(research, 0);
  return lines.join('\n');
}

function cleanText(text: string | null | undefined): string | null {
  if (typeof text !== 'string') {
    return null;
  }
  return text.replace(/\s*\r?\n\s*/g, ' ').trim();
}

function findItem(items: ResearchItem[], id: string): ResearchItem | null {
  for (const item of items) {
    if (item.id === id) {
      return item;
    }
    const inner = findItem(item.children, id);
    if (inner) {
      return inner;
    }
  }
  return null;
}

function detach(items: ResearchItem[], id: string): boolean {
  const index = items.findIndex((item) => item.id === id);
  if (index >= 0) {
    items.splice(index, 1);
    return true;
  }
  return items.some((item) => detach(item.children, id));
}

function insert(
  root: ResearchItem[],
  item: ResearchItem,
  parentId: string | null,
  afterId: string | null,
): string | null {
  let siblings = root;
  if (parentId) {
    const parent = findItem(root, parentId);
    if (!parent) {
      return `no parent line with id ${parentId}`;
    }
    siblings = parent.children;
  }
  if (!afterId) {
    siblings.push(item);
    return null;
  }
  if (afterId === 'start') {
    siblings.unshift(item);
    return null;
  }
  const index = siblings.findIndex((sibling) => sibling.id === afterId);
  if (index < 0) {
    return `line ${afterId} is not a child of ${parentId ?? 'the top level'}`;
  }
  siblings.splice(index + 1, 0, item);
  return null;
}
