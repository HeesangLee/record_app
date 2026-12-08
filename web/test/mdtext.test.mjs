import test from 'node:test';
import assert from 'node:assert/strict';
import StarterKit from '@tiptap/starter-kit';
import { MarkdownManager } from '@tiptap/markdown';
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
    '각주[^1]', '[^1]: 낱말', '3*4*5', '10~20, 30~40', 'x==1, y==2', '==형광 아님==', 'D:\\_work\\a', '> 인용', 'a >= b, a => b', '`코드`', 'a === b === c']) {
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
