// 오른쪽 메모 칸: 노트 전체 메모 · 문장 메모 · 답글 · 해결 · 지우기
import { K } from './api.js';
import { h, toast, openMenu, confirmDialog } from './ui.js';
import { arrange, newId, stamp } from './memo.js';

/** api: {box, ed, doc(): 지금 문서|null, change(): 메모가 바뀜, layout(): 칸 자리 다시 맞춤, roomy(): 본문을 덮지 않고 놓을 자리가 있음, toTodo(id): 할 일로 바꾸기, goto(el)} */
export function createMemoPanel({ box, button, ed, doc, change, layout, goto, roomy, toTodo }) {
  let draft = null; // 쓰는 중: {type: 'new'|'edit'|'reply', id, reply(순서), kind, quote, text}
  let active = '', showDone = false, forced = '', focusDraft = false;
  const pref = () => { try { return localStorage.getItem('memo_on') !== '0'; } catch { return true; } };
  const setPref = (on) => { try { localStorage.setItem('memo_on', on ? '1' : '0'); } catch { /* 이번만 */ } };
  const list = () => doc()?.memos || [];
  const isOpen = () => { const d = doc(); return !!d && (forced === d.id || !!draft || (pref() && roomy() && list().length > 0)); };
  const update = (memos) => { doc().memos = memos; ed.memoSync(memos); change(); render(); };
  const patch = (id, fn) => update(list().map((m) => (m.id === id ? fn({ ...m, replies: [...m.replies] }) : m)));

  /** 쓰던 글을 메모로 넣는다 (비었으면 버림). 문서를 옮기거나 창을 닫기 전에도 불러 잃지 않게 */
  function commit() {
    const d = draft;
    if (!d) return;
    draft = null;
    const text = d.text.replace(/\r/g, '').trim();
    if (d.type === 'new') {
      if (!text) { if (d.kind === 'm') ed.memoDraftEnd(); render(); return; }
      const id = newId(d.kind, list());
      const memo = { id, at: stamp(), done: '', quote: d.quote.slice(0, 200), text, replies: [] };
      doc().memos = [...list(), memo]; // 번호를 먼저 알려야 표시에 색이 입혀진다
      if (d.kind === 'm') ed.memoApply(id);
      active = id;
      update(doc().memos);
      ed.memoActive(id);
    } else if (!text) render();
    else if (d.type === 'reply') patch(d.id, (m) => { m.replies.push({ at: stamp(), text }); return m; });
    else patch(d.id, (m) => { if (d.reply == null) m.text = text; else m.replies[d.reply] = { ...m.replies[d.reply], text }; return m; });
  }
  function cancel() { if (draft?.type === 'new' && draft.kind === 'm') ed.memoDraftEnd(); draft = null; render(); }
  function begin(d) { commit(); draft = { text: '', quote: '', ...d }; focusDraft = true; render(); }

  function addNote() { if (!doc()) return; forced = doc().id; begin({ type: 'new', kind: 'n' }); }
  /** 고른 글에 메모. 고른 글이 없으면 노트 전체 메모 */
  function addHere() {
    if (!doc()) return;
    commit();
    if (ed.editor.state.selection.empty) { addNote(); return; }
    const quote = ed.memoDraft();
    if (!quote) { toast('코드나 그림에는 문장 메모를 달 수 없습니다. 노트 전체 메모(+ 노트 메모)로 적어 주세요'); return; }
    forced = doc().id;
    begin({ type: 'new', kind: 'm', quote });
  }

  function removeMemos(ids, msg) {
    const d = doc(), gone = list().map((m, i) => [m, i]).filter(([m]) => ids.includes(m.id));
    if (draft && ids.includes(draft.id)) draft = null;
    ids.forEach((id) => ed.memoRemove(id));
    update(list().filter((m) => !ids.includes(m.id)));
    toast(msg, { action: { label: '되돌리기', fn: () => {
      if (doc() !== d) { toast('다른 문서로 옮겨 되돌리지 못했습니다. 문서 메뉴의 [이전 버전…]에서 되돌릴 수 있습니다', { error: true }); return; }
      const back = [...list()];
      for (const [m, i] of gone) back.splice(Math.min(i, back.length), 0, m);
      d.memos = back;
      ids.forEach((id) => ed.memoRestore(id));
      update(back);
    } } });
  }
  async function removeMemo(m) {
    const d = doc();
    if (m.replies.length && !(await confirmDialog('메모 지우기', `답글 ${m.replies.length}개도 함께 지워집니다. 본문 글자는 그대로 남습니다.`, '지우기', true))) return;
    if (doc() === d) removeMemos([m.id], '메모를 지웠습니다');
  }
  function removeReply(m, i) {
    const d = doc(), r = m.replies[i];
    if (draft?.id === m.id) commit();
    patch(m.id, (x) => { x.replies.splice(i, 1); return x; });
    toast('답글을 지웠습니다', { action: { label: '되돌리기', fn: () => { if (doc() === d) patch(m.id, (x) => { x.replies.splice(Math.min(i, x.replies.length), 0, r); return x; }); } } });
  }
  async function removeDone() {
    const d = doc(), done = list().filter((m) => m.done);
    if (!done.length) { toast('해결한 메모가 없습니다'); return; }
    if (await confirmDialog('해결한 메모 모두 지우기', `해결한 메모 ${done.length}개를 답글까지 지웁니다. 본문 글자는 그대로 남습니다.`, '지우기', true) && doc() === d) {
      removeMemos(done.map((m) => m.id), `해결한 메모 ${done.length}개를 지웠습니다`);
    }
  }
  function resolve(m, on) {
    if (draft?.id === m.id) commit();
    patch(m.id, (x) => ({ ...x, done: on ? stamp() : '' }));
    if (on) { if (active === m.id) { active = ''; ed.memoActive(''); } toast('해결로 접었습니다', { action: { label: '되돌리기', fn: () => { if (list().some((x) => x.id === m.id)) resolve(m, false); } } }); }
  }

  // 좁은 창에서는 칸이 본문 아래에 이어지므로 화면째 옮긴다
  const stacked = () => window.getComputedStyle(box).position === 'static';
  function setActive(id, scroll) {
    active = id;
    ed.memoActive(id);
    for (const c of box.querySelectorAll('.memo-card')) c.classList.toggle('on', c.dataset.id === id);
    if (scroll) {
      const c = [...box.querySelectorAll('.memo-card')].find((x) => x.dataset.id === id);
      if (c && stacked()) c.scrollIntoView({ block: 'center' });
      else if (c) box.scrollTop += c.getBoundingClientRect().top - box.getBoundingClientRect().top - 48;
    }
  }
  /** 본문의 색칠된 글자를 눌렀을 때 (겹친 자리는 해결 안 된 메모 먼저, 해결한 메모면 해결함을 펼친다) */
  function pick(ids) {
    const hit = list().filter((m) => ids.includes(m.id));
    const m = hit.find((x) => !x.done) || hit[0];
    if (!m) return;
    const unfold = !!m.done && !showDone;
    if (unfold) showDone = true;
    if (!isOpen()) forced = doc().id;
    if (unfold || box.hidden) render();
    setActive(m.id, true);
  }

  /** 모아보기에서 고른 메모를 열어 보여 준다 */
  function show(id) {
    const m = list().find((x) => x.id === id);
    if (!m) return;
    forced = doc().id;
    if (m.done) showDone = true;
    render();
    setActive(id, true);
    const el = id[0] === 'm' && ed.memoEl(id);
    if (el) goto(el);
  }

  function writer(label) {
    const ta = h('textarea', { class: 'memo-ta', rows: 3, placeholder: label, 'aria-label': label });
    ta.value = draft.text;
    const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight + 2, 240) + 'px'; };
    ta.addEventListener('input', () => { if (draft) draft.text = ta.value; fit(); });
    ta.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.stopPropagation(); commit(); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
    });
    setTimeout(fit, 0);
    return h('div', { class: 'memo-write' }, ta, h('div', { class: 'memo-acts' },
      h('button', { class: 'memo-save', title: `저장 (${K('Mod+Enter')})`, onclick: commit }, '저장'), h('button', { title: '취소 (Esc)', onclick: cancel }, '취소'),
      h('span', { class: 'memo-key' }, K('Mod+Enter'))));
  }
  const act = (label, fn, title) => h('button', { title: title || label, onclick: (e) => { e.stopPropagation(); fn(); } }, label);

  function card(m, anchors) {
    const lost = m.id[0] === 'm' && !anchors.has(m.id);
    const editing = (r) => draft?.type === 'edit' && draft.id === m.id && draft.reply === r;
    const el = h('div', { class: 'memo-card' + (m.id === active ? ' on' : '') + (m.done ? ' done' : ''), 'data-id': m.id },
      h('div', { class: 'memo-when' }, m.id[0] === 'n' ? '노트 전체 · ' : '', m.at || '날짜 없음', m.done ? ` · 해결 ${m.done === '해결' ? '' : m.done}` : ''),
      m.quote ? h('div', { class: 'memo-quote' + (lost ? ' lost' : ''), title: lost ? '원래 문장이 지워졌습니다' : '본문의 이 문장으로 이동' }, m.quote) : '',
      lost ? h('div', { class: 'memo-lost' }, '원래 문장이 지워짐') : '',
      editing(null) ? writer('메모') : h('div', { class: 'memo-text' }, m.text),
      ...m.replies.map((r, i) => h('div', { class: 'memo-reply' }, h('div', { class: 'memo-when' }, r.at || '날짜 없음'),
        editing(i) ? writer('답글') : h('div', { class: 'memo-text' }, r.text),
        editing(i) || m.done ? '' : h('div', { class: 'memo-acts' }, act('수정', () => begin({ type: 'edit', id: m.id, reply: i, text: r.text }), '답글 수정'), act('지우기', () => removeReply(m, i), '이 답글만 지우기')))),
      draft?.type === 'reply' && draft.id === m.id ? writer('답글') : editing(null) ? '' : h('div', { class: 'memo-acts main' },
        ...(m.done ? [act('다시 열기', () => resolve(m, false))] : [act('답글', () => begin({ type: 'reply', id: m.id })), act('수정', () => begin({ type: 'edit', id: m.id, reply: null, text: m.text }), '메모 수정'), act('해결', () => resolve(m, true), '다 본 메모로 접기 (나중에 다시 열 수 있음)'), act('할 일로', () => { commit(); toTodo(m.id); }, '이 노트의 할 일로 옮기고 메모는 해결로 접기')]),
        act('지우기', () => removeMemo(m), '메모와 답글을 지우기 (본문 글자는 그대로)')));
    el.addEventListener('click', (e) => {
      if (e.target.closest('button, textarea') || String(window.getSelection())) return;
      setActive(m.id, false);
      const t = !lost && m.id[0] === 'm' && ed.memoEl(m.id);
      if (t) goto(t);
    });
    return el;
  }

  function render() {
    const d = doc(), memos = list();
    const n = memos.filter((m) => !m.done).length;
    button.hidden = !d;
    const badge = button.querySelector('.memo-n');
    badge.hidden = !n;
    badge.textContent = n > 99 ? '99+' : String(n);
    button.setAttribute('aria-label', n ? `노트 메모 ${n}개` : '노트 메모');
    const on = isOpen();
    button.classList.toggle('on', on);
    box.hidden = !on;
    if (!on) { box.replaceChildren(); layout(); return; }
    const keep = box.scrollTop;
    const anchors = ed.memoAnchors();
    const { open, done } = arrange(memos, [...anchors.keys()]);
    const more = h('button', { class: 'memo-ic', title: '메모 칸 메뉴', 'aria-label': '메모 칸 메뉴' }, '⋯');
    more.addEventListener('click', () => openMenu(more, [{ label: showDone ? '해결한 메모 숨기기' : `해결한 메모 보기 (${done.length})`, fn: () => { showDone = !showDone; render(); } },
      { label: '해결한 메모 모두 지우기…', danger: true, fn: removeDone }]));
    box.replaceChildren(
      h('div', { class: 'memo-head' }, h('b', {}, `메모 ${open.length || ''}`), h('button', { class: 'memo-add', title: '이 노트 전체에 다는 메모', onclick: addNote }, '+ 노트 메모'), more,
        h('button', { class: 'memo-ic', title: '메모 칸 닫기', 'aria-label': '메모 칸 닫기', onclick: toggle }, '×')),
      draft?.type === 'new' ? h('div', { class: 'memo-card on' }, h('div', { class: 'memo-when' }, draft.kind === 'n' ? '노트 전체' : '고른 문장'),
        draft.quote ? h('div', { class: 'memo-quote' }, draft.quote) : '', writer('메모')) : '',
      ...open.map((m) => card(m, anchors)),
      !open.length && !draft ? h('div', { class: 'memo-empty' }, `본문에서 글자를 고르고 ${K('Alt+M')} 을 누르면 그 문장에 메모를 답니다.`) : '',
      done.length ? h('button', { class: 'memo-done-t', onclick: () => { showDone = !showDone; render(); } }, `${showDone ? '▾' : '▸'} 해결함 ${done.length}`) : '',
      ...(showDone ? done.map((m) => card(m, anchors)) : []));
    layout();
    box.scrollTop = keep;
    if (focusDraft) {
      focusDraft = false;
      const ta = box.querySelector('.memo-ta');
      if (ta) { ta.focus({ preventScroll: true }); ta.setSelectionRange(ta.value.length, ta.value.length); if (stacked()) { ta.scrollIntoView({ block: 'center' }); return; } const c = ta.getBoundingClientRect(), b = box.getBoundingClientRect(); if (c.bottom + 40 > b.bottom || c.top < b.top + 40) box.scrollTop += c.top - b.top - 90; }
    }
  }
  function toggle() {
    if (!doc()) return;
    if (isOpen()) { commit(); forced = ''; if (roomy()) setPref(false); } else { forced = doc().id; setPref(true); }
    render();
  }
  /** 문서를 새로 열었을 때 */
  function load() { draft = null; active = ''; showDone = false; if (forced !== doc()?.id) forced = ''; ed.memoReset(); ed.memoSync(list()); render(); }

  // 본문을 고쳐 문장이 지워지거나 순서가 바뀌면 다시 그린다 (쓰는 중이면 그대로 둠)
  let sig = '', timer = null;
  function bodyChanged() {
    clearTimeout(timer);
    timer = setTimeout(() => { if (!doc() || box.hidden || draft) return; const s = [...ed.memoAnchors().keys()].join(); if (s !== sig) { sig = s; render(); } }, 400);
  }
  button.addEventListener('click', toggle);
  return { load, render, addHere, addNote, pick, show, commit, bodyChanged, isOpen, hasDraft: () => !!draft?.text.trim() };
}
