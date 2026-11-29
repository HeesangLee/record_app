// node --test web/test  (문서 안 찾기·바꾸기 글자 처리)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRegex, findAll, expandReplacement, preserveCase } from '../src/findcore.js';

const hits = (text, q, o) => findAll(text, buildRegex(q, o).re).map((x) => text.slice(x.from, x.to));

test('대소문자 구분·안 함', () => {
  assert.deepEqual(hits('ProjA proja PROJA', 'proja'), ['ProjA', 'proja', 'PROJA']);
  assert.deepEqual(hits('ProjA proja PROJA', 'proja', { caseSensitive: true }), ['proja']);
});

test('정규식이 아니면 특수 문자도 글자 그대로', () => {
  assert.deepEqual(hits('a.b axb (1+1)', 'a.b'), ['a.b']);
  assert.deepEqual(hits('a.b axb (1+1)', '(1+1)'), ['(1+1)']);
});

test('단어 단위 (한글 포함)', () => {
  assert.deepEqual(hits('회의 회의록 정기회의', '회의', { wholeWord: true }), ['회의']);
  assert.deepEqual(hits('cat concat cat_1 cat.', 'cat', { wholeWord: true }), ['cat', 'cat']);
});

test('정규식·그룹·오류·빈 일치', () => {
  assert.deepEqual(hits('2026-11-29 / 2026-12-01', '\\d{4}-(\\d{2})-\\d{2}', { regex: true }), ['2026-11-29', '2026-12-01']);
  assert.match(buildRegex('(', { regex: true }).error, /정규식 오류/);
  assert.deepEqual(hits('abc', 'x*', { regex: true }), []);
  assert.deepEqual(hits('첫 줄\n둘째 줄', '^둘', { regex: true }), ['둘']); // 줄마다 ^
});

test('바꿀 말: $1 · $<이름> · $& · $$ · \\n', () => {
  const text = '2026-11-29';
  const [m] = findAll(text, buildRegex('(?<y>\\d{4})-(\\d{2})-(\\d{2})', { regex: true }).re);
  assert.equal(expandReplacement(m, '$3/$2/$<y>', true), '29/11/2026');
  assert.equal(expandReplacement(m, '[$&] $$5', true), '[2026-11-29] $5');
  assert.equal(expandReplacement(m, 'a\\nb', true), 'a\nb');
  assert.equal(expandReplacement(m, '$1', false), '$1'); // 정규식이 아니면 그대로
  assert.equal(expandReplacement(m, '$9', true), '$9'); // 없는 그룹은 글자 그대로
});

test('대소문자 보존', () => {
  assert.equal(preserveCase('PROJA', 'projb'), 'PROJB');
  assert.equal(preserveCase('Proja', 'projb'), 'Projb');
  assert.equal(preserveCase('proja', 'ProjB'), 'ProjB');
});
