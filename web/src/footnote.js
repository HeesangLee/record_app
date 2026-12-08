// 각주: md 는 본문 `문장[^1]` + 줄 앞 `[^1]: 내용` 그대로. 화면에서는 [^1] 을 글자 하나처럼 다루는 노드로 두고,
// 본문에 나온 순서대로 번호를 매겨 보여 준다 (md 의 이름은 바꾸지 않음). Word 내보내기(app/export.py)도 같은 순서.
import { InputRule, Node } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import { Plugin, PluginKey, Selection, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

const REF_RE = /^\[\^([^[\]\s]+)\](?!\()/;

/** 문서의 각주. refs: 본문의 번호 [{pos, id, joined(바로 앞도 번호)}], defs: 내용 [{pos, id, start(내용 글 시작), end, block, blockEnd, text}], num: {id: 번호} */
export function scanFootnotes(doc) {
  const refs = [], defs = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    let cur = null, prev = null;
    node.forEach((child, off, i) => {
      const at = pos + 1 + off;
      if (child.type.name === 'footnoteRef') {
        const lineStart = !prev || prev.type.name === 'hardBreak' || (prev.isText && prev.text.endsWith('\n'));
        const next = node.maybeChild(i + 1);
        if (lineStart && next?.isText && next.text.startsWith(':')) {
          cur = { pos: at, id: child.attrs.id, start: at + 1 + (next.text.startsWith(': ') ? 2 : 1), end: at, block: pos, blockEnd: pos + node.nodeSize, text: '', first: !prev };
          defs.push(cur);
        } else refs.push({ pos: at, id: child.attrs.id, joined: prev?.type.name === 'footnoteRef' });
      } else if (cur) {
        cur.text += child.isText ? child.text : ' ';
        cur.end = at + child.nodeSize - (child.isText && child.text.endsWith('\n') ? 1 : 0);
      }
      prev = child;
    });
    return false;
  });
  for (const d of defs) d.text = d.text.replace(/^:\s*/, '').trim();
  const has = new Set(defs.map((d) => d.id));
  const num = new Map();
  for (const r of refs) if (has.has(r.id) && !num.has(r.id)) num.set(r.id, num.size + 1);
  return { refs, defs, num };
}

/** 새 각주 이름: 지금 있는 숫자 이름 중 가장 큰 것 + 1 */
export function nextFootnoteId({ refs, defs }, more = []) {
  return String(Math.max(0, ...[...refs, ...defs].map((x) => x.id).concat(more).map((id) => (/^\d+$/.test(id) ? Number(id) : 0))) + 1);
}

const key = new PluginKey('footnotes');
function build(doc) {
  const s = scanFootnotes(doc);
  if (!s.refs.length && !s.defs.length) return { ...s, deco: DecorationSet.empty };
  const decos = [];
  const note = (pos, attrs) => decos.push(Decoration.node(pos, pos + 1, attrs));
  for (const r of s.refs) {
    const n = s.num.get(r.id);
    const def = s.defs.find((d) => d.id === r.id);
    const cls = 'fn-num' + (r.joined ? ' fn-next' : '');
    note(r.pos, n ? { class: cls, 'data-n': String(n), title: `${def.text || '(내용 없음)'}\n— 누르면 각주 내용으로` }
      : { class: cls + ' fn-missing', 'data-n': '?', title: '각주 내용이 없습니다 — 누르면 내용 줄을 만듭니다' });
  }
  const seen = new Set(), ids = new Set();
  for (const d of s.defs) {
    const dup = ids.has(d.id);
    ids.add(d.id);
    const n = !dup && s.num.get(d.id);
    note(d.pos, { class: 'fn-label' + (n ? '' : ' fn-missing'), 'data-n': String(n || '?'),
      title: n ? '누르면 본문의 각주 자리로' : dup ? '같은 이름의 각주 내용이 위에 또 있습니다' : '본문에 이 각주 번호가 없습니다' });
    if (d.first && !seen.has(d.block)) { seen.add(d.block); decos.push(Decoration.node(d.block, d.blockEnd, { class: 'fn-def' })); }
  }
  return { ...s, deco: DecorationSet.create(doc, decos) };
}

/** 새 각주 내용을 넣을 자리: 본문에서 바로 앞에 나온 각주의 내용 아래 (맨 앞 각주면 첫 내용 위) → 번호 순서대로 쌓인다 */
export function defPlace(doc, id) {
  const { refs, defs } = scanFootnotes(doc);
  if (!defs.length) return null;
  const at = refs.findIndex((r) => r.id === id);
  for (let i = (at < 0 ? refs.length : at) - 1; i >= 0; i--) {
    const d = defs.find((x) => x.id === refs[i].id);
    if (d) return doc.resolve(d.pos).after(1);
  }
  return doc.resolve(defs[0].pos).before(1);
}

/** 각주 내용 줄을 넣는다 (첫 각주는 문서 끝). 넣은 문단의 위치를 돌려준다 */
function putDef(tr, schema, id, content) {
  const para = schema.nodes.paragraph.create(null, content || [schema.nodes.footnoteRef.create({ id }), schema.text(': ')]);
  let at = defPlace(tr.doc, id);
  if (at == null) {
    const last = tr.doc.lastChild;
    at = tr.doc.content.size;
    // 끝의 빈 줄은 그 자리를 쓴다
    if (last?.type.name === 'paragraph' && !last.childCount && tr.doc.childCount > 1) { tr.delete(at - last.nodeSize, at); at -= last.nodeSize; }
  }
  tr.insert(at, para);
  return at;
}
function addDef(tr, schema, id) {
  const at = putDef(tr, schema, id);
  return tr.setSelection(TextSelection.create(tr.doc, at + tr.doc.nodeAt(at).nodeSize - 1)).scrollIntoView();
}

// ---------- 본문 번호와 내용을 짝으로 ----------
function deleteDef(tr, defs, d) {
  const same = defs.filter((x) => x.block === d.block);
  if (d.first && same.length === 1) tr.deleteRange(d.block, d.blockEnd);
  else if (!d.first) tr.delete(d.pos - 1, d.end); // 앞의 줄바꿈까지
  else tr.delete(d.pos, same[1].pos); // 여러 내용이 한 문단에 있을 때 첫 줄
}

/** 내용 줄들이 번호 순서가 아니면 다시 늘어놓는다 (한 문단에 하나씩 이어져 있을 때만) */
function sortDefs(tr) {
  const { defs, num } = scanFootnotes(tr.doc);
  if (defs.length < 2) return;
  for (let i = 0; i < defs.length; i++) {
    if (!defs[i].first || tr.doc.resolve(defs[i].block).depth || (i && defs[i].block !== defs[i - 1].blockEnd)) return;
  }
  const from = defs[0].block, to = defs[defs.length - 1].blockEnd;
  if (tr.selection.to > from && tr.selection.from < to) return; // 내용을 고치는 중
  const rank = (d) => num.get(d.id) ?? Infinity;
  const sorted = defs.map((d, i) => [d, i]).sort(([a, i], [b, k]) => (rank(a) === rank(b) ? i - k : rank(a) - rank(b))).map(([d]) => d);
  if (sorted.every((d, i) => d === defs[i])) return;
  tr.replaceWith(from, to, sorted.map((d) => tr.doc.nodeAt(d.block)));
}

/** 고친 뒤 짝 맞추기. stash: 번호와 함께 지운 내용 {이름: 내용} — 잘라낸 문장을 다시 붙이면 내용도 돌아온다 */
function pairUp(trs, old, state, stash) {
  const tr = state.tr;
  const was = key.getState(old), is = key.getState(state);
  if (!was.defs.length && !is.refs.length && !is.defs.length) return null;
  if (trs.some((x) => x.docChanged)) {
    let now = is;
    // 내용 줄의 번호 뒤 ':' 가 지워졌거나 앞 글에 붙어 버렸으면 되돌린다 (그대로 두면 본문 번호로 세어진다)
    const broken = [];
    for (const d of was.defs) {
      let pos = d.pos, gone = false;
      for (const x of trs) { const r = x.mapping.mapResult(pos, 1); pos = r.pos; gone = gone || r.deletedAfter; }
      if (!gone && now.refs.some((r) => r.pos === pos && r.id === d.id)) broken.push(pos);
    }
    for (const pos of broken.reverse()) {
      const $pos = tr.doc.resolve(pos);
      if (!$pos.nodeAfter) continue;
      const colon = $pos.parent.maybeChild($pos.index() + 1)?.text?.startsWith(':');
      if (!colon) tr.insertText(': ', pos + 1);
      if ($pos.parentOffset && !($pos.nodeBefore?.isText && $pos.nodeBefore.text.endsWith('\n'))) tr.split(pos);
    }
    if (tr.docChanged) now = scanFootnotes(tr.doc);
    // 본문의 번호가 모두 없어진 각주는 내용도 함께 지운다
    const oldIds = new Set(was.refs.map((r) => r.id));
    const ids = new Set(now.refs.map((r) => r.id));
    const lost = now.defs.filter((d) => oldIds.has(d.id) && !ids.has(d.id));
    for (const d of [...lost].reverse()) {
      stash.set(d.id, tr.doc.slice(d.pos, d.end).content);
      const { defs } = scanFootnotes(tr.doc); // 앞서 지운 만큼 문단 길이가 달라졌으므로 다시 찾는다
      deleteDef(tr, defs, defs.find((x) => x.pos === d.pos));
    }
    // 잘라낸 번호가 다시 들어오면 내용도 되살린다
    for (const id of ids) {
      if (oldIds.has(id) || !stash.has(id) || now.defs.some((d) => d.id === id)) continue;
      putDef(tr, state.schema, id, stash.get(id));
      stash.delete(id);
    }
    const order = (x) => [...x.num.keys()].join('\n');
    if (order(scanFootnotes(tr.doc)) !== order(was)) sortDefs(tr);
  }
  // 커서는 내용 줄의 번호 앞·번호와 ':' 사이에 두지 않는다 (거기서 치면 각주가 깨진다)
  const { selection } = tr;
  if (selection.empty && selection instanceof TextSelection) {
    const d = (tr.docChanged ? scanFootnotes(tr.doc) : is).defs.find((x) => selection.from >= x.pos && selection.from < x.start);
    if (d) tr.setSelection(TextSelection.create(tr.doc, d.start));
  }
  return tr.docChanged || tr.selectionSet ? tr : null;
}

/** 내용 줄에서의 지우기·이동. 처리했으면 true */
export function footnoteKey(state, dispatch, k) {
  const { selection, doc } = state;
  if (!selection.empty || !(selection instanceof TextSelection)) return false;
  const s = scanFootnotes(doc);
  const at = selection.from;
  if (k === 'Delete') {
    // 앞 문단 끝에서 Delete: 다음 내용 줄이 앞 글에 붙지 않게
    const { $from } = selection;
    return $from.parent.content.size > 0 && $from.parentOffset === $from.parent.content.size && s.defs.some((d) => d.first && d.block === $from.after());
  }
  const d = s.defs.find((x) => at > x.pos && at <= x.start);
  if (!d) return false;
  const { tr } = state;
  if (k === 'ArrowLeft') {
    const prev = d.first ? Selection.findFrom(doc.resolve(d.block), -1, true) : TextSelection.create(doc, d.pos - 1);
    if (prev) dispatch(tr.setSelection(prev).scrollIntoView());
    return true;
  }
  // Backspace: 내용이 비었으면 각주를 통째로(본문 번호까지), 아니면 번호는 지우지 않는다
  if (!d.text && d.end <= d.start) {
    deleteDef(tr, s.defs, d);
    const dup = s.defs.some((x) => x !== d && x.id === d.id);
    if (!dup) for (const r of s.refs.filter((x) => x.id === d.id).reverse()) { const pos = tr.mapping.map(r.pos, 1); tr.delete(pos, pos + 1); }
    dispatch(tr.scrollIntoView());
  }
  return true;
}

/** 붙여넣는 글에 각주 내용까지 들어 있고 이 문서에 같은 이름이 있으면 새 이름으로 바꾼다 (다른 노트에서 복사) */
export function renamePasted(slice, doc, more = []) {
  const inc = scanFootnotes(slice.content), cur = scanFootnotes(doc);
  const names = new Map();
  for (const { id } of inc.defs) {
    if (!names.has(id) && cur.defs.some((d) => d.id === id)) {
      names.set(id, nextFootnoteId({ refs: [...cur.refs, ...inc.refs], defs: [...cur.defs, ...inc.defs] }, [...more, ...names.values()]));
    }
  }
  if (!names.size) return slice;
  const walk = (frag) => {
    const out = [];
    frag.forEach((n) => out.push(n.type.name === 'footnoteRef' && names.has(n.attrs.id) ? n.type.create({ id: names.get(n.attrs.id) }, null, n.marks)
      : n.isLeaf ? n : n.copy(walk(n.content))));
    return Fragment.from(out);
  };
  return new Slice(walk(slice.content), slice.openStart, slice.openEnd);
}

/** /각주: 커서 자리에 번호를 넣고 내용 줄로 이동 */
export function insertFootnote(editor) {
  const { state, view } = editor;
  const { $from, from, to } = state.selection;
  if (!$from.parent.isTextblock || $from.parent.type.spec.code) return false;
  const s = scanFootnotes(state.doc);
  if (s.defs.some((d) => from > d.pos && from <= d.end)) return false; // 각주 안의 각주는 만들지 않음
  const id = nextFootnoteId(s, key.getState(state).stash.keys());
  const tr = state.tr.replaceWith(from, to, state.schema.nodes.footnoteRef.create({ id }));
  view.dispatch(addDef(tr, state.schema, id));
  view.focus();
  return true;
}

function go(view, pos, atom) {
  if (view.editable) {
    const { tr } = view.state;
    view.dispatch(tr.setSelection(TextSelection.create(tr.doc, pos)).scrollIntoView());
    view.focus();
  }
  view.nodeDOM(atom)?.scrollIntoView?.({ block: 'nearest' });
}

export function footnotePlugin() {
  const stash = new Map();
  return new Plugin({
    key,
    state: {
      init: (_c, state) => ({ ...build(state.doc), stash }),
      apply: (tr, v) => (tr.docChanged ? { ...build(tr.doc), stash } : v),
    },
    appendTransaction(trs, old, state) {
      if (trs.some((x) => x.getMeta('preventUpdate'))) { stash.clear(); return null; } // 문서를 새로 불러옴
      if (trs.some((x) => x.getMeta('history$'))) return null; // 되돌리기는 그대로
      return pairUp(trs, old, state, stash);
    },
    props: {
      handleKeyDown(view, e) {
        if (!view.editable || view.composing || e.isComposing || e.shiftKey) return false;
        if (!(e.key === 'Backspace' || e.key === 'Delete' || (e.key === 'ArrowLeft' && !e.ctrlKey && !e.metaKey && !e.altKey))) return false;
        return footnoteKey(view.state, view.dispatch.bind(view), e.key);
      },
      transformPasted: (slice, view) => (view.dragging ? slice : renamePasted(slice, view.state.doc, stash.keys())),
      decorations: (state) => key.getState(state).deco,
      handleClickOn(view, _pos, node, nodePos, event) {
        if (node.type.name !== 'footnoteRef' || event.button !== 0 || event.shiftKey) return false;
        const s = key.getState(view.state);
        const { id } = node.attrs;
        if (s.defs.some((d) => d.pos === nodePos)) {
          const ref = s.refs.find((r) => r.id === id);
          if (ref) go(view, ref.pos + 1, ref.pos);
          return !!ref;
        }
        const def = s.defs.find((d) => d.id === id);
        if (def) go(view, def.end, def.pos);
        else if (view.editable) { view.dispatch(addDef(view.state.tr, view.state.schema, id)); view.focus(); }
        return true;
      },
    },
  });
}

export const FootnoteRef = Node.create({
  name: 'footnoteRef',
  priority: 200, // 지우기 키를 목록·문단보다 먼저 본다
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() { return { id: { default: '1', parseHTML: (el) => el.getAttribute('data-fn'), renderHTML: (a) => ({ 'data-fn': a.id }) } }; },
  parseHTML: () => [{ tag: 'sup[data-fn]' }],
  renderHTML: ({ HTMLAttributes }) => ['sup', HTMLAttributes],
  renderText: ({ node }) => `[^${node.attrs.id}]`,
  markdownTokenName: 'footnoteRef',
  markdownTokenizer: {
    name: 'footnoteRef',
    level: 'inline',
    start: (src) => src.indexOf('[^'),
    tokenize(src) {
      const m = REF_RE.exec(src);
      return m ? { type: 'footnoteRef', raw: m[0], text: m[1] } : undefined;
    },
  },
  parseMarkdown: (token, helpers) => helpers.createNode('footnoteRef', { id: token.text }),
  renderMarkdown: (node) => `[^${node.attrs.id}]`,
  addKeyboardShortcuts() {
    return { 'Ctrl-Alt-f': () => insertFootnote(this.editor) }; // Word 와 같은 키
  },
  addInputRules() {
    return [new InputRule({
      find: /\[\^([^[\]\s]+)\]$/,
      handler: ({ state, range, match }) => { state.tr.replaceWith(range.from, range.to, this.type.create({ id: match[1] })); },
    })];
  },
  addProseMirrorPlugins() { return [footnotePlugin()]; },
});
