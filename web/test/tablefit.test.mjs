import test from 'node:test';
import assert from 'node:assert/strict';
import { textUnits, fitClass, noColwidth } from '../src/tablefit.js';

test('글자 너비: 한글은 2, 영문·숫자는 1', () => {
  assert.equal(textUnits('가나ab1'), 7);
  assert.equal(textUnits(''), 0);
});

test('긴 칸만 최소 너비를 넓힌다', () => {
  assert.equal(fitClass('비고'), '');
  assert.equal(fitClass('2026-12-23'), '');
  assert.equal(fitClass('배관 규격이 도면과 다름'), '');
  assert.equal(fitClass('배관 규격이 도면과 달라 재발주'), 'cell-mid');
  assert.equal(fitClass('가'.repeat(30)), 'cell-long');
});

test('붙여넣은 표의 열 너비는 읽지 않는다', () => {
  assert.equal(noColwidth.parseHTML(), null);
});
