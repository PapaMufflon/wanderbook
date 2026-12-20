import { describe, expect, it } from 'vitest';
import {
  countBookChars,
  counterState,
  entryStatus,
  moveItem,
  nextSelectionAfterRemove,
  plainTextFromMarkdown,
} from './book.utils';

describe('countBookChars', () => {
  it('counts text with spaces but without Markdown syntax', () => {
    expect(countBookChars('**fett** und _kursiv_')).toBe('fett und kursiv'.length);
    expect(countBookChars('# Titel')).toBe(5);
    expect(countBookChars('[Link](https://example.com) da')).toBe('Link da'.length);
    expect(countBookChars('a\\*b &amp; c')).toBe('a*b & c'.length);
  });

  it('does not count line breaks or blank lines', () => {
    expect(countBookChars('Hallo\n\nWelt')).toBe(9);
    expect(countBookChars('- eins\n- zwei')).toBe(8);
  });

  it('is zero for empty or blank text', () => {
    expect(countBookChars('')).toBe(0);
    expect(countBookChars('  \n ')).toBe(0);
  });

  it('counts an emoji once', () => {
    expect(countBookChars('Gipfel 🏔')).toBe(8);
  });

  it('drops images but keeps table cells', () => {
    expect(plainTextFromMarkdown('![Bild](a.jpg) Text')).toBe(' Text');
    expect(plainTextFromMarkdown('| a | b |\n|---|---|\n| 1 | 2 |')).toBe('a b\n1 2');
  });
});

describe('entryStatus', () => {
  it('derives empty and in progress from the text; done wins', () => {
    expect(entryStatus(undefined, false)).toBe('empty');
    expect(entryStatus('  ', false)).toBe('empty');
    expect(entryStatus('Text', false)).toBe('progress');
    expect(entryStatus('', true)).toBe('done');
    expect(entryStatus('Text', true)).toBe('done');
  });
});

describe('counterState', () => {
  it('is neutral below the target, good within 10 %, over above that', () => {
    expect(counterState(4000, 5000)).toBe('neutral');
    expect(counterState(4500, 5000)).toBe('good');
    expect(counterState(5500, 5000)).toBe('good');
    expect(counterState(5501, 5000)).toBe('over');
    expect(counterState(9999, undefined)).toBe('neutral');
  });
});

describe('nextSelectionAfterRemove', () => {
  it('picks the next entry, else the previous one, else nothing', () => {
    expect(nextSelectionAfterRemove(['a', 'b', 'c'], 'b')).toBe('c');
    expect(nextSelectionAfterRemove(['a', 'b', 'c'], 'c')).toBe('b');
    expect(nextSelectionAfterRemove(['a'], 'a')).toBeNull();
    expect(nextSelectionAfterRemove(['a'], 'x')).toBeNull();
  });
});

describe('moveItem', () => {
  it('moves an item to a new index', () => {
    expect(moveItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(moveItem(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(moveItem(['a', 'b', 'c'], 1, 9)).toEqual(['a', 'c', 'b']);
  });
});
