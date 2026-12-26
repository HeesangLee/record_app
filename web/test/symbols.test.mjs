import test from 'node:test';
import assert from 'node:assert/strict';
import { SYMBOLS, autoSymbol, findSymbols, pushRecent } from '../src/symbols.js';

// 한 글자씩 치는 것처럼 (편집기의 입력 규칙과 같은 방식)
const type = (s, start = '') => [...s].reduce((t, c) => {
  const m = autoSymbol(t + c);
  return m ? t.concat(c).slice(0, m.index) + m.to : t + c;
}, start);

test('화살표와 비교 기호로 바뀐다', () => {
  for (const [a, b] of [['->', '→'], ['-->', '→'], ['=>', '⇒'], ['==>', '⇒'], ['<--', '←'], ['<->', '↔'], ['<-->', '↔'],
    ['<=', '≤'], ['<=>', '⇔'], ['>=', '≥'], ['!=', '≠'], ['+-', '±']]) {
    assert.equal(type(a), b, a);
    assert.equal(type(`검토 ${a} 승인`), `검토 ${b} 승인`, a);
  }
});

test('바꾸지 않는 것', () => {
  for (const s of ['x<-5', '---', '--force', '...', '(c)', '1/2', '=====', '--->', '<!-- 메모 -->', '`a->b`', 'https://a.example/?x=>1', '> 인용', '- 목록', '==강조==']) assert.equal(type(s), s);
  assert.equal(type('`a` -> b'), '`a` → b'); // 닫힌 코드 뒤는 바꿈
});

test('기호 찾기', () => {
  const f = (q) => findSymbols(q, [], (t, w) => t.includes(w)).map((x) => x.ch);
  assert.equal(new Set(SYMBOLS.map((x) => x.ch)).size, SYMBOLS.length); // 겹치는 기호 없음
  assert.ok(f('화살표').length >= 16);
  assert.ok(f('도씨').includes('℃'));
  assert.deepEqual(f('m2'), ['㎡']);
  assert.deepEqual(f('-->'), ['→']);
  assert.deepEqual(f('없는이름'), []);
  assert.deepEqual(findSymbols('', ['※', '없음'], null).slice(0, 2).map((x) => [x.ch, x.group]), [['※', '최근에 쓴 기호'], ['→', '화살표']]);
  assert.deepEqual(pushRecent(['→', '※'], '※'), ['※', '→']);
});
