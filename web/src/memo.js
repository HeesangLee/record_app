// 노트 메모의 문장 표시: `<span data-memo="m1">고른 문장</span>` (메모 내용은 app/notememo.py 가 파일 끝 주석에 둔다)
// - 한 글자에 메모가 여럿이면 번호를 빈칸으로 나눠 적는다 (표시가 겹쳐 꼬이지 않게)
// - 색은 메모 목록을 아는 편집 화면에서만 장식으로 입힌다 → 내보내기·복사·읽기 전용 보기에는 색이 없다
import { Mark } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Fragment, Slice } from '@tiptap/pm/model';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

export const memoKey = new PluginKey('noteMemo');
const idsOf = (mark) => String(mark?.attrs.ids || '').split(/\s+/).filter(Boolean);
const memoOf = (node) => node.marks.find((m) => m.type.name === 'memo');

/** 문서 안 메모 표시 → Map(번호 → [{from, to}]) (문서 순서) */
export function anchorsOf(doc) {
  const out = new Map();
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    for (const id of idsOf(memoOf(node))) {
      if (!out.has(id)) out.set(id, []);
      const rs = out.get(id), last = rs[rs.length - 1];
      if (last && last.to === pos) last.to = pos + node.nodeSize; else rs.push({ from: pos, to: pos + node.nodeSize });
    }
  });
  return out;
}

/** 조각에서 keep(번호) 이 거짓인 표시를 뺀다 */
export function filterAnchors(fragment, keep) {
  const out = [];
  fragment.forEach((node) => {
    if (!node.isText) { out.push(node.copy(filterAnchors(node.content, keep))); return; }
    const m = memoOf(node);
    if (!m) { out.push(node); return; }
    const ids = idsOf(m).filter(keep);
    out.push(node.mark(ids.length ? m.type.create({ ids: ids.join(' ') }).addToSet(node.marks) : m.removeFromSet(node.marks)));
  });
  return Fragment.fromArray(out);
}

/** 링크 가운데서 끊기지 않게 넓힌다 (끊기면 md 에서 링크가 둘로 갈라진다) */
export function wholeLinks(doc, { from, to }) {
  const link = (node) => node?.marks.find((m) => m.type.name === 'link');
  let $a = doc.resolve(from), $b = doc.resolve(to);
  while ($a.parentOffset > 0 && link($a.nodeAfter) && link($a.nodeBefore)?.eq(link($a.nodeAfter))) $a = doc.resolve($a.pos - $a.nodeBefore.nodeSize);
  while ($b.parentOffset < $b.parent.content.size && link($b.nodeBefore) && link($b.nodeAfter)?.eq(link($b.nodeBefore))) $b = doc.resolve($b.pos + $b.nodeAfter.nodeSize);
  return { from: $a.pos, to: $b.pos };
}

/** ranges 의 글자에 번호 id 를 붙이거나(add) 뗀다. 코드 글자에는 붙지 않는다 */
export function setAnchor(tr, ranges, id, add) {
  const type = tr.doc.type.schema.marks.memo;
  for (const { from, to } of ranges) {
    tr.doc.nodesBetween(from, to, (node, pos) => {
      if (!node.isText) return;
      const a = Math.max(from, pos), b = Math.min(to, pos + node.nodeSize);
      const old = idsOf(memoOf(node));
      const ids = add ? [...new Set([...old, id])] : old.filter((x) => x !== id);
      if (ids.length === old.length) return;
      if (ids.length) tr.addMark(a, b, type.create({ ids: ids.join(' ') })); else tr.removeMark(a, b, type);
    });
  }
  return tr;
}

function decorate(doc, st) {
  const decos = [];
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    const ids = idsOf(memoOf(node)).filter((id) => st.known.has(id));
    if (ids.length) decos.push(Decoration.inline(pos, pos + node.nodeSize, { class: 'memo-on' + (ids.some((id) => st.open.has(id)) ? '' : ' memo-fin') + (ids.includes(st.active) ? ' memo-active' : '') }));
  });
  for (const r of st.held.draft || []) if (r.to > r.from) decos.push(Decoration.inline(r.from, r.to, { class: 'memo-on memo-active' }));
  return DecorationSet.create(doc, decos);
}

export const Memo = Mark.create({
  name: 'memo',
  priority: 1100, // 굵게·링크보다 바깥: `**가**` 의 별표가 <span> 에 막혀 글자로 남지 않게
  inclusive: false,
  addAttributes: () => ({ ids: { default: '', parseHTML: (el) => el.getAttribute('data-memo') || '', renderHTML: (a) => ({ 'data-memo': a.ids }) } }),
  parseHTML: () => [{ tag: 'span[data-memo]', priority: 70 }],
  renderHTML: ({ HTMLAttributes }) => ['span', HTMLAttributes, 0],
  markdownTokenName: 'memo',
  parseMarkdown: (token, helpers) => helpers.applyMark('memo', helpers.parseInline(token.tokens || []), { ids: token.ids || '' }),
  renderMarkdown: (node, helpers) => `<span data-memo="${node.attrs?.ids || ''}">${helpers.renderChildren(node)}</span>`,
  addProseMirrorPlugins() {
    return [new Plugin({
      key: memoKey,
      state: {
        // known: 이 문서의 모든 메모 번호 (색을 입힘) / open: 그중 해결 안 된 것 (나머지는 해결한 색 memo-fin) / held: 편집해도 따라가는 자리 (쓰는 중인 메모, 지운 메모 되돌리기)
        init: () => ({ open: new Set(), known: new Set(), active: '', held: {}, deco: DecorationSet.empty }),
        apply(tr, st, _old, state) {
          const meta = tr.getMeta(memoKey);
          if (!meta && !tr.docChanged) return st;
          let held = st.held;
          if (tr.docChanged) held = Object.fromEntries(Object.entries(held).map(([k, rs]) => [k, rs.map((r) => ({ from: tr.mapping.map(r.from, 1), to: tr.mapping.map(r.to, -1) }))]));
          if (meta?.hold) held = { ...held, ...meta.hold };
          const next = { ...st, ...(meta?.set || {}), held };
          next.deco = decorate(state.doc, next);
          return next;
        },
      },
      props: {
        decorations: (state) => memoKey.getState(state).deco,
        // 붙여넣기: 이 문서에 없는 메모의 표시나 이미 있는 표시의 사본은 뺀다 (잘라내 옮긴 것은 그대로 따라감)
        transformPasted: (slice, view) => {
          const { known } = memoKey.getState(view.state);
          const here = view.dragging?.move ? new Set() : new Set(anchorsOf(view.state.doc).keys());
          return new Slice(filterAnchors(slice.content, (id) => known.has(id) && !here.has(id)), slice.openStart, slice.openEnd);
        },
      },
    })];
  },
});

/** 편집기에 붙는 메모 기능 */
export function memoApi(editor) {
  const send = (tr) => editor.view.dispatch(tr.setMeta('addToHistory', false));
  const st = () => memoKey.getState(editor.state);
  const clean = (rs) => (rs || []).filter((r) => r.to > r.from);
  return {
    /** 메모 목록을 알려 색을 입힌다 */
    memoSync(memos) {
      send(editor.state.tr.setMeta(memoKey, { set: { known: new Set(memos.map((m) => m.id)), open: new Set(memos.filter((m) => !m.done).map((m) => m.id)) } }));
    },
    memoActive(id) { if (st().active !== id) send(editor.state.tr.setMeta(memoKey, { set: { active: id || '' } })); },
    memoAnchors: () => anchorsOf(editor.state.doc),
    /** 고른 글자를 쓰는 중인 메모 자리로 잡는다 → 고른 글 (글자가 없거나 코드뿐이면 '') */
    memoDraft() {
      const { selection: sel, doc } = editor.state;
      const rs = sel.ranges.map((r) => ({ from: r.$from.pos, to: r.$to.pos })).filter((r) => r.to > r.from).map((r) => wholeLinks(doc, r));
      const test = setAnchor(editor.state.tr, rs, 'm0', true);
      if (!rs.length || !test.docChanged) return '';
      send(editor.state.tr.setMeta(memoKey, { hold: { draft: rs }, set: { active: '' } }));
      return rs.map((r) => doc.textBetween(r.from, r.to, ' ', ' ')).join(' ').replace(/\s+/g, ' ').trim();
    },
    memoDraftEnd() { send(editor.state.tr.setMeta(memoKey, { hold: { draft: [] } })); },
    memoDraftPos: () => clean(st().held.draft)[0]?.from ?? null,
    /** 쓰던 자리에 번호를 붙인다. 그 사이 글이 지워졌으면 false */
    memoApply(id) {
      const tr = setAnchor(editor.state.tr, clean(st().held.draft), id, true);
      const ok = tr.docChanged;
      send(tr.setMeta(memoKey, { hold: { draft: [] } }));
      return ok;
    },
    /** 표시를 떼고 자리는 되돌리기용으로 기억 */
    memoRemove(id) {
      const rs = anchorsOf(editor.state.doc).get(id) || [];
      send(setAnchor(editor.state.tr, rs, id, false).setMeta(memoKey, { hold: { [id]: rs } }));
    },
    memoRestore(id) { send(setAnchor(editor.state.tr, clean(st().held[id]), id, true).setMeta(memoKey, { hold: { [id]: [] } })); },
    memoReset() { send(editor.state.tr.setMeta(memoKey, { set: { active: '' }, hold: Object.fromEntries(Object.keys(st().held).map((k) => [k, []])) })); },
    /** 메모가 달린 글의 화면 요소 (없으면 null) */
    memoEl(id) { return editor.view.dom.querySelector(`[data-memo~="${CSS.escape(id)}"]`); },
  };
}

// ---------- 메모 목록 (memopanel.js 가 씀) ----------
const pad = (n) => String(n).padStart(2, '0');
export function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/** 겹치지 않는 번호: 시각으로 (다른 노트에서 잘라 온 표시가 엉뚱한 메모에 붙지 않게) */
export function newId(kind, memos, d = new Date()) {
  let n = Number(`${String(d.getFullYear()).slice(2)}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`);
  while (memos.some((m) => m.id === kind + n)) n += 1;
  return kind + n;
}
/** 보여 줄 차례: 노트 전체 → 문장(본문 순서) → 원래 문장이 지워진 것. 해결한 것은 따로 */
export function arrange(memos, order) {
  const at = new Map(order.map((id, i) => [id, i]));
  const rank = (m) => (m.id[0] === 'n' ? -1 : at.has(m.id) ? at.get(m.id) : 1e9);
  const sorted = memos.map((m, i) => [m, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([m]) => m);
  return { open: sorted.filter((m) => !m.done), done: sorted.filter((m) => m.done) };
}
