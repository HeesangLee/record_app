import test from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import { TaskList, TaskItem } from '@tiptap/extension-list';
import { TableKit } from '@tiptap/extension-table';
import { MarkdownManager } from '@tiptap/markdown';
import { EditorState } from '@tiptap/pm/state';
import { Memo, wholeLinks, arrange, newId, stamp, anchorsOf, filterAnchors, setAnchor } from '../src/memo.js';
import { mdTextExtensions, patchManager } from '../src/mdtext.js';

const exts = [StarterKit.configure({ link: false }), Link, TaskList, TaskItem.configure({ nested: true }), TableKit, ...mdTextExtensions, Memo];
const schema = getSchema(exts);
const md = new MarkdownManager({ extensions: exts });
patchManager(md);
const parse = (s) => schema.nodeFromJSON(md.parse(s));
const text = (doc, id) => (anchorsOf(doc).get(id) || []).map((r) => doc.textBetween(r.from, r.to, '|', '|'));
/** 본문에서 a 앞부터 b 뒤까지 메모를 단다 */
function put(doc, a, b, id) {
  let from, to;
  doc.descendants((n, pos) => { if (n.isText) { const i = n.text.indexOf(a), j = n.text.indexOf(b); if (i >= 0) from ??= pos + i; if (j >= 0) to = pos + j + b.length; } });
  return setAnchor(EditorState.create({ doc }).tr, [wholeLinks(doc, { from, to })], id, true).doc;
}
function round(src, a, b) {
  const doc = put(parse(src), a, b, 'm1');
  const out = md.serialize(doc.toJSON());
  const again = parse(out);
  assert.deepEqual(again.toJSON(), doc.toJSON(), out);
  const flat = (s) => s.replace(/<\/?span[^>]*>/g, '').replace(/\*\*\*\*/g, '').replace(/ {2,}\|/g, ' |').replace(/-{3,}/g, '---');
  assert.equal(flat(out), flat(md.serialize(parse(src).toJSON())), out);
  return out;
}

test('md 로 저장했다 다시 열어도 같은 글자에 표시', () => {
  assert.equal(round('가나 다라 마바', '다라', '다라'), '가나 <span data-memo="m1">다라</span> 마바');
  assert.equal(round('**굵게** 끝', '굵게', '굵게'), '<span data-memo="m1">**굵게**</span> 끝');
  round('가**나다라**마', '다', '다'); // 굵은 글자 가운데만
  round('가 **나다** 라마', '가', '나');
  round('- 하나 둘\n- [ ] 할 일', '둘', '둘');
  round('- [ ] 회신 확인 📅 2026-12-30', '확인', '확인');
  round('# 제목\n\n첫 문단\n\n둘째 문단', '첫', '둘째'); // 여러 문단
  round('| 가 | 나 |\n| --- | --- |\n| 다 | 라 |', '다', '다');
  round('a_b * c ==형광== &lt;태그>', '형광', '형광');
});

test('링크 안팎', () => {
  const doc = put(parse('앞 [링크 글자](https://example.com/) 뒤'), '글자', '뒤', 'm1');
  const again = parse(md.serialize(doc.toJSON()));
  assert.equal(text(again, 'm1').join(''), '링크 글자 뒤');
  assert.equal(again.textContent, '앞 링크 글자 뒤');
  let hrefs = 0;
  again.descendants((n) => { if (n.isText && n.marks.some((m) => m.type.name === 'link')) hrefs += n.text.length; });
  assert.equal(hrefs, 5); // '링크 글자' 모두 여전히 링크
});

test('겹친 메모, 떼기, 다른 문서에서 온 표시 빼기', () => {
  let doc = put(put(parse('가나다라마'), '가', '다', 'm1'), '다', '마', 'm2');
  const out = md.serialize(doc.toJSON());
  assert.equal(out, '<span data-memo="m1">가나</span><span data-memo="m1 m2">다</span><span data-memo="m2">라마</span>');
  doc = parse(out);
  assert.deepEqual([text(doc, 'm1'), text(doc, 'm2')], [['가나다'], ['다라마']]);
  const off = setAnchor(EditorState.create({ doc }).tr, anchorsOf(doc).get('m1'), 'm1', false).doc;
  assert.deepEqual([...anchorsOf(off).keys()], ['m2']);
  const none = schema.nodes.doc.create(null, filterAnchors(doc.content, () => false));
  assert.equal(md.serialize(none.toJSON()), '가나다라마');
});

test('코드 글자에는 붙지 않음, 다른 span 은 그대로', () => {
  assert.equal(anchorsOf(put(parse('`코드`'), '코드', '코드', 'm1')).size, 0);
  assert.equal(md.serialize(md.parse('<span style="color: red">빨강</span>')), '<span style="color: red">빨강</span>');
});

test('차례와 번호', () => {
  const m = (id, done = '') => ({ id, done });
  const r = arrange([m('m1'), m('m9'), m('m2'), m('n1'), m('m3', '해결')], ['m2', 'm3', 'm1']);
  assert.deepEqual(r.open.map((x) => x.id), ['n1', 'm2', 'm1', 'm9']);
  assert.deepEqual(r.done.map((x) => x.id), ['m3']);
  const d = new Date(2026, 11, 23, 9, 5, 7);
  assert.equal(stamp(d), '2026-12-23 09:05');
  assert.equal(newId('m', [m('m261223090507')], d), 'm261223090508');
});
