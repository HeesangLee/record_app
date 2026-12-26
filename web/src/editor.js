// TipTap 편집기 구성 (1단계 테스트에서 선정)
import { Editor, Extension, InputRule, Node, mergeAttributes, nodeInputRule } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Blockquote from '@tiptap/extension-blockquote';
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight';
import { createLowlight, common } from 'lowlight';
import powershell from 'highlight.js/lib/languages/powershell';
import dos from 'highlight.js/lib/languages/dos';
import { Markdown } from '@tiptap/markdown';
import { TaskList, TaskItem } from '@tiptap/extension-list';
import { docTodos } from './doctodos.js';
import { TableKit, TableCell, TableHeader } from '@tiptap/extension-table';
import Image, { inputRegex as imageInputRegex } from '@tiptap/extension-image';
import Link from '@tiptap/extension-link';
import { Placeholder } from '@tiptap/extensions';
import { NodeSelection, Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { autoSymbol } from './symbols.js';
import { attachSlash } from './slash.js';
import { h, escapeHtml, openMenu } from './ui.js';
import { isExternal, joinRel, K, safeDecode } from './api.js';
import { buildRegex, findAll, expandReplacement, preserveCase, MAX_MATCHES } from './findcore.js';
import { chipText, describe, describeTitle, linkIcon } from './linkfmt.js';
import { calcLines, formatNumber } from './calc.js';
import { captionKind, captionSide } from './caption.js';
import { mdTextExtensions } from './mdtext.js';
import { insertFootnote } from './footnote.js';
import { CopyText } from './copytext.js';
import { TableFit, noColwidth } from './tablefit.js';
import { Memo, memoApi, filterAnchors } from './memo.js';
import { splitAlt, joinAlt, toPx, IMG_SIZES } from './imgsize.js';

/** 현재 문서 폴더 (records 기준, 예: "notes") — 이미지 상대경로 표시용 */
export const ctx = { docDir: 'notes', base: '/rec/' };

/** [사본 첨부]를 보일 링크: 웹·문서(md)·#·이미 attachments/assets 안의 것이 아닌 파일 링크 */
function copyableLink(href) {
  if (!href || href.startsWith('#') || /^(https?|mailto):/i.test(href)) return false;
  const plain = safeDecode(href.split('#')[0]);
  if (/\.md$/i.test(plain) || /[\\/]$/.test(plain)) return false;
  if (isExternal(href)) return true; // D:\…, file://… (기록 폴더 밖)
  const rel = joinRel(ctx.docDir, plain);
  return !(rel && /^(attachments|assets)\//.test(rel));
}

/** 기록 폴더 안의 노트(md)를 가리키는 링크인지 → [새 탭] */
function isNoteLink(href) {
  if (!href || href.startsWith('#') || isExternal(href)) return false;
  const plain = safeDecode(href.split('#')[0]);
  return /\.md$/i.test(plain) && joinRel(ctx.docDir, plain) != null;
}

export function recUrl(src) {
  if (!src || isExternal(src) || src.startsWith('/') || src.startsWith('#')) return src;
  const rel = joinRel(ctx.docDir, safeDecode(src.split('#')[0]));
  if (rel == null) return src;
  return ctx.base + rel.split('/').map(encodeURIComponent).join('/');
}

const SPLIT_LIMIT = 95 * 1024 * 1024; // 노트 백업이 빼는 크기 (app/backup.py MAX_FILE_BYTES)
// md에는 ../assets/x.png 그대로 저장, 화면에는 /rec/assets/x.png 로 표시. 보이는 폭은 설명 뒤에 `![설명|400](…)`
const RecImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      src: { default: null, parseHTML: (el) => el.getAttribute('data-src') || el.getAttribute('src') },
      width: { default: null, parseHTML: (el) => toPx(el.getAttribute('width')) },
      height: { default: null, parseHTML: () => null }, // 높이는 폭에 맞춰 비율대로 (md의 400x300 은 저장할 때만 지킴)
    };
  },
  parseMarkdown: (token, helpers) => helpers.createNode('image', { src: token.href, title: token.title, ...splitAlt(token.text) }),
  renderMarkdown: (node) => {
    const { src, alt, title, width, height } = node.attrs || {};
    return `![${joinAlt(alt, width, height)}](${src ?? ''}${title ? ` "${title}"` : ''})`;
  },
  addInputRules() {
    return [nodeInputRule({
      find: imageInputRegex,
      type: this.type,
      getAttributes: (m) => ({ src: m[3], title: m[4], ...splitAlt(m[2]) }),
    })];
  },
  renderHTML({ HTMLAttributes }) {
    const src = HTMLAttributes.src || '';
    return ['img', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, { src: recUrl(src), 'data-src': src })];
  },
}).configure({ inline: true, allowBase64: false });

// 링크 뒤에 이어 친 글자가 링크에 붙지 않게
const PlainLink = Link.extend({ inclusive: () => false }).configure({
  openOnClick: false,
  autolink: true,
  linkOnPaste: true,
  protocols: ['file'],
});

// 기획서 3.2: 글머리 목록 안에서 `[ ] ` / `[] ` → 체크박스 (TipTap 기본은 미지원)
// 글을 칠 때 --> 를 → 로 (목록·예외는 symbols.js). 코드 안은 편집기가 알아서 건너뜀, 바뀐 직후 Backspace 는 친 그대로 되돌림
let autoSymbolsOn = true;
const AutoSymbols = Extension.create({
  name: 'autoSymbols',
  addInputRules() {
    return [new InputRule({
      find: (text) => {
        const m = autoSymbolsOn ? autoSymbol(text) : null;
        return m && { index: m.index, text: m.text, data: { to: m.to } };
      },
      handler: ({ state, range, match }) => { state.tr.insertText(match.data.to, range.from, range.to); },
    })];
  },
});

const BulletToTask = Extension.create({
  name: 'bulletToTask',
  priority: 1000,
  addInputRules() {
    return [new InputRule({
      find: /^\s*\[( |x)?\]\s$/,
      handler: ({ state, range, match, chain }) => {
        const $from = state.selection.$from;
        if ($from.depth < 3) return null;
        const item = $from.node(-1);
        const list = $from.node(-2);
        if (item.type.name !== 'listItem' || list.type.name !== 'bulletList') return null;
        // 입력 규칙 트랜잭션 안에서는 liftListItem이 실패해 목록 전체가 바뀐다 → 글자만 지우고 변환은 바로 다음 트랜잭션에서
        chain().deleteRange(range).run();
        const editor = this.editor;
        const multi = list.childCount > 1;
        const checked = match[1] === 'x';
        setTimeout(() => {
          // 한 체인으로 묶으면 마지막 항목에서 lift가 실패해 목록 전체가 바뀌므로 따로 실행
          if (multi) editor.commands.liftListItem('listItem');
          editor.commands.toggleTaskList();
          if (checked) editor.commands.updateAttributes('taskItem', { checked: true });
        }, 0);
      },
    })];
  },
});

// md 안의 HTML 블록(<details> 등)은 편집기 스키마로 옮기면 내용이 깨지므로 원문 그대로 보관·표시
const RawHtml = Node.create({
  name: 'rawHtml',
  group: 'block',
  atom: true,
  selectable: true,
  addAttributes() { return { html: { default: '' } }; },
  parseHTML() { return [{ tag: 'div[data-raw-html]', getAttrs: (el) => ({ html: el.getAttribute('data-raw-html') || '' }) }]; },
  renderHTML({ node }) {
    return ['div', { 'data-raw-html': node.attrs.html, class: 'raw-html', title: 'HTML 원문 (편집기에서는 수정하지 않고 그대로 저장)' }, node.attrs.html];
  },
  markdownTokenName: 'html',
  parseMarkdown: (token, helpers) => helpers.createNode('rawHtml', { html: String(token.raw ?? token.text ?? '').replace(/\n+$/, '') }),
  renderMarkdown: (node) => node.attrs.html,
});

// 끊긴 링크 표시: 대상 파일·문서가 없는 링크와 그림에 빨간 표시 (목록은 서버가 확인해 setBrokenLinks 로 넘김)
// ---------- 문서 안 찾기·바꾸기 ----------
// 문단·제목·표 칸·코드 블록 등 글자 덩어리(textblock)마다 찾는다 (덩어리를 넘는 일치는 찾지 않음).
// 찾은 곳은 노란 강조, 지금 위치는 진한 강조. 문서가 바뀌면 다시 찾는다.
const findKey = new PluginKey('find');
const FIND_EMPTY = { query: '', opts: {}, matches: [], cur: -1, error: '', deco: DecorationSet.empty, limited: false };
function collectMatches(doc, re) {
  const out = [];
  if (!re) return out;
  doc.descendants((node, pos) => {
    if (out.length >= MAX_MATCHES) return false;
    if (!node.isTextblock) return true;
    const text = node.textBetween(0, node.content.size, undefined, '\ufffc'); // 그림 등은 한 글자로 (위치가 1:1)
    for (const x of findAll(text, re, MAX_MATCHES - out.length)) out.push({ from: pos + 1 + x.from, to: pos + 1 + x.to, m: x.m });
    return false;
  });
  return out;
}
const firstAt = (matches, pos) => { const i = matches.findIndex((x) => x.from >= pos); return matches.length ? (i < 0 ? 0 : i) : -1; };
const FindHighlight = Extension.create({
  name: 'findHighlight',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: findKey,
      state: {
        init: () => FIND_EMPTY,
        apply(tr, old, _oldState, state) {
          const meta = tr.getMeta(findKey);
          if (meta?.clear) return FIND_EMPTY;
          if (!meta && (!tr.docChanged || !old.query)) {
            return tr.docChanged ? { ...old, deco: old.deco.map(tr.mapping, tr.doc) } : old;
          }
          const st = { ...old, ...(meta || {}) };
          const { re, error } = buildRegex(st.query, st.opts);
          const matches = collectMatches(state.doc, re);
          let cur;
          if (meta && 'cur' in meta) cur = meta.cur;
          else if (meta) cur = firstAt(matches, meta.from ?? state.selection.from); // 새로 찾기: 커서 뒤 첫 일치
          else cur = firstAt(matches, old.matches[old.cur] ? tr.mapping.map(old.matches[old.cur].from) : 0); // 고친 뒤: 그 자리 다음
          if (cur >= matches.length) cur = matches.length ? 0 : -1;
          const deco = DecorationSet.create(state.doc, matches.map((x, i) => Decoration.inline(x.from, x.to, { class: i === cur ? 'find-hit find-cur' : 'find-hit' })));
          return { query: st.query, opts: st.opts, matches, cur, error, deco, limited: matches.length >= MAX_MATCHES };
        },
      },
      props: { decorations: (state) => findKey.getState(state).deco },
    })];
  },
});

// ---------- 링크 날짜 (화면에만, md 그대로) ----------
// 서버가 준 링크 대상별 날짜 {href: {kind, created, updated, newer …}}와 설정 {inline, format, newer_mark}으로
// 링크 끝에 작은 회색 칩(12-04 · 3일 전)과 '이 노트를 고친 뒤 바뀜' ● 을 붙인다. 링크 말풍선도 이 값을 쓴다.
const linkDatesKey = new PluginKey('linkDates');
const LinkDates = Extension.create({
  name: 'linkDates',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: linkDatesKey,
      state: {
        init: () => ({ info: {}, opts: { inline: 'off', format: 'date', newer_mark: true } }),
        apply: (tr, v) => tr.getMeta(linkDatesKey) || v,
      },
      props: {
        decorations(state) {
          const { info, opts } = linkDatesKey.getState(state);
          if (!info || (opts.inline === 'off' && !opts.newer_mark)) return null;
          const decos = [];
          state.doc.descendants((node, pos) => {
            if (!node.isTextblock) return true;
            // 같은 링크가 이어진 글자 덩어리(굵게 섞임 등)의 끝 자리에 하나만
            let run = null;
            const flush = () => {
              if (!run) return;
              const it = info[run.href];
              if (it && it.kind !== 'missing') {
                const chip = opts.inline !== 'off' ? chipText(it, opts.inline, opts.format) : '';
                const dot = opts.newer_mark && it.newer;
                if (chip || dot) {
                  decos.push(Decoration.widget(run.end, () => {
                    const el = document.createElement('span');
                    el.className = 'link-date' + (dot ? ' newer' : '');
                    el.contentEditable = 'false';
                    el.textContent = (dot ? '● ' : '') + chip;
                    el.title = (dot ? '이 노트를 마지막으로 고친 뒤 바뀌었습니다\n' : '') + (describe(it) + '\n' + describeTitle(it)).trim();
                    return el;
                  }, { side: 1, ignoreSelection: true, key: `ld:${run.href}:${chip}:${dot}` }));
                }
              }
              run = null;
            };
            node.forEach((child, offset) => {
              // 그림·줄바꿈은 글자가 아님 → null (false 로 두면 false?.attrs.href 에서 오류가 나 화면이 앞 문서에 멈춤)
              const m = child.isText ? child.marks.find((x) => x.type.name === 'link') : null;
              const href = m?.attrs?.href;
              if (run && href !== run.href) flush();
              if (href) {
                if (!run) run = { href, end: 0 };
                run.end = pos + 1 + offset + child.nodeSize;
              }
            });
            flush();
            return false;
          });
          return decos.length ? DecorationSet.create(state.doc, decos) : null;
        },
      },
    })];
  },
});

// ---------- 링크 종류 아이콘 (화면에만, md 그대로) ----------
// 링크 첫 글자 덩어리에 data-ico 를 달고 CSS(::before)가 그린다. 폴더인지는 링크 날짜와 함께 온 종류(kind)로 확인.
const linkIconsKey = new PluginKey('linkIcons');
let iconOpts = {}; // 설정 {notes, web}: 편집기와 읽기 전용 보기가 함께 씀
function linkIconDecos(doc, info) {
  const decos = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    let prev = null;
    node.forEach((child, offset) => {
      const href = (child.isText && child.marks.find((x) => x.type.name === 'link')?.attrs?.href) || null;
      if (href && href !== prev) {
        const ico = linkIcon(href, info[href]?.kind, iconOpts);
        const from = pos + 1 + offset;
        if (ico) decos.push(Decoration.inline(from, from + child.nodeSize, { class: 'link-ico', 'data-ico': ico }));
      }
      prev = href;
    });
    return false;
  });
  return DecorationSet.create(doc, decos);
}
const LinkIcons = Extension.create({
  name: 'linkIcons',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: linkIconsKey,
      state: {
        init: (_c, state) => ({ info: {}, deco: linkIconDecos(state.doc, {}) }),
        apply(tr, v) {
          const info = tr.getMeta(linkDatesKey)?.info || v.info;
          if (!tr.docChanged && info === v.info && !tr.getMeta(linkIconsKey)) return v;
          return { info, deco: linkIconDecos(tr.doc, info) };
        },
      },
      props: { decorations: (state) => linkIconsKey.getState(state).deco },
    })];
  },
});

// ---------- 그림·표 캡션 (화면에만, md 는 보통 문단) ----------
/** 캡션을 달 수 있는 블록: 그림이 든 문단·다이어그램 → '그림', 표 → '표' */
function captionTarget(node) {
  if (!node) return null;
  if (node.type.name === 'table') return '표';
  if (node.type.name === 'codeBlock') return (node.attrs.language || '').toLowerCase() === 'mermaid' ? '그림' : null;
  let image = false;
  if (node.type.name === 'paragraph') node.forEach((x) => { if (x.type.name === 'image') image = true; });
  return image ? '그림' : null;
}
/** parent 의 i번째 문단이 캡션이면 'above' | 'below' */
function captionAt(parent, i) {
  const node = parent.maybeChild(i);
  if (node?.type.name !== 'paragraph' || captionTarget(node)) return null;
  const kind = captionKind(node.textContent);
  return kind && captionSide(kind, captionTarget(parent.maybeChild(i - 1)), captionTarget(parent.maybeChild(i + 1)));
}
function captionDecos(doc) {
  const decos = [];
  doc.descendants((node, pos, parent, i) => {
    if (node.type.name === 'table') return false; // 칸 안은 보지 않음
    if (!node.isTextblock) return true;
    const side = captionAt(parent, i);
    if (side) decos.push(Decoration.node(pos, pos + node.nodeSize, { class: `cap cap-${side}` }));
    return false;
  });
  return DecorationSet.create(doc, decos);
}
const captionKey = new PluginKey('captions');
const Captions = Extension.create({
  name: 'captions',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: captionKey,
      state: {
        init: (_c, state) => captionDecos(state.doc),
        apply: (tr, deco) => (tr.docChanged ? captionDecos(tr.doc) : deco),
      },
      props: { decorations: (state) => captionKey.getState(state) },
    })];
  },
});

// ---------- 표 열 맞춤 ----------
// md 의 맞춤(`:---:`)은 열마다 하나 → 행을 추가하거나 옮겨 칸의 맞춤이 어긋나면 첫 줄에 맞춘다
const TableAlign = Extension.create({
  name: 'tableAlign',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: new PluginKey('tableAlign'),
      appendTransaction(trs, _old, state) {
        if (!trs.some((x) => x.docChanged)) return null;
        const tr = state.tr;
        state.doc.descendants((node, pos) => {
          if (node.type.name !== 'table') return !node.isTextblock;
          const want = [];
          node.firstChild?.forEach((cell) => want.push(cell.attrs.align || null));
          node.forEach((row, off, r) => r && row.forEach((cell, o, i) => {
            if ((cell.attrs.align || null) !== (want[i] ?? null)) tr.setNodeAttribute(pos + 1 + off + 1 + o, 'align', want[i] ?? null);
          }));
          return false;
        });
        return tr.docChanged ? tr : null;
      },
    })];
  },
});

const brokenKey = new PluginKey('brokenLinks');
const BROKEN_TITLE = '대상 파일이 없습니다 (옮겼거나 지웠을 수 있음)';
const BrokenLinks = Extension.create({
  name: 'brokenLinks',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: brokenKey,
      state: {
        init: () => new Set(),
        apply: (tr, set) => tr.getMeta(brokenKey) || set,
      },
      props: {
        decorations(state) {
          const set = brokenKey.getState(state);
          if (!set || !set.size) return null;
          const decos = [];
          state.doc.descendants((node, pos) => {
            if (node.isText) {
              const m = node.marks.find((x) => x.type.name === 'link' && set.has(x.attrs.href));
              if (m) decos.push(Decoration.inline(pos, pos + node.nodeSize, { class: 'link-broken', title: BROKEN_TITLE }));
            } else if (node.type.name === 'image' && set.has(node.attrs.src)) {
              decos.push(Decoration.node(pos, pos + node.nodeSize, { class: 'img-broken', title: BROKEN_TITLE }));
            }
          });
          return DecorationSet.create(state.doc, decos);
        },
      },
    })];
  },
});

// 할 일 마감일 `📅 2026-12-03`: 체크 안 한 할 일이면 지남·오늘·7일 안을 색으로 표시 (md 는 그대로)
export const DUE_RE = /[ \t]*\u{1F4C5}\uFE0F?[ \t]*(\d{4}-\d{2}-\d{2})/u;
const DUE_RE_G = /\u{1F4C5}\uFE0F?[ \t]*(\d{4}-\d{2}-\d{2})/gu;
/** 마감일 상태: past · today · soon(7일 안) · later */
export function dueState(due, today = nowStrings().today) {
  if (!due) return '';
  if (due < today) return 'past';
  if (due === today) return 'today';
  const days = (new Date(due) - new Date(today)) / 86400000;
  return days <= 7 ? 'soon' : 'later';
}
// 할 일 완료일 `✅ 2026-11-28`: 편집기에서 체크하면 줄 끝에 오늘 날짜를 붙이고, 체크를 풀면 지운다 (Obsidian Tasks 표기)
export const DONE_RE = /[ \t]*\u2705\uFE0F?[ \t]*(\d{4}-\d{2}-\d{2})/u;
const DONE_RE_G = /\u2705\uFE0F?[ \t]*(\d{4}-\d{2}-\d{2})/gu;
// 우선순위·반복 (Obsidian Tasks 표기). 서버 app/mdfile.py 와 같은 규칙
export const PRIO_OPTIONS = [
  { mark: '\u{1F53A}', label: '매우 높음', level: 5 },
  { mark: '\u23EB', label: '높음', level: 4 },
  { mark: '\u{1F53C}', label: '보통', level: 3 },
  { mark: '\u{1F53D}', label: '낮음', level: 1 },
  { mark: '\u23EC', label: '매우 낮음', level: 0 },
];
export const PRIO_NONE = 2;
const PRIO_RE = /[ \t]*(\u{1F53A}|\u23EB|\u{1F53C}|\u{1F53D}|\u23EC)\uFE0F?/u;
const PRIO_RE_G = /(\u{1F53A}|\u23EB|\u{1F53C}|\u{1F53D}|\u23EC)\uFE0F?/gu;
const REPEAT_RE = /[ \t]*\u{1F501}\uFE0F?[ \t]*(every[^\u{1F4C5}\u2705\u{1F53A}\u23EB\u{1F53C}\u{1F53D}\u23EC\u{1F501}\u231B\n]*)/u;
const REPEAT_RE_G = /\u{1F501}\uFE0F?[ \t]*every[^\u{1F4C5}\u2705\u{1F53A}\u23EB\u{1F53C}\u{1F53D}\u23EC\u{1F501}\u231B\n]*/gu;
// \uAE30\uB2E4\uB9AC\uB294 \uC77C `\u231B 2026-12-01`: \uADF8\uB0A0\uBD80\uD130 \uB0A8\uC758 \uD68C\uC2E0\u00B7\uC790\uB8CC\uB97C \uAE30\uB2E4\uB9AC\uB294 \uC911 (\uC11C\uBC84 mdfile.WAIT_RE \uC640 \uAC19\uC740 \uADDC\uCE59)
const WAIT_RE = /[ \t]*\u231B\uFE0F?[ \t]*(\d{4}-\d{2}-\d{2})/u;
const WAIT_RE_G = /\u231B\uFE0F?[ \t]*(\d{4}-\d{2}-\d{2})/gu;
export const REPEAT_OPTIONS = [
  { rule: 'every day', label: '매일' }, { rule: 'every weekday', label: '평일(월~금)' }, { rule: 'every week', label: '매주' },
  { rule: 'every 2 weeks', label: '2주마다' }, { rule: 'every month', label: '매월' }, { rule: 'every 3 months', label: '3개월마다' },
  { rule: 'every year', label: '매년' },
];
export function prioLabel(level) { return PRIO_OPTIONS.find((p) => p.level === level) || null; }
/** every 2 weeks → 2주마다, every weekday → 평일 */
export function repeatLabel(rule) {
  const m = /^every (?:(\d+) )?(day|days|week|weeks|month|months|year|years|weekday)$/.exec((rule || '').trim());
  if (!m) return rule || '';
  const n = Number(m[1] || 1);
  const u = m[2].replace(/s$/, '');
  if (u === 'weekday') return '평일';
  const one = { day: '매일', week: '매주', month: '매월', year: '매년' }[u];
  const many = { day: '일마다', week: '주마다', month: '개월마다', year: '년마다' }[u];
  return n === 1 ? one : `${n}${many}`;
}
/** 반복 규칙에서 다음 마감일 (base: 이번 마감일, 없으면 끝낸 날). 모르는 규칙이면 '' */
export function nextRepeatDate(rule, base) {
  const m = /^every (?:(\d+) )?(day|days|week|weeks|month|months|year|years|weekday)$/.exec((rule || '').trim());
  if (!m || !base) return '';
  const n = Number(m[1] || 1);
  const u = m[2].replace(/s$/, '');
  const [y, mo, d] = base.split('-').map(Number);
  let x = new Date(y, mo - 1, d);
  if (u === 'day') x.setDate(x.getDate() + n);
  else if (u === 'week') x.setDate(x.getDate() + 7 * n);
  else if (u === 'weekday') { do { x.setDate(x.getDate() + 1); } while (x.getDay() === 0 || x.getDay() === 6); }
  else {
    const months = u === 'month' ? n : 12 * n;
    const ty = y + Math.floor((mo - 1 + months) / 12), tm = (mo - 1 + months) % 12;
    const last = new Date(ty, tm + 1, 0).getDate();
    x = new Date(ty, tm, Math.min(d, last));
  }
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}
/** 할 일 글 → {base, prio, repeat, due, done} */
export function taskFields(text) {
  const pm = PRIO_RE.exec(text), rm = REPEAT_RE.exec(text), dm = DUE_RE.exec(text), cm = DONE_RE.exec(text), wm = WAIT_RE.exec(text);
  const base = text.replace(new RegExp(REPEAT_RE.source, 'gu'), '').replace(new RegExp(WAIT_RE.source, 'gu'), '').replace(new RegExp(DUE_RE.source, 'gu'), '')
    .replace(new RegExp(DONE_RE.source, 'gu'), '').replace(new RegExp(PRIO_RE.source, 'gu'), '').trim();
  return { base, prio: pm ? pm[1] : '', repeat: rm ? rm[1].trim() : '', wait: wm ? wm[1] : '', due: dm ? dm[1] : '', done: cm ? cm[1] : '' };
}
function composeTask(f) {
  return [f.base, f.prio, f.repeat ? `\u{1F501} ${f.repeat}` : '', f.wait ? `\u231b ${f.wait}` : '', f.due ? `\u{1F4C5} ${f.due}` : '', f.done ? `\u2705 ${f.done}` : '']
    .filter(Boolean).join(' ');
}
/** 반복 할 일을 끝냈을 때 그 아래에 넣을 다음 회차 글 (반복이 아니면 '') */
function nextRepeatText(text, today) {
  const f = taskFields(text);
  if (!f.repeat) return '';
  const due = nextRepeatDate(f.repeat, f.due || f.done || today);
  return due ? composeTask({ ...f, due, done: '', wait: '' }) : '';
}

function taskItems(doc) {
  const out = [];
  doc.descendants((node, pos) => { if (node.type.name === 'taskItem') out.push({ node, pos }); });
  return out;
}
const doneDateKey = new PluginKey('doneDate');
const DueDates = Extension.create({
  name: 'dueDates',
  addProseMirrorPlugins() {
    const doneDate = new Plugin({
      key: doneDateKey,
      // 체크 상태만 바뀐 할 일(글자는 그대로)을 찾아 완료일을 붙이거나 지운다.
      // 문서를 새로 불러온 경우(setContent)나 되돌리기처럼 글자도 함께 바뀐 경우는 건드리지 않는다
      appendTransaction(trs, oldState, newState) {
        if (!trs.some((tr) => tr.docChanged) || trs.some((tr) => tr.getMeta('preventUpdate') || tr.getMeta(doneDateKey))) return null;
        const a = taskItems(oldState.doc), b = taskItems(newState.doc);
        if (a.length !== b.length) return null;
        const flips = [];
        for (let i = 0; i < a.length; i++) {
          if (a[i].node.attrs.checked === b[i].node.attrs.checked) continue;
          if (a[i].node.textContent !== b[i].node.textContent) return null;
          flips.push(b[i]);
        }
        if (!flips.length) return null;
        const today = nowStrings().today;
        const tr = newState.tr.setMeta(doneDateKey, true);
        const { taskItem, paragraph } = newState.schema.nodes;
        for (const { node, pos } of flips.reverse()) {  // 뒤에서부터 고쳐야 앞 위치가 밀리지 않는다
          const para = node.firstChild;
          if (!para || para.type.name !== 'paragraph') continue;
          const start = pos + 2;  // taskItem 시작 + 문단 시작
          const text = para.textBetween(0, para.content.size, undefined, '\uFFFC');
          const m = DONE_RE.exec(text);
          // 반복 할 일(🔁): 체크하면 바로 아래에 다음 회차를 넣고, 체크를 풀면 그렇게 넣은 다음 회차를 뺀다 (이 할 일 뒤쪽을 먼저 고침)
          const after = pos + node.nodeSize;
          if (node.attrs.checked) {
            const nxt = nextRepeatText(para.textContent, today);
            const sib = newState.doc.resolve(after).nodeAfter;
            if (nxt && !(sib && sib.type === taskItem && !sib.attrs.checked && sib.firstChild?.textContent === nxt)) {
              tr.insert(after, taskItem.create({ checked: false }, paragraph.create(null, newState.schema.text(nxt))));
            }
          } else {
            const nxt = nextRepeatText(para.textContent, today);
            const sib = newState.doc.resolve(after).nodeAfter;
            if (nxt && sib && sib.type === taskItem && !sib.attrs.checked && sib.childCount === 1 && sib.firstChild?.textContent === nxt) {
              tr.delete(after, after + sib.nodeSize);
            }
          }
          if (node.attrs.checked) {
            const mark = ` \u2705 ${today}`;
            if (m) tr.insertText(mark, start + m.index, start + m.index + m[0].length);
            else tr.insertText(!text || text.endsWith(' ') ? mark.trimStart() : mark, start + para.content.size);
          } else if (m) {
            tr.delete(start + m.index, start + m.index + m[0].length);
          }
        }
        return tr.docChanged ? tr : null;
      },
    });
    return [doneDate, new Plugin({
      props: {
        decorations(state) {
          const today = nowStrings().today;
          const decos = [];
          state.doc.descendants((node, pos, parent) => {
            if (!node.isText || !/[\u{1F4C5}\u2705\u{1F501}\u{1F53A}\u23EB\u{1F53C}\u{1F53D}\u23EC\u231B]/u.test(node.text)) return;
            if (parent?.type.name !== 'paragraph') return;
            const $p = state.doc.resolve(pos);
            let item = null;
            for (let d = $p.depth; d > 0; d--) if ($p.node(d).type.name === 'taskItem') { item = $p.node(d); break; }
            for (const m of node.text.matchAll(REPEAT_RE_G)) {
              const len = m[0].replace(/\s+$/, '').length;
              decos.push(Decoration.inline(pos + m.index, pos + m.index + len, { class: 'task-repeat', title: `반복: ${repeatLabel(m[0].replace(/^\u{1F501}\uFE0F?\s*/u, '').trim())}` }));
            }
            for (const m of node.text.matchAll(PRIO_RE_G)) {
              const p = PRIO_OPTIONS.find((o) => o.mark === m[1]);
              decos.push(Decoration.inline(pos + m.index, pos + m.index + m[0].length, { class: 'task-prio prio-' + (p?.level ?? 2), title: `우선순위: ${p?.label || ''}` }));
            }
            for (const m of node.text.matchAll(WAIT_RE_G)) {
              const days = Math.max(0, Math.round((new Date(today) - new Date(m[1])) / 86400000));
              decos.push(Decoration.inline(pos + m.index, pos + m.index + m[0].length, {
                class: 'task-wait' + (item && !item.attrs.checked && days >= 7 ? ' long' : ''), title: `기다리는 중: ${m[1]}부터 (${days}일째)` }));
            }
            for (const m of node.text.matchAll(DONE_RE_G)) {
              decos.push(Decoration.inline(pos + m.index, pos + m.index + m[0].length, { class: 'done-date', title: '완료한 날' }));
            }
            for (const m of node.text.matchAll(DUE_RE_G)) {
              const st = item && !item.attrs.checked ? dueState(m[1], today) : 'done';
              decos.push(Decoration.inline(pos + m.index, pos + m.index + m[0].length, {
                class: `due due-${st}`,
                title: { past: '마감일이 지났습니다', today: '오늘 마감', soon: '7일 안에 마감', later: '마감일', done: '마감일' }[st],
              }));
            }
          });
          return DecorationSet.create(state.doc, decos);
        },
      },
    })];
  },
});

// 사람 언급 `@이름`: 글자 모양만 바꿔 보여 준다 (md 는 그대로). 코드 안은 제외
const MENTION_RE_G = /(?<![\p{L}\p{N}_@./])@([0-9A-Za-z\uac00-\ud7a3_][0-9A-Za-z\uac00-\ud7a3_.\-]{0,29})/gu;
const Mentions = Extension.create({
  name: 'mentions',
  addProseMirrorPlugins() {
    return [new Plugin({
      props: {
        decorations(state) {
          const decos = [];
          state.doc.descendants((node, pos, parent) => {
            if (node.type.name === 'codeBlock') return false;
            if (!node.isText || !node.text.includes('@') || node.marks.some((m) => m.type.name === 'code')) return;
            for (const m of node.text.matchAll(MENTION_RE_G)) {
              const name = m[1].replace(/[.\-]+$/, '');
              const len = 1 + name.length;
              decos.push(Decoration.inline(pos + m.index, pos + m.index + len, { class: 'mention', 'data-name': name, title: `@${name} — ${K('Mod+클릭')}: 이 사람 모아보기` }));
            }
          });
          return DecorationSet.create(state.doc, decos);
        },
      },
    })];
  },
});

/** 문서 안 링크·그림 대상 원문 목록 (끊긴 링크 확인용) */
function linkTargets(doc) {
  const out = new Set();
  doc.descendants((node) => {
    if (node.isText) for (const m of node.marks) if (m.type.name === 'link' && m.attrs.href) out.add(m.attrs.href);
    if (node.type.name === 'image' && node.attrs.src) out.add(node.attrs.src);
  });
  return [...out];
}

// 콜아웃(강조 상자): md 표준 확장 문법 `> [!note] 제목` (GitHub·Obsidian 과 같음). 인용 블록에 종류 속성을 붙인 것
export const CALLOUTS = [
  { key: 'note', label: '메모' },
  { key: 'tip', label: '팁' },
  { key: 'important', label: '중요' },
  { key: 'warning', label: '주의' },
  { key: 'caution', label: '경고' },
  // 결정·질문 모아보기(사이드바 '결정·질문')에 모이는 상자. 질문에 답을 받으면 '답 받음'으로 바꾼다
  { key: 'decision', label: '결정' },
  { key: 'question', label: '질문' },
  { key: 'answered', label: '답 받음' },
];
const DECISION_KEYS = ['decision', 'question', 'answered'];
const calloutLabel = (k) => CALLOUTS.find((c) => c.key === k)?.label || k;
const CALLOUT_RE = /^\[!([A-Za-z]+)\][ \t]*([^\n]*)(\n|$)/;

const Callout = Blockquote.extend({
  addAttributes() {
    return {
      callout: { default: null, parseHTML: (el) => el.getAttribute('data-callout') || null, renderHTML: () => ({}) },
      calloutTitle: { default: '', parseHTML: (el) => el.getAttribute('data-callout-title') || '', renderHTML: () => ({}) },
    };
  },
  renderHTML({ node, HTMLAttributes }) {
    const { callout, calloutTitle } = node.attrs;
    const extra = callout ? { 'data-callout': callout, 'data-callout-title': calloutTitle || '', 'data-label': calloutTitle ? (DECISION_KEYS.includes(callout) ? `${calloutLabel(callout)} · ${calloutTitle}` : calloutTitle) : calloutLabel(callout) } : {};
    return ['blockquote', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, extra), 0];
  },
  parseMarkdown: (token, helpers) => {
    const parse = helpers.parseBlockChildren ?? helpers.parseChildren;
    let kids = token.tokens || [];
    let attrs;
    const p = kids[0];
    const m = p && p.type === 'paragraph' && CALLOUT_RE.exec(p.text || '');
    if (m) {
      attrs = { callout: m[1].toLowerCase(), calloutTitle: m[2].trim() };
      // 첫 문단 앞의 `[!종류] 제목` 줄만 떼어 내고 나머지 글자·서식 토큰은 그대로 둔다
      const cut = m[0].length;
      const inl = [...(p.tokens || [])];
      let rest = cut;
      while (rest > 0 && inl.length) {
        const t = inl[0];
        const len = (t.raw || '').length;
        if (len <= rest) { inl.shift(); rest -= len; } else {
          inl[0] = { ...t, raw: t.raw.slice(rest), text: (t.text ?? t.raw).slice(rest) };
          rest = 0;
        }
      }
      kids = inl.length ? [{ ...p, raw: p.raw.slice(cut), text: p.text.slice(cut), tokens: inl }, ...kids.slice(1)] : kids.slice(1);
    }
    let children = parse(kids);
    if (!children.length) children = [helpers.createNode('paragraph', undefined, [])];
    return helpers.createNode('blockquote', attrs, children);
  },
  renderMarkdown: (node, h) => {
    const prefix = '>';
    const result = [];
    (node.content || []).forEach((child, index) => {
      const md = h.renderChild?.(child, index) ?? h.renderChildren([child]);
      result.push(md.split('\n').map((line) => (line.trim() === '' ? prefix : `${prefix} ${line}`)).join('\n'));
    });
    const body = result.join(`\n${prefix}\n`);
    const { callout, calloutTitle } = node.attrs || {};
    if (!callout) return body;
    const head = `${prefix} [!${callout}]${calloutTitle ? ' ' + calloutTitle : ''}`;
    return body ? `${head}\n${body}` : head;
  },
});

export const CODE_LANGS = ['', 'mermaid', 'calc', 'python', 'javascript', 'typescript', 'bash', 'powershell', 'bat', 'json', 'yaml', 'sql',
  'html', 'css', 'xml', 'c', 'cpp', 'csharp', 'java', 'kotlin', 'go', 'rust', 'php', 'ruby', 'swift', 'r', 'lua',
  'ini', 'diff', 'makefile', 'markdown', 'text'];

// 코드 색상(문법 강조): highlight.js 주요 언어 + PowerShell·배치파일. 저장되는 md는 그대로 ```언어
const lowlight = createLowlight(common);
lowlight.register({ powershell, dos });
lowlight.registerAlias({ dos: ['bat', 'cmd'], plaintext: ['text', 'txt'] });
/** 설정 창 미리보기용: 코드 → 색칠된 HTML */
// ---------- 제목 아래 접기 · 제목·할 일 사이 이동 ----------
// 접기: 문서 맨 위 단계의 제목(h1~h6)에서 다음 같은·더 높은 단계 제목 전까지를 숨긴다 (장식만, md는 그대로).
// 접힌 제목의 위치는 편집해도 따라가고(mapping), 화면은 제목 글자+순번 키로 이 PC(localStorage)에 기억한다.
const foldKey = new PluginKey('fold');
/** 맨 위 단계 제목들 [{pos, node, level, end}] — end: 이 제목 구역이 끝나는 위치 */
function headingSections(doc) {
  const heads = [];
  doc.forEach((node, pos) => { if (node.type.name === 'heading') heads.push({ pos, node, level: node.attrs.level }); });
  for (let i = 0; i < heads.length; i++) {
    const nx = heads.slice(i + 1).find((x) => x.level <= heads[i].level);
    heads[i].end = nx ? nx.pos : doc.content.size;
  }
  return heads;
}
/** 접힌 구역의 숨긴 범위 [{from, to, pos}] (접힌 구역 안의 다른 접힘은 바깥 것에 묻힘) */
function foldRanges(doc, folds) {
  const out = [];
  let until = -1;
  for (const s of headingSections(doc)) {
    if (s.pos < until || !folds.has(s.pos)) continue;
    const from = s.pos + s.node.nodeSize;
    if (from < s.end) { out.push({ from, to: s.end, pos: s.pos }); until = s.end; }
  }
  return out;
}
function foldDecos(doc, folds) {
  const decos = [];
  const ranges = foldRanges(doc, folds);
  const hidden = (p) => ranges.some((r) => p >= r.from && p < r.to);
  for (const s of headingSections(doc)) {
    if (hidden(s.pos) || s.pos + s.node.nodeSize >= s.end) continue; // 숨은 제목·내용 없는 제목은 버튼 없음
    const folded = ranges.some((r) => r.pos === s.pos);
    decos.push(Decoration.widget(s.pos + 1, () => {
      const b = document.createElement('span');
      b.className = 'fold-btn' + (folded ? ' on' : '');
      b.contentEditable = 'false';
      b.title = folded ? `펼치기 (${K('Ctrl+Shift+]')})` : `이 제목 아래 접기 (${K('Ctrl+Shift+[')})`;
      b.textContent = folded ? '▸' : '▾';
      return b;
    }, { side: -1, key: `fold${folded ? 1 : 0}`, ignoreSelection: true }));
    if (folded) decos.push(Decoration.node(s.pos, s.pos + s.node.nodeSize, { class: 'is-folded' }));
  }
  for (const r of ranges) doc.forEach((child, off) => {
    if (off >= r.from && off < r.to) decos.push(Decoration.node(off, off + child.nodeSize, { class: 'fold-hidden' }));
  });
  return DecorationSet.create(doc, decos);
}
const Folding = Extension.create({
  name: 'folding',
  addStorage() { return { onExtract: null }; },
  addProseMirrorPlugins() {
    return [new Plugin({
      key: foldKey,
      state: {
        init: (_, state) => ({ folds: new Set(), deco: DecorationSet.empty }),
        apply(tr, old, _os, ns) {
          const meta = tr.getMeta(foldKey);
          if (!meta && !tr.docChanged && !tr.selectionSet) return old;
          let folds = new Set();
          if (meta?.set) folds = new Set(meta.set);
          else for (const p of old.folds) {
            const m = tr.mapping.mapResult(p, 1);
            if (!m.deleted && ns.doc.nodeAt(m.pos)?.type.name === 'heading' && ns.doc.resolve(m.pos).depth === 0) folds.add(m.pos);
          }
          if (meta?.toggle != null) { if (folds.has(meta.toggle)) folds.delete(meta.toggle); else folds.add(meta.toggle); }
          if (meta?.unfold != null) folds.delete(meta.unfold);
          // 찾기·이동 등으로 커서가 접힌 곳 안에 들어가면 그 구역을 편다
          if (tr.selectionSet && folds.size) {
            const { from } = ns.selection;
            for (const r of foldRanges(ns.doc, folds)) if (from >= r.from && from < r.to) folds.delete(r.pos);
          }
          const same = folds.size === old.folds.size && [...folds].every((p) => old.folds.has(p));
          if (same && !tr.docChanged && !meta) return old;
          return { folds, deco: folds.size || meta || old.folds.size ? foldDecos(ns.doc, folds) : DecorationSet.empty };
        },
      },
      props: {
        decorations(state) {
          const f = foldKey.getState(state);
          // 접힘이 없어도 버튼(▾)은 보여야 하므로 비어 있으면 그때그때 만든다
          return f.folds.size ? f.deco : foldDecos(state.doc, f.folds);
        },
        handleDOMEvents: {
          mousedown(view, e) {
            const b = e.target.closest?.('.fold-btn');
            if (!b) return false;
            e.preventDefault();
            const $p = view.state.doc.resolve(view.posAtDOM(b, 0));
            const pos = $p.depth ? $p.before(1) : $p.pos;
            if (view.state.doc.nodeAt(pos)?.type.name === 'heading') {
              const tr = view.state.tr.setMeta(foldKey, { toggle: pos });
              const sel = view.state.selection.from;
              const sec = headingSections(view.state.doc).find((s) => s.pos === pos);
              // 접을 구역 안에 커서가 있으면 제목 끝으로 옮긴다 (안 그러면 바로 다시 펴짐)
              if (sec && sel > pos + sec.node.nodeSize && sel < sec.end) tr.setSelection(TextSelection.create(tr.doc, pos + sec.node.nodeSize - 1));
              view.dispatch(tr);
            }
            return true;
          },
        },
      },
    })];
  },
  addKeyboardShortcuts() {
    const ed = this.editor;
    // 커서가 든 구역(바로 위 제목)을 접기·펴기
    const fold = (on) => {
      const { state, view } = ed;
      const from = state.selection.from;
      const secs = headingSections(state.doc).filter((s) => s.pos <= from && from < Math.max(s.end, s.pos + s.node.nodeSize));
      const s = secs[secs.length - 1];
      if (!s) return false;
      const folds = foldKey.getState(state).folds;
      if (on === folds.has(s.pos)) return true;
      const tr = state.tr.setMeta(foldKey, { toggle: s.pos });
      if (on) tr.setSelection(TextSelection.create(tr.doc, s.pos + s.node.nodeSize - 1));
      view.dispatch(tr);
      return true;
    };
    // 다음·이전 제목 또는 체크 안 한 할 일로 (접혀 숨은 것은 건너뜀)
    const jump = (dir) => {
      const { state, view } = ed;
      const hidden = foldRanges(state.doc, foldKey.getState(state).folds);
      const targets = [];
      state.doc.descendants((node, pos) => {
        if (hidden.some((r) => pos >= r.from && pos < r.to)) return false;
        if (node.type.name === 'heading') { targets.push(pos + 1); return false; }
        if (node.type.name === 'taskItem' && !node.attrs.checked) targets.push(pos + 2);
        return !node.isTextblock;
      });
      const { $from } = state.selection;
      const t = dir > 0 ? targets.find((p) => p > $from.end()) : [...targets].reverse().find((p) => p < $from.start());
      if (t == null) return true;
      view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, t)));
      scrollPosNear(view, t);
      return true;
    };
    return {
      'Ctrl-Shift-[': () => fold(true),
      'Ctrl-Shift-]': () => fold(false),
      'Ctrl-Shift-ArrowDown': () => jump(1),
      'Ctrl-Shift-ArrowUp': () => jump(-1),
      // 고른 부분을 새 문서로 빼기 (IntelliJ 'Extract' 와 같은 키) — 화면(main.js)이 처리
      'Ctrl-Alt-m': () => { this.editor.storage.folding.onExtract?.(); return true; },
      'Ctrl-Alt-e': () => { this.editor.storage.folding.onMailCopy?.(); return true; },
    };
  },
});
/** pos 가 화면 밖(또는 가장자리)이면 편집 칸을 스크롤해 위에서 1/3쯤에 둔다 */
function scrollPosNear(view, pos) {
  let r;
  try { r = view.coordsAtPos(pos); } catch { return; }
  let sc = view.dom.parentElement;
  while (sc && sc !== document.body) {
    const oy = getComputedStyle(sc).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && sc.scrollHeight > sc.clientHeight) break;
    sc = sc.parentElement;
  }
  if (!sc || sc === document.body) { sc = document.scrollingElement; }
  const box = sc === document.scrollingElement ? { top: 0, height: window.innerHeight } : sc.getBoundingClientRect();
  if (r.top < box.top + 56 || r.bottom > box.top + box.height - 40) sc.scrollTop += r.top - box.top - box.height / 3;
}
/** 접힌 제목들 → 키 ["2|제목|0", …] (수준|글자|같은 글자 중 순번) */
function foldKeysOf(state) {
  const folds = foldKey.getState(state).folds;
  if (!folds.size) return [];
  const seen = {};
  const out = [];
  for (const s of headingSections(state.doc)) {
    const k = `${s.level}|${s.node.textContent.trim()}`;
    const n = seen[k] = (seen[k] ?? -1) + 1;
    if (folds.has(s.pos)) out.push(`${k}|${n}`);
  }
  return out;
}

export function highlightHtml(code, lang) {
  const esc = (t) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const walk = (n) => (n.type === 'text' ? esc(n.value)
    : `<span class="${(n.properties?.className || []).join(' ')}">${(n.children || []).map(walk).join('')}</span>`);
  return lowlight.highlight(lang, code).children.map(walk).join('');
}

const CodeBlock = CodeBlockLowlight.configure({ lowlight, defaultLanguage: null, HTMLAttributes: { class: 'hljs' } });

export function nowStrings() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const today = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return { today, now: `${today} ${p(d.getHours())}:${p(d.getMinutes())}` };
}

/** 문서 내용을 다루는 공통 확장 (편집기·읽기 전용 보기 함께 사용) */
// ---------- 코드 블록 미리 보기: ```mermaid → 다이어그램, ```calc → 계산 결과 ----------
// md 에는 코드 글자 그대로. 커서가 블록 밖에 있으면 코드는 숨기고 그림·결과만, 블록 안에 들어가면 코드 + 아래 미리 보기.
// 미리 보기를 누르면 코드로 들어간다. Mermaid(약 2.5MB)는 이 블록이 처음 보일 때만 불러온다.
export const PREVIEW_LANGS = ['mermaid', 'calc'];
const isPreviewLang = (l) => PREVIEW_LANGS.includes((l || '').toLowerCase());
const mermaidCache = new Map(); // 테마+코드 → { svg } | { error }
let mermaidLoad = null;
let mermaidSeq = 0;
const darkTheme = () => document.documentElement.dataset.theme === 'dark';
function loadMermaid() {
  if (!mermaidLoad) {
    // 빌드 때 복사해 둔 배포판 파일(/assets/mermaid-버전.min.js)을 <script>로 한 번만 불러온다 (vite.config.js 참고)
    mermaidLoad = new Promise((ok, fail) => {
      if (window.mermaid) { ok(window.mermaid); return; }
      const s = document.createElement('script');
      s.src = __MERMAID_URL__;
      s.onload = () => (window.mermaid ? ok(window.mermaid) : fail(new Error('Mermaid 를 불러오지 못했습니다')));
      s.onerror = () => { mermaidLoad = null; fail(new Error('Mermaid 파일을 불러오지 못했습니다 (' + __MERMAID_URL__ + ')')); };
      document.head.append(s);
    });
  }
  return mermaidLoad.then((mm) => {
    const theme = darkTheme() ? 'dark' : 'default';
    if (mm.__recTheme !== theme) {
      mm.initialize({ startOnLoad: false, securityLevel: 'strict', theme, suppressErrorRendering: true, fontFamily: 'inherit' });
      mm.__recTheme = theme;
    }
    return mm;
  });
}
async function renderMermaid(code) {
  const key = (darkTheme() ? 'd:' : 'l:') + code;
  if (mermaidCache.has(key)) return mermaidCache.get(key);
  let out;
  try {
    const mm = await loadMermaid();
    const { svg } = await mm.render(`rec-mermaid-${++mermaidSeq}`, code);
    out = { svg };
  } catch (e) {
    out = { error: String(e?.message || e).split('\n').slice(0, 3).join('\n') };
    document.getElementById(`drec-mermaid-${mermaidSeq}`)?.remove(); // 실패하면 mermaid 가 남기는 임시 요소
  }
  if (mermaidCache.size > 200) mermaidCache.clear();
  mermaidCache.set(key, out);
  return out;
}
function calcDom(code) {
  const rows = calcLines(code);
  const box = document.createElement('div');
  box.className = 'calc-view';
  if (!code.trim()) { box.append(h('div', { class: 'cb-empty' }, '계산 블록 — 눌러서 식을 입력하세요 (예: 단가 = 12,500 / 단가 * 30)')); return box; }
  for (const r of rows) {
    if (r.kind === 'empty') { box.append(h('div', { class: 'calc-gap' })); continue; }
    const res = r.error ? h('span', { class: 'calc-err', title: r.error }, '⚠ ' + r.error)
      : r.value != null ? h('span', { class: 'calc-res' }, formatNumber(r.value)) : h('span', {});
    box.append(h('div', { class: 'calc-row' + (r.kind === 'label' ? ' label' : '') }, h('span', { class: 'calc-expr' }, r.text), res));
  }
  return box;
}
const cbPreviewKey = new PluginKey('cbPreview');
const CodePreview = Extension.create({
  name: 'codePreview',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: cbPreviewKey,
      props: {
        decorations(state) {
          const decos = [];
          const { from, to } = state.selection;
          const editable = this.spec.editor?.isEditable !== false;
          state.doc.descendants((node, pos) => {
            if (node.type.name !== 'codeBlock') return true;
            const lang = (node.attrs.language || '').toLowerCase();
            if (!isPreviewLang(lang)) return false;
            const end = pos + node.nodeSize;
            const editing = editable && from >= pos && to <= end && from > pos && from < end;
            decos.push(Decoration.node(pos, end, { class: 'cb-preview' + (editing ? ' cb-editing' : '') }));
            const code = node.textContent;
            decos.push(Decoration.widget(end, (view, getPos) => {
              const dom = document.createElement('div');
              dom.className = `cb-render cb-${lang}`;
              dom.contentEditable = 'false';
              dom.title = editable ? '눌러서 코드 고치기' : '';
              dom.addEventListener('mousedown', (e) => {
                if (!view.editable || e.button !== 0) return;
                e.preventDefault();
                const p = getPos();
                if (p == null) return;
                view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, p - 1)));
                view.focus();
              });
              if (lang === 'calc') { dom.append(calcDom(code)); return dom; }
              if (!code.trim()) { dom.append(h('div', { class: 'cb-empty' }, '다이어그램 블록 — 눌러서 Mermaid 코드를 입력하세요')); return dom; }
              const key = (darkTheme() ? 'd:' : 'l:') + code;
              const paint = (r) => {
                dom.innerHTML = '';
                if (r.svg) dom.innerHTML = r.svg;
                else dom.append(h('div', { class: 'cb-error' }, '다이어그램을 그리지 못했습니다: ' + r.error));
              };
              if (mermaidCache.has(key)) paint(mermaidCache.get(key));
              else {
                dom.append(h('div', { class: 'cb-empty' }, '다이어그램 그리는 중…'));
                // 치는 동안은 잠깐 기다렸다가 (마지막 글자 기준) 그린다
                setTimeout(() => { if (dom.isConnected) renderMermaid(code).then((r) => { if (dom.isConnected) paint(r); }); }, editing ? 400 : 0);
              }
              return dom;
            }, { side: 1, key: `cbp:${lang}:${darkTheme() ? 'd' : 'l'}:${code.length}:${hashStr(code)}`, ignoreSelection: true }));
            return false;
          });
          return DecorationSet.create(state.doc, decos);
        },
      },
      editor: this.editor,
    })];
  },
});
// ---------- 표: 숫자 칸 합계·평균, 엑셀·구글 시트에서 붙여넣기 ----------
/** 칸 글자 → 숫자 (쉼표·공백·끝의 원/개/건/명/EA 는 무시). 숫자가 아니면 null */
export function cellNumber(t) {
  const s = String(t || '').replace(/[,\s]/g, '').replace(/(원|개|건|명|EA|ea|대|식)$/, '');
  return /^[-+]?(\d+(\.\d+)?|\.\d+)$/.test(s) ? Number(s) : null;
}
/** 여러 칸을 골랐으면 숫자 칸의 {sum, n}, 아니면 null */
function cellStats(state) {
  const sel = state.selection;
  if (!(sel instanceof CellSelection)) return null;
  let sum = 0, n = 0, cells = 0;
  sel.forEachCell((cell) => { cells++; const v = cellNumber(cell.textContent); if (v != null) { sum += v; n++; } });
  return cells > 1 && n ? { sum, n } : null;
}
/** 탭으로 나뉜 글(엑셀·구글 시트 복사) → 표 노드. 두 줄 이상이고 줄마다 칸 수가 같을 때만 (첫 줄은 머리) */
function tsvTable(schema, text) {
  const lines = text.replace(/\r/g, '').replace(/\n+$/, '').split('\n');
  if (lines.length < 2) return null;
  const rows = lines.map((l) => l.split('\t'));
  const cols = rows[0].length;
  if (cols < 2 || rows.some((r) => r.length !== cols)) return null;
  const { table, tableRow, tableHeader, tableCell, paragraph } = schema.nodes;
  if (!table || !tableHeader) return null;
  const cell = (type, t) => type.create(null, paragraph.create(null, t.trim() ? schema.text(t.trim()) : null));
  return table.create(null, rows.map((r, i) => tableRow.create(null, r.map((t) => cell(i ? tableCell : tableHeader, t)))));
}

function hashStr(s) { let x = 0; for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) | 0; return x >>> 0; }

function contentExtensions() {
  return [
    StarterKit.configure({ link: false, codeBlock: false, blockquote: false }),
    Callout,
    LinkIcons,
    Captions,
    CodeBlock,
    CodePreview,
    PlainLink,
    TaskList,
    TaskItem.configure({ nested: true }),
    // md 표 칸에는 목록·코드 블록을 담을 수 없으므로 칸 안은 문단만 허용
    TableKit.configure({ table: { resizable: false }, tableCell: false, tableHeader: false }),
    TableCell.extend({ content: 'paragraph+', addAttributes() { return { ...this.parent?.(), colwidth: noColwidth }; } }),
    TableHeader.extend({ content: 'paragraph+', addAttributes() { return { ...this.parent?.(), colwidth: noColwidth }; } }),
    TableFit,
    TableAlign,
    RecImage,
    RawHtml,
    ...mdTextExtensions,
    CopyText,
    Memo,
    Markdown,
  ];
}

/** 읽기 전용 보기 (휴지통·inbox·다른 저장소 문서). 링크는 opts.onLink(href, a) 가 있으면 거기로, 없으면 열지 않음 */
export function createViewer(el, opts = {}) {
  const viewer = new Editor({ element: el, editable: false, extensions: contentExtensions(), content: '', contentType: 'markdown' });
  el.addEventListener('click', (e) => {
    const a = e.target.closest('a');
    if (!a) return;
    e.preventDefault();
    if (opts.onLink) opts.onLink(a.getAttribute('href') || '', a);
  });
  return {
    // base: 그림 주소 앞부분 (내 기록 /rec/, 다른 저장소 /src-files/<key>/). 보여 준 뒤 원래대로
    show(md, docDir, base = '/rec/') {
      const old = [ctx.docDir, ctx.base];
      ctx.docDir = docDir;
      ctx.base = base;
      try { viewer.commands.setContent(md || '', { contentType: 'markdown', emitUpdate: false }); } finally { [ctx.docDir, ctx.base] = old; }
    },
    destroy() { viewer.destroy(); },
  };
}

/**
 * opts: el, onChange(), onCommand(id, extra), onOpenLink(href), onFiles(files), onPastePath(path)
 */
export function createEditor(opts) {
  const { el } = opts;
  el.classList.add('editor');
  const host = h('div', { class: 'pm-host' });
  el.append(host);

  let lastFind = null; // 찾기 상태가 바뀌면 화면(찾기 창 숫자)에 알림
  let lastFold = null, lastFoldKeys = ''; // 접힘이 바뀌면 화면에 알림 (이 PC에 기억)
  let quietBars = false; // 글을 치는 중이면 할 일·상자 막대를 숨김
  const editor = new Editor({
    element: host,
    extensions: [
      BulletToTask,
      AutoSymbols,
      BrokenLinks,
      LinkDates,
      DueDates,
      Mentions,
      FindHighlight,
      Folding,
      ...contentExtensions(),
      Placeholder.configure({ placeholder: '내용 입력…  `/` 명령, `[[` 문서 링크' }),
    ],
    content: '',
    contentType: 'markdown',
    onUpdate: () => { if (!loading) opts.onChange(); },
    onSelectionUpdate: () => { updateBars(); if (!loading) opts.onSelection?.(); },
    onTransaction: ({ transaction: tr }) => {
      // 글을 치는 동안은 할 일·상자 막대를 숨긴다 (윗줄을 가리지 않게). 클릭·화살표로 커서만 옮기면 다시 보임
      // 막대 단추·명령(/상자 등)으로 바꾼 것은 '치는 중'이 아님 → 막대를 보임
      if (tr.getMeta('barAction')) quietBars = false;
      else if (tr.docChanged) quietBars = true;
      else if (tr.selectionSet) quietBars = false;
      updateBars();
      const f = findKey.getState(editor.state);
      if (f !== lastFind) { lastFind = f; opts.onFindUpdate?.(findStatus()); }
      const fs = foldKey.getState(editor.state);
      if (fs !== lastFold) {
        lastFold = fs;
        const keys = foldKeysOf(editor.state).join('\n');
        if (keys !== lastFoldKeys) { lastFoldKeys = keys; if (!loading) opts.onFoldChange?.(keys ? keys.split('\n') : []); }
      }
    },
    onBlur: () => setTimeout(updateBars, 150),
    editorProps: {
      // 커서를 따라 스크롤할 때 얇은 제목 줄(40px)에 가리지 않게
      scrollThreshold: { top: 48, right: 0, bottom: 4, left: 0 },
      scrollMargin: { top: 52, right: 5, bottom: 8, left: 5 },
      // 커서가 있던 자리를 다시 눌러도(선택이 안 바뀜) 숨겼던 막대를 다시 보임
      handleClick: () => { if (quietBars) { quietBars = false; setTimeout(updateBars, 0); } return false; },
      handlePaste: (view, event) => {
        const dt = event.clipboardData;
        if (!dt) return false;
        const files = [...(dt.files || [])];
        if (files.length) {
          event.preventDefault();
          opts.onFiles(files);
          return true;
        }
        const text = dt.getData('text/plain');
        const html = dt.getData('text/html');
        // 글자를 고른 채 웹 주소·메일·파일 경로를 붙여넣으면 고른 글자를 그 링크로 (Notion·Slack 방식)
        const sel = view.state.selection;
        if (text && !sel.empty && !editor.isActive('codeBlock') && !/\n/.test(text.trim())) {
          const t = text.trim();
          let href = null;
          if (/^(https?:\/\/|mailto:)\S+$/i.test(t)) href = t;
          else if (/^[^\s@/\\]+@[^\s@/\\]+\.[a-z]{2,}$/i.test(t)) href = 'mailto:' + t;
          else href = opts.pathHref?.(t) || null;
          if (href && view.state.doc.textBetween(sel.from, sel.to, ' ').trim()) {
            event.preventDefault();
            view.dispatch(view.state.tr.addMark(sel.from, sel.to, view.state.schema.marks.link.create({ href })));
            return true;
          }
        }
        // 고른 글자 없이 웹 주소만 붙여넣으면: 주소로 링크를 넣고, 페이지 제목을 가져오면 글자를 제목으로 (Notion 방식)
        if (text && sel.empty && opts.fetchLinkTitle && !editor.isActive('codeBlock') && !editor.isActive('code')) {
          const url = text.trim();
          if (/^https?:\/\/[^\s]+$/i.test(url) && url.length <= 2000) {
            event.preventDefault();
            const link = view.state.schema.marks.link.create({ href: url });
            const from = sel.from;
            view.dispatch(view.state.tr.insert(from, view.state.schema.text(url, [...view.state.storedMarks || sel.$from.marks(), link]))
              .removeStoredMark(link.type).scrollIntoView());
            fillLinkTitle(url, from);
            return true;
          }
        }
        // 엑셀·구글 시트에서 복사한 칸들 → md 표 (표 안·코드 블록 안에서는 원래대로)
        // 이 편집기에서 복사한 표(data-pm-slice)는 서식이 있는 원래 표로 붙인다
        if (text && text.includes('\t') && !/data-pm-slice/.test(html) && !editor.isActive('codeBlock') && !editor.isActive('table')) {
          const node = tsvTable(view.state.schema, text);
          if (node) {
            event.preventDefault();
            view.dispatch(view.state.tr.replaceSelectionWith(node).scrollIntoView());
            opts.onNotice?.(`표로 붙여넣었습니다 (${node.childCount - 1}줄 × ${node.firstChild.childCount}칸, 첫 줄은 머리) — 글자로 넣으려면 ${K('Mod+Z')} 뒤 ${K('Mod+Shift+V')}`);
            return true;
          }
        }
        if (text && !html && opts.onPastePath(text)) {
          event.preventDefault();
          return true;
        }
        return false;
      },
      handleDrop: (view, event, _slice, moved) => {
        const files = [...(event.dataTransfer?.files || [])];
        if (moved || !files.length) return false;
        event.preventDefault();
        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY });
        if (pos) editor.commands.setTextSelection(pos.pos);
        opts.onFiles(files);
        return true;
      },
    },
  });

  // 붙여넣은 주소의 페이지 제목을 가져와 링크 글자를 바꾼다. 그사이 고친 글은 위치를 따라가고,
  // 링크 글자가 여전히 주소 그대로일 때만 바꾼다 (Ctrl+Z 한 번이면 주소로 돌아감)
  function fillLinkTitle(url, from) {
    let pos = from;
    let alive = true;
    const track = ({ transaction }) => { if (transaction.docChanged) pos = transaction.mapping.map(pos, 1); };
    editor.on('transaction', track);
    const stop = () => { if (alive) { alive = false; editor.off('transaction', track); } };
    setTimeout(stop, 15000);
    opts.fetchLinkTitle(url).then((title) => {
      if (!alive || !title || title === url || editor.isDestroyed) return;
      const { state } = editor.view;
      const end = pos + url.length;
      if (end > state.doc.content.size || state.doc.textBetween(pos, end) !== url) return;
      const node = state.doc.nodeAt(pos);
      if (!node?.marks.some((m) => m.type.name === 'link' && m.attrs.href === url)) return;
      editor.view.dispatch(state.tr.replaceWith(pos, end, state.schema.text(title, node.marks)));
      opts.onNotice?.(`웹 페이지 제목으로 바꿨습니다 — 주소로 두려면 ${K('Mod+Z')}`);
    }).catch(() => {}).finally(stop);
  }

  let loading = false;
  editor.storage.folding.onExtract = () => opts.onCommand('extract');
  editor.storage.folding.onMailCopy = () => opts.onCommand('mailcopy');
  window.__recordEditor = editor; // 디버깅용
  // DOM 포커스를 즉시 돌려줌 (TipTap focus()는 rAF 뒤라 팝업 직후 입력이 사라질 수 있음)
  const c = () => { editor.view.focus(); return editor.chain().focus(); };
  const run = {
    text: () => c().setParagraph().run(),
    h1: () => c().setHeading({ level: 1 }).run(),
    h2: () => c().setHeading({ level: 2 }).run(),
    h3: () => c().setHeading({ level: 3 }).run(),
    bullet: () => c().toggleBulletList().run(),
    number: () => c().toggleOrderedList().run(),
    todo: () => c().toggleTaskList().run(),
    quote: () => c().toggleBlockquote().run(),
    callout: () => {
      if (!editor.isActive('blockquote')) c().setBlockquote().run();
      c().updateAttributes('blockquote', { callout: 'note' }).setMeta('barAction', true).run();
    },
    // 결정·질문 상자: 제목 칸에 오늘 날짜 (모아보기가 이 날짜로 정렬)
    decision: () => { if (!editor.isActive('blockquote')) c().setBlockquote().run(); c().updateAttributes('blockquote', { callout: 'decision', calloutTitle: nowStrings().today }).setMeta('barAction', true).run(); },
    question: () => { if (!editor.isActive('blockquote')) c().setBlockquote().run(); c().updateAttributes('blockquote', { callout: 'question', calloutTitle: nowStrings().today }).setMeta('barAction', true).run(); },
    // 다이어그램(mermaid)·계산(calc) 블록: 보기 예시를 넣고 커서를 그 안에
    diagram: () => c().insertContent({ type: 'codeBlock', attrs: { language: 'mermaid' }, content: [{ type: 'text', text: 'flowchart LR\n  A[요청] --> B{검토}\n  B -->|승인| C[발주]\n  B -->|보류| D[재견적]' }] }).run(),
    footnote: () => { if (!insertFootnote(editor)) opts.onNotice?.('각주 내용 안에는 각주를 넣을 수 없습니다'); },
    calc: () => c().insertContent({ type: 'codeBlock', attrs: { language: 'calc' }, content: [{ type: 'text', text: '단가 = 12,500\n수량 = 30\n공급가 = 단가 * 수량\n공급가 + 10%   # 부가세 포함' }] }).run(),
    divider: () => c().setHorizontalRule().run(),
    code: () => { c().setCodeBlock().run(); opts.onCommand('codeLang'); },
    table: () => c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
    today: () => c().insertContent(nowStrings().today).run(),
    now: () => c().insertContent(nowStrings().now).run(),
  };

  const slash = attachSlash(host, {
    deleteBefore(n) {
      const { from } = editor.state.selection;
      editor.chain().focus().deleteRange({ from: from - n, to: from }).run();
    },
    run: (id) => (run[id] ? run[id]() : opts.onCommand(id)),
  }, (trigger) => {
    if (trigger === '[[') {
      const { from } = editor.state.selection;
      editor.chain().focus().deleteRange({ from: from - 2, to: from }).run();
      opts.onCommand('page');
    } else if (trigger === '@') {
      opts.onCommand('mention'); // '@'는 그대로 두고 그 뒤에 이름을 넣는다
    }
  });

  // @이름: Ctrl+클릭(맥 ⌘+클릭)하면 그 사람의 모아보기
  host.addEventListener('click', (e) => {
    const m = e.target.closest('.mention');
    if (m && (e.ctrlKey || e.metaKey) && host.contains(m)) { e.preventDefault(); opts.onMention?.(m.dataset.name); }
  }, true);
  // 노트 메모가 달린 글자를 누르면 오른쪽 칸의 그 메모로 (글자를 끌어 고른 것은 빼고)
  host.addEventListener('click', (e) => {
    const m = e.target.closest('.memo-on');
    const a = m && (m.closest('[data-memo]') || m.querySelector('[data-memo]'));
    if (a && editor.state.selection.empty) opts.onMemo?.(a.getAttribute('data-memo').split(/\s+/));
  });
  // 링크: 일반 클릭은 커서만, Ctrl+클릭은 열기. 브라우저 기본 이동은 항상 막음
  host.addEventListener('click', (e) => {
    const a = e.target.closest('a');
    if (!a || !host.contains(a)) return;
    e.preventDefault();
    if ((e.ctrlKey || e.metaKey) && e.shiftKey) opts.onRevealLink(a.getAttribute('href')); // Ctrl+Shift+클릭: 폴더 열기
    else if (e.ctrlKey || e.metaKey) opts.onOpenLink(a.getAttribute('href'));
  });
  // Ctrl(맥 ⌘)을 누르고 있으면 링크·@이름 위에서 손 모양 커서 (바로 열린다는 표시)
  const openKey = /Mac/i.test(navigator.platform) ? 'metaKey' : 'ctrlKey';
  const markOpenKey = (e) => el.classList.toggle('open-key', !!e[openKey]);
  document.addEventListener('keydown', markOpenKey, true);
  document.addEventListener('keyup', markOpenKey, true);
  host.addEventListener('mousemove', markOpenKey); // 다른 창에서 누르거나 뗀 경우
  window.addEventListener('blur', () => el.classList.remove('open-key'));
  // 가운데 단추: 노트·웹 링크는 새 탭. 누를 때 막아 두지 않으면 화면 끌기(자동 스크롤)가 시작됨
  host.addEventListener('mousedown', (e) => { if (e.button === 1 && e.target.closest('a')) e.preventDefault(); });
  host.addEventListener('auxclick', (e) => {
    const a = e.target.closest('a');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') || '';
    if (e.button === 1 && (isNoteLink(href) || /^https?:/i.test(href))) opts.onOpenLinkTab?.(href);
  });

  // ---------- 링크 말풍선 · 표/코드 도구 막대 ----------
  const linkBar = h('div', { class: 'floatbar linkbar', hidden: true });
  const ctxBar = h('div', { class: 'floatbar ctxbar', hidden: true });
  const imgGrip = h('div', { class: 'img-grip', hidden: true, title: '끌어서 그림 크기 바꾸기 (두 번 누르면 원래 크기)' });
  el.append(linkBar, ctxBar, imgGrip);
  // 글자를 고르면 그 아래에 [메모 달기] (마우스를 놓은 뒤, Shift+화살표로 고른 뒤)
  const selBar = h('div', { class: 'floatbar selbar', hidden: true }, h('button', { title: `고른 문장에 메모 달기 (${K('Alt+M')})`, onclick: () => { selBar.hidden = true; opts.onAddMemo?.(); } }, '메모 달기'));
  el.append(selBar);
  selBar.addEventListener('mousedown', (e) => e.preventDefault());
  let picking = false;
  function updateSelBar() {
    const { selection: sel } = editor.state;
    if (picking || !opts.onAddMemo || !editor.isFocused || !(sel instanceof TextSelection) || sel.empty || editor.isActive('codeBlock') || !editor.state.doc.textBetween(sel.from, sel.to, ' ').trim()) { selBar.hidden = true; return; }
    const r = editor.view.coordsAtPos(sel.to, -1), er = el.getBoundingClientRect();
    selBar.hidden = false;
    selBar.style.top = `${r.bottom - er.top + 6}px`;
    selBar.style.left = `${Math.max(0, Math.min(r.left - er.left - 20, er.width - selBar.offsetWidth))}px`;
  }
  host.addEventListener('mousedown', () => { picking = true; selBar.hidden = true; });
  document.addEventListener('mouseup', () => { if (picking) { picking = false; setTimeout(updateSelBar, 0); } });
  editor.on('selectionUpdate', () => setTimeout(updateSelBar, 0));
  editor.on('update', () => { selBar.hidden = true; });
  editor.on('blur', () => { selBar.hidden = true; });
  linkBar.addEventListener('mousedown', (e) => e.preventDefault());
  // 언어 상자에서 다른 곳으로 나가면 막대 정리
  ctxBar.addEventListener('focusout', () => setTimeout(() => {
    if (!editor.isFocused && !el.contains(document.activeElement)) { linkBar.hidden = true; ctxBar.hidden = true; ctxKey = ''; }
  }, 0));
  ctxBar.addEventListener('mousedown', (e) => { if (e.target.tagName !== 'SELECT' && e.target.tagName !== 'INPUT') e.preventDefault(); });

  // above=true: 대상 위쪽 오른쪽 끝(윗줄 글자를 덜 가리게), false: 대상 아래 왼쪽
  function placeBar(bar, target, above) {
    const er = el.getBoundingClientRect();
    const tr = target.getBoundingClientRect();
    bar.hidden = false;
    const top = above ? tr.top - er.top - bar.offsetHeight - 2 : tr.bottom - er.top + 4;
    const left = above ? tr.right - er.left - bar.offsetWidth : tr.left - er.left;
    bar.style.top = `${Math.max(0, top)}px`;
    bar.style.left = `${Math.max(0, Math.min(left, er.width - bar.offsetWidth))}px`;
  }

  function nodeDomAtSelection(selector) {
    const { from } = editor.state.selection;
    try {
      const { node } = editor.view.domAtPos(from);
      const e = node.nodeType === 1 ? node : node.parentElement;
      return e?.closest(selector);
    } catch { return null; }
  }

  function findStatus() {
    const f = findKey.getState(editor.state);
    return { query: f.query, count: f.matches.length, cur: f.cur, error: f.error, limited: f.limited };
  }
  function replacementFor(f, x, repl, preserve) {
    let t = expandReplacement(x, repl, !!f.opts.regex);
    if (preserve) t = preserveCase(x.m[0], t);
    return t;
  }

  // ---------- 그림 크기 (보이는 크기만 — 그림 파일은 그대로) ----------
  /** 고른 그림 {node, pos, dom} */
  function currentImage() {
    const { node, from } = editor.state.selection;
    if (node?.type.name !== 'image') return null;
    const dom = editor.view.nodeDOM(from);
    return dom?.tagName === 'IMG' ? { node, pos: from, dom } : null;
  }
  function setImageWidth(width) {
    const im = currentImage();
    if (!im || (im.node.attrs.width === width && !im.node.attrs.height)) return;
    const tr = editor.state.tr.setNodeAttribute(im.pos, 'width', width).setNodeAttribute(im.pos, 'height', null);
    tr.setSelection(NodeSelection.create(tr.doc, im.pos));
    editor.view.dispatch(tr.setMeta('barAction', true));
    editor.view.focus();
  }
  function placeGrip(img) {
    const er = el.getBoundingClientRect(), r = img.getBoundingClientRect();
    imgGrip.hidden = false;
    imgGrip.style.left = `${r.right - er.left - 8}px`;
    imgGrip.style.top = `${r.bottom - er.top - 8}px`;
  }
  imgGrip.addEventListener('mousedown', (e) => e.preventDefault()); // 편집기 포커스·그림 선택을 그대로
  imgGrip.addEventListener('dblclick', () => setImageWidth(null));
  imgGrip.addEventListener('pointerdown', (e) => {
    const im = currentImage();
    if (!im || e.button !== 0) return;
    imgGrip.setPointerCapture(e.pointerId);
    const { dom } = im;
    const x0 = e.clientX, w0 = dom.getBoundingClientRect().width;
    let width = null; // 끄는 동안은 화면(style)만 바꾸고 놓을 때 한 번 저장 → 실행 취소도 한 번
    const move = (ev) => {
      if (width == null && Math.abs(ev.clientX - x0) < 3) return;
      dom.style.width = `${Math.max(40, Math.round(w0 + ev.clientX - x0))}px`;
      width = Math.round(dom.getBoundingClientRect().width); // 본문 폭을 넘지 않은 실제 크기
      ctxBar.querySelector('.img-w')?.replaceChildren(`${width}px`);
      placeGrip(dom);
    };
    const end = (ev) => {
      imgGrip.removeEventListener('pointermove', move);
      imgGrip.removeEventListener('pointerup', end);
      imgGrip.removeEventListener('pointercancel', end);
      dom.style.removeProperty('width');
      if (!dom.getAttribute('style')) dom.removeAttribute('style');
      ctxKey = '';
      if (ev.type === 'pointerup' && width != null) setImageWidth(width);
      updateBars();
    };
    imgGrip.addEventListener('pointermove', move);
    imgGrip.addEventListener('pointerup', end);
    imgGrip.addEventListener('pointercancel', end);
  });
  host.addEventListener('load', (e) => { if (e.target.tagName === 'IMG' && !imgGrip.hidden) { ctxKey = ''; updateBars(); } }, true);

  // ---------- 캡션 ----------
  /** 커서·선택이 든 그림 문단·표·다이어그램 {kind, pos, node, parent, index}. 표 칸 안의 그림은 표로 보지 않고 null */
  function captionBlock(type) {
    const { $from } = editor.state.selection;
    for (let d = $from.depth; d > 0; d--) {
      const node = $from.node(d);
      if (node.type.name === type) {
        if (type !== 'table') for (let k = d - 1; k > 0; k--) if ($from.node(k).type.name === 'table') return null;
        const kind = captionTarget(node);
        return kind && { kind, pos: $from.before(d), node, parent: $from.node(d - 1), index: $from.index(d - 1) };
      }
    }
    return null;
  }
  /** 캡션 줄 넣기 (그림은 아래, 표는 위). 이미 있으면 그 줄 끝으로 커서만 */
  function editCaption(type) {
    const b = captionBlock(type);
    if (!b) return;
    const { parent, index, pos, node, kind } = b;
    const { tr, schema } = editor.state;
    const end = pos + node.nodeSize;
    const has = (i, side) => captionAt(parent, i) === side && captionKind(parent.child(i).textContent) === kind;
    let at;
    if (has(index + 1, 'below')) at = end + parent.child(index + 1).nodeSize - 1;
    else if (has(index - 1, 'above')) at = pos - 1;
    else {
      const text = `${kind}: `;
      const start = kind === '표' ? pos : end;
      tr.insert(start, schema.nodes.paragraph.create(null, schema.text(text)));
      at = start + 1 + text.length;
    }
    tr.setSelection(TextSelection.create(tr.doc, at));
    editor.view.dispatch(tr.scrollIntoView());
    editor.view.focus();
  }
  const captionBtn = (type) => h('button', {
    title: type === 'table' ? "표 위에 '표: …' 캡션 줄 넣기 (있으면 그 줄로)" : "아래에 '그림: …' 캡션 줄 넣기 (있으면 그 줄로)",
    onclick: () => editCaption(type),
  }, '캡션');

  let ctxKey = '';
  function updateBars() {
    const image = editor.isFocused && editor.isEditable ? currentImage() : null;
    if (!image) imgGrip.hidden = true;
    if (!editor.isFocused) {
      // 막대 안의 선택 상자를 누르면 편집기가 먼저 포커스를 잃고, 포커스는 그 다음에 상자로 옮겨진다.
      // 바로 숨기면 상자가 사라져 고를 수 없으므로 포커스가 옮겨진 뒤에 판단한다.
      setTimeout(() => {
        if (!editor.isFocused && !el.contains(document.activeElement)) { linkBar.hidden = true; ctxBar.hidden = true; ctxKey = ''; }
      }, 0);
      return;
    }
    // 링크
    if (editor.isActive('link') && editor.state.selection.empty) {
      const href = editor.getAttributes('link').href || '';
      const a = nodeDomAtSelection('a');
      if (a) {
        linkBar.innerHTML = '';
        const broken = brokenKey.getState(editor.state)?.has(href);
        const isMail = /^mailto:/i.test(href);
        const isWeb = /^https?:/i.test(href);
        const shown = isMail ? safeDecode(href.slice(7).split('?')[0]) : safeDecode(href);
        const ld = linkDatesKey.getState(editor.state)?.info?.[href];
        const ldText = ld && ld.kind !== 'missing' ? describe(ld) : '';
        linkBar.append(...[ // 빈 자리(null)는 빼고 넣는다 (append(null)은 'null' 글자가 됨)
          broken ? h('span', { class: 'lb-broken', title: BROKEN_TITLE }, '⚠ 대상 없음') : null,
          h('span', { class: 'lb-href', title: shown }, shown),
          // 링크 날짜 (화면에만): 생성·수정, 이 노트를 고친 뒤 바뀌었으면 ●
          ldText ? h('span', { class: 'lb-date' + (ld.newer ? ' newer' : ''), title: (ld.newer ? '이 노트를 마지막으로 고친 뒤 바뀌었습니다\n' : '') + describeTitle(ld) },
            (ld.newer ? '● ' : '') + ldText) : null,
          // 복사: 메일은 주소만, 웹은 주소, 파일·폴더는 탐색기에 붙여넣을 수 있는 경로 (D:\…, \\서버\…, /Users/…)
          h('button', { title: isMail ? '메일 주소만 복사' : isWeb ? '웹 주소 복사' : '이 파일·폴더의 경로를 복사 (탐색기·메일에 붙여넣기용)', onclick: () => opts.onCopyHref?.(href) },
            isMail || isWeb ? '주소 복사' : '경로 복사'),
          h('button', { title: isMail ? '메일 프로그램으로 새 메일 쓰기' : '', onclick: () => opts.onOpenLink(href) }, isMail ? '메일 쓰기' : '열기'),
          isNoteLink(href) && !broken
            ? h('button', { title: '이 노트를 브라우저 새 탭에서 열기 — 보던 노트는 그대로 (링크를 마우스 가운데 단추로 눌러도 됨)', onclick: () => opts.onOpenLinkTab?.(href) }, '새 탭') : null,
          isNoteLink(href) && !broken
            ? h('button', { title: '이 노트를 오른쪽 칸에 나란히 보기 (읽기 전용) — 보던 노트는 그대로', onclick: () => opts.onOpenLinkRight?.(href) }, '오른쪽에 열기') : null,
          // 표 파일(엑셀·CSV)은 앱 안에서 값만 미리 보기
          !isWeb && !isMail && /\.(xlsx|xlsm|csv|tsv)$/i.test(safeDecode(href.split('#')[0]))
            ? h('button', { title: '엑셀·CSV 파일을 앱 안에서 표로 미리 보기 (값만)', onclick: () => opts.onPreviewSheet?.(href) }, '미리 보기') : null,
          // 기록 폴더 밖 md 는 [열기]가 앱 안 읽기 전용 보기 → 고치려면 연결된 편집기로
          /\.md(#.*)?$/i.test(safeDecode(href)) && !/^(https?|mailto):/i.test(href)
            ? h('button', { title: '연결된 프로그램(편집기)으로 열기', onclick: () => opts.onOpenLinkEditor?.(href) }, '편집기로 열기') : null,
          // 웹 링크가 아니면 파일이 있는 폴더를 탐색기로 열고 그 파일을 선택해 보여 줌
          /^(https?|mailto):/i.test(href) ? null
            : h('button', { title: (/Mac/i.test(navigator.platform) ? 'Finder' : '탐색기') + '에서 이 파일이 있는 폴더 열기', onclick: () => opts.onRevealLink(href) }, '폴더 열기'),
          // 바깥 파일(PC의 원래 위치) 링크: 사본을 attachments/ 에 두고 링크 아래에 '💾' 줄 (원래 링크는 그대로)
          copyableLink(href) && !broken
            ? h('button', { title: '이 파일의 사본을 기록 폴더(attachments)에 두고 링크 아래에 사본 링크(💾)를 넣습니다. 원래 링크는 그대로', onclick: () => opts.onCopyLink?.(href, editor.state.selection.from) }, '사본 첨부') : null,
          // 웹페이지: 지금 모습을 PDF 로 attachments/ 에 두고 링크 아래에 '💾' 줄 (원래 링크는 그대로)
          isWeb ? h('button', { title: '지금 보이는 웹페이지를 PDF로 기록 폴더(attachments)에 저장하고 링크 아래에 그 파일 링크(💾)를 넣습니다. 로그인해야 보이는 내용은 담기지 않습니다', onclick: () => opts.onWebPdf?.(href, editor.state.selection.from) }, 'PDF로 저장') : null,
          // 큰 파일(95MB 넘음, 노트 백업에서 빠짐) → 90MB 조각으로 나눠 백업 / 앱이 나눈 조각 폴더 → 원래 파일로
          !isWeb && !isMail && !broken && ld?.kind === 'file' && ld.size > SPLIT_LIMIT
            ? h('button', { title: '노트 백업(GitHub)은 100MB 넘는 파일을 받지 않습니다. 같은 폴더에 90MB 조각으로 나눠 두면 조각이 백업됩니다 (원본은 그대로)', onclick: () => opts.onSplitLink?.(href, editor.state.selection.from) }, '나눠서 백업…') : null,
          !isWeb && !isMail && /\.나눔\/?$/.test(safeDecode(href.split('#')[0]))
            ? h('button', { title: '조각을 합쳐 원래 파일을 이 폴더 옆에 되살립니다 (다른 PC에서 백업을 받았을 때)', onclick: () => opts.onJoinLink?.(href) }, '원래 파일로 합치기') : null,
          h('button', { onclick: () => opts.onCommand('editLink') }, '수정'),
          h('button', { onclick: () => c().extendMarkRange('link').unsetLink().run() }, '해제'),
        ].filter(Boolean));
        placeBar(linkBar, a, false);
      }
    } else linkBar.hidden = true;

    // 할 일 마감일 / 콜아웃 / 표 / 코드 블록
    const co = editor.isActive('blockquote') && editor.getAttributes('blockquote').callout;
    const task = editor.isActive('taskItem') && !editor.isActive('table') && !editor.isActive('codeBlock') ? currentTask() : null;
    if (image) {
      const { width } = image.node.attrs;
      const full = image.dom.naturalWidth;
      const key = `image:${image.pos}:${width}:${full}`;
      if (ctxKey !== key) {
        ctxKey = key;
        ctxBar.innerHTML = '';
        ctxBar.append(h('span', { class: 'muted' }, '그림'),
          ...IMG_SIZES.map((s) => h('button', {
            class: width === s.width ? 'on' : '', disabled: !!full && s.width >= full,
            title: full && s.width >= full ? `원래 그림(${full}px)이 이보다 작습니다` : `폭 ${s.width}px 로 보이기 (그림 파일은 그대로)`,
            onclick: () => setImageWidth(s.width),
          }, s.label)),
          h('button', { class: width ? '' : 'on', title: '크기 지정을 없애고 원래 크기로 (본문보다 넓으면 본문 폭)', onclick: () => setImageWidth(null) }, '원래 크기'),
          ...(captionBlock('paragraph') ? [captionBtn('paragraph')] : []),
          h('span', { class: 'muted img-w' }, width ? `${width}px` : ''));
      }
      placeBar(ctxBar, image.dom, true);
      placeGrip(image.dom);
    } else if ((task || co) && quietBars) { ctxBar.hidden = true; ctxKey = ''; } // 치는 중
    else if (task) {
      const li = nodeDomAtSelection('li[data-checked]');
      if (li) {
        const key = `due:${task.due}:${taskFields(task.text).prio}:${taskFields(task.text).repeat}:${taskFields(task.text).wait}`;
        if (ctxKey !== key) {
          ctxKey = key;
          ctxBar.innerHTML = '';
          const f = taskFields(task.text);
          const pr = PRIO_OPTIONS.find((o) => o.mark === f.prio);
          const prioBtn = h('button', { title: '우선순위 정하기 (할 일 목록·오늘 보기 정렬에 반영)' }, pr ? `${pr.mark} ${pr.label}` : '우선순위');
          prioBtn.addEventListener('click', () => openMenu(prioBtn, [
            ...PRIO_OPTIONS.map((o) => ({ label: `${o.mark} ${o.label}`, fn: () => setTaskMeta('prio', o.mark) })),
            ...(pr ? [{ label: '우선순위 지우기', fn: () => setTaskMeta('prio', '') }] : []),
          ]));
          const repBtn = h('button', { title: '반복 정하기: 체크하면 다음 회차가 아래에 생깁니다' }, f.repeat ? `\u{1F501} ${repeatLabel(f.repeat)}` : '\u{1F501} 반복');
          repBtn.addEventListener('click', () => openMenu(repBtn, [
            ...REPEAT_OPTIONS.map((o) => ({ label: o.label, fn: () => setTaskMeta('repeat', o.rule) })),
            ...(f.repeat ? [{ label: '반복 지우기', fn: () => setTaskMeta('repeat', '') }] : []),
          ]));
          const waitBtn = h('button', { title: f.wait ? `${f.wait}부터 기다리는 중 (눌러서 바꾸기)` : '남(@이름)의 회신·자료를 기다리는 일로 표시 — 오늘 보기·사람 모아보기의 "기다리는 것"에 모입니다' },
            f.wait ? `⌛ ${f.wait.slice(5).replace('-', '/')}부터` : '⌛ 기다림');
          waitBtn.addEventListener('click', () => {
            const today = nowStrings().today;
            if (!f.wait) { setTaskMeta('wait', today); return; }
            openMenu(waitBtn, [{ label: '오늘부터 다시 세기', fn: () => setTaskMeta('wait', today) }, { label: '기다림 풀기', fn: () => setTaskMeta('wait', '') }]);
          });
          ctxBar.append(h('button', { title: '이 할 일의 마감일 정하기 (/마감)', onclick: () => opts.onCommand('due') }, task.due ? `\u{1F4C5} ${task.due}` : '\u{1F4C5} 마감일'),
            ...(task.due ? [h('button', { title: '마감일 지우기', onclick: () => setDue('') }, '지우기')] : []), prioBtn, repBtn, waitBtn); // append(null)은 "null" 글자가 됨
        }
        placeBar(ctxBar, li, true);
      }
    } else if (co && !editor.isActive('table') && !editor.isActive('codeBlock')) {
      const bq = nodeDomAtSelection('blockquote[data-callout]');
      if (bq) {
        const title = editor.getAttributes('blockquote').calloutTitle || '';
        if (ctxKey !== `callout:${co}:${title}`) {
          ctxKey = `callout:${co}:${title}`;
          ctxBar.innerHTML = '';
          const sel = h('select', { title: '상자 종류' }, CALLOUTS.map((x) => h('option', { value: x.key, selected: x.key === co }, x.label)));
          if (!CALLOUTS.some((x) => x.key === co)) sel.prepend(h('option', { value: co, selected: true }, co));
          sel.addEventListener('change', () => { c().updateAttributes('blockquote', { callout: sel.value }).setMeta('barAction', true).run(); });
          const ttl = h('input', { class: 'co-title', value: title, placeholder: '제목 (비우면 종류 이름)' });
          ttl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ttl.blur(); } });
          ttl.addEventListener('change', () => { c().updateAttributes('blockquote', { calloutTitle: ttl.value.trim() }).setMeta('barAction', true).run(); });
          ctxBar.append(h('span', { class: 'muted' }, '상자'), sel, ttl,
            h('button', { title: '일반 인용으로 바꾸기', onclick: () => c().updateAttributes('blockquote', { callout: null, calloutTitle: '' }).run() }, '상자 해제'));
        }
        placeBar(ctxBar, bq, true);
      }
    } else if (editor.isActive('table')) {
      const t = nodeDomAtSelection('table');
      if (t) {
        const stats = cellStats(editor.state); // 여러 칸을 고르면 숫자 칸의 합계·평균 (엑셀 아래 줄처럼)
        const align = columnAlign();
        const key = `table:${align}:` + (stats ? `${stats.n}:${stats.sum}` : '');
        if (ctxKey !== key) {
          ctxKey = key;
          ctxBar.innerHTML = '';
          const b = (label, fn, title) => h('button', { title: title || label, onclick: () => { fn(); } }, label);
          const alignBtn = h('button', { title: '이 열의 글자 맞춤 (여러 열의 칸을 고르면 함께)' }, `맞춤: ${ALIGNS.find((x) => x.key === align).label}`);
          alignBtn.addEventListener('click', () => openMenu(alignBtn, ALIGNS.map((x) => ({ label: (x.key === align ? '✓ ' : '') + x.label, fn: () => setColumnAlign(x.key) }))));
          ctxBar.append(...[ // append(null)은 "null" 글자가 되므로 빈 자리는 뺀다
            b('+ 행', () => c().addRowAfter().run(), '아래에 행 추가'),
            b('+ 열', () => c().addColumnAfter().run(), '오른쪽에 열 추가'),
            b('− 행', () => c().deleteRow().run(), '현재 행 삭제'),
            b('− 열', () => c().deleteColumn().run(), '현재 열 삭제'),
            b('정렬 ↑', () => sortTable(1), '커서가 있는 열로 오름차순 정렬 (첫 줄 머리는 그대로, 숫자는 숫자 크기로)'),
            b('정렬 ↓', () => sortTable(-1), '커서가 있는 열로 내림차순 정렬'),
            alignBtn,
            b('엑셀로 복사', copyTableTsv, '이 표를 복사 — 엑셀·구글 시트에 붙여넣으면 칸대로 들어갑니다'),
            captionBtn('table'),
            b('표 삭제', () => c().deleteTable().run()),
            stats ? h('span', { class: 'tb-stats', title: '고른 칸 중 숫자 칸만 셈' },
              `합계 ${formatNumber(stats.sum)} · 평균 ${formatNumber(Math.round(stats.sum / stats.n * 100) / 100)} · 숫자 ${stats.n}칸`) : null,
          ].filter(Boolean));
        }
        placeBar(ctxBar, t, true);
      }
    } else if (editor.isActive('codeBlock')) {
      const pre = nodeDomAtSelection('pre');
      const lang = editor.getAttributes('codeBlock').language || '';
      if (pre) {
        if (ctxKey !== 'code:' + lang) {
          ctxKey = 'code:' + lang;
          ctxBar.innerHTML = '';
          const sel = h('select', { title: '코드 언어' }, CODE_LANGS.map((l) => h('option', { value: l, selected: l === lang }, l || '(언어 없음)')));
          if (lang && !CODE_LANGS.includes(lang)) sel.prepend(h('option', { value: lang, selected: true }, lang));
          sel.addEventListener('change', () => { c().updateAttributes('codeBlock', { language: sel.value || null }).run(); });
          ctxBar.append(h('span', { class: 'muted' }, '언어'), sel, ...(captionBlock('codeBlock') ? [captionBtn('codeBlock')] : []));
        }
        placeBar(ctxBar, pre, true);
      }
    } else { ctxBar.hidden = true; ctxKey = ''; }
  }
  document.addEventListener('scroll', () => { if (!linkBar.hidden || !ctxBar.hidden) updateBars(); }, true);

  // ---------- 표 편의 ----------
  /** 커서가 든 표 {node, pos, col(열 번호)} */
  function currentTable() {
    const { $from } = editor.state.selection;
    for (let d = $from.depth; d > 0; d--) {
      if ($from.node(d).type.name === 'table') return { node: $from.node(d), pos: $from.before(d), col: d + 2 <= $from.depth ? $from.index(d + 1) : 0 };
    }
    return null;
  }
  const ALIGNS = [{ key: null, label: '기본' }, { key: 'left', label: '왼쪽' }, { key: 'center', label: '가운데' }, { key: 'right', label: '오른쪽' }];
  function columnAlign() {
    const t = currentTable();
    const a = t?.node.firstChild?.maybeChild(t.col)?.attrs.align;
    return ALIGNS.some((x) => x.key === a) ? a : null;
  }
  // 커서가 있는 열(칸을 여러 개 골랐으면 그 열들)의 맞춤. 첫 줄만 바꾸면 나머지 줄은 TableAlign 이 따라 맞춘다
  function setColumnAlign(align) {
    const t = currentTable();
    if (!t) return;
    const { selection } = editor.state;
    const cols = new Set();
    if (selection instanceof CellSelection) selection.forEachCell((_cell, pos) => cols.add(editor.state.doc.resolve(pos).index()));
    else cols.add(t.col);
    const { tr } = editor.state;
    t.node.firstChild.forEach((_cell, off, i) => { if (cols.has(i)) tr.setNodeAttribute(t.pos + 2 + off, 'align', align); });
    editor.view.dispatch(tr);
    editor.view.focus();
  }
  // 첫 줄이 머리 칸(tableHeader)이면 남기고, 나머지 줄을 그 열 글자로 정렬 (모두 숫자면 숫자 크기로)
  function sortTable(dir) {
    const t = currentTable();
    if (!t) return;
    const rows = [];
    t.node.forEach((r) => rows.push(r));
    const head = rows[0]?.firstChild?.type.name === 'tableHeader' ? [rows.shift()] : [];
    if (rows.length < 2) return;
    const text = (r) => (r.child(Math.min(t.col, r.childCount - 1))?.textContent || '').trim();
    const nums = rows.map((r) => cellNumber(text(r)));
    const numeric = nums.every((v, i) => v != null || !text(rows[i]));
    const order = rows.map((r, i) => i).sort((a, b) => {
      const x = numeric ? (nums[a] ?? -Infinity) - (nums[b] ?? -Infinity) : text(rows[a]).localeCompare(text(rows[b]), 'ko', { numeric: true });
      return (x || a - b) * dir;
    });
    const table = t.node.type.create(t.node.attrs, [...head, ...order.map((i) => rows[i])]);
    editor.view.dispatch(editor.state.tr.replaceWith(t.pos, t.pos + t.node.nodeSize, table));
    editor.view.focus();
  }
  // 엑셀·구글 시트에 붙여넣기 좋은 탭 구분 글자로 복사
  async function copyTableTsv() {
    const t = currentTable();
    if (!t) return;
    const lines = [];
    t.node.forEach((r) => { const cells = []; r.forEach((cell) => cells.push(cell.textContent.replace(/[\t\n]+/g, ' ').trim())); lines.push(cells.join('\t')); });
    try { await navigator.clipboard.writeText(lines.join('\n')); opts.onNotice?.('표를 복사했습니다 — 엑셀·구글 시트에 붙여넣으세요'); }
    catch { opts.onNotice?.('복사하지 못했습니다 (브라우저가 클립보드를 막음)'); }
  }

  // 커서가 있는 할 일 문단과 그 마감일. 할 일 안이 아니면 null
  function currentTask() {
    const { $from } = editor.state.selection;
    let inTask = false;
    for (let d = $from.depth; d > 0; d--) if ($from.node(d).type.name === 'taskItem') { inTask = true; break; }
    if (!inTask || $from.parent.type.name !== 'paragraph') return null;
    const para = $from.parent;
    // 그림 같은 글자 아닌 항목도 위치 1칸으로 세어 글자 위치 = 문서 위치가 되게 한다
    const text = para.textBetween(0, para.content.size, undefined, '￼');
    const m = DUE_RE.exec(text);
    return { start: $from.start(), size: para.content.size, text, m, due: m ? m[1] : '' };
  }

  // 할 일 줄의 우선순위·반복 기호를 바꾼다 (글 ⏫ 🔁 📅 ✅ 순서를 지키도록 📅·✅ 앞에 넣음)
  function setTaskMeta(kind, value) {
    const t = currentTask();
    if (!t) return;
    const re = kind === 'prio' ? PRIO_RE : kind === 'wait' ? WAIT_RE : REPEAT_RE;
    const ins = value ? (kind === 'prio' ? ` ${value}` : kind === 'wait' ? ` \u231b ${value}` : ` \u{1F501} ${value}`) : '';
    const m = re.exec(t.text);
    let tr = editor.state.tr;
    if (m) {
      const len = m[0].replace(/\s+$/, '').length;
      tr = tr.insertText(ins, t.start + m.index, t.start + m.index + len);
    } else if (value) {
      const before = kind === 'prio' ? /[ \t]*[\u{1F501}\u231b\u{1F4C5}\u2705]/u : kind === 'repeat' ? /[ \t]*[\u231b\u{1F4C5}\u2705]/u : /[ \t]*[\u{1F4C5}\u2705]/u;
      const b = before.exec(t.text);
      const at = b ? b.index : t.size;
      tr = tr.insertText(at === t.size && t.text.endsWith(' ') ? ins.trimStart() : ins, t.start + at);
    } else return;
    editor.view.dispatch(tr.setMeta('barAction', true)); // 막대로 바꾼 것은 '치는 중'으로 보지 않음 (막대가 그대로 남게)
    editor.view.focus();
  }

  // 할 일이면 그 줄 끝의 마감일을 바꾸거나 붙이고, 아니면 커서 자리에 `📅 날짜`를 넣는다
  function setDue(date) {
    const t = currentTask();
    let tr = editor.state.tr;
    const mark = date ? ` \u{1F4C5} ${date}` : '';
    if (t?.m) tr = tr.insertText(mark, t.start + t.m.index, t.start + t.m.index + t.m[0].length);
    else if (t) { if (!date) return; tr = tr.insertText(t.text.endsWith(' ') ? mark.trimStart() : mark, t.start + t.size); }
    else if (date) tr = tr.insertText(`\u{1F4C5} ${date}`, editor.state.selection.from);
    else return;
    editor.view.dispatch(tr.setMeta('barAction', true));
    editor.view.focus();
  }

  return {
    editor,
    // 찾기·바꾸기: opts = { caseSensitive, wholeWord, regex }
    find(query, fopts = {}) {
      editor.view.dispatch(editor.state.tr.setMeta(findKey, { query, opts: fopts, from: editor.state.selection.from }).setMeta('addToHistory', false));
      return findStatus();
    },
    findMove(dir) {
      const f = findKey.getState(editor.state);
      if (!f.matches.length) return findStatus();
      const n = f.matches.length;
      editor.view.dispatch(editor.state.tr.setMeta(findKey, { cur: (f.cur + dir + n) % n }).setMeta('addToHistory', false));
      return findStatus();
    },
    findClear() { editor.view.dispatch(editor.state.tr.setMeta(findKey, { clear: true }).setMeta('addToHistory', false)); },
    findStatus,
    // 지금 위치를 선택하고 편집기로 돌아감 (찾기 창을 닫을 때)
    findSelectCurrent() {
      const f = findKey.getState(editor.state);
      const x = f.matches[f.cur];
      if (x) editor.commands.setTextSelection({ from: x.from, to: x.to });
      editor.view.focus();
    },
    findCurCoords() {
      const f = findKey.getState(editor.state);
      const x = f.matches[f.cur];
      if (!x) return null;
      try { return editor.view.coordsAtPos(x.from); } catch { return null; }
    },
    replaceCurrent(repl, preserve = false) {
      const f = findKey.getState(editor.state);
      const x = f.matches[f.cur];
      if (!x) return 0;
      const text = replacementFor(f, x, repl, preserve);
      const tr = editor.state.tr;
      if (text) tr.insertText(text, x.from, x.to); else tr.delete(x.from, x.to);
      editor.view.dispatch(tr);
      return 1;
    },
    replaceAll(repl, preserve = false) {
      const f = findKey.getState(editor.state);
      if (!f.matches.length) return 0;
      const tr = editor.state.tr;
      for (let i = f.matches.length - 1; i >= 0; i--) { // 뒤에서부터 (앞 위치가 밀리지 않게), 한 번에 되돌리기 가능
        const x = f.matches[i];
        const text = replacementFor(f, x, repl, preserve);
        if (text) tr.insertText(text, x.from, x.to); else tr.delete(x.from, x.to);
      }
      editor.view.dispatch(tr);
      return f.matches.length;
    },
    run: (id) => run[id]?.(),
    setMarkdown(md, docDir) {
      ctx.docDir = docDir;
      loading = true;
      try {
        editor.commands.setContent(md || '', { contentType: 'markdown', emitUpdate: false });
        editor.commands.setTextSelection(0);
        editor.view.dispatch(editor.state.tr.setMeta(foldKey, { set: [] }).setMeta('addToHistory', false));
      } finally { loading = false; }
      lastFoldKeys = '';
      slash.close();
      linkBar.hidden = true; ctxBar.hidden = true; imgGrip.hidden = true; ctxKey = '';
    },
    getMarkdown: () => editor.getMarkdown(),
    /** 글자 수를 셀 본문 글 (고른 부분이 있으면 selected 에 그 글). 그림·각주 번호는 빠지고 문단·줄은 \n 으로 나뉜다 */
    plainText() {
      const { doc, selection: { from, to, empty } } = editor.state;
      const leaf = (n) => (n.type.name === 'hardBreak' ? '\n' : '');
      return { text: doc.textBetween(0, doc.content.size, '\n', leaf), selected: empty ? '' : doc.textBetween(from, to, '\n', leaf) };
    },
    /** 고른 부분의 md (빈 선택이면 null) — 새 문서로 빼기용 */
    selectionMarkdown() {
      const { from, to, empty } = editor.state.selection;
      if (empty) return null;
      const md = editor.markdown.serialize(editor.state.doc.type.create(null, filterAnchors(editor.state.doc.cut(from, to).content, () => false)).toJSON()).trim();
      return { md, text: editor.state.doc.textBetween(from, to, '\n', ' ').trim(), from, to };
    },
    /** from~to 를 링크 하나로 바꾼다 (한 문단 안이면 글자로, 여러 덩어리면 링크 문단으로) */
    replaceWithLink(from, to, text, href) {
      const { doc } = editor.state;
      const $f = doc.resolve(from), $t = doc.resolve(to);
      const link = { type: 'text', text, marks: [{ type: 'link', attrs: { href } }] };
      const inline = $f.sameParent($t) && $f.parent.isTextblock && !($f.parentOffset === 0 && $t.parentOffset === $t.parent.content.size && $f.parent.type.name !== 'paragraph');
      c().setTextSelection({ from, to }).insertContent(inline ? link : { type: 'paragraph', content: [link] }).run();
    },
    /** 접힌 제목 되살리기 (foldKeysOf 키 목록) — 문서를 연 뒤 이 PC에 기억한 것 */
    setFolds(keys) {
      const want = new Set(keys || []);
      const seen = {};
      const set = [];
      for (const s of headingSections(editor.state.doc)) {
        const k = `${s.level}|${s.node.textContent.trim()}`;
        const n = seen[k] = (seen[k] ?? -1) + 1;
        if (want.has(`${k}|${n}`)) set.push(s.pos);
      }
      loading = true;
      try { editor.view.dispatch(editor.state.tr.setMeta(foldKey, { set }).setMeta('addToHistory', false)); } finally { loading = false; }
      lastFoldKeys = foldKeysOf(editor.state).join('\n');
    },
    /** 모두 접기(true)·모두 펴기(false) */
    foldAll(on) {
      const set = on ? headingSections(editor.state.doc).map((s) => s.pos) : [];
      let tr = editor.state.tr.setMeta(foldKey, { set });
      if (on) { const first = headingSections(editor.state.doc)[0]; if (first) tr = tr.setSelection(TextSelection.create(tr.doc, first.pos + first.node.nodeSize - 1)); }
      editor.view.dispatch(tr);
    },
    linkTargets: () => linkTargets(editor.state.doc),
    setBrokenLinks(list) { editor.view.dispatch(editor.state.tr.setMeta(brokenKey, new Set(list || [])).setMeta('addToHistory', false)); },
    // 링크 날짜: info = {href: {...}}, opts = {inline, format, newer_mark}
    setLinkDates(info, opts) {
      const cur = linkDatesKey.getState(editor.state);
      editor.view.dispatch(editor.state.tr.setMeta(linkDatesKey, { info: info ?? cur.info, opts: { ...cur.opts, ...(opts || {}) } }).setMeta('addToHistory', false));
      updateBars();
    },
    setAutoSymbols(on) { autoSymbolsOn = on !== false; },
    // 링크 종류 아이콘: opts = {notes, web} (false 면 그 종류는 붙이지 않음)
    setLinkIcons(opts) {
      iconOpts = { ...(opts || {}) };
      editor.view.dispatch(editor.state.tr.setMeta(linkIconsKey, true).setMeta('addToHistory', false));
    },
    setDocDir(d) { ctx.docDir = d; },
    focus(pos) {
      // TipTap focus 명령은 requestAnimationFrame 뒤에 DOM 포커스를 준다 → 즉시 포커스도 함께
      if (pos === 'start') editor.commands.setTextSelection(1);
      editor.view.focus();
      editor.commands.focus();
    },
    // 메일용 복사 재료: 고른 부분(없으면 문서 전체)을 화면에 그려진 모양 그대로 복제 (다이어그램·계산 결과 포함)
    mailSource(wholeDoc = false) {
      const { view } = editor;
      const live = view.dom;
      const sel = view.state.selection;
      if (!wholeDoc && !sel.empty) {
        const ds = window.getSelection();
        if (ds?.rangeCount && !ds.isCollapsed && live.contains(ds.anchorNode)) {
          const frag = ds.getRangeAt(0).cloneContents();
          return { frag, live, part: true };
        }
        const { dom } = view.serializeForClipboard(sel.content()); // 표 칸 고르기 등 글자 범위가 아닌 고르기
        const frag = document.createDocumentFragment();
        frag.append(...dom.childNodes);
        return { frag, live, part: true };
      }
      const frag = document.createDocumentFragment();
      frag.append(...[...live.childNodes].map((n) => n.cloneNode(true)));
      return { frag, live, part: false };
    },
    insertLink(text, href) {
      c().insertContent([{ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] }, { type: 'text', text: ' ' }]).run();
    },
    // 링크 여러 개를 커서 자리 글 안에 sep 으로 이어서 (한 번에 되돌리기)
    insertLinks(links, sep = ', ') {
      const content = [];
      links.forEach(({ text, href }, i) => {
        if (i) content.push({ type: 'text', text: sep });
        content.push({ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] });
      });
      content.push({ type: 'text', text: ' ' });
      c().insertContent(content).run();
    },
    // 링크 여러 개를 한 줄에 하나씩: list = 글머리 목록, 아니면 줄마다 문단
    insertLinkBlocks(links, list = true) {
      const paras = links.map(({ text, href }) => ({ type: 'paragraph', content: [{ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] }] }));
      c().insertContent(list ? { type: 'bulletList', content: paras.map((p) => ({ type: 'listItem', content: [p] })) } : paras).run();
    },
    insertText(t) {
      editor.view.focus(); // 편집기의 focus 명령은 다음 화면 그리기까지 미뤄져, 고르기 창을 닫은 직후 친 글자가 빠진다
      c().insertContent(t).run();
    },
    currentDue: () => currentTask()?.due ?? null,
    setDue,
    insertImage(src, alt = '') {
      c().insertContent([{ type: 'image', attrs: { src, alt } }, { type: 'text', text: ' ' }]).run();
    },
    insertMarkdown(md) {
      c().insertContent(md, { contentType: 'markdown' }).run();
    },
    setLang(lang) { c().updateAttributes('codeBlock', { language: lang || null }).run(); },
    linkAttrs() {
      if (!editor.isActive('link')) return null;
      const { state } = editor;
      editor.commands.extendMarkRange('link');
      const { from, to } = editor.state.selection;
      return { href: editor.getAttributes('link').href || '', text: state.doc.textBetween(from, to) };
    },
    replaceLink(text, href) {
      c().extendMarkRange('link').insertContent({ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] }).run();
    },
    selectedText() {
      const { from, to } = editor.state.selection;
      return editor.state.doc.textBetween(from, to);
    },
    caretRect() {
      const { from } = editor.state.selection;
      try {
        const r = editor.view.coordsAtPos(from);
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      } catch { return host.getBoundingClientRect(); }
    },
    /** 커서 자리에 글자 넣기 (@이름 뒤 등) */
    insertText(text) { editor.chain().focus().insertContent(text).run(); },
    /** 목차: 문서의 제목(h1~h3) [{level, text, pos}] */
    headings() {
      const out = [];
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'heading' && node.attrs.level <= 3) {
          const text = node.textContent.trim();
          if (text) out.push({ level: node.attrs.level, text, pos });
        }
        return node.type.name !== 'heading'; // 제목 안쪽은 볼 필요 없음
      });
      return out;
    },
    /** 편집기 안 제목 DOM (headings() 와 같은 순서) */
    headingEls() {
      return [...editor.view.dom.querySelectorAll('h1, h2, h3')].filter((el) => el.textContent.trim());
    },
    /** 목차 아래 할 일: 문서의 할 일 [{pos, depth, checked, text(원래 글), base, prio, repeat, wait, due, done}] */
    todos() { return docTodos(editor.state.doc, taskFields); },
    /** 할 일 체크를 바꾼다. 그사이 본문이 바뀌어 그 할 일이 아니면 false (완료일·반복 다음 회차는 편집기에서 누른 것과 같이 처리됨) */
    toggleTodo(t) {
      const node = editor.state.doc.nodeAt(t.pos);
      if (node?.type.name !== 'taskItem' || node.attrs.checked !== t.checked || node.firstChild?.textContent !== t.text) return false;
      editor.view.dispatch(editor.state.tr.setNodeAttribute(t.pos, 'checked', !t.checked));
      return true;
    },
    /** 할 일로 커서를 옮기고(접힌 구역이면 펴짐) 그 DOM 을 준다 (스크롤은 부르는 쪽에서) */
    gotoTodo(pos) {
      if (editor.state.doc.nodeAt(pos)?.type.name !== 'taskItem') return null;
      editor.chain().setTextSelection(pos + 2).run();
      return editor.view.nodeDOM(pos);
    },
    /** pos(제목 시작)로 커서를 옮긴다 (스크롤은 부르는 쪽에서: 편집 칸만 움직이도록) */
    gotoHeading(pos) {
      editor.chain().setTextSelection(pos + 1).run();
    },
    /** href 링크의 글자 (nearPos 에 가까운 것) */
    linkText(href, nearPos) {
      let best = null;
      editor.state.doc.descendants((node, pos) => {
        if (node.isText && node.marks.some((m) => m.type.name === 'link' && m.attrs.href === href)
          && (!best || Math.abs(pos - nearPos) < Math.abs(best.pos - nearPos))) best = { pos, text: node.text };
      });
      return best?.text || '';
    },
    /** href 링크(nearPos 에 가장 가까운 것)가 있는 줄 바로 아래에 `label` + [name](link) 문단을 넣는다.
     *  목록 항목 안이면 같은 항목 안 다음 줄, 아니면 다음 문단. 바로 아래에 같은 사본 링크가 있으면 넣지 않음 */
    insertCopyBelow(href, nearPos, label, name, link) {
      const { state } = editor;
      let best = -1;
      state.doc.descendants((node, pos) => {
        if (node.isText && node.marks.some((m) => m.type.name === 'link' && m.attrs.href === href)) {
          if (best < 0 || Math.abs(pos - nearPos) < Math.abs(best - nearPos)) best = pos;
        }
      });
      if (best < 0) return false;
      const $p = state.doc.resolve(best + 1);
      const after = $p.after($p.depth);
      const next = state.doc.nodeAt(after);
      let dup = false;
      next?.descendants((n) => { if (n.isText && n.marks.some((m) => m.type.name === 'link' && m.attrs.href === link)) dup = true; });
      if (dup) return false;
      const { schema } = state;
      const para = schema.nodes.paragraph.create(null, [schema.text(label), schema.text(name, [schema.marks.link.create({ href: link })])]);
      editor.view.dispatch(state.tr.insert(after, para));
      return true;
    },
    /** 문서 안에서 href가 hrefs 중 하나인 링크 텍스트(와 이미지)를 지움 — 첨부 실행 취소용 */
    removeLinks(hrefs) {
      const set = new Set(hrefs);
      const ranges = [];
      editor.state.doc.descendants((node, pos) => {
        if (node.isText && node.marks.some((m) => m.type.name === 'link' && set.has(m.attrs.href))) ranges.push([pos, pos + node.nodeSize]);
        if (node.type.name === 'image' && set.has(node.attrs.src)) ranges.push([pos, pos + node.nodeSize]);
      });
      if (!ranges.length) return;
      let tr = editor.state.tr;
      for (const [a, b] of ranges.reverse()) {
        // 뒤에 붙인 공백 한 칸도 함께
        const after = tr.doc.textBetween(b, Math.min(b + 1, tr.doc.content.size), '', '');
        tr = tr.delete(a, after === ' ' ? b + 1 : b);
      }
      editor.view.dispatch(tr);
    },
    ...memoApi(editor),
    escapeHtml,
    destroy() { slash.destroy(); editor.destroy(); },
  };
}
