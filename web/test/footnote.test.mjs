import test from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { MarkdownManager } from '@tiptap/markdown';
import { mdTextExtensions, patchManager } from '../src/mdtext.js';
import { scanFootnotes, nextFootnoteId, defPlace } from '../src/footnote.js';

const extensions = [StarterKit, ...mdTextExtensions];
const manager = new MarkdownManager({ extensions });
patchManager(manager);
const schema = getSchema(extensions);
const read = (md) => schema.nodeFromJSON(manager.parse(md));
const round = (md) => manager.serialize(manager.parse(md));

test('각주 md 는 읽고 저장해도 그대로', () => {
  for (const s of ['문장[^1] 끝[^note].\n\n[^1]: 낱말\n\n[^note]: **굵은** 내용 [링크](a.md)', '가[^1][^2]\n\n[^1]: a\n[^2]: b',
    '- 목록[^1]\n\n[^1]: x', '# 제목[^1]\n\n[^1]: x\n이어진 줄', '`[^1]` 코드', '**굵게**[^1] 뒤', '문장[^1][링크](a.md)']) assert.equal(round(s), s);
});

test('번호는 본문에 나온 순서, 내용 줄 구분', () => {
  const s = scanFootnotes(read('가[^5] 나[^a] 다[^5] 라[^없음]: 글\n\n[^a]: 에이\n[^5]: 다섯 **굵게**\n\n[^안씀]: 남음'));
  assert.deepEqual(s.refs.map((r) => r.id), ['5', 'a', '5', '없음']);
  assert.deepEqual(s.defs.map((d) => [d.id, d.text]), [['a', '에이'], ['5', '다섯 굵게'], ['안씀', '남음']]);
  assert.deepEqual([...s.num], [['5', 1], ['a', 2]]);
  assert.equal(nextFootnoteId(s), '6');
  assert.equal(nextFootnoteId({ refs: [], defs: [] }), '1');
});

test('새 각주 내용은 번호 순서에 맞는 자리에', () => {
  const at = (md, id) => { const d = read(md); const p = defPlace(d, id); return p == null ? null : d.resolve(p).index(0); };
  assert.equal(at('가[^1]', '1'), null);
  assert.equal(at('가[^new] 나[^1]\n\n[^1]: a\n\n끝', 'new'), 1); // 첫 내용 위
  assert.equal(at('가[^1] 나[^new] 다[^2]\n\n[^1]: a\n\n[^2]: b', 'new'), 2);
  assert.equal(at('가[^1] 나[^new]\n\n[^1]: a\n\n끝', 'new'), 2);
  assert.deepEqual(scanFootnotes(read('가[^1][^2] 나[^3]')).refs.map((r) => r.joined), [false, true, false]);
});

test('각주 바로 뒤의 괄호는 링크가 되지 않게', () => {
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '가' }, { type: 'footnoteRef', attrs: { id: '1' } }, { type: 'text', text: '(참고) 글' }] }] };
  const md = manager.serialize(doc);
  assert.equal(md, '가[^1]\\(참고) 글');
  assert.equal(scanFootnotes(read(md)).refs.length, 1);
  assert.equal(round(md), md);
});
