import test from 'node:test';
import assert from 'node:assert/strict';
import { needsRoom, PANE, panePct } from '../src/panemath.js';

test('끌어서 바꾼 폭은 두 칸이 너무 좁아지지 않게 멈춘다', () => {
  assert.equal(panePct(600, 1200, 1500), 40);
  assert.equal(panePct(1190, 1200, 1500), 56);   // 편집 칸 360 은 남긴다
  assert.equal(panePct(10, 1200, 1500), PANE.min); // 280px = 18.7% → 최소 20%
});

test('목록을 잠깐 숨길지', () => {
  assert.equal(needsRoom(187, 484, 1211), true);
  assert.equal(needsRoom(620, 760, 1920), false);
  assert.equal(needsRoom(300, 300, 900), false); // 좁은 창은 위아래로 쌓이므로 상관없음
});
