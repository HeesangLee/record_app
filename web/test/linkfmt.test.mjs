import test from 'node:test';
import assert from 'node:assert/strict';
import { linkIcon, fileIcon } from '../src/linkfmt.js';

test('종류별 아이콘: PC 파일·첨부·노트·웹', () => {
  assert.equal(linkIcon('file:///D:/자료/견적.xlsx'), '📗');
  assert.equal(linkIcon('../attachments/a%20b.PDF'), '📕');
  assert.equal(linkIcon('../attachments/그림.png'), '🖼');
  assert.equal(linkIcon('file:///D:/자료/모르는.zzz'), '📄');
  assert.equal(linkIcon('20261123-1130_회의.md#결정'), '📝');
  assert.equal(linkIcon('https://example.com/a.pdf'), '🌐');
  assert.equal(fileIcon('README'), '📄');
});

test('폴더: 서버가 확인한 종류가 먼저, 모르면 이름으로 짐작', () => {
  assert.equal(linkIcon('file:///D:/자료/ProjA'), '📁');
  assert.equal(linkIcon('file:///D:/자료/ProjA/'), '📁');
  assert.equal(linkIcon('file:///D:/자료/ProjA v1.2', 'folder'), '📁');
  assert.equal(linkIcon('file:///D:/자료/LICENSE', 'file'), '📄');
});

test('붙이지 않는 것: 문서 안 제목, 메일, 설정에서 끈 노트·웹', () => {
  for (const x of ['', null, '#제목', 'mailto:a@example.com', 'tel:010']) assert.equal(linkIcon(x), '');
  const off = { notes: false, web: false };
  assert.equal(linkIcon('a.md', 'doc', off), '');
  assert.equal(linkIcon('https://example.com', '', off), '');
  assert.equal(linkIcon('../attachments/a.docx', 'file', off), '📘');
  assert.equal(linkIcon('file:///D:/a/설명.md', 'file', off), '📝');
});

test('이름에 % 가 있어도 오류 없이', () => assert.equal(linkIcon('../attachments/100%.docx'), '📘'));
