import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyResearchOps, renderResearch, type ResearchOp } from './research-ops.js';
import type { ResearchItem } from './types.js';

const op = (fields: Partial<ResearchOp> & Pick<ResearchOp, 'op'>): ResearchOp => ({
  id: null,
  text: null,
  parentId: null,
  afterId: null,
  ref: null,
  ...fields,
});

const sample = (): ResearchItem[] => [
  { id: 'a', text: 'Huts', children: [{ id: 'a1', text: 'Hut 1', children: [] }] },
  { id: 'b', text: 'Transport', children: [] },
];

function ok(result: ReturnType<typeof applyResearchOps>): ResearchItem[] {
  assert.equal(result.ok, true, result.ok ? '' : result.error);
  return (result as { research: ResearchItem[] }).research;
}

test('add appends by default and places after a sibling or first', () => {
  const research = ok(
    applyResearchOps(sample(), [
      op({ op: 'add', text: 'Last', parentId: 'a' }),
      op({ op: 'add', text: 'First', parentId: 'a', afterId: 'start' }),
      op({ op: 'add', text: 'Between', afterId: 'a' }),
    ]),
  );
  assert.deepEqual(
    research[0].children.map((item) => item.text),
    ['First', 'Hut 1', 'Last'],
  );
  assert.deepEqual(
    research.map((item) => item.text),
    ['Huts', 'Between', 'Transport'],
  );
});

test('refs let later ops build a subtree', () => {
  const research = ok(
    applyResearchOps([], [
      op({ op: 'add', text: 'Weather', ref: 'w' }),
      op({ op: 'add', text: 'Föhn', parentId: 'w', ref: 'f' }),
      op({ op: 'add', text: 'Snow', parentId: 'w', afterId: 'f' }),
    ]),
  );
  assert.equal(research.length, 1);
  assert.deepEqual(
    research[0].children.map((item) => item.text),
    ['Föhn', 'Snow'],
  );
  assert.notEqual(research[0].id, 'w');
});

test('update, delete, move and fold', () => {
  const research = ok(
    applyResearchOps(sample(), [
      op({ op: 'update', id: 'a1', text: 'Hut one\nmultiline' }),
      op({ op: 'move', id: 'b', parentId: 'a', afterId: 'a1' }),
      op({ op: 'collapse', id: 'a' }),
      op({ op: 'delete', id: 'a1' }),
    ]),
  );
  assert.equal(research.length, 1);
  assert.equal(research[0].collapsed, true);
  assert.deepEqual(
    research[0].children.map((item) => item.id),
    ['b'],
  );
});

test('a failing op leaves the outline unchanged', () => {
  const before = sample();
  const result = applyResearchOps(before, [
    op({ op: 'delete', id: 'b' }),
    op({ op: 'update', id: 'missing', text: 'x' }),
  ]);
  assert.equal(result.ok, false);
  assert.match((result as { error: string }).error, /op 2/);
  assert.deepEqual(before, sample());
});

test('cannot move a line under itself', () => {
  const result = applyResearchOps(sample(), [op({ op: 'move', id: 'a', parentId: 'a1' })]);
  assert.equal(result.ok, false);
});

test('limits are enforced', () => {
  const ops = Array.from({ length: 3 }, () => op({ op: 'add', text: 'x'.repeat(20000) }));
  assert.equal(applyResearchOps([], ops).ok, false);
});

test('renderResearch shows ids and nesting', () => {
  assert.equal(renderResearch(sample()), '- [a] Huts\n  - [a1] Hut 1\n- [b] Transport');
  assert.equal(renderResearch([]), '(empty)');
});
