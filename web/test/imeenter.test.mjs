import { test } from 'node:test';
import assert from 'node:assert/strict';
import { imeEnter } from '../src/imeenter.js';

const setup = () => {
  const s = { n: 0 };
  s.ime = imeEnter(async () => { await new Promise((r) => setTimeout(r, 5)); s.n += 1; });
  s.enter = (composing) => { if (s.ime.key(composing)) s.n += 1; };
  return s;
};

test('맥: 조합 중 Enter 바로 뒤에 보통 Enter 가 또 와도 한 번만', async () => {
  const s = setup();
  s.enter(true);
  const done = s.ime.end();
  s.enter(false);
  await done;
  assert.equal(s.n, 1);
});

test('조합 중 Enter 만 오면 한 번, 조합만 끝나면 고르지 않음', async () => {
  const s = setup();
  await s.ime.end();
  assert.equal(s.n, 0);
  s.enter(true);
  await s.ime.end();
  await s.ime.end();
  assert.equal(s.n, 1);
});

test('보통 Enter 는 바로 한 번, 실패한 뒤에도 다시 고를 수 있음', async () => {
  const s = setup();
  s.enter(false);
  assert.equal(s.n, 1);
  const bad = imeEnter(async () => { throw new Error('x'); });
  bad.key(true);
  await assert.rejects(bad.end());
  assert.equal(bad.key(false), true);
});
