import { describe, expect, it } from 'vitest';
import { spreadOut } from './hut-declutter';

describe('spreadOut', () => {
  it('hides candidates near a blocker', () => {
    expect(spreadOut([{ x: 100, y: 100 }], [{ x: 130, y: 130 }, { x: 160, y: 100 }], 50)).toEqual([false, true]);
    expect(spreadOut([{ x: 100, y: 100 }], [{ x: 151, y: 100 }], 50)).toEqual([true]);
  });

  it('keeps the first of two crowded candidates', () => {
    expect(spreadOut([], [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 200, y: 0 }], 50)).toEqual([true, false, true]);
  });

  it('checks neighbouring grid cells', () => {
    expect(spreadOut([{ x: 49, y: 49 }], [{ x: 51, y: 51 }, { x: -1, y: 49 }], 50)).toEqual([false, false]);
  });
});
