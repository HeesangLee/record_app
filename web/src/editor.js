// TipTap 편집기 구성 (1단계 테스트에서 선정)
import { Editor, Extension, InputRule, Node, mergeAttributes } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight';
import { createLowlight, common } from 'lowlight';
import powershell from 'highlight.js/lib/languages/powershell';
import dos from 'highlight.js/lib/languages/dos';
import { Markdown } from '@tiptap/markdown';
import { TaskList, TaskItem } from '@tiptap/extension-list';
import { TableKit, TableCell, TableHeader } from '@tiptap/extension-table';
import Image from '@tiptap/extension-image';
import Link from '@tiptap/extension-link';
import { Placeholder } from '@tiptap/extensions';
import { attachSlash } from './slash.js';
import { h, escapeHtml } from './ui.js';
import { isExternal, joinRel, safeDecode } from './api.js';

/** 현재 문서 폴더 (records 기준, 예: "notes") — 이미지 상대경로 표시용 */
export const ctx = { docDir: 'notes' };

export function recUrl(src) {
  if (!src || isExternal(src) || src.startsWith('/') || src.startsWith('#')) return src;
  const rel = joinRel(ctx.docDir, safeDecode(src.split('#')[0]));
  if (rel == null) return src;
  return '/rec/' + rel.split('/').map(encodeURIComponent).join('/');
}

// md에는 ../assets/x.png 그대로 저장, 화면에는 /rec/assets/x.png 로 표시
const RecImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      src: { default: null, parseHTML: (el) => el.getAttribute('data-src') || el.getAttribute('src') },
    };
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

export const CODE_LANGS = ['', 'python', 'javascript', 'typescript', 'bash', 'powershell', 'bat', 'json', 'yaml', 'sql',
  'html', 'css', 'xml', 'c', 'cpp', 'csharp', 'java', 'kotlin', 'go', 'rust', 'php', 'ruby', 'swift', 'r', 'lua',
  'ini', 'diff', 'makefile', 'markdown', 'text'];

// 코드 색상(문법 강조): highlight.js 주요 언어 + PowerShell·배치파일. 저장되는 md는 그대로 ```언어
const lowlight = createLowlight(common);
lowlight.register({ powershell, dos });
lowlight.registerAlias({ dos: ['bat', 'cmd'], plaintext: ['text', 'txt'] });
/** 설정 창 미리보기용: 코드 → 색칠된 HTML */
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
function contentExtensions() {
  return [
    StarterKit.configure({ link: false, codeBlock: false }),
    CodeBlock,
    PlainLink,
    TaskList,
    TaskItem.configure({ nested: true }),
    // md 표 칸에는 목록·코드 블록을 담을 수 없으므로 칸 안은 문단만 허용
    TableKit.configure({ table: { resizable: false }, tableCell: false, tableHeader: false }),
    TableCell.extend({ content: 'paragraph+' }),
    TableHeader.extend({ content: 'paragraph+' }),
    RecImage,
    RawHtml,
    Markdown,
  ];
}

/** 읽기 전용 보기 (휴지통 문서 미리보기). 링크는 열지 않음 */
export function createViewer(el) {
  const viewer = new Editor({ element: el, editable: false, extensions: contentExtensions(), content: '', contentType: 'markdown' });
  el.addEventListener('click', (e) => { if (e.target.closest('a')) e.preventDefault(); });
  return {
    show(md, docDir) {
      ctx.docDir = docDir;
      viewer.commands.setContent(md || '', { contentType: 'markdown', emitUpdate: false });
    },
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

  const editor = new Editor({
    element: host,
    extensions: [
      BulletToTask,
      ...contentExtensions(),
      Placeholder.configure({ placeholder: '내용 입력…  `/` 명령, `[[` 문서 링크' }),
    ],
    content: '',
    contentType: 'markdown',
    onUpdate: () => { if (!loading) opts.onChange(); },
    onSelectionUpdate: () => updateBars(),
    onTransaction: () => updateBars(),
    onBlur: () => setTimeout(updateBars, 150),
    editorProps: {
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

  let loading = false;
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
    }
  });

  // 링크: 일반 클릭은 커서만, Ctrl+클릭은 열기. 브라우저 기본 이동은 항상 막음
  host.addEventListener('click', (e) => {
    const a = e.target.closest('a');
    if (!a || !host.contains(a)) return;
    e.preventDefault();
    if ((e.ctrlKey || e.metaKey) && e.shiftKey) opts.onRevealLink(a.getAttribute('href')); // Ctrl+Shift+클릭: 폴더 열기
    else if (e.ctrlKey || e.metaKey) opts.onOpenLink(a.getAttribute('href'));
  });
  host.addEventListener('auxclick', (e) => { if (e.target.closest('a')) e.preventDefault(); });

  // ---------- 링크 말풍선 · 표/코드 도구 막대 ----------
  const linkBar = h('div', { class: 'floatbar linkbar', hidden: true });
  const ctxBar = h('div', { class: 'floatbar ctxbar', hidden: true });
  el.append(linkBar, ctxBar);
  linkBar.addEventListener('mousedown', (e) => e.preventDefault());
  // 언어 상자에서 다른 곳으로 나가면 막대 정리
  ctxBar.addEventListener('focusout', () => setTimeout(() => {
    if (!editor.isFocused && !el.contains(document.activeElement)) { linkBar.hidden = true; ctxBar.hidden = true; ctxKey = ''; }
  }, 0));
  ctxBar.addEventListener('mousedown', (e) => { if (e.target.tagName !== 'SELECT') e.preventDefault(); });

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

  let ctxKey = '';
  function updateBars() {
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
        linkBar.append(
          h('span', { class: 'lb-href', title: safeDecode(href) }, safeDecode(href)),
          h('button', { onclick: () => opts.onOpenLink(href) }, '열기'),
          // 웹 링크가 아니면 파일이 있는 폴더를 탐색기로 열고 그 파일을 선택해 보여 줌
          /^(https?|mailto):/i.test(href) ? null
            : h('button', { title: (/Mac/i.test(navigator.platform) ? 'Finder' : '탐색기') + '에서 이 파일이 있는 폴더 열기', onclick: () => opts.onRevealLink(href) }, '폴더 열기'),
          h('button', { onclick: () => opts.onCommand('editLink') }, '수정'),
          h('button', { onclick: () => c().extendMarkRange('link').unsetLink().run() }, '해제'),
        );
        placeBar(linkBar, a, false);
      }
    } else linkBar.hidden = true;

    // 표 / 코드 블록
    if (editor.isActive('table')) {
      const t = nodeDomAtSelection('table');
      if (t) {
        if (ctxKey !== 'table') {
          ctxKey = 'table';
          ctxBar.innerHTML = '';
          const b = (label, fn, title) => h('button', { title: title || label, onclick: () => { fn(); } }, label);
          ctxBar.append(
            b('+ 행', () => c().addRowAfter().run(), '아래에 행 추가'),
            b('+ 열', () => c().addColumnAfter().run(), '오른쪽에 열 추가'),
            b('− 행', () => c().deleteRow().run(), '현재 행 삭제'),
            b('− 열', () => c().deleteColumn().run(), '현재 열 삭제'),
            b('표 삭제', () => c().deleteTable().run()),
          );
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
          ctxBar.append(h('span', { class: 'muted' }, '언어'), sel);
        }
        placeBar(ctxBar, pre, true);
      }
    } else { ctxBar.hidden = true; ctxKey = ''; }
  }
  document.addEventListener('scroll', () => { if (!linkBar.hidden || !ctxBar.hidden) updateBars(); }, true);

  return {
    editor,
    run: (id) => run[id]?.(),
    setMarkdown(md, docDir) {
      ctx.docDir = docDir;
      loading = true;
      try {
        editor.commands.setContent(md || '', { contentType: 'markdown', emitUpdate: false });
        editor.commands.setTextSelection(0);
      } finally { loading = false; }
      slash.close();
      linkBar.hidden = true; ctxBar.hidden = true; ctxKey = '';
    },
    getMarkdown: () => editor.getMarkdown(),
    setDocDir(d) { ctx.docDir = d; },
    focus(pos) {
      // TipTap focus 명령은 requestAnimationFrame 뒤에 DOM 포커스를 준다 → 즉시 포커스도 함께
      if (pos === 'start') editor.commands.setTextSelection(1);
      editor.view.focus();
      editor.commands.focus();
    },
    insertLink(text, href) {
      c().insertContent([{ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] }, { type: 'text', text: ' ' }]).run();
    },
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
    escapeHtml,
    destroy() { slash.destroy(); editor.destroy(); },
  };
}
