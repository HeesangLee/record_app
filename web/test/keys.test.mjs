import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fillKeys, keyName } from '../src/keys.js';

test('단축키 이름: Windows 와 맥', () => {
  const both = (k) => [keyName(k, false), keyName(k, true)];
  assert.deepEqual(both('Mod+Z'), ['Ctrl+Z', '⌘Z']);
  assert.deepEqual(both('Mod+Shift+V'), ['Ctrl+Shift+V', '⌘⇧V']);
  assert.deepEqual(both('Ctrl+Alt+M'), ['Ctrl+Alt+M', '⌃⌥M']); // 맥도 Control
  assert.deepEqual(both('Mod+\\'), ['Ctrl+\\', '⌘\\']);
  assert.deepEqual(both('Alt+←|⌘['), ['Alt+←', '⌘[']);
  assert.equal(fillKeys('담기 ({Alt+B}), 전환 ({Mod+P})', true), '담기 (⌥B), 전환 (⌘P)');
});

test('화면 글에 Windows 키 이름을 바로 쓰지 않음 (맥에서 틀린 안내가 됨)', () => {
  const bad = [];
  for (const f of ['src/main.js', 'src/editor.js', 'src/memopanel.js', 'src/ui.js', 'src/slash.js', 'src/footnote.js', 'index.html']) {
    readFileSync(new URL('../' + f, import.meta.url), 'utf8').split('\n').forEach((ln, i) => {
      const s = ln.replace(/(^|\s)\/\/.*$/, '').replace(/^\s*\/?\*.*$/, '').replace(/\/\*.*?\*\//g, '').replace(/<!--.*?-->/g, '')
        .replace(/\bK\('[^']*'\)/g, '').replace(/\{(Mod|Ctrl|Alt|Shift)\+[^{}]*\}/g, '');
      if (/(Ctrl|Alt)(\+|·|\/⌘)/.test(s)) bad.push(`${f}:${i + 1} ${ln.trim().slice(0, 80)}`);
    });
  }
  assert.deepEqual(bad, []);
});
