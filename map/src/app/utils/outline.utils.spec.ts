import { describe, expect, it } from 'vitest';
import {
  Outline,
  OutlineItem,
  all,
  change,
  collapsedSummary,
  find,
  indent,
  insertAfter,
  mergeWithPrevious,
  move,
  moveTo,
  newItem,
  normalizeResearch,
  outdent,
  outlineText,
  pastedLines,
  remove,
  split,
  splitLinks,
  visible,
} from './outline.utils';

/** Two spaces per level, one line per item. */
function parse(outline: string): OutlineItem[] {
  const root: OutlineItem[] = [];
  const stack: OutlineItem[][] = [root];
  for (const line of outline.split('\n').filter((l) => l.length > 0)) {
    const depth = (line.length - line.trimStart().length) / 2;
    const item = newItem(line.trim());
    stack[depth].push(item);
    stack.length = depth + 1;
    stack.push(item.children);
  }
  return root;
}

function render(root: Outline): string {
  return all(root)
    .map((item) => ' '.repeat(2 * depthOf(root, item.id)) + item.text)
    .join('\n');
}

function depthOf(items: Outline, id: string, depth = 0): number {
  for (const item of items) {
    if (item.id === id) {
      return depth;
    }
    const d = depthOf(item.children, id, depth + 1);
    if (d >= 0) {
      return d;
    }
  }
  return -1;
}

function id(root: Outline, text: string): string {
  const matches = all(root).filter((item) => item.text === text);
  expect(matches).toHaveLength(1);
  return matches[0].id;
}

function text(root: Outline, lineId: string | null): string {
  return find(root, lineId!)!.text;
}

describe('outline.utils', () => {
  describe('split (Enter)', () => {
    it('moves the rest of the line to a new line below', () => {
      const root = parse('ab\nc');
      const edit = split(root, id(root, 'ab'), 1);
      expect(render(edit.root)).toBe('a\nb\nc');
      expect(text(edit.root, edit.focus)).toBe('b');
      expect(edit.caret).toBe(0);
    });

    it('adds a first child at the end of a line with open children', () => {
      const root = parse('a\n  b');
      expect(render(split(root, id(root, 'a'), 1).root)).toBe('a\n  \n  b');
    });

    it('adds a sibling after the children of a collapsed line', () => {
      let root: Outline = parse('a\n  b');
      root = change(root, id(root, 'a'), (a) => ({ ...a, collapsed: true }));
      expect(render(split(root, id(root, 'a'), 1).root)).toBe('a\n  b\n');
    });

    it('adds an empty line above at the start and stays on the line', () => {
      const root = parse('a');
      const edit = split(root, id(root, 'a'), 0);
      expect(render(edit.root)).toBe('\na');
      expect(text(edit.root, edit.focus)).toBe('a');
    });
  });

  describe('indent (Tab)', () => {
    it('makes the line the last child of the one above', () => {
      const root = parse('a\n  x\nb');
      expect(render(indent(root, id(root, 'b')).root)).toBe('a\n  x\n  b');
    });

    it('opens a collapsed line it moves into', () => {
      let root: Outline = parse('a\n  x\nb');
      root = change(root, id(root, 'a'), (a) => ({ ...a, collapsed: true }));
      const edit = indent(root, id(root, 'b'));
      expect(find(edit.root, id(root, 'a'))!.collapsed).toBe(false);
    });

    it('does nothing on a first child', () => {
      const root = parse('a\n  b');
      expect(indent(root, id(root, 'b')).root).toBe(root);
    });
  });

  describe('outdent (Shift+Tab)', () => {
    it('moves below the parent and adopts the following lines', () => {
      const root = parse('a\n  b\n  c\n  d\ne');
      expect(render(outdent(root, id(root, 'c')).root)).toBe('a\n  b\nc\n  d\ne');
    });

    it('does nothing at the top level', () => {
      const root = parse('a');
      expect(outdent(root, id(root, 'a')).root).toBe(root);
    });
  });

  describe('mergeWithPrevious (Backspace)', () => {
    it('joins the line above and lifts the children', () => {
      const root = parse('a\nb\n  c');
      const edit = mergeWithPrevious(root, id(root, 'b'));
      expect(render(edit.root)).toBe('ab\nc');
      expect(text(edit.root, edit.focus)).toBe('ab');
      expect(edit.caret).toBe(1);
    });

    it('joins the parent from a first child and keeps the order', () => {
      const root = parse('a\n  b\n    c\n  d');
      expect(render(mergeWithPrevious(root, id(root, 'b')).root)).toBe('ab\n  c\n  d');
    });

    it('joins the line shown above even when it is deeper', () => {
      const root = parse('a\n  x\nb');
      expect(render(mergeWithPrevious(root, id(root, 'b')).root)).toBe('a\n  xb');
    });

    it('deletes an empty line and moves to the end of the line above', () => {
      const root = [newItem('abc'), newItem()];
      const edit = mergeWithPrevious(root, root[1].id);
      expect(render(edit.root)).toBe('abc');
      expect(edit.caret).toBe(3);
    });

    it('does nothing on the first line', () => {
      const root = parse('a\nb');
      expect(mergeWithPrevious(root, id(root, 'a')).root).toBe(root);
    });
  });

  describe('remove', () => {
    it('removes the subtree and focuses the line above', () => {
      const root = parse('a\nb\n  c\nd');
      const edit = remove(root, id(root, 'b'));
      expect(render(edit.root)).toBe('a\nd');
      expect(text(edit.root, edit.focus)).toBe('a');
    });

    it('focuses the next line after the subtree when removing the first line', () => {
      const root = parse('a\n  b\nc');
      const edit = remove(root, id(root, 'a'));
      expect(text(edit.root, edit.focus)).toBe('c');
      expect(edit.caret).toBe(0);
    });
  });

  describe('insertAfter', () => {
    it('inserts below the line and focuses the end of the last new line', () => {
      const root = parse('a\nb');
      const edit = insertAfter(root, id(root, 'a'), [newItem('x'), newItem('yz')]);
      expect(render(edit.root)).toBe('a\nx\nyz\nb');
      expect(text(edit.root, edit.focus)).toBe('yz');
      expect(edit.caret).toBe(2);
    });

    it('appends at the end without a line', () => {
      const root = parse('a');
      expect(render(insertAfter(root, null, [newItem('b')]).root)).toBe('a\nb');
    });
  });

  describe('move (Alt+Shift+↑/↓)', () => {
    it('swaps with the neighbour on the same level only', () => {
      const root = parse('a\n  x\nb');
      expect(render(move(root, id(root, 'b'), true).root)).toBe('b\na\n  x');
      expect(move(root, id(root, 'x'), true).root).toBe(root);
    });
  });

  describe('moveTo (drag and drop)', () => {
    it.each([
      ['before', 'b\n  x\n  a\n  y'],
      ['after', 'b\n  x\n  y\n  a'],
      ['firstChild', 'b\n  x\n  y\n    a'],
    ] as const)('takes the line to the target (%s)', (place, expected) => {
      const root = parse('a\nb\n  x\n  y');
      expect(render(moveTo(root, id(root, 'a'), id(root, 'y'), place).root)).toBe(expected);
    });

    it('takes the children along', () => {
      const root = parse('a\n  c\nb');
      expect(render(moveTo(root, id(root, 'a'), id(root, 'b'), 'after').root)).toBe('b\na\n  c');
    });

    it('does nothing when dropped into its own children', () => {
      const root = parse('a\n  b');
      expect(moveTo(root, id(root, 'a'), id(root, 'b'), 'after').root).toBe(root);
      expect(moveTo(root, id(root, 'a'), id(root, 'a'), 'before').root).toBe(root);
    });
  });

  it('visible leaves out collapsed children', () => {
    let root: Outline = parse('a\n  b\nc');
    root = change(root, id(root, 'a'), (a) => ({ ...a, collapsed: true }));
    expect(visible(root).map((line) => line.item.text)).toEqual(['a', 'c']);
  });

  it('collapsedSummary lists the first line of each child', () => {
    const root = parse('a\n  Bus ab Brig 7:12\n  \n  Hütte reservieren');
    expect(collapsedSummary(root[0])).toBe('Bus ab Brig 7:12 · Hütte reservieren');
    expect(collapsedSummary(parse('a')[0])).toBeNull();
  });

  it('splitLinks finds URLs and trims trailing punctuation', () => {
    expect(splitLinks('see https://sac-cas.ch/huts.')).toEqual([
      { text: 'see ', isLink: false },
      { text: 'https://sac-cas.ch/huts', isLink: true },
      { text: '.', isLink: false },
    ]);
    expect(splitLinks('(https://de.wikipedia.org/wiki/Foo_(Berg))')).toEqual([
      { text: '(', isLink: false },
      { text: 'https://de.wikipedia.org/wiki/Foo_(Berg)', isLink: true },
      { text: ')', isLink: false },
    ]);
    expect(splitLinks('no links')).toEqual([{ text: 'no links', isLink: false }]);
  });

  it('pastedLines drops list markers and empty lines', () => {
    expect(pastedLines('- one\r\n\n* two\n3. three\n- [x] four\n  five  ')).toEqual([
      'one',
      'two',
      'three',
      'four',
      'five',
    ]);
  });

  describe('normalizeResearch', () => {
    it('fills missing children and drops unknown fields', () => {
      expect(normalizeResearch([{ id: 'a', text: 'x', extra: 1 }])).toEqual([
        { id: 'a', text: 'x', children: [] },
      ]);
    });

    it('keeps collapsed only when true', () => {
      expect(
        normalizeResearch([{ id: 'a', text: '', collapsed: true, children: [{ id: 'b', text: '', collapsed: false }] }]),
      ).toEqual([{ id: 'a', text: '', collapsed: true, children: [{ id: 'b', text: '', children: [] }] }]);
    });

    it('rejects malformed input and duplicate ids', () => {
      expect(normalizeResearch('nope')).toBeNull();
      expect(normalizeResearch([{ id: 'a' }])).toBeNull();
      expect(normalizeResearch([{ id: 'a', text: '' }, { id: 'a', text: '' }])).toBeNull();
    });
  });

  describe('outlineText (copy)', () => {
    it('writes bullets indented by level, folded lines included', () => {
      const root = parse('Anreise\n  Bus ab Brig\n    7:12\nHütte');
      const folded = change(root, id(root, 'Anreise'), (it) => ({ ...it, collapsed: true }));
      expect(outlineText(folded)).toBe('- Anreise\n  - Bus ab Brig\n    - 7:12\n- Hütte');
    });

    it('leaves out empty lines and keeps line breaks under their bullet', () => {
      const root = parse('A\n  \nB');
      const withBreak = change(root, id(root, 'B'), (it) => ({ ...it, text: 'B\nmore' }));
      expect(outlineText(withBreak)).toBe('- A\n- B\n  more');
      expect(outlineText([])).toBe('');
    });
  });
});
