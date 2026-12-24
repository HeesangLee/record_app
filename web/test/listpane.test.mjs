import test from 'node:test';
import assert from 'node:assert/strict';
import { listState, shouldReveal } from '../src/listpane.js';

const st = (x = {}) => listState({ folder: 'all', q: '', tags: [], statuses: [], ...x });

test('숨긴 목록은 폴더를 바꾸거나 조건을 새로 걸 때 다시 보인다', () => {
  assert.equal(shouldReveal(null, st({ q: '가' })), false); // 앱을 처음 열 때
  assert.equal(shouldReveal(st(), st()), false);           // 저장 뒤 새로 읽기
  assert.equal(shouldReveal(st(), st({ folder: 'todo' })), true);
  assert.equal(shouldReveal(st(), st({ q: '회의' })), true);
  assert.equal(shouldReveal(st({ tags: ['ProjA'] }), st({ tags: ['ProjA', 'A사'] })), true);
  assert.equal(shouldReveal(st(), st({ statuses: ['진행'] })), true);
});

test('조건을 풀 때와 칸반·달력에서 거를 때는 숨긴 채로 둔다', () => {
  assert.equal(shouldReveal(st({ q: '회의' }), st()), false);
  assert.equal(shouldReveal(st({ tags: ['ProjA'] }), st()), false);
  assert.equal(shouldReveal(st(), st({ tags: ['ProjA'] }), true), false);
  assert.equal(shouldReveal(st(), st({ folder: 'inbox' }), true), true);
});
