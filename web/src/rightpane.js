// 나란히 보기: 편집 칸 오른쪽에 노트 하나를 더 띄운다 (읽기 전용). 고치려면 [⇄] 로 왼쪽과 바꾼다.
// 왼쪽에서 다른 노트로 가도 그대로 있고, 닫거나 다른 노트를 띄울 때까지 남는다. 이 탭에서 새로고침해도 다시 뜬다(sessionStorage).
// 칸반·달력처럼 넓게 쓰는 화면(board-mode)에서는 CSS 로 잠깐 감춘다.
import { api, dirOf } from './api.js';
import { createViewer } from './editor.js';
import { h, toast } from './ui.js';
import { PANE, needsRoom, panePct } from './panemath.js';

const WIDTH_KEY = 'rpane_w';
const OPEN_KEY = 'rpane';

/**
 * opts: getLeft() → 왼쪽에 열린 문서, openLeft(id), onLink(href, 문서), onLayout(), listHidden(), hideList(잠깐 숨김: true|false),
 *       badge(상태) → 요소, time(글자) → 짧은 때
 */
export function createRightPane(opts) {
  const left = document.getElementById('doc');
  let doc = null;
  let seq = 0;
  let back = []; // 오른쪽 칸 안에서 지나온 노트 [{id, scroll}]
  let hidList = false; // 자리를 만들려고 노트 목록을 숨겼는지 → 닫을 때 되돌림
  let timer = null;

  const btn = (label, title, fn, cls = '') => h('button', { type: 'button', class: cls, title, 'aria-label': title, onclick: fn }, label);
  const backBtn = btn('‹', '오른쪽 칸의 이전 노트', () => goBack(), 'icon ghost');
  const RO = '읽기 전용';
  const roEl = btn(RO, '오른쪽 노트는 읽기 전용입니다. 누르면 맨 위로', () => { scroller.scrollTop = 0; }, 'rpane-ro');
  const titleEl = h('h1', { class: 'trash-title' });
  const info = h('div', { class: 'muted trash-info rpane-info' });
  const bodyEl = h('div', { class: 'viewer' });
  const scroller = h('div', { class: 'rpane-scroll' }, titleEl, info, h('hr'), bodyEl);
  const grip = h('div', { class: 'list-resizer rpane-grip', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': '오른쪽 칸 폭', tabindex: 0,
    title: '끌어서 폭 바꾸기 · 두 번 누르면 기본 폭' });
  const el = h('aside', { class: 'rpane', id: 'rpane', 'aria-label': '오른쪽 노트 (읽기 전용)', hidden: true },
    grip,
    h('div', { class: 'rpane-bar' }, backBtn, roEl,
      btn('⇄ 좌우 바꾸기', '이 노트를 왼쪽으로 옮겨 고칩니다. 왼쪽 노트는 오른쪽으로 옵니다', () => swap(), 'outline small'),
      btn('✕', '오른쪽 칸 닫기', () => close(), 'icon ghost')),
    scroller);
  left.after(el);
  // 큰 제목이 위로 사라지면 '읽기 전용' 자리에 제목 (높이는 그대로)
  let away = false;
  const paintRo = () => {
    roEl.classList.toggle('on', away);
    roEl.textContent = away ? titleEl.textContent : RO;
    roEl.title = (away ? titleEl.textContent + '\n' : '') + '읽기 전용 · 누르면 맨 위로';
  };
  new IntersectionObserver((es) => {
    const e = es[es.length - 1];
    if (el.hidden) return;
    away = !e.isIntersecting && e.boundingClientRect.bottom <= scroller.getBoundingClientRect().top + 1;
    paintRo();
  }).observe(titleEl);
  const viewer = createViewer(bodyEl, { onLink: (href) => doc && opts.onLink(href, doc) });

  function setWidth(pct, save = true) {
    if (pct == null || pct === PANE.def) document.documentElement.style.removeProperty('--rpane-w');
    else document.documentElement.style.setProperty('--rpane-w', pct + '%');
    if (save) { try { if (pct == null) localStorage.removeItem(WIDTH_KEY); else localStorage.setItem(WIDTH_KEY, String(pct)); } catch { /* 이번만 */ } }
    opts.onLayout();
  }
  try { const w = Number(localStorage.getItem(WIDTH_KEY)); if (w >= PANE.min && w <= PANE.max) document.documentElement.style.setProperty('--rpane-w', w + '%'); } catch { /* 기본 */ }
  const widthTo = (px) => panePct(px, left.offsetWidth + el.offsetWidth, el.parentElement.clientWidth);
  let drag = null;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    drag = { x: e.clientX, w: el.offsetWidth, pct: null };
    grip.setPointerCapture(e.pointerId);
    document.body.classList.add('list-resizing');
  });
  grip.addEventListener('pointermove', (e) => { if (drag) { drag.pct = widthTo(drag.w + drag.x - e.clientX); setWidth(drag.pct, false); } });
  const end = () => {
    if (!drag) return;
    const { pct } = drag;
    drag = null;
    document.body.classList.remove('list-resizing');
    if (pct != null) setWidth(pct);
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('dblclick', () => setWidth(null));
  grip.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); setWidth(widthTo(el.offsetWidth + (e.key === 'ArrowLeft' ? 20 : -20))); }
  });

  function paint(d, scroll) {
    doc = d;
    titleEl.textContent = d.title || '(제목 없음)';
    info.replaceChildren(...[opts.badge(d.status), h('span', {}, [...(d.tags || []).map((t) => '#' + t), d.updated ? '수정 ' + opts.time(d.updated) : ''].filter(Boolean).join(' · '))].filter(Boolean));
    viewer.show((d.body || '').replace(/^\n+/, ''), dirOf(d.path));
    scroller.scrollTop = scroll;
    paintRo();
    backBtn.hidden = !back.length;
    try { sessionStorage.setItem(OPEN_KEY, d.id); } catch { /* 새로고침하면 닫힘 */ }
  }
  function makeRoom() {
    if (opts.listHidden() || document.body.classList.contains('board-mode')) return;
    if (needsRoom(left.offsetWidth, el.offsetWidth, el.parentElement.clientWidth)) { opts.hideList(true); hidList = true; }
  }

  /** 오른쪽에 띄우기. 못 읽으면 지금 것을 그대로 둔다 */
  async function show(id, { scroll = 0, push = true, quiet = false } = {}) {
    const my = ++seq;
    let d;
    try { d = await api.get(id); } catch (e) {
      if (my === seq && !quiet) toast(e.status === 404 ? '문서를 찾을 수 없습니다 (외부에서 지워졌을 수 있음)' : e.message, { error: true });
      return false;
    }
    if (my !== seq) return false;
    if (push && doc && doc.id !== id) back = [...back.slice(-29), { id: doc.id, scroll: scroller.scrollTop }];
    const wasOpen = !el.hidden;
    el.hidden = false;
    paint(d, scroll);
    if (!wasOpen) { makeRoom(); opts.onLayout(); }
    return true;
  }
  async function goBack() {
    const to = back.pop();
    if (to && !(await show(to.id, { scroll: to.scroll, push: false }))) backBtn.hidden = !back.length;
  }
  function close() {
    seq++;
    clearTimeout(timer);
    doc = null;
    back = [];
    el.hidden = true;
    viewer.show('', 'notes');
    try { sessionStorage.removeItem(OPEN_KEY); } catch { /* 기억 없음 */ }
    if (hidList && opts.listHidden()) opts.hideList(false);
    hidList = false;
    opts.onLayout();
  }
  async function swap() {
    if (!doc) return;
    const right = { id: doc.id, scroll: scroller.scrollTop };
    const was = opts.getLeft();
    if (was?.id === right.id) { toast('왼쪽과 오른쪽이 같은 노트입니다'); return; }
    const leftScroll = left.scrollTop;
    await opts.openLeft(right.id);
    if (opts.getLeft()?.id !== right.id) return; // 왼쪽 노트를 저장하지 못해 옮기지 않음
    if (was) await show(was.id, { scroll: leftScroll, push: false }); else close(); // 왼쪽이 노트가 아니었으면(오늘 등) 옮기기만
    requestAnimationFrame(() => { left.scrollTop = right.scroll; });
  }
  /** 저장·목록 갱신·창으로 돌아온 뒤: 띄운 노트가 바뀌었으면 보던 자리 그대로 다시 그린다 */
  function refreshSoon() {
    if (!doc) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const cur = doc;
      const my = seq;
      if (!cur) return;
      try {
        const d = await api.get(cur.id);
        if (my === seq && doc === cur && Math.abs(d.mtime - cur.mtime) > 1e-3) paint(d, scroller.scrollTop);
      } catch (e) {
        if (my === seq && doc === cur && e.status === 404) { close(); toast('오른쪽에 띄운 노트가 지워져 닫았습니다'); }
      }
    }, 200);
  }

  return {
    show, close, swap, refreshSoon,
    doc: () => doc,
    /** 사용자가 목록을 직접 숨기거나 보이게 했으면 닫을 때 건드리지 않는다 */
    listTouched() { hidList = false; },
    restore() { let id = null; try { id = sessionStorage.getItem(OPEN_KEY); } catch { /* 없음 */ } if (id) show(id, { quiet: true }); },
  };
}
