import test from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { TaskList, TaskItem } from '@tiptap/extension-list';
import { docTodos } from '../src/doctodos.js';

const S = getSchema([StarterKit, TaskList, TaskItem.configure({ nested: true })]);
const p = (s) => ({ type: 'paragraph', content: s ? [{ type: 'text', text: s }] : [] });
const task = (checked, s, ...kids) => ({ type: 'taskItem', attrs: { checked }, content: [p(s), ...kids] });
const fields = (s) => ({ base: s.replace(/[⏫📅✅].*$/u, '').trim(), due: /📅 (\S+)/u.exec(s)?.[1] || '' });
const list = (...items) => ({ type: 'taskList', content: items });

test('문서의 할 일: 기호를 뗀 글·마감일·단계, 빈 할 일은 뺌', () => {
  const doc = S.nodeFromJSON({ type: 'doc', content: [p('글'), list(task(false, '견적 회신 ⏫ 📅 2026-12-30', list(task(true, '도면 확인 ✅ 2026-12-20'))), task(false, ''))] });
  const r = docTodos(doc, fields);
  assert.deepEqual(r.map((t) => [t.base, t.checked, t.depth, t.due]), [['견적 회신', false, 0, '2026-12-30'], ['도면 확인', true, 1, '']]);
  for (const t of r) assert.equal(doc.nodeAt(t.pos).firstChild.textContent, t.text);
});
