import test from 'node:test';
import assert from 'node:assert/strict';
import { splitAlt, joinAlt, toPx } from '../src/imgsize.js';

test('그림 설명 뒤 폭 읽기', () => {
  assert.deepEqual(splitAlt('배치도|400'), { alt: '배치도', width: 400, height: null });
  assert.deepEqual(splitAlt('|400'), { alt: '', width: 400, height: null });
  assert.deepEqual(splitAlt('a|b|400x300'), { alt: 'a|b', width: 400, height: 300 });
  for (const s of ['', '배치도', 'a|b', 'a|0', '400', 'a|400px', 'a|12345']) assert.deepEqual(splitAlt(s), { alt: s, width: null, height: null });
});

test('읽고 다시 쓰면 그대로', () => {
  for (const s of ['', '배치도', '배치도|400', '|400', 'a|b|400x300', 'a|0400']) {
    const { alt, width, height } = splitAlt(s);
    assert.equal(joinAlt(alt, width, height), s);
  }
});

test('HTML 폭 값', () => {
  assert.equal(toPx('400'), 400);
  assert.equal(toPx('399.6px'), 399);
  for (const v of [null, '', '50%', 'auto', '0', '3']) assert.equal(toPx(v), null);
});
