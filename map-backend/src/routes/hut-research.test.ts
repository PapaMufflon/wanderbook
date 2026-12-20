import assert from 'node:assert/strict';
import { test } from 'node:test';
import { totalBeds } from './hut-research.js';

test('totalBeds keeps the total, or its absence, when no split is known', () => {
  assert.equal(totalBeds(40, null, null), 40);
  assert.equal(totalBeds(0, null, null), 0);
  assert.equal(totalBeds(null, null, null), null);
});

test('totalBeds is at least the sum when both split counts are known', () => {
  assert.equal(totalBeds(null, 30, 10), 40);
  assert.equal(totalBeds(0, 0, 0), 0);
  assert.equal(totalBeds(null, 0, 0), 0);
  assert.equal(totalBeds(50, 30, 10), 50);
  assert.equal(totalBeds(0, 30, 10), 40);
});

test('totalBeds does not make a total from one split count', () => {
  assert.equal(totalBeds(null, 30, null), null);
  assert.equal(totalBeds(null, null, 0), null);
  assert.equal(totalBeds(40, 30, null), 40);
  assert.equal(totalBeds(0, 12, null), 12);
});
