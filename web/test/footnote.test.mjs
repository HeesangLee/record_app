import test from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { MarkdownManager } from '@tiptap/markdown';
import { mdTextExtensions, patchManager } from '../src/mdtext.js';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { history, undo } from '@tiptap/pm/history';
import { scanFootnotes, nextFootnoteId, defPlace, footnotePlugin, footnoteKey, insertFootnote, renamePasted } from '../src/footnote.js';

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

// ---------- 넣고 지우기: 본문 번호와 내용이 짝으로 ----------
function open(md) {
  const ed = { state: EditorState.create({ doc: read(md), plugins: [history(), footnotePlugin()] }) };
  ed.dispatch = (tr) => { ed.state = ed.state.apply(tr); ed.state.doc.check(); };
  ed.view = { dispatch: ed.dispatch, focus() {} };
  ed.md = () => manager.serialize(ed.state.doc.toJSON());
  ed.scan = () => scanFootnotes(ed.state.doc);
  ed.ref = (id) => ed.scan().refs.find((r) => r.id === id);
  ed.def = (id) => ed.scan().defs.find((d) => d.id === id);
  ed.cursor = (pos) => ed.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, pos)));
  ed.del = (from, to) => ed.dispatch(ed.state.tr.delete(from, to));
  // 편집기의 Backspace: 각주가 처리하지 않으면 앞 글자 하나 지우기
  ed.back = () => { if (!footnoteKey(ed.state, ed.dispatch, 'Backspace')) ed.del(ed.state.selection.from - 1, ed.state.selection.from); };
  ed.undo = () => undo(ed.state, ed.dispatch);
  return ed;
}
const THREE = '가[^1] 나[^2] 다[^3] 끝\n\n[^1]: 하나\n\n[^2]: 둘\n\n[^3]: 셋';

test('본문 번호를 지우면 내용도 함께, 되돌리면 둘 다', () => {
  const ed = open(THREE);
  const r = ed.ref('1');
  ed.del(r.pos, r.pos + 1);
  assert.equal(ed.md(), '가 나[^2] 다[^3] 끝\n\n[^2]: 둘\n\n[^3]: 셋');
  assert.deepEqual([...ed.scan().num], [['2', 1], ['3', 2]]);
  ed.undo();
  assert.equal(ed.md(), THREE);
});

test('같은 각주를 여러 곳에서 가리키면 마지막 번호를 지울 때만', () => {
  const ed = open('가[^1] 나[^1]\n\n[^1]: 하나');
  for (const left of [true, false]) {
    const r = ed.ref('1');
    ed.del(r.pos, r.pos + 1);
    assert.equal(!!ed.def('1'), left);
  }
  assert.equal(ed.md(), '가 나');
});

test('내용을 다 지우고 한 번 더 Backspace → 각주 전체', () => {
  const ed = open(THREE);
  ed.cursor(ed.def('2').end);
  ed.back();
  assert.equal(ed.md().includes('[^2]:'), true);
  assert.equal(ed.scan().num.size, 3); // 내용이 비어도 짝은 그대로
  ed.back();
  assert.equal(ed.md(), '가[^1] 나 다[^3] 끝\n\n[^1]: 하나\n\n[^3]: 셋');
  ed.undo();
  assert.equal(ed.scan().num.size, 3);
});

test('내용이 있으면 번호는 지워지지 않고, 앞 글에 붙지 않는다', () => {
  const ed = open(THREE);
  ed.cursor(ed.def('2').pos); // 번호 앞에 두어도 내용 시작으로
  assert.equal(ed.state.selection.from, ed.def('2').start);
  ed.back();
  assert.equal(ed.md(), THREE);
  footnoteKey(ed.state, ed.dispatch, 'ArrowLeft');
  assert.equal(ed.state.selection.from, ed.def('1').end);
  assert.equal(footnoteKey(ed.state, ed.dispatch, 'Delete'), true);
  // ':' 를 지우거나 앞 줄과 합쳐도 되돌린다
  const d = ed.def('2');
  ed.del(d.pos + 1, d.end);
  assert.equal(ed.def('2').text, '');
  ed.dispatch(ed.state.tr.join(ed.def('3').block));
  assert.equal(ed.scan().defs.length, 3);
  assert.equal(ed.scan().num.size, 3);
});

test('문장을 잘라 다른 곳에 붙이면 내용이 돌아오고 순서도 맞는다', () => {
  const ed = open('가[^1] 글\n\n나[^2] 글\n\n[^1]: 하나\n\n[^2]: **둘**');
  const cut = ed.state.doc.slice(0, ed.state.doc.firstChild.nodeSize);
  ed.del(0, ed.state.doc.firstChild.nodeSize);
  assert.equal(ed.md(), '나[^2] 글\n\n[^2]: **둘**');
  // 그 사이 새 각주를 넣어도 이름이 겹치지 않는다
  ed.cursor(2);
  assert.equal(insertFootnote(ed), true);
  assert.equal(ed.state.selection.from, ed.def('3').start);
  ed.dispatch(ed.state.tr.insertText('새것'));
  ed.cursor(1);
  ed.dispatch(ed.state.tr.replace(ed.state.doc.firstChild.nodeSize, ed.state.doc.firstChild.nodeSize, cut));
  assert.equal(ed.md(), '나[^3][^2] 글\n\n가[^1] 글\n\n[^3]: 새것\n\n[^2]: **둘**\n\n[^1]: 하나');
});

test('문단을 옮겨 번호 순서가 바뀌면 내용 줄도 순서대로', () => {
  const ed = open('가[^1]\n\n나[^2]\n\n[^1]: 하나\n\n[^2]: 둘');
  const a = ed.state.doc.child(0), b = ed.state.doc.child(1);
  const tr = ed.state.tr.replaceWith(0, a.nodeSize + b.nodeSize, [b, a]);
  ed.dispatch(tr.setSelection(TextSelection.create(tr.doc, 1)));
  assert.equal(ed.md(), '나[^2]\n\n가[^1]\n\n[^2]: 둘\n\n[^1]: 하나');
});

test('문서를 새로 불러올 때와 원래 짝이 없던 각주는 건드리지 않는다', () => {
  const ed = open(THREE);
  const other = read('글\n\n[^1]: 짝 없음');
  ed.dispatch(ed.state.tr.replaceWith(0, ed.state.doc.content.size, other.content).setMeta('preventUpdate', true));
  assert.equal(ed.md(), '글\n\n[^1]: 짝 없음');
  ed.dispatch(ed.state.tr.insertText('더', 1));
  assert.equal(ed.md(), '더글\n\n[^1]: 짝 없음');
});

test('한 문단에 이어 쓴 내용 줄도 그 줄만 지운다', () => {
  for (const [id, want] of [['1', '가 나[^2] 다[^3]\n\n[^2]: b\n[^3]: c'], ['2', '가[^1] 나 다[^3]\n\n[^1]: a\n[^3]: c'], ['3', '가[^1] 나[^2] 다\n\n[^1]: a\n[^2]: b']]) {
    const ed = open('가[^1] 나[^2] 다[^3]\n\n[^1]: a\n[^2]: b\n[^3]: c');
    const r = ed.ref(id);
    ed.del(r.pos, r.pos + 1);
    assert.equal(ed.md(), want);
  }
});

test('여러 번호를 한꺼번에 지우면 그 내용들만', () => {
  for (const sep of ['\n\n', '\n']) {
    const defs = ['[^1]: a', '[^2]: b', '[^3]: c'];
    const ed = open('가[^1] 나[^2] 다[^3]\n\n뒤\n\n' + defs.join(sep) + '\n\n끝 문단');
    const before = ed.md();
    ed.del(ed.ref('2').pos, ed.ref('3').pos + 1);
    assert.equal(ed.md(), '가[^1] 나\n\n뒤\n\n[^1]: a\n\n끝 문단');
    ed.undo();
    assert.equal(ed.md(), before);
    ed.del(ed.ref('1').pos, ed.ref('3').pos + 1);
    assert.equal(ed.md(), '가\n\n뒤\n\n끝 문단');
  }
});

test('다른 노트에서 내용까지 복사해 붙이면 겹치는 이름만 새로', () => {
  const doc = read(THREE), from = read('라[^1] 마[^x]\n\n[^1]: 다른 하나\n\n[^x]: 엑스');
  const out = renamePasted(from.slice(0, from.content.size), doc);
  const s = scanFootnotes(out.content);
  assert.deepEqual(s.refs.map((r) => r.id), ['4', 'x']);
  assert.deepEqual(s.defs.map((d) => [d.id, d.text]), [['4', '다른 하나'], ['x', '엑스']]);
});

test('아무렇게나 넣고 지워도 짝이 맞는다', () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let round_ = 0; round_ < 60; round_++) {
    const ed = open('첫 문단입니다\n\n둘째 문단입니다\n\n셋째');
    for (let i = 0; i < 25; i++) {
      const { refs } = ed.scan();
      const body = ed.state.doc.child(0).nodeSize + ed.state.doc.child(1).nodeSize;
      const what = rnd(5);
      if (what < 2) {
        const at = 1 + rnd(ed.state.doc.child(0).content.size + 1);
        ed.cursor(at);
        if (insertFootnote(ed)) ed.dispatch(ed.state.tr.insertText('내용' + i));
      } else if (what === 2 && refs.length) { const r = refs[rnd(refs.length)]; ed.del(r.pos, r.pos + 1); }
      else if (what === 3 && refs.length) { const d = ed.def(refs[rnd(refs.length)].id); ed.cursor(d.end); for (let k = rnd(6); k >= 0; k--) ed.back(); }
      else if (what === 4 && rnd(2)) ed.undo();
      else if (body > 6) { const a = 1 + rnd(3); if (a + 1 < ed.state.doc.child(0).content.size) ed.del(a, a + 1); }
      const s = ed.scan();
      assert.deepEqual([...new Set(s.refs.map((r) => r.id))].sort(), s.defs.map((d) => d.id).sort(), ed.md());
      assert.deepEqual(s.defs.map((d) => s.num.get(d.id)), s.defs.map((_d, k) => k + 1), ed.md()); // 내용 줄도 1, 2, 3 순서
    }
  }
});
