import { describe, expect, it } from 'vitest';
import {
  articleCountState,
  articleReadMinutes,
  articleStats,
  countArticleChars,
  countArticleWords,
} from './article.utils';

describe('article.utils', () => {
  it('counts characters by code point', () => {
    expect(countArticleChars('')).toBe(0);
    expect(countArticleChars('Gipfel')).toBe(6);
    expect(countArticleChars('⛰️ok')).toBe(4);
  });

  it('counts words across whitespace and newlines', () => {
    expect(countArticleWords('')).toBe(0);
    expect(countArticleWords('   \n ')).toBe(0);
    expect(countArticleWords('Von der Fiescheralp\n\nzum  Bettmerhorn.')).toBe(5);
  });

  it('estimates reading time with a one-minute floor', () => {
    expect(articleReadMinutes(0)).toBe(0);
    expect(articleReadMinutes(20)).toBe(1);
    expect(articleReadMinutes(800)).toBe(4);
  });

  it('warns at 90 % of the target and flags overflow', () => {
    expect(articleCountState(4499, 5000)).toBe('ok');
    expect(articleCountState(4500, 5000)).toBe('warn');
    expect(articleCountState(5000, 5000)).toBe('warn');
    expect(articleCountState(5001, 5000)).toBe('over');
  });

  it('combines everything in articleStats', () => {
    expect(articleStats('Ein kurzer Text')).toEqual({
      chars: 15,
      words: 3,
      readMinutes: 1,
      state: 'ok',
    });
  });
});
