// 표 칸 너비를 내용에 맞춤
// - 붙여넣은 표의 원래 열 너비(엑셀·워드의 <col width>)는 버린다: md 에 적을 수 없어 다시 열면 사라지고, 화면 너비와도 맞지 않는다
// - 짧은 열(번호·이름·날짜)은 한 줄로 두고 남은 너비를 긴 열이 나눠 갖는다
// - 긴 글 칸은 최소 너비를 넓혀, 열이 많을 때 한 줄에 몇 글자씩 눌리지 않게 한다 (모자라면 표가 가로로 스크롤)
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { TableMap } from '@tiptap/pm/tables';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

/** 글자 너비 어림: 한글·한자 등 넓은 글자는 2, 나머지는 1 */
export function textUnits(text) {
  let n = 0;
  for (const ch of text) n += /[\u1100-\u11ff\u2e80-\ud7ff\uf900-\ufaff\uff01-\uff60]/.test(ch) ? 2 : 1;
  return n;
}

/** 긴 글 칸의 최소 너비 클래스 (짧으면 '') */
export function fitClass(units) {
  return units >= 60 ? 'cell-long' : units >= 24 ? 'cell-mid' : '';
}

const ALWAYS = 10;  // 날짜(2026-12-23)·짧은 낱말은 늘 한 줄
const SHORT = 28;   // 한글 14자쯤까지는 자리가 되면 한 줄
const BUDGET = 60;  // 보통 창에서 표 한 줄에 들어가는 글자 너비
const RESERVE = 14; // 한 줄로 두지 않는 열에 남겨 둘 너비

/** 열마다 가장 긴 글의 너비 → 줄을 바꾸지 않을 열 (true). 짧은 열부터, 나머지 열이 너무 좁아지지 않을 만큼만 */
export function oneLineCols(widths) {
  const out = widths.map((w) => w <= ALWAYS);
  let sum = widths.reduce((a, w, i) => a + (out[i] ? w : RESERVE), 0);
  const rest = widths.map((w, i) => i).filter((i) => !out[i] && widths[i] <= SHORT).sort((a, b) => widths[a] - widths[b]);
  for (const i of rest) {
    const next = sum - RESERVE + widths[i];
    if (next > BUDGET) break;
    out[i] = true;
    sum = next;
  }
  return out;
}

/** 열 너비를 읽지 않는 colwidth 속성 */
export const noColwidth = { default: null, parseHTML: () => null, rendered: false };

const key = new PluginKey('tableFit');
/** 칸 안에서 가장 긴 문단의 너비 */
function cellUnits(cell) {
  let n = 0;
  cell.forEach((p) => { n = Math.max(n, textUnits(p.textContent)); });
  return n;
}

function build(doc) {
  const decos = [];
  doc.descendants((table, pos) => {
    if (table.isTextblock) return false;
    if (table.type.spec.tableRole !== 'table') return true;
    const map = TableMap.get(table);
    const widths = Array(map.width).fill(0);
    const cells = [];
    for (const at of new Set(map.map)) {
      const cell = table.nodeAt(at);
      // 합친 칸은 여러 열에 걸치므로 재지 않는다
      if (!cell || cell.attrs.colspan > 1) continue;
      const col = map.findCell(at).left;
      const units = cellUnits(cell);
      widths[col] = Math.max(widths[col], units);
      cells.push({ from: pos + 1 + at, size: cell.nodeSize, col, units });
    }
    const one = oneLineCols(widths);
    for (const c of cells) {
      const cls = one[c.col] ? 'cell-one' : fitClass(c.units);
      if (cls) decos.push(Decoration.node(c.from, c.from + c.size, { class: cls }));
    }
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
