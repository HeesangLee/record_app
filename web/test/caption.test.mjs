import test from 'node:test';
import assert from 'node:assert/strict';
import { captionKind, captionSide } from '../src/caption.js';

test('캡션 글 알아보기', () => {
  for (const s of ['그림: 배치도', '그림:', '그림 1: 배치도', '그림 2-1 : a', '그림：전각']) assert.equal(captionKind(s), '그림');
  for (const s of ['표: 결과', '표 3.2: 결과']) assert.equal(captionKind(s), '표');
  for (const s of ['', null, '그림 배치도', '표지: 안', '발표: 3시', '그림자: a', '아래 표: a']) assert.equal(captionKind(s), null);
});

test('캡션 자리', () => {
  assert.equal(captionSide('그림', '그림', null), 'below');
  assert.equal(captionSide('그림', null, '그림'), 'above');
  assert.equal(captionSide('그림', '그림', '그림'), 'below');
  assert.equal(captionSide('표', '표', '표'), 'above');
  assert.equal(captionSide('표', '표', null), 'below');
  assert.equal(captionSide('표', '그림', null), null);
  assert.equal(captionSide(null, '그림', '표'), null);
});
