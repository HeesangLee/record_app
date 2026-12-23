// 표 칸 너비를 내용에 맞춤
// - 붙여넣은 표의 원래 열 너비(엑셀·워드의 <col width>)는 버린다: md 에 적을 수 없어 다시 열면 사라지고, 화면 너비와도 맞지 않는다
// - 긴 글 칸은 최소 너비를 넓혀, 열이 많을 때 한 줄에 몇 글자씩 눌리지 않게 한다 (모자라면 표가 가로로 스크롤)
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

/** 글자 너비 어림: 한글·한자 등 넓은 글자는 2, 나머지는 1 */
export function textUnits(text) {
  let n = 0;
  for (const ch of text) n += /[\u1100-\u11ff\u2e80-\ud7ff\uf900-\ufaff\uff01-\uff60]/.test(ch) ? 2 : 1;
  return n;
}

/** 칸의 글 길이 → 최소 너비 클래스 (짧으면 '') */
export function fitClass(text) {
  if (text.length < 12) return '';
  const n = textUnits(text);
  return n >= 60 ? 'cell-long' : n >= 24 ? 'cell-mid' : '';
}

/** 열 너비를 읽지 않는 colwidth 속성 */
export const noColwidth = { default: null, parseHTML: () => null, rendered: false };

const key = new PluginKey('tableFit');
function build(doc) {
  const decos = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock) return false;
    const role = node.type.spec.tableRole;
    if (role !== 'cell' && role !== 'header_cell') return true;
    // 한 칸 안의 문단이 여럿이면 가장 긴 문단으로. 합친 칸은 여러 열에 걸치므로 넓히지 않는다
    if (node.attrs.colspan > 1) return false;
    let cls = '';
    node.forEach((p) => { const c = fitClass(p.textContent); if (c === 'cell-long' || (c && !cls)) cls = c; });
    if (cls) decos.push(Decoration.node(pos, pos + node.nodeSize, { class: cls }));
    return false;
  });
  return DecorationSet.create(doc, decos);
}

export const TableFit = Extension.create({
  name: 'tableFit',
  addProseMirrorPlugins() {
    return [new Plugin({
      key,
      state: { init: (_, s) => build(s.doc), apply: (tr, old) => (tr.docChanged ? build(tr.doc) : old) },
      props: { decorations(s) { return key.getState(s); } },
    })];
  },
});
