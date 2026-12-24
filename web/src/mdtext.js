// md 원문 지키기: 저장할 때 꼭 필요한 글자만 이스케이프하고, 앱이 다루지 않는 문법(각주·[[노트]]·<kbd> 등)을 그대로 남긴다.
// + 형광펜 `==글==`
import { Extension, Mark, markInputRule, mergeAttributes } from '@tiptap/core';
import { FootnoteRef } from './footnote.js';

// Word 내보내기(app/export.py HIGHLIGHT_RE)와 같은 규칙. 코드(`a==b`) 안의 == 는 끝으로 보지 않는다
const HIGHLIGHT_RE = /^==(?!=)(?=\S)((?:`[^`]*`|\\[\s\S]|[^=`\\]|=(?!=))+?)==(?!=)/;
const HIGHLIGHT_ANY = /==(?!=)(?=\S)(?:[^=]|=(?!=))+?==(?!=)/;

/** 본문 글자 → md 글자 */
export function encodeText(text) {
  // 각주 [^1] 과 [[노트]] 의 괄호는 그대로 (바로 뒤에 ( [ 가 오면 링크로 읽히므로 이스케이프)
  const keep = new Set();
  for (const m of text.matchAll(/\[\[[^[\]\n]+\]\](?![([:])|\[\^[^[\]\s]+\](?!\()/g)) {
    for (let i = 0; i < m[0].length; i++) if (m[0][i] === '[' || m[0][i] === ']') keep.add(m.index + i);
  }
  const word = (ch) => !!ch && /[\p{L}\p{N}]/u.test(ch);
  let out = text.replace(/[\\`*~[\]_&<>]/g, (ch, i) => {
    const prev = text[i - 1], next = text[i + 1];
    switch (ch) {
      case '[': case ']': return keep.has(i) ? ch : '\\' + ch;
      case '_': return word(prev) && word(next) ? ch : '\\_'; // file_name 은 기울임이 되지 않음
      // 앱이 읽을 때 풀어 주는 표기(&lt; &#39;)처럼 생긴 글자만. R&D 나 &copy; 는 그대로
      case '&': return /^&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|lt|gt|quot|amp);/.test(text.slice(i, i + 12)) ? '&amp;' : ch;
      case '<': return next === undefined || /[A-Za-z/!?]/.test(next) ? '&lt;' : ch; // 태그로 읽힐 수 있을 때만
      case '>': return /(^|\n)[ \t]*$/.test(text.slice(0, i)) ? '&gt;' : ch; // 줄 앞에서만 인용이 됨
      default: return '\\' + ch;
    }
  });
  if (HIGHLIGHT_ANY.test(out)) out = out.replace(/==+/g, (m) => '\\=' + m.slice(1));
  return out;
}

// ---------- 글 안의 HTML 태그 ----------
// 편집기에 해당 모양이 없으면 TipTap 이 태그를 버리므로 태그마다 mark 를 둔다 (속성은 원문 그대로 보관)
const TAGS = ['kbd', 'sub', 'sup', 'mark', 'small', 'big', 'ins', 'abbr', 'cite', 'dfn', 'q', 'samp', 'var', 'span', 'font'];
const OPEN_RE = new RegExp(`^<(${TAGS.join('|')})(\\s[^>]*)?>$`, 'i');

/** 여는 태그 … 닫는 태그 토큰을 하나(html_kbd 등)로 묶는다 */
export function groupHtml(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const m = t.type === 'html' && OPEN_RE.exec(t.raw || '');
    if (m && !/\/>$/.test(t.raw)) {
      const tag = m[1].toLowerCase();
      const close = new RegExp(`^</${tag}\\s*>$`, 'i'), open = new RegExp(`^<${tag}[\\s>]`, 'i');
      let depth = 1, j = i + 1;
      for (; j < tokens.length; j++) {
        if (tokens[j].type !== 'html') continue;
        if (close.test(tokens[j].raw)) depth--;
        else if (open.test(tokens[j].raw)) depth++;
        if (!depth) break;
      }
      if (j < tokens.length && j > i + 1) {
        const inner = tokens.slice(i + 1, j);
        const memo = tag === 'span' && /^\s+data-memo="([^"]*)"\s*$/.exec(m[2] || ''); // 노트 메모 표시 (memo.js)
        out.push({ type: memo ? 'memo' : 'html_' + tag, ids: memo?.[1], raw: tokens.slice(i, j + 1).map((x) => x.raw).join(''), attrs: m[2] || '', tokens: inner });
        i = j;
        continue;
      }
    }
    out.push(t);
  }
  return out;
}

// 위·아래 첨자 단축키. md 에는 <sup>…</sup> 로 저장. 브라우저가 먼저 가져가는 키는 피함:
// Ctrl+= · Ctrl+Shift+= 는 화면 확대, Ctrl+. 은 크롬(PC에 따라)이 가져감 → Shift 를 더한 . ,
const SCRIPT_KEYS = { sup: 'Mod-Shift-.', sub: 'Mod-Shift-,' };
const tagMark = (tag) => Mark.create({
  name: 'html_' + tag,
  inclusive: !!SCRIPT_KEYS[tag], // 첨자는 굵게처럼 이어 쓰고, 같은 키로 끈다
  ...(SCRIPT_KEYS[tag] ? { excludes: 'html_sup html_sub' } : {}), // 위·아래 첨자는 하나만 (`_` 는 '모든 서식'이라 쓰지 않음: 굵게·메모까지 지워짐)
  addKeyboardShortcuts() {
    return SCRIPT_KEYS[tag] ? { [SCRIPT_KEYS[tag]]: () => this.editor.commands.toggleMark(this.name) } : {};
  },
  addAttributes() {
    return { raw: { default: '', parseHTML: (el) => el.getAttribute('data-ih') || '', renderHTML: () => ({}) } };
  },
  parseHTML: () => [{ tag: `${tag}[data-ih]`, priority: 60 }],
  renderHTML({ mark }) {
    const raw = mark.attrs.raw || '';
    // 속성은 저장만 하고 화면에는 글자색만 옮긴다
    const color = /(?:^|[\s;"'])color\s*[:=]\s*["']?\s*(#[0-9a-f]{3,8}|[a-z]+)/i.exec(raw)?.[1];
    return [tag, { 'data-ih': raw, ...(color ? { style: `color: ${color}` } : {}) }, 0];
  },
  markdownTokenName: 'html_' + tag,
  parseMarkdown: (token, helpers) => helpers.applyMark('html_' + tag, helpers.parseInline(token.tokens || []), { raw: token.attrs || '' }),
  renderMarkdown: (node, helpers) => `<${tag}${node.attrs?.raw || ''}>${helpers.renderChildren(node)}</${tag}>`,
});

// ---------- 형광펜 ----------
export const Highlight = Mark.create({
  name: 'highlight',
  parseHTML: () => [{ tag: 'mark:not([data-ih])' }],
  renderHTML: ({ HTMLAttributes }) => ['mark', mergeAttributes(HTMLAttributes), 0],
  markdownTokenName: 'highlight',
  markdownTokenizer: {
    name: 'highlight',
    level: 'inline',
    start: (src) => src.indexOf('=='),
    tokenize(src, _tokens, lexer) {
      const m = HIGHLIGHT_RE.exec(src);
      if (!m || /\s$/.test(m[1])) return undefined;
      return { type: 'highlight', raw: m[0], text: m[1], tokens: lexer.inlineTokens(m[1]) };
    },
  },
  parseMarkdown: (token, helpers) => helpers.applyMark('highlight', helpers.parseInline(token.tokens || [])),
  renderMarkdown: (node, helpers) => `==${helpers.renderChildren(node)}==`,
  addCommands() {
    return { toggleHighlight: () => ({ commands }) => commands.toggleMark(this.name) };
  },
  addKeyboardShortcuts() {
    return { 'Mod-Shift-h': () => this.editor.commands.toggleHighlight() };
  },
  addInputRules() {
    // `x==1` 같은 식을 치는 중에는 바꾸지 않음 (영문·숫자 바로 뒤의 == 제외)
    return [markInputRule({ find: /(?<![\w=])==(?=\S)([^=]*[^=\s])==$/, type: this.type })];
  },
});

// `[^1]: 낱말` 한 줄은 md 부품이 링크 정의로 읽어 지워 버린다 → 보통 문단으로 읽기
const FOOTNOTE_RE = /^\[\^[^\]\s]+\]:[^\n]*(?:\n(?![ \t]*(?:\n|$))[^\n]+)*(?:\n+|$)/;
const Footnotes = Extension.create({
  name: 'footnoteText',
  markdownTokenizer: {
    name: 'footnoteText',
    level: 'block',
    start: () => -1,
    tokenize(src, _tokens, lexer) {
      const m = FOOTNOTE_RE.exec(src);
      if (!m) return undefined;
      const text = m[0].replace(/\n+$/, '');
      return { type: 'paragraph', raw: m[0], text, tokens: lexer.inlineTokens(text) };
    },
  },
});

/** TipTap 의 md 변환기를 위 규칙으로 바꾼다 */
export function patchManager(manager) {
  const encode = manager.encodeTextForMarkdown.bind(manager);
  // 코드 안이면 원래 함수가 글자를 그대로 돌려준다
  manager.encodeTextForMarkdown = (text, node, parent) => (encode('*', node, parent) === '*' ? text : afterNote(node, parent, encodeText(text)));
  // `[^1](참고)` 는 링크로 읽히므로 각주 바로 뒤의 ( 는 이스케이프
  const afterNote = (node, parent, md) => (md.startsWith('(') && parent?.content?.[parent.content.indexOf(node) - 1]?.type === 'footnoteRef' ? '\\' + md : md);
  // 노트 메모(memo.js)는 꾸밈과 엇갈려도 md 가 깨지지 않게 늘 맨 바깥에: 메모가 바뀌는 곳에서 글을 끊어 조각마다 저장하고 <span> 으로 싼다
  // (그대로 두면 굵은 글자 가운데서 메모가 끝날 때 변환기가 나머지를 <strong> 으로 적어 다시 읽지 못한다)
  const render = manager.renderNodesWithMarkBoundaries.bind(manager);
  const memoIds = (n) => (n.type === 'text' && n.marks?.find((m) => m.type === 'memo')?.attrs?.ids) || '';
  manager.renderNodesWithMarkBoundaries = (nodes, parent, separator, level) => {
    if (!nodes.some(memoIds)) return render(nodes, parent, separator, level);
    const bare = nodes.map((n) => (memoIds(n) ? { ...n, marks: n.marks.filter((m) => m.type !== 'memo') } : n));
    const owner = parent && !Array.isArray(parent) ? { ...parent, content: bare } : parent;
    let out = '';
    for (let i = 0, j; i < nodes.length; i = j) {
      const ids = memoIds(nodes[i]);
      for (j = i + 1; j < nodes.length && memoIds(nodes[j]) === ids; j++);
      const part = render(bare.slice(i, j), owner, separator, level);
      out += ids ? `<span data-memo="${ids}">${part}</span>` : part;
    }
    return out;
  };
  const inline = manager.parseInlineTokens.bind(manager);
  manager.parseInlineTokens = (tokens) => inline(groupHtml(tokens));
}
const KeepSource = Extension.create({
  name: 'keepSource',
  priority: 1, // Markdown 확장이 변환기를 만든 뒤
  onBeforeCreate() { patchManager(this.editor.markdown); },
});

export const mdTextExtensions = [Highlight, ...TAGS.map(tagMark), FootnoteRef, Footnotes, KeepSource];
