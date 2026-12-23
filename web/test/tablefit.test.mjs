import test from 'node:test';
import assert from 'node:assert/strict';
import { textUnits, fitClass, oneLineCols, noColwidth } from '../src/tablefit.js';

test('글자 너비: 한글은 2, 영문·숫자는 1', () => {
  assert.equal(textUnits('가나ab1'), 7);
  assert.equal(textUnits(''), 0);
});

test('긴 칸만 최소 너비를 넓힌다', () => {
  assert.equal(fitClass(10), '');
  assert.equal(fitClass(24), 'cell-mid');
  assert.equal(fitClass(60), 'cell-long');
});

test('짧은 열은 한 줄, 긴 열은 남은 너비', () => {
  assert.deepEqual(oneLineCols([26, 70]), [true, false]);
  assert.deepEqual(oneLineCols([16, 50, 13, 45]), [true, false, true, false]);
});

test('열이 많아 자리가 모자라면 짧은 것부터, 날짜는 늘 한 줄', () => {
  assert.deepEqual(oneLineCols([28, 28, 28]), [true, false, false]);
  assert.deepEqual(oneLineCols(Array(9).fill(10)), Array(9).fill(true));
  assert.deepEqual(oneLineCols([10, 20, 20, 20, 20, 20]), [true, false, false, false, false, false]);
});

test('붙여넣은 표의 열 너비는 읽지 않는다', () => {
  assert.equal(noColwidth.parseHTML(), null);
});
