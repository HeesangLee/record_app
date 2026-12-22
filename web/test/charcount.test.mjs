import test from 'node:test';
import assert from 'node:assert/strict';
import { countChars } from '../src/charcount.js';

test('공백 포함·제외, 줄바꿈은 세지 않음', () => {
  assert.deepEqual(countChars('가나 다라\n마  바\tA1.'), { all: 13, noSpace: 9 });
  assert.deepEqual(countChars(''), { all: 0, noSpace: 0 });
  assert.deepEqual(countChars(null), { all: 0, noSpace: 0 });
  assert.deepEqual(countChars(' \n　\u00a0'), { all: 3, noSpace: 0 }); // 전각 공백도 공백
});

test('이모지·풀어쓴 한글은 보이는 대로 한 글자', () => {
  assert.deepEqual(countChars('🗓️ 👨‍👩‍👧 끝'), { all: 5, noSpace: 3 });
  assert.deepEqual(countChars('한글'.normalize('NFD')), { all: 2, noSpace: 2 });
});
