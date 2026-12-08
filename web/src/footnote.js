// 각주: md 는 본문 `문장[^1]` + 줄 앞 `[^1]: 내용` 그대로. 화면에서는 [^1] 을 글자 하나처럼 다루는 노드로 두고,
// 본문에 나온 순서대로 번호를 매겨 보여 준다 (md 의 이름은 바꾸지 않음). Word 내보내기(app/export.py)도 같은 순서.
import { InputRule, Node } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

const REF_RE = /^\[\^([^[\]\s]+)\](?!\()/;

/** 문서의 각주. refs: 본문의 번호 [{pos, id, joined(바로 앞도 번호)}], defs: 내용 [{pos, id, end, block, blockEnd, text}], num: {id: 번호} */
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
          cur = { pos: at, id: child.attrs.id, end: at, block: pos, blockEnd: pos + node.nodeSize, text: '', first: !prev };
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
export function nextFootnoteId({ refs, defs }) {
  return String(Math.max(0, ...[...refs, ...defs].map((x) => (/^\d+$/.test(x.id) ? Number(x.id) : 0))) + 1);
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
      : { class: cls + ' fn-missing', 'data-n': r.id, title: '각주 내용이 없습니다 — 누르면 문서 끝에 만듭니다' });
  }
  const seen = new Set();
  for (const d of s.defs) {
    const n = s.num.get(d.id);
    note(d.pos, { class: 'fn-label' + (n ? '' : ' fn-missing'), 'data-n': String(n || d.id), title: n ? '누르면 본문의 각주 자리로' : '본문에 이 각주 번호가 없습니다' });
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

/** 각주 내용 줄을 만들고 그 자리에 커서 (첫 각주는 문서 끝) */
function addDef(tr, schema, id) {
  const para = schema.nodes.paragraph.create(null, [schema.nodes.footnoteRef.create({ id }), schema.text(': ')]);
  let at = defPlace(tr.doc, id);
  if (at == null) {
    const last = tr.doc.lastChild;
    at = tr.doc.content.size;
    // 끝의 빈 줄은 그 자리를 쓴다
    if (last?.type.name === 'paragraph' && !last.childCount && tr.doc.childCount > 1) { tr.delete(at - last.nodeSize, at); at -= last.nodeSize; }
  }
  tr.insert(at, para);
  return tr.setSelection(TextSelection.create(tr.doc, at + para.nodeSize - 1)).scrollIntoView();
}

/** /각주: 커서 자리에 번호를 넣고 내용 줄로 이동 */
export function insertFootnote(editor) {
  const { state, view } = editor;
  const { $from, from, to } = state.selection;
  if (!$from.parent.isTextblock || $from.parent.type.spec.code) return false;
  const s = scanFootnotes(state.doc);
  if (s.defs.some((d) => from > d.pos && from <= d.end)) return false; // 각주 안의 각주는 만들지 않음
  const id = nextFootnoteId(s);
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

export const FootnoteRef = Node.create({
  name: 'footnoteRef',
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
  addProseMirrorPlugins() {
    return [new Plugin({
      key,
      state: {
        init: (_c, state) => build(state.doc),
        apply: (tr, v) => (tr.docChanged ? build(tr.doc) : v),
      },
      props: {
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
    })];
  },
});
