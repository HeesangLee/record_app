// 공통 UI: 토스트, 대화상자, 선택 팝업(피커), 메뉴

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
export function openPicker({ rect, placeholder = '', load, onPick, onClose, emptyText = '결과 없음', initial = '', className = '', hint = '' }) {
  const pop = h('div', { class: 'pop picker' + (className ? ' ' + className : '') });
  const input = h('input', { class: 'picker-input', placeholder, autocomplete: 'off' });
  if (initial) input.value = initial;
  const list = h('div', { class: 'picker-list' });
  pop.append(input, list);
  if (hint) pop.append(h('div', { class: 'picker-hint' }, hint));
  document.body.append(pop);
  let items = [];
  let index = 0;
  let seq = 0;
  let closed = false;
  let pendingEnter = false;

  const render = () => {
    list.innerHTML = '';
    if (!items.length) { list.append(h('div', { class: 'pop-empty' }, emptyText)); return; }
    items.forEach((it, i) => {
      const row = h('div', { class: 'pop-item' + (i === index ? ' active' : ''), 'data-i': i });
      row.append(h('span', { class: 'pop-label', html: it.html || escapeHtml(it.label) }));
      if (it.sub) row.append(h('span', { class: 'pop-sub' }, it.sub));
      list.append(row);
    });
    list.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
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
    if (!it) return;
    const q = input.value;
    swallowNextEnter();
    close(true);
    onPick(it, q);
  };
  const placeAt = () => {
    pop.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8))}px`;
    const hgt = pop.offsetHeight;
    const below = rect.bottom + 4 + hgt <= window.innerHeight;
    pop.style.top = `${below ? rect.bottom + 4 : Math.max(4, rect.top - hgt - 4)}px`;
  };
  input.addEventListener('input', refreshSoon);
  input.addEventListener('compositionend', () => {
    if (!pendingEnter) return;
    pendingEnter = false;
    clearTimeout(t);
    refresh().then(() => pick(index));
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) { if (e.key === 'Enter') pendingEnter = true; return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!items.length) return;
      index = (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      render();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      pendingEnter = false;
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
    pick(Number(row.dataset.i));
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
  pop.style.top = `${r.bottom + 4}px`;
  pop.style.left = `${Math.max(4, r.right - pop.offsetWidth)}px`;
  const close = () => { pop.remove(); document.removeEventListener('mousedown', outside, true); };
  const outside = (e) => { if (!pop.contains(e.target)) close(); };
  setTimeout(() => document.addEventListener('mousedown', outside, true), 0);
  return { close };
}
