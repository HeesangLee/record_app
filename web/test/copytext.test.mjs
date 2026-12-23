import test from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { TaskList, TaskItem } from '@tiptap/extension-list';
import { TableKit } from '@tiptap/extension-table';
import { copyText } from '../src/copytext.js';

const S = getSchema([StarterKit, TaskList, TaskItem.configure({ nested: true }), TableKit]);
const t = (s) => ({ type: 'text', text: s });
const p = (s) => ({ type: 'paragraph', content: s ? [t(s)] : [] });
const li = (s, ...kids) => ({ type: 'listItem', content: [p(s), ...kids] });
const ul = (...i) => ({ type: 'bulletList', content: i });
const ol = (start, ...i) => ({ type: 'orderedList', attrs: { start }, content: i });
const mk = (...content) => S.nodeFromJSON({ type: 'doc', content });
const all = (d) => copyText(d, 0, d.content.size);
/** 글자 a 앞부터 글자 b 뒤까지 고른 것 */
const pick = (d, a, b) => {
  let from, to;
  d.descendants((n, pos) => { if (n.isText) { const i = n.text.indexOf(a), j = n.text.indexOf(b); if (i >= 0) from ??= pos + i; if (j >= 0) to = pos + j + b.length; } });
  return copyText(d, from, to);
};

test('문단 사이에 빈 줄이 생기지 않고, 일부러 넣은 빈 줄은 남음', () => {
  const d = mk({ type: 'heading', attrs: { level: 2 }, content: [t('제목')] }, p('가'), p('나'), p(''), p('다'),
    { type: 'paragraph', content: [t('라'), { type: 'hardBreak' }, t('마')] });
  assert.equal(all(d), '제목\n가\n나\n\n다\n라\n마');
  assert.equal(pick(d, '나', '다'), '나\n\n다');
});

test('목록 표시·번호·할 일·들여쓰기', () => {
  const task = (s, checked) => ({ type: 'taskItem', attrs: { checked }, content: [p(s)] });
  const d = mk(p('앞'), ul(li('가', ul(li('나'), li('다'))), li('')), ol(9, li('라'), li('마', ul(li('바')))), { type: 'taskList', content: [task('사', false), task('아', true)] });
  assert.equal(all(d), '앞\n- 가\n  - 나\n  - 다\n- \n9. 라\n10. 마\n    - 바\n- [ ] 사\n- [x] 아');
});

test('목록의 일부만 고름', () => {
  const d = mk(ul(li('가나다', ul(li('라마'), li('바사'))), li('아자')));
  assert.equal(pick(d, '나', '나'), '나'); // 한 항목 안: 글자만
  assert.equal(pick(d, '가', '다'), '가나다');
  assert.equal(pick(d, '나', '마'), '나다\n  - 라마'); // 항목 중간부터: 첫 줄은 표시 없이
  assert.equal(pick(d, '라', '사'), '- 라마\n- 바사'); // 안쪽 목록만: 왼쪽으로
  assert.equal(pick(d, '라', '자'), '  - 라마\n  - 바사\n- 아자');
  const two = mk(ul(li('가'), li('나')));
  assert.equal(copyText(two, 3, 8), '- 가\n'); // 다음 항목 맨 앞에서 끝남
});

test('코드 들여쓰기는 그대로, 인용·표·구분선', () => {
  const cell = (s, type = 'tableCell') => ({ type, content: [p(s)] });
  const d = mk({ type: 'codeBlock', content: [t('  if x:\n\n    y')] }, { type: 'blockquote', content: [p('인용'), p('둘째')] },
    { type: 'horizontalRule' }, { type: 'table', content: [{ type: 'tableRow', content: [cell('품목', 'tableHeader'), cell('수량', 'tableHeader')] }, { type: 'tableRow', content: [cell('볼트'), cell('3')] }] });
  assert.equal(all(d), '  if x:\n\n    y\n인용\n둘째\n---\n품목\t수량\n볼트\t3');
});
