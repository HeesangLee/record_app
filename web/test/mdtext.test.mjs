import test from 'node:test';
import assert from 'node:assert/strict';
import StarterKit from '@tiptap/starter-kit';
import { MarkdownManager } from '@tiptap/markdown';
import { Editor } from '@tiptap/core';
import { encodeText, mdTextExtensions, patchManager } from '../src/mdtext.js';

const manager = new MarkdownManager({ extensions: [StarterKit, ...mdTextExtensions] });
patchManager(manager);
const round = (md) => manager.serialize(manager.parse(md));
const plain = (n) => n.text || (n.content || []).map(plain).join('');
const marks = (n) => [...(n.marks || []).map((m) => m.type), ...(n.content || []).flatMap(marks)];

test('저장할 때 꼭 필요한 글자만 이스케이프', () => {
  assert.equal(encodeText('R&D file_name.txt 온도<50 a > b &copy; 가_나_다'), 'R&D file_name.txt 온도<50 a > b &copy; 가_나_다');
  assert.equal(encodeText('각주[^1] 와 [[다른 노트]]'), '각주[^1] 와 [[다른 노트]]');
  assert.equal(encodeText('[초안] 3*4*5 10~20 _a_'), '\\[초안\\] 3\\*4\\*5 10\\~20 \\_a\\_');
  assert.equal(encodeText('<b> &lt; &#39;'), '&lt;b> &amp;lt; &amp;#39;');
  assert.equal(encodeText('> 인용 아님'), '&gt; 인용 아님');
  assert.equal(encodeText('[[a]](b) [^1](c)'), '\\[\\[a\\]\\](b) \\[^1\\](c)');
});

test('친 글자는 저장했다 다시 읽어도 같은 글자, 꾸밈 없음', () => {
  for (const s of ['R&D', 'a_b_c', '가_나_다', '__init__', '온도<50', '<b>굵게</b>', '<kbd>x</kbd>', '&copy; &amp; &lt;', '[초안]', '[a](b)', '[[a]](b)', '[[노트]]',
    '3*4*5', '10~20, 30~40', 'x==1, y==2', '==형광 아님==', 'D:\\_work\\a', '> 인용', 'a >= b, a => b', '`코드`', 'a === b === c']) {
    const md = manager.serialize({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }] });
    const back = manager.parse(md);
    assert.equal(plain(back), s, md);
    assert.deepEqual(marks(back), [], md);
    assert.equal(manager.serialize(back), md);
  }
});

test('다른 프로그램에서 쓴 md 를 그대로', () => {
  for (const s of [
    '각주 문장[^1] 끝.\n\n[^1]: 낱말', '[^1]: 첫째\n[^note]: 둘째 글', '[[다른 노트]] 와 [[a|b]]',
    '<kbd>Ctrl</kbd>+<kbd>C</kbd>', 'H<sub>2</sub>O x<sup>2</sup>', '<mark>표시</mark>', '<span style="color:red">빨강 **굵게**</span> 뒤',
    '<small>작게 <kbd>A</kbd></small>', '&copy; AT&T &hellip;', '==형광== 글', '이것은==중요==하다', '==**굵은** 형광==', '**==a==**', '`a==b` c==d',
  ]) assert.equal(round(s), s);
});

test('형광펜 읽기', () => {
  assert.deepEqual(marks(manager.parse('==a b==')), ['highlight']);
  for (const s of ['a == b == c', '`==a==`', '\\==a==', '=====', '== a==']) assert.ok(!marks(manager.parse(s)).includes('highlight'), s);
});

test('위·아래 첨자 단축키: md 에는 <sup>·<sub>, 둘은 함께 붙지 않음', () => {
  const ed = new Editor({ element: null, extensions: [StarterKit, ...mdTextExtensions.filter((e) => e.name !== 'keepSource')], content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x2 H2O' }] }] } });
  const key = (k) => ed.extensionManager.extensions.find((e) => e.name === (k === 'Mod-Shift-.' ? 'html_sup' : 'html_sub'));
  assert.ok(key('Mod-Shift-.') && key('Mod-Shift-,'));
  ed.commands.setTextSelection({ from: 2, to: 3 });
  ed.commands.toggleMark('html_sub');
  ed.commands.toggleMark('html_sup'); // 아래 첨자였던 글자를 위 첨자로
  ed.commands.setTextSelection({ from: 5, to: 6 });
  ed.commands.toggleMark('html_sub');
  const md = manager.serialize(ed.getJSON());
  assert.equal(md, 'x<sup>2</sup> H<sub>2</sub>O');
  assert.equal(round(md), md);
  // 끝에서 치면 이어지고, 같은 키로 끄면 보통 글자
  ed.commands.setTextSelection(3);
  ed.commands.command(({ tr }) => !!tr.insertText('3'));
  ed.commands.toggleMark('html_sup');
  ed.commands.command(({ tr }) => !!tr.insertText('!'));
  assert.equal(manager.serialize(ed.getJSON()), 'x<sup>23</sup>! H<sub>2</sub>O');
  ed.destroy();
});

test('첨자를 켜고 꺼도 굵게·형광펜·링크·메모는 그대로', async () => {
  const { Memo } = await import('../src/memo.js');
  const marksIn = [{ type: 'memo', attrs: { ids: 'm1' } }, { type: 'link', attrs: { href: 'https://example.com/' } }, { type: 'bold' }, { type: 'highlight' }];
  const ed = new Editor({
    element: null, extensions: [StarterKit, Memo, ...mdTextExtensions.filter((e) => e.name !== 'keepSource')],
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x2', marks: marksIn }] }] },
  });
  const names = () => [...new Set(marks(ed.getJSON()))].sort();
  const kept = ['bold', 'highlight', 'link', 'memo'];
  assert.deepEqual(names(), kept);
  ed.commands.setTextSelection({ from: 1, to: 3 });
  ed.commands.toggleMark('html_sup');
  assert.deepEqual(names(), [...kept, 'html_sup'].sort());
  ed.commands.toggleMark('html_sub'); // 위 → 아래 첨자로 바꿔도
  assert.deepEqual(names(), [...kept, 'html_sub'].sort());
  ed.commands.toggleMark('html_sub');
  assert.deepEqual(names(), kept);
  // 첨자 글자에 나중에 굵게를 더해도 붙는다
  ed.commands.toggleMark('html_sup');
  ed.commands.toggleMark('bold');
  ed.commands.toggleMark('bold');
  assert.deepEqual(names(), [...kept, 'html_sup'].sort());
  ed.destroy();
});
