// 공통 UI: 토스트, 대화상자, 선택 팝업(피커), 메뉴

import { imeEnter } from './imeenter.js';

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

// Windows 한글 IME: 조합 중 Enter 뒤에 keydown 13이 한 번 더 온다.
// 팝업에서 선택을 끝낸 직후 그 Enter가 편집기로 들어가 줄바꿈되는 것을 막는다.
let swallowUntil = 0;
export function swallowNextEnter(ms = 120) { swallowUntil = Date.now() + ms; }
window.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && Date.now() < swallowUntil) {
    swallowUntil = 0;
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

// ---------- 토스트 ----------
let toastTimer = null;
export function toast(msg, { action, ms = 4000, error = false } = {}) {
  const el = document.getElementById('toast');
  el.innerHTML = '';
  el.classList.toggle('error', error);
  el.append(h('span', {}, msg));
  if (action) {
    el.append(h('button', { onclick: () => { hide(); action.fn(); } }, action.label));
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  const hide = () => { el.hidden = true; };
  toastTimer = setTimeout(hide, action ? Math.max(ms, 7000) : ms);
}

// ---------- 대화상자 ----------
export function openDialog({ title, body, buttons = [], width, onClose }) {
  const prevFocus = document.activeElement;
  const back = h('div', { class: 'modal-back' });
  const box = h('div', { class: 'modal', role: 'dialog', 'aria-label': title });
  if (width) box.style.width = width;
  const foot = h('div', { class: 'modal-foot' });
  let closed = false;
  const close = (result) => {
    if (closed) return;
    closed = true;
    back.remove();
    document.removeEventListener('keydown', onKey, true);
    onClose?.(result);
    if (prevFocus && document.contains(prevFocus)) prevFocus.focus?.();
  };
  const primary = buttons.find((b) => b.primary);
  for (const b of buttons) {
    foot.append(h('button', {
      class: b.primary ? 'primary' : b.danger ? 'danger' : '',
      onclick: async () => { const keep = await b.onClick?.(close); if (keep !== false && !closed && b.closes !== false) close(b.value); },
    }, b.label));
  }
  box.append(h('div', { class: 'modal-title' }, title), body, foot);
  back.append(box);
  back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
  const onKey = (e) => {
    if (e.target?.closest?.('[data-own-keys]')) return; // 창 안의 작은 입력 줄이 Enter·Esc 를 스스로 처리 (예: 이름 입력)
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && primary && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') {
      e.preventDefault();
      foot.querySelector('.primary')?.click();
    }
  };
  document.addEventListener('keydown', onKey, true);
  document.body.append(back);
  setTimeout(() => (box.querySelector('[autofocus]') || box.querySelector('input,button.choice,button.primary'))?.focus(), 0);
  return { el: box, close };
}

export function confirmDialog(title, message, okLabel = '확인', danger = false) {
  return new Promise((resolve) => {
    openDialog({
      title, body: h('div', { class: 'modal-text' }, message),
      buttons: [{ label: '취소', value: false }, { label: okLabel, primary: !danger, danger, value: true, onClick: () => resolve(true) }],
      onClose: () => resolve(false),
    });
  });
}

// ---------- 선택 팝업 (언어·템플릿·문서 검색) ----------
// load(q) → [{ label, sub, html }] ; 조합 중 Enter는 조합이 끝난 뒤 선택
/**
 * multi: 여러 개 고르기 (선택) = { key(it) → 고유값 (없으면 고를 수 없는 줄), onPickMany(items, q), unit: '개', extra() → 아래 줄에 더할 요소 }
 *   Tab: 지금 줄 체크·풀기 후 다음 줄 · Enter: 체크한 것이 있으면 모두 넣기, 없으면 지금 줄 하나
 *   체크칸 클릭·Ctrl/⌘(Shift)+클릭: 체크 · 검색어를 바꿔도 체크는 남음 (위 꼬리표에서 ✕로 빼기)
 * grid: 기호처럼 짧은 것을 바둑판으로 (선택). 줄마다 it.group 이 바뀌면 소제목, ←→↑↓ 로 이동, 아래 줄에 describe(it)
 */
export function openPicker({ rect, placeholder = '', load, onPick, onClose, emptyText = '결과 없음', initial = '', className = '', hint = '', multi = null, grid = null }) {
  const pop = h('div', { class: 'pop picker' + (className ? ' ' + className : '') + (multi ? ' multi' : '') + (grid ? ' grid' : '') });
  const input = h('input', { class: 'picker-input', placeholder, autocomplete: 'off' });
  if (initial) input.value = initial;
  const list = h('div', { class: 'picker-list' });
  const chips = h('div', { class: 'picker-chips', hidden: true });
  const foot = h('div', { class: 'picker-foot', hidden: !multi });
  pop.append(input, chips, list, foot);
  const desc = grid && h('div', { class: 'picker-desc' });
  if (desc) pop.append(desc);
  if (hint) pop.append(h('div', { class: 'picker-hint' }, hint));
  document.body.append(pop);
  let items = [];
  let index = 0;
  let seq = 0;
  let closed = false;
  let alt = false; // Ctrl·⌘ 와 함께 골랐는지 (한글 조합 중 Enter 는 조합이 끝난 뒤 고르므로 기억해 둔다)
  const chosen = new Map(); // 고른 순서대로
  const keyOf = (it) => (multi && it ? multi.key(it) : null);

  const footBtn = (label, title, fn) => {
    const b = h('button', { type: 'button', class: 'link-btn', title }, label);
    b.addEventListener('mousedown', (e) => { e.preventDefault(); fn(); }); // 검색칸 포커스 유지
    return b;
  };
  const allBtn = multi && footBtn('결과 모두 고르기', '지금 보이는 검색 결과를 모두 체크합니다', () => {
    const keys = items.map(keyOf).filter((k) => k != null);
    const allOn = keys.length && keys.every((k) => chosen.has(k));
    items.forEach((it) => { const k = keyOf(it); if (k == null) return; if (allOn) chosen.delete(k); else chosen.set(k, it); });
    render();
  });
  const goBtn = multi && footBtn('넣기', '체크한 것을 모두 넣습니다 (Enter)', () => pickMany());
  if (multi) foot.append(h('span', { class: 'muted' }, 'Tab 체크 · Enter 넣기'), multi.extra?.() || '', allBtn, goBtn);

  const renderChosen = () => {
    if (!multi) return;
    chips.innerHTML = '';
    chips.hidden = !chosen.size;
    for (const [k, it] of chosen) {
      const x = h('button', { type: 'button', class: 'picker-chip-x', title: '빼기', 'aria-label': '빼기' }, '✕');
      x.addEventListener('mousedown', (e) => { e.preventDefault(); chosen.delete(k); render(); });
      chips.append(h('span', { class: 'picker-chip', title: it.label || '' }, h('span', { class: 'ellipsis' }, it.label || ''), x));
    }
    const keys = items.map(keyOf).filter((k) => k != null);
    allBtn.textContent = keys.length && keys.every((k) => chosen.has(k)) ? '결과 모두 풀기' : '결과 모두 고르기';
    allBtn.disabled = !keys.length;
    goBtn.textContent = chosen.size ? `${chosen.size}${multi.unit || '개'} 넣기` : '넣기';
    goBtn.disabled = !chosen.size;
  };
  const render = () => {
    list.innerHTML = '';
    renderChosen();
    if (desc) desc.textContent = items[index] ? grid.describe(items[index]) : '';
    if (!items.length) { list.append(h('div', { class: 'pop-empty' }, emptyText)); return; }
    items.forEach((it, i) => {
      if (grid && it.group !== items[i - 1]?.group) list.append(h('div', { class: 'pop-group' }, it.group));
      const k = keyOf(it);
      const row = h('div', { class: 'pop-item' + (i === index ? ' active' : '') + (k != null && chosen.has(k) ? ' chosen' : ''), 'data-i': i });
      if (multi) row.append(k != null ? h('span', { class: 'pk-check', title: '체크 (Tab)' }, chosen.has(k) ? '☑' : '☐') : h('span', { class: 'pk-check none' }));
      row.append(h('span', { class: 'pop-label', html: it.html || escapeHtml(it.label) }));
      if (it.sub) row.append(h('span', { class: 'pop-sub' }, it.sub));
      list.append(row);
    });
    list.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
    if (grid && index === 0) list.scrollTop = 0; // 첫 소제목까지 보이게
  };
  // 바둑판에서 위·아래: 그 방향의 가장 가까운 줄에서 좌우로 가장 가까운 칸 (소제목마다 줄이 끊겨 칸 수로 셀 수 없음)
  const gridMove = (d) => {
    const cells = [...list.querySelectorAll('.pop-item')].map((el, i) => ({ i, r: el.getBoundingClientRect() }));
    const cur = cells[index].r;
    const next = cells.filter((c) => (d > 0 ? c.r.top > cur.top + 2 : c.r.top < cur.top - 2));
    if (!next.length) return;
    const row = d > 0 ? Math.min(...next.map((c) => c.r.top)) : Math.max(...next.map((c) => c.r.top));
    index = next.filter((c) => Math.abs(c.r.top - row) < 2).sort((a, b) => Math.abs(a.r.left - cur.left) - Math.abs(b.r.left - cur.left))[0].i;
    render();
  };
  const toggle = (i) => {
    const it = items[i];
    const k = keyOf(it);
    if (k == null) return false;
    if (chosen.has(k)) chosen.delete(k); else chosen.set(k, it);
    return true;
  };
  const refresh = async () => {
    const my = ++seq;
    const res = await load(input.value);
    if (my !== seq || closed) return;
    items = res;
    index = 0;
    render();
    if (rect) placeAt();
  };
  let t = null;
  const refreshSoon = () => { clearTimeout(t); t = setTimeout(refresh, 120); };
  const close = (picked) => {
    if (closed) return;
    closed = true;
    pop.remove();
    document.removeEventListener('mousedown', outside, true);
    if (!picked) onClose?.();
  };
  const pick = (i) => {
    const it = items[i];
    if (closed || !it) return; // 이미 골랐으면 다시 고르지 않음 (새 문서가 둘 생기던 것)
    const q = input.value;
    swallowNextEnter();
    close(true);
    onPick(it, q, alt);
  };
  const pickMany = () => {
    if (closed || !chosen.size) return;
    const q = input.value;
    swallowNextEnter();
    close(true);
    multi.onPickMany([...chosen.values()], q);
  };
  const placeAt = () => {
    pop.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8))}px`;
    const hgt = pop.offsetHeight;
    const below = rect.bottom + 4 + hgt <= window.innerHeight;
    pop.style.top = `${below ? rect.bottom + 4 : Math.max(4, rect.top - hgt - 4)}px`;
  };
  input.addEventListener('input', refreshSoon);
  const ime = imeEnter(async () => {
    clearTimeout(t);
    await refresh();
    if (multi && chosen.size) pickMany(); else pick(index);
  });
  input.addEventListener('compositionend', () => ime.end());
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.keyCode === 229) alt = e.ctrlKey || e.metaKey;
    if (e.isComposing || e.keyCode === 229) { if (e.key === 'Enter') ime.key(true); return; }
    if (e.key === 'Enter' && !ime.key(false)) { e.preventDefault(); return; }
    if (grid && /^Arrow/.test(e.key) && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      if (!items.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { gridMove(e.key === 'ArrowDown' ? 1 : -1); return; }
      index = Math.max(0, Math.min(items.length - 1, index + (e.key === 'ArrowRight' ? 1 : -1)));
      render();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!items.length) return;
      index = (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      render();
    } else if (multi && e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      if (toggle(index) && index < items.length - 1) index++;
      render();
    } else if (multi && e.key === 'Enter' && chosen.size) {
      e.preventDefault();
      pickMany();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      pick(index);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });
  list.addEventListener('mousedown', (e) => {
    const row = e.target.closest('.pop-item');
    if (!row) return;
    e.preventDefault();
    const i = Number(row.dataset.i);
    // 체크칸·Ctrl/⌘/Shift+클릭, 또는 이미 고른 것이 있으면 클릭은 체크 (고른 것을 잃지 않게)
    if (multi && keyOf(items[i]) != null && (e.target.closest('.pk-check') || e.ctrlKey || e.metaKey || e.shiftKey || chosen.size)) {
      index = i; toggle(i); render(); return;
    }
    alt = e.ctrlKey || e.metaKey;
    pick(i);
  });
  if (grid) list.addEventListener('mouseover', (e) => {
    const it = items[Number(e.target.closest('.pop-item')?.dataset.i ?? -1)];
    desc.textContent = it || items[index] ? grid.describe(it || items[index]) : '';
  });
  const outside = (e) => { if (!pop.contains(e.target)) close(); };
  document.addEventListener('mousedown', outside, true);
  if (rect) placeAt();
  refresh();
  setTimeout(() => input.focus(), 0);
  return { close };
}

// ---------- 메뉴 ----------
export function openMenu(anchor, items) {
  const r = anchor.getBoundingClientRect();
  const pop = h('div', { class: 'pop menu' });
  for (const it of items) {
    pop.append(h('div', {
      class: 'pop-item' + (it.danger ? ' danger' : ''),
      onmousedown: (e) => { e.preventDefault(); close(); it.fn(); },
    }, it.label));
  }
  document.body.append(pop);
  // 아래 공간이 모자라면 위로 연다 (화면 아래쪽 막대의 단추)
  const up = r.bottom + 4 + pop.offsetHeight > window.innerHeight - 4 && r.top - 4 - pop.offsetHeight > 4;
  pop.style.top = `${up ? r.top - 4 - pop.offsetHeight : r.bottom + 4}px`;
  pop.style.left = `${Math.max(4, r.right - pop.offsetWidth)}px`;
  const close = () => { pop.remove(); document.removeEventListener('mousedown', outside, true); };
  const outside = (e) => { if (!pop.contains(e.target)) close(); };
  setTimeout(() => document.addEventListener('mousedown', outside, true), 0);
  return { close };
}
