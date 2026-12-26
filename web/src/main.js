import './style.css';
import { buildMailHtml, copyHtml } from './mailcopy.js';
import { createMemoPanel } from './memopanel.js';
import { api, ApiError, baseName, dirOf, encodeKeepKorean, fileUrl, FM, IS_MAC, K, isExternal, joinRel, looksLikePath, relPath, trimPath, safeDecode } from './api.js';
import { fillKeys } from './keys.js';
import { listState, shouldReveal } from './listpane.js';
import { createRightPane } from './rightpane.js';
import { defaultOn, inRange, missingTags, tagChanges, undoChanges } from './reftags.js';
import { createEditor, createViewer, highlightHtml, nowStrings, dueState, CODE_LANGS, PRIO_OPTIONS, PRIO_NONE, REPEAT_OPTIONS, repeatLabel } from './editor.js';
import { CODE_THEMES, applyCodeTheme, UI_THEMES, applyUiTheme } from './codetheme.js';
import { findSymbols, pushRecent } from './symbols.js';
import { confirmDialog, escapeHtml, h, openDialog, openMenu, openPicker, toast } from './ui.js';
import { jamo, koMatch } from './slash.js';
import { countChars } from './charcount.js';
import { chipText, describe, describeTitle, shortDay, relDay, FILE_ICON, fileIcon } from './linkfmt.js';

const $ = (id) => document.getElementById(id);

// ---------- 상태 ----------
const S = {
  meta: { tags: [], types: [], templates: [], folders: {}, settings: {} },
  filter: { q: '', tags: [], tag_mode: 'and', statuses: [], folder: 'all', period: '', from: '', to: '', sort: 'updated' },
  items: [],
  sel: new Set(), // 목록에서 Ctrl·Shift+클릭으로 고른 문서 id
  doc: null, // 열린 문서 {id, path, title, tags, summary, status, type, created, updated, mtime, backlinks}
  baseline: '', // 불러온 직후 본문 md (변경 감지용)
  dirty: new Set(), // 'title' | 'body' | 'tags' | 'summary' | 'status'
  saving: null, // 진행 중 저장 Promise
  conflict: false,
  timer: null,
};

const ed = createEditor({
  el: $('editor'),
  onChange: () => { markDirty('body'); outlineSoon(); charsSoon(); memo.bodyChanged(); },
  onMemo: (ids) => memo.pick(ids),
  onAddMemo: () => memo.addHere(),
  onSelection: () => charsSoon(),
  onMention: (name) => showHub('@' + name),
  onCommand: (id) => runCommand(id),
  onOpenLink: (href) => openHref(href),
  onOpenLinkTab: (href) => openHrefTab(href),
  onOpenLinkRight: (href) => openHrefRight(href),
  onOpenLinkEditor: (href) => openHref(href, { editor: true }),
  onFindUpdate: (st) => onFindStatus(st),
  onRevealLink: (href) => revealHref(href),
  onCopyLink: (href, pos) => copyLinkBelow(href, pos),
  onWebPdf: (href, pos) => webPdfBelow(href, pos),
  onSplitLink: (href, pos) => splitDialog(href, S.doc?.id, { href, pos }),
  onJoinLink: (href) => joinParts(href, S.doc?.id),
  onCopyHref: (href) => copyHref(href),
  onNotice: (msg) => toast(msg),
  onPreviewSheet: (href) => previewSheet(href),
  onFiles: (files) => handleFiles(files),
  // 글자를 고른 채 경로를 붙여넣으면 고른 글자를 그 파일 링크로
  pathHref: (text) => { const p = looksLikePath(text); return p ? fileUrl(p) : null; },
  // 제목 접기: 문서별로 이 PC(브라우저)에 기억
  onFoldChange: (keys) => {
    if (!S.doc) return;
    try {
      if (keys.length) localStorage.setItem('folds:' + S.doc.id, JSON.stringify(keys));
      else localStorage.removeItem('folds:' + S.doc.id);
    } catch { /* 기억 못 해도 지금 화면은 접힘 */ }
  },
  // 웹 주소만 붙여넣으면 페이지 제목을 가져와 링크 글자로 (서버가 가져옴, 못 가져오면 주소 그대로)
  fetchLinkTitle: async (url) => (await api.linkTitle(url)).title,
  onPastePath: (text) => {
    const p = looksLikePath(text);
    if (!p) return false;
    ed.insertLink(baseName(p).trim() || baseName(p), fileUrl(p));
    return true;
  },
});

// ---------- 노트 메모 (문장·노트 전체에 다는 메모, app/notememo.py) ----------
// 나란히 보기 (오른쪽 읽기 전용 칸)
const rpane = createRightPane({
  getLeft: () => S.doc,
  openLeft: (id) => openDoc(id),
  onLink: (href, d) => rpaneLink(href, d),
  onLayout: () => outlineSoon(),
  listHidden: () => listHidden(),
  hideList: (hide) => setListHidden(hide, { remember: false }),
  badge: (st) => (st ? statusBadge(st) : null),
  time: (t) => shortTime(t),
});
const memo = createMemoPanel({
  box: $('memo-panel'), button: $('btn-notememo'), ed,
  doc: () => ($('doc-inner').hidden ? null : S.doc),
  change: () => markDirty('memos'),
  layout: () => renderOutline(),
  roomy: () => memoRoomy(),
  toTodo: (id) => memoToTodo(S.doc.id, id),
  goto: (el) => { if (window.innerWidth <= 1000) { el.scrollIntoView({ block: 'center' }); return; } const doc = $('doc'), r = doc.getBoundingClientRect(), t = el.getBoundingClientRect(); if (t.top < r.top + 56 || t.bottom > r.bottom - 60) doc.scrollTop += t.top - r.top - r.height / 3; },
});

// ---------- 목록·필터 ----------
/** 기간 → [date_from, date_to] ('직접 선택'이면 입력한 from~to) */
function dateRange(f) {
  if (f.period === 'custom') {
    let [a, b] = [f.from, f.to];
    if (a && b && a > b) [a, b] = [b, a]; // 거꾸로 고르면 바로잡음
    return [a || '', b || ''];
  }
  if (f.period === '') return ['', ''];
  const d = new Date();
  d.setDate(d.getDate() - Number(f.period));
  const p = (n) => String(n).padStart(2, '0');
  return [`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, ''];
}

let listSeq = 0;
async function loadList() {
  const f = S.filter;
  const my = ++listSeq;
  rpane.refreshSoon(); // 저장·할 일 체크·외부 변경 뒤: 오른쪽에 띄운 노트도 새로
  const was = S.listState;
  S.listState = listState(f);
  if (shouldReveal(was, S.listState, document.body.classList.contains('board-mode'))) revealList();
  if (!['all', 'notes', 'ai_outputs', 'important'].includes(f.folder) && S.sel.size) selClear();
  renderActiveFilters();
  if (S.meta.people) renderPeople();
  if (isIndexView()) paintIndex(S.hub.trim());
  sideBadges();
  document.body.classList.toggle('trash-mode', f.folder === 'trash');
  if (f.folder === 'trash') {
    const res = await api.trashList();
    if (my !== listSeq) return;
    S.trashItems = res.items;
    S.meta.trash = res.items.length;
    renderTrashList();
    renderFolders();
    return;
  }
  document.body.classList.toggle('src-mode', f.folder.startsWith('src:'));
  if (srcKeyOf(f.folder)) { await loadSrcList(srcKeyOf(f.folder), my); return; }
  document.body.classList.toggle('inbox-mode', f.folder === 'inbox');
  if (f.folder === 'inbox') {
    let res;
    try { res = await api.inboxList(); } catch (e) { toast('inbox 를 읽지 못했습니다: ' + e.message, { error: true }); return; }
    if (my !== listSeq) return;
    S.inboxItems = res.items;
    renderInboxList();
    renderFolders();
    return;
  }
  const [dfrom, dto] = dateRange(f);
  if (S.board) renderBoard(); // 칸반이 떠 있으면 같은 조건(검색·태그·상태·기간)으로 새로
  if (S.cal) renderCal();
  if (S.hub) renderHub();
  document.body.classList.toggle('todo-mode', f.folder === 'todo');
  // 할 일 보기는 마감일순이 기본, 다른 보기로 나가면 수정일순으로
  const dueOpt = $('sort').querySelector('option[value="due"]');
  dueOpt.hidden = f.folder !== 'todo';
  if (f.folder === 'todo' && f.sort === 'updated' && !S.todoSortChosen) f.sort = 'due';
  if (f.folder !== 'todo' && f.sort === 'due') f.sort = 'updated';
  $('sort').value = f.sort;
  $('sort').hidden = f.folder === 'todo' && S.todoView === 'done'; // 한 일은 항상 완료일순
  if (!$('empty').hidden) renderToday(); // 오늘 보기가 떠 있으면 숫자·목록도 새로
  if (f.folder === 'todo') {
    const res = await api.todos({ q: f.q, tags: f.tags, tag_mode: f.tag_mode, statuses: f.statuses, date_from: dfrom, date_to: dto, sort: f.sort,
      done: S.todoView === 'done' ? 'true' : '' });
    if (my !== listSeq) return;
    S.todoGroups = res.groups;
    S.items = res.groups;
    S.meta.folders = res.folders;
    renderTodoList(res.count);
    renderFolders();
    return;
  }
  const res = await api.list({
    q: f.q, tags: f.tags, tag_mode: f.tag_mode, statuses: f.statuses,
    folder: f.folder === 'important' ? 'all' : f.folder, important: f.folder === 'important' ? 'true' : '',
    date_from: dfrom, date_to: dto, sort: f.sort,
  });
  if (my !== listSeq) return;
  S.items = res.items;
  S.meta.folders = res.folders;
  renderList();
  renderFolders();
}

async function loadMeta() {
  const [meta, people] = await Promise.all([api.meta(), api.people().catch(() => ({ items: [] }))]);
  S.meta = meta;
  S.meta.people = people.items;
  // 사라진 태그는 필터에서 뺀다
  const tagSet = new Set(S.meta.tags.map((t) => t.tag));
  S.filter.tags = S.filter.tags.filter((t) => tagSet.has(t));
  renderFolders();
  renderTags();
  renderPeople();
  renderStatuses();
  document.body.classList.toggle('no-summary', S.meta.settings.show_summary === false);
  applyCodeTheme(S.meta.settings.code_theme);
  applyUiTheme(S.meta.settings.ui_theme);
  applyDocStyle(S.meta.settings.doc_style_values);
  if (S.meta.settings.link_dates) ed.setLinkDates(null, S.meta.settings.link_dates);
  ed.setLinkIcons(S.meta.settings.link_icons);
  ed.setAutoSymbols(S.meta.settings.auto_symbols);
  applyLinkStyle(S.meta.settings.link_style);
  if (!S.sources) loadSources();
  if (isIndexView()) renderIndex(S.hub.trim());
  if (!S.guideNoticed) { S.guideNoticed = true; guideNotice(meta); }
}

// ---------- 앱 안내 파일 (records/CLAUDE.md, .claude/commands) ----------
// 앱을 켤 때 서버가 기록 폴더의 안내 파일을 앱 기본 안내와 맞춘다. 직접 고친 곳과 겹쳐 못 합친 파일만 여기서 고른다
function guideNotice(meta) {
  const g = meta.guide_sync || {};
  const done = [...(g.updated || []), ...(g.merged || [])];
  if (meta.guide_conflicts?.length) {
    toast(`AI 안내 파일 ${meta.guide_conflicts.length}개에 앱의 새 안내를 합치지 못했습니다 (직접 고친 곳과 겹침)`, { ms: 10000, action: { label: '보기', fn: () => guideDialog() } });
  } else if (done.length) {
    toast(`AI 안내 파일을 앱의 새 안내로 맞췄습니다: ${done.join(', ')}`, { ms: 6000 });
  }
}
async function guideDialog() {
  let r;
  try { r = await api.guides(); } catch (e) { toast(e.message, { error: true }); return; }
  const box = h('div', { class: 'form' });
  const paint = () => {
    box.innerHTML = '';
    box.append(h('div', { class: 'hint' }, `기록 폴더의 AI 안내 파일 ${r.files.length}개(CLAUDE.md, .claude/commands/)는 앱을 켤 때 앱의 기본 안내와 맞춥니다. `,
      '직접 고치지 않은 파일은 새 안내로 바꾸고, 고친 파일은 줄 단위로 합칩니다. 고친 곳과 앱이 바꾼 곳이 겹친 파일만 여기서 고릅니다.'));
    if (!r.conflicts.length) { box.append(h('div', { class: 'modal-text' }, '✓ 모든 안내 파일이 앱 안내와 맞습니다.')); return; }
    for (const c of r.conflicts) {
      const pre = h('pre', { class: 'guide-diff' });
      for (const ln of c.diff) pre.append(h('span', { class: ln.startsWith('+') ? 'add' : ln.startsWith('-') ? 'del' : ln.startsWith('@@') ? 'hunk' : '' }, ln + '\n'));
      box.append(h('div', { class: 'guide-item' },
        h('div', { class: 'row-between' }, h('b', { class: 'mono' }, c.rel),
          h('span', {},
            h('button', {
              class: 'outline', title: '앱 안내로 바꿉니다. 지금 파일은 .trash/files/안내/ 에 보관합니다',
              onclick: async () => { try { const x = await api.guideApply(c.rel); toast(`앱 안내로 바꿨습니다 (이전 파일: ${x.backup})`); } catch (e) { toast(e.message, { error: true }); return; } r.conflicts = r.conflicts.filter((y) => y.rel !== c.rel); paint(); },
            }, '앱 안내로 바꾸기'), ' ',
            h('button', {
              class: 'outline', title: '이번 앱 안내는 넘어갑니다. 앱 안내가 다시 바뀌면 그때 다시 합칩니다',
              onclick: async () => { try { await api.guideKeep(c.rel); } catch (e) { toast(e.message, { error: true }); return; } r.conflicts = r.conflicts.filter((y) => y.rel !== c.rel); paint(); },
            }, '내 것 그대로 두기'))),
        h('div', { class: 'hint' }, '- 지금 파일에만 있는 줄 · + 앱 안내에만 있는 줄'), pre));
    }
  };
  paint();
  openDialog({ title: 'AI 안내 파일', width: '720px', body: box, buttons: [{ label: '닫기' }] });
}

const refreshAll = () => Promise.all([loadMeta(), loadList()]);

function renderFolders() {
  const f = S.meta.folders || {};
  const rows = [['all', '전체 문서', f.all], ['important', '★ 중요', f.important], ['todo', '☑ 할 일', f.todo], ['inbox', '📥 inbox', f.inbox], ['ai_outputs', 'AI 결과물', f.ai_outputs], ['trash', '휴지통', S.meta.trash]];
  $('memos-cnt').textContent = f.memos || '';
  $('folders').innerHTML = '';
  $('side-trash').innerHTML = '';
  for (const [key, label, n] of rows) {
    $(key === 'trash' ? 'side-trash' : 'folders').append(h('button', { // 휴지통은 사이드바 맨 아래
      class: 'folder' + (S.filter.folder === key ? ' on' : ''),
      onclick: () => {
        if (key !== 'trash' && trashSel) closeTrashView();
        if (key !== 'inbox' && inboxSel) closeInboxView();
        if (srcSel) { hideSrcView(); showToday(); }
        if (S.board || S.cal || S.help || S.hub) showToday(); // 칸반·달력·도움말·태그 허브에서 목록으로 돌아감
        S.filter.folder = key;
        loadList();
      },
    }, label, ' ', h('span', { class: 'muted' }, n ?? ''),
    key === 'todo' && f.todo_overdue ? h('span', { class: 'overdue', title: '마감일이 지난 할 일' }, `지남 ${f.todo_overdue}`) : null,
    key === 'inbox' && f.inbox ? h('span', { class: 'inbox-new', title: '정리할 자료' }, '정리 대기') : null,
    // 휴지통 줄: 마우스를 올리면 [비우기] (줄 자체가 버튼이라 안쪽은 span 으로)
    key === 'trash' && n ? h('span', {
      class: 'folder-act', role: 'button', tabindex: '0', title: '휴지통 비우기 (영구 삭제)',
      onclick: (e) => { e.preventDefault(); e.stopPropagation(); emptyTrashDialog(); },
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); emptyTrashDialog(); } },
    }, '비우기') : null));
  }
  if (S.sources) renderSources(); // 다른 저장소 줄의 선택 표시도 함께
  sideBadges();
}

// ---------- 사이드바 묶음 접기·펼치기 ----------
// 접은 묶음은 이 브라우저에 기억 (편의 기능이라 저장이 안 돼도 늘 펼친 채로 동작)
const FOLD_KEY = 'side-folded';
let folded = new Set();
try { folded = new Set(JSON.parse(localStorage.getItem(FOLD_KEY) || '[]')); } catch { /* 기억 없음 */ }
function applyFold(g) {
  const on = folded.has(g.dataset.fold);
  g.classList.toggle('collapsed', on);
  g.querySelector('.ftoggle').setAttribute('aria-expanded', String(!on));
}
for (const g of document.querySelectorAll('.fgroup.fold')) {
  applyFold(g);
  g.querySelector('.ftoggle').addEventListener('click', () => {
    const k = g.dataset.fold;
    if (folded.has(k)) folded.delete(k); else folded.add(k);
    try { localStorage.setItem(FOLD_KEY, JSON.stringify([...folded])); } catch { /* 기억 못 해도 지금 화면은 바뀜 */ }
    applyFold(g);
  });
}
// 접힌 묶음에도 지금 걸린 선택이 보이게: 상태·태그 n개 선택, 다른 저장소·사람은 보는 중
function sideBadges() {
  const set = (fold, text, title) => {
    const b = document.querySelector(`.fgroup[data-fold="${fold}"] .fbadge`);
    if (!b) return;
    b.hidden = !text;
    b.textContent = text || '';
    b.title = title || '';
  };
  const f = S.filter;
  set('status', f.statuses.length ? `${f.statuses.length}개 선택` : '', f.statuses.map((s) => s || '없음').join(', '));
  set('tags', f.tags.length ? `${f.tags.length}개 선택` : '', f.tags.join(', '));
  const src = f.folder.startsWith('src:') ? (S.sources || []).find((s) => 'src:' + s.key === f.folder) : null;
  set('sources', src ? '보는 중' : '', src?.name);
  const pq = personQ();
  set('people', pq ? '1명 선택' : typeof S.hub === 'string' && S.hub.startsWith('@') ? '보는 중' : '', pq ? '@' + pq : S.hub);
}

// 사람 필터: 검색어를 '@이름' 하나로 맞춘다 (한 번에 한 명). 사람 모아보기의 [목록]과 같은 방식
function personQ() { const m = /^@(\S+)$/.exec((S.filter.q || '').trim()); return m ? m[1] : ''; }
function setPersonFilter(name) { S.filter.q = name ? '@' + name : ''; $('q').value = S.filter.q; loadList(); }

// 목록 위 걸린 필터 칩: 태그·상태 (× 로 하나씩, 여러 개면 모두 해제). 검색·기간은 목록 위 칸에 이미 보임
function renderActiveFilters() {
  const box = $('active-filters');
  const f = S.filter;
  box.innerHTML = '';
  const off = ['trash', 'inbox'].includes(f.folder) || f.folder.startsWith('src:'); // 이 보기에는 태그·상태가 안 걸림
  const chips = [];
  const chip = (label, title, fn) => chips.push(h('span', { class: 'fchip', title },
    h('span', { class: 'ellipsis' }, label),
    h('button', { class: 'fchip-x', 'aria-label': `${label} 필터 해제`, title: '해제', onclick: fn }, '×')));
  const refresh = () => { renderTags(); renderStatuses(); loadList(); };
  for (const t of f.tags) chip('# ' + t, `태그 ${t}`, () => { f.tags = f.tags.filter((x) => x !== t); refresh(); });
  const pq = personQ();
  if (pq) chip('@' + pq, `@${pq} 이(가) 나온 문서 (검색어)`, () => setPersonFilter(''));
  for (const s of f.statuses) chip('상태 ' + (s || '없음'), `상태 ${s || '없음'}`, () => { f.statuses = f.statuses.filter((x) => x !== s); refresh(); });
  box.hidden = off || !chips.length;
  if (box.hidden) return;
  if (f.tags.length > 1) box.append(h('span', { class: 'muted fchip-mode', title: '태그 조건 (사이드바 태그 묶음에서 바꿈)' }, f.tag_mode === 'or' ? '태그 하나라도' : '태그 모두'));
  box.append(...chips);
  if (chips.length > 1) box.append(h('button', { class: 'link-btn', onclick: () => { f.tags = []; f.statuses = []; if (pq) { f.q = ''; $('q').value = ''; } refresh(); } }, '모두 해제'));
}

// 사이드바 태그·사람: 사이드바 전체가 한 번에 스크롤되므로 짧게 둔다.
// 체크한 태그 → 📌 고정(이 PC 설정) → 많이 쓴 순 몇 개. 찾기 칸에 치면 맞는 것 모두. 나머지는 [모두 보기] 화면(태그 목록·사람 목록)
const TAG_TOP = 10;
const PEOPLE_TOP = 8;
const PIN_KEY = { tags: 'pinned_tags', people: 'pinned_people' };
const pinsOf = (kind) => (S.meta.settings && S.meta.settings[PIN_KEY[kind]]) || [];
async function togglePin(kind, name) {
  const key = PIN_KEY[kind];
  const before = pinsOf(kind);
  const next = before.includes(name) ? before.filter((x) => x !== name) : [...before, name];
  const paint = () => { renderTags(); renderPeople(); if (isIndexView()) renderIndex(S.hub.trim()); };
  S.meta.settings[key] = next; // 먼저 화면에 반영
  paint();
  try {
    const r = await api.settings({ [key]: next });
    S.meta.settings[key] = r[key] || next;
  } catch (e) {
    S.meta.settings[key] = before;
    paint();
    toast('고정을 저장하지 못했습니다: ' + e.message, { error: true });
  }
}
const pinMark = () => h('span', { class: 'pin-mark', title: '고정 (태그 목록·사람 목록 화면에서 풀 수 있음)', 'aria-label': '고정' }, '📌');
function sideMore(label, kind) {
  return h('button', { class: 'link-btn side-more', title: kind === 'tags' ? '모든 태그를 오른쪽 화면에서 찾기·정렬·고정' : '모든 사람을 오른쪽 화면에서 찾기·정렬·고정', onclick: () => showHub(' ' + kind) }, label);
}

function renderTags() {
  const box = $('tags');
  box.innerHTML = '';
  const all = S.meta.tags;
  const find = $('tag-find');
  find.hidden = all.length <= TAG_TOP && !find.value;
  if (!all.length) { box.append(h('div', { class: 'hint' }, '아직 태그가 없습니다')); sideBadges(); return; }
  const q = find.value.trim();
  const pins = pinsOf('tags');
  const row = (t, cls = '') => {
    const cb = h('input', { type: 'checkbox', checked: S.filter.tags.includes(t.tag) });
    cb.addEventListener('change', () => {
      S.filter.tags = cb.checked ? [...S.filter.tags, t.tag] : S.filter.tags.filter((x) => x !== t.tag);
      renderTags();
      loadList();
      if (isIndexView()) renderIndex(S.hub.trim());
    });
    const hubBtn = h('button', { class: 'tag-hub-btn', title: `${t.tag} 허브: 이 태그의 문서·할 일·일지 언급 모아보기`, 'aria-label': `${t.tag} 허브 보기` }, '⌂');
    hubBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); showHub(t.tag); });
    return h('label', { class: 'check tag-row ' + cls + (S.hub === t.tag ? ' hub-on' : ''), title: t.tag }, cb,
      h('span', { class: 'ellipsis' }, t.tag), pins.includes(t.tag) ? pinMark() : null, hubBtn, h('span', { class: 'cnt' }, t.count));
  };
  const selected = all.filter((t) => S.filter.tags.includes(t.tag));
  for (const t of selected) box.append(row(t, 'pinned'));
  if (selected.length) box.append(h('div', { class: 'tag-sep' }));
  const rest = all.filter((t) => !S.filter.tags.includes(t.tag));
  if (q) {
    const hit = rest.filter((t) => koMatch(t.tag, q));
    for (const t of hit) box.append(row(t));
    if (!hit.length) box.append(h('div', { class: 'hint' }, '일치하는 태그 없음'));
  } else {
    const pinned = rest.filter((t) => pins.includes(t.tag));
    const top = rest.filter((t) => !pins.includes(t.tag)).slice(0, TAG_TOP);
    for (const t of pinned) box.append(row(t));
    for (const t of top) box.append(row(t));
    const hidden = rest.length - pinned.length - top.length;
    if (hidden > 0) box.append(sideMore(`모두 보기 (${hidden}개 더) →`, 'tags'));
    else if (all.length > 1) box.append(sideMore('태그 목록 →', 'tags'));
  }
  sideBadges();
}
// 사람 목록만 다시 받기 (본문 저장·빠른 메모에 @이름이 있을 때). 여러 번 불려도 0.5초에 한 번
let peopleTimer = null;
function refreshPeople() {
  clearTimeout(peopleTimer);
  peopleTimer = setTimeout(async () => {
    try {
      S.meta.people = (await api.people()).items;
      renderPeople();
      if (S.hub === ' people') renderIndex('people');
    } catch { /* 다음 저장 때 다시 */ }
  }, 500);
}
// 사이드바 사람: 📌 고정 → 많이 나온 순 몇 개, 누르면 그 사람 모아보기
function renderPeople() {
  const box = $('people');
  box.innerHTML = '';
  const all = S.meta.people || [];
  $('people-group').hidden = !all.length;
  const find = $('people-find');
  find.hidden = all.length <= PEOPLE_TOP && !find.value;
  const q = find.value.trim().replace(/^@/, '');
  const pins = pinsOf('people');
  const sel = personQ();
  const row = (p, cls = '') => {
    const cb = h('input', { type: 'checkbox', checked: sel === p.name, title: '목록을 이 사람이 나온 문서로 거르기 (한 명씩)' });
    cb.addEventListener('change', () => setPersonFilter(cb.checked ? p.name : ''));
    const hubBtn = h('button', { class: 'tag-hub-btn', title: `@${p.name} 모아보기: 이 사람이 나온 문서·할 일·언급`, 'aria-label': `@${p.name} 모아보기` }, '⌂');
    hubBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); showHub('@' + p.name); });
    return h('label', { class: 'check tag-row ' + cls + (S.hub === '@' + p.name ? ' hub-on' : ''), title: '@' + p.name + (p.card ? ' — ' + cardLine(p.card) : '') }, cb,
      h('span', { class: 'ellipsis' }, '@' + p.name), pins.includes(p.name) ? pinMark() : null, hubBtn, h('span', { class: 'cnt' }, p.count));
  };
  const selP = all.find((p) => p.name === sel);
  if (selP) { box.append(row(selP, 'pinned'), h('div', { class: 'tag-sep' })); }
  const others = all.filter((p) => p !== selP);
  if (q) {
    const hit = others.filter((p) => koMatch(p.name, q));
    for (const p of hit) box.append(row(p));
    if (!hit.length) box.append(h('div', { class: 'hint' }, '일치하는 사람 없음'));
  } else {
    const pinned = others.filter((p) => pins.includes(p.name));
    const top = others.filter((p) => !pins.includes(p.name)).slice(0, PEOPLE_TOP);
    for (const p of [...pinned, ...top]) box.append(row(p));
    const hidden = others.length - pinned.length - top.length;
    if (hidden > 0) box.append(sideMore(`모두 보기 (${hidden}명 더) →`, 'people'));
    else if (all.length > 1) box.append(sideMore('사람 목록 →', 'people'));
  }
  sideBadges();
}
for (const [id, fn] of [['tag-find', () => renderTags()], ['people-find', () => renderPeople()]]) {
  $(id).addEventListener('input', fn);
  $(id).addEventListener('keydown', (e) => { if (e.key === 'Escape') { $(id).value = ''; fn(); } });
}

// 상태 필터: 체크한 상태 중 하나라도 맞으면 표시 ("" = 상태 없음)
function renderStatuses() {
  const box = $('statuses');
  box.innerHTML = '';
  for (const st of S.meta.statuses || []) {
    const cb = h('input', { type: 'checkbox', checked: S.filter.statuses.includes(st.status) });
    cb.addEventListener('change', () => {
      S.filter.statuses = cb.checked ? [...S.filter.statuses, st.status] : S.filter.statuses.filter((x) => x !== st.status);
      loadList();
    });
    const label = st.status ? statusBadge(st.status) : h('span', { class: 'muted' }, '없음');
    box.append(h('label', { class: 'check' }, cb, label, h('span', { class: 'cnt' }, st.count)));
  }
}

function shortTime(s) {
  // 2026-11-23T14:02:11 → 올해면 11-23 14:02, 아니면 2025-11-23
  if (!s) return '';
  const [d, t = ''] = s.split('T');
  const year = String(new Date().getFullYear());
  return d.startsWith(year) ? `${d.slice(5)} ${t.slice(0, 5)}` : d;
}

const statusCls = (st) => (st ? { 진행: 'st-doing', 완료: 'st-done', 예정: 'st-todo' }[st] || 'st-etc' : '');
function statusBadge(st) {
  if (!st) return null;
  return h('span', { class: 'badge ' + statusCls(st) }, st);
}
/** 문서의 상태 칸을 목록의 상태 표시와 같은 색으로 (펼친 항목도) */
function paintStatus() {
  const sel = $('status');
  sel.className = statusCls(sel.value);
  for (const o of sel.options) o.className = statusCls(o.value) || 'st-none';
}

// 할 일 진척률: ▰▰▱ 2/3 (다 끝나면 초록)
function progressBar(done, total) {
  const pct = Math.round((done / total) * 100);
  return h('span', { class: 'prog' + (done === total ? ' all' : ''), title: `할 일 ${total}개 중 ${done}개 끝냄 (${pct}%)` },
    h('span', { class: 'prog-bar' }, h('span', { style: `width:${pct}%` })), `${done}/${total}`);
}

// ---------- 본 기록 (이 PC에서 문서를 연 횟수) ----------
// 3초 넘게 본 문서만 서버에 알린다 (30분 안에 다시 보면 서버가 세지 않음). 기록은 records/.index/views.db, PC마다 따로
const viewLevel = (n) => (n <= 0 ? 0 : n === 1 ? 1 : n <= 3 ? 2 : n <= 6 ? 3 : 4);
function viewDots(n30) {
  const lv = viewLevel(n30 >= 10 ? 7 : n30 >= 5 ? 4 : n30 >= 2 ? 2 : n30); // 30일 횟수 → 0~4칸
  return h('span', { class: 'vdots', title: `최근 30일 동안 ${n30}번 봄 (이 PC)` }, ...[1, 2, 3, 4].map((i) => h('i', { class: i <= lv ? 'on' : '' })));
}
function agoText(iso) {
  if (!iso) return '';
  const d = Math.floor((new Date(new Date().toDateString()) - new Date(new Date(iso).toDateString())) / 86400000);
  return d <= 0 ? '오늘' : d === 1 ? '어제' : d < 30 ? `${d}일 전` : iso.slice(0, 10);
}
function renderViews() {
  const box = $('views');
  box.innerHTML = '';
  const v = S.doc?.views;
  if (!v) return;
  const wk = v.weeks || [];
  const strip = h('span', { class: 'vstrip', title: '최근 12주 주별로 본 횟수 (왼쪽이 오래된 주): ' + wk.join(' · ') },
    ...wk.map((n) => h('i', { class: 'lv' + viewLevel(n) })));
  box.append(v.total ? `최근 30일 ${v.n30}번 · 마지막으로 본 날 ${agoText(v.last)}` : '처음 보는 문서', strip);
  box.title = `이 PC에서 본 기록: 모두 ${v.total}번 (3초 넘게 본 것, 30분 안에 다시 본 것은 한 번)`;
}
// 글자 수 (공백 포함·제외). 일부를 고르면 고른 부분의 글자 수
let charsTimer = null;
function charsSoon() { clearTimeout(charsTimer); charsTimer = setTimeout(renderChars, 200); }
function renderChars() {
  clearTimeout(charsTimer);
  const box = $('chars');
  if (!S.doc) { box.textContent = ''; return; }
  const { text, selected } = ed.plainText();
  const f = (c) => `공백 포함 ${c.all.toLocaleString()}자 · 제외 ${c.noSpace.toLocaleString()}자`;
  const sel = countChars(selected);
  box.textContent = sel.all ? `고른 부분: ${f(sel)}` : f(countChars(text));
  box.classList.toggle('sel', !!sel.all);
  box.title = '화면에 보이는 본문 글자 수입니다 (문서·상자 제목, 그림, md 기호, 줄바꿈은 빼고 셈). 일부를 고르면 그 부분만 셉니다';
}
let viewTimer = null;
function scheduleView(id) {
  clearTimeout(viewTimer);
  viewTimer = setTimeout(async () => {
    if (S.doc?.id !== id || document.visibilityState !== 'visible' || $('doc-inner').hidden) return;
    try {
      const r = await api.viewDoc(id);
      // 횟수·12주 칸은 새로, '마지막으로 본 날'은 이번에 열기 전 값(지난번 본 날) 그대로
      if (S.doc?.id === id && r.counted) { S.doc.views = { ...r.views, last: S.doc.views?.last || '' }; renderViews(); }
    } catch { /* 기록 못 해도 그만 */ }
  }, 3000);
}

function renderList() {
  const box = $('items');
  box.innerHTML = '';
  $('count').textContent = `${S.items.length}건`;
  if (!S.items.length) {
    box.append(h('div', { class: 'hint pad' }, S.filter.q || S.filter.tags.length || S.filter.statuses.length || S.filter.period ? '조건에 맞는 문서가 없습니다' : '문서가 없습니다. + 새 문서로 시작하세요'));
    paintSelBar();
    return;
  }
  const searching = !!S.filter.q.trim();
  for (const it of S.items) {
    const preview = searching && it.snippet_html
      ? h('div', { class: 'it-sum', html: it.snippet_html })
      : it.summary ? h('div', { class: 'it-sum' }, it.summary)
        : h('div', { class: 'it-sum dim' }, it.excerpt || '(내용 없음)');
    const memoHit = searching && it.memo_html ? h('div', { class: 'it-sum it-memo' }, h('b', {}, it.memo_done ? '해결한 메모' : '메모'), h('span', { html: it.memo_html })) : null;
    const titleEl = h('span', { class: 'it-title', html: searching && it.title_html ? it.title_html : escapeHtml(it.title || '(제목 없음)') });
    const metaLine = [...it.tags, shortTime(it.updated)].filter(Boolean).join(' · ');
    const row = h('a', {
      class: 'item' + (S.doc && S.doc.id === it.id ? ' on' : '') + (S.sel.has(it.id) ? ' sel' : ''), href: '#' + encodeURIComponent(it.id), 'data-id': it.id,
      onclick: (e) => { e.preventDefault(); if (!selClick(e, it.id)) { selClear(); openDoc(it.id); } },
    }, h('div', { class: 'it-head' }, h('button', {
      class: 'it-star' + (it.important ? ' on' : ''), title: it.important ? '중요 표시 끄기' : '중요 표시',
      onclick: (e) => { e.preventDefault(); e.stopPropagation(); toggleStar(it.id, !it.important); },
    }, it.important ? '★' : '☆'), titleEl, statusBadge(it.status), h('button', {
      class: 'it-right', title: '오른쪽에 나란히 보기 (읽기 전용)', 'aria-label': '오른쪽에 나란히 보기',
      onclick: (e) => { e.preventDefault(); e.stopPropagation(); rpane.show(it.id); },
    }, '◫')), memoHit && !it.snippet_html ? null : preview, memoHit,
    h('div', { class: 'it-meta' }, metaLine, it.folder === 'ai_outputs' ? h('span', { class: 'ai-mark' }, 'AI') : null,
      it.todo_total ? progressBar(it.todo_total - it.todo_open, it.todo_total) : null,
      it.views30 ? viewDots(it.views30) : null,
      S.filter.sort === 'viewed' && it.last_view ? h('span', { class: 'muted vwhen' }, '본 날 ' + agoText(it.last_view)) : null));
    box.append(row);
  }
  paintSelBar(); // 줄을 다 그린 뒤: 조건이 바뀌어 안 보이게 된 고른 문서는 뺀다
}

// ---------- 할 일 모아보기 ----------
// notes/ 문서의 체크 안 된 체크박스를 문서별로 모아 보여 준다. 체크하면 원래 문서(md)에 바로 반영
// 위쪽 [남은 할 일 | 한 일] 전환. 한 일은 체크한 할 일을 완료일(✅) 최신순으로, 기간 필터도 완료일 기준
function todoTabs() {
  const tab = (key, label) => h('button', {
    class: 'todo-tab' + ((S.todoView || 'open') === key ? ' on' : ''), 'aria-pressed': String((S.todoView || 'open') === key),
    onclick: () => { if ((S.todoView || 'open') === key) return; S.todoView = key; loadList(); },
  }, label);
  return h('div', { class: 'todo-tabs' }, tab('open', '남은 할 일'), tab('done', '한 일'));
}

function renderTodoList(count) {
  const box = $('items');
  box.innerHTML = '';
  box.append(todoTabs());
  if (S.todoView === 'done') { renderDoneList(box, count); return; }
  $('count').textContent = `할 일 ${count}개`;
  if (!S.todoGroups.length) {
    const filtered = S.filter.q || S.filter.tags.length || S.filter.statuses.length || S.filter.period;
    box.append(h('div', { class: 'hint pad' }, filtered ? '조건에 맞는 할 일이 없습니다'
      : '남은 할 일이 없습니다. 문서에서 /체크 또는 "[ ] "로 체크박스를 만들면 여기에 모입니다'));
    return;
  }
  if (S.filter.sort === 'due') { renderTodoBuckets(box); return; }
  for (const g of S.todoGroups) {
    const head = h('a', {
      class: 'todo-doc' + (S.doc && S.doc.id === g.id ? ' on' : ''), href: '#' + encodeURIComponent(g.id), 'data-id': g.id,
      onclick: (e) => { e.preventDefault(); openDoc(g.id); },
    }, g.important ? h('span', { class: 'todo-star' }, '★') : null,
    h('span', { class: 'it-title' }, g.title || '(제목 없음)'), statusBadge(g.status));
    const rows = [...g.todos].sort((a, b) => (b.priority ?? 2) - (a.priority ?? 2)).map((t) => {
      const cb = h('input', { type: 'checkbox', 'aria-label': '완료로 표시' });
      return todoRow(g, t, { indent: t.indent, sub: t.section });
    });
    box.append(h('div', { class: 'todo-group' }, head, ...rows,
      h('div', { class: 'it-meta todo-meta' }, [...g.tags, shortTime(g.updated)].filter(Boolean).join(' · '))));
  }
}

// 한 일: 오늘 · 어제 · 이번 주 · 지난주 · 이번 달 · 그 전 · 완료일 없음(이 기능 전에 체크한 것) 묶음, 같은 묶음은 최신순
function doneBucket(done, today) {
  if (!done) return 'none';
  const days = Math.round((new Date(today) - new Date(done)) / 86400000);
  const dow = (new Date(today).getDay() + 6) % 7;  // 월요일 0
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days <= dow) return 'week';
  if (days <= dow + 7) return 'lastweek';
  if (done.slice(0, 7) === today.slice(0, 7)) return 'month';
  return 'older';
}
function renderDoneList(box, count) {
  $('count').textContent = `한 일 ${count}개`;
  if (!S.todoGroups.length) {
    const filtered = S.filter.q || S.filter.tags.length || S.filter.statuses.length || S.filter.period;
    box.append(h('div', { class: 'hint pad' }, filtered ? '조건에 맞는 한 일이 없습니다 (기간은 완료일 기준)'
      : '아직 체크한 할 일이 없습니다. 할 일을 체크하면 완료일(✅)과 함께 여기에 모입니다'));
    return;
  }
  const { today } = nowStrings();
  const all = S.todoGroups.flatMap((g) => g.todos.map((t) => ({ g, t })));
  const buckets = [['today', '오늘'], ['yesterday', '어제'], ['week', '이번 주'], ['lastweek', '지난주'], ['month', '이번 달'], ['older', '그 전'],
    ['none', '완료일 없음 (이전에 체크)']];
  for (const [key, label] of buckets) {
    const items = all.filter(({ t }) => doneBucket(t.done, today) === key)
      .sort((a, b) => (b.t.done || '').localeCompare(a.t.done || '') || (b.g.updated || '').localeCompare(a.g.updated || ''));
    if (!items.length) continue;
    box.append(h('div', { class: 'todo-bucket bucket-done-' + key }, `${label} ${items.length}`),
      ...items.map(({ g, t }) => doneRow(g, t)));
  }
}

// 한 일 한 줄: 체크된 체크박스(풀면 남은 할 일로 돌아감) · 글자 · 완료일
function doneRow(g, t) {
  const cb = h('input', { type: 'checkbox', checked: true, 'aria-label': '완료 취소 (남은 할 일로 되돌리기)' });
  const row = h('div', { class: 'todo-row done-row' },
    cb,
    h('a', { class: 'todo-text', href: '#', title: '문서에서 이 항목 보기', onclick: (e) => { e.preventDefault(); openTodo(g.id, t); } },
      t.plain, h('span', { class: 'todo-sec' }, g.title || '(제목 없음)')),
    t.done ? h('span', { class: 'done-chip', title: `완료 ${t.done}` }, `✅ ${doneLabel(t.done)}`) : null);
  cb.addEventListener('change', async () => {
    if (cb.checked) return;
    if (S.doc?.id === g.id && !(await flush())) { cb.checked = true; return; }
    let r;
    try { r = await api.setTodo(g.id, t.line, t.text, false); } catch (e) { toast('완료 취소 실패: ' + e.message, { error: true }); loadList(); return; }
    if (S.doc?.id === g.id) await reloadOpenDoc();
    toast(`남은 할 일로 되돌렸습니다: ${t.plain}`, { action: { label: '다시 완료', fn: async () => {
      try { await api.setTodo(g.id, r.line, r.text, true); } catch (e) { toast(e.message, { error: true }); }
      if (S.doc?.id === g.id) await reloadOpenDoc();
      loadList();
    } } });
    loadList();
  });
  return row;
}
/** 완료일 → 짧은 말: 오늘 · 어제 · 11/26(수) · 2025-12-01 */
function doneLabel(done) {
  const { today } = nowStrings();
  const days = Math.round((new Date(today) - new Date(done)) / 86400000);
  if (days === 0) return '오늘';
  if (days === 1) return '어제';
  const d = new Date(done);
  if (days > 0 && days < 7) return `${d.getMonth() + 1}/${d.getDate()}(${'일월화수목금토'[d.getDay()]})`;
  return done.slice(0, 4) === today.slice(0, 4) ? `${d.getMonth() + 1}/${d.getDate()}` : done;
}

// 할 일 한 줄 (두 줄 배치): 첫 줄 = 체크박스 · 글자(목록 폭 전체, 세 줄까지 — 누르면 문서의 그 위치로),
// 둘째 줄 = 왼쪽 문서·칸 이름, 오른쪽 기다림·우선순위·반복·마감 칩. 문서·칸 이름도 정한 칩도 없으면 둘째 줄은 마우스를 올렸을 때만
function todoRow(g, t, { indent = 0, sub = '', after } = {}) {
  const cb = h('input', { type: 'checkbox', 'aria-label': '완료로 표시' });
  const hasMeta = !!(t.wait || (t.priority != null && t.priority !== PRIO_NONE) || t.repeat || t.due);
  const row = h('div', { class: 'todo-row', style: indent ? `padding-left: ${Math.min(indent, 12) * 6 + 16}px` : '' },
    cb,
    h('div', { class: 'todo-main' },
      h('a', { class: 'todo-text', href: '#', 'aria-label': `${t.plain} — 문서에서 이 항목 보기`, onclick: (e) => { e.preventDefault(); openTodo(g.id, t); } }, t.plain),
      h('div', { class: 'todo-meta' + (sub || hasMeta ? '' : ' bare') },
        sub ? h('span', { class: 'todo-sec', title: sub }, sub) : h('span', { class: 'todo-sec' }),
        h('span', { class: 'todo-chips' }, ...[waitChip(g, t, after), prioChip(g, t, after), repeatChip(g, t, after), dueChip(g, t, after)].filter(Boolean)))));
  cb.addEventListener('change', async () => { await setTodo(g, t, cb.checked, row); after?.(); });
  return row;
}

// 우선순위 칩(⏫ 높음): 누르면 고르기. 없으면 마우스를 올렸을 때만 보임
function prioChip(g, t, after) {
  const p = PRIO_OPTIONS.find((o) => o.level === t.priority && t.priority !== PRIO_NONE);
  const b = h('button', { class: 'prio-chip' + (p ? ' prio-' + p.level : ' none'), title: p ? `우선순위 ${p.label} (눌러서 바꾸기)` : '우선순위 정하기' }, p ? p.mark : '⚑');
  b.addEventListener('click', (e) => {
    e.preventDefault();
    openMenu(b, [...PRIO_OPTIONS.map((o) => ({ label: `${o.mark} ${o.label}`, fn: () => setTodoMeta(g, t, 'priority', o.mark, after) })),
      ...(p ? [{ label: '우선순위 지우기', fn: () => setTodoMeta(g, t, 'priority', '', after) }] : [])]);
  });
  return b;
}
// 반복 칩(🔁 매주): 체크하면 다음 회차가 생기는 할 일. 없으면 마우스를 올렸을 때만 보임
function repeatChip(g, t, after) {
  const b = h('button', { class: 'rep-chip' + (t.repeat ? '' : ' none'), title: t.repeat ? `반복: ${repeatLabel(t.repeat)} — 체크하면 다음 회차가 생깁니다 (눌러서 바꾸기)` : '반복 정하기' },
    t.repeat ? `🔁 ${repeatLabel(t.repeat)}` : '🔁');
  b.addEventListener('click', (e) => {
    e.preventDefault();
    openMenu(b, [...REPEAT_OPTIONS.map((o) => ({ label: o.label, fn: () => setTodoMeta(g, t, 'repeat', o.rule, after) })),
      ...(t.repeat ? [{ label: '반복 지우기', fn: () => setTodoMeta(g, t, 'repeat', '', after) }] : [])]);
  });
  return b;
}
// 기다리는 일 칩(⌛ 3일째): 남(@이름)의 회신·자료를 기다리는 할 일. 없으면 마우스를 올렸을 때만 보임
function waitDays(since) { return Math.max(0, Math.round((new Date(nowStrings().today) - new Date(since)) / 86400000)); }
function waitLabel(since) { const n = waitDays(since); return n === 0 ? '오늘부터' : `${n}일째`; }
function waitChip(g, t, after) {
  if (t.checked) return null;
  const b = h('button', { class: 'wait-chip' + (t.wait ? (waitDays(t.wait) >= 7 ? ' long' : '') : ' none'),
    title: t.wait ? `${t.wait}부터 기다리는 중 (눌러서 바꾸기)` : '기다리는 일로 표시 (남의 회신·자료 대기)' }, t.wait ? `⌛ ${waitLabel(t.wait)}` : '⌛');
  b.addEventListener('click', (e) => {
    e.preventDefault();
    const today = nowStrings().today;
    openMenu(b, t.wait
      ? [{ label: '오늘부터 다시 세기 (다시 재촉함)', fn: () => setTodoMeta(g, t, 'wait', today, after) },
        { label: '기다림 풀기 (내 할 일로)', fn: () => setTodoMeta(g, t, 'wait', '', after) }]
      : [{ label: '⌛ 오늘부터 기다리는 중', fn: () => setTodoMeta(g, t, 'wait', today, after) }]);
  });
  return b;
}
async function setTodoMeta(g, t, kind, value, after) {
  if (S.doc?.id === g.id && !(await flush())) return;
  const what = { priority: '우선순위', repeat: '반복', wait: '기다림 표시' }[kind];
  try {
    if (kind === 'priority') await api.setTodoPriority(g.id, t.line, t.text, value);
    else if (kind === 'wait') await api.setTodoWait(g.id, t.line, t.text, value);
    else await api.setTodoRepeat(g.id, t.line, t.text, value);
  } catch (e) { toast(what + ' 변경 실패: ' + e.message, { error: true }); }
  if (S.doc?.id === g.id) await reloadOpenDoc();
  loadList();
  after?.();
}

/** 마감일 → 짧은 말: 3일 지남 · 오늘 · 내일 · 12/3(수) · 2027-01-05 */
function dueLabel(due) {
  if (!due) return '';
  const { today } = nowStrings();
  const days = Math.round((new Date(due) - new Date(today)) / 86400000);
  if (days < 0) return `${-days}일 지남`;
  if (days === 0) return '오늘';
  if (days === 1) return '내일';
  const d = new Date(due);
  if (days <= 7) return `${d.getMonth() + 1}/${d.getDate()}(${'일월화수목금토'[d.getDay()]})`;
  return due.slice(0, 4) === today.slice(0, 4) ? `${d.getMonth() + 1}/${d.getDate()}` : due;
}

function dueChip(g, t, after) {
  const st = dueState(t.due);
  return h('button', {
    class: 'due-chip ' + (t.due ? 'due-' + st : 'none'), title: t.due ? `마감 ${t.due} (눌러서 바꾸기)` : '마감일 정하기',
    onclick: async (e) => {
      e.preventDefault();
      const v = await pickDate(e.currentTarget.getBoundingClientRect(), { value: t.due || nowStrings().today, clearable: !!t.due });
      if (v === undefined || v === t.due) return;
      if (S.doc?.id === g.id && !(await flush())) return;
      try { await api.setTodoDue(g.id, t.line, t.text, v); } catch (err) { toast('마감일 변경 실패: ' + err.message, { error: true }); }
      if (S.doc?.id === g.id) await reloadOpenDoc();
      loadList();
      after?.();
    },
  }, t.due ? `📅 ${dueLabel(t.due)}` : '📅');
}

// 마감일순: 지남 · 오늘 · 7일 안 · 나중 · 마감일 없음 묶음으로, 문서 제목은 줄마다 작게
function renderTodoBuckets(box) {
  const all = S.todoGroups.flatMap((g) => g.todos.map((t) => ({ g, t })));
  const buckets = [['past', '마감 지남'], ['today', '오늘 마감'], ['soon', '7일 안'], ['later', '나중'], ['', '마감일 없음']];
  for (const [key, label] of buckets) {
    const items = all.filter(({ t }) => dueState(t.due) === key)
      .sort((a, b) => (a.t.due || '').localeCompare(b.t.due || '') || (b.t.priority ?? 2) - (a.t.priority ?? 2) || (a.g.important ? -1 : 0) - (b.g.important ? -1 : 0));
    if (!items.length) continue;
    box.append(h('div', { class: 'todo-bucket bucket-' + (key || 'none') }, `${label} ${items.length}`),
      ...items.map(({ g, t }) => todoRow(g, t, { sub: g.title || '(제목 없음)' })));
  }
}

async function setTodo(g, t, checked, row) {
  // 열려 있는 문서면 먼저 저장해 두어야 파일 시각이 어긋나지 않는다 (충돌 방지)
  if (S.doc?.id === g.id && !(await flush())) { row.querySelector('input').checked = !checked; return; }
  row.classList.toggle('done', checked);
  let r;
  try { r = await api.setTodo(g.id, t.line, t.text, checked); } catch (e) {
    toast('체크 실패: ' + e.message, { error: true });
    loadList();
    return;
  }
  if (S.doc?.id === g.id) await reloadOpenDoc();
  if (checked) {
    toast(r.next ? `완료: ${t.plain} — 다음 회차 ${dueLabel(r.next)} 만들었습니다` : `완료: ${t.plain}`,
      { action: { label: '되돌리기', fn: () => setTodo(g, { ...t, line: r.line, text: r.text }, false, row) } });
    setTimeout(loadList, 350); // 줄 긋기를 잠깐 보여 준 뒤 목록에서 뺀다
  } else loadList();
}

// 다른 곳(할 일 목록)에서 바꾼 열린 문서를 편집 화면에 다시 불러온다 (스크롤 위치 유지)
async function reloadOpenDoc() {
  const sc = $('doc').scrollTop;
  const doc = S.doc;
  try {
    const d = await api.get(doc.id);
    if (S.doc !== doc) return; // 그 사이 다른 문서로 이동
    showDoc(d);
  } catch { return; }
  $('doc').scrollTop = sc;
}

// 할 일을 누르면 문서를 열고 그 체크박스로 스크롤
async function openTodo(id, t) {
  await openDoc(id);
  if (S.doc?.id !== id) return;
  const items = [...$('editor').querySelectorAll('li[data-checked]')];
  const norm = (s) => s.replace(/\s+/g, ' ').trim();
  const textOf = (x) => norm(x.querySelector(':scope > div > p')?.textContent || '');
  const want = norm(t.plain);
  const li = items.find((x) => x.dataset.checked === 'false' && textOf(x) === want)
    || items.find((x) => textOf(x).startsWith(want.slice(0, 20)));
  if (!li) return;
  li.scrollIntoView({ block: 'center' });
  li.classList.remove('flash');
  void li.offsetWidth;
  li.classList.add('flash');
}

// ---------- 데일리 노트(일지) · 빠른 메모 ----------
// 날짜마다 notes/ 에 `2026-11-27 일지` 문서 하나 (태그 일지, frontmatter daily). 빠른 메모는 그 문서의 `## 메모` 칸에
// `- 14:05 내용`으로, `[] 할 일`로 시작하면 `## 할 일` 칸에 체크박스로 쌓인다
async function openDaily() {
  try {
    const r = await api.daily(true);
    await openDoc(r.doc.id);
  } catch (e) { toast('일지를 열지 못했습니다: ' + e.message, { error: true }); }
}

// ---------- 기간 정리 (주간 · 월간 · 직접 고른 기간) ----------
// 그 기간의 완료한 할 일(✅ 날짜)·일지·고친 문서·진행 중·다가오는 마감·사람·주제를 모아 정리 문서로.
// 주간은 자세히, 월간·기간은 묶어서(+주간 정리 요약 모음·주별 숫자). 같은 기간은 한 문서: 있으면 열고,
// [다시 만들기]는 '요약' 칸만 남기고 새로 모은다
function weekStart(offsetWeeks = 0) {
  const d = new Date();
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7) + offsetWeeks * 7);
  return ymd(d);
}
function monthStart(offset = 0) {
  const d = new Date();
  return ymd(new Date(d.getFullYear(), d.getMonth() + offset, 1));
}
const PERIOD_NAME = { week: '주간 정리', month: '월간 정리', range: '기간 정리' };
async function openPeriod(p, regenerate = false) {
  if (S.doc && !(await flush())) return; // 열린 문서를 먼저 저장해야 방금 고친 내용도 모인다
  const name = PERIOD_NAME[p.kind] || '기간 정리';
  let r;
  try { r = await api.period({ ...p, regenerate }); } catch (e) { toast(`${name}를 만들지 못했습니다: ` + e.message, { error: true }); return; }
  if (S.doc?.id === r.id) await reloadOpenDoc(); else await openDoc(r.id);
  loadList();
  const flt = r.filter || {};
  p = { ...p, include: flt.include, exclude: flt.exclude }; // 다시 만들기는 그 사이 설정이 바뀌어도 이 문서의 필터로
  const by = flt.label ? ` (${flt.label})` : '';
  if (r.regenerated) toast(`${name}를 다시 모았습니다${by} — 요약 칸은 그대로 두었습니다`);
  else if (r.existed) {
    toast(`이미 만든 ${name}를 열었습니다${by}`, {
      ms: 7000,
      action: {
        label: '다시 만들기',
        fn: async () => {
          if (await confirmDialog(`${name} 다시 만들기`, '"요약" 칸만 남기고 나머지를 지금 기록으로 다시 모읍니다. 직접 고친 다른 내용은 사라집니다 (노트 백업을 쓰면 이전 버전에서 볼 수 있습니다).', '다시 만들기')) openPeriod(p, true);
        },
      },
    });
  } else if (r.others?.length) {
    const o = r.others[r.others.length - 1];
    toast(`${name} 초안을 새로 만들었습니다${by}. 같은 기간에 태그가 다른 정리가 있습니다: ${o.title}`, { ms: 12000, action: { label: '기존 정리 열기', fn: () => openDoc(o.id) } });
  } else toast(`${name} 초안을 만들었습니다${by}. "요약" 칸을 채워 보세요`);
}
const openWeekly = (date, regenerate = false) => openPeriod({ kind: 'week', date }, regenerate);
function weeklyMenu(anchor) {
  const mLabel = (d) => `${Number(d.slice(5, 7))}월`;
  openMenu(anchor, [
    { label: `이번 주 (${weekStart(0).slice(5)}~)`, fn: () => openWeekly(weekStart(0)) },
    { label: `지난주 (${weekStart(-1).slice(5)}~)`, fn: () => openWeekly(weekStart(-1)) },
    { label: `이번 달 (${mLabel(monthStart(0))})`, fn: () => openPeriod({ kind: 'month', date: monthStart(0) }) },
    { label: `지난달 (${mLabel(monthStart(-1))})`, fn: () => openPeriod({ kind: 'month', date: monthStart(-1) }) },
    { label: '기간·태그 골라서 만들기…', fn: () => periodDialog() },
  ]);
}
const APP_TAGS = ['일지', '주간정리', '월간정리', '기간정리'];
/** 태그 여러 개 고르기: 칩 + 입력칸(이름·초성으로 후보, 없는 태그도 Enter 로). marks = 칩에 '기본'을 붙일 태그 */
function tagField(label, initial, { marks = [], empty = '', onChange = null } = {}) {
  let tags = [...initial];
  const chips = h('span', { class: 'tagf-chips' });
  const input = h('input', { type: 'text', placeholder: '+ 태그 추가', autocomplete: 'off', 'aria-label': label, 'data-own-keys': '' });
  const sug = h('div', { class: 'tagf-sug', hidden: true });
  const el = h('div', { class: 'tagf' }, h('div', { class: 'tagf-label' }, label), h('div', { class: 'tagf-box' }, chips, input), sug);
  const paint = () => {
    chips.replaceChildren(...tags.map((t) => h('span', { class: 'chip' }, '#' + t,
      ...(marks.includes(t) ? [h('span', { class: 'tagf-mark' }, '기본')] : []),
      h('button', { type: 'button', class: 'chip-x', title: '빼기', 'aria-label': `${t} 빼기`, onclick: () => { tags = tags.filter((x) => x !== t); paint(); } }, '×'))),
    ...(tags.length || !empty ? [] : [h('span', { class: 'muted' }, empty)]));
    onChange?.([...tags]);
  };
  const hits = () => {
    const q = input.value.trim().replace(/^#/, '');
    return (S.meta.tags || []).filter((t) => !APP_TAGS.includes(t.tag) && !tags.includes(t.tag) && (!q || koMatch(t.tag, q))).slice(0, 12);
  };
  const suggest = () => {
    const list = hits();
    sug.hidden = !list.length;
    sug.replaceChildren(...list.map((t) => {
      const b = h('button', { type: 'button', tabindex: '-1' }, `#${t.tag} `, h('span', { class: 'muted' }, t.count));
      b.addEventListener('mousedown', (e) => { e.preventDefault(); add(t.tag); }); // 입력칸 포커스 유지
      return b;
    }));
  };
  function add(v) {
    for (const t of v.split(',').map((x) => x.trim().replace(/^#+/, '').trim())) if (t && !tags.includes(t)) tags.push(t);
    input.value = '';
    paint();
    if (document.activeElement === input) suggest();
  }
  input.addEventListener('focus', suggest);
  input.addEventListener('input', suggest);
  input.addEventListener('blur', () => { sug.hidden = true; if (input.value.trim()) add(input.value); });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); if (input.value.trim()) add(input.value); }
    else if (e.key === 'Escape') { e.preventDefault(); input.value = ''; input.blur(); }
    else if (e.key === 'Backspace' && !input.value && tags.length) { tags.pop(); paint(); suggest(); }
  });
  paint();
  return { el, get: () => { if (input.value.trim()) add(input.value); return [...tags]; }, set: (v) => { tags = [...v]; paint(); } };
}
// 기간(주·달·직접) + 포함·제외 태그: 업무만 모으기, 프로젝트 회고, 분기·반기 평가 자료 등
function periodDialog() {
  const now = new Date();
  const y = now.getFullYear();
  const defaults = S.meta.settings?.period_exclude || [];
  const from = h('input', { type: 'date', value: monthStart(-2), 'aria-label': '시작일' });
  const to = h('input', { type: 'date', value: ymd(now), 'aria-label': '종료일' });
  const q = Math.floor(now.getMonth() / 3);
  const preset = (label, a, b) => h('button', { type: 'button', class: 'outline', onclick: () => { from.value = a; to.value = b; } }, label);
  const qStart = (yy, qq) => ymd(new Date(yy, qq * 3, 1));
  const qEnd = (yy, qq) => ymd(new Date(yy, qq * 3 + 3, 0));
  const pq = q === 0 ? [y - 1, 3] : [y, q - 1];
  const range = h('div', { class: 'form' },
    h('div', { class: 'row-between period-dates' }, from, h('span', {}, '~'), to),
    h('div', { class: 'period-presets' },
      preset('최근 3개월', monthStart(-2), ymd(now)),
      preset(`이번 분기 (${q + 1}분기)`, qStart(y, q), qEnd(y, q)),
      preset(`지난 분기 (${pq[1] + 1}분기)`, qStart(pq[0], pq[1]), qEnd(pq[0], pq[1])),
      preset(`${y} 상반기`, `${y}-01-01`, `${y}-06-30`),
      preset(`${y} 하반기`, `${y}-07-01`, `${y}-12-31`),
      preset(`${y}년`, `${y}-01-01`, `${y}-12-31`)));
  const KINDS = [
    ['이번 주', () => ({ kind: 'week', date: weekStart(0) })], ['지난주', () => ({ kind: 'week', date: weekStart(-1) })],
    ['이번 달', () => ({ kind: 'month', date: monthStart(0) })], ['지난달', () => ({ kind: 'month', date: monthStart(-1) })],
    ['직접 선택', () => ({ kind: 'range', start: from.value, end: to.value })]];
  let sel = 0;
  const kindBtns = KINDS.map(([label], i) => h('button', { type: 'button', onclick: () => { sel = i; paintKind(); } }, label));
  function paintKind() {
    kindBtns.forEach((b, i) => { b.classList.toggle('on', i === sel); b.setAttribute('aria-pressed', String(i === sel)); });
    range.hidden = sel !== KINDS.length - 1;
  }
  paintKind();
  const inc = tagField('포함 태그 (하나라도 있으면 넣음)', [], { empty: '모든 기록' });
  const exc = tagField('제외 태그 (하나라도 있으면 뺌)', defaults, { marks: defaults });
  openDialog({
    title: '기간 정리 — 기간·태그 골라서 만들기',
    width: '520px',
    body: h('div', { class: 'form period-form' },
      h('div', { class: 'seg period-kind', role: 'group', 'aria-label': '기간' }, ...kindBtns),
      range, inc.el, exc.el,
      ...(defaults.length ? [h('button', { type: 'button', class: 'link-btn period-free', title: '설정의 기본 제외 태그는 그대로 두고 이번 정리에만 넣습니다', onclick: () => exc.set(exc.get().filter((t) => !defaults.includes(t))) }, '이번에만 기본 제외 풀기')] : []),
      h('div', { class: 'hint' }, '겹치면 제외가 우선합니다. 일지는 줄 단위로 거릅니다: 제외는 태그 이름으로 시작하는 낱말이나 그 태그 문서의 링크가 있는 줄과 그 아래 들여쓴 줄. ',
        '기간과 태그가 모두 같으면 한 문서입니다. 늘 뺄 태그는 설정의 "기간 정리 기본 제외 태그"에 넣으세요.')),
    buttons: [{ label: '취소' }, {
      label: '만들기', primary: true,
      onClick: () => {
        const p = KINDS[sel][1]();
        if (p.kind === 'range' && (!p.start || !p.end)) { toast('시작일과 종료일을 고르세요', { error: true }); return false; }
        openPeriod({ ...p, include: inc.get(), exclude: exc.get() });
        return true;
      },
    }],
  });
}

let memoChain = Promise.resolve();
function addMemo(text, docId = '') {
  // 빠르게 여러 번 눌러도 한 번에 하나씩, 들어온 순서대로 보낸다
  const run = memoChain.then(() => addMemoNow(text, docId));
  memoChain = run.catch(() => null);
  return run;
}

async function addMemoNow(text, docId = '') {
  if (!text.trim()) return null;
  if (S.doc && !(await flush())) return null; // 열린 문서(일지일 수도 있음)를 먼저 저장
  let r;
  try { r = await api.addMemo(text, docId); } catch (e) { toast('메모 추가 실패: ' + e.message, { error: true }); return null; }
  if (S.doc?.id === r.id) await reloadOpenDoc();
  if (text.includes('@')) refreshPeople();
  if (r.due) {
    // 끝에 말로 쓴 날짜(금요일·내일·12/5 …)를 마감일로 바꿨다 → 알리고, [되돌리기]면 쓴 그대로 둔다
    const lbl = dueLabel(r.due);
    const when = lbl.includes('/') || lbl.includes('-') ? lbl : `${lbl} ${Number(r.due.slice(5, 7))}/${Number(r.due.slice(8))}`;
    toast(`할 일에 추가: 마감 ${when} ← "${r.due_phrase}"`, {
      action: { label: '되돌리기', fn: async () => {
        try { await api.setTodoText(r.id, r.task_line, r.task_text, r.original); } catch (e) { toast('되돌리지 못했습니다: ' + e.message, { error: true }); return; }
        if (S.doc?.id === r.id) await reloadOpenDoc();
        toast('날짜를 마감일로 바꾸지 않고 쓴 그대로 두었습니다');
        loadList();
        if (!$('empty').hidden) renderToday();
      } },
    });
  } else {
    const where = docId ? `"${r.title}"의 ${r.section} 칸에` : r.section === '할 일' ? '오늘 일지의 할 일에' : '오늘 일지에';
    toast(docId ? `${where} 덧붙였습니다` : r.section === '할 일' ? `${where} 추가했습니다` : '오늘 일지에 메모했습니다',
      { action: S.doc?.id === r.id ? null : { label: '열기', fn: () => openDoc(r.id) } });
  }
  loadList();
  if (!$('empty').hidden) renderToday();
  return r;
}

/** 메모 입력칸: Enter 추가, Shift+Enter 줄바꿈. target() → 넣을 문서 id (빈 값이면 오늘 일지) */
function memoInput(onDone, { autofocus = false, target = null } = {}) {
  const ta = h('textarea', { class: 'memo-input', rows: 1, autofocus, placeholder: '빠른 메모 — Enter로 오늘 일지에 추가 · "[] "로 시작하면 할 일 (끝에 "금요일"·"내일"·"12/5" 쓰면 마감일)' });
  const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 160) + 'px'; };
  ta.addEventListener('input', fit);
  ta.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      const v = ta.value;
      if (!v.trim()) return;
      // 바로 비워서 다음 메모를 이어 칠 수 있게 하고, 실패하면 되돌린다
      ta.value = '';
      fit();
      const r = await addMemo(v, target?.() || '');
      if (!r && !ta.value) { ta.value = v; fit(); }
      if (r) onDone?.(r);
    }
  });
  return ta;
}

function memoBox(daily) {
  const memos = (daily?.memos || []).slice(-5).reverse();
  return h('section', { class: 'td-memo' },
    memoInput(),
    memos.length ? h('div', { class: 'td-memos' }, ...memos.map((m) => h('div', { class: 'td-memo-line' }, m))) : null);
}

// 빠른 메모를 넣을 곳: 오늘 일지 / 지금 문서 / 최근에 고른 문서 / 다른 문서 고르기 (최근 대상은 이 PC에 5개 기억)
const MEMO_TARGETS = 'memo_targets';
function memoTargets() { try { return JSON.parse(localStorage.getItem(MEMO_TARGETS) || '[]'); } catch { return []; } }
function rememberMemoTarget(id, title) {
  if (!id) return;
  const list = [{ id, title }, ...memoTargets().filter((x) => x.id !== id)].slice(0, 5);
  try { localStorage.setItem(MEMO_TARGETS, JSON.stringify(list)); } catch { /* 기억 못 해도 됨 */ }
}
const isDailyDoc = (d) => !!d && (d.daily || (d.tags || []).includes('일지'));

function quickMemoDialog() {
  const sel = h('select', { class: 'memo-target', title: '메모를 넣을 문서' });
  const fill = (extra) => {
    sel.innerHTML = '';
    const opts = [{ id: '', title: '오늘 일지' }];
    if (S.doc && !isDailyDoc(S.doc)) opts.push({ id: S.doc.id, title: S.doc.title || '제목 없음', cur: true });
    if (extra) opts.push(extra);
    for (const t of memoTargets()) if (!opts.some((o) => o.id === t.id)) opts.push(t);
    for (const o of opts) sel.append(h('option', { value: o.id }, o.id ? (o.cur ? `지금 문서: ${o.title}` : o.title) : '오늘 일지'));
    sel.append(h('option', { value: '?' }, '다른 문서 고르기…'));
    sel.value = extra ? extra.id : '';
  };
  fill();
  let last = '';
  sel.addEventListener('focus', () => { last = sel.value; });
  sel.addEventListener('change', () => {
    if (sel.value !== '?') { last = sel.value; hint(); return; }
    sel.value = last;
    openPicker({
      rect: sel.getBoundingClientRect(), placeholder: '메모를 덧붙일 문서 찾기 (제목·내용)', emptyText: '일치하는 문서 없음',
      load: async (q) => (await api.list({ q, folder: 'notes', sort: 'updated' })).items.slice(0, 30).map((i) => ({
        html: i.title_html || escapeHtml(i.title || '(제목 없음)'), label: i.title, sub: shortTime(i.updated), doc: i })),
      onPick: (it) => { fill({ id: it.doc.id, title: it.doc.title || '제목 없음' }); hint(); ta.focus(); },
      onClose: () => ta.focus(),
    });
  });
  const tip = h('div', { class: 'hint' });
  const hint = () => {
    tip.textContent = !sel.value
      ? '오늘 일지(2026-11-27 일지 같은 문서)의 "메모" 칸에 시각과 함께 쌓입니다. "[] 견적 회신"처럼 쓰면 "할 일" 칸에 체크박스로 들어가고, "[] 견적 회신 금요일"처럼 끝에 날짜를 말로 쓰면 마감일(📅)이 됩니다. Shift+Enter는 줄바꿈입니다.'.replace('2026-11-27', nowStrings().today)
      : '고른 문서의 "경과" 칸(없으면 문서 끝에 새로 만듦)에 "- 2026-12-01 14:05 내용"처럼 날짜·시각과 함께 쌓입니다. "[] "로 시작하면 할 일 — 그 문서에 "할 일" 칸이 있으면 거기, 없으면 경과 칸에 넣습니다. 지금 연 문서면 먼저 저장하고 다시 불러옵니다.'.replace('2026-12-01', nowStrings().today);
  };
  hint();
  const send = async (v) => {
    const id = sel.value === '?' ? '' : sel.value;
    const r = await addMemo(v, id);
    if (r && id) rememberMemoTarget(id, r.title);
    return r;
  };
  const target = () => (sel.value === '?' ? '' : sel.value);
  const ta = memoInput((r) => { if (target()) rememberMemoTarget(target(), r.title); dlg.close(); }, { autofocus: true, target });
  const dlg = openDialog({
    title: '빠른 메모',
    body: h('div', { class: 'form' }, h('label', { class: 'field memo-target-row' }, h('span', {}, '넣을 곳'), sel), ta, tip),
    buttons: [{ label: '취소' }, {
      label: '추가', primary: true,
      onClick: async () => !!(await send(ta.value)),
    }],
  });
  ta.focus();
}
$('btn-memo').addEventListener('click', quickMemoDialog);

// ---------- 칸반 보기 ----------
// notes/ 문서를 상태(예정 → 진행 → 완료) 칸에 카드로. 카드를 끌어 다른 칸에 놓거나 ⋯ 메뉴로 상태를 바꾼다 (frontmatter status).
// 사이드바의 검색·태그·상태·기간 조건이 그대로 적용된다. 일지·주간 정리는 뺀다
const BOARD_COLS = ['예정', '진행', '완료'];
const BOARD_DONE_MAX = 20;
let boardSeq = 0;
let boardDoneAll = false;
function boardShowNone() { try { return localStorage.getItem('board_show_none') === '1'; } catch { return false; } }

async function showBoard() {
  if (!(await flush())) return;
  navSaveScroll();
  leaveCal();
  leaveHelp();
  leaveHub();
  clearTimeout(S.timer);
  S.doc = null;
  hideTrashView();
  navGo({ v: 'board' });
  document.title = '칸반 — 기록';
  S.board = true;
  document.body.classList.add('board-mode');
  $('btn-today').classList.remove('on');
  $('btn-board').classList.add('on');
  $('empty').hidden = true;
  $('doc-inner').hidden = true;
  $('backlinks').hidden = true;
  $('board').hidden = false;
  markActiveItem();
  renderBoard();
}
function leaveBoard() {
  if (!S.board) return;
  S.board = false;
  if (!S.cal && !S.help && !S.hub) document.body.classList.remove('board-mode');
  $('btn-board').classList.remove('on');
  $('board').hidden = true;
}
$('btn-board').addEventListener('click', showBoard);

async function renderBoard() {
  const my = ++boardSeq;
  const f = S.filter;
  const [dfrom, dto] = dateRange(f);
  let res;
  try {
    res = await api.kanban({ q: f.q, tags: f.tags, tag_mode: f.tag_mode, statuses: f.statuses, date_from: dfrom, date_to: dto });
  } catch (e) { toast('칸반을 불러오지 못했습니다: ' + e.message, { error: true }); return; }
  if (my !== boardSeq || !S.board) return;
  const showNone = boardShowNone();
  const extra = [...new Set(res.items.map((d) => d.status).filter((s) => s && !BOARD_COLS.includes(s)))].sort();
  let cols = [...BOARD_COLS, ...extra, ...(showNone ? [''] : [])];
  if (f.statuses.length) cols = cols.filter((s) => f.statuses.includes(s)); // 상태 필터를 고르면 그 칸만
  const box = $('board');
  const sc = box.querySelector('.board-cols')?.scrollLeft || 0;
  box.innerHTML = '';
  const noneCb = h('input', { type: 'checkbox', checked: showNone });
  noneCb.addEventListener('change', () => { try { localStorage.setItem('board_show_none', noneCb.checked ? '1' : '0'); } catch { /* 저장 못 해도 이번엔 적용 */ } renderBoard(); });
  const filtered = f.q || f.tags.length || f.statuses.length || f.period;
  box.append(h('div', { class: 'board-top' },
    h('h1', {}, '칸반'),
    h('span', { class: 'muted' }, `문서 ${res.count}개${filtered ? ' (사이드바 조건 적용 중)' : ''}`),
    h('label', { class: 'check board-none', title: '상태를 정하지 않은 문서도 칸으로 보기' }, noneCb, '상태 없음 칸'),
    h('span', { class: 'hint board-hint' }, '카드를 끌어 다른 칸에 놓으면 상태가 바뀝니다')));
  const colsBox = h('div', { class: 'board-cols' });
  for (const st of cols) {
    let items = res.items.filter((d) => (d.status || '') === st);
    items.sort(st === '완료'
      ? (a, b) => (b.updated || '').localeCompare(a.updated || '')
      : (a, b) => (b.important - a.important) || (a.next_due || '9999').localeCompare(b.next_due || '9999') || (b.updated || '').localeCompare(a.updated || ''));
    const total = items.length;
    const cut = st === '완료' && !boardDoneAll && total > BOARD_DONE_MAX;
    if (cut) items = items.slice(0, BOARD_DONE_MAX);
    const list = h('div', { class: 'board-list' }, ...items.map((d) => boardCard(d)),
      cut ? h('button', { class: 'link-btn board-more', onclick: () => { boardDoneAll = true; renderBoard(); } }, `더 보기 (${total - BOARD_DONE_MAX}개 더)`) : null,
      total ? null : h('div', { class: 'board-empty' }, '여기로 끌어 놓기'));
    const col = h('section', { class: 'board-col', 'data-status': st },
      h('div', { class: 'board-col-head' }, st ? statusBadge(st) : h('span', { class: 'badge st-etc' }, '상태 없음'), h('span', { class: 'cnt' }, total)),
      list);
    col.addEventListener('dragover', (e) => { if (!dragId) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; col.classList.add('drop-on'); });
    col.addEventListener('dragleave', (e) => { if (!col.contains(e.relatedTarget)) col.classList.remove('drop-on'); });
    col.addEventListener('drop', (e) => {
      e.preventDefault();
      col.classList.remove('drop-on');
      const d = res.items.find((x) => x.id === dragId);
      dragId = null;
      if (d && (d.status || '') !== st) setBoardStatus(d, st);
    });
    colsBox.append(col);
  }
  box.append(colsBox);
  colsBox.scrollLeft = sc;
}

let dragId = null;
function boardCard(d) {
  const meta = [];
  if (d.todo_total) meta.push(h('span', { class: 'bc-todo' + (d.todo_open ? '' : ' all-done'), title: `남은 할 일 ${d.todo_open} / 전체 ${d.todo_total}` }, `☑ ${d.todo_total - d.todo_open}/${d.todo_total}`));
  if (d.next_due) meta.push(h('span', { class: 'bc-due due-chip due-' + dueState(d.next_due), title: `가장 가까운 마감 ${d.next_due}` }, `📅 ${dueLabel(d.next_due)}`));
  const idle = d.status === '진행' ? Math.floor((Date.now() - new Date(d.updated)) / 86400000) : 0;
  if (idle > 14) meta.push(h('span', { class: 'bc-idle', title: '오래 고치지 않은 진행 문서' }, `${idle}일째 그대로`));
  const more = h('button', { class: 'icon ghost bc-more', title: '상태 바꾸기', 'aria-label': '상태 바꾸기' }, '⋯');
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    const sts = [...new Set([...BOARD_COLS, d.status].filter(Boolean))];
    openMenu(more, [
      ...sts.filter((s) => s !== d.status).map((s) => ({ label: `→ ${s}`, fn: () => setBoardStatus(d, s) })),
      ...(d.status ? [{ label: '→ 상태 없음', fn: () => setBoardStatus(d, '') }] : []),
      { label: '문서 열기', fn: () => openDoc(d.id) },
    ]);
  });
  const card = h('article', { class: 'board-card', draggable: 'true', tabindex: '0', 'data-id': d.id, title: d.summary || d.excerpt || '' },
    h('div', { class: 'bc-title' }, d.important ? h('span', { class: 'todo-star' }, '★') : null, h('span', {}, d.title || '(제목 없음)'), more),
    d.tags.length ? h('div', { class: 'bc-tags' }, ...d.tags.slice(0, 4).map((t) => h('a', { href: '#', class: 'bc-tag', title: `${t} 허브`,
      onclick: (e) => { e.preventDefault(); e.stopPropagation(); showHub(t); } }, '#' + t))) : null,
    meta.length ? h('div', { class: 'bc-meta' }, ...meta) : null,
    h('div', { class: 'bc-time' }, shortTime(d.updated)));
  card.addEventListener('click', () => openDoc(d.id));
  card.addEventListener('keydown', (e) => { if (e.key === 'Enter') openDoc(d.id); });
  card.addEventListener('dragstart', (e) => { dragId = d.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', d.id); card.classList.add('dragging'); });
  card.addEventListener('dragend', () => { card.classList.remove('dragging'); dragId = null; for (const c of document.querySelectorAll('.board-col.drop-on')) c.classList.remove('drop-on'); });
  return card;
}

async function setBoardStatus(d, st, undo = false) {
  const before = d.status || '';
  try { await api.save(d.id, { status: st }); } catch (e) { toast('상태 변경 실패: ' + e.message, { error: true }); renderBoard(); return; }
  const name = (s) => s || '상태 없음';
  if (!undo) toast(`${d.title || '(제목 없음)'}: ${name(before)} → ${name(st)}`, { action: { label: '되돌리기', fn: () => setBoardStatus({ ...d, status: st }, before, true) } });
  await loadMeta(); // 사이드바 상태별 개수
  loadList();       // 목록과 칸반을 함께 새로
}

// ---------- 달력 보기 ----------
// 월·주 달력에 날짜별로: 구글 캘린더 일정(iCal 비공개 주소, 읽기 전용), 📓 일지, 📅 마감 할 일(끌어 다른 날에 놓으면 마감일 변경),
// ✅ 끝낸 할 일 수, 📝 새 문서. 날짜를 누르면 오른쪽에 그날 목록. 사이드바의 검색·태그·상태 조건이 기록 쪽에 적용된다
const CAL_MONTH_MAX = 4;
let calSeq = 0;
let calAnchor = null; // 보고 있는 달(1일) 또는 주(월요일)
let calSel = '';       // 고른 날짜
let calData = null;
function calMode() { try { return localStorage.getItem('cal_mode') === 'week' ? 'week' : 'month'; } catch { return 'month'; } }
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const mondayOf = (d) => addDays(new Date(d.getFullYear(), d.getMonth(), d.getDate()), -((d.getDay() + 6) % 7));
const WD = ['월', '화', '수', '목', '금', '토', '일'];

async function showCal() {
  if (!(await flush())) return;
  navSaveScroll();
  leaveBoard();
  leaveHelp();
  leaveHub();
  clearTimeout(S.timer);
  S.doc = null;
  hideTrashView();
  navGo({ v: 'cal' });
  document.title = '달력 — 기록';
  S.cal = true;
  document.body.classList.add('board-mode', 'cal-mode');
  $('btn-today').classList.remove('on');
  $('btn-cal').classList.add('on');
  $('empty').hidden = true;
  $('doc-inner').hidden = true;
  $('backlinks').hidden = true;
  $('cal').hidden = false;
  markActiveItem();
  if (!calAnchor) calGoToday(false);
  renderCal();
}
function leaveCal() {
  if (!S.cal) return;
  S.cal = false;
  document.body.classList.remove('cal-mode');
  if (!S.board && !S.help && !S.hub) document.body.classList.remove('board-mode');
  $('btn-cal').classList.remove('on');
  $('cal').hidden = true;
}
$('btn-cal').addEventListener('click', showCal);
$('btn-dec').addEventListener('click', () => showHub(' decisions'));
$('btn-memos').addEventListener('click', () => showHub(' memos'));

function calGoToday(render = true) {
  const t = new Date();
  calAnchor = calMode() === 'week' ? mondayOf(t) : new Date(t.getFullYear(), t.getMonth(), 1);
  calSel = ymd(t);
  if (render) renderCal();
}
function calMove(n) {
  calAnchor = calMode() === 'week' ? addDays(calAnchor, 7 * n) : new Date(calAnchor.getFullYear(), calAnchor.getMonth() + n, 1);
  renderCal();
}
function calRange() {
  if (calMode() === 'week') return [calAnchor, addDays(calAnchor, 6)];
  const first = mondayOf(calAnchor);
  const last = new Date(calAnchor.getFullYear(), calAnchor.getMonth() + 1, 0);
  const weeks = Math.ceil((((last - first) / 86400000) + 1) / 7);
  return [first, addDays(first, weeks * 7 - 1)];
}

async function renderCal(refresh = false) {
  const my = ++calSeq;
  const f = S.filter;
  const [a, b] = calRange();
  let res;
  try {
    res = await api.calendar({ date_from: ymd(a), date_to: ymd(b), q: f.q, tags: f.tags, tag_mode: f.tag_mode, statuses: f.statuses, refresh: refresh ? 'true' : '' });
  } catch (e) { toast('달력을 불러오지 못했습니다: ' + e.message, { error: true }); return; }
  if (my !== calSeq || !S.cal) return;
  calData = res;
  drawCal();
}

// 날짜별 구글 일정 (여러 날 종일 일정은 걸친 날마다)
function calEventsOn(date) {
  return (calData?.events || []).filter((e) => e.date <= date && date <= e.last);
}

function drawCal() {
  const res = calData;
  const box = $('cal');
  box.innerHTML = '';
  const mode = calMode();
  const [a, b] = calRange();
  const today = ymd(new Date());
  const title = mode === 'week'
    ? `${a.getFullYear()}년 ${a.getMonth() + 1}월 ${a.getDate()}일 ~ ${b.getMonth() + 1}월 ${b.getDate()}일`
    : `${calAnchor.getFullYear()}년 ${calAnchor.getMonth() + 1}월`;
  const seg = h('div', { class: 'seg cal-seg', role: 'group', 'aria-label': '달력 단위' },
    ...[['month', '월'], ['week', '주']].map(([k, l]) => h('button', {
      class: mode === k ? 'on' : '',
      onclick: () => { try { localStorage.setItem('cal_mode', k); } catch { /* 이번만 */ }
        const base = calSel ? new Date(calSel) : new Date();
        calAnchor = k === 'week' ? mondayOf(base) : new Date(base.getFullYear(), base.getMonth(), 1);
        renderCal(); },
    }, l)));
  const chips = (res.gcal || []).map((c) => {
    const chip = h('button', { class: 'gcal-chip' + (c.show ? ' on' : ''), title: c.show ? '이 캘린더 숨기기' : '이 캘린더 보이기' },
      h('span', { class: 'gcal-dot', style: `background:${c.color}` }), c.name);
    chip.addEventListener('click', async () => {
      try { await api.gcalUpdate(c.id, { show: !c.show }); } catch (e) { toast(e.message, { error: true }); }
      renderCal();
    });
    return chip;
  });
  const filtered = S.filter.q || S.filter.tags.length || S.filter.statuses.length;
  box.append(h('div', { class: 'cal-top' },
    h('h1', {}, '달력'),
    h('div', { class: 'cal-nav' },
      h('button', { class: 'icon ghost', title: mode === 'week' ? '이전 주' : '이전 달', 'aria-label': '이전', onclick: () => calMove(-1) }, '‹'),
      h('button', { class: 'outline', onclick: () => calGoToday() }, '오늘'),
      h('button', { class: 'icon ghost', title: mode === 'week' ? '다음 주' : '다음 달', 'aria-label': '다음', onclick: () => calMove(1) }, '›'),
      h('span', { class: 'cal-title' }, title)),
    seg,
    h('div', { class: 'gcal-chips' }, ...chips,
      h('button', { class: 'link-btn', onclick: openGcalDialog, title: '구글 캘린더 비공개 iCal 주소 추가·관리' }, chips.length ? '캘린더 관리' : '+ 구글 캘린더 연결'),
      chips.length ? h('button', { class: 'icon ghost', title: '구글 일정 지금 다시 받기', 'aria-label': '다시 받기', onclick: () => renderCal(true) }, '↻') : null),
    filtered ? h('span', { class: 'muted cal-filter' }, '사이드바 조건 적용 중') : null));
  for (const er of res.gcal_errors || []) box.append(h('div', { class: 'cal-err' }, `구글 캘린더 "${er.name}": ${er.error}`));

  const grid = h('div', { class: 'cal-grid ' + mode });
  for (let i = 0; i < 7; i++) grid.append(h('div', { class: 'cal-wd' + (i === 5 ? ' sat' : i === 6 ? ' sun' : '') }, WD[i]));
  for (let d = new Date(a); d <= b; d = addDays(d, 1)) grid.append(calCell(d, mode, today));
  const inView = calSel && calSel >= ymd(a) && calSel <= ymd(b); // 다른 달로 넘기면 그 달 밖의 고른 날은 비움
  const body = h('div', { class: 'cal-body' }, grid, calDayPanel(inView ? calSel : ''));
  box.append(body);
}

function calCell(d, mode, today) {
  const date = ymd(d);
  const info = calData.days[date] || {};
  const other = mode === 'month' && d.getMonth() !== calAnchor.getMonth();
  const wd = (d.getDay() + 6) % 7;
  const items = [];
  for (const e of calEventsOn(date)) {
    items.push(h('div', { class: 'ci ci-ev' + (e.allday ? ' allday' : ''), style: e.allday ? `background:${e.color}` : `--c:${e.color}`, title: calEventTitle(e) },
      e.allday ? null : h('span', { class: 'gcal-dot', style: `background:${e.color}` }),
      e.allday ? '' : h('span', { class: 'ci-time' }, e.date === date ? e.start.slice(11, 16) : '…'), e.title));
  }
  if (info.daily) items.push(h('a', { class: 'ci ci-daily', href: '#', title: '이 날 일지 열기', onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); openDoc(info.daily.id); } }, '📓 일지'));
  for (const t of info.due || []) items.push(calTaskChip(t, date, today));
  for (const doc of info.created || []) items.push(h('a', { class: 'ci ci-new', href: '#', title: '이 날 만든 문서', onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); openDoc(doc.id); } }, '📝 ' + (doc.title || '(제목 없음)')));
  if ((info.done || []).length) items.push(h('div', { class: 'ci ci-done', title: (info.done || []).map((t) => t.plain).join('\n') }, `✅ 끝낸 일 ${info.done.length}`));
  const cut = mode === 'month' && items.length > CAL_MONTH_MAX + 1;
  const shown = cut ? items.slice(0, CAL_MONTH_MAX) : items;
  const cell = h('div', {
    class: 'cal-cell' + (other ? ' other' : '') + (date === today ? ' today' : '') + (date === calSel ? ' sel' : '') + (wd === 5 ? ' sat' : wd === 6 ? ' sun' : ''),
    'data-date': date, tabindex: '0',
  }, h('div', { class: 'cal-num' }, mode === 'week' ? `${d.getMonth() + 1}/${d.getDate()}` : String(d.getDate())),
  ...shown, cut ? h('div', { class: 'ci ci-more' }, `+${items.length - CAL_MONTH_MAX}개 더`) : null);
  cell.addEventListener('click', () => { calSel = date; drawCal(); });
  cell.addEventListener('dblclick', () => openDailyFor(date));
  cell.addEventListener('keydown', (e) => { if (e.key === 'Enter') { calSel = date; drawCal(); } });
  cell.addEventListener('dragover', (e) => { if (!calDrag) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; cell.classList.add('drop-on'); });
  cell.addEventListener('dragleave', (e) => { if (!cell.contains(e.relatedTarget)) cell.classList.remove('drop-on'); });
  cell.addEventListener('drop', async (e) => {
    e.preventDefault();
    cell.classList.remove('drop-on');
    const t = calDrag;
    calDrag = null;
    if (!t || t.due === date) return;
    try { await api.setTodoDue(t.id, t.line, t.text, date); } catch (err) { toast('마감일 변경 실패: ' + err.message, { error: true }); renderCal(); return; }
    toast(`마감일 변경: ${t.plain} → ${date.slice(5)}`, { action: { label: '되돌리기', fn: async () => {
      try { const r = await api.get(t.id); const cur = calTaskIn(r.body, t); if (cur) await api.setTodoDue(t.id, cur.line, cur.text, t.due); } catch (err2) { toast(err2.message, { error: true }); }
      renderCal(); loadList();
    } } });
    renderCal();
    loadList();
  });
  return cell;
}

// 되돌리기용: 문서 본문에서 같은 할 일(마감일만 다를 수 있음)을 다시 찾는다
function calTaskIn(body, t) {
  const lines = (body || '').split('\n');
  const strip = (s) => s.replace(/[ \t]*\u{1F4C5}️?[ \t]*\d{4}-\d{2}-\d{2}/gu, '').replace(/[ \t]*✅️?[ \t]*\d{4}-\d{2}-\d{2}/gu, '').trim();
  const want = strip(t.text);
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:[-*+]|\d+[.)])\s+\[( |x|X)\]\s*(.*)$/.exec(lines[i]);
    if (m && strip(m[2]) === want) return { line: i, text: m[2] };
  }
  return null;
}

let calDrag = null;
function calTaskChip(t, date, today) {
  const st = date < today ? 'past' : date === today ? 'today' : '';
  const chip = h('a', { class: 'ci ci-due' + (st ? ' due-' + st : ''), href: '#', draggable: 'true',
    title: `${t.title || '(제목 없음)'} — 마감 ${t.due}${st === 'past' ? ' (지남)' : ''}\n다른 날짜로 끌어 놓으면 마감일이 바뀝니다` },
    '📅 ' + (PRIO_OPTIONS.find((o) => o.level === t.priority && t.priority >= 4)?.mark || '') + (t.repeat ? '🔁' : '') + t.plain);
  chip.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openTodo(t.id, t); });
  chip.addEventListener('dragstart', (e) => { calDrag = t; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', t.plain); chip.classList.add('dragging'); e.stopPropagation(); });
  chip.addEventListener('dragend', () => { chip.classList.remove('dragging'); calDrag = null; for (const c of document.querySelectorAll('.cal-cell.drop-on')) c.classList.remove('drop-on'); });
  return chip;
}

function calEventTitle(e) {
  const time = e.allday ? (e.date === e.last ? '종일' : `종일 ${e.date.slice(5)} ~ ${e.last.slice(5)}`) : `${e.start.slice(11, 16)} ~ ${e.end.slice(11, 16)}`;
  return `${e.title}\n${time}${e.location ? '\n' + e.location : ''}`;
}

async function openDailyFor(date) {
  try { const r = await api.daily(true, date); await openDoc(r.doc.id); } catch (e) { toast('일지를 열지 못했습니다: ' + e.message, { error: true }); }
}

// 고른 날짜의 모든 것: 구글 일정 · 일지 · 마감 할 일(바로 체크) · 끝낸 할 일 · 새 문서
function calDayPanel(date) {
  if (!date) return h('aside', { class: 'cal-day' }, h('div', { class: 'hint pad' }, '날짜를 누르면 그날 기록이 여기에 보입니다'));
  const info = calData.days[date] || {};
  const d = new Date(date);
  const sec = (label, n, ...rows) => h('div', { class: 'cd-sec' }, h('div', { class: 'cd-head' }, label, h('span', { class: 'cnt' }, n)), ...rows);
  const evs = calEventsOn(date);
  const parts = [h('div', { class: 'cd-title' }, `${d.getMonth() + 1}월 ${d.getDate()}일 (${WD[(d.getDay() + 6) % 7]})`,
    h('button', { class: 'outline', onclick: () => openDailyFor(date) }, info.daily ? '일지 열기' : '일지 만들기'))];
  if (evs.length) parts.push(sec('구글 일정', evs.length, ...evs.map((e) => h('div', { class: 'cd-ev' },
    h('span', { class: 'gcal-dot', style: `background:${e.color}` }),
    h('span', { class: 'cd-time' }, e.allday ? '종일' : e.date === date ? e.start.slice(11, 16) : '이어짐'),
    h('span', { class: 'cd-ev-t' }, e.title, e.location ? h('span', { class: 'todo-sec' }, e.location) : null)))));
  if ((info.due || []).length) {
    parts.push(sec('마감 할 일', info.due.length, ...info.due.map((t) => {
      const g = { id: t.id, title: t.title };
      return todoRow(g, t, { sub: t.title || '(제목 없음)', after: () => setTimeout(() => renderCal(), 400) });
    })));
  }
  if ((info.done || []).length) parts.push(sec('끝낸 할 일', info.done.length, ...info.done.map((t) => h('div', { class: 'todo-row done-row' },
    h('span', { class: 'cd-check' }, '✅'),
    h('a', { class: 'todo-text', href: '#', onclick: (e) => { e.preventDefault(); openTodo(t.id, t); } }, t.plain, h('span', { class: 'todo-sec' }, t.title || ''))))));
  if ((info.created || []).length) parts.push(sec('새로 만든 문서', info.created.length, ...info.created.map((doc) => h('a', {
    class: 'cd-doc', href: '#', onclick: (e) => { e.preventDefault(); openDoc(doc.id); } }, doc.important ? '★ ' : '', doc.title || '(제목 없음)', statusBadge(doc.status)))));
  if (parts.length === 1) parts.push(h('div', { class: 'hint pad' }, '이 날 기록이 없습니다. 위 버튼으로 일지를 만들 수 있습니다'));
  return h('aside', { class: 'cal-day' }, ...parts);
}

// 구글 캘린더 연결: 이름 + iCal 비공개 주소. 주소는 이 PC의 config.json 에만 저장되고 화면에는 가려서 보인다
async function openGcalDialog() {
  let data;
  try { data = await api.gcalList(); } catch (e) { toast(e.message, { error: true }); return; }
  const list = h('div', { class: 'gcal-list' });
  const draw = () => {
    list.innerHTML = '';
    if (!data.items.length) list.append(h('div', { class: 'hint' }, '아직 연결한 캘린더가 없습니다'));
    for (const c of data.items) {
      const name = h('input', { value: c.name, 'aria-label': '캘린더 이름' });
      name.addEventListener('change', async () => { try { data = await api.gcalUpdate(c.id, { name: name.value }); } catch (e) { toast(e.message, { error: true }); } });
      const color = h('select', { 'aria-label': '색', class: 'gcal-color', style: `background:${c.color}` },
        ...data.colors.map((x) => h('option', { value: x, selected: x === c.color, style: `background:${x}` }, '■')));
      color.addEventListener('change', async () => { try { data = await api.gcalUpdate(c.id, { color: color.value }); } catch (e) { toast(e.message, { error: true }); } draw(); });
      const show = h('input', { type: 'checkbox', checked: c.show });
      show.addEventListener('change', async () => { try { data = await api.gcalUpdate(c.id, { show: show.checked }); } catch (e) { toast(e.message, { error: true }); } });
      list.append(h('div', { class: 'gcal-row' }, color, name, h('label', { class: 'check' }, show, '보기'),
        h('span', { class: 'muted gcal-url', title: '비공개 주소 (일부만 표시)' }, c.url_masked),
        h('button', { class: 'link-btn danger-text', onclick: async () => {
          if (!(await confirmDialog('캘린더 연결 끊기', `"${c.name}"을(를) 달력에서 뺍니다. 구글 캘린더 자체는 그대로입니다.`, '빼기', true))) return;
          try { data = { ...data, ...(await api.gcalDelete(c.id)) }; } catch (e) { toast(e.message, { error: true }); }
          draw();
        } }, '빼기')));
    }
  };
  draw();
  const nm = h('input', { placeholder: '이름 (예: 개인, 회사)' });
  const url = h('input', { placeholder: 'https://calendar.google.com/calendar/ical/…/private-…/basic.ics', class: 'gcal-url-input' });
  const addBtn = h('button', { class: 'primary' }, '추가');
  addBtn.addEventListener('click', async () => {
    addBtn.disabled = true;
    addBtn.textContent = '확인 중…';
    try {
      const r = await api.gcalAdd({ name: nm.value, url: url.value });
      data = { ...data, items: r.items };
      nm.value = ''; url.value = '';
      toast(`캘린더를 연결했습니다 (일정 ${r.event_count}개 읽음)`);
      draw();
    } catch (e) { toast('추가하지 못했습니다: ' + e.message, { error: true }); }
    addBtn.disabled = false;
    addBtn.textContent = '추가';
  });
  openDialog({
    title: '구글 캘린더 연결 (보기 전용)',
    width: 'min(640px, 94vw)',
    body: h('div', { class: 'gcal-dlg' }, list,
      h('div', { class: 'gcal-add' }, nm, url, addBtn),
      h('div', { class: 'hint' },
        '구글 캘린더(웹) → 왼쪽 캘린더 이름 옆 ⋮ → 설정 및 공유 → 캘린더 통합 → "iCal 형식의 비공개 주소"를 복사해 넣습니다. ',
        '로그인 없이 이 주소로 일정을 읽기만 합니다. 주소는 이 PC의 config.json 에만 저장되고 GitHub에는 올라가지 않습니다. ',
        '주소가 새었다면 구글 캘린더에서 [재설정]하면 예전 주소는 막힙니다. 회사 구글 계정은 관리자가 이 주소를 막아 둔 경우가 있습니다.')),
    buttons: [{ label: '닫기', primary: false }],
    onClose: () => { if (S.cal) renderCal(); },
  });
}

// ---------- 도움말 ----------
// 앱 폴더의 README.md(사용 설명서)를 목차와 함께 보여 준다. 찾기: 입력하는 대로 본문에 강조, 여러 단어면 모든 단어가 든
// 단원에서만, Enter/Shift+Enter(‹ ›)로 다음·이전 위치. 목차에는 찾은 단원에 ● 표시. 상단 [?] 또는 F1
let helpData = null;
let helpMarks = [];
let helpIdx = -1;
let helpTimer = null;

async function showHelp(sectionId = '') {
  if (!(await flush())) return;
  navSaveScroll();
  leaveBoard();
  leaveCal();
  leaveHub();
  clearTimeout(S.timer);
  S.doc = null;
  hideTrashView();
  navGo({ v: 'help' });
  document.title = '도움말 — 기록';
  S.help = true;
  document.body.classList.add('board-mode', 'help-mode');
  $('btn-today').classList.remove('on');
  $('btn-help').classList.add('on');
  $('empty').hidden = true;
  $('doc-inner').hidden = true;
  $('backlinks').hidden = true;
  $('help').hidden = false;
  markActiveItem();
  try { helpData = await api.help(); } catch (e) { toast('도움말을 불러오지 못했습니다: ' + e.message, { error: true }); return; }
  if (!S.help) return;
  drawHelp();
  helpGo(sectionId || helpData.start);
}
function leaveHelp() {
  if (!S.help) return;
  S.help = false;
  document.body.classList.remove('help-mode');
  if (!S.board && !S.cal && !S.hub) document.body.classList.remove('board-mode');
  $('btn-help').classList.remove('on');
  $('help').hidden = true;
}
$('btn-help').addEventListener('click', () => (S.help ? leaveHelpToToday() : showHelp()));
function leaveHelpToToday() { leaveHelp(); goToday(); }

function drawHelp() {
  const box = $('help');
  box.innerHTML = '';
  const q = h('input', { type: 'search', class: 'help-q', placeholder: '도움말에서 찾기 (예: 칸반 끌어)', 'aria-label': '도움말에서 찾기', autocomplete: 'off' });
  const count = h('span', { class: 'muted help-count' });
  const prev = h('button', { class: 'icon ghost', title: '이전 (Shift+Enter)', 'aria-label': '이전 찾은 곳', onclick: () => helpStep(-1) }, '‹');
  const next = h('button', { class: 'icon ghost', title: '다음 (Enter)', 'aria-label': '다음 찾은 곳', onclick: () => helpStep(1) }, '›');
  q.addEventListener('input', () => { clearTimeout(helpTimer); helpTimer = setTimeout(() => helpSearch(q.value), 150); });
  q.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); clearTimeout(helpTimer); if (q.value !== (q.dataset.done || '')) helpSearch(q.value); else helpStep(e.shiftKey ? -1 : 1); }
    if (e.key === 'Escape' && q.value) { e.preventDefault(); e.stopPropagation(); q.value = ''; helpSearch(''); }
  });
  const toc = h('nav', { class: 'help-toc', 'aria-label': '도움말 목차' },
    ...helpData.toc.map((t) => h('a', { href: '#' + t.id, class: `ht-l${t.level}`, 'data-id': t.id, onclick: (e) => { e.preventDefault(); helpGo(t.id); } }, t.text)));
  const content = h('article', { class: 'help-content' });
  content.addEventListener('click', (e) => {
    const img = e.target.closest('img');
    if (img) { window.open(img.src, '_blank', 'noopener'); return; }
    const a = e.target.closest('a[href^="#"]');
    if (a) { e.preventDefault(); helpGo(decodeURIComponent(a.getAttribute('href').slice(1))); }
  });
  box.append(
    h('div', { class: 'help-top' }, h('h1', {}, '도움말'),
      h('div', { class: 'help-find' }, q, count, prev, next),
      h('span', { class: 'muted help-src', title: '앱 폴더의 README.md 를 보여 줍니다. 설명서를 고치려면 README.md 를 고치세요' }, 'README.md')),
    h('div', { class: 'help-body' }, toc, content));
  helpRenderContent('');
  q.dataset.done = '';
}

function helpGo(id) {
  const el = id && $('help').querySelector(`.help-content [id="${CSS.escape(id)}"]`);
  if (el) el.scrollIntoView({ block: 'start' });
  for (const a of $('help').querySelectorAll('.help-toc a')) a.classList.toggle('on', a.dataset.id === id);
}

// 본문을 다시 그리고, words 가 모두 든 단원에서 각 단어를 강조한다. → 찾은 단원 id 목록
function helpRenderContent(query) {
  const content = $('help').querySelector('.help-content');
  content.innerHTML = helpData.html;
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  // 단원 나누기: 제목(h2~h4) 다음부터 다음 제목 전까지 (h1 위 소개 글은 첫 단원)
  const sections = [];
  let cur = { id: '', els: [] };
  for (const el of content.children) {
    if (/^H[1-4]$/.test(el.tagName)) { sections.push(cur); cur = { id: el.id, els: [el] }; } else cur.els.push(el);
  }
  sections.push(cur);
  const hits = new Set();
  if (!words.length) return hits;
  const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
  for (const s of sections) {
    const text = s.els.map((e) => e.textContent).join('\n').toLowerCase();
    if (!words.every((w) => text.includes(w))) continue;
    hits.add(s.id);
    for (const el of s.els) markText(el, re);
  }
  return hits;
}
function markText(root, re) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    const t = n.nodeValue;
    re.lastIndex = 0;
    if (!re.test(t)) continue;
    re.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const m of t.matchAll(re)) {
      if (m.index > last) frag.append(t.slice(last, m.index));
      frag.append(h('mark', { class: 'hl' }, m[0]));
      last = m.index + m[0].length;
    }
    frag.append(t.slice(last));
    n.replaceWith(frag);
  }
}

function helpSearch(query) {
  const box = $('help');
  const q = box.querySelector('.help-q');
  if (q) q.dataset.done = query;
  const hits = helpRenderContent(query);
  helpMarks = [...box.querySelectorAll('.help-content mark.hl')];
  helpIdx = -1;
  for (const a of box.querySelectorAll('.help-toc a')) a.classList.toggle('hit', hits.has(a.dataset.id));
  const count = box.querySelector('.help-count');
  if (!query.trim()) { count.textContent = ''; return; }
  count.dataset.base = helpMarks.length ? `${hits.size}개 단원` : '';
  count.textContent = helpMarks.length ? `${hits.size}개 단원 · ${helpMarks.length}곳` : '찾은 곳 없음';
  if (helpMarks.length) helpStep(1);
}
function helpStep(d) {
  if (!helpMarks.length) return;
  helpMarks[helpIdx]?.classList.remove('cur');
  helpIdx = (helpIdx + d + helpMarks.length) % helpMarks.length;
  const m = helpMarks[helpIdx];
  m.classList.add('cur');
  m.scrollIntoView({ block: 'center' });
  const count = $('help').querySelector('.help-count');
  count.textContent = `${count.dataset.base} · ${helpIdx + 1}/${helpMarks.length}곳`;
  // 지금 위치의 단원을 목차에 표시
  let el = m.parentElement;
  while (el && el.parentElement && !el.parentElement.classList.contains('help-content')) el = el.parentElement;
  let sec = el;
  while (sec && !/^H[1-4]$/.test(sec.tagName)) sec = sec.previousElementSibling;
  for (const a of $('help').querySelectorAll('.help-toc a')) a.classList.toggle('on', !!sec && a.dataset.id === sec.id);
}

// ---------- 문서 목차 (개요) ----------
// 문서의 제목(h1~h3)을 오른쪽 여백에 목록으로 보여 주고, 누르면 그 제목으로 이동. 지금 읽는 곳의 제목을 강조.
// 그 아래에는 이 문서의 할 일: 체크하면 본문도 체크되고, 글을 누르면 그 자리로. 끝낸 것은 접어 둔다
// 여백이 좁으면 패널 대신 제목 옆 ☰ 버튼의 메뉴로. 패널 켜고 끄기는 ☰ (브라우저에 기억)
const OUTLINE_W = 200, MEMO_W = 284;
let outlineTimer = null;
function outlineOn() { try { return localStorage.getItem('outline_on') !== '0'; } catch { return true; } }
function outlineSoon() { clearTimeout(outlineTimer); outlineTimer = setTimeout(renderOutline, 300); }
// 편집 칸이 목차 자리(오른쪽 216px)를 내주고도 480px 이상 남으면 패널로, 아니면 ☰ 메뉴로
function outlineRoom() {
  const doc = $('doc').getBoundingClientRect();
  // 메모 칸이 옆에 들어갈 자리가 있으면 본문이 비켜 주고, 좁으면 본문 위에 겹쳐 뜬다
  const memoSide = !$('memo-panel').hidden && doc.width - MEMO_W >= 440;
  const right = memoSide ? MEMO_W : 0;
  return { fits: doc.width - right - (OUTLINE_W + 16) >= 480, doc, right, memoSide };
}
// 메모 칸을 놓아도 본문이 가려지지 않는 폭인지 (1000px 이하는 본문 아래에 놓임). 아니면 저절로 열지 않는다
const memoRoomy = () => window.innerWidth <= 1000 || $('doc').getBoundingClientRect().width - MEMO_W >= 440;
function placeMemo() {
  const box = $('memo-panel');
  const { doc, memoSide } = outlineRoom();
  $('doc').classList.toggle('with-memo', memoSide);
  if (box.hidden) return;
  box.classList.toggle('over', !memoSide);
  box.style.left = `${doc.right - MEMO_W}px`;
  box.style.top = `${doc.top}px`;
  box.style.height = `${Math.min(doc.height, window.innerHeight - doc.top)}px`;
}
function renderOutline() {
  if ($('doc-inner').hidden && !$('memo-panel').hidden) $('memo-panel').hidden = true; // 문서 화면이 아닐 때
  placeMemo();
  const nav = $('outline');
  const docOpen = !$('doc-inner').hidden && !!S.doc;
  const heads = docOpen ? ed.headings() : [];
  const todos = docOpen ? ed.todos() : [];
  const has = heads.length >= 2 || todos.length > 0;
  $('btn-outline').hidden = !docOpen || !has;
  $('btn-outline').classList.toggle('on', outlineOn() && outlineRoom().fits);
  const show = docOpen && has && outlineOn() && outlineRoom().fits;
  $('doc').classList.toggle('with-outline', show);
  if (!show) { nav.hidden = true; return; }
  const { doc, right } = outlineRoom();
  nav.style.left = `${doc.right - right - OUTLINE_W - 16}px`;
  nav.style.top = `${doc.top + 24}px`;
  nav.style.maxHeight = `${Math.max(160, doc.height - 48)}px`;
  const keep = nav.scrollTop;
  nav.innerHTML = '';
  const els = ed.headingEls();
  if (heads.length >= 2) nav.append(h('div', { class: 'doc-outline-head' }, '목차'));
  if (heads.length >= 2) heads.forEach((x, i) => nav.append(h('a', { href: '#', class: `ol-l${x.level}`, 'data-i': i, title: x.text,
    onclick: (e) => { e.preventDefault(); outlineGo(x.pos, els[i]); } }, x.text)));
  if (todos.length) nav.append(outlineTodos(todos));
  nav.hidden = false;
  nav.scrollTop = keep;
  markOutline();
}
let outlineDone = false; // 끝낸 할 일을 펼쳤는지
function outlineTodos(todos) {
  const open = todos.filter((t) => !t.checked), done = todos.filter((t) => t.checked);
  const row = (t) => h('div', { class: 'ol-todo' + (t.checked ? ' done' : ''), style: `padding-left:${10 + Math.min(t.depth, 3) * 12}px` },
    h('input', { type: 'checkbox', checked: t.checked, 'aria-label': `${t.base} 끝냄`, onchange: () => { ed.toggleTodo(t); renderOutline(); } }),
    h('button', { type: 'button', class: 'ol-todo-t', title: `${t.base}\n(누르면 본문의 이 할 일로 이동)`, onclick: () => outlineTodoGo(t.pos) }, (t.prio ? t.prio + ' ' : '') + t.base),
    !t.checked && t.due ? h('span', { class: 'due-chip due-' + dueState(t.due), title: `마감 ${t.due}` }, dueLabel(t.due)) : null);
  return h('div', { class: 'ol-todos' },
    h('div', { class: 'doc-outline-head' }, `할 일 ${open.length || ''}`),
    ...open.map(row),
    done.length ? h('button', { type: 'button', class: 'ol-done-t', 'aria-expanded': String(outlineDone), onclick: () => { outlineDone = !outlineDone; renderOutline(); } }, `${outlineDone ? '▾' : '▸'} 끝낸 할 일 ${done.length}`) : null,
    ...(outlineDone ? done.map(row) : []));
}
function outlineTodoGo(pos) {
  const el = ed.gotoTodo(pos);
  if (!el?.getBoundingClientRect) return;
  const doc = $('doc');
  doc.scrollTop += el.getBoundingClientRect().top - doc.getBoundingClientRect().top - doc.clientHeight / 3;
  if (document.body.scrollHeight > window.innerHeight) el.scrollIntoView({ block: 'center', inline: 'nearest' }); // 좁은 화면(쌓인 배치)
  el.animate?.([{ backgroundColor: 'color-mix(in srgb, var(--accent) 22%, transparent)' }, { backgroundColor: 'transparent' }], { duration: 1400 });
}
// 제목으로 이동: 편집 칸(#doc)만 스크롤 (scrollIntoView 는 바깥 화면까지 옆으로 밀 수 있어 쓰지 않음)
let outlinePin = null; // 누른 제목: 문서 끝 근처라 맨 위까지 못 올라와도 그 제목을 강조 (사용자가 스크롤하면 풀림)
function outlineGo(pos, el) {
  ed.gotoHeading(pos);
  if (!el) return;
  const doc = $('doc');
  doc.scrollTop += el.getBoundingClientRect().top - doc.getBoundingClientRect().top - STICK_H - 12; // 얇은 제목 줄에 가리지 않게
  if (document.body.scrollHeight > window.innerHeight) el.scrollIntoView({ block: 'start', inline: 'nearest' }); // 좁은 화면(쌓인 배치)은 바깥이 스크롤됨
  outlinePin = { el, until: Date.now() + 400 };
  markOutline();
}
// 지금 화면 위쪽에 걸친 제목을 강조
function markOutline() {
  const nav = $('outline');
  if (nav.hidden) return;
  const top = $('doc').getBoundingClientRect().top + 90;
  const els = ed.headingEls();
  let cur = 0;
  els.forEach((el, i) => { if (el.getBoundingClientRect().top <= top) cur = i; });
  if (outlinePin) {
    if (Date.now() < outlinePin.until) { const i = els.indexOf(outlinePin.el); if (i >= 0) cur = i; } else outlinePin = null;
  }
  for (const a of nav.querySelectorAll('a')) a.classList.toggle('on', Number(a.dataset.i) === cur);
}
$('doc').addEventListener('scroll', () => { if (!$('outline').hidden) requestAnimationFrame(markOutline); }, { passive: true });
$('doc').addEventListener('wheel', () => { outlinePin = null; }, { passive: true });
window.addEventListener('resize', outlineSoon);
let memoRoom = null;
new ResizeObserver(() => { // 사이드바·목록 폭이 바뀔 때
  const r = memoRoomy();
  if (r !== memoRoom) memo.render();
  memoRoom = r;
  placeMemo();
}).observe($('doc'));
// ---------- 얇은 제목 줄: 큰 제목이 위로 사라졌을 때만 편집 칸 맨 위에 제목 한 줄 + ☰ · 메모 · ⋯ ----------
// 단추는 복제하지 않고 옮긴다(상태·메뉴 자리가 그대로 맞음). 옮긴 폭만큼 큰 제목 줄에 빈자리를 남겨 제목 줄 수가 바뀌지 않게 한다
const STICK_H = 40; // style.css .title-stick-in 높이와 같게
const stuck = () => $('doc-inner').classList.contains('stuck');
function paintStick() {
  const t = $('title').value.trim() || '(제목 없음)';
  $('title-stick-t').textContent = t;
  $('title-stick-t').title = `${t}\n누르면 맨 위로`;
}
function setStuck(on) {
  if (on) paintStick();
  if (on === stuck()) return;
  const acts = $('title-acts');
  const row = document.querySelector('.title-row');
  const focused = acts.contains(document.activeElement) ? document.activeElement : null; // 옮기면 초점이 풀린다
  if (on) row.style.paddingRight = `${acts.offsetWidth + 8}px`;
  $('doc-inner').classList.toggle('stuck', on);
  (on ? $('title-stick-in') : row).append(acts);
  if (!on) row.style.paddingRight = '';
  focused?.focus({ preventScroll: true });
}
new IntersectionObserver((es) => {
  const e = es[es.length - 1];
  if ($('doc-inner').hidden) return;
  setStuck(!e.isIntersecting && e.boundingClientRect.bottom <= Math.max(0, $('doc').getBoundingClientRect().top) + 1);
}).observe(document.querySelector('.title-row'));
$('title-stick-t').addEventListener('click', () => {
  $('doc').scrollTop = 0;
  if (document.body.scrollHeight > window.innerHeight) $('doc-inner').scrollIntoView({ block: 'start' }); // 좁은 화면(쌓인 배치)
});

// 문서를 열고 닫을 때(편집 화면이 보이거나 숨을 때) 목차도 맞춘다
new MutationObserver(() => { outlineSoon(); memo.render(); }).observe($('doc-inner'), { attributes: true, attributeFilter: ['hidden'] });
$('btn-outline').addEventListener('click', () => {
  if (outlineRoom().fits) {
    try { localStorage.setItem('outline_on', outlineOn() ? '0' : '1'); } catch { /* 이번만 */ }
    renderOutline();
    return;
  }
  // 여백이 좁으면 메뉴로
  const els = ed.headingEls();
  const heads = ed.headings();
  openMenu($('btn-outline'), [
    ...(heads.length >= 2 ? heads.map((x, i) => ({ label: `${'　'.repeat(x.level - 1)}${x.text}`, fn: () => outlineGo(x.pos, els[i]) })) : []),
    ...ed.todos().filter((t) => !t.checked).map((t) => ({ label: `☐ ${t.base}`, fn: () => outlineTodoGo(t.pos) })),
  ]);
});

// ---------- inbox (들어온 자료) ----------
// records/inbox/ 에 들어온 파일(메일 요약·받은 문서·내보낸 회의록 …)을 종류별로 미리 보고
// [기록으로 옮기기] · [일지에 붙이기] · [기본 프로그램으로 열기] · [버리기] 로 정리한다. 처리하면 다음 항목으로 넘어감
let inboxSel = null;
const inboxViewer = createViewer($('ib-md'));
const IB_ICON = { md: '📝', text: '📄', csv: '📊', xlsx: '📗', image: '🖼', pdf: '📕', eml: '✉️', docx: '📘', ics: '📆', other: '📦' };
const IB_KIND = { md: '메모(md)', text: '글', csv: '표(csv)', xlsx: '엑셀', image: '그림', pdf: 'PDF', eml: '메일', docx: 'Word', ics: '일정(ics)', other: '파일' };
const fmtTs = (t) => { const d = new Date(t * 1000); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

function renderInboxList() {
  const box = $('items');
  box.innerHTML = '';
  const q = S.filter.q.trim().toLowerCase();
  const items = (S.inboxItems || []).filter((it) => !q || (it.title + ' ' + it.name).toLowerCase().includes(q));
  $('count').textContent = `${items.length}건`;
  if (!items.length) {
    box.append(h('div', { class: 'hint pad' }, q ? '조건에 맞는 자료가 없습니다'
      : 'inbox 가 비어 있습니다. 기록 폴더의 inbox 폴더에 파일을 넣으면(직접 끌어다 놓거나 Claude 에게 "정리해서 inbox 에 넣어줘") 여기에 모입니다'));
    return;
  }
  for (const it of items) {
    box.append(h('a', {
      class: 'item' + (inboxSel === it.name ? ' on' : ''), href: '#', 'data-name': it.name,
      onclick: (e) => { e.preventDefault(); openInbox(it.name); },
    }, h('div', { class: 'it-head' }, h('span', { class: 'ib-icon' }, IB_ICON[it.kind] || '📦'), h('span', { class: 'it-title' }, it.title || it.name)),
    it.snippet ? h('div', { class: 'it-sum dim' }, it.snippet) : null,
    h('div', { class: 'it-meta' }, [it.title !== it.name ? it.name : '', IB_KIND[it.kind], fmtSize(it.size), fmtTs(it.mtime)].filter(Boolean).join(' · '))));
  }
}

// inbox 자료 미리 보기 (내 inbox · 다른 저장소의 inbox 함께 씀). 종류별로 body 에 그리고, md·docx 는 viewer 로
/** 표 파일 미리 보기: 시트 탭(여러 개일 때) + 값 표. sheets = [{name, rows, truncated, total_rows, total_cols, hidden}] */
function sheetView(sheets) {
  const wrap = h('div', { class: 'sheet-view' });
  const tabs = h('div', { class: 'sheet-tabs' });
  const body = h('div', {});
  const show = (i) => {
    const s = sheets[i];
    tabs.querySelectorAll('button').forEach((b, j) => b.classList.toggle('on', j === i));
    body.innerHTML = '';
    if (!s.rows.length) { body.append(h('div', { class: 'hint pad' }, '빈 시트입니다')); return; }
    // 엑셀처럼 열 머리(A·B·C…)와 줄 번호를 붙인다. 첫 줄을 머리로 단정하지 않음
    const col = (n) => { let t = ''; for (n += 1; n > 0; n = Math.floor((n - 1) / 26)) t = String.fromCharCode(65 + ((n - 1) % 26)) + t; return t; };
    const width = s.rows[0].length;
    body.append(h('div', { class: 'ib-table-wrap' }, h('table', { class: 'ib-table sheet-table' },
      h('tr', {}, h('th', { class: 'sh-corner' }), ...Array.from({ length: width }, (_, j) => h('th', { class: 'sh-col' }, col(j)))),
      ...s.rows.map((row, i) => h('tr', {}, h('th', { class: 'sh-row' }, String(i + 1)), ...row.map((c) => h('td', { class: /^-?[\d,.]+%?$/.test(c) ? 'num' : '' }, c)))))));
    if (s.truncated) body.append(h('div', { class: 'hint' }, `앞 ${s.rows.length}줄 · 60칸까지만 보여 줍니다 (전체 ${s.total_rows}줄 × ${s.total_cols}칸)`));
  };
  if (sheets.length > 1) {
    sheets.forEach((s, i) => tabs.append(h('button', { class: 'sheet-tab' + (s.hidden ? ' hidden-sheet' : ''), title: s.hidden ? '숨긴 시트' : '', onclick: () => show(i) }, s.name)));
    wrap.append(tabs);
  }
  wrap.append(body, h('div', { class: 'hint' }, '값만 보여 줍니다 (수식은 엑셀이 마지막으로 저장한 계산 값, 글꼴·색·병합·그림은 빠짐). 고치려면 [기본 프로그램으로 열기]'));
  if (sheets.length) show(0); else body.append(h('div', { class: 'hint pad' }, '시트가 없습니다'));
  return wrap;
}

/** 문서 링크의 표 파일(xlsx·csv)을 창에서 미리 보기 */
async function previewSheet(href) {
  let r;
  try { r = await api.sheet(href, S.doc?.id || ''); } catch (e) { toast('표 파일을 미리 보지 못했습니다: ' + e.message, { error: true }); return; }
  openDialog({
    title: `📗 ${r.name}`, width: 'min(1100px, 94vw)',
    body: h('div', { class: 'form sheet-dlg' }, sheetView(r.sheets)),
    buttons: [{ label: '기본 프로그램으로 열기', closes: false, onClick: () => { openHref(href); } }, { label: '닫기', primary: true }],
  });
}

function renderInboxPreview(r, body, mdEl, viewer, fileUrl, mdDir, mdBase = '/rec/', otherMsg = '', onIcs = null) {
  body.innerHTML = '';
  mdEl.hidden = true;
  if (r.error) body.append(h('div', { class: 'warn' }, r.error));
  if (r.kind === 'md' || r.kind === 'docx') {
    if (r.kind === 'docx') body.append(h('div', { class: 'hint' }, 'Word 문서의 글과 표만 보여 줍니다 (글꼴·그림은 빠짐). 원래 모양은 [기본 프로그램으로 열기]'));
    mdEl.hidden = false;
    viewer.show((r.markdown || '').replace(/^\n+/, ''), mdDir, mdBase);
  } else if (r.kind === 'text') {
    body.append(h('pre', { class: 'ib-pre' }, r.text || ''));
  } else if (r.kind === 'csv') {
    const rows = r.rows || [];
    body.append(h('div', { class: 'ib-table-wrap' }, h('table', { class: 'ib-table' },
      ...rows.map((row, i) => h('tr', {}, ...row.map((c) => h(i ? 'td' : 'th', {}, c)))))));
    if (rows.length >= 300) body.append(h('div', { class: 'hint' }, '앞 300줄만 보여 줍니다'));
  } else if (r.kind === 'xlsx' && r.sheets) {
    body.append(sheetView(r.sheets));
  } else if (r.kind === 'image') {
    body.append(h('img', { class: 'ib-img', src: fileUrl, alt: r.name }));
  } else if (r.kind === 'pdf') {
    body.append(h('iframe', { class: 'ib-pdf', src: fileUrl, title: r.name }));
  } else if (r.kind === 'ics' && r.events) {
    body.append(icsPanel(r.events, onIcs, onIcs ? '일지에 넣으면 원본은 첨부로 남기고 inbox 의 파일은 정리(.trash/inbox)됩니다.' : '다른 저장소의 자료라 구글 캘린더에 추가만 할 수 있습니다.'));
  } else if (r.kind === 'eml' && r.eml) {
    const e = r.eml;
    body.append(h('div', { class: 'ib-mail' },
      h('div', { class: 'ib-mail-sub' }, e.subject || '(제목 없음)'),
      h('div', { class: 'muted' }, `보낸 사람 ${e.from}`), h('div', { class: 'muted' }, `받는 사람 ${e.to}`), h('div', { class: 'muted' }, `날짜 ${e.date}`),
      e.attachments?.length ? h('div', { class: 'muted' }, `첨부 ${e.attachments.join(', ')}`) : null),
    h('pre', { class: 'ib-pre' }, e.body || '(본문 없음)'));
  } else {
    body.append(h('div', { class: 'ib-other' }, h('div', { class: 'ib-big' }, IB_ICON[r.kind] || '📦'),
      h('div', {}, otherMsg || '이 종류는 앱 안에서 미리 볼 수 없습니다. [기본 프로그램으로 열기]로 확인한 뒤 옮기거나 버리세요.')));
  }
}

async function openInbox(name) {
  if (!(await flush())) return;
  let r;
  try { r = await api.inboxPreview(name); } catch (e) { toast(e.message, { error: true }); loadList(); loadMeta(); return; }
  leaveBoard(); leaveCal(); leaveHelp(); leaveHub();
  S.doc = null;
  S.dirty.clear();
  trashSel = null;
  $('trash-view').hidden = true;
  if (srcSel) hideSrcView();
  inboxSel = name;
  history.replaceState(history.state, '', location.pathname); // 미리 보기는 이동 기록에 넣지 않음
  $('empty').hidden = true;
  $('doc-inner').hidden = true;
  $('backlinks').hidden = true;
  $('inbox-view').hidden = false;
  $('ib-title').textContent = r.title || r.name;
  $('ib-info').textContent = [r.name, IB_KIND[r.kind], fmtSize(r.size), `받음 ${fmtTs(r.mtime)}`].join(' · ');
  $('ib-daily').hidden = false;
  renderInboxPreview(r, $('ib-body'), $('ib-md'), inboxViewer, api.inboxFileUrl(r.name), 'inbox', '/rec/', '', async (picks, prep) => {
    const res = await api.inboxIcs(r.name, picks, prep);
    await inboxNext(r.name);
    icsDoneToast(res); // 다음 항목 알림('모두 정리') 뒤에 보여 [일지 열기]가 남게
  });
  document.title = `inbox: ${r.title || r.name} — 기록`;
  S.inboxCur = r;
  for (const a of $('items').querySelectorAll('.item')) a.classList.toggle('on', a.dataset.name === name);
}
function hideInboxView() {
  if (srcSel) hideSrcView();
  inboxSel = null;
  $('inbox-view').hidden = true;
}
function closeInboxView() {
  hideInboxView();
  showToday();
  document.title = '기록';
}
// 처리한 뒤: 목록을 새로 받고 다음 항목을 연다 (없으면 비었다고 알림)
async function inboxNext(doneName) {
  const list = S.inboxItems || [];
  const i = list.findIndex((x) => x.name === doneName);
  await Promise.all([loadMeta(), loadList()]);
  const rest = S.inboxItems || [];
  const next = rest[Math.min(Math.max(i, 0), rest.length - 1)];
  if (next) openInbox(next.name);
  else { hideInboxView(); showToday(); toast('inbox 를 모두 정리했습니다'); }
}
$('ib-move').addEventListener('click', () => {
  const r = S.inboxCur;
  if (!r) return;
  const title = h('input', { value: r.title || '', autofocus: true });
  const tags = h('input', { placeholder: '쉼표로 구분 (예: ProjA, A사)', list: 'ib-tag-list' });
  const tagList = h('datalist', { id: 'ib-tag-list' }, ...(S.meta.tags || []).map((t) => h('option', { value: t.tag })));
  const status = h('select', {}, ...['', '예정', '진행', '완료'].map((s) => h('option', { value: s }, s || '상태 없음')));
  const extractable = ['docx', 'eml', 'csv'].includes(r.kind);
  const inc = h('input', { type: 'checkbox', checked: true });
  const kindHint = {
    md: '내용이 그대로 새 문서 본문이 됩니다.', text: '글이 그대로 새 문서 본문이 됩니다.',
    image: '그림을 assets 에 넣고 새 문서에 보여 줍니다.', pdf: '원본을 첨부(attachments)로 넣고 새 문서에 링크합니다.',
    other: '원본을 첨부(attachments)로 넣고 새 문서에 링크합니다.',
  }[r.kind] || '원본을 첨부로 넣고 새 문서에 링크합니다.';
  openDialog({
    title: '기록으로 옮기기',
    width: '480px',
    body: h('div', { class: 'form' }, field('제목', title), field('태그', tags), tagList, field('상태', status),
      extractable ? h('label', { class: 'check' }, inc, '뽑은 글도 본문에 넣기 (검색에 걸림)') : null,
      h('div', { class: 'hint' }, extractable ? '원본은 첨부로 넣고 새 문서에 링크합니다.' : kindHint, ' inbox 의 파일은 records/.trash/inbox/ 로 옮겨집니다.')),
    buttons: [{ label: '취소' }, {
      label: '옮기기', primary: true,
      onClick: async () => {
        try {
          const d = await api.inboxMove(r.name, { title: title.value.trim(), tags: tags.value.split(',').map((x) => x.trim()).filter(Boolean),
            status: status.value, include_text: inc.checked });
          toast(`기록으로 옮겼습니다: ${d.title}`, { action: { label: '열기', fn: () => { S.filter.folder = 'all'; loadList(); openDoc(d.id); } } });
          inboxNext(r.name);
        } catch (e) { toast('옮기지 못했습니다: ' + e.message, { error: true }); return false; }
      },
    }],
  });
});
$('ib-daily').addEventListener('click', async () => {
  const r = S.inboxCur;
  if (!r) return;
  try { await api.inboxDaily(r.name); } catch (e) { toast('일지에 붙이지 못했습니다: ' + e.message, { error: true }); return; }
  toast('오늘 일지에 붙였습니다', { action: { label: '일지 열기', fn: openDaily } });
  inboxNext(r.name);
});
$('ib-open').addEventListener('click', async () => {
  const r = S.inboxCur;
  if (!r) return;
  try { await api.inboxOpen(r.name); } catch (e) { toast(e.message, { error: true }); }
});
$('ib-discard').addEventListener('click', async () => {
  const r = S.inboxCur;
  if (!r) return;
  try { await api.inboxDiscard(r.name); } catch (e) { toast('버리지 못했습니다: ' + e.message, { error: true }); return; }
  toast(`버렸습니다: ${r.name} (records/.trash/inbox/ 에 보관)`);
  inboxNext(r.name);
});

// ---------- 다른 저장소 (읽기 전용) ----------
// 다른 git 저장소·브랜치(예: 다른 PC의 노트 백업 브랜치)의 노트를 보기만 한다. 목록 검색은 그 저장소 안에서만.
// 할 일·칸반·달력·태그·사람·Ctrl+P 에는 섞지 않고, [내 노트로 복사]로 사본을 만들면 그때부터 내 기록으로 연동된다.
let srcSel = null; // {key, path}
const srcViewer = createViewer($('src-body'), { onLink: (href, a) => srcLink(href, a) });
const srcKeyOf = (folder) => (folder || '').startsWith('src:') ? folder.slice(4) : '';
const srcInfo = (key) => (S.sources || []).find((x) => x.key === key);
const srcFileBase = (key) => `/src-files/${encodeURIComponent(key)}/`;

async function loadSources() {
  try { S.sources = (await api.srcList()).items; } catch { S.sources = S.sources || []; }
  renderSources();
}

function renderSources() {
  const box = $('src-list');
  box.innerHTML = '';
  const all = S.sources || [];
  $('src-group').hidden = !all.length;
  for (const s of all) {
    const on = S.filter.folder === 'src:' + s.key;
    box.append(h('button', {
      class: 'src-row' + (on ? ' on' : ''),
      title: `${s.name} — ${s.url} (${s.branch})\n읽기 전용 · ${s.commit_time ? '받은 내용 ' + s.commit_time.slice(0, 16).replace('T', ' ') + ' 커밋' : '아직 받지 않음'}`,
      onclick: () => openSrcFolder(s.key),
    }, h('span', { class: 'src-names' }, h('span', { class: 'ellipsis' }, '🔒 ' + s.name),
      s.name !== s.branch ? h('span', { class: 'muted src-branch ellipsis' }, s.branch) : null),
    s.error ? h('span', { class: 'src-err', title: s.error }, '오류') : null));
  }
}
$('btn-src-manage').addEventListener('click', () => sourcesDialog());

function openSrcFolder(key) {
  S.srcPick = null;
  if (trashSel) closeTrashView();
  if (inboxSel) closeInboxView();
  if (S.board || S.cal || S.help || S.hub) showToday();
  S.filter.folder = 'src:' + key;
  loadList();
}

async function loadSrcList(key, my) {
  let res;
  try {
    const [docs, ib] = await Promise.all([api.srcDocs(key, S.filter.q.trim()), api.srcInbox(key).catch(() => ({ items: [] }))]);
    res = docs;
    S.srcInboxItems = ib.items;
  } catch (e) {
    toast('저장소를 읽지 못했습니다: ' + e.message, { error: true });
    if (/등록되지 않은/.test(e.message)) { S.filter.folder = 'all'; loadSources(); loadList(); }
    return;
  }
  if (my !== listSeq) return;
  S.srcItems = res.items;
  const i = (S.sources || []).findIndex((x) => x.key === key);
  if (i >= 0) S.sources[i] = res.source;
  renderSrcList(res.source);
  renderFolders();
  renderSources();
}

// 여러 개 골라 한꺼번에 복사 (문서 → 내 노트, inbox → 내 inbox)
S.srcPick = null; // null 이면 고르기 꺼짐, 켜지면 Set(문서 path 또는 inbox 이름)
function srcPickBar(src) {
  const inbox = S.srcTab === 'inbox';
  if (!S.srcPick) {
    return h('div', { class: 'src-pick-bar' }, h('button', {
      class: 'link-btn', title: '여러 개를 골라 한꺼번에 복사',
      onclick: () => { S.srcPick = new Set(); renderSrcList(src); },
    }, '여러 개 선택'));
  }
  const all = inbox ? (S.srcInboxItems || []).map((x) => x.name) : (S.srcItems || []).map((x) => x.path);
  const n = S.srcPick.size;
  return h('div', { class: 'src-pick-bar on' },
    h('span', {}, `${n}개 선택`),
    h('button', { class: 'link-btn', onclick: () => { S.srcPick = n === all.length ? new Set() : new Set(all); renderSrcList(src); } }, n === all.length ? '모두 풀기' : '모두 선택'),
    h('button', { class: 'primary', disabled: !n, onclick: () => srcCopyPicked(src) }, inbox ? '내 inbox로 복사' : '내 노트로 복사'),
    h('button', { class: 'outline', onclick: () => { S.srcPick = null; renderSrcList(src); } }, '취소'));
}
async function srcCopyPicked(src) {
  const inbox = S.srcTab === 'inbox';
  const list = [...S.srcPick];
  if (!list.length) return;
  toast(`${list.length}개 복사하는 중…`, { ms: 2000 });
  let r;
  try { r = await (inbox ? api.srcInboxCopyMany(src.key, list) : api.srcCopyMany(src.key, list)); } catch (e) { toast('복사하지 못했습니다: ' + e.message, { error: true }); return; }
  S.srcPick = null;
  await loadList();
  loadMeta();
  const parts = [`${r.done.length}개 복사`];
  if (r.skipped.length) parts.push(`이미 복사한 ${r.skipped.length}개는 건너뜀`);
  if (r.failed.length) parts.push(`${r.failed.length}개 실패: ${r.failed.map((x) => x.src.split('/').pop() + ' (' + x.error + ')').join(', ')}`);
  toast(parts.join(' · '), {
    error: !!r.failed.length && !r.done.length, ms: 8000,
    action: r.done.length ? { label: inbox ? '내 inbox 보기' : '전체 문서 보기', fn: () => { hideSrcView(); showToday(); S.filter.folder = inbox ? 'inbox' : 'all'; loadList(); } } : undefined,
  });
}

function srcPickBox(id) {
  if (!S.srcPick) return null;
  return h('input', { type: 'checkbox', class: 'src-pick', checked: S.srcPick.has(id), tabindex: '-1', 'aria-label': '고르기' });
}
function srcTogglePick(src, id) {
  if (S.srcPick.has(id)) S.srcPick.delete(id); else S.srcPick.add(id);
  const sc = $('items').scrollTop;
  renderSrcList(src);
  $('items').scrollTop = sc;
}

function srcTabs(src) {
  const ibN = (S.srcInboxItems || []).length;
  const tab = (key, label) => h('button', {
    class: 'todo-tab' + ((S.srcTab || 'docs') === key ? ' on' : ''), 'aria-pressed': String((S.srcTab || 'docs') === key),
    onclick: () => { if ((S.srcTab || 'docs') === key) return; S.srcTab = key; if (S.srcPick) S.srcPick = new Set(); renderSrcList(src); },
  }, label);
  return h('div', { class: 'todo-tabs' }, tab('docs', `문서 ${(S.srcItems || []).length}`), tab('inbox', `📥 inbox ${ibN}`));
}

// 다른 저장소의 inbox: 미리 보기·열기·내려받기, [내 inbox로 복사] 하면 내 inbox 에서 옮기기·일지·버리기
function renderSrcInboxList(src, box) {
  const q = S.filter.q.trim().toLowerCase();
  const items = (S.srcInboxItems || []).filter((it) => !q || (it.title + ' ' + it.name).toLowerCase().includes(q));
  $('count').textContent = `${items.length}건`;
  if (!items.length) { box.append(h('div', { class: 'hint pad' }, q ? '조건에 맞는 자료가 없습니다' : '이 저장소의 inbox 는 비어 있습니다')); return; }
  for (const it of items) {
    box.append(h('a', {
      class: 'item' + (srcSel && srcSel.kind === 'inbox' && srcSel.key === src.key && srcSel.name === it.name ? ' on' : ''), href: '#', 'data-name': it.name,
      onclick: (e) => { e.preventDefault(); if (S.srcPick) srcTogglePick(src, it.name); else openSrcInbox(src.key, it.name); },
    }, h('div', { class: 'it-head' }, srcPickBox(it.name), h('span', { class: 'ib-icon' }, IB_ICON[it.kind] || '📦'), h('span', { class: 'it-title' }, it.title || it.name)),
    it.snippet ? h('div', { class: 'it-sum dim' }, it.snippet) : null,
    h('div', { class: 'it-meta' }, [it.title !== it.name ? it.name : '', IB_KIND[it.kind], fmtSize(it.size)].filter(Boolean).join(' · '),
      it.copied ? h('span', { class: 'it-copied', title: `내 inbox 로 복사함 (${it.copied.replace('T', ' ')})` }, '복사함') : null)));
  }
}

function renderSrcList(src) {
  const box = $('items');
  box.innerHTML = '';
  const items = S.srcItems || [];
  $('count').textContent = `${items.length}건`;
  box.append(srcTabs(src), srcPickBar(src));
  if (S.srcTab === 'inbox') {
    box.append(h('div', { class: 'hint pad' }, `🔒 ${src.name} — 읽기 전용. 처리하려면 [내 inbox로 복사]`));
    renderSrcInboxList(src, box);
    return;
  }
  box.append(h('div', { class: 'hint pad' }, `🔒 ${src.name} (${src.branch}) — 읽기 전용. `,
    src.commit_time ? `${src.commit_time.slice(0, 16).replace('T', ' ')} 커밋까지 받음. ` : '',
    h('button', { class: 'link-btn', onclick: () => srcFetch(src.key) }, '가져오기')));
  if (src.error) box.append(h('div', { class: 'warn pad' }, '마지막 가져오기 실패: ' + src.error));
  if (!items.length) {
    box.append(h('div', { class: 'hint pad' }, S.filter.q.trim() ? '조건에 맞는 문서가 없습니다' : src.fetched ? '문서가 없습니다' : '아직 받지 않았습니다. [가져오기]를 누르세요'));
    return;
  }
  for (const it of items) {
    box.append(h('a', {
      class: 'item' + (srcSel && srcSel.key === src.key && srcSel.path === it.path ? ' on' : ''), href: '#', 'data-path': it.path,
      onclick: (e) => { e.preventDefault(); if (S.srcPick) srcTogglePick(src, it.path); else openSrc(src.key, it.path); },
    }, h('div', { class: 'it-head' }, srcPickBox(it.path), h('span', { class: 'it-title' }, it.title || '(제목 없음)'), statusBadge(it.status)),
    it.summary ? h('div', { class: 'it-sum' }, it.summary) : h('div', { class: 'it-sum dim' }, it.excerpt || '(내용 없음)'),
    h('div', { class: 'it-meta' }, [...it.tags, shortTime(it.updated || it.created)].filter(Boolean).join(' · '),
      it.folder === 'ai_outputs' ? h('span', { class: 'ai-mark' }, 'AI') : null,
      it.copied_id ? h('span', { class: 'it-copied', title: '내 노트에 사본이 있습니다' }, '복사함') : null)));
  }
}

async function openSrc(key, path) {
  if (!(await flush())) return;
  let d;
  try { d = await api.srcDoc(key, path); } catch (e) { toast(e.message, { error: true }); loadList(); return; }
  leaveBoard(); leaveCal(); leaveHelp(); leaveHub();
  S.doc = null;
  S.dirty.clear();
  trashSel = null;
  $('trash-view').hidden = true;
  inboxSel = null;
  $('inbox-view').hidden = true;
  srcSel = { key, path, doc: d, kind: 'doc' };
  $('src-ib-body').innerHTML = '';
  $('src-body').hidden = false;
  srcButtons('doc');
  history.replaceState(history.state, '', location.pathname); // 미리 보기는 이동 기록에 넣지 않음
  $('empty').hidden = true;
  $('doc-inner').hidden = true;
  $('backlinks').hidden = true;
  $('src-view').hidden = false;
  const s = srcInfo(key) || { name: key, branch: '' };
  $('src-where').textContent = `읽기 전용 · ${s.name}${s.branch && s.branch !== s.name ? ' (' + s.branch + ')' : ''}`;
  $('src-where').title = path;
  $('src-title').textContent = d.title || '(제목 없음)';
  $('src-info').textContent = [d.status ? '상태 ' + d.status : '', d.tags.length ? '태그 ' + d.tags.join(', ') : '',
    d.updated ? '수정 ' + d.updated.replace('T', ' ').slice(0, 16) : ''].filter(Boolean).join(' · ');
  srcCopyBtn(d);
  srcViewer.show((d.body || '').replace(/^\n+/, ''), dirOf(path), srcFileBase(key));
  document.getElementById('doc').scrollTop = 0;
  document.title = `${s.name}: ${d.title} — 기록`;
  for (const a of $('items').querySelectorAll('.item')) a.classList.toggle('on', a.dataset.path === path);
}

// 읽기 전용 보기의 링크: 웹 주소는 새 창, 저장소 안 문서는 그 문서로, 저장소 안 첨부는 [열기·내려받기],
// PC 파일 위치(file:///D:/…)는 이 PC에 있으면 열고 없으면 알림 (다른 PC의 위치라 파일이 저장소에 없음)
async function srcLink(href, a) {
  if (!href || href.startsWith('#') || !srcSel) return;
  if (srcSel.kind === 'ext') { extLink(href); return; }
  const { key } = srcSel;
  if (/^https?:|^mailto:/i.test(href)) { window.open(href, '_blank', 'noopener'); return; }
  if (isExternal(href)) {
    try {
      const r = await api.resolve(href, null);
      if (!r.exists) throw new Error('없음');
      const o = await api.open(href, null);
      toast(o.mode === 'select' ? `실행 파일이라 ${FM}에서 위치만 열었습니다` : '열었습니다: ' + o.opened);
    } catch {
      toast(`이 PC에 없는 파일입니다. 다른 PC의 파일 위치를 가리키는 링크라 저장소에 함께 올라가지 않았습니다: ${safeDecode(href.replace(/^file:\/\/\/?/i, ''))}`, { error: true, ms: 9000 });
    }
    return;
  }
  const rel = joinRel(dirOf(srcSel.path), safeDecode(href.split('#')[0]));
  if (rel == null) { toast('저장소 밖을 가리키는 링크입니다', { error: true }); return; }
  if (/\.md$/i.test(rel)) {
    if ((S.srcItems || []).some((x) => x.path === rel)) { openSrc(key, rel); return; }
    try { await api.srcDoc(key, rel); openSrc(key, rel); return; } catch { /* 문서가 아니면 파일로 */ }
  }
  const name = rel.split('/').pop();
  openMenu(a, [
    { label: `기본 프로그램으로 열기 — ${name}`, fn: () => srcOpenFile(key, rel) },
    { label: '내려받기', fn: () => srcDownload(key, rel) },
  ]);
}

async function srcOpenFile(key, rel) {
  try {
    const r = await api.srcOpen(key, rel);
    toast(r.mode === 'select' ? `실행 파일이라 ${FM}에서 위치만 열었습니다` : `열었습니다 (읽기 전용 사본, 고쳐도 저장소에는 반영되지 않음): ${rel.split('/').pop()}`, { ms: 6000 });
  } catch (e) { toast('열 수 없습니다: ' + e.message, { error: true }); }
}

async function srcDownload(key, rel) {
  let res;
  try { res = await fetch(api.srcFileUrl(key, rel, true)); } catch (e) { toast('내려받지 못했습니다: ' + e.message, { error: true }); return; }
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).detail || msg; } catch { /* 글자 없음 */ }
    toast('내려받지 못했습니다: ' + msg, { error: true });
    return;
  }
  const url = URL.createObjectURL(await res.blob());
  const a = h('a', { href: url, download: rel.split('/').pop() });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  toast(`내려받았습니다: ${rel.split('/').pop()} (다운로드 폴더)`);
}

// 위쪽 막대 버튼: doc(다른 저장소 문서) · inbox(다른 저장소 inbox) · ext(기록 폴더 밖 md)
function srcButtons(mode) {
  $('src-open').hidden = mode === 'doc';
  $('src-dl').hidden = mode === 'doc';
  $('src-fetch').hidden = mode === 'ext';
  $('src-open').textContent = mode === 'ext' ? '편집기로 열기' : '기본 프로그램으로 열기';
  $('src-open').title = mode === 'ext' ? '연결된 프로그램(편집기)으로 열어 고치기' : '이 파일을 기본 프로그램(엑셀·한글 등)으로 열기 (읽기 전용 사본)';
  $('src-dl').textContent = mode === 'ext' ? '폴더 열기' : '내려받기';
  $('src-dl').title = mode === 'ext' ? `${FM}에서 이 파일이 있는 폴더 열기` : '브라우저 다운로드 폴더에 저장';
  $('src-copy').title = mode === 'inbox' ? '내 inbox 에 복사합니다. 내 inbox 에서 [기록으로 옮기기]·[일지에 붙이기]·[버리기]를 할 수 있습니다'
    : '이 문서의 사본을 내 기록에 만듭니다. 사본은 할 일·칸반·달력·태그·검색에 함께 나옵니다';
}

// ---------- 기록 폴더 밖 md (읽기 전용 보기) ----------
// 노트에서 링크한 참조 md 를 편집기 대신 앱 안에서 보여 준다. 열 때마다 파일을 다시 읽는다.
async function openExtMd(target, docId, base = '') {
  if (!(await flush())) return;
  let d;
  try { d = await api.extMd(target, docId, base); } catch (e) {
    toast(e.status === 404 && /이 PC에 없는/.test(e.message) ? e.message + ' (다른 PC의 파일 위치일 수 있습니다)' : '열 수 없습니다: ' + e.message, { error: true, ms: 8000 });
    return;
  }
  if (d.in_records) { hideSrcView(); openDoc(d.id); return; }
  leaveBoard(); leaveCal(); leaveHelp(); leaveHub();
  const from = S.doc ? { id: S.doc.id, title: S.doc.title } : srcSel?.from || null;
  S.doc = null;
  S.dirty.clear();
  trashSel = null;
  $('trash-view').hidden = true;
  inboxSel = null;
  $('inbox-view').hidden = true;
  srcSel = { kind: 'ext', ext: d, from, path: d.path };
  history.replaceState(history.state, '', location.pathname);
  $('empty').hidden = true;
  $('doc-inner').hidden = true;
  $('backlinks').hidden = true;
  $('src-view').hidden = false;
  $('src-ib-body').innerHTML = '';
  $('src-body').hidden = false;
  srcButtons('ext');
  $('src-where').textContent = `읽기 전용 · 기록 폴더 밖 파일 · ${d.path}`;
  $('src-where').title = d.path;
  $('src-title').textContent = d.title || d.name;
  $('src-info').replaceChildren(...[
    from ? h('button', { class: 'link-btn', title: '링크가 있던 문서로 돌아가기', onclick: () => { hideSrcView(); openDoc(from.id); } }, `← ${from.title || '문서'}`) : null,
    [d.status ? '상태 ' + d.status : '', d.tags.length ? '태그 ' + d.tags.join(', ') : '', '수정 ' + d.updated.replace('T', ' ').slice(0, 16)].filter(Boolean).join(' · '),
  ].filter(Boolean).flatMap((x, i) => (i ? [' · ', x] : [x])));
  srcCopyBtn(d);
  // 본문 첫 줄이 제목과 같은 '# 제목'이면 위 제목과 겹치므로 뺀다 (원본은 그대로)
  let body = (d.body || '').replace(/^\n+/, '');
  const h1 = /^#\s+(.+?)\s*\n/.exec(body);
  if (h1 && h1[1].trim() === (d.title || '').trim()) body = body.slice(h1[0].length).replace(/^\n+/, '');
  srcViewer.show(body, d.dir_key, '/ext-files/');
  document.getElementById('doc').scrollTop = 0;
  document.title = `${d.title} (읽기 전용) — 기록`;
  markActiveItem();
}

async function extLink(href) {
  const d = srcSel.ext;
  if (/^https?:|^mailto:/i.test(href)) { window.open(href, '_blank', 'noopener'); return; }
  const path = safeDecode(href.split('#')[0]);
  if (/\.md$/i.test(path)) { openExtMd(href, null, isExternal(href) ? '' : d.dir); return; }
  const target = isExternal(href) ? href : `${d.dir}/${path}`;
  try {
    const r = await api.open(target, null);
    toast(r.mode === 'select' ? `실행 파일이라 ${FM}에서 위치만 열었습니다` : '열었습니다: ' + r.opened);
  } catch (e) { toast('열 수 없습니다: ' + e.message, { error: true }); }
}

function srcCopyBtn(d) {
  const b = $('src-copy');
  b.textContent = d.copied_id ? '내 사본 열기' : '내 노트로 복사';
  b.className = d.copied_id ? 'outline' : 'primary';
}

function hideSrcView() {
  srcSel = null;
  $('src-view').hidden = true;
}

async function srcFetch(key) {
  const s = srcInfo(key);
  toast(`${s ? s.name : '저장소'}: 최신 내용을 받는 중…`, { ms: 2500 });
  try {
    const r = await api.srcFetch(key);
    toast(`받았습니다: ${(r.commit_time || '').slice(0, 16).replace('T', ' ')} 커밋 — ${r.commit_msg || ''}`);
  } catch (e) { toast('가져오지 못했습니다: ' + e.message, { error: true, ms: 8000 }); }
  await loadSources();
  if (S.filter.folder === 'src:' + key) {
    const sel = srcSel;
    await loadList();
    if (sel && sel.key === key) { if (sel.kind === 'inbox') openSrcInbox(key, sel.name); else openSrc(key, sel.path); }
  }
}
$('src-fetch').addEventListener('click', () => { if (srcSel) srcFetch(srcSel.key); });

async function openSrcInbox(key, name) {
  if (!(await flush())) return;
  let r;
  try { r = await api.srcInboxPreview(key, name); } catch (e) { toast(e.message, { error: true }); loadList(); return; }
  leaveBoard(); leaveCal(); leaveHelp(); leaveHub();
  S.doc = null;
  S.dirty.clear();
  trashSel = null;
  $('trash-view').hidden = true;
  inboxSel = null;
  $('inbox-view').hidden = true;
  srcSel = { key, path: 'inbox/' + r.name, name: r.name, kind: 'inbox', ib: r };
  history.replaceState(history.state, '', location.pathname);
  $('empty').hidden = true;
  $('doc-inner').hidden = true;
  $('backlinks').hidden = true;
  $('src-view').hidden = false;
  const s = srcInfo(key) || { name: key, branch: '' };
  $('src-where').textContent = `읽기 전용 · ${s.name}${s.branch && s.branch !== s.name ? ' (' + s.branch + ')' : ''} · inbox`;
  $('src-where').title = 'inbox/' + r.name;
  $('src-title').textContent = r.title || r.name;
  $('src-info').textContent = [r.name, IB_KIND[r.kind], fmtSize(r.size), r.copied ? `내 inbox 로 복사함 ${r.copied.replace('T', ' ')}` : ''].filter(Boolean).join(' · ');
  const b = $('src-copy');
  b.textContent = r.copied ? '내 inbox로 다시 복사' : '내 inbox로 복사';
  b.className = r.copied ? 'outline' : 'primary';
  srcButtons('inbox');
  renderInboxPreview(r, $('src-ib-body'), $('src-body'), srcViewer, r.url.split('/').map((x, i) => (i > 2 ? encodeURIComponent(x) : x)).join('/'), 'inbox', srcFileBase(key),
    '이 종류는 앱 안에서 미리 볼 수 없습니다. [기본 프로그램으로 열기]나 [내려받기]로 확인하세요.');
  document.getElementById('doc').scrollTop = 0;
  document.title = `${s.name} inbox: ${r.title || r.name} — 기록`;
  for (const a of $('items').querySelectorAll('.item')) a.classList.toggle('on', a.dataset.name === r.name);
}
$('src-open').addEventListener('click', async () => {
  if (srcSel?.kind === 'inbox') srcOpenFile(srcSel.key, srcSel.path);
  else if (srcSel?.kind === 'ext') {
    try { const r = await api.open(srcSel.ext.path, null); toast('열었습니다: ' + r.opened); } catch (e) { toast('열 수 없습니다: ' + e.message, { error: true }); }
  }
});
$('src-dl').addEventListener('click', async () => {
  if (srcSel?.kind === 'inbox') srcDownload(srcSel.key, srcSel.path);
  else if (srcSel?.kind === 'ext') {
    try { const r = await api.open(srcSel.ext.path, null, true); toast(`${FM}에서 위치를 열었습니다: ` + r.opened); } catch (e) { toast('열 수 없습니다: ' + e.message, { error: true }); }
  }
});

async function extCopy() {
  const d = srcSel.ext;
  const openMine = (id) => { hideSrcView(); S.filter.folder = 'all'; loadList(); openDoc(id); };
  if (d.copied_id) { openMine(d.copied_id); return; }
  let r;
  try { r = await api.extMdCopy(d.path); } catch (e) {
    const m = /\|(.+)$/.exec(e.message);
    if (m) { openMine(m[1]); return; }
    toast('복사하지 못했습니다: ' + e.message, { error: true });
    return;
  }
  d.copied_id = r.id;
  srcCopyBtn(d);
  loadMeta();
  loadList();
  const info = r.copy_info || {};
  toast(`내 노트로 복사했습니다: ${r.path}${info.files ? ` (그림·첨부 ${info.files}개 함께)` : ''}. 원래 링크는 그대로이니, 사본을 쓰려면 링크를 바꾸세요`,
    { ms: 8000, action: { label: '열기', fn: () => openMine(r.id) } });
}

async function srcInboxCopy() {
  const { key, name } = srcSel;
  let r;
  try { r = await api.srcInboxCopy(key, name); } catch (e) { toast('복사하지 못했습니다: ' + e.message, { error: true }); return; }
  const goMine = () => { hideSrcView(); S.filter.folder = 'inbox'; loadList().then(() => openInbox(r.name)); };
  toast(r.existed ? `내 inbox 에 같은 파일이 이미 있습니다: ${r.name}` : `내 inbox 로 복사했습니다: ${r.name}. 내 inbox 에서 옮기기·일지·버리기를 하세요`,
    { ms: 7000, action: { label: '내 inbox 에서 열기', fn: goMine } });
  for (const it of S.srcInboxItems || []) if (it.name === name) it.copied = new Date().toISOString().slice(0, 16);
  const src = srcInfo(key);
  if (src) renderSrcList(src);
  loadMeta();
  if (srcSel?.name === name) openSrcInbox(key, name);
}

$('src-copy').addEventListener('click', async () => {
  if (!srcSel) return;
  if (srcSel.kind === 'inbox') { srcInboxCopy(); return; }
  if (srcSel.kind === 'ext') { extCopy(); return; }
  const { key, path, doc } = srcSel;
  const openMine = (id) => { hideSrcView(); S.filter.folder = 'all'; loadList(); openDoc(id); };
  if (doc.copied_id) { openMine(doc.copied_id); return; }
  let r;
  try { r = await api.srcCopy(key, path); } catch (e) {
    const m = /\|(.+)$/.exec(e.message);
    if (m) { openMine(m[1]); return; } // 이미 복사함 → 사본 열기
    toast('복사하지 못했습니다: ' + e.message, { error: true });
    return;
  }
  const info = r.copy_info || {};
  const notes = [info.new_id ? '같은 id 의 내 문서가 있어 새 id 로 만듦' : '', info.files ? `그림·첨부 ${info.files}개 함께 복사` : '',
    info.renamed_files ? `이름이 겹친 파일 ${info.renamed_files}개는 새 이름으로` : '',
    info.daily_dropped ? `${info.daily_dropped} 일지는 내 일지가 있어 일반 문서로` : ''].filter(Boolean);
  doc.copied_id = r.id;
  srcCopyBtn(doc);
  for (const it of S.srcItems || []) if (it.path === path) it.copied_id = r.id;
  const src = srcInfo(key);
  if (src) renderSrcList(src);
  loadMeta();
  toast(`내 노트로 복사했습니다: ${r.path}${notes.length ? ' (' + notes.join(', ') + ')' : ''}`, { ms: 7000, action: { label: '열기', fn: () => openMine(r.id) } });
});

function sourcesDialog() {
  const listBox = h('div', {});
  const name = h('input', { placeholder: '이름 (예: 회사 PC 노트)', autocomplete: 'off' });
  const url = h('input', { class: 'mono', placeholder: '저장소 주소 (비우면 노트 백업 저장소)', autocomplete: 'off' });
  const branch = h('select', { 'aria-label': '브랜치' }, h('option', { value: '' }, '브랜치 — [불러오기]를 누르세요'));
  const msg = h('div', { class: 'hint' });
  let defaultUrl = '';
  const paint = () => {
    listBox.innerHTML = '';
    const all = S.sources || [];
    if (!all.length) listBox.append(h('div', { class: 'hint' }, '아직 추가한 저장소가 없습니다.'));
    for (const s of all) {
      listBox.append(h('div', { class: 'src-manage-row' },
        h('div', { class: 'grow' }, h('b', { class: 'ellipsis' }, '🔒 ' + s.name),
          h('span', { class: 'muted ellipsis mono', title: s.url }, `${s.branch} · ${s.url}`),
          h('span', { class: 'muted ellipsis' }, s.error ? '마지막 가져오기 실패: ' + s.error
            : s.commit_time ? `받음: ${s.commit_time.slice(0, 16).replace('T', ' ')} 커밋 — ${s.commit_msg || ''}` : '아직 받지 않음')),
        h('button', { class: 'outline', onclick: async () => { await srcFetch(s.key); paint(); } }, '가져오기'),
        h('button', {
          class: 'outline danger-text',
          onclick: async () => {
            if (!(await confirmDialog('저장소 빼기', `'${s.name}'을(를) 목록에서 뺍니다. 이 PC에 받아 둔 내용만 지우며 원격 저장소와 내 노트(복사한 사본)는 그대로입니다.`, '빼기', true))) return;
            try { await api.srcRemove(s.key); } catch (e) { toast(e.message, { error: true }); return; }
            if (S.filter.folder === 'src:' + s.key) { hideSrcView(); S.filter.folder = 'all'; loadList(); showToday(); }
            await loadSources();
            paint();
          },
        }, '빼기')));
    }
  };
  const loadBranches = async () => {
    msg.textContent = '브랜치 목록을 불러오는 중…';
    try {
      const r = await api.srcBranches(url.value.trim());
      branch.innerHTML = '';
      const used = new Set((S.sources || []).filter((s) => s.url === r.url).map((s) => s.branch));
      const mine = r.mine || '';
      for (const b of r.branches) {
        const tag = used.has(b) ? ' (추가함)' : b === mine ? ' (이 PC의 백업)' : '';
        branch.append(h('option', { value: b, disabled: used.has(b) }, b + tag));
      }
      const first = [...branch.options].find((o) => !o.disabled && !o.textContent.includes('이 PC'));
      if (first) branch.value = first.value;
      msg.textContent = r.branches.length ? `브랜치 ${r.branches.length}개` : '브랜치가 없습니다';
    } catch (e) { msg.textContent = '불러오지 못했습니다: ' + e.message; }
  };
  const add = async () => {
    if (!branch.value) { msg.textContent = '브랜치를 고르세요 ([불러오기])'; return false; }
    msg.textContent = '추가하고 받는 중… (처음은 시간이 걸릴 수 있습니다)';
    let r;
    try { r = await api.srcAdd({ name: name.value.trim(), url: url.value.trim(), branch: branch.value }); } catch (e) { msg.textContent = '추가하지 못했습니다: ' + e.message; return false; }
    await loadSources();
    name.value = '';
    paint();
    loadBranches(); // 추가한 브랜치를 '(추가함)'으로
    msg.textContent = r.error ? '추가했지만 받지 못했습니다: ' + r.error : `추가했습니다: ${r.name}`;
    if (!r.error) toast(`${r.name} 을(를) 추가했습니다. 사이드바 '다른 저장소'에서 보세요`, { action: { label: '보기', fn: () => { dlg.close(); openSrcFolder(r.key); } } });
    return true;
  };
  const dlg = openDialog({
    title: '다른 노트 저장소 (읽기 전용)',
    width: '600px',
    body: h('div', { class: 'form' },
      h('div', { class: 'hint' }, '다른 git 저장소나 브랜치(예: 다른 PC의 노트 백업 브랜치)의 노트를 보기만 합니다. 이 PC에서 고치거나 원격에 올리지 않습니다. ',
        '할 일·칸반·달력·태그에는 섞이지 않으며, 문서를 [내 노트로 복사]하면 그 사본부터 내 기록으로 연동됩니다.'),
      listBox,
      h('div', { class: 'src-add' }, h('b', {}, '추가'),
        h('div', { class: 'row' }, url, h('button', { class: 'outline', onclick: loadBranches }, '불러오기')),
        h('div', { class: 'row' }, branch, name),
        h('div', { class: 'row-between' }, msg, h('button', { class: 'primary', onclick: add }, '추가')))),
    buttons: [{ label: '닫기' }],
  });
  api.srcList().then((r) => {
    defaultUrl = r.default_url || '';
    url.placeholder = defaultUrl ? `비우면 노트 백업 저장소 (${defaultUrl})` : '저장소 주소 (예: https://github.com/이름/저장소.git)';
    S.sources = r.items;
    paint();
    renderSources();
    if (defaultUrl) loadBranches();
  }).catch(() => paint());
}

// ---------- 사이드바 숨기기 / 보이기 ----------
// 위쪽 맨 왼쪽 버튼 또는 Ctrl+\(맥 ⌘\). 숨기면 목록·편집 칸이 넓어진다. 브라우저에 기억
function sideHidden() { try { return localStorage.getItem('side_hidden') === '1'; } catch { return false; } }
function setSideHidden(hide) {
  document.body.classList.toggle('side-hidden', hide);
  const b = $('btn-side');
  b.setAttribute('aria-pressed', String(hide));
  b.setAttribute('aria-label', hide ? '사이드바 보이기' : '사이드바 숨기기');
  b.title = `${hide ? '사이드바 보이기' : '사이드바 숨기기'} (${K('Mod+\\')})`;
  try { localStorage.setItem('side_hidden', hide ? '1' : '0'); } catch { /* 이번만 */ }
  outlineSoon(); // 편집 칸 폭이 바뀌어 목차 자리도 다시 계산
}
$('btn-side').addEventListener('click', () => setSideHidden(!document.body.classList.contains('side-hidden')));

// ---------- 노트 목록 숨기기 / 보이기 ----------
// 사이드바 버튼 옆 또는 Ctrl+Shift+\(맥 ⌘⇧\). 사이드바와 따로 숨기고 브라우저에 기억. 목록을 봐야 하는 일(폴더·검색·태그)을 하면 저절로 다시 보인다
const listHidden = () => document.body.classList.contains('list-hidden');
/** remember: false = 나란히 보기가 자리를 만들려고 잠깐 숨김 (기억하지 않음) */
function setListHidden(hide, { remember = true } = {}) {
  if (hide) selClear(); // 안 보이는 채로 골라 둔 문서가 남지 않게
  document.body.classList.toggle('list-hidden', hide);
  const b = $('btn-list');
  const label = hide ? '노트 목록 보이기' : '노트 목록 숨기기';
  b.setAttribute('aria-pressed', String(hide));
  b.setAttribute('aria-label', label);
  b.title = `${label} (${K('Mod+Shift+\\')})`;
  if (remember) {
    rpane.listTouched();
    try { localStorage.setItem('list_hidden', hide ? '1' : '0'); } catch { /* 이번만 */ }
  }
  outlineSoon();
}
/** 버튼·단축키: 칸반·달력·도움말·태그 허브는 원래 목록 없이 넓게 쓰는 화면이라 바꿀 것이 없다 */
function toggleList() {
  if (document.body.classList.contains('board-mode')) { toast('이 화면에는 원래 노트 목록이 나오지 않습니다', { ms: 2000 }); return; }
  setListHidden(!listHidden());
}
function revealList() { if (listHidden()) setListHidden(false); }
$('btn-list').addEventListener('click', toggleList);
// 이미 고른 폴더를 다시 눌러도 보이게 (조건이 안 바뀌어 loadList 가 알아채지 못함). 누르면 줄이 다시 그려지므로 먼저(capture) 본다
document.querySelector('.side').addEventListener('click', (e) => { if (e.target.closest('#folders .folder, #side-trash .folder, #src-list .folder')) revealList(); }, true);

// 잘린 제목에 마우스를 올리면 전체 제목 (실제로 잘렸을 때만: 목록·오늘 보기·칸반·허브·연결·바구니 창)
const CUT_TITLE = '.it-title, .td-title, .hub-doc-t, .bc-title > span, .rel-t, .bk-t, .dec-doc, .mo-row, .todo-main .todo-text';
document.addEventListener('mouseover', (e) => {
  const el = e.target.closest?.(CUT_TITLE);
  if (!el || el.dataset.cutTitle === '1' || (el.title && el.dataset.cutTitle !== '0')) return;
  const cut = el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
  if (cut) { el.title = el.textContent.trim(); el.dataset.cutTitle = '1'; } else el.dataset.cutTitle = '0';
});

// 문서 목록 폭: 목록과 편집 칸 사이 경계선을 끌어 240~600px 로 (이 PC 브라우저에 기억), 두 번 누르면 기본 320px
const LIST_W = { min: 240, max: 600, def: 320 };
function setListWidth(w, save = true) {
  const max = Math.min(LIST_W.max, Math.max(LIST_W.min, window.innerWidth - 560)); // 편집 칸이 너무 좁아지지 않게
  const v = w == null ? null : Math.round(Math.min(max, Math.max(LIST_W.min, w)));
  if (v == null || v === LIST_W.def) document.documentElement.style.removeProperty('--list-w');
  else document.documentElement.style.setProperty('--list-w', v + 'px');
  if (save) { try { if (v == null || v === LIST_W.def) localStorage.removeItem('list_w'); else localStorage.setItem('list_w', String(v)); } catch { /* 이번만 */ } }
  outlineSoon();
}
(() => {
  const list = document.querySelector('.list');
  if (!list) return;
  const grip = h('div', { class: 'list-resizer', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': '문서 목록 폭',
    title: '끌어서 문서 목록 폭 바꾸기 · 두 번 누르면 기본 폭', tabindex: 0 });
  list.append(grip);
  try { const w = Number(localStorage.getItem('list_w')); if (w) setListWidth(w, false); } catch { /* 기본 */ }
  let start = null;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    start = { x: e.clientX, w: list.getBoundingClientRect().width };
    grip.setPointerCapture(e.pointerId);
    document.body.classList.add('list-resizing');
  });
  grip.addEventListener('pointermove', (e) => { if (start) setListWidth(start.w + e.clientX - start.x, false); });
  const end = () => {
    if (!start) return;
    start = null;
    document.body.classList.remove('list-resizing');
    setListWidth(list.getBoundingClientRect().width); // 기억
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('dblclick', () => setListWidth(null));
  // 키보드: ← → 로 20px 씩
  grip.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); setListWidth(list.getBoundingClientRect().width + (e.key === 'ArrowLeft' ? -20 : 20)); }
  });
})();
setSideHidden(sideHidden());
try { setListHidden(localStorage.getItem('list_hidden') === '1'); } catch { setListHidden(false); }

// ---------- 문서 스타일 ----------
// 편집기·문서 보기(휴지통·inbox)의 글꼴·크기·제목·표·인용 모양. md 에는 저장하지 않고 PC별 설정(config.json doc_style).
// PDF·Word 내보내기도 같은 스타일을 쓴다(서버 app/docstyle.py). 다크 모드에서는 고른 색을 어둡게 섞어 쓴다
const DS_FONTS = {
  default: "'Noto Sans KR', 'Malgun Gothic', 'Apple SD Gothic Neo', system-ui, sans-serif",
  system: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Apple SD Gothic Neo', 'Malgun Gothic', sans-serif",
  malgun: "'Malgun Gothic', '맑은 고딕', 'Apple SD Gothic Neo', sans-serif",
  nanum: "'NanumGothic', '나눔고딕', 'Malgun Gothic', 'Apple SD Gothic Neo', sans-serif",
  pretendard: "'Pretendard', 'Pretendard Variable', 'Apple SD Gothic Neo', 'Malgun Gothic', sans-serif",
  avenir: "'Avenir Next', 'Avenir', 'Segoe UI', 'Apple SD Gothic Neo', 'Malgun Gothic', sans-serif",
  serif: "'Noto Serif KR', 'AppleMyungjo', 'Batang', '바탕', serif",
  mono: "'D2Coding', 'JetBrains Mono', 'SF Mono', Consolas, 'Apple SD Gothic Neo', monospace",
};
/** 제목 색: 그 단계에 따로 정한 색(h1Color…), 없으면 공통 색(hColor) */
const headingColor = (v, tag) => v[tag + 'Color'] || v.hColor || '';
function docStyleCss(v) {
  if (!v) return '';
  const s = 'body .tiptap';
  const dark = 'html[data-theme="dark"] body .tiptap';
  const pad = { tight: '3px 6px', normal: '6px 8px', wide: '8px 13px' }[v.cellPad] || '6px 8px';
  const r = [
    `.doc-inner, .bl-inner { max-width: ${v.width}px; }`,
    `${s}, body .pm-host .tiptap { font-family: ${DS_FONTS[v.font] || DS_FONTS.default}; font-size: ${v.size}px; line-height: ${v.line}; }`, // 편집기 기본 규칙(.pm-host .tiptap)보다 우선
    `${s} > * + * { margin-top: ${v.para}em; }`,
    `${s} h1 { font-size: ${v.h1}px; } ${s} h2 { font-size: ${v.h2}px; } ${s} h3 { font-size: ${v.h3}px; }`,
    `${s} h1, ${s} h2, ${s} h3 { font-weight: ${v.hWeight}; }`,
    `${s} td, ${s} th { padding: ${pad}; }`,
    `${s} pre { font-size: ${v.codeSize}px; }`,
  ];
  if (v.tableWidth === 'full') r.push(`${s} table { width: 100%; }`);
  for (const t of ['h1', 'h2', 'h3']) {
    const c = headingColor(v, t);
    if (c) r.push(`${s} ${t} { color: ${c}; }`, `${dark} ${t} { color: color-mix(in srgb, ${c} 65%, #fff); }`);
  }
  if (v.hRule === 'h1' || v.hRule === 'h12') r.push(`${s} h1 { border-bottom: 1px solid var(--line); padding-bottom: 0.25em; }`);
  if (v.hRule === 'h12') r.push(`${s} h2 { border-bottom: 1px solid var(--line); padding-bottom: 0.2em; }`);
  if (v.tableHead) r.push(`${s} th { background: ${v.tableHead}; }`, `${dark} th { background: color-mix(in srgb, ${v.tableHead} 35%, var(--paper)); }`);
  if (v.tableHeadText) r.push(`${s} th { color: ${v.tableHeadText}; }`);
  if (v.tableStripe) r.push(`${s} tr:nth-child(even) td { background: ${v.tableStripe}; }`, `${dark} tr:nth-child(even) td { background: color-mix(in srgb, ${v.tableStripe} 14%, var(--paper)); }`);
  if (v.tableBorder) r.push(`${s} td, ${s} th { border-color: ${v.tableBorder}; }`, `${dark} td, ${dark} th { border-color: color-mix(in srgb, ${v.tableBorder} 40%, var(--line)); }`);
  if (v.quoteColor) r.push(`${s} blockquote:not([data-callout]) { border-left-color: ${v.quoteColor}; }`);
  if (v.quoteBg) r.push(`${s} blockquote:not([data-callout]) { background: ${v.quoteBg}; border-radius: 0 6px 6px 0; padding-top: 6px; padding-bottom: 6px; }`,
    `${dark} blockquote:not([data-callout]) { background: color-mix(in srgb, ${v.quoteBg} 18%, var(--paper)); }`);
  if (v.doneStyle === 'dim') r.push(`${s} ul[data-type="taskList"] li[data-checked="true"] > div { text-decoration: none; opacity: .55; }`);
  if (v.doneStyle === 'none') r.push(`${s} ul[data-type="taskList"] li[data-checked="true"] > div { text-decoration: none; color: inherit; }`);
  return r.join('\n');
}
function applyDocStyle(v) {
  let el = document.getElementById('doc-style-css');
  if (!el) { el = document.createElement('style'); el.id = 'doc-style-css'; document.head.append(el); }
  el.textContent = docStyleCss(v);
  outlineSoon(); // 본문 폭이 바뀌면 목차 자리도
}

const DS_SAMPLE = `<h1>A사 설치 회의</h1><p>12/4 설치 일정과 준비물을 점검했습니다. <strong>굵은 글자</strong>, <a href="#">링크</a>, <code>코드</code>.</p>
<h2>논의 내용</h2><ul><li><p>장비 반입은 12/2 오전</p></li><li><p>현장 담당자와 동선 확인</p></li></ul>
<h3>할 일</h3><ul data-type="taskList"><li data-checked="true"><label><input type="checkbox" checked disabled></label><div><p>도면 받기</p></div></li><li data-checked="false"><label><input type="checkbox" disabled></label><div><p>견적 회신</p></div></li></ul>
<blockquote><p>A사: 설치는 오전에만 가능합니다.</p></blockquote>
<table><tbody><tr><th><p>단계</p></th><th><p>날짜</p></th><th><p>담당</p></th></tr><tr><td><p>반입</p></td><td><p>12/2</p></td><td><p>이대리</p></td></tr><tr><td><p>설치</p></td><td><p>12/4</p></td><td><p>김과장</p></td></tr><tr><td><p>점검</p></td><td><p>12/5</p></td><td><p>이대리</p></td></tr></tbody></table>
<pre><code>장비 목록 v2</code></pre>`;

async function docStyleDialog() {
  let info;
  try { info = await api.docStyles(); } catch (e) { toast(e.message, { error: true }); return; }
  const copy = (x) => JSON.parse(JSON.stringify(x));
  const cur = copy(S.meta.settings.doc_style || { preset: 'default', custom: {} });
  // 내 스타일: 미리 만든 스타일(바탕) + 세부 조정에 이름을 붙여 이 PC 설정(config.json)에 저장해 둔 것
  let users = copy(S.meta.settings.doc_styles_user || []);
  if (cur.user && !users.some((u) => u.id === cur.user)) delete cur.user;
  const presetVals = Object.fromEntries(info.presets.map((p) => [p.key, p.values]));
  const presetName = (k) => info.presets.find((p) => p.key === k)?.name || k;
  const values = () => ({ ...presetVals[cur.preset], ...cur.custom });
  const userOf = () => users.find((u) => u.id === cur.user) || null;
  const preview = h('div', { class: 'tiptap ds-preview', html: DS_SAMPLE });
  const controls = h('div', { class: 'ds-controls' });
  const followers = []; // 다른 색을 따라가는 색 칸
  const cards = h('div', { class: 'ds-cards' });
  const myCards = h('div', { class: 'ds-cards ds-my' });
  const nameBar = h('div', { class: 'ds-namebar', hidden: true, 'data-own-keys': '1' });
  const status = h('div', { class: 'hint ds-status' });
  const apply = () => { applyDocStyle(values()); drawStatus(); };
  const set = (k, v) => { cur.custom[k] = v; apply(); };
  // 지금 고른 내 스타일과 저장된 값이 다르면 '고친 내용 있음'
  const dirtyUser = () => { const u = userOf(); return !!u && JSON.stringify(u.custom) !== JSON.stringify(cur.custom); };
  const drawStatus = () => {
    const u = userOf();
    status.textContent = u
      ? `지금: 내 스타일 "${u.name}" (바탕: ${presetName(u.base)})${dirtyUser() ? ' — 고친 내용이 있습니다. [저장]하면 이 스타일에 덮어씁니다' : ''}`
      : `지금: ${presetName(cur.preset)}${Object.keys(cur.custom).length ? ' + 세부 조정' : ''} — [다른 이름으로 저장…]으로 내 스타일을 만들 수 있습니다`;
    footerFix();
  };
  // 서버에 바로 저장 (내 스타일 목록 바꾸기). 지금 고른 스타일(doc_style)은 [저장]을 눌러야 바뀐다
  const persistUsers = async (msg, undo, extra = {}) => {
    try {
      const s = await api.settings({ doc_styles_user: users, ...extra });
      S.meta.settings = { ...S.meta.settings, doc_styles_user: s.doc_styles_user, doc_style: s.doc_style, doc_style_values: s.doc_style_values };
      users = copy(s.doc_styles_user || []);
      if (msg) toast(msg, undo ? { action: { label: '되돌리기', fn: undo } } : {});
      return true;
    } catch (e) { toast('내 스타일을 저장하지 못했습니다: ' + e.message, { error: true }); return false; }
  };
  const newId = () => 'u' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36);
  // 이름 입력 줄 (다른 이름으로 저장 · 이름 바꾸기 · 복제)
  const askName = (title, initial, onOk) => {
    nameBar.innerHTML = '';
    const inp = h('input', { value: initial, maxlength: 40, placeholder: '스타일 이름 (예: 우리 팀 보고서)' });
    const ok = async () => {
      const n = inp.value.replace(/\s+/g, ' ').trim();
      if (!n) { toast('이름을 입력하세요', { error: true }); return; }
      if (users.some((u) => u.name.toLowerCase() === n.toLowerCase() && u.id !== nameBar.dataset.keep)) { toast(`"${n}" 이름의 내 스타일이 이미 있습니다`, { error: true }); return; }
      if (await onOk(n)) { nameBar.hidden = true; drawCards(); drawStatus(); }
    };
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); e.stopPropagation(); ok(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); nameBar.hidden = true; }
    });
    nameBar.append(h('span', { class: 'ds-namebar-t' }, title), inp,
      h('button', { class: 'primary', onclick: ok }, '확인'), h('button', { onclick: () => { nameBar.hidden = true; } }, '취소'));
    nameBar.hidden = false;
    inp.focus();
    inp.select();
  };
  const saveAs = () => {
    const u = userOf();
    nameBar.dataset.keep = '';
    askName('다른 이름으로 저장', u ? `${u.name} 복사본` : `${presetName(cur.preset)} (내 스타일)`, async (name) => {
      const nu = { id: newId(), name, base: cur.preset, custom: copy(cur.custom) };
      users.push(nu);
      if (!(await persistUsers(`내 스타일 "${name}"을 만들었습니다 — [저장]을 누르면 지금 스타일로 씁니다`))) { users = users.filter((x) => x.id !== nu.id); return false; }
      cur.user = nu.id;
      return true;
    });
  };
  const userMenu = (btn, u) => openMenu(btn, [
    { label: '이름 바꾸기…', fn: () => { nameBar.dataset.keep = u.id; askName('이름 바꾸기', u.name, async (name) => { const before = copy(users); users.find((x) => x.id === u.id).name = name; if (!(await persistUsers('이름을 바꿨습니다'))) { users = before; return false; } return true; }); } },
    { label: '복제…', fn: () => { nameBar.dataset.keep = ''; askName('복제', `${u.name} 복사본`, async (name) => { users.push({ id: newId(), name, base: u.base, custom: copy(u.custom) }); return persistUsers(`"${name}"으로 복제했습니다`); }); } },
    { label: '지우기', danger: true, fn: async () => {
      const before = copy(users);
      const wasCur = cur.user === u.id;
      const wasSaved = S.meta.settings.doc_style?.user === u.id; // 저장된 '지금 스타일'이었으면 되돌릴 때 다시 잇는다
      users = users.filter((x) => x.id !== u.id);
      if (wasCur) delete cur.user; // 모양(바탕+조정)은 그대로 남기고 이름 연결만 뗀다
      await persistUsers(`내 스타일 "${u.name}"을 지웠습니다`, async () => {
        users = before;
        if (wasCur) cur.user = u.id;
        await persistUsers('되살렸습니다', null, wasSaved ? { doc_style: { ...S.meta.settings.doc_style, user: u.id } } : {});
        drawCards(); drawStatus();
      });
      drawCards(); drawStatus();
    } },
  ]);
  const card = (name, desc, pv, on, onclick, extra) => h('div', { class: 'ds-card' + (on ? ' on' : ''), title: desc, role: 'button', tabindex: 0, onclick,
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onclick(); } } },
  h('span', { class: 'ds-card-h', style: `font-family:${DS_FONTS[pv.font]};color:${headingColor(pv, 'h1') || 'inherit'};font-weight:${pv.hWeight}` }, '가 Aa'),
  h('span', { class: 'ds-card-name' }, name), h('span', { class: 'ds-card-desc' }, desc), extra || null);
  const drawCards = () => {
    myCards.innerHTML = '';
    if (users.length) {
      for (const u of users) {
        const more = h('button', { class: 'ds-card-more', title: '이름 바꾸기 · 복제 · 지우기', onclick: (e) => { e.stopPropagation(); userMenu(more, u); } }, '⋯');
        myCards.append(card(u.name, `바탕: ${presetName(u.base)}`, { ...presetVals[u.base], ...u.custom }, cur.user === u.id,
          () => { cur.preset = u.base; cur.custom = copy(u.custom); cur.user = u.id; drawCards(); drawControls(); apply(); }, more));
      }
    } else myCards.append(h('div', { class: 'hint ds-my-empty' }, '아직 없습니다. 아래에서 스타일을 고르고 조정한 뒤 [다른 이름으로 저장…]을 누르면 여기에 생깁니다.'));
    cards.innerHTML = '';
    for (const p of info.presets) {
      cards.append(card(p.name, p.desc, p.values, !cur.user && cur.preset === p.key,
        () => { cur.preset = p.key; cur.custom = {}; delete cur.user; drawCards(); drawControls(); apply(); }));
    }
  };
  const num = (k, label, min, max, step, unit = '') => {
    const v = values()[k];
    const out = h('span', { class: 'ds-val' }, `${v}${unit}`);
    const inp = h('input', { type: 'range', min, max, step, value: v });
    inp.addEventListener('input', () => { out.textContent = `${inp.value}${unit}`; set(k, Number(inp.value)); });
    return h('label', { class: 'ds-row' }, h('span', {}, label), inp, out);
  };
  const sel = (k, label, opts) => {
    const s = h('select', {}, ...opts.map(([val, l]) => h('option', { value: val, selected: String(values()[k]) === String(val) }, l)));
    s.addEventListener('change', () => set(k, k === 'hWeight' ? Number(s.value) : s.value));
    return h('label', { class: 'ds-row' }, h('span', {}, label), s);
  };
  // from: 비워 두면 따라갈 색 (제목 1·2·3 색 → 공통 제목 색). 비어 있는 동안 칸에 그 색을 흐리게 보여 준다
  const color = (k, label, from = '') => {
    const inp = h('input', { type: 'color' });
    const clear = h('button', { class: 'link-btn', title: from ? '따로 정하지 않고 공통 제목 색을 따름' : '이 색 쓰지 않기 (기본 모양)' });
    const draw = () => {
      const v = values()[k];
      inp.classList.toggle('unset', !v);
      inp.value = v || (from && values()[from]) || '#888888';
      clear.textContent = from ? (v ? '공통으로' : '공통') : (v ? '없음' : '기본');
    };
    const put = (v) => { set(k, v); draw(); for (const f of followers) if (f.from === k) f.draw(); };
    if (from) followers.push({ from, draw });
    draw();
    inp.addEventListener('input', () => put(inp.value.toUpperCase()));
    clear.addEventListener('click', (e) => { e.preventDefault(); put(''); });
    return h('label', { class: 'ds-row' }, h('span', {}, label), h('span', { class: 'ds-color' }, inp, clear));
  };
  const drawControls = () => {
    controls.innerHTML = '';
    followers.length = 0;
    controls.append(
      h('div', { class: 'ds-group' }, '본문'),
      sel('font', '글꼴', info.fonts.map((f) => [f.key, f.label])),
      num('size', '글자 크기', 12, 22, 0.5, 'px'), num('line', '줄 간격', 1.2, 2.2, 0.05), num('para', '문단 간격', 0, 1.5, 0.05, 'em'),
      num('width', '본문 폭', 600, 1400, 20, 'px'),
      h('div', { class: 'ds-group' }, '제목'),
      num('h1', '제목 1 크기', 14, 44, 1, 'px'), num('h2', '제목 2 크기', 13, 36, 1, 'px'), num('h3', '제목 3 크기', 12, 30, 1, 'px'),
      sel('hWeight', '제목 굵기', [[500, '보통'], [600, '약간 굵게'], [700, '굵게'], [800, '아주 굵게']]),
      color('hColor', '제목 색 (공통)'),
      color('h1Color', '제목 1 색', 'hColor'), color('h2Color', '제목 2 색', 'hColor'), color('h3Color', '제목 3 색', 'hColor'),
      sel('hRule', '제목 아래 선', [['none', '없음'], ['h1', '제목 1에만'], ['h12', '제목 1·2에']]),
      h('div', { class: 'ds-group' }, '표'),
      color('tableHead', '머리 행 음영'), color('tableHeadText', '머리 행 글자색'), color('tableStripe', '줄무늬(짝수 행)'), color('tableBorder', '테두리 색'),
      sel('tableWidth', '표 너비', [['fit', '내용에 맞춤'], ['full', '문서 폭에 맞춤']]),
      sel('cellPad', '칸 여백', [['tight', '좁게'], ['normal', '보통'], ['wide', '넓게']]),
      h('div', { class: 'ds-group' }, '그 밖'),
      color('quoteColor', '인용 선 색'), color('quoteBg', '인용 배경'),
      sel('doneStyle', '끝낸 할 일', [['strike', '줄 긋기'], ['dim', '흐리게'], ['none', '그대로']]),
      num('codeSize', '코드 글자 크기', 10, 18, 0.5, 'px'));
  };
  let saved = false;
  let resetBtn = null;
  // 아래 단추 글자: 내 스타일이면 '저장된 값으로 되돌리기', 미리 만든 스타일이면 '이 스타일 처음 값으로'
  const footerFix = () => {
    resetBtn ||= [...(dlg?.el.querySelectorAll('.modal-foot button') || [])].find((b) => b.textContent.includes('처음 값') || b.textContent.includes('되돌리기'));
    if (resetBtn) resetBtn.textContent = userOf() ? '저장된 값으로 되돌리기' : '이 스타일 처음 값으로';
  };
  drawCards();
  drawControls();
  const dlg = openDialog({
    title: '문서 스타일',
    width: 'min(1060px, 96vw)',
    body: h('div', { class: 'ds-wrap' },
      h('div', { class: 'hint' }, '스타일을 고른 뒤 아래에서 조금씩 바꿀 수 있습니다. 편집기·문서 보기·PDF/Word/ODT 내보내기에 적용되고, md 파일은 바뀌지 않습니다. 이 PC에만 저장됩니다.'),
      h('div', { class: 'ds-group' }, '내 스타일'), myCards,
      h('div', { class: 'ds-group' }, '미리 만든 스타일'), cards,
      nameBar, status,
      h('div', { class: 'ds-main' }, controls, h('div', { class: 'ds-preview-wrap' }, h('div', { class: 'ds-group' }, '미리 보기'), preview))),
    buttons: [
      { label: '다른 이름으로 저장…', closes: false, onClick: () => { saveAs(); return false; } },
      { label: '이 스타일 처음 값으로', closes: false, onClick: () => { const u = userOf(); cur.custom = u ? copy(u.custom) : {}; drawControls(); apply(); return false; } },
      { label: '취소' },
      { label: '저장', primary: true, onClick: async () => {
        // 내 스타일을 고친 채 저장하면 그 스타일에도 덮어쓴다
        const u = userOf();
        if (u && dirtyUser()) u.custom = copy(cur.custom);
        try {
          const s = await api.settings({ doc_style: cur, ...(u ? { doc_styles_user: users } : {}) });
          S.meta.settings = { ...S.meta.settings, ...s };
          saved = true;
          toast(u ? `문서 스타일을 "${u.name}"(으)로 저장했습니다` : '문서 스타일을 저장했습니다');
        } catch (e) { toast('저장 실패: ' + e.message, { error: true }); return false; }
      } },
    ],
    onClose: () => { if (!saved) applyDocStyle(S.meta.settings.doc_style_values); }, // 취소하면 원래대로
  });
  apply();
}

// ---------- 이동 기록 (이전 / 다음) ----------
// 노트와 화면(오늘·칸반·달력·태그 허브·도움말)을 열 때마다 브라우저 이동 기록에 한 칸씩 쌓는다.
// → 브라우저 뒤로·앞으로, Alt+←/→(맥 ⌘[ / ⌘]), 마우스 옆 버튼, 위쪽 ‹ › 로 이전·다음 노트로 간다 (IDE 의 Go Back/Forward).
// 돌아오면 그때의 스크롤 위치를 되살린다. 앱을 처음 연 곳보다 더 뒤로는 ‹ 와 단축키가 가지 않는다 (앱을 벗어나지 않게)
let navIdx = 0;
let navRestoring = false;
let navScrollTimer = null;
function navMax() { try { return Number(sessionStorage.getItem('nav_max') || 0); } catch { return 0; } }
function setNavMax(n) { try { sessionStorage.setItem('nav_max', String(n)); } catch { /* 이번만 */ } }
function navParse() {
  const h0 = decodeURIComponent(location.hash.slice(1));
  if (!h0) return { v: 'today' };
  if (h0 === '/board') return { v: 'board' };
  if (h0 === '/cal') return { v: 'cal' };
  if (h0 === '/help') return { v: 'help' };
  if (h0.startsWith('/hub/')) return { v: 'hub', tag: h0.slice(5) };
  if (h0 === '/tags' || h0 === '/people' || h0 === '/decisions' || h0 === '/memos') return { v: 'hub', tag: ' ' + h0.slice(1) };
  if (h0 === '/today') return { v: 'today' };
  return { v: 'doc', id: h0 };
}
function navUrl(st) {
  switch (st.v) {
    case 'doc': return '#' + encodeURIComponent(st.id);
    case 'board': return '#/board';
    case 'cal': return '#/cal';
    case 'help': return '#/help';
    case 'hub': return st.tag.startsWith(' ') ? '#/' + st.tag.trim() : '#/hub/' + encodeURIComponent(st.tag);
    default: return location.pathname;
  }
}
const navSame = (a, b) => !!a && !!b && a.v === b.v && (a.id || '') === (b.id || '') && (a.tag || '') === (b.tag || '');
/** 화면을 바꿀 때 부른다: 지금 화면의 스크롤을 기록에 남기고 새 칸을 쌓는다 (같은 화면이면 주소만 맞춤) */
function navGo(st, { replace = false } = {}) {
  if (navRestoring) return;
  const cur = history.state;
  if (replace || navSame(cur, st) || !cur?.v) {
    history.replaceState({ ...st, idx: cur?.idx ?? navIdx }, '', navUrl(st));
    navButtons();
    return;
  }
  navIdx = (cur.idx ?? 0) + 1;
  setNavMax(navIdx);
  history.pushState({ ...st, idx: navIdx }, '', navUrl(st));
  navButtons();
}
async function navShow(st) {
  switch (st.v) {
    case 'doc': await openDoc(st.id); break;
    case 'board': await showBoard(); break;
    case 'cal': await showCal(); break;
    case 'help': await showHelp(); break;
    case 'hub': await showHub(st.tag); break;
    default: await goToday();
  }
}
window.addEventListener('popstate', async (e) => {
  const st = e.state?.v ? e.state : navParse();
  if (e.state?.v) navIdx = e.state.idx ?? navIdx;
  else { navIdx += 1; setNavMax(navIdx); } // 주소창에서 #을 직접 바꾸면 새 칸이 생긴다
  navRestoring = true;
  try { await navShow(st); } finally { navRestoring = false; }
  if (!e.state?.v) history.replaceState({ ...st, idx: navIdx }, '', navUrl(st)); // 주소창에서 #을 직접 바꾼 경우
  if (e.state?.scroll) navRestoreScroll(e.state.scroll);
  navButtons();
});
/** 화면을 떠나기 직전에 지금 기록 칸에 스크롤 위치를 적는다 */
function navSaveScroll() {
  if (navRestoring || !history.state?.v) return;
  clearTimeout(navScrollTimer);
  history.replaceState({ ...history.state, scroll: $('doc').scrollTop }, '', location.href);
}
// 스크롤할 때도 적어 둔다 (창을 닫거나 새로고침해도 남도록)
$('doc').addEventListener('scroll', () => {
  if (navRestoring) return;
  clearTimeout(navScrollTimer);
  navScrollTimer = setTimeout(() => {
    if (history.state?.v) history.replaceState({ ...history.state, scroll: $('doc').scrollTop }, '', location.href);
  }, 200);
}, { passive: true });
// 문서가 다 그려지기 전에는 스크롤이 0으로 잘리므로, 원하는 위치에 닿을 때까지 잠깐 다시 시도 (최대 약 1초)
function navRestoreScroll(y) {
  const d = $('doc');
  let n = 0;
  const go = () => {
    d.scrollTop = y;
    if (Math.abs(d.scrollTop - y) > 2 && d.scrollHeight - d.clientHeight < y && n++ < 20) setTimeout(go, 50);
  };
  setTimeout(go, 30);
}
function navButtons() {
  $('btn-back').disabled = navIdx <= 0;
  $('btn-fwd').disabled = navIdx >= navMax();
}
function navBack() { if (navIdx > 0) history.back(); }
function navForward() { if (navIdx < navMax()) history.forward(); }
$('btn-back').addEventListener('click', navBack);
$('btn-fwd').addEventListener('click', navForward);

// ---------- 빠른 문서 전환 (Ctrl+P) ----------
// 빈 칸이면 최근 연 문서, 글자를 치면 제목(초성 가능)으로 찾기. '#'으로 시작하면 태그 허브, '>'로 시작하면 화면(오늘·칸반·달력…)
const RECENT_KEY = 'recent_docs';
const RECENT_MAX = 20;
function recentDocs() { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch { return []; } }
function rememberRecent(d) {
  if (!d?.id) return;
  const list = [{ id: d.id, title: d.title || '' }, ...recentDocs().filter((x) => x.id !== d.id)].slice(0, RECENT_MAX);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* 기억 못 해도 동작에는 지장 없음 */ }
}
const QS_VIEWS = [
  { label: '오늘', fn: () => goToday() }, { label: '칸반', fn: () => showBoard() }, { label: '달력', fn: () => showCal() },
  { label: '도움말', fn: () => showHelp() }, { label: '할 일 모아보기', fn: () => { showToday(); revealList(); S.filter.folder = 'todo'; loadList(); } },
  { label: 'inbox', fn: () => { showToday(); revealList(); S.filter.folder = 'inbox'; loadList(); } },
  { label: '연결 전체 보기 (지금 문서)', fn: () => (S.doc ? relationsDialog() : toast('문서를 먼저 여세요')) },
  { label: '참조 노트까지 태그 넣기 (지금 문서)', fn: () => (S.doc ? refTagsDialog() : toast('문서를 먼저 여세요')) },
  { label: '나란히 보기: 좌우 바꾸기', fn: () => (rpane.doc() ? rpane.swap() : toast('오른쪽에 띄운 노트가 없습니다')) },
  { label: '나란히 보기: 오른쪽 칸 닫기', fn: () => rpane.close() },
  { label: '바구니 보기', fn: () => basketDialog() }, { label: '바구니에 담기/빼기 (지금 문서)', fn: () => (S.doc ? toggleBasket() : toast('문서를 먼저 여세요')) },
  { label: '노트 목록 숨기기/보이기', fn: toggleList },
  { label: '새 문서', fn: () => newDoc() }, { label: '빠른 메모', fn: () => quickMemoDialog() }, { label: '설정', fn: () => settingsDialog() },
];
let qsOpen = false;
async function quickSwitcher() {
  if (qsOpen || document.querySelector('.modal')) return;
  qsOpen = true;
  let docs = [];
  let scores = {};
  try {
    const [l, ov] = await Promise.all([api.list({ folder: 'all', sort: 'updated' }), api.viewsOverview().catch(() => ({ scores: {} }))]);
    docs = l.items;
    scores = ov.scores || {};
  } catch { /* 목록을 못 받으면 최근 문서만 */ }
  const byId = new Map(docs.map((d) => [d.id, d]));
  // 순서: 자주 + 최근 (본 횟수를 날이 지날수록 덜 치는 점수) + 이 브라우저에서 최근 연 순서를 조금 더함
  const local = recentDocs().map((x) => x.id);
  const frecency = (id) => (scores[id] || 0) + (local.includes(id) ? (RECENT_MAX - local.indexOf(id)) * 0.02 : 0);
  const recentIds = [...new Set([...local, ...Object.keys(scores)])].filter((id) => byId.has(id) && id !== S.doc?.id && frecency(id) > 0)
    .sort((a, b) => frecency(b) - frecency(a)).slice(0, 12);
  const recentRank = new Map(recentIds.map((id, i) => [id, i]));
  const docItem = (d, why = '') => ({ kind: 'doc', id: d.id, html: escapeHtml(d.title || '(제목 없음)') + (d.status ? ` <span class="qs-st">${escapeHtml(d.status)}</span>` : ''),
    sub: [why, ...(d.tags || []).slice(0, 3).map((t) => '#' + t), shortTime(d.updated)].filter(Boolean).join(' · ') });
  openPicker({
    className: 'qs',
    placeholder: '문서 제목으로 이동 (초성 가능) · #태그 · @사람 · > 화면',
    hint: `↑↓ 고르기 · Enter 열기 · ${K('Mod+Enter')} 오른쪽에 열기 · Esc 닫기`,
    emptyText: '찾는 문서가 없습니다',
    load: async (q) => {
      q = q.trim();
      if (q.startsWith('>')) {
        const k = q.slice(1).trim();
        return QS_VIEWS.filter((v) => koMatch(v.label, k)).map((v) => ({ kind: 'view', label: v.label, sub: '화면', fn: v.fn }));
      }
      if (q.startsWith('@')) {
        const k = q.slice(1).trim();
        return (S.meta.people || []).filter((p) => koMatch(p.name, k)).slice(0, 30).map((p) => ({ kind: 'tag', tag: '@' + p.name, label: '@' + p.name, sub: `사람 · 문서 ${p.count}개` }));
      }
      if (q.startsWith('#')) {
        const k = q.slice(1).trim();
        return S.meta.tags.filter((t) => koMatch(t.tag, k)).slice(0, 30).map((t) => ({ kind: 'tag', tag: t.tag, label: '#' + t.tag, sub: `태그 허브 · 문서 ${t.count}개` }));
      }
      if (!q) {
        const rec = recentIds.map((id) => docItem(byId.get(id), (scores[id] || 0) >= 1.5 ? '자주' : '최근'));
        const more = docs.filter((d) => !recentRank.has(d.id) && d.id !== S.doc?.id).slice(0, Math.max(0, 12 - rec.length)).map((d) => docItem(d));
        return [...rec, ...more];
      }
      const ql = q.toLowerCase();
      const score = (d) => {
        const t = (d.title || '').toLowerCase();
        const s = t.startsWith(ql) ? 0 : t.includes(ql) ? 1 : 2;
        return s * 1000 + (recentRank.has(d.id) ? recentRank.get(d.id) : 500);
      };
      const hits = docs.filter((d) => koMatch(d.title || '', q) || (d.tags || []).some((t) => t.toLowerCase() === ql))
        .sort((a, b) => score(a) - score(b)).slice(0, 30).map((d) => docItem(d, recentRank.has(d.id) ? '최근' : ''));
      const views = QS_VIEWS.filter((v) => koMatch(v.label, q)).map((v) => ({ kind: 'view', label: v.label, sub: '화면', fn: v.fn }));
      return [...hits, ...views];
    },
    onPick: (it, _q, right) => {
      qsOpen = false;
      if (it.kind === 'doc') { if (right) rpane.show(it.id); else openDoc(it.id); }
      else if (it.kind === 'tag') showHub(it.tag);
      else it.fn?.();
    },
    onClose: () => { qsOpen = false; },
  });
}

// ---------- 태그 허브 ----------
// 태그(프로젝트·거래처) 하나에 대한 모든 것: 숫자 요약, 진행·예정 문서, 남은 할 일(바로 체크), 일지 언급,
// 최근 끝낸 할 일, 완료 문서, 함께 쓰인 태그. 사이드바 태그 옆 ⌂, 문서의 태그 칩, 칸반 카드 태그에서 연다
let hubSeq = 0;
let hubDoneAll = false;

async function showHub(tag) {
  if (!(await flush())) return;
  navSaveScroll();
  leaveBoard();
  leaveCal();
  leaveHelp();
  clearTimeout(S.timer);
  S.doc = null;
  hideTrashView();
  navGo({ v: 'hub', tag });
  document.title = (tag === ' tags' ? '태그 목록' : tag === ' people' ? '사람 목록' : tag === ' decisions' ? '결정·질문' : tag === ' memos' ? '노트 메모' : tag.startsWith('@') ? tag : '#' + tag) + ' — 기록';
  $('btn-dec').classList.toggle('on', tag === ' decisions');
  $('btn-memos').classList.toggle('on', tag === ' memos');
  if (S.hub !== tag) hubDoneAll = false;
  S.hub = tag;
  document.body.classList.add('hub-mode');
  document.body.classList.toggle('board-mode', !isIndexView()); // 태그·사람 목록은 가운데 문서 목록을 그대로 둠 (체크하면 바로 걸러짐)
  $('btn-today').classList.remove('on');
  $('empty').hidden = true;
  $('doc-inner').hidden = true;
  $('backlinks').hidden = true;
  $('hub').hidden = false;
  markActiveItem();
  renderTags();
  renderPeople();
  renderHub();
}
function leaveHub() {
  if (!S.hub) return;
  S.hub = '';
  $('btn-dec').classList.remove('on');
  $('btn-memos').classList.remove('on');
  document.body.classList.remove('hub-mode');
  if (!S.board && !S.cal && !S.help) document.body.classList.remove('board-mode');
  $('hub').hidden = true;
  renderTags();
  renderPeople();
}

async function renderHub() {
  const my = ++hubSeq;
  const tag = S.hub;
  if (isIndexView()) { renderIndex(tag.trim()); return; }
  if (tag === ' decisions') { renderDecisions(my); return; }
  if (tag === ' memos') { renderMemos(my); return; }
  $('hub').dataset.idx = '';
  let r;
  const person = tag.startsWith('@'); // '@이름' 이면 사람 모아보기 (같은 화면을 씀)
  const pname = person ? tag.slice(1) : '';
  const cardP = person ? api.personCard(pname).catch(() => ({ card: null })) : null;
  let card = null;
  // 결정·질문 상자: 사람이면 @이름이 든 상자, 태그면 그 태그 문서의 상자
  const decP = api.callouts(person ? { q: '@' + pname } : { tags: [tag] }).catch(() => ({ items: [] }));
  let dec = { items: [] };
  try { r = person ? await api.personHub(pname) : await api.tagHub(tag); if (cardP) card = (await cardP).card; dec = await decP; } catch (e) { toast((person ? '사람 모아보기' : '태그 허브') + '를 불러오지 못했습니다: ' + e.message, { error: true }); return; }
  if (my !== hubSeq || S.hub !== tag) return;
  const box = $('hub');
  const sc = box.scrollTop;
  box.innerHTML = '';
  const today = nowStrings().today;
  const hubWait = r.todos.filter((t) => t.wait).sort((a, b) => a.wait.localeCompare(b.wait));
  const hubOpen = r.todos.filter((t) => !t.wait);
  const stat = (n, label, cls = '') => h('div', { class: 'hub-stat ' + cls }, h('b', {}, n), h('span', {}, label));
  const sec = (title, n, ...rows) => h('section', { class: 'hub-sec' }, h('div', { class: 'hub-head' }, title, n == null ? null : h('span', { class: 'cnt' }, n)), ...rows);
  const docRow = (d) => {
    const idle = d.status === '진행' ? Math.floor((Date.now() - new Date(d.updated)) / 86400000) : 0;
    return h('a', { class: 'hub-doc', href: '#' + encodeURIComponent(d.id), onclick: (e) => { e.preventDefault(); openDoc(d.id); } },
      d.important ? h('span', { class: 'todo-star' }, '★') : null,
      h('span', { class: 'hub-doc-t' }, d.title || '(제목 없음)'),
      d.todo_total ? h('span', { class: 'bc-todo' + (d.todo_open ? '' : ' all-done') }, `☑ ${d.todo_total - d.todo_open}/${d.todo_total}`) : null,
      d.next_due ? h('span', { class: 'due-chip due-' + dueState(d.next_due) }, `📅 ${dueLabel(d.next_due)}`) : null,
      idle > 14 ? h('span', { class: 'bc-idle' }, `${idle}일째 그대로`) : null,
      statusBadge(d.status), h('span', { class: 'hub-time' }, shortTime(d.updated)));
  };
  const active = r.docs.filter((d) => d.status === '진행' || d.status === '예정')
    .sort((a, b) => (a.status === '진행' ? 0 : 1) - (b.status === '진행' ? 0 : 1) || (b.important - a.important) || (a.next_due || '9999').localeCompare(b.next_due || '9999'));
  const others = r.docs.filter((d) => !active.includes(d));
  const DONE_MAX = 8;
  const othersShown = hubDoneAll ? others : others.slice(0, DONE_MAX);
  const newWithTag = async () => {
    if (!(await flush())) return;
    try {
      const d = await api.create('빈문서', '');
      const saved = await api.save(d.id, person ? { body: `@${pname} ` } : { tags: [tag] });
      S.doc = null;
      showDoc(person ? { ...d, ...saved, body: `@${pname} ` } : { ...d, ...saved, tags: [tag] });
      navGo({ v: 'doc', id: d.id });
      $('title').focus();
      loadMeta();
      loadList();
    } catch (e) { toast('만들기 실패: ' + e.message, { error: true }); }
  };
  // 목록·칸반·달력으로: 태그는 태그 조건으로, 사람은 검색어 '@이름'으로 맞춘다
  const withFilter = (fn) => () => {
    if (person) { S.filter.tags = []; S.filter.q = '@' + pname; $('q').value = S.filter.q; } else S.filter.tags = [tag];
    S.filter.statuses = []; renderTags(); renderStatuses(); fn();
  };
  box.append(
    h('div', { class: 'hub-top' },
      h('h1', {}, h('span', { class: 'hub-hash' }, person ? '@' : '#'), person ? pname : tag),
      h('div', { class: 'hub-actions' },
        h('button', { class: 'outline', title: person ? `검색어를 @${pname}로 맞추고 문서 목록 보기` : '사이드바 태그 조건을 이 태그로 맞추고 문서 목록 보기', onclick: withFilter(() => { revealList(); S.filter.folder = 'all'; showToday(); loadList(); }) }, '목록'),
        h('button', { class: 'outline', title: person ? '이 사람이 나온 문서만 칸반으로' : '이 태그 문서만 칸반으로', onclick: withFilter(showBoard) }, '칸반'),
        h('button', { class: 'outline', title: person ? '이 사람이 나온 기록만 달력으로' : '이 태그 기록만 달력으로', onclick: withFilter(showCal) }, '달력'),
        h('button', { class: 'primary', onclick: newWithTag }, person ? `+ @${pname} 새 문서` : `+ #${tag} 새 문서`))),
    person ? personCardBox(pname, card) : null,
    h('div', { class: 'hub-stats' },
      stat(r.docs.length, '문서'), stat(r.counts['진행'], '진행', 'st-doing'), stat(r.counts['예정'], '예정', 'st-todo'),
      stat(r.counts['완료'], '완료', 'st-done'), stat(r.todos.length, '남은 할 일'),
      r.overdue ? stat(r.overdue, '마감 지남', 'overdue') : null),
    h('div', { class: 'hub-grid' },
      h('div', { class: 'hub-col' },
        sec('진행 · 예정 문서', active.length, ...(active.length ? active.map(docRow) : [h('div', { class: 'hint pad' }, '진행·예정 상태인 문서가 없습니다')])),
        // 기다리는 것(⌛): 사람 모아보기면 '이 사람에게서 받을 것', 오래 기다린 순
        hubWait.length ? sec('⌛ 기다리는 것', hubWait.length, ...hubWait.map((t) => todoRow({ id: t.id, title: t.title }, t, { sub: t.title || '(제목 없음)', after: () => setTimeout(renderHub, 400) }))) : null,
        sec('남은 할 일', hubOpen.length, ...(hubOpen.length
          ? hubOpen.map((t) => todoRow({ id: t.id, title: t.title }, t, { sub: t.title || '(제목 없음)', after: () => setTimeout(renderHub, 400) }))
          : [h('div', { class: 'hint pad' }, '남은 할 일이 없습니다')])),
        others.length ? sec('그 밖의 문서 (완료·상태 없음)', others.length, ...othersShown.map(docRow),
          others.length > DONE_MAX && !hubDoneAll ? h('button', { class: 'link-btn hub-more', onclick: () => { hubDoneAll = true; renderHub(); } }, `모두 보기 (${others.length - DONE_MAX}개 더)`) : null) : null),
      h('div', { class: 'hub-col' },
        decisionHubSec(dec.items, sec),
        sec(person ? '언급 (최근 90일, 문서별)' : '일지 언급 (최근 90일)', r.mentions.length, ...(r.mentions.length ? r.mentions.map((m) => h('div', { class: 'hub-mention' },
          h('a', { href: '#', class: 'hub-m-date', onclick: (e) => { e.preventDefault(); openDoc(m.id); } }, `${m.date.slice(5).replace('-', '/')} (${'일월화수목금토'[new Date(m.date).getDay()]})`),
          person ? h('span', { class: 'todo-sec' }, m.title || '') : null,
          h('ul', {}, ...m.lines.map((ln) => h('li', {}, hubHighlight(ln, person ? '@' + pname : tag))))))
          : [h('div', { class: 'hint pad' }, person ? `최근 90일 동안 @${pname}이(가) 나온 줄이 없습니다 (할 일 줄은 위 "남은 할 일"에)` : `일지에 "${tag}"가 나온 줄이 없습니다. 빠른 메모에 태그 이름을 함께 쓰면 여기에 모입니다`)])),
        sec('최근 끝낸 할 일 (30일)', r.done.length, ...(r.done.length ? r.done.map((t) => h('div', { class: 'todo-row done-row' },
          h('span', { class: 'cd-check' }, '✅'),
          h('a', { class: 'todo-text', href: '#', onclick: (e) => { e.preventDefault(); openTodo(t.id, t); } }, t.plain, h('span', { class: 'todo-sec' }, t.title || '')),
          h('span', { class: 'done-chip' }, t.done === today ? '오늘' : t.done.slice(5).replace('-', '/'))))
          : [h('div', { class: 'hint pad' }, '최근 30일 동안 끝낸 할 일이 없습니다')])),
        r.related.length ? sec(person ? '함께 나온 사람 · 태그' : '함께 쓰인 태그', null, h('div', { class: 'hub-related' },
          ...r.related.map((x) => h('button', { class: 'gcal-chip on', title: `${x.tag} 모아보기`, onclick: () => showHub(x.tag) }, x.tag.startsWith('@') ? x.tag : `#${x.tag}`, h('span', { class: 'cnt' }, x.count))))) : null)));
  box.scrollTop = sc;
}
function hubHighlight(text, tag) {
  const i = text.toLowerCase().indexOf(tag.toLowerCase());
  if (i < 0) return text;
  const f = document.createDocumentFragment();
  f.append(text.slice(0, i), h('mark', { class: 'hl' }, text.slice(i, i + tag.length)), text.slice(i + tag.length));
  return f;
}

// ---------- 태그 목록 · 사람 목록 (사이드바 [모두 보기]) ----------
// 허브 칸(#hub)을 같이 쓴다. 찾기·정렬·📌 고정, 태그는 체크로 목록 필터, 이름을 누르면 허브(모아보기)
const isIndexView = () => typeof S.hub === 'string' && S.hub.startsWith(' ') && ![' decisions', ' memos'].includes(S.hub); // 결정·질문, 노트 메모는 넓은 화면
const IDX = { q: '', sort: 'count', show: '' };
try { IDX.sort = localStorage.getItem('idx-sort') || 'count'; } catch { /* 기본 */ }
function lastLabel(d) {
  if (!d) return '';
  return d.slice(0, 4) === String(new Date().getFullYear()) ? d.slice(5, 10) : d.slice(2, 7).replace('-', '.');
}
// ---------- 결정·질문 모아보기 ----------
// 문서 안의 `> [!decision]`·`> [!question]`·`> [!answered]` 상자를 모아 본다 (/결정 · /질문으로 넣음).
// 사이드바의 검색·태그·상태·기간 조건이 그대로 걸린다. 미해결 질문은 오래된 것부터, 결정은 최근 것부터
const DEC_LABEL = { decision: '결정', question: '질문', answered: '답 받음' };
const plainMd = (t) => (t || '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(\*\*|__|~~|`)/g, '');
function decisionRow(x, { doc = true, lines = 4 } = {}) {
  const today = nowStrings().today;
  const age = x.kind === 'question' && x.date ? Math.round((new Date(today) - new Date(x.date)) / 86400000) : 0;
  const text = plainMd(x.text).split('\n').filter((l) => l.trim());
  return h('div', { class: 'dec-row dec-' + x.kind },
    h('div', { class: 'dec-top' },
      h('span', { class: 'dec-kind' }, DEC_LABEL[x.kind] || x.kind),
      x.date ? h('span', { class: 'dec-date' + (age >= 14 ? ' stale' : ''), title: age ? `${age}일 전` : '' }, x.date.slice(5).replace('-', '/') + (age >= 14 ? ` · ${age}일째` : '')) : null,
      x.title ? h('b', { class: 'dec-title' }, plainMd(x.title)) : null,
      doc ? h('a', { class: 'dec-doc', href: '#' + encodeURIComponent(x.id), title: '이 문서 열기', onclick: (e) => { e.preventDefault(); openDoc(x.id); } }, x.doc_title || '(제목 없음)') : null),
    text.length ? h('div', { class: 'dec-text' }, text.slice(0, lines).join('\n') + (text.length > lines ? ' …' : '')) : null);
}
/** 태그 허브·사람 모아보기의 결정·질문 칸 (미해결 질문 모두 + 최근 결정 5개) */
function decisionHubSec(items, sec) {
  if (!items.length) return null;
  const qs = items.filter((x) => x.kind === 'question').sort((a, b) => a.date.localeCompare(b.date));
  const ds = items.filter((x) => x.kind === 'decision').slice(0, 5);
  return sec('결정 · 질문', `질문 ${qs.length} · 결정 ${items.filter((x) => x.kind === 'decision').length}`,
    ...qs.map((x) => decisionRow(x, { lines: 2 })), ...ds.map((x) => decisionRow(x, { lines: 2 })),
    h('button', { class: 'link-btn hub-more', onclick: () => showHub(' decisions') }, '결정·질문 모아보기 →'));
}
async function renderDecisions(my) {
  const f = S.filter;
  const [dfrom, dto] = dateRange(f);
  let r;
  try { r = await api.callouts({ q: f.q, tags: f.tags, tag_mode: f.tag_mode, statuses: f.statuses, date_from: dfrom, date_to: dto }); }
  catch (e) { toast('결정·질문을 불러오지 못했습니다: ' + e.message, { error: true }); return; }
  if (my !== hubSeq || S.hub !== ' decisions') return;
  const box = $('hub');
  const sc = box.scrollTop;
  box.dataset.idx = '';
  box.innerHTML = '';
  const qs = r.items.filter((x) => x.kind === 'question').sort((a, b) => a.date.localeCompare(b.date));
  const ds = r.items.filter((x) => x.kind === 'decision');
  const as = r.items.filter((x) => x.kind === 'answered');
  const sec = (title, n, ...rows) => h('section', { class: 'hub-sec' }, h('div', { class: 'hub-head' }, title, h('span', { class: 'cnt' }, n)), ...rows);
  const cond = [f.q ? `검색 "${f.q}"` : '', f.tags.length ? f.tags.map((t) => '#' + t).join(f.tag_mode === 'or' ? ' 또는 ' : ' ') : '',
    f.statuses?.length ? '상태 ' + f.statuses.join('·') : '', dfrom || dto ? `기간 ${dfrom || '…'}~${dto || '…'}` : ''].filter(Boolean).join(' · ');
  const empty = (t) => h('div', { class: 'hint pad' }, t);
  box.append(
    h('div', { class: 'hub-top' }, h('h1', {}, '결정 · 질문'), h('span', { class: 'muted' }, cond ? `조건: ${cond}` : '모든 문서 (사이드바 검색·태그·상태·기간으로 거름)')),
    h('div', { class: 'hub-grid' },
      h('div', { class: 'hub-col' },
        sec('미해결 질문 (오래된 순)', qs.length, ...(qs.length ? qs.map((x) => decisionRow(x)) : [empty('아직 답을 못 받은 질문이 없습니다. 문서에서 /질문 으로 상자를 넣으면 여기에 모입니다')])),
        as.length ? sec('답 받은 질문 (최근 순)', as.length, ...as.slice(0, 20).map((x) => decisionRow(x, { lines: 2 }))) : null),
      h('div', { class: 'hub-col' },
        sec('결정 (최근 순)', ds.length, ...(ds.length ? ds.map((x) => decisionRow(x)) : [empty('문서에서 /결정 으로 상자를 넣으면 "언제 무엇을 왜 정했나"가 여기에 모입니다')])))),
    h('div', { class: 'hint td-hint' }, '질문에 답을 받으면 그 상자를 눌러 위쪽 막대의 상자 종류를 "답 받음"으로 바꾸세요. 날짜는 상자 제목 앞의 날짜(/결정·/질문이 오늘 날짜를 넣음), 없으면 문서 만든 날입니다.'));
  box.scrollTop = sc;
}

// ---------- 노트 메모 모아보기 ----------
// 모든 노트의 해결 안 된 메모를 노트별로 (최근에 쓴 것부터). 메모를 누르면 그 노트의 그 자리로.
// 사이드바의 검색·태그·상태·기간 조건이 그대로 걸린다
let memosDone = false;
async function memoAction(id, run) {
  if (S.doc?.id === id && !(await flush())) return null;
  let r;
  try { r = await run(); } catch (e) { toast(e.message, { error: true }); if (S.doc?.id === id) await reloadOpenDoc(); loadList(); return null; }
  if (S.doc && (S.doc.id === id || S.doc.id === r.todo_id)) await reloadOpenDoc();
  loadList();
  return r;
}
async function setMemoDone(id, mid, done) {
  const r = await memoAction(id, () => api.memoDone(id, mid, done));
  if (r) toast(done ? '해결로 접었습니다' : '메모를 다시 열었습니다', { action: { label: '되돌리기', fn: () => setMemoDone(id, mid, !done) } });
}
async function memoToTodo(id, mid) {
  const r = await memoAction(id, () => api.memoTodo(id, mid));
  if (!r) return;
  toast(`${r.daily ? '오늘 일지' : '이 노트'}의 할 일로 옮겼습니다${r.due ? ` (마감 ${dueLabel(r.due)})` : ''}. 메모는 해결로 접었습니다`, { action: { label: '되돌리기', fn: async () => {
    if (S.doc?.id === r.todo_id && !(await flush())) return;
    if (await memoAction(id, () => api.memoTodoUndo(id, mid, r))) toast('할 일을 빼고 메모를 다시 열었습니다');
  } } });
}
async function openMemo(id, mid) {
  await openDoc(id);
  if (S.doc?.id === id) memo.show(mid);
}
async function renderMemos(my) {
  const f = S.filter;
  const [dfrom, dto] = dateRange(f);
  let r;
  try { r = await api.noteMemos({ q: f.q, tags: f.tags, tag_mode: f.tag_mode, statuses: f.statuses, date_from: dfrom, date_to: dto, done: memosDone }); }
  catch (e) { toast('메모를 불러오지 못했습니다: ' + e.message, { error: true }); return; }
  if (my !== hubSeq || S.hub !== ' memos') return;
  const box = $('hub'), sc = box.scrollTop;
  box.dataset.idx = '';
  const cond = [f.q ? `검색 "${f.q}"` : '', f.tags.length ? f.tags.map((t) => '#' + t).join(f.tag_mode === 'or' ? ' 또는 ' : ' ') : '',
    f.statuses?.length ? '상태 ' + f.statuses.join('·') : '', dfrom || dto ? `기간 ${dfrom || '…'}~${dto || '…'}` : ''].filter(Boolean).join(' · ');
  const act = (label, title, fn) => h('button', { class: 'link-btn', title, onclick: (e) => { e.stopPropagation(); e.currentTarget.disabled = true; fn(); } }, label);
  const row = (g, m) => {
    const open = () => openMemo(g.id, m.id);
    const el = h('div', { class: 'nm-row', role: 'link', tabindex: '0', title: '노트에서 이 메모 열기' },
      h('div', { class: 'memo-when' }, m.id[0] === 'n' ? '노트 전체 · ' : '', m.at || '날짜 없음', m.done ? ` · 해결 ${m.done === '해결' ? '' : m.done}` : ''),
      m.quote ? h('div', { class: 'memo-quote' + (m.lost ? ' lost' : '') }, m.quote) : null,
      h('div', { class: 'memo-text' }, m.text),
      ...m.replies.map((x) => h('div', { class: 'memo-reply' }, h('div', { class: 'memo-when' }, x.at || '날짜 없음'), h('div', { class: 'memo-text' }, x.text))),
      h('div', { class: 'nm-acts' }, m.done ? act('다시 열기', '해결 안 된 메모로 되돌리기', () => setMemoDone(g.id, m.id, false))
        : [act('해결', '다 본 메모로 접기', () => setMemoDone(g.id, m.id, true)),
          act('할 일로', g.folder === 'notes' ? '이 노트의 할 일로 옮기고 메모는 해결로 접기' : '오늘 일지의 할 일로 옮기고 메모는 해결로 접기', () => memoToTodo(g.id, m.id))]));
    el.addEventListener('click', () => { if (!String(window.getSelection())) open(); });
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === el) { e.preventDefault(); open(); } });
    return el;
  };
  const tab = (done, label) => h('button', { class: done === memosDone ? 'on' : '', 'aria-pressed': String(done === memosDone), onclick: () => { memosDone = done; renderHub(); } }, label);
  box.replaceChildren(
    h('div', { class: 'hub-top' }, h('h1', {}, '노트 메모', h('span', { class: 'cnt' }, r.count)), h('span', { class: 'muted' }, cond ? `조건: ${cond}` : '모든 노트 (사이드바 검색·태그·상태·기간으로 거름)'),
      h('div', { class: 'seg nm-tabs', role: 'group', 'aria-label': '해결 여부' }, tab(false, '해결 안 됨'), tab(true, '해결함'))),
    r.groups.length ? h('div', { class: 'nm-list' }, ...r.groups.map((g) => h('section', { class: 'hub-sec' },
      h('div', { class: 'hub-head' }, h('a', { href: '#' + encodeURIComponent(g.id), class: 'nm-doc', onclick: (e) => { e.preventDefault(); openDoc(g.id); } }, g.title || '(제목 없음)'),
        statusBadge(g.status), g.folder === 'ai_outputs' ? h('span', { class: 'ai-mark' }, 'AI') : null, h('span', { class: 'cnt' }, g.memos.length)),
      ...g.memos.map((m) => row(g, m)))))
      : h('div', { class: 'hint pad' }, cond ? '조건에 맞는 메모가 없습니다' : memosDone ? '해결한 메모가 없습니다' : `해결 안 된 메모가 없습니다. 노트에서 글자를 고르고 ${K('Alt+M')} 을 누르면 그 문장에 메모를 답니다`));
  box.scrollTop = sc;
}

async function renderIndex(kind) {
  const box = $('hub');
  if (box.dataset.idx !== kind) {
    box.dataset.idx = kind;
    box.innerHTML = '';
    const search = h('input', { type: 'search', id: 'idx-q', placeholder: kind === 'tags' ? '태그 찾기 (초성도 됨)' : '이름 찾기 (초성도 됨)', autocomplete: 'off', value: IDX.q });
    search.addEventListener('input', () => { IDX.q = search.value; paintIndex(kind); });
    const show = kind === 'people' ? h('select', { 'aria-label': '보기', title: '사람 카드(주소록) 있는 사람만 / 없는 사람만' },
      h('option', { value: '' }, '모든 사람'), h('option', { value: 'card' }, '카드 있는 사람'), h('option', { value: 'nocard' }, '카드 없는 사람')) : null;
    if (show) { show.value = IDX.show; show.addEventListener('change', () => { IDX.show = show.value; paintIndex(kind); }); }
    const sort = h('select', { 'aria-label': '정렬' },
      h('option', { value: 'count' }, '많이 쓴 순'), h('option', { value: 'recent' }, '최근 쓴 순'), h('option', { value: 'name' }, '이름순'));
    sort.value = IDX.sort;
    sort.addEventListener('change', () => { IDX.sort = sort.value; try { localStorage.setItem('idx-sort', sort.value); } catch { /* 이번만 */ } paintIndex(kind); });
    const sw = (k, label) => h('button', { class: k === kind ? 'primary small' : 'outline', onclick: () => { if (k !== kind) showHub(' ' + k); } }, label);
    box.append(h('div', { class: 'hub-top idx-top' },
      h('h1', {}, kind === 'tags' ? '태그 목록' : '사람 목록', h('span', { class: 'cnt', id: 'idx-cnt' })),
      h('div', { class: 'hub-actions' }, sw('tags', '태그'), sw('people', '사람'))),
    h('div', { class: 'idx-bar' }, search, show, sort,
      kind === 'tags' ? h('button', { class: 'outline', onclick: tagMergeDialog, title: '비슷한 태그를 하나로 합치기' }, '태그 병합…') : null,
      kind === 'people' ? h('button', { class: 'outline', onclick: () => personCardDialog('', null), title: '회사·직함·연락처·설명을 적는 사람 카드 (records/people/)' }, '+ 사람 카드') : null,
      kind === 'people' ? h('button', { class: 'outline', onclick: contactsImportDialog, title: '구글 주소록·Outlook 에서 내보낸 vCard(.vcf)·CSV 로 사람 카드 만들기' }, '주소록 가져오기…') : null,
      h('span', { class: 'hint' }, kind === 'tags' ? '📌 고정은 사이드바에 늘 보임 (이 PC) · 체크하면 가운데 목록이 바로 걸러짐 · 이름을 누르면 허브' : '📌 고정은 사이드바에 늘 보임 (이 PC) · 체크하면 가운데 목록이 그 사람이 나온 문서로 (한 명씩) · 이름을 누르면 모아보기')),
    h('div', { id: 'idx-body' }));
    if (kind === 'people') { try { S.meta.people = (await api.people()).items; renderPeople(); } catch { /* 가진 목록으로 */ } }
    if (S.hub !== ' ' + kind) return;
  }
  paintIndex(kind);
}
function paintIndex(kind) {
  const body = $('idx-body');
  if (!body) return;
  const tags = kind === 'tags';
  const all = (tags ? S.meta.tags : S.meta.people || []).map((x) => ({ name: tags ? x.tag : x.name, count: x.count, last: x.last || '', card: x.card || null }))
    .filter((x) => !IDX.show || tags || (IDX.show === 'card') === !!x.card);
  const q = IDX.q.trim().replace(/^[@#]/, '');
  const pins = pinsOf(kind);
  const cmp = { count: (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ko'),
    recent: (a, b) => b.last.localeCompare(a.last) || b.count - a.count,
    name: (a, b) => a.name.localeCompare(b.name, 'ko') }[IDX.sort] || (() => 0);
  const hay = (x) => [x.name, ...(x.card ? [x.card.company, x.card.dept, x.card.position, ...x.card.aliases] : [])].filter(Boolean);
  const list = all.filter((x) => !q || hay(x).some((v) => koMatch(v, q))).sort(cmp);
  $('idx-cnt').textContent = q ?`${list.length} / ${all.length}${tags ? '개' : '명'}` : `${all.length}${tags ? '개' : '명'}`;
  const row = (x) => {
    const on = tags ? S.filter.tags.includes(x.name) : personQ() === x.name;
    const pinned = pins.includes(x.name);
    const pin = h('button', { class: 'idx-pin' + (pinned ? ' on' : ''), title: pinned ? '고정 풀기' : '사이드바에 고정', 'aria-pressed': String(pinned), onclick: () => togglePin(kind, x.name) }, '📌');
    const cb = h('input', { type: 'checkbox', checked: on, title: tags ? '목록 필터에 넣기·빼기' : '목록을 이 사람이 나온 문서로 거르기 (한 명씩)', 'aria-label': `${x.name} 필터` });
    cb.addEventListener('change', () => {
      if (!tags) { setPersonFilter(cb.checked ? x.name : ''); return; }
      S.filter.tags = cb.checked ? [...S.filter.tags, x.name] : S.filter.tags.filter((t) => t !== x.name);
      renderTags(); loadList();
    });
    return h('div', { class: 'idx-row' + (on ? ' on' : '') }, pin, cb,
      h('button', { class: 'idx-name ellipsis', title: tags ? `${x.name} 허브` : `@${x.name} 모아보기${x.card ? '\n' + cardLine(x.card) : ''}`, onclick: () => showHub(tags ? x.name : '@' + x.name) },
        tags ? x.name : '@' + x.name, x.card ? h('span', { class: 'idx-sub' }, cardLine(x.card)) : null),
      h('span', { class: 'cnt' }, x.count),
      h('span', { class: 'idx-last', title: x.last ? `마지막으로 쓴 문서 수정일 ${x.last.slice(0, 10)}` : '' }, lastLabel(x.last)));
  };
  body.innerHTML = '';
  if (!all.length) { body.append(h('div', { class: 'hint pad' }, tags ? '아직 태그가 없습니다' : '문서에 @이름으로 나온 사람이 없습니다')); return; }
  if (!list.length) { body.append(h('div', { class: 'hint pad' }, '일치하는 것이 없습니다')); return; }
  const pinned = list.filter((x) => pins.includes(x.name));
  const rest = list.filter((x) => !pins.includes(x.name));
  if (pinned.length) body.append(h('div', { class: 'idx-sec' }, `📌 고정 ${pinned.length}`), h('div', { class: 'idx-grid' }, ...pinned.map(row)));
  if (rest.length) body.append(h('div', { class: 'idx-sec' }, pinned.length ? '그 밖' : '전체'), h('div', { class: 'idx-grid' }, ...rest.map(row)));
}

// ---------- 사람 카드 (records/people/<이름>.md) ----------
// 회사·부서·직함·전화·메일·다른 이름·구글 주소록 주소 + 자유 설명. 사람 모아보기 위쪽에 보이고, [주소록에서 열기]로 구글 주소록을 연다
const cardLine = (c) => [c.company, c.dept, c.position].filter(Boolean).join(' · ');
function contactsUrl(name, card) {
  if (card?.google) return card.google;
  return 'https://contacts.google.com/search/' + encodeURIComponent(card?.email || card?.aliases?.[0] || name); // 연결 주소가 없으면 구글 주소록에서 찾기
}
function personCardBox(name, card) {
  const after = () => { refreshPeople(); renderHub(); };
  const openBtn = h('button', { class: 'outline small', title: card?.google ? '구글 주소록에서 이 연락처 열기' : '구글 주소록에서 이 사람 찾기 (연락처 주소를 카드에 넣으면 바로 열림)',
    onclick: () => window.open(contactsUrl(name, card), '_blank', 'noopener') }, '주소록에서 열기 ↗');
  if (!card) {
    return h('div', { class: 'pcard empty' },
      h('span', { class: 'hint' }, '사람 카드가 없습니다. 회사·직함·연락처·설명을 적어 두면 여기와 @ 자동완성에 보입니다.'),
      h('button', { class: 'outline small', onclick: () => personCardDialog(name, null, after) }, '+ 사람 카드 만들기'), openBtn);
  }
  const copyBtn = (text) => h('button', { class: 'pc-copy', title: '복사', 'aria-label': `${text} 복사`,
    onclick: async () => { if (await copyText2(text)) toast('복사했습니다: ' + text); } }, '복사');
  const kv = (label, v, copy) => (v ? h('div', { class: 'pc-kv' }, h('span', { class: 'pc-k' }, label), v, copy ? copyBtn(copy) : null) : null);
  return h('div', { class: 'pcard' },
    h('div', { class: 'pc-head' },
      h('div', { class: 'pc-org' }, cardLine(card) || h('span', { class: 'muted' }, '(회사·직함 없음)')),
      h('div', { class: 'pc-actions' },
        h('button', { class: 'outline small', onclick: () => personCardDialog(name, card, after) }, '편집'), openBtn,
        h('button', { class: 'link-btn danger-link', title: '카드를 .trash/people/ 로 옮깁니다 (문서의 @이름은 그대로)', onclick: async () => {
          if (!(await confirmDialog('사람 카드 지우기', `@${name} 카드를 지울까요? 파일은 .trash/people/ 로 옮겨집니다. 문서의 @${name}은 그대로입니다.`, '지우기', true))) return;
          try { await api.deletePersonCard(name); toast('사람 카드를 지웠습니다'); after(); } catch (e) { toast(e.message, { error: true }); }
        } }, '카드 지우기'))),
    h('div', { class: 'pc-grid' },
      kv('전화', card.phone ? h('a', { href: 'tel:' + card.phone.replace(/[^\d+]/g, '') }, card.phone) : '', card.phone),
      kv('메일', card.email ? h('a', { href: 'mailto:' + card.email }, card.email) : '', card.email),
      kv('다른 이름', card.aliases.join(', '))),
    card.body ? h('div', { class: 'pc-body' }, card.body) : null);
}
function personCardDialog(name, card, after) {
  const c = card || {};
  const inp = (v, ph = '', type = 'text') => h('input', { type, value: v || '', placeholder: ph, autocomplete: 'off' });
  const nameIn = name ? null : inp('', '예: 김과장 (문서에 @김과장 으로 씀)');
  const f = { company: inp(c.company, 'A사'), dept: inp(c.dept, '설비팀'), position: inp(c.position, '과장'), phone: inp(c.phone, '010-…', 'tel'),
    email: inp(c.email, 'name@example.com', 'email'), aliases: inp((c.aliases || []).join(', '), '홍길동, 김차장 (쉼표로)'), google: inp(c.google, 'https://contacts.google.com/person/…') };
  const body = h('textarea', { class: 'pc-text', rows: 5, placeholder: '이 사람에 대한 설명 (담당 업무, 통화 요령, 관련 이력 …)' });
  body.value = c.body || '';
  const two = (...xs) => h('div', { class: 'pc-two' }, ...xs);
  openDialog({
    title: name ? `@${name} 사람 카드` : '새 사람 카드', width: '560px',
    body: h('div', { class: 'form' },
      nameIn ? field('이름 (@ 뒤에 쓰는 이름, 띄어쓰기 없이)', nameIn) : null,
      two(field('회사', f.company), field('부서', f.dept), field('직함', f.position)),
      two(field('전화', f.phone), field('메일', f.email)),
      field('다른 이름 (별칭)', f.aliases),
      field('구글 주소록 연락처 주소 (선택)', f.google),
      h('div', { class: 'hint' }, 'contacts.google.com 에서 그 사람을 열고 주소창의 주소를 붙여 넣으면 [주소록에서 열기]가 바로 그 연락처를 엽니다. 비워 두면 이름·메일로 찾습니다.'),
      h('label', { class: 'field' }, h('span', {}, '설명'), body),
      h('div', { class: 'hint' }, '카드는 기록 폴더의 people/이름.md 에 저장됩니다. 노트 백업을 쓰면 연락처도 백업 저장소에 올라가므로 저장소가 비공개인지 확인하세요.')),
    buttons: [{ label: '취소' }, { label: '저장', primary: true, onClick: async () => {
      const n = name || nameIn.value.trim().replace(/^@/, '');
      if (!n) { toast('이름을 입력하세요', { error: true }); return false; }
      if (!name && (S.meta.people || []).some((p) => p.name === n && p.card)) { toast(`@${n} 카드가 이미 있습니다`, { error: true }); return false; }
      const data = { name: n, body: body.value, aliases: f.aliases.value.split(',').map((x) => x.trim()).filter(Boolean) };
      for (const k of ['company', 'dept', 'position', 'phone', 'email', 'google']) data[k] = f[k].value.trim();
      if (data.google && !/^https?:\/\//.test(data.google)) { toast('구글 주소록 주소는 https:// 로 시작해야 합니다', { error: true }); return false; }
      try { await api.savePersonCard(data); } catch (e) { toast('저장 실패: ' + e.message, { error: true }); return false; }
      toast(`@${n} 사람 카드를 저장했습니다`);
      if (after) after(); else refreshPeople();
      return true;
    } }],
  });
}

// 주소록 가져오기: 구글 주소록(contacts.google.com → 내보내기)·Outlook 의 vCard·CSV 를 읽어 고른 사람만 카드로.
// 이미 카드가 있으면 빈 칸만 채운다. 문서에 나온 사람과 이름이 같으면 기본으로 골라 둔다
async function contactsImportDialog() {
  const files = await chooseLocalFiles('.vcf,.csv,text/vcard,text/csv');
  if (!files.length) return;
  let r;
  try { r = await api.peopleImportParse(files[0]); } catch (e) { toast('가져오기 실패: ' + e.message, { error: true }); return; }
  const MATCH = { card: '카드 있음 → 빈 칸만 채움', mention: '문서에 나온 사람', new: '새 사람' };
  const rows = r.entries.map((e) => ({ e, on: e.match !== 'new' }));
  const list = h('div', { class: 'imp-list' });
  const q = h('input', { type: 'search', placeholder: '찾기 (이름·회사·메일)', autocomplete: 'off', class: 'imp-q' });
  const cnt = h('span', { class: 'muted' });
  const shown = () => rows.filter(({ e }) => !q.value.trim() || [e.name, e.full, e.company, e.email].some((v) => v && koMatch(v, q.value.trim())));
  const paint = () => {
    list.innerHTML = '';
    for (const row of shown()) {
      const { e } = row;
      const cb = h('input', { type: 'checkbox', checked: row.on });
      cb.addEventListener('change', () => { row.on = cb.checked; count(); });
      const nm = h('input', { type: 'text', value: e.name, class: 'imp-name', title: '문서에 @ 뒤에 쓸 이름 (띄어쓰기 없이). 별명(김과장)을 쓰면 본 이름은 별칭으로 들어갑니다' });
      nm.addEventListener('input', () => { e.name = nm.value.trim().replace(/^@/, ''); });
      list.append(h('div', { class: 'imp-row' + (e.match === 'new' ? '' : ' known') }, cb, h('span', { class: 'imp-at' }, '@'), nm,
        h('span', { class: 'imp-info ellipsis', title: [e.full, cardLine(e), e.email, e.phone].filter(Boolean).join(' · ') },
          [e.full !== e.name ? e.full : '', cardLine(e), e.email].filter(Boolean).join(' · ')),
        h('span', { class: 'imp-match m-' + e.match }, MATCH[e.match])));
    }
    count();
  };
  const count = () => { cnt.textContent = `${rows.filter((x) => x.on).length} / ${rows.length}명 고름`; };
  q.addEventListener('input', paint);
  const setAll = (v) => { for (const x of shown()) x.on = v; paint(); };
  paint();
  openDialog({
    title: `주소록 가져오기 — ${files[0].name}`, width: '760px',
    body: h('div', { class: 'form' },
      h('div', { class: 'hint' }, '고른 사람만 사람 카드(people/이름.md)로 만듭니다. 이미 카드가 있으면 비어 있는 칸만 채우고 적어 둔 내용은 바꾸지 않습니다. 이름은 문서에 @ 뒤에 쓰는 이름과 같게 고쳐 주세요.'),
      h('div', { class: 'imp-bar' }, q, h('button', { class: 'link-btn', onclick: () => setAll(true) }, '보이는 것 모두 고르기'), h('button', { class: 'link-btn', onclick: () => setAll(false) }, '모두 풀기'), cnt),
      list),
    buttons: [{ label: '취소' }, { label: '가져오기', primary: true, onClick: async () => {
      const pick = rows.filter((x) => x.on).map((x) => x.e);
      if (!pick.length) { toast('가져올 사람을 고르세요', { error: true }); return false; }
      let res;
      try { res = await api.peopleImportApply(pick); } catch (e) { toast('가져오기 실패: ' + e.message, { error: true }); return false; }
      toast(`사람 카드 ${res.created}명 새로 만듦, ${res.filled}명 빈 칸 채움` + (res.errors.length ? ` · ${res.errors.length}명 못 함: ${res.errors.slice(0, 3).join(' / ')}` : ''), { error: !!res.errors.length, ms: 8000 });
      refreshPeople();
      return true;
    } }],
  });
}

// ---------- 오늘 보기 ----------
// 문서를 열지 않았을 때 오른쪽에: 오늘 고친 문서, 진행·예정 문서, 남은 할 일, 중요 문서
const TODAY_MAX = 8;
let todaySeq = 0;
function showToday() {
  if (history.state?.v !== 'today') navSaveScroll();
  navGo({ v: 'today' });
  leaveBoard();
  leaveCal();
  leaveHelp();
  leaveHub();
  $('empty').hidden = false;
  $('doc-inner').hidden = true;
  $('backlinks').hidden = true;
  $('btn-today').classList.add('on');
  renderToday();
}

async function goToday() {
  if (!(await flush())) return;
  navSaveScroll();
  clearTimeout(S.timer);
  S.doc = null;
  hideTrashView();
  navGo({ v: 'today' });
  document.title = '기록';
  markActiveItem();
  showToday();
}
$('btn-today').addEventListener('click', goToday);
document.querySelector('.brand').addEventListener('click', goToday);

function showListWith(filter) {
  revealList();
  if (trashSel) closeTrashView();
  Object.assign(S.filter, { folder: 'all', statuses: [], period: '', from: '', to: '' }, filter);
  $('period').value = S.filter.period;
  $('range').hidden = S.filter.period !== 'custom';
  renderStatuses();
  loadList();
}

async function renderToday() {
  const box = $('empty');
  const my = ++todaySeq;
  const { today } = nowStrings();
  let r;
  try {
    const [edited, doing, planned, todo, star, daily, seen, morningR] = await Promise.all([
      api.list({ date_from: today, sort: 'updated' }),
      api.list({ statuses: ['진행'], sort: 'updated' }),
      api.list({ statuses: ['예정'], sort: 'updated' }),
      api.todos({ sort: 'updated' }),
      api.list({ important: 'true', sort: 'updated' }),
      api.daily(false),
      api.viewsOverview().catch(() => ({ frequent: [], stale: [] })),
      api.morning().catch(() => null),
    ]);
    r = { edited: edited.items, doing: doing.items, planned: planned.items, todo, star: star.items, daily, seen, morning: morningR };
  } catch (e) {
    box.innerHTML = '';
    box.append(h('div', { class: 'hint pad' }, '오늘 보기를 불러오지 못했습니다: ' + e.message));
    return;
  }
  if (my !== todaySeq || box.hidden) return;
  // 다시 그려도 메모 칸에 치던 글자와 커서는 그대로
  const oldMemo = box.querySelector('.memo-input');
  const memoState = oldMemo ? { value: oldMemo.value, focused: document.activeElement === oldMemo } : null;
  const days = ['일', '월', '화', '수', '목', '금', '토'];
  const now = new Date();
  const ageDays = (iso) => Math.floor((now - new Date(iso)) / 86400000);
  const docRow = (it, { stale = false } = {}) => {
    const age = ageDays(it.updated);
    return h('a', { class: 'td-doc', href: '#' + encodeURIComponent(it.id), onclick: (e) => { e.preventDefault(); openDoc(it.id); } },
      it.important ? h('span', { class: 'todo-star' }, '★') : null,
      h('span', { class: 'td-title' }, it.title || '(제목 없음)'),
      statusBadge(it.status),
      h('span', { class: 'td-when' + (stale && age >= 14 ? ' stale' : '') },
        stale && age >= 14 ? `${age}일째 그대로` : it.updated.slice(0, 10) === today ? it.updated.slice(11, 16) : shortTime(it.updated)));
  };
  const more = (n, label, fn) => (n > TODAY_MAX ? h('button', { class: 'link-btn td-more', onclick: fn }, `${label} ${n}개 모두 보기`) : null);
  const section = (title, n, items, empty, moreBtn) => h('section', { class: 'td-sec' },
    h('div', { class: 'td-head' }, h('span', {}, title), h('span', { class: 'muted' }, n)),
    items.length ? h('div', { class: 'td-list' }, ...items) : h('div', { class: 'hint' }, empty), moreBtn);

  // 남은 할 일: 마감 지남 → 오늘 → 7일 안(마감일순) → 그 밖은 중요 문서 → 진행 문서 → 나머지
  const dueRank = { past: 0, today: 1, soon: 2, later: 3, '': 4 };
  const rank = (g) => (g.important ? 0 : g.status === '진행' ? 1 : 2);
  const allAll = r.todo.groups.flatMap((g) => g.todos.map((t) => ({ g, t })));
  const allTodos = allAll.filter(({ t }) => !t.wait); // 기다리는 일은 '기다리는 것' 칸에 따로
  const waiting = allAll.filter(({ t }) => t.wait).sort((a, b) => a.t.wait.localeCompare(b.t.wait));
  const waitItems = waiting.slice(0, TODAY_MAX).map(({ g, t }) => {
    const row = todoRow(g, t, { sub: g.title, after: () => setTimeout(renderToday, 400) });
    row.classList.add('td-todo');
    return row;
  });
  const overdue = allTodos.filter(({ t }) => dueState(t.due) === 'past').length;
  const dueToday = allTodos.filter(({ t }) => dueState(t.due) === 'today').length;
  const todoItems = allTodos
    .sort((a, b) => dueRank[dueState(a.t.due)] - dueRank[dueState(b.t.due)] || (a.t.due || '').localeCompare(b.t.due || '') || (b.t.priority ?? 2) - (a.t.priority ?? 2) || rank(a.g) - rank(b.g))
    .slice(0, TODAY_MAX)
    .map(({ g, t }) => {
      const row = todoRow(g, t, { sub: g.title, after: () => setTimeout(renderToday, 400) });
      row.classList.add('td-todo');
      return row;
    });

  const stat = (n, label, fn, cls = '') => h('button', { class: 'td-stat ' + cls, onclick: fn }, h('b', {}, n), h('span', {}, label));
  box.innerHTML = '';
  box.append(h('div', { class: 'td-wrap' },
    h('div', { class: 'td-top' },
      h('h1', {}, '오늘'),
      h('span', { class: 'muted' }, `${today} (${days[now.getDay()]})`),
      h('button', { class: 'outline td-new', onclick: openDaily }, r.daily.doc ? '오늘 일지 열기' : '오늘 일지 만들기'),
      h('button', { class: 'outline', title: '이번 주·지난주·이번 달·지난달 또는 고른 기간·태그의 기록을 모아 정리 문서 만들기', onclick: (e) => weeklyMenu(e.currentTarget) }, '기간 정리 ▾'),
      h('button', { class: 'primary', onclick: () => $('btn-new').click() }, '+ 새 문서')),
    memoBox(r.daily),
    h('div', { class: 'td-stats' },
      stat(r.edited.length, '오늘 고친 문서', () => showListWith({ period: '0' })),
      stat(r.doing.length, '진행', () => showListWith({ statuses: ['진행'] }), 'st-doing'),
      stat(r.planned.length, '예정', () => showListWith({ statuses: ['예정'] }), 'st-todo'),
      overdue ? stat(overdue, '마감 지난 할 일', () => showListWith({ folder: 'todo' }), 'overdue')
        : stat(r.todo.count, dueToday ? `남은 할 일 · 오늘 마감 ${dueToday}` : '남은 할 일', () => showListWith({ folder: 'todo' }))),
    morningCard(r.morning),
    h('div', { class: 'td-grid' },
      section('진행 중', r.doing.length, r.doing.slice(0, TODAY_MAX).map((it) => docRow(it, { stale: true })), '진행 중인 문서가 없습니다',
        more(r.doing.length, '진행', () => showListWith({ statuses: ['진행'] }))),
      section('남은 할 일', r.todo.count - waiting.length, todoItems, '남은 할 일이 없습니다',
        more(r.todo.count - waiting.length, '할 일', () => showListWith({ folder: 'todo' }))),
      // 기다리는 것: ⌛ 표시한 할 일, 오래 기다린 순 (일주일 넘으면 진하게)
      waiting.length ? section('⌛ 기다리는 것', waiting.length, waitItems, '',
        waiting.length > TODAY_MAX ? h('div', { class: 'hint' }, `그 밖 ${waiting.length - TODAY_MAX}개 — 할 일 목록에서 ⌛ 칩으로 보기`) : null) : null,
      section('예정', r.planned.length, r.planned.slice(0, TODAY_MAX).map((it) => docRow(it)), '예정된 문서가 없습니다',
        more(r.planned.length, '예정', () => showListWith({ statuses: ['예정'] }))),
      section('오늘 쓰거나 고친 문서', r.edited.length, r.edited.slice(0, TODAY_MAX).map((it) => docRow(it)), '아직 없습니다',
        more(r.edited.length, '오늘 고친 문서', () => showListWith({ period: '0' }))),
      r.star.length ? section('★ 중요', r.star.length, r.star.slice(0, TODAY_MAX).map((it) => docRow(it)), '',
        more(r.star.length, '중요 문서', () => showListWith({ folder: 'important' }))) : null,
      // 이 PC에서 자주 보는 문서 (일지·주간 정리 빼고, 최근 30일)
      section('자주 보는 문서', r.seen.frequent.length, r.seen.frequent.map((it) => h('a', {
        class: 'td-doc', href: '#' + encodeURIComponent(it.id), onclick: (e) => { e.preventDefault(); openDoc(it.id); },
      }, it.important ? h('span', { class: 'todo-star' }, '★') : null, h('span', { class: 'td-title' }, it.title || '(제목 없음)'), statusBadge(it.status),
      viewDots(it.views30), h('span', { class: 'td-when' }, `30일 ${it.views30}번`))),
      '문서를 열어 볼수록 이 PC에서 자주 보는 문서가 여기에 모입니다',
      h('button', { class: 'link-btn td-more', onclick: () => showListWith({ sort: 'views' }) }, '자주 본 순으로 목록 보기')),
      // 진행 중인데 30일 넘게 보지도 고치지도 않은 문서 (완료 처리를 잊은 문서 찾기)
      r.seen.stale.length ? section('오래 안 본 진행 중 문서', r.seen.stale.length, r.seen.stale.slice(0, TODAY_MAX).map((it) => h('a', {
        class: 'td-doc', href: '#' + encodeURIComponent(it.id), onclick: (e) => { e.preventDefault(); openDoc(it.id); },
      }, h('span', { class: 'td-title' }, it.title || '(제목 없음)'), statusBadge(it.status),
      h('span', { class: 'td-when stale', title: `마지막으로 보거나 고친 때: ${it.last_touch.replace('T', ' ').slice(0, 16)}` }, `${ageDays(it.last_touch)}일째 그대로`))), '',
      r.seen.stale.length > TODAY_MAX ? h('div', { class: 'hint' }, `그 밖 ${r.seen.stale.length - TODAY_MAX}개`) : null) : null),
    h('div', { class: 'hint td-hint' }, '진행 중인 문서 중 14일 넘게 고치지 않은 것은 "N일째 그대로"로 표시합니다. 왼쪽 위 [오늘]이나 앱 이름을 누르면 언제든 이 화면으로 돌아옵니다.')));
  const newMemo = box.querySelector('.memo-input');
  if (memoState && newMemo) {
    newMemo.value = memoState.value;
    newMemo.dispatchEvent(new Event('input'));
    if (memoState.focused && !document.querySelector('.modal')) newMemo.focus();
  }
}
window.addEventListener('focus', () => { if (!$('empty').hidden) renderToday(); });

// 어제 한 일 · 오늘 할 일 (아침 정리): 아침 회의·메신저에 붙일 글을 [복사] 한 번으로. 접어 두면 기억
function morningCard(m) {
  if (!m) return null;
  let folded = false;
  try { folded = localStorage.getItem('morning_folded') === '1'; } catch { /* 펼침 */ }
  const MAX = 6;
  const go = (id) => (e) => { e.preventDefault(); openDoc(id); };
  const doneRows = [
    ...m.done.map((x) => h('a', { class: 'mo-row', href: '#', onclick: go(x.id) }, h('span', { class: 'mo-ok' }, '✓'), h('span', { class: 'mo-text' }, x.text), x.daily ? null : h('span', { class: 'muted mo-sub' }, x.title))),
    ...m.did.map((x) => h('a', { class: 'mo-row', href: '#', onclick: go(x.id) }, h('span', { class: 'mo-ok' }, '·'), h('span', { class: 'mo-text' }, x.text), h('span', { class: 'muted mo-sub' }, '일지'))),
    ...m.changed.map((x) => h('a', { class: 'mo-row', href: '#', onclick: go(x.id) }, h('span', { class: 'mo-ok' }, '📝'), h('span', { class: 'mo-text' }, x.title), h('span', { class: 'muted mo-sub' }, x.new ? '새 문서' : '고침'))),
  ];
  const tag = { past: ['마감 지남', 'overdue'], today: ['오늘 마감', 'due-today'], today_daily: ['오늘 일지', ''], high: ['중요', 'hi'] };
  const todoRows = m.todo.map((x) => h('a', { class: 'mo-row', href: '#', onclick: go(x.id) }, h('span', { class: 'mo-ok' }, '☐'), h('span', { class: 'mo-text' }, x.text),
    h('span', { class: 'mo-tag ' + tag[x.why][1] }, tag[x.why][0] + (x.why === 'past' ? ' ' + x.due.slice(5).replace('-', '/') : '')),
    x.daily ? null : h('span', { class: 'muted mo-sub' }, x.title)));
  const list = (rows, empty, more) => h('div', { class: 'mo-list' }, ...(rows.length ? rows.slice(0, MAX) : [h('div', { class: 'hint' }, empty)]),
    rows.length > MAX || more ? h('div', { class: 'hint' }, `그 밖 ${rows.length - Math.min(rows.length, MAX) + (more || 0)}개 (복사하면 모두 들어감)`) : null);
  const body = h('div', { class: 'mo-cols', hidden: folded },
    h('div', {}, h('div', { class: 'mo-h' }, m.label + ' 한 일'), list(doneRows, '끝낸 할 일·일지의 한 일·고친 문서가 없습니다')),
    h('div', {}, h('div', { class: 'mo-h' }, '오늘 할 일'), list(todoRows, '마감 지남·오늘 마감·중요(⏫)·오늘 일지의 할 일이 없습니다', m.todo_more)));
  const foldBtn = h('button', { class: 'link-btn', 'aria-expanded': String(!folded) }, folded ? '펼치기' : '접기');
  foldBtn.addEventListener('click', () => {
    folded = !folded;
    body.hidden = folded;
    foldBtn.textContent = folded ? '펼치기' : '접기';
    foldBtn.setAttribute('aria-expanded', String(!folded));
    try { localStorage.setItem('morning_folded', folded ? '1' : '0'); } catch { /* 이번만 */ }
  });
  return h('section', { class: 'td-sec td-morning' },
    h('div', { class: 'td-head' }, h('span', {}, '어제 한 일 · 오늘 할 일'),
      h('span', { class: 'mo-actions' },
        h('button', {
          class: 'outline', title: '아침 회의·메신저에 붙일 글로 복사',
          onclick: async () => { toast((await copyText2(m.text)) ? '복사했습니다. 메신저나 메일에 붙여 넣으세요' : '복사하지 못했습니다', {}); },
        }, '복사'),
        foldBtn)),
    body);
}

function markActiveItem() {
  for (const a of $('items').querySelectorAll('.item, .todo-doc')) a.classList.toggle('on', !!S.doc && a.dataset.id === S.doc.id);
}

// 검색·정렬·기간·AND/OR
let qTimer = null;
$('q').addEventListener('input', () => {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => { S.filter.q = $('q').value; loadList(); }, 250);
});
$('q').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { $('q').value = ''; S.filter.q = ''; loadList(); }
  if (e.key === 'Enter' && !e.isComposing && S.items[0]) { clearTimeout(qTimer); S.filter.q = $('q').value; loadList().then(() => S.items[0] && openDoc(S.items[0].id)); }
});
$('sort').addEventListener('change', () => { S.filter.sort = $('sort').value; if (S.filter.folder === 'todo') S.todoSortChosen = true; loadList(); });
$('period').addEventListener('change', () => {
  S.filter.period = $('period').value;
  const custom = S.filter.period === 'custom';
  $('range').hidden = !custom;
  if (custom && !S.filter.from && !S.filter.to) { $('date-from').focus(); return; } // 날짜를 고른 뒤 조회
  loadList();
});
for (const id of ['date-from', 'date-to']) {
  $(id).addEventListener('change', () => {
    S.filter.from = $('date-from').value;
    S.filter.to = $('date-to').value;
    loadList();
  });
}
$('range-clear').addEventListener('click', () => {
  $('date-from').value = '';
  $('date-to').value = '';
  S.filter.from = '';
  S.filter.to = '';
  loadList();
});
for (const b of document.querySelectorAll('.seg button')) {
  b.addEventListener('click', () => {
    S.filter.tag_mode = b.dataset.mode;
    for (const x of document.querySelectorAll('.seg button')) x.classList.toggle('on', x === b);
    if (S.filter.tags.length > 1) loadList();
  });
}

// ---------- 문서 열기·저장 ----------
let openSeq = 0; // 문서를 이어서 빨리 누르면 마지막에 누른 것만 연다 (늦게 온 앞 응답이 덮지 않게)
async function openDoc(id, { focusTitle = false } = {}) {
  const my = ++openSeq;
  if (S.doc && S.doc.id === id && !focusTitle) return;
  navSaveScroll();
  if (!(await flush())) return; // 충돌 등으로 저장 못 했으면 이동하지 않음
  if (my !== openSeq) return;
  let d;
  try { d = await api.get(id); } catch (e) {
    if (my !== openSeq) return;
    toast(e.status === 404 ? '문서를 찾을 수 없습니다 (외부에서 지워졌을 수 있음)' : e.message, { error: true });
    loadList();
    return;
  }
  if (my !== openSeq) return;
  showDoc(d);
  navGo({ v: 'doc', id: d.id });
  if (focusTitle) { $('title').focus(); $('title').select(); }
}

function showDoc(d) {
  leaveBoard();
  leaveCal();
  leaveHelp();
  leaveHub();
  hideTrashView();
  $('btn-today').classList.remove('on');
  S.doc = d;
  S.dirty.clear();
  setConflict(false);
  outlineSoon();
  rememberRecent(d);
  $('empty').hidden = true;
  $('doc-inner').hidden = false;
  // 제목 없이 만든 문서는 파일명의 '제목없음' 대신 빈 칸으로 보여 준다
  $('title').value = d.has_title === false && d.title === '제목없음' ? '' : d.title;
  fitTitle();
  paintStick();
  renderStar();
  $('summary').value = d.summary || '';
  setStatusSelect(d.status || '');
  renderTagChips();
  try { ed.setMarkdown((d.body || '').replace(/^\n+/, ''), dirOf(d.path)); } catch (e) {
    // 본문을 못 그리면 앞 문서 본문이 이 문서 것처럼 남는다 → 편집 화면을 닫아 잘못 읽거나 쓰지 않게
    S.doc = null;
    $('doc-inner').hidden = true;
    $('backlinks').hidden = true;
    toast(`"${d.title || '제목 없음'}" 문서를 화면에 그리지 못했습니다 (파일은 그대로입니다). 새로고침(F5) 후 다시 열어 보세요: ${e.message}`, { error: true });
    throw e;
  }
  try { const fk = JSON.parse(localStorage.getItem('folds:' + d.id) || '[]'); if (fk.length) ed.setFolds(fk); } catch { /* 기억 없음 */ }
  S.baseline = ed.getMarkdown();
  memo.load();
  renderDocMeta();
  renderChars();
  renderViews();
  scheduleView(d.id);
  renderBacklinks();
  setSaveState('');
  markActiveItem();
  document.title = `${d.title || '제목 없음'} — 기록`;
  checkLinks();
}

// ---------- 끊긴 링크 ----------
// 문서를 열 때와 저장할 때 링크·그림 대상이 있는지 서버에 물어 없는 것을 편집기에 빨갛게 표시
let linkSeq = 0;
async function checkLinks() {
  if (!S.doc) return;
  const id = S.doc.id;
  const my = ++linkSeq;
  const targets = ed.linkTargets();
  if (!targets.length) { ed.setBrokenLinks([]); ed.setLinkDates({}); return; }
  try {
    const r = await api.checkLinks(id, targets);
    if (my === linkSeq && S.doc?.id === id) ed.setBrokenLinks(r.broken);
  } catch { /* 확인 실패는 표시하지 않음 */ }
  // 링크 날짜 (화면에만): 링크한 노트·파일·폴더의 생성일·수정일, 이 노트를 고친 뒤 바뀌었는지
  try {
    const r = await api.linksInfo(id, targets);
    if (my === linkSeq && S.doc?.id === id) ed.setLinkDates(r.items, S.meta.settings?.link_dates);
  } catch { /* 날짜를 못 읽어도 그만 */ }
}

/** 본문 링크 모양(설정 link_style): 글자색·밑줄을 body 클래스로 */
function applyLinkStyle(v) {
  const c = document.body.classList;
  c.toggle('link-plain', v?.color === false);
  c.toggle('link-ul-soft', v?.underline === 'soft');
  c.toggle('link-ul-none', v?.underline === 'none');
}

async function brokenLinksDialog() {
  const body = h('div', { class: 'form' }, h('div', { class: 'hint' }, '모든 문서의 링크와 그림을 확인하는 중…'));
  const dlg = openDialog({ title: '끊긴 링크 찾기', width: '680px', body, buttons: [{ label: '닫기', primary: true }] });
  let r;
  try { r = await api.brokenLinks(); } catch (e) { body.innerHTML = ''; body.append(h('div', { class: 'warn' }, e.message)); return; }
  body.innerHTML = '';
  if (!r.items.length) { body.append(h('div', {}, '끊긴 링크가 없습니다.')); return; }
  const groups = new Map();
  for (const it of r.items) {
    if (!groups.has(it.id)) groups.set(it.id, { title: it.title, items: [] });
    groups.get(it.id).items.push(it);
  }
  body.append(h('div', {}, `대상이 없는 링크·그림 ${r.count}개` + (r.unknown ? ` · 확인하지 못한 것 ${r.unknown}개 (연결 안 된 네트워크 경로 등)` : '')),
    h('div', { class: 'broken-list' }, ...[...groups].map(([id, g]) => h('div', { class: 'broken-group' },
      h('a', { href: '#', class: 'broken-doc', onclick: (e) => { e.preventDefault(); dlg.close(); openDoc(id); } }, g.title || '(제목 없음)'),
      ...g.items.map((it) => h('div', { class: 'broken-item' + (it.unknown ? ' unknown' : '') },
        h('span', { class: 'broken-kind' }, it.image ? '그림' : '링크'),
        h('span', { class: 'broken-text' }, it.text || '(글자 없음)'),
        h('span', { class: 'mono muted broken-target', title: it.resolved }, safeDecode(it.target)),
        it.unknown ? h('span', { class: 'muted' }, '확인 못 함') : null))))),
    h('div', { class: 'hint' }, '문서 제목을 누르면 그 문서가 열리고, 끊긴 링크는 본문에 빨간 물결 밑줄로 보입니다. 링크를 눌러 [수정]으로 새 위치를 지정하거나 [해제]하세요.'));
}

function setStatusSelect(st) {
  const sel = $('status');
  if (st && ![...sel.options].some((o) => o.value === st)) sel.append(h('option', { value: st }, st));
  sel.value = st;
  paintStatus();
}

function renderDocMeta() {
  const d = S.doc;
  const fmt = (s) => (s || '').replace('T', ' ').slice(0, 16);
  const sameDay = d.created && d.updated && d.created.slice(0, 10) === d.updated.slice(0, 10);
  $('times').textContent = `생성 ${fmt(d.created)} · 수정 ${sameDay ? fmt(d.updated).slice(11) : fmt(d.updated)}`;
  $('times').title = d.path;
  $('type-label').textContent = d.type ? `종류: ${d.type}` : '';
}

function renderBacklinks() {
  const box = $('backlinks');
  const bl = S.doc?.backlinks || [];
  box.innerHTML = '';
  box.hidden = !S.doc;
  if (!S.doc) return;
  const inner = h('div', { class: 'bl-inner' }, h('div', { class: 'bl-title' }, `이 문서를 참조하는 문서 (${bl.length})`,
    h('button', { class: 'link-btn bl-all', title: '이 문서가 참조하는 문서와, 이 문서·참조 문서들이 링크한 파일·폴더까지 한눈에', onclick: () => relationsDialog() }, '연결 전체 보기 →')));
  if (bl.length) {
    inner.append(h('div', { class: 'bl-list' }, bl.map((b) => h('a', { href: '#', 'data-peek-id': b.id, onclick: (e) => { e.preventDefault(); openDoc(b.id); } }, b.title || b.path))));
  } else inner.append(h('div', { class: 'hint' }, '없음'));
  box.append(inner);
}

// 내용이 비슷한 문서 (연결 전체 보기 창): 링크는 없지만 글이 비슷한 문서. 같은 문서는 1분 동안 다시 묻지 않음
const simCache = new Map();
async function similarDocs(id) {
  const hit = simCache.get(id);
  if (hit && Date.now() - hit.at < 60000) return hit.items;
  const items = (await api.similar(id)).items;
  simCache.set(id, { at: Date.now(), items });
  return items;
}

function setSaveState(s, cls = '') {
  const el = $('save-state');
  el.textContent = s;
  el.className = 'save-state ' + cls;
}

function markDirty(field) {
  if (!S.doc) return;
  if (field === 'body' && !S.dirty.has('body') && ed.getMarkdown() === S.baseline) return;
  S.dirty.add(field);
  setSaveState('수정 중…');
  scheduleSave();
}

function scheduleSave() {
  clearTimeout(S.timer);
  if (S.conflict) return;
  S.timer = setTimeout(() => save(), S.meta.settings.autosave_ms || 1500);
}

function payload() {
  const p = {};
  if (S.dirty.has('title')) p.title = $('title').value.trim();
  if (S.dirty.has('summary')) p.summary = $('summary').value.trim();
  if (S.dirty.has('status')) p.status = $('status').value;
  if (S.dirty.has('tags')) p.tags = S.doc.tags;
  if (S.dirty.has('memos')) p.memos = S.doc.memos;
  if (S.dirty.has('body')) {
    const md = ed.getMarkdown();
    if (md !== S.baseline) p.body = md;
  }
  return p;
}

async function save(force = false) {
  clearTimeout(S.timer);
  if (S.saving) { await S.saving; if (!S.dirty.size) return true; }
  if (!S.doc || !S.dirty.size) return true;
  if (S.conflict && !force) return false;
  const doc = S.doc;
  const p = payload();
  const hadAt = (S.baseline || '').includes('@'); // 지운 @이름도 사람 목록 숫자에 반영되도록
  const fields = new Set(S.dirty);
  S.dirty.clear();
  if (!Object.keys(p).length) { setSaveState('자동저장됨', 'ok'); return true; }
  p.base_mtime = doc.mtime;
  if (force) p.force = true;
  if (S.saveReason) { p.reason = S.saveReason; S.saveReason = ''; } // 로컬 기록: 모두 바꾸기 전 판을 꼭 남김
  setSaveState('저장 중…');
  const run = (async () => {
    try {
      const r = await api.save(doc.id, p);
      if (S.doc !== doc) return true; // 그 사이 다른 문서로 이동
      Object.assign(doc, { id: r.id, path: r.path, mtime: r.mtime, created: r.created, updated: r.updated, title: r.title, backlinks: r.backlinks, type: r.type });
      if ('body' in p) S.baseline = p.body;
      ed.setDocDir(dirOf(r.path));
      setConflict(false);
      renderDocMeta();
      setSaveState(S.dirty.size ? '수정 중…' : '자동저장됨', 'ok');
      if (r.renamed) {
        navGo({ v: 'doc', id: r.id }, { replace: true }); // 제목 변경으로 id 는 그대로, 주소만 맞춤
        if (r.updated_links_in?.length) toast(`제목 변경: 파일명을 바꾸고 다른 문서 ${r.updated_links_in.length}개의 링크를 갱신했습니다`);
      }
      document.title = `${r.title || '제목 없음'} — 기록`;
      loadList();
      if (fields.has('tags') || fields.has('status')) loadMeta();
      else if (fields.has('body') && (hadAt || (p.body || '').includes('@'))) refreshPeople(); // 새로 쓰거나 지운 @이름을 사이드바에 바로
      if ('body' in p) checkLinks();
      return true;
    } catch (e) {
      for (const f of fields) S.dirty.add(f);
      if (e instanceof ApiError && e.status === 409) {
        setConflict(true);
        setSaveState('충돌', 'err');
      } else {
        setSaveState('저장 실패', 'err');
        toast('저장 실패: ' + e.message, { error: true });
        S.timer = setTimeout(() => save(), 5000);
      }
      return false;
    }
  })();
  S.saving = run;
  try { return await run; } finally { if (S.saving === run) S.saving = null; }
}

/** 이동 전 저장. 저장 못 했으면 false */
async function flush() {
  if (!S.doc) return true;
  memo.commit(); // 쓰던 메모를 잃지 않게
  if (S.conflict) {
    return confirmDialog('저장되지 않은 변경', '이 문서는 외부 수정과 충돌해 저장되지 않았습니다. 변경을 버리고 이동할까요?', '버리고 이동', true);
  }
  if (!S.dirty.size && !S.saving) return true;
  return save();
}

function setConflict(on) {
  S.conflict = on;
  $('conflict').hidden = !on;
}

$('btn-reload').addEventListener('click', async () => {
  const d = await api.get(S.doc.id);
  showDoc(d);
  toast('파일에서 다시 불러왔습니다');
});
$('btn-force').addEventListener('click', () => {
  for (const f of ['title', 'summary', 'status', 'tags', 'body', 'memos']) S.dirty.add(f);
  save(true);
});

// 페이지를 떠날 때 남은 변경 저장 (keepalive)
function saveOnLeave() {
  if (!S.doc || !S.dirty.size || S.conflict) return;
  const p = payload();
  if (!Object.keys(p).length) return;
  p.base_mtime = S.doc.mtime;
  S.dirty.clear();
  fetch(`/api/docs/${encodeURIComponent(S.doc.id)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p), keepalive: true });
}
window.addEventListener('pagehide', () => { memo.commit(); saveOnLeave(); }); // 쓰던 메모도 함께
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveOnLeave(); });
window.addEventListener('beforeunload', (e) => {
  if (S.conflict && S.dirty.size) { e.preventDefault(); e.returnValue = ''; }
});

// 다시 창으로 돌아오면 외부 변경 반영
window.addEventListener('focus', async () => {
  await refreshAll().catch(() => {});
  if (!S.doc || S.dirty.size || S.saving || S.conflict || memo.hasDraft()) return;
  const doc = S.doc;
  try {
    const d = await api.get(doc.id);
    // 읽는 사이 다른 문서를 열었거나(목록을 눌러 창으로 돌아온 때) 글을 치기 시작했으면 그대로 둔다
    if (S.doc !== doc || S.dirty.size || S.saving || memo.hasDraft()) return;
    if (Math.abs(d.mtime - doc.mtime) > 1e-3) { showDoc(d); toast('외부에서 바뀐 내용을 다시 불러왔습니다'); }
    else checkLinks(); // 다른 프로그램에서 링크한 파일을 고쳤을 수 있으니 날짜·끊긴 링크를 새로
  } catch { /* 지워졌으면 다음 동작에서 알림 */ }
});

// ---------- 메타 입력 ----------
// 제목 칸: 길면 여러 줄로 늘어남(높이를 글에 맞춤). 제목 안에는 줄바꿈을 넣지 않는다 (Enter → 본문, 붙여넣은 줄바꿈 → 띄어쓰기)
function fitTitle() {
  const t = $('title');
  t.style.height = 'auto';
  t.style.height = t.scrollHeight + 'px';
}
$('title').addEventListener('input', () => {
  const t = $('title');
  if (/[\r\n]/.test(t.value)) { const at = t.selectionStart; t.value = t.value.replace(/\r?\n/g, ' '); t.setSelectionRange(at, at); }
  fitTitle();
  markDirty('title');
});
$('title').addEventListener('keydown', (e) => {
  const t = $('title');
  if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); ed.focus('start'); return; }
  // ↓: 여러 줄 제목이면 먼저 아래 줄로, 커서가 제목 끝에 있을 때 본문으로
  if (e.key === 'ArrowDown' && !e.shiftKey && t.selectionStart === t.value.length) { e.preventDefault(); ed.focus('start'); }
});
new ResizeObserver(() => fitTitle()).observe($('title')); // 칸 폭이 바뀌면(창·목록 폭·사이드바) 줄 수 다시 맞춤
$('summary').addEventListener('input', () => markDirty('summary'));
$('status').addEventListener('change', () => { paintStatus(); markDirty('status'); });

// 태그 칩 + 자동완성
function renderTagChips() {
  const box = $('tagbox');
  for (const c of box.querySelectorAll('.chip')) c.remove();
  const input = $('tag-input');
  for (const t of S.doc.tags) {
    box.insertBefore(h('span', { class: 'chip' }, h('a', { href: '#', class: 'chip-t', title: `${t} 허브 보기`, onclick: (e) => { e.preventDefault(); showHub(t); } }, t), h('button', {
      class: 'chip-x', 'aria-label': `${t} 태그 삭제`, title: '삭제',
      onclick: () => { S.doc.tags = S.doc.tags.filter((x) => x !== t); renderTagChips(); markDirty('tags'); },
    }, '×')), input);
  }
}

function addTag(t) {
  t = t.trim().replace(/^#/, '').replace(/,/g, '');
  if (!t || S.doc.tags.includes(t)) return;
  S.doc.tags = [...S.doc.tags, t];
  renderTagChips();
  markDirty('tags');
}

const tagPop = h('div', { class: 'pop tag-pop', hidden: true });
document.body.append(tagPop);
let tagState = { items: [], index: -1 };
function updateTagPop() {
  const input = $('tag-input');
  const q = input.value.trim();
  const items = S.meta.tags.map((t) => t.tag).filter((t) => !S.doc.tags.includes(t) && koMatch(t, q));
  tagState = { items: items.slice(0, 30), index: q && items.length ? 0 : -1 };
  if (document.activeElement !== input || (!items.length && !q)) { tagPop.hidden = true; return; }
  tagPop.innerHTML = '';
  tagState.items.forEach((t, i) => tagPop.append(h('div', { class: 'pop-item' + (i === tagState.index ? ' active' : ''), 'data-i': i }, t)));
  if (q && !S.meta.tags.some((t) => t.tag === q)) tagPop.append(h('div', { class: 'pop-empty' }, `Enter: 새 태그 "${q}"`));
  const r = input.getBoundingClientRect();
  tagPop.hidden = false;
  tagPop.style.left = `${r.left}px`;
  tagPop.style.top = `${r.bottom + 4}px`;
}
function renderTagPopActive() {
  tagPop.querySelectorAll('.pop-item').forEach((el, i) => el.classList.toggle('active', i === tagState.index));
}
$('tag-input').addEventListener('input', updateTagPop);
$('tag-input').addEventListener('focus', updateTagPop);
$('tag-input').addEventListener('blur', () => setTimeout(() => { tagPop.hidden = true; }, 150));
$('tag-input').addEventListener('keydown', (e) => {
  const input = $('tag-input');
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!tagState.items.length) return;
    e.preventDefault();
    const n = tagState.items.length;
    tagState.index = (tagState.index + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
    renderTagPopActive();
  } else if (e.key === 'Enter' || e.key === ',') {
    e.preventDefault();
    const pick = tagState.index >= 0 ? tagState.items[tagState.index] : input.value;
    addTag(pick || input.value);
    input.value = '';
    updateTagPop();
  } else if (e.key === 'Backspace' && !input.value && S.doc.tags.length) {
    S.doc.tags = S.doc.tags.slice(0, -1);
    renderTagChips();
    markDirty('tags');
  } else if (e.key === 'Escape') {
    tagPop.hidden = true;
  }
});
tagPop.addEventListener('mousedown', (e) => {
  const it = e.target.closest('.pop-item');
  if (!it) return;
  e.preventDefault();
  addTag(tagState.items[Number(it.dataset.i)]);
  $('tag-input').value = '';
  updateTagPop();
});

// ---------- 새 문서 ----------
// 템플릿 선택 없이 빈 문서(templates/빈문서.md)로 바로 만든다 (사용자 결정 2026-11-25)
let creating = false;
async function newDoc() {
  if (creating) return;
  creating = true;
  try {
    if (!(await flush())) return;
    const d = await api.create('빈문서', '');
    S.doc = null;
    showDoc(d);
    navGo({ v: 'doc', id: d.id });
    $('title').focus();
    loadMeta();
    loadList();
  } catch (e) {
    toast('만들기 실패: ' + e.message, { error: true });
  } finally { creating = false; }
}
$('btn-new').addEventListener('click', newDoc);

// ---------- 휴지통 ----------
const viewer = createViewer($('trash-body'));
let trashSel = null; // 보고 있는 휴지통 파일명

function renderTrashList() {
  const box = $('items');
  box.innerHTML = '';
  const q = S.filter.q.trim().toLowerCase();
  const items = (S.trashItems || []).filter((it) => !q || it.title.toLowerCase().includes(q));
  $('count').textContent = `${items.length}건`;
  if ((S.trashItems || []).length) {
    box.append(h('div', { class: 'trash-list-bar' }, h('span', { class: 'muted' }, `문서 ${S.trashItems.length}개 · 자동으로 지우지 않음`),
      h('button', { class: 'outline danger-text', onclick: () => emptyTrashDialog() }, '휴지통 비우기')));
  }
  if (!items.length) {
    box.append(h('div', { class: 'hint pad' }, q ? '조건에 맞는 문서가 없습니다' : '휴지통이 비어 있습니다'));
    return;
  }
  for (const it of items) {
    box.append(h('a', {
      class: 'item' + (trashSel === it.name ? ' on' : ''), href: '#', 'data-name': it.name,
      onclick: (e) => { e.preventDefault(); openTrash(it.name); },
    }, h('div', { class: 'it-head' }, h('span', { class: 'it-title' }, it.title || '(제목 없음)'), statusBadge(it.status)),
    h('div', { class: 'it-sum dim' }, it.excerpt || '(내용 없음)'),
    h('div', { class: 'it-meta' }, `삭제 ${shortTime(it.deleted)} · 원래 위치 ${it.orig.split('/')[0]}`)));
  }
}

async function openTrash(name) {
  if (!(await flush())) return;
  let d;
  try { d = await api.trashGet(name); } catch (e) { toast(e.message, { error: true }); loadList(); return; }
  S.doc = null;
  S.dirty.clear();
  trashSel = name;
  history.replaceState(history.state, '', location.pathname); // 휴지통 미리보기는 이동 기록에 넣지 않음
  $('empty').hidden = true;
  $('doc-inner').hidden = true;
  $('backlinks').hidden = true;
  $('trash-view').hidden = false;
  $('trash-title').textContent = d.title || '(제목 없음)';
  $('trash-info').textContent = `삭제 ${(d.deleted || '').replace('T', ' ').slice(0, 16)} · 원래 위치 ${d.orig}`
    + (d.tags.length ? ` · 태그 ${d.tags.join(', ')}` : '');
  $('btn-restore').disabled = !d.restorable;
  $('btn-restore').title = d.restorable ? '원래 위치로 되돌리기' : '원래 위치에 같은 이름의 파일이 있어 복구할 수 없습니다';
  viewer.show((d.body || '').replace(/^\n+/, ''), dirOf(d.orig));
  document.title = `휴지통: ${d.title} — 기록`;
  for (const a of $('items').querySelectorAll('.item')) a.classList.toggle('on', a.dataset.name === name);
}

function hideTrashView() {
  trashSel = null;
  $('trash-view').hidden = true;
  hideInboxView();
}

function closeTrashView() {
  hideTrashView();
  showToday();
  document.title = '기록';
}

$('btn-restore').addEventListener('click', async () => {
  const name = trashSel;
  if (!name) return;
  try {
    const r = await api.trashRestore(name);
    closeTrashView();
    await refreshAll();
    toast(`복구했습니다: ${r.path}`, { action: { label: '열기', fn: () => { S.filter.folder = 'all'; loadList(); openDoc(r.id); } } });
  } catch (e) { toast('복구 실패: ' + e.message, { error: true }); }
});

$('btn-purge').addEventListener('click', async () => {
  const name = trashSel;
  if (!name) return;
  const title = $('trash-title').textContent;
  let files = [];
  try { files = (await api.trashFiles(name)).items; } catch { /* 목록을 못 얻어도 문서 삭제는 진행 */ }
  const ans = await purgeDialog(name, title, files);
  if (!ans.ok) return;
  try {
    const r = await api.trashPurge(name, ans.withFiles);
    closeTrashView();
    await refreshAll();
    toast('영구 삭제했습니다' + (r.removed_files?.length ? ` (그림·첨부 ${r.removed_files.length}개 포함)` : ''));
  } catch (e) { toast('영구 삭제 실패: ' + e.message, { error: true }); }
});

// ---------- 문서 메뉴 ----------
$('btn-more').addEventListener('click', () => {
  if (!S.doc) return;
  openMenu($('btn-more'), [
    { label: `파일 위치 열기 (${FM})`, fn: () => api.open(encodeKeepKorean(baseName(S.doc.path)), S.doc.id, true).catch((e) => toast(e.message, { error: true })) },
    { label: '내보내기 (PDF·Word·ODT)…', fn: exportDialog },
    { label: '이전 버전…', fn: historyDialog },
    { label: '이 노트를 오른쪽에 띄워 두기', fn: async () => { if (await flush()) rpane.show(S.doc.id); } },
    { label: '연결 전체 보기…', fn: relationsDialog },
    { label: '참조 노트까지 태그 넣기…', fn: refTagsDialog },
    { label: inBasket(S.doc.id) ? `바구니에서 빼기 (${K('Alt+B')})` : `바구니에 담기 (${K('Alt+B')})`, fn: () => toggleBasket() },
    { label: `메모 달기 (고른 문장, 없으면 노트 전체: ${K('Alt+M')})`, fn: () => memo.addHere() },
    { label: `고른 부분을 새 문서로 빼기… (${K('Ctrl+Alt+M')})`, fn: extractDialog },
    { label: `메일용 복사 (고른 부분만: ${K('Ctrl+Alt+E')})`, fn: () => mailCopy(true) },
    { label: '제목 모두 접기', fn: () => ed.foldAll(true) },
    { label: '제목 모두 펴기', fn: () => ed.foldAll(false) },
    { label: '파일 경로 복사', fn: () => copyText(recordsPath(S.doc.path)) }, // Windows D:\…\notes\a.md · 맥 /Users/…/notes/a.md
    { label: '삭제 (휴지통 .trash 로 이동)', danger: true, fn: deleteDoc },
  ]);
});

// 메일용 복사: 고른 부분(문서 메뉴에서는 문서 전체)을 Outlook·메일·메신저에 붙여도 표·굵게·형광펜이 남게
async function mailCopy(wholeDoc) {
  if (!S.doc) return;
  const src = ed.mailSource(wholeDoc);
  toast('복사할 모양을 만드는 중…', { ms: 20000 });
  try {
    const { html, text, notes } = await buildMailHtml(src.frag, src.live);
    if (!(await copyHtml(html, text))) { toast('복사하지 못했습니다 — 브라우저가 클립보드를 막았습니다', { error: true }); return; }
    toast(`${src.part ? '고른 부분을' : '문서 본문을'} 메일용으로 복사했습니다 — 메일 쓰기 창에 ${K('Mod+V')}` + (notes.length ? ' · ' + notes.join(' · ') : ''), { ms: notes.length ? 8000 : 4000 });
  } catch (e) { toast('메일용 복사 실패: ' + e.message, { error: true }); }
}

async function copyText(t) {
  try { await navigator.clipboard.writeText(t); toast('복사했습니다: ' + t); return; } catch { /* 클립보드 API 가 막혔으면 예전 방식으로 */ }
  const ta = h('textarea', { style: 'position:fixed;left:-9999px;top:0' }, t);
  (document.querySelector('.modal') || document.body).append(ta); // 대화상자 안이면 그 안에 (포커스가 갇혀 있어도 되게)
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  toast(ok ? '복사했습니다: ' + t : `복사하지 못했습니다 — 직접 복사하세요: ${t}`, { ms: ok ? undefined : 8000 });
}

async function deleteDoc() {
  const d = S.doc;
  if (!(await confirmDialog('문서 삭제', `"${d.title || '제목 없음'}" 문서를 records/.trash 폴더로 옮깁니다. 필요하면 그 폴더에서 되살릴 수 있습니다.`, '삭제', true))) return;
  clearTimeout(S.timer);
  S.dirty.clear();
  try {
    await api.remove(d.id);
    S.doc = null;
    $('doc-inner').hidden = true;
    $('backlinks').hidden = true;
    hideTrashView();
    showToday();
    navGo({ v: 'today' }, { replace: true }); // 지운 문서 자리를 오늘 보기로 바꿈
    document.title = '기록';
    toast('삭제했습니다 (.trash 로 이동)');
    refreshAll();
  } catch (e) { toast('삭제 실패: ' + e.message, { error: true }); }
}

// ---------- 링크 열기 ----------
/** 노트 링크가 가리키는 문서 id (기록 폴더의 노트가 아니거나 없으면 null) */
async function linkedDocId(href, from = S.doc.path) {
  if (isExternal(href) || href.startsWith('#')) return null;
  const path = safeDecode(href.split('#')[0]);
  if (!/\.md$/i.test(path)) return null;
  const rel = joinRel(dirOf(from), path);
  const hit = S.items.find((i) => i.path === rel);
  const m = baseName(path).match(/^(\d{8}-\d{4}(?:-\d+)?)(?:_|\.md$)/);
  const id = hit?.id || m?.[1];
  if (id) {
    try { await api.get(id); return id; } catch { /* 아래에서 경로로 찾기 */ }
  }
  if (!rel) return null;
  return (await api.list({ folder: 'all' })).items.find((i) => i.path === rel)?.id || null;
}

/** 노트 링크를 오른쪽 칸에 (보던 노트는 그대로) */
async function openHrefRight(href) {
  try {
    const id = await linkedDocId(href);
    if (id) rpane.show(id); else toast('링크한 노트를 찾을 수 없습니다', { error: true });
  } catch (e) { toast('열 수 없습니다: ' + e.message, { error: true }); }
}
/** 오른쪽 칸 안의 링크: 노트는 오른쪽에서, 파일·웹은 평소처럼. d = 오른쪽에 띄운 문서 */
async function rpaneLink(href, d) {
  if (!href || href.startsWith('#')) return;
  if (/^https?:|^mailto:/i.test(href)) { window.open(href, '_blank', 'noopener'); return; }
  try {
    const id = await linkedDocId(href, d.path);
    if (id) { rpane.show(id); return; }
    const file = safeDecode(href.split('#')[0]);
    if (/\.ics$/i.test(file)) { icsDialog(href, d.id); return; }
    if (/\.md$/i.test(file)) { // 기록 폴더 밖 md 보기는 편집 칸 자리에 뜬다
      toast('기록 폴더 밖 문서는 오른쪽에 띄울 수 없습니다', { action: { label: '왼쪽에서 보기', fn: () => openExtMd(href, d.id) } });
      return;
    }
    const r = await api.open(href, d.id);
    toast(r.mode === 'select' ? `실행 파일이라 ${FM}에서 위치만 열었습니다` : '열었습니다: ' + r.opened);
  } catch (e) { toast('열 수 없습니다: ' + e.message, { error: true }); }
}

/** 노트·웹 링크를 새 탭에서 열기 (보던 노트는 그대로) */
async function openHrefTab(href) {
  if (/^https?:/i.test(href)) { window.open(href, '_blank', 'noopener'); return; }
  try {
    const id = await linkedDocId(href);
    if (id) window.open(`${location.pathname}#${id}`, '_blank', 'noopener');
    else toast('링크한 노트를 찾을 수 없습니다', { error: true });
  } catch (e) { toast('열 수 없습니다: ' + e.message, { error: true }); }
}

async function openHref(href, { editor = false } = {}) {
  if (!href) return;
  if (/^https?:|^mailto:/i.test(href)) { window.open(href, '_blank', 'noopener'); return; }
  const docId = S.doc?.id;
  const isMd = /\.md$/i.test(safeDecode(href.split('#')[0]));
  const noteId = await linkedDocId(href);
  if (noteId) return openDoc(noteId);
  if (!(await save())) { /* 저장 실패해도 열기는 진행 */ }
  // 일정 파일(.ics): 일정 목록 → 일지에 넣기·구글 캘린더에 추가 (편집기로 열기면 기본 프로그램으로)
  if (/\.ics$/i.test(safeDecode(href.split('#')[0])) && !editor && !href.startsWith('#')) { icsDialog(href, docId); return; }
  // 기록 폴더 밖 md: 앱 안에서 읽기 전용으로 보기 (고치려면 [편집기로 열기])
  if (isMd && !editor && !href.startsWith('#')) { openExtMd(href, docId); return; }
  try {
    const r = await api.open(href, docId);
    toast(r.mode === 'select' ? `실행 파일이라 ${FM}에서 위치만 열었습니다` : '열었습니다: ' + r.opened);
  } catch (e) { toast('열 수 없습니다: ' + e.message, { error: true }); }
}

/** 링크 → 복사할 글자: 메일은 주소만, 웹은 그대로, 파일·폴더는 이 PC 의 경로 (file:// 을 풀고, 기록 폴더 안 상대 링크는 전체 경로로) */
function hrefToCopyText(href, docPath = S.doc?.path || 'notes/x.md') {
  if (/^mailto:/i.test(href)) return safeDecode(href.slice(7).split('?')[0]);
  if (/^https?:/i.test(href)) return href;
  if (/^file:/i.test(href)) {
    let u;
    try { u = new URL(href); } catch { return safeDecode(href); }
    const p = safeDecode(u.pathname);
    if (u.host) return `\\\\${u.host}${p.replaceAll('/', '\\')}`; // file://서버/공유/… → \\서버\공유\…
    if (/^\/[A-Za-z]:/.test(p)) return p.slice(1).replaceAll('/', '\\'); // file:///D:/… → D:\…
    return p; // 맥·리눅스 /Users/…
  }
  const plain = safeDecode(href.split('#')[0]);
  if (/^[A-Za-z]:[\\/]/.test(plain) || plain.startsWith('\\\\') || plain.startsWith('/')) return plain;
  const rel = joinRel(dirOf(docPath), plain); // 기록 폴더 기준 (attachments/견적서.xlsx …)
  return rel == null ? plain : (recordsPath(rel) || plain);
}
/** 기록 폴더 기준 경로(notes/a.md) → 이 PC의 전체 경로. Windows 는 D:\…\notes\a.md, 맥은 /Users/…/notes/a.md */
function recordsPath(rel) {
  const root = String(S.meta.settings?.records_root || S.meta.settings?.records_dir || '');
  if (!root) return '';
  const win = /^[A-Za-z]:|^\\\\/.test(root);
  const sep = win ? '\\' : '/';
  return root.replace(/[\\/]+$/, '') + sep + (win ? rel.replaceAll('/', '\\') : rel);
}
async function copyHref(href) {
  const text = hrefToCopyText(href);
  if (await copyText2(text)) toast('복사했습니다: ' + text, { ms: 4000 });
  else toast('복사하지 못했습니다', { error: true });
}

/** 링크된 바깥 파일의 사본을 attachments/ 에 두고, 링크가 있는 줄 바로 아래에 `💾 [이름](…)` (원래 링크는 그대로).
 *  내용이 같은 사본이 이미 있으면 그 파일을 링크. 20MB 넘으면 확인, 100MB 넘으면 서버가 막음 */
async function copyLinkBelow(href, pos) {
  const doc = S.doc;
  if (!doc) return;
  let r;
  try {
    r = await api.copyLink(doc.id, href, false);
    if (r.need_confirm) {
      const ok = await confirmDialog('큰 파일 사본', `${(r.size / 1048576).toFixed(1)}MB 파일입니다. 사본은 노트 백업 저장소에도 올라가 저장소가 커집니다. 그래도 사본을 만들까요?`, '사본 만들기');
      if (!ok) return;
      r = await api.copyLink(doc.id, href, true);
    }
  } catch (e) { toast('사본을 만들지 못했습니다: ' + e.message, { error: true }); return; }
  if (S.doc?.id !== doc.id) { toast(`사본은 만들었지만 문서가 바뀌어 링크는 넣지 않았습니다: ${r.rel}`); return; }
  const put = ed.insertCopyBelow(href, pos, '💾 ', r.name, r.link);
  toast(!put ? '바로 아래에 이미 같은 사본 링크가 있습니다'
    : r.reused ? `내용이 같은 사본이 이미 있어 그 파일을 링크했습니다: ${r.rel}` : `사본을 만들어 링크 아래에 넣었습니다: ${r.rel}`);
}

// 웹페이지 → PDF (app/webpdf.py): attachments/ 에 저장하고 링크 아래에 '💾' 줄
let webPdfBusy = false;
async function webPdfBelow(href, pos) {
  const doc = S.doc;
  if (!doc) return;
  if (webPdfBusy) { toast('다른 웹페이지를 PDF로 저장하는 중입니다'); return; }
  webPdfBusy = true;
  toast('웹페이지를 PDF로 저장하는 중… (보통 10초 안팎, 그동안 계속 쓰셔도 됩니다)', { ms: 150000 });
  try {
    const r = await api.webPdf(doc.id, href, ed.linkText(href, pos));
    const open = { action: { label: '열어 보기', fn: () => api.open(r.rel).catch((e) => toast(e.message, { error: true })) }, ms: 10000 };
    if (S.doc?.id !== doc.id) { toast(`PDF는 저장했지만 문서가 바뀌어 링크는 넣지 않았습니다: ${r.rel}`, open); return; }
    const put = ed.insertCopyBelow(href, pos, '💾 ', r.name, r.link);
    toast(put ? `PDF로 저장해 링크 아래에 넣었습니다: ${r.rel}` : `PDF로 저장했습니다 (원래 링크를 찾지 못해 링크는 넣지 않음): ${r.rel}`, open);
  } catch (e) { toast('PDF로 저장하지 못했습니다: ' + e.message, { error: true }); } finally { webPdfBusy = false; }
}

// ---------- 큰 파일 나눠서 백업 (app/split.py) ----------
// 노트 백업(GitHub)은 100MB 넘는 파일을 받지 않는다 → 사용자가 고른 파일만 같은 폴더의 <이름>.나눔/ 에 90MB 조각으로.
// 원본은 그대로(백업에서는 계속 빠짐). from: { href, pos } 이면 문서의 그 링크 아래에 '🧩' 조각 폴더 링크 줄
async function splitDialog(target, docId, from = {}) {
  let inf;
  try { inf = await api.splitInfo(target, docId); } catch (e) { toast(e.message, { error: true }); return; }
  const mb = (n) => `${(n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0)}MB`;
  const small = inf.size <= inf.limit;
  const linkCb = h('input', { type: 'checkbox', checked: true });
  const ex = inf.existing;
  openDialog({
    title: '나눠서 백업',
    width: '520px',
    body: h('div', { class: 'form' },
      h('div', {}, h('b', {}, inf.name), ` (${mb(inf.size)})`),
      small ? h('div', { class: 'hint' }, '95MB 를 넘지 않아 나누지 않아도 그대로 백업됩니다.') : h('div', { class: 'hint' },
        inf.compress ? `zip 으로 압축한 뒤 ${inf.part_mb}MB 조각으로 나눕니다 (최대 ${inf.parts_est}개).`
          : `이미 압축된 형식이라 다시 압축하지 않고 ${inf.part_mb}MB 조각 ${inf.parts_est}개로 자릅니다.`,
        ` 같은 폴더의 "${inf.name}.나눔" 폴더에 들어가고, 원본은 그대로 둡니다(원본은 계속 백업에서 빠짐).`),
      small ? null : h('div', { class: 'hint' }, `⚠ 조각은 노트 백업 저장소에 ${inf.compress ? '최대 ' : '약 '}${mb(inf.size)} 더해지고, 나중에 지워도 저장소 기록에는 남습니다(저장소 크기가 줄지 않음). 7-Zip·반디집으로도 풀 수 있습니다.`),
      ex ? h('div', { class: 'hint' }, `이미 나눈 조각이 있습니다 (${fmtDate(ex.made)}, ${ex.parts}개${ex.stale ? ' · 그 뒤로 원본이 바뀜' : ''}). 다시 나누면 새 조각으로 바꿉니다.`) : null,
      !small && from.href ? h('label', { class: 'check' }, linkCb, ' 문서의 이 링크 아래에 조각 폴더 링크(🧩) 넣기') : null),
    buttons: [{ label: '닫기' }, small ? null : {
      label: ex ? '다시 나누기' : '나누기', primary: true,
      onClick: async () => {
        toast(`나누는 중… (${mb(inf.size)}, 잠시 걸립니다)`, { ms: 600000 });
        let r;
        try { r = await api.split(target, docId); } catch (e) { toast('나누지 못했습니다: ' + e.message, { error: true }); return false; }
        let put = false;
        if (from.href && linkCb.checked && S.doc?.id === docId) put = ed.insertCopyBelow(from.href, from.pos, '🧩 ', `${r.name} 조각 ${r.parts}개`, r.link);
        toast(`${r.parts}조각으로 나눴습니다 (${mb(r.bytes)}) — 다음 백업 때 올라갑니다: ${r.rel}` + (put ? ' · 링크를 넣었습니다' : ''),
          { ms: 8000, action: { label: '폴더 열기', fn: () => api.open(r.rel, null, true).catch((e) => toast(e.message, { error: true })) } });
        await from.after?.();
      },
    }].filter(Boolean),
  });
}

async function joinParts(target, docId) {
  if (!(await confirmDialog('원래 파일로 합치기', '조각을 합쳐 원래 파일을 조각 폴더 옆에 되살립니다. 같은 이름의 파일이 이미 있으면 내용이 같을 때는 그대로 두고, 다르면 "(되살림)"을 붙인 새 이름으로 만듭니다.', '합치기'))) return;
  toast('합치는 중…', { ms: 600000 });
  try {
    const r = await api.splitJoin(target, docId);
    toast(r.existed ? `이미 같은 원래 파일이 있습니다: ${r.rel}` : `되살렸습니다 (내용 확인됨): ${r.rel}`,
      { ms: 8000, action: { label: '폴더 열기', fn: () => api.open(r.rel, null, true).catch((e) => toast(e.message, { error: true })) } });
  } catch (e) { toast('합치지 못했습니다: ' + e.message, { error: true, ms: 10000 }); }
}

/** 링크 대상이 있는 폴더를 탐색기(Finder)로 열고 그 파일(폴더)을 선택 */
async function revealHref(href) {
  try {
    const r = await api.open(href, S.doc?.id, true);
    toast(r.missing ? `파일은 없어 폴더만 열었습니다: ${r.opened}` : `${FM}에서 위치를 열었습니다: ` + r.opened);
  } catch (e) { toast('열 수 없습니다: ' + e.message, { error: true }); }
}

// ---------- 일정 파일(.ics) → 일지 · 구글 캘린더 ----------
// 회의 초대 등 .ics 의 일정을 골라 그날 일지 `## 메모` 에 `- 14:00~15:00 [일정] 제목 (장소)` 로 넣고(원본 링크 함께),
// 줄마다 [구글 캘린더에 추가 ↗] 는 구글 캘린더 '새 일정' 화면을 내용 채워 연다 (로그인 설정 없이 [저장]만)
function icsWhen(e) {
  const d = (x) => `${Number(x.slice(5, 7))}/${Number(x.slice(8, 10))}(${'일월화수목금토'[new Date(x + 'T00:00').getDay()]})`;
  const end = e.end_date !== e.date ? ` ~ ${d(e.end_date)}` : '';
  return e.allday ? `${d(e.date)}${end} 종일` : `${d(e.date)} ${e.start}${e.end ? '~' + e.end : ''}${end}`;
}
function icsPanel(events, onToDaily, note = '') {
  const picks = new Set(events.map((_, i) => i));
  const prep = h('input', { type: 'checkbox' });
  const wrap = h('div', { class: 'ics-panel' });
  for (const [i, e] of events.entries()) {
    const cb = h('input', { type: 'checkbox', checked: true, 'aria-label': e.title });
    cb.addEventListener('change', () => { if (cb.checked) picks.add(i); else picks.delete(i); });
    wrap.append(h('div', { class: 'ics-ev' },
      onToDaily ? cb : null,
      h('div', { class: 'ics-main' },
        h('div', { class: 'ics-title' }, e.title, e.repeat ? h('span', { class: 'ics-rep' }, `${e.repeat} 반복`) : null),
        h('div', { class: 'ics-when' }, icsWhen(e), e.location ? ` · ${e.location}` : ''),
        e.description ? h('div', { class: 'ics-desc' }, e.description) : null),
      h('button', { class: 'outline small', title: '구글 캘린더의 새 일정 화면을 내용 채워 엽니다 ([저장]을 눌러야 들어감)', onclick: () => window.open(e.google_url, '_blank', 'noopener') }, '구글 캘린더에 추가 ↗')));
  }
  if (onToDaily) {
    const go = h('button', { class: 'primary small' }, '고른 일정을 일지에 넣기');
    go.addEventListener('click', async () => {
      if (!picks.size) { toast('일지에 넣을 일정을 고르세요', { error: true }); return; }
      go.disabled = true;
      try { await onToDaily([...picks], prep.checked); } catch (e) { toast('일지에 넣지 못했습니다: ' + e.message, { error: true }); } finally { go.disabled = false; }
    });
    wrap.append(h('div', { class: 'ics-foot' }, go, h('label', { class: 'check' }, prep, '"…준비" 할 일도 넣기 (마감 = 일정 날)')));
  }
  if (note) wrap.append(h('div', { class: 'hint' }, note));
  return wrap;
}
function icsDoneToast(res) {
  const days = [...new Map(res.days.map((d) => [d.id, d])).values()];
  const msg = res.added ? `일지 ${days.length}곳에 일정을 넣었습니다` + (res.skipped ? ` (이미 있던 ${res.skipped}건은 건너뜀)` : '') : '이미 일지에 있는 일정입니다';
  toast(msg, days.length === 1 ? { action: { label: '일지 열기', fn: () => openDoc(days[0].id) } } : {});
  loadMeta();
  loadList();
}
async function icsDialog(href, docId) {
  let r;
  try { r = await api.icsEvents(href, docId); } catch (e) { toast('일정 파일을 읽지 못했습니다: ' + e.message, { error: true }); return; }
  let dlg = null;
  const panel = icsPanel(r.events, async (picks, prep) => {
    const res = await api.icsToDaily(href, docId, picks, prep);
    dlg?.close();
    icsDoneToast(res);
  }, docId ? '일지 줄과 준비 할 일에 이 노트를 출처로 링크합니다 (노트에는 일지가 백링크로 보임). 같은 날·시간·제목의 일정이 이미 있으면 건너뜁니다.'
    : '기록 폴더 밖 파일이면 attachments 에 사본을 두고 일지에서 링크합니다.');
  dlg = openDialog({
    title: `일정 파일 — ${r.name}`, width: '640px', body: panel,
    buttons: [{ label: '파일 열기', onClick: async () => { try { await api.open(href, docId); } catch (e) { toast(e.message, { error: true }); } } }, { label: '닫기' }],
  });
}

// ---------- 붙여넣기·드래그 파일 ----------
// 본문 밖에 파일을 떨어뜨리면 브라우저가 그 파일을 열어 버려(앱 화면을 벗어남) 막는다
window.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
// inbox 를 보고 있을 때 파일을 끌어 오면 화면에 '여기에 놓으면 inbox 에' 표시 (dragenter/leave 는 안쪽 요소마다 불려 개수로 셈)
let fileDragDepth = 0;
const isFileDrag = (e) => e.dataTransfer?.types?.includes('Files');
const inInbox = () => document.body.classList.contains('inbox-mode');
window.addEventListener('dragenter', (e) => { if (!isFileDrag(e)) return; fileDragDepth += 1; document.body.classList.toggle('inbox-drag', inInbox()); });
window.addEventListener('dragleave', (e) => { if (!isFileDrag(e)) return; fileDragDepth = Math.max(0, fileDragDepth - 1); if (!fileDragDepth) document.body.classList.remove('inbox-drag'); });
window.addEventListener('drop', (e) => {
  fileDragDepth = 0;
  document.body.classList.remove('inbox-drag');
  if (!isFileDrag(e) || e.defaultPrevented) return;
  e.preventDefault();
  if (inInbox()) { addToInbox([...e.dataTransfer.files]); return; }
  toast(S.doc ? '파일은 문서 본문 위에 놓아야 첨부됩니다' : '먼저 문서를 열고 본문 위에 파일을 놓으세요', { error: true });
});

// ---------- inbox 에 파일 넣기 (끌어다 놓기 · [+ 파일 넣기]) · inbox 폴더 열기 ----------
async function addToInbox(files) {
  const real = files.filter((f) => f.size > 0 || f.type); // 폴더를 끌어 오면 크기 0·종류 없음으로 들어옴
  if (!real.length) { toast('폴더는 넣을 수 없습니다. 파일을 골라 넣으세요', { error: true }); return; }
  let r;
  try { r = await api.inboxUpload(real); } catch (e) { toast('inbox 에 넣지 못했습니다: ' + e.message, { error: true }); return; }
  const n = r.added.length;
  if (n) toast(`inbox 에 ${n}개 넣었습니다` + (r.errors.length ? ` · 못 넣음 ${r.errors.length}: ${r.errors.slice(0, 2).join(' / ')}` : ''), { error: !!r.errors.length, ms: 6000 });
  else toast('넣지 못했습니다: ' + r.errors.slice(0, 2).join(' / '), { error: true });
  await Promise.all([loadMeta(), loadList()]);
  if (n && !inboxSel) openInbox(r.added[0].name); // 아무것도 안 보고 있으면 첫 파일을 바로 미리 보기
}
$('ib-folder').addEventListener('click', async () => {
  try { const r = await api.inboxOpenFolder(); toast('inbox 폴더를 열었습니다: ' + r.path); } catch (e) { toast(e.message, { error: true }); }
});
$('ib-add').addEventListener('click', async () => {
  const files = await chooseLocalFiles('');
  if (files.length) addToInbox(files);
});
async function handleFiles(files) {
  if (!S.doc) return;
  const docId = S.doc.id;
  const attached = [];
  let failed = false;
  if (files.some((f) => !f.size && !f.type)) {
    toast('폴더는 첨부할 수 없습니다. 폴더 링크는 /폴더 명령을 쓰세요', { error: true });
    files = files.filter((f) => f.size || f.type);
    if (!files.length) return;
  }
  const total = files.reduce((a, f) => a + f.size, 0);
  toast(`업로드 중… (${files.length}개, ${(total / 1048576).toFixed(1)}MB)`, { ms: 120000 });
  for (const f of files) {
    const isImage = /^image\//.test(f.type);
    try {
      const r = await api.upload(isImage ? 'image' : 'file', f, docId);
      if (S.doc?.id !== docId) return;
      if (isImage) ed.insertImage(r.link, '');
      else { ed.insertLink(r.name, r.link); attached.push(r); }
    } catch (e) { failed = true; toast(`${f.name || '파일'} 저장 실패: ${e.message}`, { error: true }); }
  }
  if (!attached.length && !failed) toast('저장했습니다', { ms: 1500 });
  if (attached.length) {
    toast(`첨부 ${attached.length}개를 attachments/에 저장했습니다`, {
      action: {
        label: '실행 취소',
        fn: async () => {
          ed.removeLinks(attached.map((a) => a.link));
          for (const a of attached) await api.removeFile(a.rel).catch(() => {});
          toast('첨부를 취소했습니다');
        },
      },
    });
  }
}

function chooseLocalFiles(accept, multiple = true) {
  return new Promise((resolve) => {
    const inp = h('input', { type: 'file', accept, multiple });
    inp.addEventListener('change', () => resolve([...inp.files]));
    inp.click();
  });
}

// ---------- `/` 명령 중 대화상자·선택이 필요한 것 ----------
async function runCommand(id) {
  const rect = ed.caretRect();
  switch (id) {
    case 'codeLang':
      openPicker({
        rect, placeholder: '코드 언어 (Enter: 선택, Esc: 없음)',
        load: async (q) => CODE_LANGS.filter((l) => l.includes(q.toLowerCase())).map((l) => ({ label: l || '(언어 없음)', value: l })),
        onPick: (it) => { ed.setLang(it.value); },
        onClose: () => ed.focus(),
      });
      break;
    case 'page':
      pagePicker(rect, false);
      break;
    case 'mention':
      mentionPicker(rect);
      break;
    case 'newpage':
      pagePicker(rect, true);
      break;
    case 'extract':
      extractDialog();
      break;
    case 'notememo':
      memo.addNote();
      break;
    case 'mailcopy':
      mailCopy(false);
      break;
    case 'newfile':
      newFileFlow(rect);
      break;
    case 'basket':
      basketDialog({ insert: true });
      break;
    case 'pages':
      multiLinkDialog();
      break;
    case 'symbol': {
      let recent = [];
      try { recent = JSON.parse(localStorage.getItem('recent_symbols') || '[]'); } catch { /* 없는 셈 */ }
      openPicker({
        rect, placeholder: '기호 이름 (예: 화살표, 도씨, 제곱미터, 동그라미)', emptyText: '맞는 기호가 없습니다',
        grid: { describe: (it) => `${it.ch}  ${it.name}${it.key ? ` · 본문에서 ${it.key} 를 쳐도 됩니다` : ''}` },
        load: async (q) => findSymbols(q, recent, koMatch).map((x) => ({ ...x, label: x.ch })),
        onPick: (it) => {
          ed.insertText(it.ch);
          try { localStorage.setItem('recent_symbols', JSON.stringify(pushRecent(recent, it.ch))); } catch { /* 이번만 */ }
        },
        onClose: () => ed.focus(),
      });
      break;
    }
    case 'template':
      openPicker({
        rect, placeholder: '템플릿 선택',
        load: async (q) => S.meta.templates.filter((t) => !q || jamo(t.name).includes(jamo(q))).map((t) => ({ label: t.name, sub: t.type, value: t.name })),
        onPick: async (it) => {
          const { body } = await api.templateBody(it.value);
          ed.insertMarkdown(body);
        },
        onClose: () => ed.focus(),
      });
      break;
    case 'image': {
      const files = await chooseLocalFiles('image/*');
      if (files.length) handleFiles(files); else ed.focus();
      break;
    }
    case 'attach': {
      const files = await chooseLocalFiles('');
      if (files.length) handleFiles(files); else ed.focus();
      break;
    }
    case 'link':
      webLinkDialog(ed.selectedText(), '');
      break;
    case 'imagelink':
      imageUrlDialog();
      break;
    case 'date':
      datePicker(rect);
      break;
    case 'due':
      duePicker(rect);
      break;
    case 'tag':
      // 명령 글자를 지운 편집기가 한 박자 늦게 포커스를 가져가므로 그 뒤에 옮긴다
      setTimeout(() => { $('tag-input').focus(); $('tag-input').scrollIntoView({ block: 'nearest' }); }, 80);
      break;
    case 'editLink': {
      const a = ed.linkAttrs();
      if (!a) return;
      if (/^file:/i.test(a.href)) localLinkDialog(/\/$/.test(a.href) ? 'folder' : 'file', a);
      else webLinkDialog(a.text, a.href, true);
      break;
    }
    case 'file':
    case 'folder':
      localLinkDialog(id);
      break;
    default:
  }
}

// 달력 팝업: 고른 날짜(YYYY-MM-DD), [지우기]면 '', 취소면 undefined
function pickDate(rect, { value = nowStrings().today, clearable = false, okLabel = '확인' } = {}) {
  return new Promise((resolve) => {
    const inp = h('input', { type: 'date', value });
    const ok = h('button', { class: 'primary' }, okLabel);
    const clear = clearable ? h('button', { class: 'link-btn' }, '지우기') : null;
    const pop = h('div', { class: 'pop date-pop' }, inp, ok, clear);
    document.body.append(pop);
    pop.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - 300))}px`;
    pop.style.top = `${Math.min(rect.bottom + 4, window.innerHeight - 60)}px`;
    let done = false;
    const close = (v) => {
      if (done) return;
      done = true;
      pop.remove();
      document.removeEventListener('mousedown', outside, true);
      resolve(v);
    };
    const outside = (e) => { if (!pop.contains(e.target)) close(undefined); };
    ok.addEventListener('click', () => close(inp.value || undefined));
    clear?.addEventListener('click', () => close(''));
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); close(inp.value || undefined); }
      if (e.key === 'Escape') { e.preventDefault(); close(undefined); }
    });
    setTimeout(() => {
      document.addEventListener('mousedown', outside, true);
      inp.focus();
      try { inp.showPicker?.(); } catch { /* 지원 안 하는 브라우저 */ }
    }, 0);
  });
}

// /날짜: 고른 날짜를 커서 자리에
async function datePicker(rect) {
  const v = await pickDate(rect, { okLabel: '넣기' });
  if (v) ed.insertText(v); else ed.focus();
}

// /마감 · 할 일 막대의 [📅 마감일]: 이 할 일 줄 끝에 `📅 날짜` (이미 있으면 바꿈)
async function duePicker(rect) {
  const cur = ed.currentDue();
  const v = await pickDate(rect, { value: cur || nowStrings().today, clearable: !!cur, okLabel: '정하기' });
  if (v === undefined) { ed.focus(); return; }
  ed.setDue(v);
}

// /이미지링크: 웹 이미지 주소를 그림으로 넣는다 (파일은 받지 않고 주소만 저장)
function imageUrlDialog() {
  const url = h('input', { class: 'mono', placeholder: 'https://…/그림.png', autofocus: true });
  const alt = h('input', { placeholder: '설명 (선택)' });
  openDialog({
    title: '웹 이미지 넣기',
    body: h('div', { class: 'form' }, field('이미지 주소', url), field('설명', alt),
      h('div', { class: 'hint' }, '그림 파일을 기록 폴더에 받지 않고 주소만 저장합니다. 원래 사이트에서 그림이 지워지면 보이지 않습니다.')),
    buttons: [{ label: '취소', onClick: () => { ed.focus(); } }, {
      label: '넣기', primary: true,
      onClick: () => {
        const u = url.value.trim();
        if (!/^https?:\/\/\S+$/i.test(u)) { toast('http:// 또는 https:// 로 시작하는 주소를 넣으세요', { error: true }); return false; }
        ed.insertImage(u, alt.value.trim());
        return true;
      },
    }],
  });
}

// 사람 언급 팝업: `@`를 치면 지금까지 나온 사람(@이름)을 많이 나온 순으로, 이름·초성으로 찾고 Enter.
// 없는 이름은 "새 사람"으로 그대로 넣는다. Esc 로 닫으면 '@'만 남는다
async function mentionPicker(rect) {
  let people = [];
  try { people = (await api.people()).items; } catch { /* 목록 없이도 새 이름은 넣을 수 있음 */ }
  openPicker({
    rect,
    placeholder: '사람 이름 (Enter: 넣기, Esc: @만 남김)',
    emptyText: '이름을 입력하세요',
    load: async (q) => {
      q = q.trim().replace(/^@/, '');
      const hits = people.filter((p) => koMatch(p.name, q) || (p.card && [p.card.company, ...p.card.aliases].some((v) => v && koMatch(v, q)))).slice(0, 20)
        .map((p) => ({ label: '@' + p.name, sub: [p.card ? cardLine(p.card) : '', p.count ? `문서 ${p.count}개` : '카드만'].filter(Boolean).join(' · '), name: p.name }));
      const valid = /^[0-9A-Za-z\uac00-\ud7a3_][0-9A-Za-z\uac00-\ud7a3_.\-]{0,29}$/.test(q);
      if (q && valid && !people.some((p) => p.name === q)) hits.push({ html: `<span class="new-page">+ 새 사람</span> @${escapeHtml(q)}`, sub: '처음 쓰는 이름', name: q });
      return hits;
    },
    onPick: (it) => ed.insertText(it.name + ' '),
    onClose: () => ed.focus(),
  });
}

// 문서 링크 팝업
// - `[[` · /문서링크(/page): 기존 문서 검색 → 링크
// - /새문서링크(/newpage): 맨 위 "+ 새 문서 '제목'" → 새 문서(빈문서)를 만들고 지금 문서에 링크 (노션의 새 페이지처럼).
//   아래에는 비슷한 기존 문서도 보여 줘 같은 문서를 또 만드는 일을 줄인다
function pagePicker(rect, createFirst) {
  const fromDoc = S.doc;
  if (!fromDoc) return;
  const selected = ed.selectedText().trim();
  openPicker({
    rect,
    initial: createFirst ? selected : '',
    placeholder: createFirst ? '새 문서 제목 입력 후 Enter' : '문서 제목·내용 검색',
    emptyText: '일치하는 문서 없음',
    hint: createFirst ? '' : '검색어를 바꿔도 체크는 남습니다 · 태그·기간으로 많이 고르려면 /문서여러개',
    multi: createFirst ? null : {
      key: (it) => it.doc?.id ?? null,
      onPickMany: (items) => insertDocLinks(items.map((x) => x.doc), fromDoc),
      extra: () => {
        const b = h('button', { type: 'button', class: 'link-btn pk-format' });
        const paint = () => { const f = LINK_FORMATS.find((x) => x.key === linkFormat()); b.textContent = `모양: ${f.label}`; b.title = `여러 개 넣는 모양 — ${f.title} (눌러서 바꾸기)`; };
        b.addEventListener('mousedown', (e) => {
          e.preventDefault(); // 검색칸 포커스 유지
          const i = LINK_FORMATS.findIndex((x) => x.key === linkFormat());
          setLinkFormat(LINK_FORMATS[(i + 1) % LINK_FORMATS.length].key);
          paint();
        });
        paint();
        return b;
      },
    },
    load: async (q) => {
      const r = await api.list({ q, folder: 'all', sort: 'updated' });
      const linked = createFirst ? null : linkedDocPaths(fromDoc);
      const docs = r.items.filter((i) => i.id !== fromDoc.id).slice(0, 30).map((i) => ({
        html: i.title_html || escapeHtml(i.title || '(제목 없음)'), label: i.title,
        sub: createFirst ? '기존 문서에 링크' : (linked?.has(i.path) ? '이미 링크 · ' : '') + shortTime(i.updated), doc: i,
      }));
      if (!createFirst) return docs;
      const title = q.trim();
      const create = {
        create: true,
        html: title ? `<span class="new-page">+ 새 문서</span> "${escapeHtml(title)}"` : '<span class="new-page">+ 새 문서</span> <span class="muted">— 제목을 입력하세요</span>',
        sub: '만들고 링크',
      };
      return [create, ...(title ? docs.slice(0, 8) : [])];
    },
    onPick: async (it, q) => {
      if (!it.create) {
        ed.insertLink(it.doc.title || baseName(it.doc.path), encodeKeepKorean(relPath(dirOf(fromDoc.path), it.doc.path)));
        return;
      }
      const title = (q || '').trim();
      if (!title) { toast('새 문서 제목을 입력하세요', { error: true }); ed.focus(); return; }
      try {
        const d = await api.create('빈문서', title);
        if (S.doc !== fromDoc) return;
        ed.insertLink(d.title || title, encodeKeepKorean(relPath(dirOf(fromDoc.path), d.path)));
        toast(`새 문서 "${d.title || title}"를 만들고 링크했습니다`, { action: { label: '열기', fn: () => openDoc(d.id) } });
        loadList();
        loadMeta();
      } catch (e) { toast('새 문서 만들기 실패: ' + e.message, { error: true }); }
    },
    onClose: () => ed.focus(),
  });
}

// ---------- 문서 링크 여러 개 ----------
// `[[` 창에서 Tab 으로 체크(A) · /문서여러개 큰 창(B) → 하나면 글 안 링크, 여러 개면 고른 모양(목록·줄마다·한 줄에)으로
// 넣는 모양은 두 창이 함께 쓰고 이 PC에 기억 (바구니는 늘 목록)
const LINK_FORMATS = [
  { key: 'list', label: '목록', title: '• 글머리 목록으로 한 줄에 하나씩' },
  { key: 'lines', label: '줄마다', title: '글머리 없이 한 줄에 하나씩 (Enter 로 친 것처럼 줄마다 문단)' },
  { key: 'inline', label: '한 줄에', title: '한 줄에 쉼표로 이어서 (문장 안에)' },
];
function linkFormat() { try { const f = localStorage.getItem('link_format'); return LINK_FORMATS.some((x) => x.key === f) ? f : 'list'; } catch { return 'list'; } }
function setLinkFormat(f) { try { localStorage.setItem('link_format', f); } catch { /* 이번만 */ } }
function linkFormatSelect() {
  return h('select', { 'aria-label': '넣는 모양' }, ...LINK_FORMATS.map((f) => h('option', { value: f.key, selected: f.key === linkFormat(), title: f.title },
    f.label + (f.key === 'list' ? ' (•)' : f.key === 'lines' ? ' (글머리 없이)' : ' (쉼표로)'))));
}
/** 문서 링크 md: summary 이면 " — 상태 · 요약" 을 붙임 (한 줄에 모양은 붙이지 않음) */
function docLinkListMd(docs, target, summary = false, format = 'list') {
  const esc = (t) => String(t || '').replace(/([\\[\]])/g, '\\$1');
  const one = (d) => {
    const href = encodeKeepKorean(relPath(dirOf(target.path), d.path));
    const extra = summary && format !== 'inline' ? [d.status, (d.summary || '').replace(/\s+/g, ' ').trim()].filter(Boolean).join(' · ') : '';
    return `[${esc(d.title || '제목 없음')}](${href})${extra ? ' — ' + extra : ''}`;
  };
  if (format === 'inline') return docs.map(one).join(', '); // (편집기에 넣을 때는 insertLinks 로 글 안에)
  if (format === 'lines') return docs.map(one).join('\n\n'); // 줄마다 문단 — 손으로 Enter 친 것과 같은 간격
  return docs.map((d) => '- ' + one(d)).join('\n');
}
/** 지금 편집 중인 글에 이미 링크된 문서 경로(기록 폴더 기준) */
function linkedDocPaths(fromDoc) {
  const out = new Set();
  const md = ed.getMarkdown() || '';
  const base = dirOf(fromDoc.path);
  for (const m of md.matchAll(/\]\(([^)\s]+\.md)(?:#[^)]*)?\)/g)) {
    let href = m[1];
    try { href = decodeURIComponent(href); } catch { /* 그대로 */ }
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
    const parts = (base ? base.split('/') : []);
    for (const seg of href.split('/')) { if (seg === '..') parts.pop(); else if (seg && seg !== '.') parts.push(seg); }
    out.add(parts.join('/'));
  }
  return out;
}
function insertDocLinks(docs, fromDoc, { summary = false, format = linkFormat() } = {}) {
  if (S.doc !== fromDoc) { toast('문서가 바뀌어 넣지 않았습니다', { error: true }); return false; }
  docs = docs.filter((d) => d && d.id !== fromDoc.id);
  if (!docs.length) return false;
  if (docs.length === 1 && !summary) {
    ed.insertLink(docs[0].title || baseName(docs[0].path), encodeKeepKorean(relPath(dirOf(fromDoc.path), docs[0].path)));
  } else {
    if (format === 'inline') ed.insertLinks(docs.map((d) => ({ text: d.title || baseName(d.path), href: encodeKeepKorean(relPath(dirOf(fromDoc.path), d.path)) })));
    else ed.insertMarkdown(docLinkListMd(docs, fromDoc, summary, format) + '\n');
    toast(`문서 링크 ${docs.length}개를 넣었습니다`, { action: { label: '되돌리기', fn: () => ed.editor.commands.undo() } });
  }
  return true;
}

/** /문서여러개: 검색·태그·기간으로 거르고 체크해서 한 번에 링크 (개수 제한 없음) */
function multiLinkDialog() {
  const fromDoc = S.doc;
  if (!fromDoc) return;
  let opts = { summary: false };
  try { opts = { ...opts, ...JSON.parse(localStorage.getItem('multilink_opts') || '{}') }; } catch { /* 기본 */ }
  const chosen = new Map();
  let rows = [];
  let last = -1;
  const q = h('input', { type: 'search', placeholder: '제목·본문 검색 (비우면 전체)', autocomplete: 'off', 'aria-label': '문서 검색' });
  const tagSel = h('select', { 'aria-label': '태그' }, h('option', { value: '' }, '태그 전체'),
    ...(S.meta.tags || []).map((t) => h('option', { value: t.tag }, `#${t.tag} (${t.count})`)));
  const perSel = h('select', { 'aria-label': '기간 (수정일)' }, ...[['', '기간 전체'], ['7', '최근 7일'], ['30', '최근 30일'], ['90', '최근 90일'], ['365', '최근 1년']].map(([v, l]) => h('option', { value: v }, l)));
  const sortSel = h('select', { 'aria-label': '정렬' }, h('option', { value: 'updated' }, '수정일 ↓'), h('option', { value: 'created' }, '생성일 ↓'), h('option', { value: 'title' }, '제목'));
  const onlySel = h('input', { type: 'checkbox' });
  const sumCb = h('input', { type: 'checkbox', checked: opts.summary });
  const fmtSel = linkFormatSelect();
  const sumLbl = h('label', { class: 'check' }, sumCb, ' 상태·요약 한 줄 함께');
  const paintFmt = () => { const inl = fmtSel.value === 'inline'; sumCb.disabled = inl; sumLbl.classList.toggle('muted', inl); sumLbl.title = inl ? '한 줄에 이어 넣을 때는 붙이지 않습니다' : ''; };
  fmtSel.addEventListener('change', () => { setLinkFormat(fmtSel.value); paintFmt(); });
  paintFmt();
  const info = h('span', { class: 'muted ml-info' });
  const list = h('div', { class: 'ml-list', tabindex: '-1' });
  const allBtn = h('button', { type: 'button', class: 'link-btn' }, '보이는 것 모두 고르기');
  const noneBtn = h('button', { type: 'button', class: 'link-btn' }, '모두 풀기');
  const goLabel = () => (chosen.size ? `${chosen.size}개 넣기` : '넣기');
  const paintFoot = () => {
    const btn = list.closest('.modal')?.querySelector('.modal-foot button.primary');
    if (btn) { btn.textContent = goLabel(); btn.disabled = !chosen.size; }
    const shown = rows.length;
    const onCnt = rows.filter((d) => chosen.has(d.id)).length;
    info.textContent = `${shown}건${shown >= 1000 ? '+' : ''} · 고름 ${chosen.size}개${chosen.size && onCnt !== chosen.size ? ` (여기 안 보이는 것 ${chosen.size - onCnt}개)` : ''}`;
    allBtn.textContent = shown && onCnt === shown ? '보이는 것 모두 풀기' : '보이는 것 모두 고르기';
    allBtn.disabled = !shown;
    noneBtn.disabled = !chosen.size;
  };
  const draw = () => {
    const linked = linkedDocPaths(fromDoc);
    list.innerHTML = '';
    if (!rows.length) list.append(h('div', { class: 'hint pad' }, onlySel.checked ? '고른 문서가 없습니다' : '조건에 맞는 문서가 없습니다'));
    rows.forEach((d, i) => {
      const cb = h('input', { type: 'checkbox', checked: chosen.has(d.id), tabindex: '-1' });
      const row = h('label', { class: 'ml-row' + (chosen.has(d.id) ? ' on' : '') },
        cb,
        h('div', { class: 'ml-main' },
          h('div', { class: 'ml-t' }, d.title || '(제목 없음)'),
          h('div', { class: 'muted ml-sub' }, [linked.has(d.path) ? '이미 링크' : '', d.status, (d.tags || []).slice(0, 3).map((t) => '#' + t).join(' '), shortTime(d.updated)].filter(Boolean).join(' · '))));
      cb.addEventListener('click', (e) => {
        if (e.shiftKey && last >= 0 && last !== i) { // Shift+클릭: 사이를 한꺼번에
          const on = cb.checked;
          for (let j = Math.min(last, i); j <= Math.max(last, i); j++) { if (on) chosen.set(rows[j].id, rows[j]); else chosen.delete(rows[j].id); }
        } else if (cb.checked) chosen.set(d.id, d); else chosen.delete(d.id);
        last = i;
        if (onlySel.checked && !cb.checked) { reload(); return; }
        for (const [j, r] of [...list.querySelectorAll('.ml-row')].entries()) { const on = chosen.has(rows[j].id); r.classList.toggle('on', on); r.querySelector('input').checked = on; }
        paintFoot();
      });
      list.append(row);
    });
    paintFoot();
  };
  let seq = 0;
  const reload = async () => {
    const my = ++seq;
    if (onlySel.checked) { rows = [...chosen.values()]; last = -1; draw(); return; }
    const days = Number(perSel.value);
    const from = days ? new Date(Date.now() - days * 86400000).toISOString().slice(0, 10) : '';
    try {
      const r = await api.list({ q: q.value.trim(), tags: tagSel.value ? [tagSel.value] : [], folder: 'all', sort: sortSel.value, date_from: from });
      if (my !== seq) return;
      rows = r.items.filter((d) => d.id !== fromDoc.id);
    } catch (e) { if (my !== seq) return; rows = []; toast('문서 목록을 읽지 못했습니다: ' + e.message, { error: true }); }
    last = -1;
    draw();
  };
  let t = null;
  q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(reload, 200); });
  for (const el of [tagSel, perSel, sortSel, onlySel]) el.addEventListener('change', reload);
  allBtn.addEventListener('click', () => {
    const allOn = rows.length && rows.every((d) => chosen.has(d.id));
    for (const d of rows) { if (allOn) chosen.delete(d.id); else chosen.set(d.id, d); }
    if (onlySel.checked) reload(); else draw();
  });
  noneBtn.addEventListener('click', () => { chosen.clear(); if (onlySel.checked) reload(); else draw(); });
  openDialog({
    title: '문서 여러 개 링크', width: 'min(760px, 94vw)',
    body: h('div', { class: 'form ml' },
      h('div', { class: 'ml-filters' }, q, tagSel, perSel, sortSel),
      h('div', { class: 'ml-bar' }, info, h('label', { class: 'check' }, onlySel, ' 고른 것만 보기'), allBtn, noneBtn),
      list,
      h('div', { class: 'bk-opts' }, h('label', { class: 'check' }, '넣는 모양 ', fmtSel), sumLbl),
      h('div', { class: 'hint' }, `"${fromDoc.title || '제목 없음'}" 문서의 커서 자리에 고른 순서대로 넣습니다 — 넣는 모양: 목록(•) · 줄마다(글머리 없이) · 한 줄에(쉼표로, [[ 창의 [모양] 단추와 같은 설정). 검색어·태그·기간을 바꿔도 고른 것은 남습니다. Shift+클릭으로 사이를 한꺼번에 고를 수 있습니다.`)),
    buttons: [
      { label: '취소' },
      { label: '넣기', primary: true, onClick: () => {
        if (!chosen.size) { toast('넣을 문서를 고르세요', { error: true }); return false; }
        try { localStorage.setItem('multilink_opts', JSON.stringify({ summary: sumCb.checked })); } catch { /* 이번만 */ }
        const docs = [...chosen.values()];
        return insertDocLinks(docs, fromDoc, { summary: sumCb.checked, format: fmtSel.value });
      } },
    ],
  });
  reload();
  setTimeout(() => q.focus(), 0);
}

// ---------- /새로만들기: 탐색기의 '새로 만들기'처럼 빈 파일·내 양식·폴더를 만들고 노트에 링크 ----------
// 종류 고르기 → 이름·위치(기록 폴더 attachments · 최근 폴더 · 찾아보기) → 서버가 복사해 만듦(덮어쓰지 않음) → 커서 자리에 링크
const NEWFILE_DIRS = 'newfile_dirs';
const newfileDirs = () => { try { return JSON.parse(localStorage.getItem(NEWFILE_DIRS) || '[]'); } catch { return []; } };
function rememberNewfileDir(d) {
  try { localStorage.setItem(NEWFILE_DIRS, JSON.stringify([d, ...newfileDirs().filter((x) => x !== d)].slice(0, 5))); } catch { /* 기억 못 해도 됨 */ }
}
async function newFileFlow(rect) {
  const fromDoc = S.doc;
  if (!fromDoc) return;
  let k;
  try { k = await api.newfileKinds(); } catch (e) { toast('새로 만들기 목록을 읽지 못했습니다: ' + e.message, { error: true }); return; }
  openPicker({
    rect, placeholder: '새로 만들 종류 — Word·엑셀·PowerPoint·내 양식·폴더', emptyText: '맞는 종류 없음',
    hint: '내 양식: 기록 폴더 templates/files 에 양식 파일(견적서.xlsx·보고서.hwp 등)을 넣으면 맨 위에 나옵니다',
    load: async (q) => k.items.filter((it) => !q || koMatch(it.label, q) || (it.ext && it.ext.includes(q.toLowerCase())))
      .map((it) => ({
        html: `${FILE_ICON[it.key === 'folder' ? 'folder' : it.ext.slice(1)] || '📦'} ${escapeHtml(it.label)}`,
        label: it.label, sub: it.group === '내 양식' ? `내 양식 ${it.ext}` : it.ext || '폴더', it,
      })),
    onPick: (x) => newFileDialog(x.it, fromDoc, k),
    onClose: () => ed.focus(),
  });
}
function newFileDialog(it, fromDoc, k) {
  const isDir = it.key === 'folder';
  const ymd = nowStrings().today.replace(/-/g, '');
  const base = (fromDoc.title || '').replace(/[\\/:*?"<>|]/g, '').trim().replace(/\s+/g, '_'); // 노트 파일 이름 규칙처럼 띄어쓰기 → _
  const name = h('input', { value: isDir ? (base || '새 폴더') : `${base || it.label}_${ymd}`, placeholder: isDir ? '폴더 이름' : '파일 이름' });
  const loc = h('select', { 'aria-label': '만들 위치' });
  const fill = (sel) => {
    loc.innerHTML = '';
    loc.append(h('option', { value: 'attachments' }, '기록 폴더 첨부 (attachments) — 노트 백업에 함께, 다른 PC에서도 열림'));
    for (const d of newfileDirs()) loc.append(h('option', { value: d }, d));
    loc.append(h('option', { value: '?' }, '이 PC의 폴더 고르기…'));
    loc.value = sel || 'attachments';
  };
  fill();
  let last = 'attachments';
  loc.addEventListener('focus', () => { last = loc.value; });
  loc.addEventListener('change', async () => {
    if (loc.value !== '?') { last = loc.value; tip(); return; }
    loc.value = last;
    let p;
    try { p = (await api.pick('folder', newfileDirs()[0] || null)).path; } catch (e) { toast('폴더 선택 창을 열지 못했습니다: ' + e.message, { error: true }); return; }
    if (p) { rememberNewfileDir(p); fill(p); last = p; tip(); }
  });
  let openAfter = true;
  try { openAfter = localStorage.getItem('newfile_open') !== '0'; } catch { /* 기본 켬 */ }
  const openCb = h('input', { type: 'checkbox', checked: openAfter });
  const tipEl = h('div', { class: 'hint' });
  const tip = () => {
    tipEl.textContent = loc.value === 'attachments'
      ? '기록 폴더의 attachments 에 만들고 노트에는 상대 경로로 링크합니다. 노트 백업에 함께 올라가 다른 PC에서도 열 수 있습니다.'
      : '이 PC 폴더에 만들고 노트에는 그 경로(file:///…)로 링크합니다. 다른 PC에서는 그 경로가 없으면 링크가 끊긴 것으로 보입니다.';
  };
  tip();
  const dlg = openDialog({
    title: `${FILE_ICON[isDir ? 'folder' : it.ext.slice(1)] || '📦'} 새로 만들기 — ${it.label}`,
    body: h('div', { class: 'form' },
      field(isDir ? '폴더 이름' : `이름 (${it.ext} 는 자동으로 붙음)`, name),
      field('위치', loc),
      h('label', { class: 'check' }, openCb, isDir ? ` 만든 뒤 ${FM}에서 열기` : ' 만든 뒤 기본 프로그램으로 열기'),
      tipEl,
      h('div', { class: 'hint' }, '같은 이름이 있으면 덮어쓰지 않고 "이름 (2)"로 만듭니다. ',
        h('button', { class: 'link-btn', onclick: () => api.newfileTemplateDir().catch((e) => toast(e.message, { error: true })) }, '내 양식 폴더 열기'))),
    buttons: [{ label: '취소' }, {
      label: '만들기', primary: true,
      onClick: async () => {
        if (S.doc !== fromDoc) return true;
        let r;
        try { r = await api.newfile(it.key, name.value, loc.value === '?' ? 'attachments' : loc.value); } catch (e) { toast(e.message, { error: true }); return false; }
        try { localStorage.setItem('newfile_open', openCb.checked ? '1' : '0'); } catch { /* 이번만 */ }
        if (loc.value !== 'attachments' && loc.value !== '?') rememberNewfileDir(loc.value);
        const href = r.rel ? encodeKeepKorean(relPath(dirOf(fromDoc.path), r.rel)) : fileUrl(r.path);
        if (S.doc === fromDoc) ed.insertLink(r.name, href);
        if (openCb.checked) openHref(href);
        toast(`${r.is_dir ? '폴더를' : '파일을'} 만들고 링크했습니다: ${r.name}`, {
          ms: 8000,
          action: { label: '되돌리기', fn: async () => {
            if (S.doc === fromDoc) ed.removeLinks([href]);
            let u;
            try { u = await api.newfileUndo(r.path, r.mtime, r.size); } catch (e) { toast('되돌리지 못했습니다: ' + e.message, { error: true }); return; }
            toast(u.removed ? '만든 것을 지우고 링크를 뺐습니다' : `링크는 뺐습니다 — ${u.reason}`);
          } },
        });
        return true;
      },
    }],
  });
  name.focus();
  name.select();
  return dlg;
}

// ---------- 연결 전체 보기 ----------
// 이 문서를 참조하는 문서 · 이 문서가 참조하는 문서(+없는 문서) · 이 문서와 그 참조 문서들이 링크한 파일·폴더(한 단계).
// 자주 쓰는 '참조하는 문서'만 하단에 늘 보이고, 나머지는 필요할 때 이 창으로 (문서 메뉴 ⋯ · 하단 버튼 · Ctrl+P >)
const REL_OPTS = 'rel_opts';
function relationsDialog() {
  const fromDoc = S.doc;
  if (!fromDoc) return;
  let opts = { images: false, web: false };
  try { opts = { ...opts, ...JSON.parse(localStorage.getItem(REL_OPTS) || '{}') }; } catch { /* 기본 */ }
  const body = h('div', { class: 'rel-view' }, h('div', { class: 'hint pad' }, '연결을 찾는 중…'));
  const imgCb = h('input', { type: 'checkbox', checked: opts.images });
  const webCb = h('input', { type: 'checkbox', checked: opts.web });
  let dlg;
  const goDoc = (id) => { dlg.close(); openDoc(id); };
  // 날짜 칸: 생성 · 수정(며칠 전), 이 문서를 고친 뒤 바뀌었으면 ●
  const dateCell = (x) => (x.updated || x.created ? h('span', { class: 'rel-dates' + (x.newer ? ' newer' : ''), title: (x.newer ? '이 문서를 마지막으로 고친 뒤 바뀌었습니다\n' : '') + describeTitle({ ...x, kind: x.kind || 'doc' }) },
    x.newer ? h('b', { class: 'rel-newer' }, '●') : null,
    x.created ? h('span', { class: 'muted' }, `생성 ${shortDay(x.created)}`) : null,
    x.updated ? h('span', {}, `${x.kind === 'folder' ? '안쪽 수정' : '수정'} ${shortDay(x.updated)}`, h('span', { class: 'muted' }, ` · ${relDay(x.updated)}`)) : null) : null);
  const docRow = (d, withDates = false) => h('a', { class: 'rel-doc', href: '#' + encodeURIComponent(d.id), 'data-peek-id': d.id, onclick: (e) => { e.preventDefault(); goDoc(d.id); } },
    h('span', { class: 'rel-t' }, d.title || d.path || '(제목 없음)'), d.status ? statusBadge(d.status) : null,
    withDates ? dateCell(d) : d.updated ? h('span', { class: 'muted rel-when' }, shortTime(d.updated)) : null);
  let sortBy = 'name';
  try { sortBy = localStorage.getItem('rel_sort') || 'name'; } catch { /* 이름순 */ }
  const sortSel = h('select', { class: 'rel-sort', 'aria-label': '정렬' },
    ...[['name', '이름순'], ['updated', '수정일순 (최근 먼저)'], ['created', '생성일순 (최근 먼저)']].map(([v, l]) => h('option', { value: v, selected: sortBy === v }, l)));
  const sorted = (arr) => (sortBy === 'name' ? arr : [...arr].sort((a, b) => (b[sortBy] || '').localeCompare(a[sortBy] || '')));
  const sec = (title, n, ...rows) => h('section', { class: 'rel-sec' }, h('div', { class: 'rel-head' }, title, h('span', { class: 'cnt' }, n)), ...rows);
  const fileRow = (f) => {
    const href = f.kind === 'web' ? f.path : fileUrl(f.path);
    const icon = f.kind === 'folder' ? '📁' : f.kind === 'web' ? '🌐' : f.kind === 'image' ? '🖼' : fileIcon(f.name);
    const st = f.exists === false ? h('span', { class: 'rel-bad', title: '대상이 없습니다 (옮겨졌거나 지워짐)' }, '⚠ 없음')
      : f.exists == null ? h('span', { class: 'muted', title: '네트워크 드라이브 등이라 확인하지 못했습니다' }, '확인 못 함') : null;
    const from = f.from.map((x) => (x.id === fromDoc.id ? '이 문서' : x.title || '(제목 없음)')).join(' · ');
    const btn = (label, fn, title) => h('button', { class: 'link-btn', title: title || '', onclick: fn }, label);
    return h('div', { class: 'rel-file' + (f.exists === false ? ' missing' : '') },
      h('span', { class: 'rel-ico' }, icon),
      h('div', { class: 'rel-fmain' },
        h('div', {}, h('span', { class: 'rel-fname', title: f.path }, f.name), st, f.kind !== 'web' ? dateCell(f) : null),
        h('div', { class: 'muted rel-from', title: f.path }, `${from}  ·  ${f.rel || f.path}`)),
      h('div', { class: 'rel-acts' }, ...[
        f.exists !== false ? btn(f.kind === 'folder' ? '열기' : f.kind === 'web' ? '새 창' : '열기', () => (f.kind === 'web' ? window.open(href, '_blank', 'noopener') : openHref(href))) : null,
        f.kind !== 'web' && f.kind !== 'folder' ? btn('폴더 열기', () => revealHref(href), `${FM}에서 이 파일이 있는 폴더 열기`) : null,
        f.exists !== false && /\.(xlsx|xlsm|csv|tsv)$/i.test(f.name) ? btn('미리 보기', () => previewSheet(href), '앱 안에서 표로 보기 (값만)') : null,
        btn(f.kind === 'web' ? '주소 복사' : '경로 복사', () => copyText(f.path)),
      ].filter(Boolean)));
  };
  const load = async () => {
    let r, sim = [];
    try {
      [r, sim] = await Promise.all([api.relations(fromDoc.id, { images: imgCb.checked, web: webCb.checked }), similarDocs(fromDoc.id).catch(() => [])]);
    } catch (e) { body.innerHTML = ''; body.append(h('div', { class: 'warn' }, '연결을 읽지 못했습니다: ' + e.message)); return; }
    body.innerHTML = '';
    const inRec = r.files.filter((f) => f.rel && f.kind !== 'web');
    const outside = r.files.filter((f) => !f.rel && f.kind !== 'web');
    const webs = r.files.filter((f) => f.kind === 'web');
    const none = (t) => h('div', { class: 'hint pad' }, t);
    body.append(
      sec('이 문서를 참조하는 문서', r.backlinks.length, ...(r.backlinks.length ? r.backlinks.map(docRow) : [none('없음')])),
      sec('이 문서가 참조하는 문서', r.outlinks.length + r.missing.length,
        ...sorted(r.outlinks).map((d) => docRow(d, true)),
        ...r.missing.map((m) => h('div', { class: 'rel-doc missing', title: m.target }, h('span', { class: 'rel-t' }, m.rel.split('/').pop()), h('span', { class: 'rel-bad' }, '⚠ 없는 문서'))),
        ...(r.outlinks.length + r.missing.length ? [] : [none('없음 — 본문에서 [[ 로 다른 문서를 링크하면 여기에 나옵니다')])),
      sec('내용이 비슷한 문서 — 링크는 없지만 글이 비슷한 것', sim.length,
        ...(sim.length ? sim.map((d) => h('a', { class: 'rel-doc', href: '#' + encodeURIComponent(d.id), 'data-peek-id': d.id, onclick: (e) => { e.preventDefault(); goDoc(d.id); } },
          h('span', { class: 'rel-t' }, d.title || '(제목 없음)'), d.status ? statusBadge(d.status) : null,
          d.shared_tags.length ? h('span', { class: 'bl-tags' }, d.shared_tags.map((t) => '#' + t).join(' ')) : null,
          d.updated ? h('span', { class: 'muted rel-when' }, shortTime(d.updated)) : null)) : [none('충분히 비슷한 문서가 없습니다')])),
      sec('파일 · 폴더 (이 문서 + 참조하는 문서들)', r.files.length,
        h('div', { class: 'rel-opts' }, h('label', { class: 'check' }, imgCb, ' 그림 포함'), h('label', { class: 'check' }, webCb, ' 웹 링크 포함'), sortSel),
        ...(r.files.length ? [] : [none('링크한 파일·폴더가 없습니다')]),
        inRec.length ? h('div', { class: 'rel-group' }, `기록 폴더 안 (${inRec.length})`) : null, ...sorted(inRec).map(fileRow),
        outside.length ? h('div', { class: 'rel-group' }, `PC의 다른 위치 (${outside.length})`) : null, ...sorted(outside).map(fileRow),
        webs.length ? h('div', { class: 'rel-group' }, `웹 주소 (${webs.length})`) : null, ...webs.map(fileRow),
        r.truncated ? none('파일이 많아 앞 500개만 보여 줍니다') : null));
  };
  const onOpt = () => {
    try { localStorage.setItem(REL_OPTS, JSON.stringify({ images: imgCb.checked, web: webCb.checked })); } catch { /* 이번만 */ }
    load();
  };
  sortSel.addEventListener('change', () => { sortBy = sortSel.value; try { localStorage.setItem('rel_sort', sortBy); } catch { /* 이번만 */ } load(); });
  imgCb.addEventListener('change', onOpt);
  webCb.addEventListener('change', onOpt);
  dlg = openDialog({
    title: `연결 전체 보기 — ${fromDoc.title || '제목 없음'}`, width: 'min(860px, 94vw)',
    body: h('div', { class: 'form' }, body,
      h('div', { class: 'hint' }, '한 단계까지 봅니다: 이 문서와, 이 문서가 바로 참조하는 문서들의 링크. 저장하지 않은 고침은 저장 뒤에 반영됩니다. ',
        '날짜는 화면에만 보입니다 — 폴더는 안쪽 파일 중 가장 최근에 바뀐 때, ● 는 이 문서를 마지막으로 고친 뒤 바뀐 것.')),
    buttons: [{ label: '닫기', primary: true }],
  });
  load();
}

// ---------- 참조 노트까지 태그 넣기: 이 노트 → 참조한 노트 → 그 노트가 참조한 노트… 를 단계별로 보고 골라서 ----------
// 태그는 더하기만 하고 수정일은 그대로 둔다. 일지·기간 정리는 꺼 둔 채 보이고 그 안의 참조는 따라가지 않는다 (서버 ref_tree)
async function refTagsDialog() {
  if (!S.doc || !(await flush())) return; // 방금 쓴 링크까지 따라가게 먼저 저장
  const doc = S.doc;
  let tree;
  try { tree = await api.refTree(doc.id); } catch (e) { toast('참조한 노트를 읽지 못했습니다: ' + e.message, { error: true }); return; }
  const { items } = tree;
  const deepest = Math.max(...items.map((d) => d.depth));
  const picked = new Map();
  let depth = 2;
  let tags = [];
  let dlg;
  const isOn = (d) => picked.get(d.id) ?? defaultOn(d);
  const list = h('div', { class: 'rel-view reft-list' });
  const sum = h('div', { class: 'hint', 'aria-live': 'polite' });
  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': '범위' });
  const RANGES = [[1, '바로 참조한 노트'], [2, '2단계까지'], [Infinity, '끝까지']];
  // 입력칸에 쓰던 태그는 다른 곳을 누를 때 들어간다. 그때 바로 다시 그리면 누르던 줄이 바뀌어 클릭이 사라지므로, 손을 뗀 뒤에 그린다
  let down = false;
  let late = false;
  const field = tagField('넣을 태그 (여러 개 가능, 새 이름도 됨)', [], { onChange: (v) => { tags = v; if (down) late = true; else if (dlg) paint(); } });
  const mine = (doc.tags || []).filter((t) => !APP_TAGS.includes(t));
  const mineRow = h('div', { class: 'bulk-chips reft-mine' });
  function paintMine() {
    mineRow.replaceChildren(h('span', { class: 'hint' }, mine.length ? '이 노트의 태그:' : '이 노트에는 태그가 없습니다 — 아래에 입력하세요'),
      ...mine.map((t) => h('button', { type: 'button', class: 'chip' + (tags.includes(t) ? ' on' : ''), 'data-k': 'tag:' + t, 'aria-pressed': String(tags.includes(t)),
        onclick: () => field.set(tags.includes(t) ? tags.filter((x) => x !== t) : [...tags, t]) }, '#' + t)));
  }
  const row = (d) => {
    const has = tags.length > 0 && !missingTags(d, tags).length;
    const why = d.special ? '일지·기간 정리' : d.ai ? 'AI 결과물' : '';
    const from = d.depth > 0 ? `참조한 곳: ${d.from.join(' · ')}` : '';
    return h('label', { class: 'reft-row' + (has ? ' has' : '') },
      h('input', { type: 'checkbox', checked: isOn(d) && !has, disabled: has, 'data-k': 'doc:' + d.id, onchange: (e) => { picked.set(d.id, e.target.checked); paint(); } }),
      h('span', { class: 'reft-main' },
        h('span', { class: 'reft-t', 'data-peek-id': d.id }, d.title || '(제목 없음)'),
        h('span', { class: 'muted reft-sub', title: from }, [d.tags.map((t) => '#' + t).join(' ') || '태그 없음', from].filter(Boolean).join('  ·  '))),
      has ? h('span', { class: 'muted reft-note' }, '이미 있음') : why ? h('span', { class: 'muted reft-note' }, why) : null);
  };
  function paint() {
    const shown = inRange(items, depth);
    const top = list.scrollTop;
    const focus = dlg?.el.contains(document.activeElement) ? document.activeElement.dataset.k : ''; // 다시 그려도 키보드 자리는 그대로
    paintMine();
    seg.replaceChildren(...RANGES.map(([n, label]) => h('button', { type: 'button', class: depth === n ? 'on' : '', 'data-k': 'range:' + n, 'aria-pressed': String(depth === n),
      onclick: () => { depth = n; paint(); } }, `${label} (${inRange(items, n).length - 1})`)));
    const levels = [...new Set(shown.map((d) => d.depth))];
    list.replaceChildren(...levels.map((n) => {
      const rows = shown.filter((d) => d.depth === n);
      const free = rows.filter((d) => !tags.length || missingTags(d, tags).length);
      const all = free.length > 0 && free.every(isOn);
      return h('section', { class: 'rel-sec' },
        h('div', { class: 'rel-head' }, n === 0 ? '이 노트' : n === 1 ? '1단계 — 이 노트가 참조' : `${n}단계`,
          n > 0 && free.length > 1 ? h('button', { type: 'button', class: 'link-btn', 'data-k': 'all:' + n, onclick: () => { for (const d of free) picked.set(d.id, !all); paint(); } }, all ? '모두 풀기' : '모두 고르기') : null),
        ...rows.map(row));
    }), ...(deepest === 0 ? [h('div', { class: 'hint pad' }, '참조한 노트가 없습니다 — 본문에서 [[ 로 다른 노트를 링크하면 여기에 나옵니다')] : []));
    list.scrollTop = top;
    if (focus) [...dlg.el.querySelectorAll('[data-k]')].find((x) => x.dataset.k === focus)?.focus({ preventScroll: true });
    const n = tagChanges(items, depth, picked, tags).length;
    sum.textContent = (tags.length ? (n ? `${n}개 노트에 새로 붙습니다.` : '새로 붙을 노트가 없습니다.') : '넣을 태그를 고르거나 입력하세요.')
      + ' 기존 태그와 수정일은 그대로 둡니다.' + (tree.truncated ? ` 참조가 많아 가까운 ${tree.max}개까지만 보여 줍니다.` : '');
    const btn = dlg?.el.querySelector('.modal-foot .primary');
    if (btn) btn.textContent = n ? `${n}개 노트에 넣기` : '넣기';
  }
  const apply = async () => {
    const want = field.get();
    const bad = want.filter((t) => APP_TAGS.includes(t));
    if (bad.length) { toast(`#${bad[0]} 은(는) 앱이 만드는 문서에 쓰는 태그라 넣을 수 없습니다`, { error: true }); return false; }
    const changes = tagChanges(items, depth, picked, want);
    if (!changes.length) { toast(want.length ? '새로 붙을 노트가 없습니다' : '넣을 태그를 고르거나 입력하세요'); return false; }
    return runTagChanges(changes, (r) => `태그 ${want.map((t) => '#' + t).join(' ')} — ${r.done.length}개 노트에 넣었습니다`, true);
  };
  dlg = openDialog({
    title: `참조 노트까지 태그 넣기 — ${doc.title || '제목 없음'}`, width: 'min(720px, 94vw)',
    body: h('div', { class: 'form reft' }, mineRow, field.el, seg, list, sum),
    buttons: [{ label: '취소' }, { label: '넣기', primary: true, onClick: apply }],
  });
  dlg.el.addEventListener('mousedown', () => {
    down = true;
    window.addEventListener('mouseup', () => setTimeout(() => { down = false; if (late) { late = false; paint(); } }, 0), { once: true });
  }, true);
  paint();
  if (mine.length) setTimeout(() => mineRow.querySelector('.chip')?.focus(), 0); // 입력칸에 두면 태그 후보가 범위 단추를 가린다
}
/** 태그 바꾸기를 보내고 알림·화면 갱신. undo = [되돌리기] 를 붙임. 못 보냈으면 false (창을 닫지 않게) */
async function runTagChanges(changes, message, undo) {
  if (S.doc && changes.some((c) => c.id === S.doc.id) && !(await flush())) return false;
  let r;
  try { r = await api.changeTags(changes); } catch (e) { toast('태그를 바꾸지 못했습니다: ' + e.message, { error: true }); return false; }
  const back = undoChanges(r.done);
  toast(message(r) + (r.failed.length ? ` — 안 된 것 ${r.failed.length}개: ${r.failed[0].error}` : ''), {
    error: !!r.failed.length, ms: 12000,
    action: undo && back.length ? { label: '되돌리기', fn: () => runTagChanges(back, (x) => `되돌렸습니다 — ${x.done.length}개 노트에서 이번에 넣은 태그를 뺐습니다`, false) } : undefined,
  });
  if (S.doc && r.done.some((x) => x.id === S.doc.id)) {
    try { showDoc(await api.get(S.doc.id)); } catch { /* 목록만 새로 */ }
  }
  refreshAll();
  return true;
}

// ---------- 바구니: 정리 노트에 넣을 노트를 그때그때 담아 두었다가 한 번에 링크 목록으로 ----------
// 문서 메뉴 ⋯ '바구니에 담기' · Alt+B(맥 ⌥B) → 사이드바 '🧺 바구니 n' · Ctrl+P > → 정리 노트에서 /바구니 로 넣기.
// 이 PC(브라우저)에만 기억한다 (id·담은 때). 제목·경로·상태·요약은 넣을 때 새로 읽어 이름이 바뀌어도 맞음
const BASKET_KEY = 'basket';
function basketItems() { try { return JSON.parse(localStorage.getItem(BASKET_KEY) || '[]'); } catch { return []; } }
function setBasket(list) {
  try { localStorage.setItem(BASKET_KEY, JSON.stringify(list)); } catch { toast('바구니를 기억하지 못했습니다 (브라우저 저장 공간)', { error: true }); }
  renderBasketBtn();
}
const inBasket = (id) => basketItems().some((x) => x.id === id);
function renderBasketBtn() {
  const b = $('btn-basket');
  if (!b) return;
  const n = basketItems().length;
  b.hidden = !n;
  b.textContent = `🧺 바구니 ${n}`;
}
function toggleBasket(d = S.doc) {
  if (!d) return;
  const list = basketItems();
  if (list.some((x) => x.id === d.id)) {
    setBasket(list.filter((x) => x.id !== d.id));
    toast(`바구니에서 뺐습니다: ${d.title || '제목 없음'}`);
    return;
  }
  setBasket([...list, { id: d.id, title: d.title || '', at: new Date().toISOString() }]);
  toast(`바구니에 담았습니다 (${list.length + 1}개): ${d.title || '제목 없음'}`, { action: { label: '바구니 보기', fn: () => basketDialog() } });
}
// 담은 노트의 지금 정보 (지워진 노트는 gone)
async function basketDocs() {
  return Promise.all(basketItems().map(async (x) => {
    try { const d = await api.get(x.id); return { ...x, doc: d }; } catch { return { ...x, gone: true }; }
  }));
}
/** 바구니 창. 문서가 열려 있으면 [지금 문서에 넣기] (insert=true 이면 /바구니 에서 연 것) */
async function basketDialog({ insert = false } = {}) {
  const target = S.doc;
  const list = h('div', { class: 'bk-list' }, h('div', { class: 'hint pad' }, '읽는 중…'));
  let opts = { summary: true, clear: true };
  try { opts = { ...opts, ...JSON.parse(localStorage.getItem('basket_opts') || '{}') }; } catch { /* 기본 */ }
  const sumCb = h('input', { type: 'checkbox', checked: opts.summary });
  const clearCb = h('input', { type: 'checkbox', checked: opts.clear });
  let rows = [];
  let dlg;
  const draw = async () => {
    rows = await basketDocs();
    list.innerHTML = '';
    if (!rows.length) { list.append(h('div', { class: 'hint pad' }, `바구니가 비어 있습니다. 노트를 보다가 문서 메뉴 ⋯ → "바구니에 담기" 또는 ${K('Alt+B')} 로 담으세요.`)); return; }
    rows.forEach((x, i) => {
      const d = x.doc;
      const move = (dir) => { const l = basketItems(); const j = i + dir; if (j < 0 || j >= l.length) return; [l[i], l[j]] = [l[j], l[i]]; setBasket(l); draw(); };
      list.append(h('div', { class: 'bk-row' + (x.gone ? ' gone' : '') + (target && d?.id === target.id ? ' self' : '') },
        h('span', { class: 'bk-no' }, String(i + 1)),
        h('div', { class: 'bk-main' },
          x.gone ? h('span', { class: 'bk-t' }, `${x.title || x.id} — 지워졌거나 찾을 수 없음`)
            : h('a', { class: 'bk-t', href: '#' + encodeURIComponent(d.id), onclick: (e) => { e.preventDefault(); dlg.close(); openDoc(d.id); } }, d.title || '(제목 없음)'),
          d ? h('span', { class: 'muted bk-sub' }, [d.status, d.summary || ''].filter(Boolean).join(' · ') || shortTime(d.updated)) : null,
          target && d?.id === target.id ? h('span', { class: 'muted bk-sub' }, '지금 문서 — 넣을 때 빠짐') : null),
        h('div', { class: 'bk-acts' },
          h('button', { class: 'link-btn', title: '위로', disabled: i === 0, onclick: () => move(-1) }, '↑'),
          h('button', { class: 'link-btn', title: '아래로', disabled: i === rows.length - 1, onclick: () => move(1) }, '↓'),
          h('button', { class: 'link-btn', title: '바구니에서 빼기', onclick: () => { setBasket(basketItems().filter((y) => y.id !== x.id)); draw(); } }, '빼기'))));
    });
  };
  const doInsert = async () => {
    if (!target || S.doc !== target) { toast('넣을 문서를 먼저 여세요', { error: true }); return false; }
    const docs = rows.filter((x) => x.doc && x.doc.id !== target.id).map((x) => x.doc);
    if (!docs.length) { toast('넣을 노트가 없습니다', { error: true }); return false; }
    try { localStorage.setItem('basket_opts', JSON.stringify({ summary: sumCb.checked, clear: clearCb.checked })); } catch { /* 이번만 */ }
    const md = docLinkListMd(docs, target, sumCb.checked);
    ed.insertMarkdown(md + '\n');
    const kept = basketItems();
    if (clearCb.checked) setBasket(kept.filter((x) => x.id === target.id || rows.every((r) => r.id !== x.id || !r.doc)));
    toast(`노트 ${docs.length}개를 링크 목록으로 넣었습니다` + (clearCb.checked ? ' — 바구니를 비웠습니다' : ''), clearCb.checked ? { action: { label: '바구니 되살리기', fn: () => setBasket(kept) } } : {});
    return true;
  };
  dlg = openDialog({
    title: '🧺 바구니', width: 'min(720px, 94vw)',
    body: h('div', { class: 'form' }, list,
      target ? h('div', { class: 'bk-opts' }, h('label', { class: 'check' }, sumCb, ' 상태·요약 한 줄 함께'), h('label', { class: 'check' }, clearCb, ' 넣은 뒤 바구니 비우기')) : null,
      h('div', { class: 'hint' }, target
        ? `"${target.title || '제목 없음'}" 문서의 커서 자리에 "- [제목](링크) — 상태 · 요약" 목록으로 넣습니다. 넣은 링크는 앱 문서 링크라 제목을 바꿔도 따라가고, 원래 노트의 "참조하는 문서"에 이 문서가 나옵니다.`
        : '정리 노트를 연 뒤 /바구니 를 입력하거나 이 창을 다시 열면 [넣기]가 나옵니다. 바구니는 이 PC(브라우저)에만 기억합니다.')),
    buttons: [
      { label: '모두 비우기', danger: true, closes: false, onClick: () => { if (!basketItems().length) return; const kept = basketItems(); setBasket([]); draw(); toast('바구니를 비웠습니다', { action: { label: '되돌리기', fn: () => { setBasket(kept); } } }); } },
      ...(target ? [{ label: insert ? '넣기' : '지금 문서에 넣기', primary: true, onClick: doInsert }] : [{ label: '닫기', primary: true }]),
    ],
  });
  draw();
}
$('btn-basket')?.addEventListener('click', () => basketDialog());
renderBasketBtn();
window.addEventListener('storage', (e) => { if (e.key === BASKET_KEY) renderBasketBtn(); }); // 다른 탭에서 담아도 숫자 맞춤

// ---------- 고른 부분을 새 문서로 빼기 ----------
// 일지 메모 등이 길어지면 고른 부분을 새 문서로 옮기고 원래 자리에는 그 문서 링크만 남긴다 (IDE의 Extract)
function extractDialog() {
  const fromDoc = S.doc;
  const sel = fromDoc && ed.selectionMarkdown();
  if (!sel || !sel.md) { toast('새 문서로 뺄 부분을 먼저 마우스나 Shift+화살표로 고르세요'); return; }
  const firstLine = (sel.text.split('\n').find((l) => l.trim()) || '').replace(/^\s*(#+|[-*+]|\d+[.)])\s+/, '').replace(/^\[[ xX]?\]\s*/, '').trim();
  const title = h('input', { value: firstLine.slice(0, 40), placeholder: '새 문서 제목' });
  const tags = fromDoc.tags || [];
  const keepTags = h('input', { type: 'checkbox', checked: tags.length > 0 });
  const lines = sel.md.split('\n').length;
  openDialog({
    title: '고른 부분을 새 문서로 빼기',
    body: h('div', { class: 'form' },
      field('제목', title),
      tags.length ? h('label', { class: 'check' }, keepTags, ` 지금 문서의 태그 그대로 (${tags.map((t) => '#' + t).join(' ')})`) : null,
      h('div', { class: 'hint' }, `고른 부분(${lines}줄)을 새 문서 본문으로 옮기고, 이 문서의 그 자리에는 새 문서 링크만 남깁니다. 마음에 들지 않으면 이 문서에서 ${K('Mod+Z')}로 되돌릴 수 있습니다(새 문서는 남음).`)),
    buttons: [{ label: '취소' }, {
      label: '새 문서로 빼기', primary: true,
      onClick: async () => {
        const t = title.value.trim();
        if (!t) { toast('새 문서 제목을 입력하세요', { error: true }); return false; }
        if (S.doc !== fromDoc) return true;
        let d;
        try {
          d = await api.create('빈문서', t, dirOf(fromDoc.path));
          d = await api.save(d.id, { title: t, body: sel.md + '\n', ...(keepTags.checked && tags.length ? { tags } : {}) });
        } catch (e) { toast('새 문서 만들기 실패: ' + e.message, { error: true }); return false; }
        if (S.doc !== fromDoc) return true;
        ed.replaceWithLink(sel.from, sel.to, d.title || t, encodeKeepKorean(relPath(dirOf(fromDoc.path), d.path)));
        await flush();
        toast(`"${d.title || t}" 새 문서로 옮기고 링크를 남겼습니다`, { action: { label: '열기', fn: () => openDoc(d.id) } });
        loadList();
        loadMeta();
        return true;
      },
    }],
  });
  title.focus();
  title.select();
}

function field(label, input, extra) {
  return h('label', { class: 'field' }, h('span', {}, label), extra ? h('div', { class: 'row' }, input, extra) : input);
}

function webLinkDialog(text, href, editing = false) {
  const url = h('input', { value: href, placeholder: 'https://…', autofocus: true });
  const name = h('input', { value: text, placeholder: '표시할 글자 (비우면 주소 그대로)' });
  openDialog({
    title: editing ? '링크 수정' : '/링크 — 웹 링크',
    body: h('div', { class: 'form' }, field('주소', url), field('표시 이름', name)),
    buttons: [{ label: '취소' }, {
      label: editing ? '적용' : '삽입', primary: true,
      onClick: () => {
        let u = url.value.trim();
        if (!u) return false;
        if (!isExternal(u) && /^[\w-]+(\.[\w-]+)+/.test(u)) u = 'https://' + u;
        const t = name.value.trim() || u;
        if (editing) ed.replaceLink(t, u); else ed.insertLink(t, u);
        return true;
      },
    }],
    onClose: () => ed.focus(),
  });
}

function localLinkDialog(kind, existing) {
  const isFolder = kind === 'folder';
  const initPath = existing ? safeDecode(existing.href.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\') : '';
  const path = h('input', { value: initPath, placeholder: isFolder ? 'D:\\Work\\폴더' : 'D:\\Work\\파일.xlsx', class: 'mono', autofocus: true });
  const name = h('input', { value: existing?.text || '' });
  const preview = h('div', { class: 'md-preview mono' });
  let nameTouched = !!existing;
  // 파일 여러 개 (/파일 로 새로 넣을 때만): 2개 이상 고르면 경로·이름 칸 대신 목록
  const multi = !isFolder && !existing;
  const doc = S.doc;
  let items = []; // [{ path, name }]
  const cleanPath = (v) => trimPath(v).replace(/^"|"$/g, '');
  const listBox = h('div', { class: 'fl-list' });
  const fmtSel = linkFormatSelect();
  fmtSel.addEventListener('change', () => setLinkFormat(fmtSel.value));
  const fmtRow = h('div', { class: 'bk-opts', hidden: true }, h('label', { class: 'check' }, '넣는 모양 ', fmtSel));
  const moreBtn = h('button', { type: 'button', class: 'link-btn fl-more', hidden: true, title: '다른 폴더의 파일도 이어서 고를 수 있습니다' }, '+ 파일 더 고르기…');
  const addPaths = (paths) => {
    const have = new Set(items.map((x) => x.path.toLowerCase()));
    for (const p of paths) if (!have.has(p.toLowerCase())) { have.add(p.toLowerCase()); items.push({ path: p, name: baseName(p) }); }
    drawItems();
  };
  const drawItems = () => {
    const on = items.length > 0;
    singleBox.hidden = on;
    listBox.hidden = !on;
    fmtRow.hidden = items.length < 2;
    listBox.innerHTML = '';
    items.forEach((x, i) => {
      const nm = h('input', { value: x.name, 'aria-label': '표시 이름', title: '표시 이름 (고칠 수 있음)' });
      nm.addEventListener('input', () => { x.name = nm.value; });
      listBox.append(h('div', { class: 'fl-row' },
        h('div', { class: 'fl-main' }, nm, h('div', { class: 'muted mono fl-path', title: x.path }, x.path)),
        h('button', { type: 'button', class: 'link-btn', title: '목록에서 빼기', onclick: () => { items.splice(i, 1); drawItems(); } }, '빼기')));
    });
    update();
  };
  const update = () => {
    if (multi) {
      moreBtn.hidden = !items.length && !looksLikePath(cleanPath(path.value));
      const go = listBox.closest('.modal')?.querySelector('.modal-foot .primary');
      if (go) go.textContent = items.length > 1 ? `${items.length}개 삽입` : '삽입';
    }
    preview.hidden = items.length > 0;
    const p = path.value.trim().replace(/^"|"$/g, '');
    if (!nameTouched) name.value = p ? baseName(p).trim() : '';
    preview.textContent = p ? `[${name.value || baseName(p)}](${fileUrl(p)})` : '경로를 입력하거나 찾아보기로 고르세요';
  };
  path.addEventListener('input', update);
  name.addEventListener('input', () => { nameTouched = true; update(); });
  const browse = h('button', {
    class: 'outline',
    onclick: async () => {
      browse.disabled = true;
      browse.textContent = '선택 창 열림…';
      try {
        if (multi) {
          const ps = await api.pickFiles(cleanPath(path.value) || null);
          if (ps.length > 1) addPaths(ps); else if (ps.length) { path.value = ps[0]; update(); }
        } else {
          const r = await api.pick(kind, path.value.trim() || null);
          if (r.path) { path.value = r.path; update(); }
        }
      } catch (e) { toast(e.message, { error: true }); } finally { browse.disabled = false; browse.textContent = '찾아보기…'; }
    },
  }, '찾아보기…');
  moreBtn.addEventListener('click', async () => {
    const cur = cleanPath(path.value);
    moreBtn.disabled = true;
    try {
      const ps = await api.pickFiles(items.length ? items[items.length - 1].path : cur);
      if (!ps.length) return;
      if (!items.length) items.push({ path: cur, name: name.value.trim() || baseName(cur) }); // 이미 적은 하나도 목록으로
      path.value = '';
      nameTouched = false;
      addPaths(ps);
    } catch (e) { toast(e.message, { error: true }); } finally { moreBtn.disabled = false; }
  });
  // 탐색기에서 여러 파일을 골라 '경로로 복사'한 것(한 줄에 하나)을 붙여넣으면 목록으로
  if (multi) path.addEventListener('paste', (e) => {
    const ls = (e.clipboardData?.getData('text/plain') || '').split(/\r?\n/).map(cleanPath).filter(Boolean);
    if (ls.length < 2 || !ls.every((x) => looksLikePath(x))) return;
    e.preventDefault();
    addPaths(ls);
  });
  const singleBox = h('div', { class: 'form fl-single' }, field('경로', path, browse), field('표시 이름', name));
  listBox.hidden = true;
  update();
  openDialog({
    title: existing ? '로컬 링크 수정' : isFolder ? '/폴더 — 로컬 폴더 링크' : '/파일 — 로컬 파일 링크',
    width: '520px',
    body: h('div', { class: 'form' },
      singleBox, listBox, multi ? moreBtn : null, fmtRow,
      h('div', { class: 'hint' }, `찾아보기 = ${isFolder ? '폴더' : '파일'} 선택창 (${multi ? `${K('Mod+클릭')}·${K('Shift+클릭')}으로 여러 개, ` : ''}${IS_MAC ? '다른 창 뒤에 뜰 수 있음' : '작업 표시줄에 뜰 수 있음'}) · 경로를 붙여넣어도 됩니다 · 원본 경로로 링크`),
      preview),
    buttons: [{ label: '취소' }, {
      label: existing ? '적용' : '삽입', primary: true,
      onClick: () => {
        if (items.length) {
          if (S.doc !== doc) { toast('문서가 바뀌어 넣지 않았습니다', { error: true }); return false; }
          const links = items.map((x) => ({ text: x.name.trim() || baseName(x.path), href: fileUrl(x.path) }));
          if (links.length === 1) { ed.insertLink(links[0].text, links[0].href); return true; }
          const f = fmtSel.value;
          if (f === 'inline') ed.insertLinks(links); else ed.insertLinkBlocks(links, f === 'list');
          toast(`파일 링크 ${links.length}개를 넣었습니다`, { action: { label: '되돌리기', fn: () => ed.editor.commands.undo() } });
          return true;
        }
        const p = path.value.trim().replace(/^"|"$/g, '');
        if (!looksLikePath(p)) { toast(IS_MAC ? '/Users/… 형식의 경로를 입력하세요' : 'D:\\… 또는 \\\\서버\\… 형식의 경로를 입력하세요', { error: true }); return false; }
        const t = name.value.trim() || baseName(p).trim() || baseName(p);
        if (existing) ed.replaceLink(t, fileUrl(p)); else ed.insertLink(t, fileUrl(p));
        return true;
      },
    }],
    onClose: () => ed.focus(),
  });
}

// ---------- 설정 ----------
function settingsDialog() {
  const s = S.meta.settings;
  const dir = h('input', { value: s.records_dir || '', class: 'mono' });
  const showSum = h('input', { type: 'checkbox', checked: s.show_summary !== false });
  const openB = h('input', { type: 'checkbox', checked: s.open_browser !== false });
  const updMode = h('select', { class: 'theme-sel', 'aria-label': '업데이트 방식' },
    ...[['confirm', '확인 후 업데이트 (기본)'], ['auto', '자동 업데이트'], ['off', '확인 안 함']]
      .map(([v, l]) => h('option', { value: v, selected: (s.update_mode || 'confirm') === v }, l)));
  const ver = s.version || {};
  const verText = h('span', {}, `앱 버전: ${ver.short || '알 수 없음'}${ver.date ? ' (' + fmtDate(ver.date) + ')' : ''}${s.update_repo ? '' : ' · 업데이트 저장소 미설정'}`);
  const browse = h('button', {
    class: 'outline',
    onclick: async () => {
      try { const r = await api.pick('folder', dir.value); if (r.path) dir.value = r.path; } catch (e) { toast(e.message, { error: true }); }
    },
  }, '찾아보기…');
  // 코드 색상 테마: 고르면 바로 미리보기·본문에 적용, 취소하면 되돌림
  const oldTheme = s.code_theme;
  const themeSel = h('select', { class: 'theme-sel' }, CODE_THEMES.map((t) => h('option', { value: t.key, selected: t.key === (s.code_theme || 'github-dark') }, t.label)));
  const sample = [
    'def 합계(값들):',
    '    # 주석: 합을 구한다',
    '    total = sum(v for v in 값들 if v > 0)',
    '    return f"합계 {total}개", True',
  ].join('\n');
  const preview = h('pre', { class: 'hljs theme-preview', html: `<code>${highlightHtml(sample, 'python')}</code>` });
  themeSel.addEventListener('change', () => applyCodeTheme(themeSel.value));
  // 화면 테마: 고르면 바로 적용, 취소하면 되돌림
  const oldUi = s.ui_theme || 'system';
  const uiSel = h('select', { class: 'theme-sel' }, UI_THEMES.map((t) => h('option', { value: t.key, selected: t.key === oldUi }, t.label)));
  uiSel.addEventListener('change', () => applyUiTheme(uiSel.value, { remember: false }));
  // 링크 날짜 (화면에만): 본문 칩 끔·수정일·생성·수정일, 날짜·며칠 전, ●
  const ld = s.link_dates || { inline: 'off', format: 'date', newer_mark: true };
  const ldInline = h('select', { class: 'theme-sel', 'aria-label': '링크 옆 날짜' },
    ...[['off', '표시 안 함'], ['updated', '수정일'], ['both', '생성일 → 수정일']].map(([v, l]) => h('option', { value: v, selected: ld.inline === v }, l)));
  const ldFormat = h('select', { class: 'theme-sel', 'aria-label': '날짜 모양' },
    ...[['date', '12-04'], ['relative', '3일 전']].map(([v, l]) => h('option', { value: v, selected: ld.format === v }, l)));
  const ldNewer = h('input', { type: 'checkbox', checked: ld.newer_mark !== false });
  // 링크 앞 종류 아이콘 (화면에만): 파일·폴더는 늘, 노트·웹은 끌 수 있음
  const li = s.link_icons || {};
  const liNotes = h('input', { type: 'checkbox', checked: li.notes !== false });
  const liWeb = h('input', { type: 'checkbox', checked: li.web !== false });
  // 링크 모양 (화면에만): 고르면 바로 적용, 취소하면 되돌림
  const ls = s.link_style || {};
  const lsColor = h('input', { type: 'checkbox', checked: ls.color !== false });
  const lsUnder = h('select', { class: 'theme-sel', 'aria-label': '링크 밑줄' },
    ...[['solid', '밑줄'], ['soft', '연한 밑줄'], ['none', '밑줄 없음']].map(([v, l]) => h('option', { value: v, selected: (ls.underline || 'solid') === v }, l)));
  const lsValue = () => ({ color: lsColor.checked, underline: lsUnder.value });
  for (const el of [lsColor, lsUnder]) el.addEventListener('change', () => applyLinkStyle(lsValue()));
  const autoSym = h('input', { type: 'checkbox', checked: s.auto_symbols !== false });
  const perExc = tagField('기간 정리 기본 제외 태그', s.period_exclude || [], { empty: '없음' });
  let saved = false;
  const dlg = openDialog({
    title: '설정',
    width: '540px',
    body: h('div', { class: 'form' },
      field('records 폴더 (바꾸면 앱을 다시 시작해야 적용)', dir, browse),
      h('label', { class: 'check' }, showSum, '편집 화면에 요약 입력칸 표시'),
      h('label', { class: 'check', title: '바뀐 직후 Backspace 를 누르면 친 그대로 돌아옵니다. 코드 안에서는 바꾸지 않습니다' }, autoSym, '글을 칠 때 기호로 바꾸기 (--> → · ==> ⇒ · <= ≤ · != ≠ · +- ±)'),
      h('label', { class: 'check' }, openB, '실행 시 브라우저 자동 열기'),
      h('div', { class: 'row-between' }, h('span', {}, '화면 테마'), uiSel),
      h('div', { class: 'row-between' }, h('span', {}, '문서 스타일'),
        h('button', { class: 'outline', onclick: () => { dlg.close(); docStyleDialog(); } }, '문서 스타일…')),
      h('div', { class: 'row-between' }, h('span', { title: '본문 링크의 글자색과 밑줄 (화면에만). 마우스를 올리면 늘 진한 밑줄. 대상이 없는 링크는 늘 빨간 물결 밑줄' }, '링크 모양 ',
        h('span', { class: 'link-sample muted' }, '(보기: 글 속 ', h('a', { href: '#', onclick: (e) => e.preventDefault() }, '링크'), ')')), lsUnder),
      h('label', { class: 'check' }, lsColor, '링크를 파란색으로 표시'),
      h('div', { class: 'row-between' }, h('span', { title: '본문 링크 앞에 종류별 아이콘 (화면에만, md 는 그대로). 파일·폴더 링크에는 늘 붙음' }, '링크 앞 아이콘'),
        h('span', { class: 'row' }, h('label', { class: 'check' }, liNotes, '📝 노트'), h('label', { class: 'check' }, liWeb, '🌐 웹 주소'))),
      h('div', { class: 'row-between' }, h('span', { title: '노트의 문서·파일·폴더 링크 옆에 날짜를 작게 표시 (화면에만, md 는 그대로)' }, '링크 옆 날짜'),
        h('span', { class: 'row' }, ldInline, ldFormat)),
      h('label', { class: 'check' }, ldNewer, '노트를 고친 뒤 바뀐 링크(파일·문서)에 ● 표시'),
      h('div', { class: 'hint' }, '링크 날짜는 화면에만 보입니다(md 파일·내보낸 파일에는 들어가지 않음). 링크 말풍선과 연결 전체 보기에는 늘 나옵니다.'),
      perExc.el,
      h('div', { class: 'hint' }, '주간·월간·기간 정리를 만들 때 이 태그가 붙은 문서를 늘 뺍니다 (일지는 줄 단위). 만들 때 "기간·태그 골라서 만들기"에서 이번에만 풀 수 있습니다. 이 PC에만 적용됩니다.'),
      h('div', { class: 'row-between' }, h('span', {}, '코드 블록 색상'), themeSel),
      preview,
      h('div', { class: 'row-between' }, h('span', {}, '문서에서 쓰지 않는 그림·첨부 정리'),
        h('button', { class: 'outline', onclick: () => { dlg.close(); unusedFilesDialog(); } }, '정리…')),
      h('div', { class: 'row-between' }, h('span', {}, '대상 파일이 없는 링크·그림 찾기'),
        h('button', { class: 'outline', onclick: () => { dlg.close(); brokenLinksDialog(); } }, '끊긴 링크 찾기…')),
      h('div', { class: 'row-between' }, h('span', {}, '비슷한 태그 합치기 (대소문자·비슷한 이름)'),
        h('button', { class: 'outline', onclick: () => { dlg.close(); tagMergeDialog(); } }, '태그 병합…')),
      h('div', { class: 'row-between' }, h('span', {}, 'AI 안내 파일 (CLAUDE.md · AI 명령)'),
        h('button', { class: 'outline', onclick: () => { dlg.close(); guideDialog(); } }, '확인…')),
      h('div', { class: 'row-between' }, h('span', {}, '다른 노트 저장소 보기 (읽기 전용)'),
        h('button', { class: 'outline', onclick: () => { dlg.close(); sourcesDialog(); } }, '저장소 관리…')),
      h('div', { class: 'row-between' }, h('span', {}, '노트 백업 (git 저장소로 올리기)'),
        h('button', { class: 'outline', onclick: () => { dlg.close(); backupDialog(); } }, '백업 설정…')),
      h('div', { class: 'row-between' }, verText,
        h('button', {
          class: 'outline', disabled: !s.update_repo,
          onclick: async () => {
            const g = await checkGithub(true, { quiet: false });
            if (!g || g.error) return;
            if (g.available) { dlg.close(); githubUpdateDialog(); } else toast('최신 버전입니다');
          },
        }, '업데이트 확인')),
      h('div', { class: 'row-between' }, h('span', {}, '업데이트 방식'), updMode),
      h('div', { class: 'hint' }, '확인 후 업데이트: 앱을 켤 때 새 버전이 있으면 위쪽에 알리고, [업데이트]를 눌러야 받습니다. ',
        '자동 업데이트: 켤 때 새 버전이 있으면 바로 받아 다시 시작합니다 (쓰던 내용은 먼저 저장). ',
        '이 PC에서 고친 코드가 있으면(개발용 PC) 어느 쪽이든 자동으로 받지 않고 알리기만 합니다.'),
      // 공유하기: 다른 사람에게 이 앱을 알려 줄 GitHub 저장소 주소 (설치 방법은 그 페이지의 README)
      s.app_repo ? h('div', { class: 'row-between' },
        h('span', {}, '공유하기 ', h('span', { class: 'muted mono' }, `github.com/${s.app_repo}`)),
        h('button', { class: 'outline', title: '이 앱의 GitHub 저장소 주소를 복사 — 받는 사람은 그 페이지의 설치 안내를 따라 하면 됩니다', onclick: () => copyText(`https://github.com/${s.app_repo}`) }, '주소 복사')) : null,
      h('div', { class: 'hint mono' }, `설정 파일: ${s.config_path || ''}`)),
    buttons: [{ label: '취소' }, {
      label: '저장', primary: true,
      onClick: async () => {
        try {
          const r = await api.settings({ records_dir: dir.value.trim(), show_summary: showSum.checked, open_browser: openB.checked, auto_symbols: autoSym.checked, code_theme: themeSel.value, ui_theme: uiSel.value, update_mode: updMode.value,
            link_dates: { inline: ldInline.value, format: ldFormat.value, newer_mark: ldNewer.checked },
            link_icons: { notes: liNotes.checked, web: liWeb.checked }, link_style: lsValue(), period_exclude: perExc.get() });
          S.meta.settings = r;
          ed.setLinkDates(null, r.link_dates);
          ed.setLinkIcons(r.link_icons);
          ed.setAutoSymbols(r.auto_symbols);
          applyLinkStyle(r.link_style);
          saved = true;
          applyUiTheme(r.ui_theme);
          document.body.classList.toggle('no-summary', r.show_summary === false);
          toast(r.restart_required ? '저장했습니다. records 폴더 변경은 앱을 다시 시작하면 적용됩니다' : '설정을 저장했습니다');
        } catch (e) { toast('설정 저장 실패: ' + e.message, { error: true }); return false; }
        return true;
      },
    }],
    onClose: () => { if (!saved) { applyCodeTheme(oldTheme); applyUiTheme(oldUi, { remember: false }); applyLinkStyle(s.link_style); } },
  });
}
$('btn-settings').addEventListener('click', settingsDialog);

// ---------- 태그 병합 ----------
// 대소문자·띄어쓰기만 다르거나, 대소문자 무시 n글자 이상 같은 부분이 있는 태그를 묶어 제시 → 고른 태그를 한 이름으로 합침
let mergeMinLen = 3;
async function tagMergeDialog() {
  if (!(await flush())) return;
  const minInput = h('input', { type: 'number', min: 2, max: 10, value: mergeMinLen, class: 'num' });
  const list = h('div', { class: 'merge-list' });

  const groupCard = (g, gi) => {
    const card = h('div', { class: 'merge-card' });
    const name = `tgt-${gi}`;
    const rows = g.tags.map((t) => {
      const cb = h('input', { type: 'checkbox', checked: true, title: '이 태그를 병합에 포함' });
      const rd = h('input', { type: 'radio', name, value: t.tag, checked: t.tag === g.target, title: '이 이름으로 합치기' });
      const el = h('div', { class: 'merge-row' }, cb, h('span', { class: 'merge-tag' }, t.tag), h('span', { class: 'cnt' }, `${t.count}건`),
        h('label', { class: 'merge-tgt' }, rd, '이 이름으로'));
      return { t, cb, rd, el };
    });
    const newRd = h('input', { type: 'radio', name, value: '' });
    const newName = h('input', { placeholder: '새 태그 이름', class: 'merge-new' });
    newName.addEventListener('focus', () => { newRd.checked = true; });
    const btn = h('button', { class: 'primary small' }, '병합');
    btn.addEventListener('click', async () => {
      const target = newRd.checked ? newName.value.trim() : (rows.find((r) => r.rd.checked)?.t.tag || '');
      const picked = rows.filter((r) => r.cb.checked).map((r) => r.t);
      const sources = picked.filter((t) => t.tag !== target);
      if (!target) { toast('합칠 이름을 고르거나 입력하세요', { error: true }); return; }
      if (!sources.length) { toast('합칠 태그를 하나 이상 더 체크하세요', { error: true }); return; }
      const n = sources.reduce((a, t) => a + t.count, 0);
      const msg = `${sources.map((t) => `"${t.tag}"`).join(', ')} → "${target}" 로 합칩니다. 이 태그를 쓴 문서 최대 ${n}개의 태그가 바뀝니다 (본문·수정일시는 그대로).`;
      if (!(await confirmDialog('태그 병합', msg, '병합'))) return;
      btn.disabled = true;
      try {
        const r = await api.tagMerge(sources.map((t) => t.tag), target);
        toast(`"${target}" 로 병합: 문서 ${r.changed.length}개 수정`);
        // 사이드바에서 체크해 둔 태그도 새 이름으로
        S.filter.tags = S.filter.tags.map((t) => (sources.some((x) => x.tag === t) ? target : t)).filter((t, i, a) => a.indexOf(t) === i);
        await refreshAll();
        if (S.doc && r.changed.includes(S.doc.path) && !S.dirty.size) await reloadOpenDoc();
        reload();
      } catch (e) {
        toast('병합 실패: ' + e.message, { error: true });
        btn.disabled = false;
      }
    });
    card.append(
      h('div', { class: 'merge-reason' }, g.kind === 'case' ? '대소문자·띄어쓰기만 다름' : `비슷한 이름 — ${g.reason}`),
      ...rows.map((r) => r.el),
      h('div', { class: 'merge-row' }, h('label', { class: 'merge-tgt' }, newRd, '다른 이름으로:'), newName),
      h('div', { class: 'merge-foot' }, btn),
    );
    return card;
  };

  const reload = async () => {
    mergeMinLen = Math.max(2, Number(minInput.value) || 3);
    list.innerHTML = '';
    list.append(h('div', { class: 'hint' }, '찾는 중…'));
    let res;
    try { res = await api.tagSuggest(mergeMinLen); } catch (e) {
      list.innerHTML = '';
      list.append(h('div', { class: 'hint' }, e.message));
      return;
    }
    list.innerHTML = '';
    if (!res.groups.length) {
      list.append(h('div', { class: 'hint pad' }, `병합할 만한 태그가 없습니다. (태그 ${res.tags.length}개 검사)`));
      return;
    }
    res.groups.forEach((g, gi) => list.append(groupCard(g, gi)));
  };

  minInput.addEventListener('change', reload);
  openDialog({
    title: '태그 병합',
    width: '600px',
    body: h('div', { class: 'form' },
      h('div', { class: 'row-between' },
        h('label', { class: 'inline' }, '비슷한 태그 기준: 대소문자 무시하고', minInput, '글자 이상 같으면'),
        h('button', { class: 'outline', onclick: reload }, '다시 찾기')),
      h('div', { class: 'hint' }, '체크한 태그를 "이 이름으로"에 고른 이름 하나로 합칩니다. 그 태그를 쓴 모든 문서(notes·ai_outputs)의 태그가 바뀝니다.'),
      list),
    buttons: [{ label: '닫기' }],
  });
  reload();
}

// ---------- 쓰이지 않는 그림·첨부 정리 ----------
// 어느 문서(휴지통 문서 포함)에서도 링크하지 않는 assets/·attachments/ 파일을 골라 .trash/files/ 로 옮긴다
function fmtSize(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)}KB`;
  return `${(n / 1048576).toFixed(1)}MB`;
}

function recFileUrl(rel) {
  return '/rec/' + rel.split('/').map(encodeURIComponent).join('/');
}

async function unusedFilesDialog() {
  if (!(await flush())) return;
  const list = h('div', { class: 'unused-list' }, h('div', { class: 'hint' }, '찾는 중…'));
  const info = h('div', { class: 'hint' });
  const allCb = h('input', { type: 'checkbox', checked: true });
  let rows = [];
  let dlg;
  const updateBtn = () => {
    const n = rows.filter((r) => r.cb.checked);
    const btn = dlg?.el.querySelector('.modal-foot .danger');
    if (btn) {
      btn.textContent = `선택한 ${n.length}개 휴지통으로 (${fmtSize(n.reduce((a, r) => a + r.it.size, 0))})`;
      btn.disabled = !n.length;
    }
    allCb.checked = n.length === rows.length && rows.length > 0;
  };
  allCb.addEventListener('change', () => { for (const r of rows) r.cb.checked = allCb.checked; updateBtn(); });
  const load = async () => {
    let res;
    try { res = await api.filesUnused(1); } catch (e) { list.innerHTML = ''; list.append(h('div', { class: 'hint' }, e.message)); return; }
    list.innerHTML = '';
    rows = res.items.map((it) => {
      const cb = h('input', { type: 'checkbox', checked: true });
      cb.addEventListener('change', updateBtn);
      const thumb = it.is_image
        ? h('img', { class: 'unused-thumb', src: recFileUrl(it.rel), alt: '', loading: 'lazy' })
        : h('span', { class: 'unused-thumb file' }, (it.name.split('.').pop() || '').slice(0, 4).toUpperCase());
      const el = h('label', { class: 'unused-row', title: it.rel }, cb, thumb,
        h('span', { class: 'unused-name' }, it.name, h('span', { class: 'muted' }, `${it.folder}/ · ${fmtSize(it.size)} · ${it.mtime.replace('T', ' ').slice(0, 16)}`)));
      return { it, cb, el };
    });
    info.textContent = (res.items.length
      ? `어느 문서에서도 쓰지 않는 파일 ${res.items.length}개 (${fmtSize(res.total_size)})`
      : '정리할 파일이 없습니다')
      + (res.recent_skipped ? ` · 최근 하루 안에 붙인 파일 ${res.recent_skipped}개는 다시 실행(${K('Ctrl+Y|⌘⇧Z')})에 대비해 제외` : '');
    if (!rows.length) list.append(h('div', { class: 'hint pad' }, '모든 그림·첨부가 문서에서 사용 중입니다.'));
    for (const r of rows) list.append(r.el);
    updateBtn();
  };
  dlg = openDialog({
    title: '사용하지 않는 그림·첨부 정리',
    width: '620px',
    body: h('div', { class: 'form' },
      info,
      h('label', { class: 'check' }, allCb, '모두 선택'),
      list,
      h('div', { class: 'hint' }, `옮긴 파일은 records/.trash/files 폴더에 있어 필요하면 ${FM}에서 원래 폴더로 되돌릴 수 있습니다. 휴지통에 있는 문서가 쓰는 파일은 목록에 나오지 않습니다.`)),
    buttons: [{ label: '닫기' }, {
      label: '선택한 파일 휴지통으로', danger: true, closes: false,
      onClick: async () => {
        const rels = rows.filter((r) => r.cb.checked).map((r) => r.it.rel);
        if (!rels.length) return false;
        try {
          const r = await api.filesTrash(rels);
          toast(`${r.moved.length}개를 휴지통(.trash/files)으로 옮겼습니다` + (r.skipped.length ? ` · ${r.skipped.length}개는 사용 중이라 남김` : ''));
          await load();
        } catch (e) { toast('정리 실패: ' + e.message, { error: true }); }
        return false;
      },
    }],
  });
  load();
}

// 휴지통 문서 영구 삭제: 그 문서만 쓰던 그림·첨부도 함께 지울지 묻는다
// 휴지통 비우기: 휴지통 문서 전부 + 정리한 그림·첨부(.trash/files) + 버린 inbox 자료(.trash/inbox) 영구 삭제
async function emptyTrashDialog() {
  let sm;
  try { sm = await api.trashSummary(); } catch (e) { toast('휴지통을 확인하지 못했습니다: ' + e.message, { error: true }); return; }
  const { docs, files, trashed_files: tf, inbox } = sm;
  if (!docs && !tf.count && !inbox.count) { toast('휴지통이 비어 있습니다'); return; }
  const cb = h('input', { type: 'checkbox', checked: true });
  const lines = [
    docs ? `문서 ${docs}개` : '',
    tf.count ? `쓰지 않는 파일 정리로 옮겨 둔 그림·첨부 ${tf.count}개 (${fmtSize(tf.size)})` : '',
    inbox.count ? `inbox 에서 버린 자료 ${inbox.count}개 (${fmtSize(inbox.size)})` : '',
  ].filter(Boolean);
  const body = h('div', { class: 'form' },
    h('div', { class: 'modal-text' }, '휴지통을 비웁니다. 아래 항목이 완전히 지워지며 되돌릴 수 없습니다.'),
    h('ul', { class: 'empty-trash-list' }, ...lines.map((x) => h('li', {}, x))));
  if (files.length) {
    body.append(
      h('label', { class: 'check' }, cb, `휴지통 문서만 쓰던 그림·첨부 ${files.length}개 (${fmtSize(files.reduce((a, f) => a + f.size, 0))})도 함께 영구 삭제`),
      h('div', { class: 'hint mono purge-files' }, files.map((f) => f.rel).join('\n')));
  }
  body.append(h('div', { class: 'hint' }, '노트 백업을 쓰고 있다면, 백업에 올라간 예전 버전은 GitHub 저장소에 남아 있습니다.'));
  openDialog({
    title: '휴지통 비우기',
    body,
    buttons: [{ label: '취소' }, {
      label: '휴지통 비우기', danger: true,
      onClick: async () => {
        try {
          const r = await api.trashEmpty(files.length > 0 && cb.checked);
          if (trashSel) closeTrashView();
          await refreshAll();
          toast(`휴지통을 비웠습니다: 문서 ${r.docs}개${r.removed_files.length ? `, 그림·첨부 ${r.removed_files.length}개` : ''}${r.extra ? `, 그 밖 ${r.extra}개` : ''}`);
        } catch (e) { toast('휴지통 비우기 실패: ' + e.message, { error: true }); return false; }
        return true;
      },
    }],
  });
}

function purgeDialog(name, title, files) {
  return new Promise((resolve) => {
    const cb = h('input', { type: 'checkbox', checked: true });
    const body = h('div', { class: 'form' }, h('div', { class: 'modal-text' }, `"${title}" 문서를 완전히 지웁니다. 이 작업은 되돌릴 수 없습니다.`));
    if (files.length) {
      body.append(
        h('label', { class: 'check' }, cb, `이 문서만 쓰던 그림·첨부 ${files.length}개 (${fmtSize(files.reduce((a, f) => a + f.size, 0))})도 함께 영구 삭제`),
        h('div', { class: 'hint mono purge-files' }, files.map((f) => f.rel).join('\n')));
    }
    openDialog({
      title: '영구 삭제',
      body,
      buttons: [{ label: '취소' }, { label: '영구 삭제', danger: true, onClick: () => resolve({ ok: true, withFiles: files.length > 0 && cb.checked }) }],
      onClose: () => resolve({ ok: false }),
    });
  });
}

// ---------- AI 명령 (Claude Code에 붙여넣어 실행) ----------
// records/.claude/commands/*.md 의 명령을 '어느 폴더에서 연 Claude Code에서도 바로 실행되는' 전체 문장으로 복사한다.
// - 기록 폴더 절대경로와 CLAUDE.md 규칙을 함께 넣어, Claude가 records 폴더 밖에서 열려 있어도 대상을 헷갈리지 않게 한다.
// - records 폴더에서 연 Claude Code라면 짧은 '/명령 인수'로도 된다 (별도 버튼).
async function copyText2(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {
    const ta = h('textarea', { style: 'position:fixed;left:-9999px' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

/** 지금 화면 상태로 명령 인수 미리 채우기 */
function aiDefaultArgs(name) {
  const tags = S.filter.tags.length ? `태그 ${S.filter.tags.join(', ')}` : '';
  const title = S.doc?.title || '';
  if (name === 'period-summary') {
    const [from, to] = dateRange(S.filter);
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const today = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    const range = from || to ? `${from || '처음'} ~ ${to || today}` : `${today.slice(0, 8)}01 ~ ${today}`;
    return tags ? `${range}, ${tags}` : range;
  }
  if (name === 'topic-summary') return tags || title;
  if (name === 'draft-report') return title ? `${title} 진행 상황, 받는 사람: ` : '';
  if (name === 'write-doc') return title ? `${title} 내용으로 ` : tags;
  return tags;
}

function aiPrompt(cmd, args, dir) {
  const body = cmd.body.replaceAll('$ARGUMENTS', args.trim() || '(지정 없음)');
  return `[업무기록앱 AI 명령: ${cmd.description} (/${cmd.name})]
기록 폴더: ${dir}
- 이 폴더가 작업 대상이다. 지금 다른 폴더에서 실행 중이어도 아래의 _index.md, notes/, ai_outputs/ 같은 경로는 모두 이 폴더 기준이다.
- 시작하기 전에 ${dir}\\CLAUDE.md 를 읽고 그 규칙을 따른다.

${body}
`;
}

async function aiDialog() {
  let data;
  try { data = await api.aiCommands(); } catch (e) { toast('AI 명령을 읽지 못했습니다: ' + e.message, { error: true }); return; }
  const dir = data.records_dir;
  const list = h('div', { class: 'ai-list' });
  for (const cmd of data.commands) {
    const required = cmd.takes_args && !/^\(선택\)/.test(cmd.argument_hint);
    const arg = h('input', { class: 'ai-arg', placeholder: cmd.argument_hint || '추가 조건 (선택)', value: cmd.takes_args ? aiDefaultArgs(cmd.name) : '' });
    const pre = h('pre', { class: 'ai-preview' });
    const refresh = () => { pre.textContent = aiPrompt(cmd, arg.value, dir); };
    arg.addEventListener('input', refresh);
    refresh();
    const check = () => {
      if (required && !arg.value.trim()) { toast('이 명령에 필요한 내용을 입력하세요 — ' + (cmd.argument_hint || '조건'), { error: true }); arg.focus(); return false; }
      return true;
    };
    const copyFull = h('button', {
      class: 'primary small',
      onclick: async () => {
        if (!check()) return;
        if (await copyText2(aiPrompt(cmd, arg.value, dir))) toast('복사했습니다 — Claude Code 입력창에 붙여넣고(' + K('Mod+V') + ') Enter');
        else toast('복사하지 못했습니다. 아래 미리보기를 직접 복사하세요', { error: true });
      },
    }, '명령 복사');
    const copyShort = h('button', {
      class: 'link-btn',
      title: 'D:\\Work\\records 폴더에서 연 Claude Code 전용 (짧은 명령)',
      onclick: async () => {
        if (!check()) return;
        const text = `/${cmd.name}${cmd.takes_args && arg.value.trim() ? ' ' + arg.value.trim() : ''}`;
        if (await copyText2(text)) toast(`복사했습니다: ${text}  (records 폴더에서 연 Claude Code용)`);
      },
    }, '/명령만 복사');
    list.append(h('div', { class: 'ai-card' },
      h('div', { class: 'ai-head' }, h('span', { class: 'ai-title' }, cmd.description), h('span', { class: 'ai-name mono' }, '/' + cmd.name)),
      cmd.takes_args ? arg : null,
      h('div', { class: 'ai-btns' }, copyFull, copyShort,
        cmd.body.includes('AI작성규칙.md') && data.rules_file ? h('button', { class: 'link-btn', title: data.rules_file + ' — 문체·형식을 내 방식대로 고쳐 쓰세요',
          onclick: async () => { try { await api.open(data.rules_file); toast('작성 규칙 파일을 열었습니다. 고친 뒤 저장하면 다음 명령부터 적용됩니다'); } catch (e) { toast(e.message, { error: true }); } } }, '작성 규칙 열기') : null),
      h('details', { class: 'ai-details' }, h('summary', {}, '복사될 내용 보기'), pre)));
  }
  openDialog({
    title: 'AI 명령 — Claude에 붙여넣어 실행',
    width: '640px',
    body: h('div', { class: 'form' },
      h('div', { class: 'hint ai-guide' },
        h('div', {}, '① [명령 복사] → ② Claude Code(데스크톱 앱의 Code 탭 또는 터미널 claude) 입력창에 ' + K('Mod+V') + ' → ③ Enter'),
        h('div', {}, `복사되는 명령에 기록 폴더(${dir})와 규칙 파일 위치가 들어 있어, Claude를 다른 폴더에서 열었어도 그대로 실행됩니다. 다만 그 경우 폴더 접근 허락을 물을 수 있으니 기록 폴더에서 여는 것을 권합니다.`),
        h('div', {}, '웹 채팅(claude.ai)은 PC의 파일을 읽을 수 없어 실행되지 않습니다. 결과는 ai_outputs/ 에 저장되어 [AI 결과물]에서 볼 수 있습니다.')),
      list),
    buttons: [{ label: '닫기' }],
  });
}
$('btn-ai').addEventListener('click', aiDialog);

// ---------- 내보내기 (PDF·Word·ODT) ----------
// 형식과 머리 정보(태그·상태·작성/수정일·요약) 포함 여부를 고른 뒤, 서버가 Windows '다른 이름으로 저장' 창을 띄워 저장
function loadPref(key, def) {
  try { const v = localStorage.getItem(key); return v == null ? def : JSON.parse(v); } catch { return def; }
}
function savePref(key, v) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* 저장 못 해도 무방 */ }
}

function exportDialog() {
  if (!S.doc) return;
  let fmt = loadPref('export.format', 'pdf');
  const header = h('input', { type: 'checkbox', checked: loadPref('export.header', false) });
  const choice = (value, title, sub) => {
    const b = h('button', { class: 'choice' + (fmt === value ? ' on' : ''), 'data-v': value }, h('span', { class: 'c-name' }, title), h('span', { class: 'c-sub' }, sub));
    b.addEventListener('click', () => { fmt = value; for (const x of b.parentElement.children) x.classList.toggle('on', x === b); });
    return b;
  };
  openDialog({
    title: '내보내기 — 다른 이름으로 저장',
    width: '460px',
    body: h('div', { class: 'form' },
      h('div', { class: 'choices' },
        choice('pdf', 'PDF', '화면과 같은 모양 (코드 색상·그림·표 포함)'),
        choice('docx', 'Word (docx)', 'Word에서 고칠 수 있는 문서 (코드 색상은 단색)'),
        choice('odt', 'ODT', 'OpenOffice·LibreOffice에서 고칠 수 있는 문서')),
      h('label', { class: 'check' }, header, '머리 정보 넣기 (태그·상태·종류·작성/수정일·요약)'),
      h('div', { class: 'hint' }, '[저장할 곳 고르기]를 누르면 저장 창이 뜹니다. ' + (IS_MAC ? '브라우저 뒤에 뜨면 Dock을 확인하세요.' : '브라우저 뒤에 뜨면 작업 표시줄을 확인하세요.'))),
    buttons: [{ label: '취소' }, {
      label: '저장할 곳 고르기…', primary: true,
      onClick: () => {
        savePref('export.format', fmt);
        savePref('export.header', header.checked);
        runExport(fmt, header.checked);
        return true;
      },
    }],
  });
}

async function runExport(fmt, withHeader) {
  if (!S.doc) return;
  if (!(await flush())) return;
  const doc = S.doc;
  let html = '';
  if (fmt === 'pdf') {
    const view = document.querySelector('#editor .tiptap');
    if (view) {
      // 화면에만 있는 것 빼기: 접기 버튼(▾), 접힌 구역은 펴서 인쇄. 다이어그램·계산 결과(미리 보기)는 그대로 인쇄
      const copy = view.cloneNode(true);
      copy.querySelectorAll('.fold-btn').forEach((x) => x.remove());
      copy.querySelectorAll('.memo-on').forEach((x) => x.classList.remove('memo-on', 'memo-fin', 'memo-active')); // 메모 색은 인쇄하지 않음
      copy.querySelectorAll('[data-memo]').forEach((x) => x.removeAttribute('data-memo'));
      copy.querySelectorAll('.fold-hidden, .is-folded').forEach((x) => x.classList.remove('fold-hidden', 'is-folded'));
      html = copy.innerHTML;
    }
  }
  const themeCss = document.getElementById('code-theme')?.textContent || '';
  toast('저장 창을 열었습니다 — 저장할 곳과 이름을 고르세요', { ms: 60000 });
  try {
    const r = await api.exportDoc(doc.id, { format: fmt, header: withHeader, html, theme_css: themeCss });
    if (r.cancelled) { toast('내보내기를 취소했습니다', { ms: 1500 }); return; }
    toast(`저장했습니다: ${r.path}`, { action: { label: '폴더 열기', fn: () => api.open(r.path, null, true).catch((e) => toast(e.message, { error: true })) } });
  } catch (e) { toast('내보내기 실패: ' + e.message, { error: true }); }
}

// ---------- 단축키 ----------
document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); $('q').focus(); $('q').select(); }
  // 이전·다음 노트: Windows Alt+←/→, 맥 ⌘[ / ⌘] (브라우저 뒤로·앞으로와 같은 키, 앱을 벗어나지 않게 직접 처리)
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !IS_MAC) {
    e.preventDefault(); if (e.key === 'ArrowLeft') navBack(); else navForward();
  }
  if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === '[' || e.key === ']')) {
    e.preventDefault(); if (e.key === '[') navBack(); else navForward();
  }
  // Ctrl+\(맥 ⌘\): 사이드바 숨기기·보이기, Shift 를 더하면 노트 목록 (한글 자판의 ₩ 키도)
  if (mod && !e.altKey && (e.code === 'Backslash' || e.key === '\\' || e.key === '₩')) {
    e.preventDefault();
    if (e.shiftKey) toggleList(); else setSideHidden(!document.body.classList.contains('side-hidden'));
  }
  // Ctrl+P(맥 ⌘P): 빠른 문서 전환 (브라우저 인쇄 대신)
  if (mod && !e.shiftKey && !e.altKey && (e.key === 'p' || e.key === 'P')) { e.preventDefault(); quickSwitcher(); }
  if (mod && (e.key === 's' || e.key === 'S')) { e.preventDefault(); save(); }
  // F1: 도움말 (도움말이 떠 있으면 찾기 칸으로)
  if (e.key === 'F1') { e.preventDefault(); if (S.help) { $('help').querySelector('.help-q')?.focus(); } else if (!document.querySelector('.modal')) showHelp(); }
  // Alt+Q(맥 ⌥Q): 빠른 메모
  if (e.altKey && !mod && e.code === 'KeyQ') { e.preventDefault(); if (!document.querySelector('.modal')) quickMemoDialog(); }
  // Alt+M(맥 ⌥M): 고른 문장에 메모 (고른 것이 없으면 노트 전체)
  if (e.altKey && !mod && !e.shiftKey && e.code === 'KeyM') { e.preventDefault(); if (!document.querySelector('.modal')) memo.addHere(); }
  // Alt+B(맥 ⌥B): 지금 문서를 바구니에 담기·빼기
  if (e.altKey && !mod && !e.shiftKey && e.code === 'KeyB') { e.preventDefault(); if (!document.querySelector('.modal')) { if (S.doc) toggleBasket(); else basketDialog(); } }
});

// ---------- 문서 안 찾기·바꾸기 (Ctrl+F · Ctrl+H, 맥 ⌘F · ⌘⌥F) ----------
// 프로그래밍 편집기(VS Code)처럼: 대소문자 구분(Alt+C) · 단어 단위(Alt+W) · 정규식(Alt+R), 바꿀 때 대소문자 보존(Alt+P).
// Enter 다음 · Shift+Enter 이전 (F3 · Shift+F3, 맥 ⌘G · ⇧⌘G), 바꾸기 칸에서 Enter 바꾸기 · Ctrl/⌘+Enter 모두 바꾸기, Esc 닫기.
// 옵션은 이 브라우저에 기억. 바꾸기는 Ctrl/⌘+Z 로 되돌릴 수 있다(모두 바꾸기도 한 번에).
const FIND_OPTS_KEY = 'find_opts';
const findUi = (() => {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(FIND_OPTS_KEY) || '{}'); } catch { /* 기본값 */ }
  const st = { opts: { caseSensitive: !!saved.caseSensitive, wholeWord: !!saved.wholeWord, regex: !!saved.regex }, preserve: !!saved.preserve, replace: false };
  const bar = $('find-bar');
  const fIn = h('input', { class: 'find-input', type: 'text', placeholder: '찾기', 'aria-label': '찾을 말', spellcheck: 'false', autocomplete: 'off' });
  const rIn = h('input', { class: 'find-input', type: 'text', placeholder: '바꿀 말 (정규식이면 $1 · $& 사용 가능)', 'aria-label': '바꿀 말', spellcheck: 'false', autocomplete: 'off' });
  const save = () => { try { localStorage.setItem(FIND_OPTS_KEY, JSON.stringify({ ...st.opts, preserve: st.preserve })); } catch { /* 기억 못 해도 됨 */ } };
  const optBtn = (label, title, get, set) => {
    const b = h('button', { class: 'find-opt', type: 'button', title, 'aria-label': title });
    b.innerHTML = label;
    const paint = () => { b.classList.toggle('on', get()); b.setAttribute('aria-pressed', String(get())); };
    b.addEventListener('mousedown', (e) => e.preventDefault()); // 입력칸 포커스 유지
    b.addEventListener('click', () => { set(!get()); paint(); save(); run(); });
    paint();
    return { b, paint, toggle: () => b.click() };
  };
  const oCase = optBtn('Aa', `대소문자 구분 (${K('Alt+C')})`, () => st.opts.caseSensitive, (v) => { st.opts.caseSensitive = v; });
  const oWord = optBtn('<u>ab</u>', `단어 단위로 찾기 (${K('Alt+W')})`, () => st.opts.wholeWord, (v) => { st.opts.wholeWord = v; });
  const oRe = optBtn('.*', `정규식 (${K('Alt+R')})`, () => st.opts.regex, (v) => { st.opts.regex = v; });
  const oPres = optBtn('AB', `바꿀 때 대소문자 보존: 찾은 말이 대문자면 바꿀 말도 대문자로 (${K('Alt+P')})`, () => st.preserve, (v) => { st.preserve = v; });
  const count = h('span', { class: 'find-count', 'aria-live': 'polite' });
  const btn = (label, title, fn) => { const b = h('button', { class: 'find-btn', type: 'button', title, 'aria-label': title }, label); b.addEventListener('mousedown', (e) => e.preventDefault()); b.addEventListener('click', fn); return b; };
  const bPrev = btn('↑', '이전 (Shift+Enter)', () => move(-1));
  const bNext = btn('↓', '다음 (Enter)', () => move(1));
  const bClose = btn('✕', '닫기 (Esc)', () => close());
  const bToggle = btn('›', `바꾸기 열기·닫기 (${K('Ctrl+H|⌘⌥F')})`, () => { st.replace = !st.replace; layout(); (st.replace ? rIn : fIn).focus(); });
  const bRep = h('button', { class: 'find-act', type: 'button', title: '지금 찾은 곳 바꾸기 (바꾸기 칸에서 Enter)' }, '바꾸기');
  const bAll = h('button', { class: 'find-act', type: 'button', title: `모두 바꾸기 (바꾸기 칸에서 ${K('Mod+Enter')}) — ${K('Mod+Z')} 로 한 번에 되돌림` }, '모두 바꾸기');
  const err = h('div', { class: 'find-err', hidden: true });
  const rRow = h('div', { class: 'find-row find-rrow' }, rIn, oPres.b, bRep, bAll);
  bar.append(bToggle, h('div', { class: 'find-rows' }, h('div', { class: 'find-row' }, fIn, oCase.b, oWord.b, oRe.b, count, bPrev, bNext, bClose), rRow, err));
  const layout = () => { rRow.hidden = !st.replace; bToggle.textContent = st.replace ? '⌄' : '›'; bar.classList.toggle('with-replace', st.replace); };

  function scrollToCur() {
    const c = ed.findCurCoords();
    const box = $('doc');
    if (!c) return;
    const r = box.getBoundingClientRect();
    const top = r.top + STICK_H + bar.offsetHeight + 16;
    if (c.top < top || c.bottom > r.bottom - 24) box.scrollTop += c.top - (r.top + r.height / 3);
  }
  function show(s) {
    const none = !!s.query && !s.error && !s.count;
    count.textContent = !s.query ? '' : s.error ? '오류' : !s.count ? '결과 없음' : `${s.cur + 1}/${s.count}${s.limited ? '+' : ''}`;
    count.classList.toggle('none', none || !!s.error);
    fIn.classList.toggle('err', none || !!s.error);
    err.hidden = !s.error;
    err.textContent = s.error || '';
    for (const b of [bPrev, bNext, bRep, bAll]) b.disabled = !s.count;
  }
  function run() { show(ed.find(fIn.value, st.opts)); scrollToCur(); }
  function move(dir) { show(ed.findMove(dir)); scrollToCur(); }
  function open(withReplace = false) {
    if (!S.doc || $('doc-inner').hidden) return false;
    const sel = ed.selectedText();
    if (sel && !sel.includes('\n') && sel.length < 300) fIn.value = st.opts.regex ? sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : sel;
    if (withReplace) st.replace = true;
    layout();
    bar.hidden = false;
    const target = withReplace && fIn.value ? rIn : fIn;
    target.focus();
    target.select();
    run();
    return true;
  }
  function close() {
    if (bar.hidden) return;
    bar.hidden = true;
    ed.findSelectCurrent(); // 지금 찾은 곳을 선택한 채로 편집기로
    ed.findClear();
  }
  function replaceOne() { if (ed.replaceCurrent(rIn.value, st.preserve)) scrollToCur(); }
  async function replaceAll() {
    await flush(); // 바꾸기 전 내용을 먼저 저장해 두어야 '모두 바꾸기 전' 판이 그 내용이 된다
    const n = ed.replaceAll(rIn.value, st.preserve);
    if (n) S.saveReason = 'replace_all';
    if (n) toast(`${n}곳을 바꿨습니다`, { action: { label: '되돌리기', fn: () => { ed.editor.commands.undo(); } } });
  }
  bRep.addEventListener('click', replaceOne);
  bAll.addEventListener('click', replaceAll);
  let t = null;
  fIn.addEventListener('input', () => { clearTimeout(t); t = setTimeout(run, 120); });
  const optKeys = (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey) return false;
    const k = { KeyC: oCase, KeyW: oWord, KeyR: oRe, KeyP: oPres }[e.code];
    if (!k) return false;
    e.preventDefault();
    k.toggle();
    return true;
  };
  fIn.addEventListener('keydown', (e) => {
    if (optKeys(e) || e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); clearTimeout(t); if (ed.findStatus().query !== fIn.value) run(); else move(e.shiftKey ? -1 : 1); }
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (e.key === 'Tab' && !e.shiftKey && st.replace) { e.preventDefault(); rIn.focus(); }
  });
  rIn.addEventListener('keydown', (e) => {
    if (optKeys(e) || e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); if (e.ctrlKey || e.metaKey) replaceAll(); else replaceOne(); }
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  layout();
  return { open, close, move, show, isOpen: () => !bar.hidden };
})();
// 편집기가 찾기 상태를 알릴 때 (문서를 고치거나 다른 문서를 열면 다시 찾은 결과)
function onFindStatus(st) {
  const bar = document.getElementById('find-bar');
  if (bar && !bar.hidden && typeof findUi !== 'undefined') findUi.show(st);
}
document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  const k = e.code;
  // Ctrl+F(⌘F) 찾기, Ctrl+H(Windows) · ⌘⌥F(맥) 바꾸기. 문서가 열려 있지 않으면 브라우저 찾기 그대로
  if (mod && !e.shiftKey && k === 'KeyF' && !e.altKey) { if (findUi.open(false)) e.preventDefault(); return; }
  if ((!IS_MAC && e.ctrlKey && !e.altKey && !e.shiftKey && k === 'KeyH') || (IS_MAC && e.metaKey && e.altKey && k === 'KeyF')) {
    if (findUi.open(true)) e.preventDefault();
    return;
  }
  if (!findUi.isOpen()) return;
  if (e.key === 'F3' || (mod && !e.altKey && k === 'KeyG')) { e.preventDefault(); findUi.move(e.shiftKey ? -1 : 1); }
  if (e.key === 'Escape' && !document.querySelector('.modal') && e.target.closest?.('.editor')) { findUi.close(); }
});

// ---------- 중요(★) ----------
// frontmatter important: true. 켜고 꺼도 수정일시는 바뀌지 않는다
function renderStar() {
  const b = $('btn-star');
  const on = !!S.doc?.important;
  b.textContent = on ? '★' : '☆';
  b.classList.toggle('on', on);
  b.title = on ? '중요 표시 끄기' : '중요 표시 (★ 중요 목록에서 따로 보기)';
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
}

async function toggleStar(id, value) {
  // 열려 있는 문서면 먼저 저장해 두어야 파일 시각이 어긋나지 않는다 (충돌 방지)
  if (S.doc?.id === id && !(await flush())) return;
  try {
    const r = await api.setImportant(id, value);
    if (S.doc?.id === id) {
      S.doc.important = r.important;
      S.doc.mtime = r.mtime;
      renderStar();
    }
    loadList();
  } catch (e) { toast('중요 표시 실패: ' + e.message, { error: true }); }
}
$('btn-star').addEventListener('click', () => { if (S.doc) toggleStar(S.doc.id, !S.doc.important); });

// ---------- 새 버전 알림 ----------
// 화면 파일이 바뀌면 [새로고침], 서버 코드가 바뀌면 [다시 시작] (검은 창을 직접 닫지 않아도 됨)
let uiBuild = null;
let updateShown = '';
async function checkUpdate() {
  let v;
  try { v = await (await fetch('/api/version', { cache: 'no-store' })).json(); } catch { return; }
  if (uiBuild === null) uiBuild = v.ui_build;
  const kind = v.server_stale ? 'server' : v.ui_build !== uiBuild ? 'ui' : '';
  const bar = $('update-bar');
  if (!kind) { if (updateShown) { bar.hidden = true; updateShown = ''; } renderGithubBar(); return; }
  if (updateShown === kind) return;
  updateShown = kind;
  bar.dataset.kind = kind;
  bar.innerHTML = '';
  bar.append(h('span', {}, kind === 'server' ? '앱이 업데이트되었습니다. 다시 시작하면 적용됩니다.' : '화면이 업데이트되었습니다.'),
    h('button', { onclick: () => (kind === 'server' ? restartApp(v.pid) : reloadPage()) }, kind === 'server' ? '다시 시작' : '새로고침'));
  bar.hidden = false;
}

async function reloadPage() {
  await flush();
  location.reload();
}

async function restartApp(oldPid) {
  if (!(await flush())) return;
  const bar = $('update-bar');
  bar.innerHTML = '';
  bar.append(h('span', {}, '다시 시작하는 중… (검은 창이 새로 열립니다)'));
  try { await fetch('/api/restart', { method: 'POST' }); } catch { /* 이미 끊겼으면 아래에서 기다림 */ }
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const v = await (await fetch('/api/version', { cache: 'no-store' })).json();
      if (v.pid !== oldPid) { location.reload(); return; }
    } catch { /* 바뀌는 중 */ }
  }
  bar.innerHTML = '';
  bar.append(h('span', {}, '다시 시작이 끝나지 않았습니다. run.bat 을 직접 실행해 주세요.'));
}
// ---------- GitHub 새 버전 ----------
// 시작할 때(설정에서 끌 수 있음)와 설정 > [업데이트 확인] 에서 GitHub 최신 버전과 비교 → [업데이트] 누르면 받아서 다시 시작
let ghInfo = null;
let ghDismissed = '';
async function checkGithub(force = false, { quiet = true } = {}) {
  try { ghInfo = await api.updateCheck(force); } catch (e) { if (!quiet) toast(e.message, { error: true }); return null; }
  if (ghInfo.error && !quiet) toast(ghInfo.error, { error: true });
  renderGithubBar();
  return ghInfo;
}

function renderGithubBar() {
  const bar = $('update-bar');
  if (updateShown) return; // 로컬 변경 알림([다시 시작]/[새로고침])이 먼저
  const g = ghInfo;
  if (!g?.available || ghDismissed === g.remote?.sha) { if (bar.dataset.kind === 'github') bar.hidden = true; return; }
  bar.innerHTML = '';
  bar.dataset.kind = 'github';
  const n = g.behind || g.changes?.length || 0;
  bar.append(h('span', {}, `새 버전이 있습니다${n ? ` (변경 ${n}건)` : ''}.`),
    h('button', { onclick: () => githubUpdateDialog() }, g.can_apply ? '업데이트…' : '자세히'),
    h('button', { class: 'ghost', onclick: () => { ghDismissed = g.remote?.sha || ''; bar.hidden = true; } }, '나중에'));
  bar.hidden = false;
}

// ---------- 문서 이전 버전 ----------
// 노트 백업(git) 커밋에 남은 이 문서의 예전 내용을 보고, 지금과 비교하고, 되돌린다
async function historyDialog() {
  if (!S.doc || !(await flush())) return;
  const doc = S.doc;
  let res;
  try { res = await api.history(doc.id); } catch (e) { toast('이전 버전을 읽지 못했습니다: ' + e.message, { error: true }); return; }
  if (!res.enabled || !res.items.length) {
    const dlg = openDialog({
      title: '이전 버전',
      body: h('div', { class: 'form' }, h('div', {}, res.reason || '아직 이전 버전이 없습니다.'),
        h('div', { class: 'hint' }, '이전 버전은 두 가지입니다. 로컬 기록: 문서가 바뀌기 직전 판을 이 PC에 자동으로 남깁니다(30일). ',
          '노트 백업: 백업할 때마다 GitHub에 남습니다(설정 > 백업 설정).')),
      buttons: [res.backup ? null : { label: '백업 설정…', onClick: () => { dlg.close(); backupDialog(); } }, { label: '닫기', primary: true }].filter(Boolean),
    });
    return;
  }
  const list = h('div', { class: 'ver-list' });
  const right = h('div', { class: 'ver-main' });
  const tabs = h('div', { class: 'seg ver-tabs' });
  const pane = h('div', { class: 'ver-pane' });
  const viewerEl = h('div', { class: 'viewer ver-viewer' });
  const viewer = createViewer(viewerEl);
  right.append(tabs, pane);
  let cur = null; // 고른 버전 {sha, path, ...내용}
  let mode = 'diff';
  const reasonOf = (m) => (m.match(/\(([^)]*)\)\s*$/) || [])[1] || m;

  function renderPane() {
    pane.innerHTML = '';
    for (const b of tabs.children) b.classList.toggle('on', b.dataset.mode === mode);
    if (!cur) return;
    if (mode === 'content') {
      viewer.show(cur.body, dirOf(cur.path));
      pane.append(h('div', { class: 'ver-title' }, cur.title || '(제목 없음)'), viewerEl);
      return;
    }
    const meta = cur.meta_changes.map((c) => h('div', { class: 'ver-meta' }, h('b', {}, c.label), ' ',
      h('span', { class: 'del' }, Array.isArray(c.old) ? c.old.join(', ') || '(없음)' : c.old || '(없음)'), ' → ',
      h('span', { class: 'add' }, Array.isArray(c.new) ? c.new.join(', ') || '(없음)' : c.new || '(없음)')));
    if (!cur.diff.length && !meta.length) {
      pane.append(h('div', { class: 'hint pad' }, '지금 내용과 같습니다'));
      return;
    }
    const lines = cur.diff.map((x) => x.t === '…'
      ? h('div', { class: 'dl skip' }, `… 같은 내용 ${x.n}줄 …`)
      : h('div', { class: 'dl ' + (x.t === '-' ? 'del' : x.t === '+' ? 'add' : '') }, h('span', { class: 'dm' }, x.t), x.s || ' '));
    pane.append(...meta, h('div', { class: 'ver-legend muted' }, h('span', { class: 'del' }, '− 이 버전에만 있음'), h('span', { class: 'add' }, '+ 지금만 있음')),
      h('div', { class: 'diff' }, ...lines));
  }
  for (const [m, label] of [['diff', '지금과 비교'], ['content', '이 버전 내용']]) {
    tabs.append(h('button', { 'data-mode': m, onclick: () => { mode = m; renderPane(); } }, label));
  }

  async function pick(it, btn) {
    for (const b of list.children) b.classList.toggle('on', b === btn);
    pane.innerHTML = '';
    pane.append(h('div', { class: 'hint pad' }, '불러오는 중…'));
    try {
      cur = it.kind === 'local' ? await api.localVersion(doc.id, it.ts) : await api.version(doc.id, it.sha, it.path);
      cur.kind = it.kind;
      cur.date = it.date;
    } catch (e) { cur = null; pane.innerHTML = ''; pane.append(h('div', { class: 'warn' }, e.message)); return; }
    renderPane();
  }
  list.append(h('div', { class: 'ver-now' }, res.backup && res.changed ? '지금 내용 (아직 백업 안 됨)' : '지금 내용'));
  const firstBackup = res.items.findIndex((x) => x.kind === 'backup');
  res.items.forEach((it, i) => {
    const local = it.kind === 'local';
    const btn = h('button', { class: 'ver-item' + (local ? ' local' : ''), onclick: () => pick(it, btn) },
      h('span', { class: 'ver-date' }, fmtDate(it.date)),
      h('span', { class: 'ver-kind ' + (local ? 'local' : 'backup'), title: local ? '로컬 기록: 바뀌기 직전 판 (이 PC)' : '노트 백업 커밋' }, local ? '이 PC' : '백업'),
      h('span', { class: 'muted' }, local ? it.msg : reasonOf(it.msg)),
      !local && it.path !== res.path ? h('span', { class: 'muted ver-old-name', title: it.path }, '이전 이름: ' + baseName(it.path)) : null,
      !local && !res.changed && i === firstBackup ? h('span', { class: 'ver-badge' }, '지금과 같음') : null);
    list.append(btn);
  });

  const dlg = openDialog({
    title: `이전 버전 — ${doc.title || '제목 없음'}`,
    width: '960px',
    body: h('div', {}, h('div', { class: 'ver-wrap' }, list, right),
      h('div', { class: 'hint' }, '이 PC: 문서가 바뀌기 직전 판(로컬 기록, 30일까지 — 오늘은 모두, 7일까지 시간마다, 30일까지 날마다). 백업: 노트 백업 때마다 남은 시점. ',
        '되돌려도 지금 내용은 이전 버전으로 남으므로 다시 되돌릴 수 있습니다.')),
    buttons: [{ label: '닫기' }, {
      label: '이 버전으로 되돌리기', primary: true,
      onClick: async () => {
        if (!cur) { toast('왼쪽에서 버전을 고르세요'); return false; }
        const when = fmtDate(cur.date);
        const local = cur.kind === 'local';
        if (!(await confirmDialog('이 버전으로 되돌리기', `문서의 제목·태그·상태·요약·본문을 ${when} ${local ? '판(이 PC)' : '백업 버전'}으로 바꿉니다. 지금 내용은 먼저 이전 버전으로 남겨 둡니다.`, '되돌리기'))) return false;
        try {
          if (!(await flush())) return false;
          const d = local ? await api.restoreLocal(doc.id, cur.ts) : await api.restoreVersion(doc.id, cur.sha, cur.path);
          if (S.doc?.id === doc.id) showDoc(d);
          loadList();
          toast(`${when} 버전으로 되돌렸습니다`);
        } catch (e) { toast(e.message, { error: true }); return false; }
        return true;
      },
    }],
  });
  dlg.el.classList.add('ver-dialog');
  const first = list.querySelector('.ver-item');
  if (first) pick(res.items[0], first);
}

function fmtDate(iso) {
  return iso ? iso.slice(0, 16).replace('T', ' ') : '';
}

function githubUpdateDialog() {
  const g = ghInfo;
  if (!g) return;
  const list = h('ul', { class: 'upd-list' }, (g.changes || []).map((c) =>
    h('li', {}, h('span', { class: 'mono upd-sha' }, c.sha), ' ', c.msg, ' ', h('span', { class: 'upd-date' }, fmtDate(c.date)))));
  openDialog({
    title: '새 버전 업데이트',
    width: '560px',
    body: h('div', { class: 'form' },
      h('div', {}, `지금: ${g.local?.short || '알 수 없음'} → 새 버전: ${g.remote?.short || ''}`),
      g.changes?.length ? list : null,
      g.reason ? h('div', { class: g.can_apply ? 'hint' : 'warn' }, g.reason) : null,
      h('div', { class: 'hint' }, g.can_apply
        ? '[업데이트]를 누르면 쓰던 내용을 저장하고 GitHub에서 새 파일을 받은 뒤 앱을 다시 시작합니다. 기록(records)과 설정은 그대로입니다.'
        : '이 PC는 개발용(git으로 받은 폴더)이라 자동 업데이트 대신 git 명령으로 받아야 합니다.')),
    buttons: g.can_apply ? [{ label: '취소' }, { label: '업데이트', primary: true, onClick: () => runGithubUpdate() }] : [{ label: '닫기', primary: true }],
  });
}

// 앱을 켤 때: 새 버전 확인 → 자동 업데이트면 받을 수 있을 때 바로 받고 다시 시작 (같은 버전은 이 창에서 한 번만 시도)
async function startupUpdate(auto) {
  const g = await checkGithub(false);
  if (!auto || !g?.available || !g.can_apply) return;
  const key = 'auto_update_tried';
  let tried = '';
  try { tried = sessionStorage.getItem(key) || ''; } catch { /* 못 읽으면 시도 */ }
  if (tried === g.remote?.sha) return; // 지난번 자동 업데이트가 실패한 버전이면 알림만
  try { sessionStorage.setItem(key, g.remote?.sha || ''); } catch { /* 이번만 */ }
  const bar = $('update-bar');
  bar.innerHTML = '';
  bar.dataset.kind = 'github';
  bar.append(h('span', {}, `새 버전${g.behind ? ` (변경 ${g.behind}건)` : ''}을 자동으로 받는 중입니다… 잠시 뒤 다시 시작합니다.`));
  bar.hidden = false;
  const ok = await runGithubUpdate();
  if (!ok) renderGithubBar(); // 실패하면 평소 알림([업데이트…])으로
}

async function runGithubUpdate() {
  if (!(await flush())) return false;
  const pid = (await (await fetch('/api/version', { cache: 'no-store' })).json()).pid;
  toast('업데이트 받는 중…', { ms: 600000 });
  try {
    const r = await api.updateApply();
    if (!r.updated) { toast(r.message || '이미 최신 버전입니다'); return true; }
    toast(r.requirements_changed ? '받았습니다. 필요한 패키지를 설치하며 다시 시작합니다…' : '받았습니다. 다시 시작합니다…');
    restartApp(pid);
    return true;
  } catch (e) {
    toast('업데이트 실패: ' + e.message, { error: true });
    return false;
  }
}

// ---------- 노트 백업 (git) ----------
async function backupDialog() {
  let st;
  try { st = await api.backupStatus(); } catch (e) { toast(e.message, { error: true }); return; }
  const remote = h('input', { value: st.remote || '', class: 'mono', placeholder: 'git@github.com:계정/records-backup.git 또는 https://github.com/계정/records-backup.git' });
  const branch = h('input', { value: st.branch_setting || '', class: 'mono', placeholder: st.pc_branch });
  const auto = h('select', {}, [['off', '자동 백업 안 함'], ['hourly', '1시간마다'], ['daily', '하루에 한 번']].map(([v, l]) => h('option', { value: v, selected: st.auto === v }, l)));
  const info = h('div', { class: 'hint' });
  const renderInfo = (s) => {
    const parts = [];
    if (!s.git) parts.push('⚠ git 이 설치되어 있지 않습니다 (Windows: git-scm.com 에서 설치, 맥: 터미널에서 xcode-select --install).');
    else if (!s.repo) parts.push('아직 백업한 적이 없습니다. [지금 백업]을 누르면 기록 폴더에 git 저장소를 만들고 첫 백업을 합니다.');
    else {
      if (s.last_commit) parts.push(`마지막 백업: ${fmtDate(s.last_commit.split('\t')[0])}`);
      if (s.changed != null) parts.push(`백업 안 된 변경: ${s.changed}개 파일`);
    }
    if (s.last?.error) parts.push(`⚠ 지난 백업 실패 (${ago(s.last.time)}): ${s.last.title || s.last.error}`);
    info.textContent = parts.join(' · ');
    // 백업에서 뺀 큰 파일: 하나씩 [나눠서 백업…]
    const sk = s.last?.skipped || [];
    skipBox.replaceChildren(...(sk.length ? [
      h('div', { class: 'hint' }, '95MB 넘어 백업에서 뺀 파일 (기록 폴더에는 그대로). 나눠 두면 90MB 조각이 백업됩니다:'),
      ...sk.map((x) => h('div', { class: 'row-between bk-skip' },
        h('span', { class: 'mono', title: x.path }, `${x.path} (${Math.round(x.size / 1048576)}MB)`),
        x.split === 'ok' ? h('span', { class: 'muted' }, '🧩 나눠 둠')
          : h('button', { class: 'outline', onclick: () => splitDialog(x.path, null, { after: async () => renderInfo(await api.backupStatus()) }) }, x.split === 'stale' ? '원본이 바뀜 — 다시 나누기…' : '나눠서 백업…'))),
    ] : []));
  };
  const skipBox = h('div', { class: 'bk-skips' });
  renderInfo(st);
  const save = async () => {
    const r = await api.backupSettings({ remote: remote.value.trim(), branch: branch.value.trim(), auto: auto.value });
    renderInfo(r);
    return r;
  };
  openDialog({
    title: '노트 백업 (git)',
    width: '600px',
    body: h('div', { class: 'form' },
      h('div', { class: 'hint' }, '기록 폴더 전체를 별도의 git 저장소(GitHub 비공개 저장소 권장)로 올려 보관합니다. 올리기만 하고, 다른 PC의 기록을 받아 합치지는 않습니다. 검색 인덱스와 휴지통은 올리지 않습니다.'),
      field('원격 저장소 주소 (비우면 이 PC 안에만 커밋)', remote),
      field(`브랜치 (비우면 PC 이름: ${st.pc_branch} — 여러 PC가 같은 저장소에 올려도 겹치지 않음)`, branch),
      h('div', { class: 'row-between' }, h('span', {}, '자동 백업 (앱이 켜져 있는 동안)'), auto),
      info, skipBox,
      h('div', { class: 'hint' }, '인증: 처음 올릴 때 GitHub 로그인 창이 뜨면 로그인하세요 (Git Credential Manager). SSH 주소를 쓰면 이 PC의 SSH 키를 저장소의 Deploy key(쓰기 허용)로 등록하세요.')),
    buttons: [
      { label: '닫기' },
      { label: '저장', onClick: async () => { try { await save(); toast('백업 설정을 저장했습니다'); } catch (e) { toast(e.message, { error: true }); return false; } return true; } },
      {
        label: '지금 백업', primary: true, closes: false,
        onClick: async () => {
          toast('백업 중… (처음이면 로그인 창이 뜰 수 있습니다)', { ms: 600000 });
          try {
            await save();
            const r = await api.backupRun();
            toast((r.pushed ? `백업했습니다 → ${r.remote} (${r.branch})` : r.committed ? '이 PC에 커밋했습니다 (원격 주소가 없어 올리지는 않음)' : '바뀐 내용이 없습니다') + backupSkipNote(r), { ms: r.skipped?.length ? 10000 : undefined });
            renderInfo(await api.backupStatus());
          } catch (e) { toast('백업 실패: ' + e.message, { error: true, ms: 10000 }); renderInfo(await api.backupStatus().catch(() => st)); }
          checkBackup();
        },
      },
    ],
  });
}

// ---------- 노트 백업 실패 알림 ----------
// 마지막 백업(자동·수동)이 실패했으면 상단에 원인과 할 일을 띄운다. [×]로 닫으면 같은 실패는 다시 띄우지 않음
let backupSt = null;
function ago(t) {
  if (!t) return '';
  const s = Math.max(0, Date.now() / 1000 - t);
  if (s < 90) return '방금';
  if (s < 3600) return `${Math.round(s / 60)}분 전`;
  if (s < 86400 * 2) return `${Math.round(s / 3600)}시간 전`;
  return `${Math.round(s / 86400)}일 전`;
}
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* 무시 */ } };

async function checkBackup() {
  try { backupSt = await api.backupStatus(); } catch { return; }
  renderBackupBar();
}

function renderBackupBar() {
  const bar = $('backup-bar');
  const l = backupSt?.last;
  if (!l?.error || l.kind === 'busy' || lsGet('backup_dismissed') === String(l.time)) { bar.hidden = true; return; }
  const kept = l.stage === 'push' ? ' 커밋은 이 PC에 저장되어 있고 올리기만 실패했습니다.' : '';
  const retryBtn = h('button', { onclick: () => retryBackup(retryBtn) }, '다시 시도');
  bar.innerHTML = '';
  bar.append(
    h('span', { class: 'bb-text' }, h('b', {}, `노트 백업 실패 (${ago(l.time)}${l.fails > 1 ? ` · ${l.fails}번째` : ''})`), ` — ${l.title || l.error}.${kept}`),
    retryBtn,
    h('button', { class: 'sub', onclick: backupFailDialog }, '자세히'),
    h('button', { class: 'x', title: '닫기 (같은 실패는 다시 알리지 않음)', 'aria-label': '닫기', onclick: () => { lsSet('backup_dismissed', String(l.time)); bar.hidden = true; } }, '×'));
  bar.hidden = false;
}

// 너무 커서(95MB 넘음, GitHub 한도 100MB) 백업에서 뺀 파일 안내
function skippedText(list) {
  return list.slice(0, 3).map((x) => `${x.path.split('/').pop()} (${Math.round(x.size / 1048576)}MB)`).join(', ') + (list.length > 3 ? ` 외 ${list.length - 3}개` : '');
}
function backupSkipNote(r) {
  if (!r.skipped?.length) return '';
  return ` · 95MB 넘어 백업에서 뺀 파일: ${skippedText(r.skipped)} (기록 폴더에는 그대로)` + (r.repacked?.length ? ' · 올리지 못한 백업은 그 파일을 빼고 다시 묶었습니다' : '');
}

async function retryBackup(btn) {
  if (btn) { btn.disabled = true; btn.textContent = '백업 중…'; }
  try {
    const r = await api.backupRun();
    toast((r.pushed ? '백업했습니다' : r.committed ? '이 PC에 커밋했습니다' : '백업했습니다 (바뀐 내용 없음)') + backupSkipNote(r), { ms: r.skipped?.length ? 10000 : undefined });
  } catch (e) { toast('백업 실패: ' + e.message, { error: true, ms: 10000 }); }
  await checkBackup();
}

function backupFailDialog() {
  const st = backupSt || {};
  const l = st.last || {};
  const fmtLocal = (t) => {
    if (!t) return '없음';
    const d = new Date(t * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} (${ago(t)})`;
  };
  const rows = [
    ['실패한 때', `${fmtLocal(l.time)} · ${l.reason === '자동' ? '자동 백업' : '직접 실행'}${l.fails > 1 ? ` · 연속 ${l.fails}번` : ''}`],
    ['실패한 단계', l.stage === 'push' ? 'GitHub에 올리기 (커밋은 이 PC에 저장됨)' : l.stage === 'commit' ? '이 PC에 커밋하기' : '시작 전'],
    ['마지막 성공', fmtLocal(l.ok_time)],
    ['마지막으로 올린 때', st.remote ? fmtLocal(l.pushed_time) : '원격 주소 없음'],
  ];
  if (st.unpushed != null) rows.push(['아직 안 올라간 커밋', `${st.unpushed}개`]);
  if (st.changed != null) rows.push(['백업 안 된 변경', `${st.changed}개 파일`]);
  const dlg = openDialog({
    title: '노트 백업 실패',
    width: '600px',
    body: h('div', { class: 'form' },
      h('div', { class: 'warn' }, h('b', {}, l.title || '백업 중 오류가 났습니다')),
      h('div', {}, h('b', {}, '할 일: '), l.action || ''),
      h('div', { class: 'bk-rows' }, ...rows.flatMap(([k, v]) => [h('span', { class: 'muted' }, k), h('span', {}, v)])),
      h('details', {}, h('summary', {}, 'git 오류 원문'), h('pre', { class: 'bk-raw mono' }, l.error || '')),
      h('div', { class: 'hint' }, l.reason === '자동'
        ? '자동 백업은 로그인 창을 띄우지 않습니다. 로그인이 필요하면 [다시 시도]를 눌러 직접 실행하세요.'
        : '')),
    buttons: [
      { label: '백업 설정…', onClick: () => { dlg.close(); backupDialog(); } },
      { label: '닫기' },
      { label: '다시 시도', primary: true, onClick: async () => { await retryBackup(); return true; } },
    ],
  });
}

setInterval(checkBackup, 5 * 60000);
window.addEventListener('focus', () => setTimeout(checkBackup, 800));

setInterval(checkUpdate, 60000);
window.addEventListener('focus', () => setTimeout(checkUpdate, 500));

// ---------- 시작 ----------
// index.html 의 `{Mod+K}` 같은 단축키 자리를 이 PC 의 키 이름으로
for (const el of document.querySelectorAll('[title*="{"], [placeholder*="{"]')) {
  for (const a of ['title', 'placeholder']) if (el.hasAttribute(a)) el.setAttribute(a, fillKeys(el.getAttribute(a), IS_MAC));
}
(async () => {
  try {
    await refreshAll();
    checkUpdate();
    checkBackup();
    const um = S.meta.settings.update_mode || (S.meta.settings.update_check === false ? 'off' : 'confirm');
    if (um !== 'off' && S.meta.settings.update_repo) setTimeout(() => startupUpdate(um === 'auto'), 3000);
  } catch (e) {
    toast('서버에 연결할 수 없습니다: ' + e.message, { error: true });
    return;
  }
  // 주소(#문서id, #/board …)나 새로고침 전 이동 기록의 화면을 연다
  const st = history.state?.v ? history.state : navParse();
  navIdx = history.state?.idx ?? 0;
  history.replaceState({ ...st, idx: navIdx }, '', navUrl(st));
  navRestoring = true;
  try { await navShow(st); } finally { navRestoring = false; }
  navButtons();
})();

// ---------- 목록에서 여러 문서 골라 한꺼번에 (Ctrl·⌘+클릭 하나씩, Shift+클릭 사이 모두) ----------
// 상태 · 태그 넣기/빼기 · 중요 · 바구니 · Word/PDF 하나로 묶어 내보내기 · 휴지통. Esc 로 풀기
let selAnchor = null;
function selBarEl() { // 처음 그릴 때 만든다 (첫 목록이 이 아래 코드보다 먼저 그려질 수 있음)
  if (!S.selBar) { S.selBar = h('div', { class: 'sel-bar', hidden: true, role: 'toolbar', 'aria-label': '고른 문서' }); $('items').after(S.selBar); }
  return S.selBar;
}
const visibleIds = () => [...$('items').querySelectorAll('.item[data-id]')].map((x) => x.dataset.id);
const selIds = () => visibleIds().filter((id) => S.sel.has(id)); // 목록 순서대로

/** 목록 줄 누르기에서 고르기를 처리했으면 true */
function selClick(e, id) {
  const mod = IS_MAC ? e.metaKey : e.ctrlKey;
  if (!mod && !e.shiftKey) return false;
  const ids = visibleIds();
  // 처음 고를 때는 지금 연 문서도 함께 (탐색기처럼: 파란 줄이 이미 고른 것)
  if (!S.sel.size && S.doc && ids.includes(S.doc.id) && S.doc.id !== id) { S.sel.add(S.doc.id); selAnchor = selAnchor || S.doc.id; }
  if (e.shiftKey && selAnchor && ids.includes(selAnchor)) {
    const [a, b] = [ids.indexOf(selAnchor), ids.indexOf(id)].sort((x, y) => x - y);
    for (const x of ids.slice(a, b + 1)) S.sel.add(x);
  } else {
    if (S.sel.has(id)) S.sel.delete(id); else S.sel.add(id);
    selAnchor = id;
  }
  paintSel();
  return true;
}
function selClear() {
  if (!S.sel.size) return;
  S.sel.clear();
  selAnchor = null;
  paintSel();
}
function paintSel() {
  for (const row of $('items').querySelectorAll('.item[data-id]')) row.classList.toggle('sel', S.sel.has(row.dataset.id));
  paintSelBar();
}
function paintSelBar() {
  const shown = visibleIds();
  for (const id of [...S.sel]) if (!shown.includes(id)) S.sel.delete(id); // 안 보이는 것은 고른 것에서 뺀다
  const n = S.sel.size;
  const selBar = selBarEl();
  selBar.hidden = !n;
  document.body.classList.toggle('has-sel', !!n);
  if (!n) return;
  const btn = (label, title, fn, cls = '') => h('button', { class: 'outline small ' + cls, title, onclick: (e) => fn(e.currentTarget) }, label);
  const statuses = ['예정', '진행', '완료', ...(S.meta.statuses || []).map((s) => s.status).filter((s) => s && !['예정', '진행', '완료'].includes(s))];
  selBar.replaceChildren(
    h('span', { class: 'sel-n' }, `${n}개 고름`),
    btn('상태 ▾', '고른 문서의 상태를 한꺼번에', (b) => openMenu(b, [...statuses.map((st) => ({ label: st, fn: () => runBulk('status', st, `상태 '${st}'`) })),
      { label: '없음', fn: () => runBulk('status', '', '상태 없음') }])),
    btn('태그 ▾', '고른 문서에 태그 넣기·빼기', (b) => openMenu(b, [
      { label: '태그 넣기…', fn: () => bulkTagDialog('tag_add') }, { label: '태그 빼기…', fn: () => bulkTagDialog('tag_remove') }])),
    btn('★', '중요 표시 켜기·끄기', (b) => openMenu(b, [
      { label: '★ 중요 표시', fn: () => runBulk('important', true, '중요 표시') }, { label: '☆ 중요 표시 끄기', fn: () => runBulk('important', false, '중요 표시 끔') }])),
    btn('🧺', '바구니에 담기 (정리 노트에 /바구니 로 넣기)', () => {
      const have = basketItems();
      const add = selIds().filter((id) => !have.some((x) => x.id === id)).map((id) => ({ id, title: S.items.find((i) => i.id === id)?.title || '', at: new Date().toISOString() }));
      setBasket([...have, ...add]);
      toast(`바구니에 ${add.length}개 담았습니다 (모두 ${have.length + add.length}개)`, { action: { label: '바구니 보기', fn: () => basketDialog() } });
    }),
    btn('내보내기…', '고른 문서를 PDF·Word·ODT 하나로 묶어 저장', () => exportManyDialog(selIds())),
    btn('휴지통', '고른 문서를 휴지통으로', async () => {
      const ids = selIds();
      if (await confirmDialog('여러 문서 삭제', `고른 문서 ${ids.length}개를 records/.trash 폴더로 옮깁니다. 휴지통에서 되살릴 수 있습니다.`, `${ids.length}개 삭제`, true)) runBulk('delete', null, '휴지통으로');
    }, 'sel-del'),
    h('span', { class: 'sel-sp' }),
    btn('모두', '목록에 보이는 문서 모두 고르기', () => { for (const id of visibleIds()) S.sel.add(id); paintSel(); }),
    btn('✕', '고르기 풀기 (Esc)', () => selClear()),
  );
}

async function runBulk(action, value, label) {
  const ids = selIds();
  if (!ids.length) return;
  const mine = S.doc && ids.includes(S.doc.id);
  if (mine && !(await flush())) return;
  let r;
  try { r = await api.bulk(ids, action, value); } catch (e) { toast(`${label} 실패: ${e.message}`, { error: true }); return; }
  const bad = r.failed.length ? ` — 안 된 것 ${r.failed.length}개: ${r.failed[0].error}` : '';
  toast(`${label}: ${r.done.length}개${bad}`, { error: !!r.failed.length });
  if (action === 'delete') {
    selClear();
    if (mine && r.done.includes(S.doc.id)) {
      clearTimeout(S.timer);
      S.dirty.clear();
      S.doc = null;
      $('doc-inner').hidden = true;
      $('backlinks').hidden = true;
      showToday();
      navGo({ v: 'today' }, { replace: true });
      document.title = '기록';
    }
  } else if (mine) {
    try { showDoc(await api.get(S.doc.id)); } catch { /* 목록만 새로 */ }
  }
  refreshAll();
}

function bulkTagDialog(action) {
  const add = action === 'tag_add';
  const ids = selIds();
  const have = [...new Set(ids.flatMap((id) => S.items.find((i) => i.id === id)?.tags || []))].sort();
  const list = h('datalist', { id: 'bulk-tags' }, (add ? (S.meta.tags || []).map((t) => t.tag) : have).map((t) => h('option', { value: t })));
  const inp = h('input', { type: 'text', list: 'bulk-tags', placeholder: add ? '태그 이름 (새 이름도 됨)' : '뺄 태그', autocomplete: 'off' });
  const chips = add ? null : h('div', { class: 'bulk-chips' }, have.length ? have.map((t) => h('button', { class: 'chip', onclick: () => { inp.value = t; inp.focus(); } }, t))
    : h('span', { class: 'hint' }, '고른 문서에 태그가 없습니다'));
  const go = () => {
    const v = inp.value.trim().replace(/^#/, '');
    if (!v) { inp.focus(); return false; }
    runBulk(action, v, add ? `태그 '${v}' 넣음` : `태그 '${v}' 뺌`);
    return true;
  };
  openDialog({
    title: `${ids.length}개 문서에 태그 ${add ? '넣기' : '빼기'}`, width: '420px',
    body: h('div', { class: 'form' }, inp, list, chips),
    buttons: [{ label: '취소' }, { label: add ? '넣기' : '빼기', primary: true, onClick: go }],
  });
  setTimeout(() => inp.focus(), 0);
}

$('items').addEventListener('click', (e) => { if (S.sel.size && !e.target.closest('.item')) selClear(); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !S.sel.size || document.querySelector('.modal, .pop:not([hidden])')) return;
  if (e.target.closest?.('.ProseMirror, input, textarea, select')) return;
  selClear();
});

// ---------- 여러 문서를 PDF·Word·ODT 하나로 (고른 순서, 순서는 창에서 바꿈) ----------
function exportManyDialog(ids, { title = '' } = {}) {
  let order = [...ids];
  let fmt = loadPref('export.format', 'pdf');
  const header = h('input', { type: 'checkbox', checked: loadPref('export.header', false) });
  const pageBreak = h('input', { type: 'checkbox', checked: loadPref('export.pageBreak', true) });
  const name = h('input', { type: 'text', value: title, placeholder: `비우면 "문서 ${ids.length}개 묶음_날짜"` });
  const titleOf = (id) => S.items.find((i) => i.id === id)?.title || basketItems().find((x) => x.id === id)?.title || id;
  const listBox = h('div', { class: 'xm-list' });
  const paint = () => {
    listBox.replaceChildren(...order.map((id, k) => h('div', { class: 'xm-row' },
      h('span', { class: 'xm-n' }, `${k + 1}`), h('span', { class: 'xm-t' }, titleOf(id)),
      h('button', { class: 'icon-btn', title: '위로', disabled: k === 0, onclick: () => { [order[k - 1], order[k]] = [order[k], order[k - 1]]; paint(); } }, '↑'),
      h('button', { class: 'icon-btn', title: '아래로', disabled: k === order.length - 1, onclick: () => { [order[k + 1], order[k]] = [order[k], order[k + 1]]; paint(); } }, '↓'),
      h('button', { class: 'icon-btn', title: '빼기', disabled: order.length === 1, onclick: () => { order = order.filter((x) => x !== id); paint(); } }, '✕'))));
  };
  paint();
  const choice = (value, t, sub) => {
    const b = h('button', { class: 'choice' + (fmt === value ? ' on' : '') }, h('span', { class: 'c-name' }, t), h('span', { class: 'c-sub' }, sub));
    b.addEventListener('click', () => { fmt = value; for (const x of b.parentElement.children) x.classList.toggle('on', x === b); });
    return b;
  };
  openDialog({
    title: `${ids.length}개 문서를 하나로 내보내기`, width: '520px',
    body: h('div', { class: 'form' },
      h('div', { class: 'choices' }, choice('pdf', 'PDF', '화면과 같은 모양'), choice('docx', 'Word (docx)', 'Word에서 고칠 수 있는 문서'),
        choice('odt', 'ODT', 'OpenOffice·LibreOffice용')),
      h('div', { class: 'hint' }, '이 순서대로 이어 붙입니다. 문서마다 제목이 들어갑니다.'), listBox,
      h('label', { class: 'check' }, pageBreak, '문서마다 새 쪽에서 시작'),
      h('label', { class: 'check' }, header, '머리 정보 넣기 (태그·상태·종류·작성/수정일·요약)'),
      h('label', {}, '파일 이름 ', name)),
    buttons: [{ label: '취소' }, {
      label: '저장할 곳 고르기…', primary: true,
      onClick: () => {
        savePref('export.format', fmt);
        savePref('export.header', header.checked);
        savePref('export.pageBreak', pageBreak.checked);
        runExportMany(order, { fmt, header: header.checked, pageBreak: pageBreak.checked, name: name.value.trim() });
        return true;
      },
    }],
  });
}

/** 문서 하나를 화면 밖에서 그려 PDF 용 HTML 로 (다이어그램은 다 그릴 때까지 기다림) */
async function renderDocHtml(d) {
  const box = h('div', { class: 'export-render' });
  document.body.append(box);
  const v = createViewer(box);
  try {
    v.show(d.body || '', dirOf(d.path));
    for (let i = 0; i < 80; i++) {
      const waiting = [...box.querySelectorAll('.cb-mermaid')].some((x) => !x.querySelector('svg, .cb-error'));
      if (!waiting) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const view = box.querySelector('.tiptap') || box;
    const copy = view.cloneNode(true);
    copy.querySelectorAll('.fold-btn').forEach((x) => x.remove());
      copy.querySelectorAll('.memo-on').forEach((x) => x.classList.remove('memo-on', 'memo-fin', 'memo-active')); // 메모 색은 인쇄하지 않음
      copy.querySelectorAll('[data-memo]').forEach((x) => x.removeAttribute('data-memo'));
    copy.querySelectorAll('.fold-hidden, .is-folded').forEach((x) => x.classList.remove('fold-hidden', 'is-folded'));
    return copy.innerHTML;
  } finally { v.destroy(); box.remove(); }
}

async function runExportMany(ids, { fmt, header, pageBreak, name }) {
  if (S.doc && ids.includes(S.doc.id) && !(await flush())) return;
  const htmls = {};
  if (fmt === 'pdf') {
    toast(`PDF 준비 중… 0/${ids.length}`, { ms: 120000 });
    try {
      for (const [k, id] of ids.entries()) {
        htmls[id] = await renderDocHtml(await api.get(id));
        toast(`PDF 준비 중… ${k + 1}/${ids.length}`, { ms: 120000 });
      }
    } catch (e) { toast('문서를 읽지 못했습니다: ' + e.message, { error: true }); return; }
  }
  toast('저장 창을 열었습니다 — 저장할 곳과 이름을 고르세요', { ms: 60000 });
  try {
    const themeCss = document.getElementById('code-theme')?.textContent || '';
    const r = await api.exportMany({ ids, format: fmt, header, page_break: pageBreak, htmls, theme_css: themeCss, name });
    if (r.cancelled) { toast('내보내기를 취소했습니다', { ms: 1500 }); return; }
    toast(`${r.count}개 문서를 저장했습니다: ${r.path}`, { action: { label: '폴더 열기', fn: () => api.open(r.path, null, true).catch((e) => toast(e.message, { error: true })) } });
  } catch (e) { toast('내보내기 실패: ' + e.message, { error: true }); }
}

// ---------- 링크 미리 보기: 노트 링크·참조 문서에 마우스를 올리면 앞부분·상태·남은 할 일 ----------
const peekPop = h('div', { class: 'peek-pop', hidden: true, role: 'tooltip' });
document.body.append(peekPop);
const peekCache = new Map(); // 열쇠 → {at, doc}
let peekTimer = null;
let peekFor = null;
function hidePeek() {
  clearTimeout(peekTimer);
  peekFor = null;
  peekPop.hidden = true;
}
function peekKey(a) {
  if (a.dataset.peekId) return { key: 'id:' + a.dataset.peekId, load: () => api.peek(a.dataset.peekId) };
  const from = a.closest('#rpane') ? rpane.doc() : a.closest('#editor .tiptap, .viewer-doc') ? S.doc : null;
  if (!from) return null;
  const href = a.getAttribute('href') || '';
  if (!href || isExternal(href) || href.startsWith('#') || !/\.md$/i.test(safeDecode(href.split('#')[0]))) return null;
  return { key: `href:${from.id}:${href}`, load: async () => (await api.peekHref(href, from.id)).doc };
}
function showPeek(a, d) {
  const due = (t) => (t.due ? h('span', { class: 'peek-due ' + (dueState(t.due) || '') }, t.due.slice(5)) : null);
  peekPop.replaceChildren(...[
    h('div', { class: 'peek-head' }, h('span', { class: 'peek-title' }, d.title || '(제목 없음)'), statusBadge(d.status)),
    h('div', { class: 'peek-meta' }, [...d.tags.map((t) => '#' + t), d.updated ? '수정 ' + shortTime(d.updated) : ''].filter(Boolean).join(' · ')),
    d.summary ? h('div', { class: 'peek-sum' }, d.summary) : null,
    d.excerpt ? h('div', { class: 'peek-ex' }, d.excerpt) : (!d.summary ? h('div', { class: 'peek-ex dim' }, '(내용 없음)') : null),
    d.todo_total ? h('div', { class: 'peek-todo' },
      h('div', { class: 'peek-todo-h' }, d.todo_open ? `남은 할 일 ${d.todo_open} / ${d.todo_total}` : `할 일 ${d.todo_total}개 모두 끝냄`),
      ...d.todos.map((t) => h('div', { class: 'peek-todo-r' }, '☐ ', t.text, due(t))),
      d.todo_open > d.todos.length ? h('div', { class: 'peek-more' }, `… 외 ${d.todo_open - d.todos.length}개`) : null) : null,
  ].filter(Boolean)); // replaceChildren 은 null 을 글자로 넣는다
  peekPop.hidden = false;
  const r = a.getBoundingClientRect();
  const w = peekPop.offsetWidth, ht = peekPop.offsetHeight;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
  const below = r.bottom + 6 + ht < window.innerHeight - 8;
  peekPop.style.left = left + 'px';
  peekPop.style.top = (below ? r.bottom + 6 : Math.max(8, r.top - ht - 6)) + 'px';
}
document.addEventListener('mouseover', (e) => {
  const a = e.target.closest?.('a');
  if (a === peekFor) return;
  if (!a) { if (peekFor) hidePeek(); return; }
  const k = peekKey(a);
  hidePeek();
  if (!k) return;
  peekFor = a;
  peekTimer = setTimeout(async () => {
    let hit = peekCache.get(k.key);
    if (!hit || Date.now() - hit.at > 20000) {
      try { hit = { at: Date.now(), doc: await k.load() }; } catch { hit = { at: Date.now(), doc: null }; }
      peekCache.set(k.key, hit);
    }
    if (peekFor === a && a.isConnected && hit.doc) showPeek(a, hit.doc);
  }, 450);
});
document.addEventListener('mouseout', (e) => { if (peekFor && !peekFor.contains(e.relatedTarget)) hidePeek(); });
for (const ev of ['mousedown', 'keydown', 'wheel']) document.addEventListener(ev, hidePeek, true);
window.addEventListener('blur', hidePeek);

rpane.restore(); // 새로고침하기 전에 띄워 둔 오른쪽 노트
