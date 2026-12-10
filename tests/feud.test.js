// Family Feud survey logic. Run all tests with:  node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moveItem, limitStatus } from '../projects/family-feud/feud-logic.js';

test('moveItem moves one question and leaves the rest in order', () => {
  const qs = ['a', 'b', 'c', 'd'];
  assert.deepEqual(moveItem(qs, 0, 1), ['b', 'a', 'c', 'd']); // arrow down
  assert.deepEqual(moveItem(qs, 2, 0), ['c', 'a', 'b', 'd']); // dragged to the top
  assert.deepEqual(moveItem(qs, 0, 3), ['b', 'c', 'd', 'a']); // dragged to the bottom
  assert.deepEqual(moveItem(qs, 0, -1), qs); // past the top: no change
  assert.deepEqual(moveItem(qs, 3, 4), qs); // past the bottom: no change
  assert.deepEqual(qs, ['a', 'b', 'c', 'd'], 'the original list was changed');
});

const questions = [{ id: 'q1' }, { id: 'q2' }];
const resp = (a) => ({ answers: a });

test('no limit: nothing is full, never closes', () => {
  assert.deepEqual(limitStatus(questions, [resp({ q1: 'x' })], 1, null), { full: [], reached: false });
});

test('limit per question: full questions listed, closes when every one is full', () => {
  const lim = { n: 2, per: 'question' };
  const some = [resp({ q1: 'a', q2: 'b' }), resp({ q1: 'c', q2: '  ' })];
  assert.deepEqual(limitStatus(questions, some, 2, lim), { full: ['q1'], reached: false }); // blank answers don't count
  const all = [...some, resp({ q2: 'd' })];
  assert.deepEqual(limitStatus(questions, all, 3, lim), { full: ['q1', 'q2'], reached: true });
  assert.equal(limitStatus([], [], 0, lim).reached, false); // no questions: never "all full"
});

test('limit on total responses counts every response', () => {
  const lim = { n: 3, per: 'total' };
  assert.equal(limitStatus(questions, [resp({})], 2, lim).reached, false);
  assert.equal(limitStatus(questions, [resp({})], 3, lim).reached, true);
});
