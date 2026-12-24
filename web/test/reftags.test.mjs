import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultOn, inRange, tagChanges, undoChanges } from '../src/reftags.js';

const d = (id, depth, tags = [], x = {}) => ({ id, depth, tags, special: false, ai: false, ...x });
const items = [d('a', 0, ['ProjA']), d('b', 1), d('c', 1, [], { special: true }), d('e', 1, [], { ai: true }), d('f', 2), d('g', 3)];

test('범위와 기본 체크', () => {
  assert.deepEqual(inRange(items, 1).map((x) => x.id), ['a', 'b', 'c', 'e']);
  assert.deepEqual(items.filter(defaultOn).map((x) => x.id), ['a', 'b', 'f', 'g']);
  assert.ok(defaultOn(d('z', 0, [], { special: true }))); // 일지에서 열었으면 그 일지는 켠다
});

test('새로 붙을 것만 보내고, 범위 밖에서 체크한 것은 빠진다', () => {
  const picked = new Map([['c', true], ['b', false], ['g', true]]);
  assert.deepEqual(tagChanges(items, 2, picked, ['ProjA']), [{ id: 'c', add: ['ProjA'] }, { id: 'f', add: ['ProjA'] }]);
  assert.deepEqual(tagChanges(items, 1, new Map(), ['ProjA', 'A사']), [{ id: 'a', add: ['A사'] }, { id: 'b', add: ['ProjA', 'A사'] }]);
  assert.deepEqual(tagChanges(items, 2, new Map(), []), []);
});

test('되돌리기는 이번에 붙은 태그만', () => {
  assert.deepEqual(undoChanges([{ id: 'a', added: ['A사'] }, { id: 'b', added: [] }]), [{ id: 'a', remove: ['A사'] }]);
});
