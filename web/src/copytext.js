// 본문을 글자만 받는 곳(메모장 등)에 붙여넣을 때의 text/plain: 화면에 보이는 줄 그대로.
// 편집기 기본값은 블록이 시작될 때마다 빈 줄을 하나씩 넣어 문단 사이가 벌어지고(목록은 세 줄), 목록 표시도 빠진다.
// Word·메일 등 서식을 받는 곳은 text/html 을 쓰므로 영향 없음.
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

function inlineText(node, start, from, to) {
  let s = '';
  node.forEach((n, off) => {
    const a = start + off;
    if (a + n.nodeSize <= from || a >= to) return;
    if (n.isText) s += n.text.slice(Math.max(0, from - a), to - a);
    else if (n.type.name === 'hardBreak') s += '\n';
    else if (n.type.name === 'footnoteRef') s += `[^${n.attrs.id}]`;
  });
  return s;
}

const plain = (lines) => lines.map((l) => l.t).join('\n');
const toLines = (s) => s.split('\n').map((t) => ({ ind: 0, t }));

function marker(list, item, index) {
  if (item.type.name === 'taskItem') return item.attrs.checked ? '- [x] ' : '- [ ] ';
  return list.type.name === 'orderedList' ? `${(list.attrs.start ?? 1) + index}. ` : '- ';
}

function itemLines(list, item, index, pos, from, to) {
  const first = item.firstChild;
  const textAt = pos + 2; // 첫 문단의 글자가 시작하는 곳
  const mark = marker(list, item, index);
  const lines = childLines(item, pos + 1, from, to);
  // 항목 중간부터 골랐거나, 다음 항목 맨 앞에서 끝났으면 표시를 붙이지 않는다
  const whole = from <= textAt && (to > textAt || !first?.content.size);
  const startsHere = from < pos + 1 + (first?.nodeSize || 0); // 첫 문단이 고른 범위에 있음 (아니면 안쪽 목록부터 고른 것)
  return lines.map((l, i) => {
    if (i === 0 && startsHere) return { ind: 0, t: (whole ? mark : '') + l.t };
    return { ind: l.ind + (mark.startsWith('- ') ? 2 : mark.length), t: l.t };
  });
}

function blockLines(node, pos, from, to) {
  const name = node.type.name;
  if (node.isTextblock) return toLines(inlineText(node, pos + 1, from, to));
  if (name === 'rawHtml') return toLines(node.attrs.html || '');
  if (name === 'horizontalRule') return toLines('---');
  if (node.isLeaf) return []; // 그림
  if (name === 'tableRow') {
    const cells = [];
    node.forEach((c, off) => {
      const a = pos + 1 + off;
      if (a + c.nodeSize > from && a < to) cells.push(plain(childLines(c, a + 1, from, to)).replace(/\s*\n\s*/g, ' '));
    });
    return toLines(cells.join('\t')); // 엑셀·구글 시트에 칸대로
  }
  const lines = childLines(node, pos + 1, from, to);
  if (name === 'blockquote' && node.attrs.calloutTitle && from <= pos + 2) lines.unshift({ ind: 0, t: node.attrs.calloutTitle });
  return lines;
}

function childLines(parent, start, from, to) {
  const out = [];
  parent.forEach((child, off, index) => {
    const pos = start + off;
    if (pos + child.nodeSize <= from || pos >= to) return;
    const item = child.type.name === 'listItem' || child.type.name === 'taskItem';
    out.push(...(item ? itemLines(parent, child, index, pos, from, to) : blockLines(child, pos, from, to)));
  });
  return out;
}

/** 문서의 from~to → 보이는 줄 그대로의 글자. 한 문단 안이면 고른 글자만 (목록 표시 없음) */
export function copyText(doc, from, to) {
  const $from = doc.resolve(from);
  if ($from.parent.isTextblock && $from.sameParent(doc.resolve(to))) return inlineText($from.parent, $from.start(), from, to);
  const lines = childLines(doc, 0, from, to);
  const base = Math.min(...lines.filter((l) => l.t).map((l) => l.ind)); // 안쪽 목록만 골랐으면 왼쪽으로 당김
  return lines.map((l) => (l.t ? ' '.repeat(l.ind - base) + l.t : '')).join('\n');
}

export const CopyText = Extension.create({
  name: 'copyText',
  priority: 1000, // TipTap 기본 clipboardTextSerializer 보다 먼저
  addProseMirrorPlugins() {
    return [new Plugin({
      key: new PluginKey('copyText'),
      props: {
        clipboardTextSerializer: (slice, view) => {
          const sel = view.state.selection;
          if (sel.forEachCell) return plain(childLines(slice.content, 0, 0, slice.content.size)); // 표에서 고른 칸들
          return copyText(view.state.doc, sel.from, sel.to);
        },
      },
    })];
  },
});
