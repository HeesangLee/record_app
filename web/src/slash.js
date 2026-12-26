// `/` 명령 팝업 (editor_test/src/slash.js 에서 검증한 방식 그대로)
// - 커서 앞 텍스트를 DOM에서 읽어 `/질의` 감지, 한글 자모 분해 매칭
// - 조합 중 Enter → 조합 종료 후 선택 실행
// - `[[` 입력 → onTrigger('[[') 호출
// - `@` 입력(줄 맨 앞·띄어쓰기 뒤) → onTrigger('@') 호출 (사람 언급)
import { escapeHtml, swallowNextEnter } from './ui.js';

export const COMMANDS = [
  { id: 'text', ko: '텍스트', en: 'text', label: '일반 문단', group: '기본 블록' },
  { id: 'h1', ko: '제목1', en: 'h1', label: '제목 1', hint: '#', group: '기본 블록' },
  { id: 'h2', ko: '제목2', en: 'h2', label: '제목 2', hint: '##', group: '기본 블록' },
  { id: 'h3', ko: '제목3', en: 'h3', label: '제목 3', hint: '###', group: '기본 블록' },
  { id: 'bullet', ko: '목록', en: 'bullet', label: '글머리 목록', hint: '-', group: '기본 블록' },
  { id: 'number', ko: '번호', en: 'number', label: '번호 목록', hint: '1.', group: '기본 블록' },
  { id: 'todo', ko: '체크', en: 'todo', label: '체크박스', hint: '[]', group: '기본 블록' },
  { id: 'quote', ko: '인용', en: 'quote', label: '인용', hint: '>', group: '기본 블록' },
  { id: 'callout', ko: '콜아웃', en: 'callout', label: '강조 상자 (메모·팁·중요·주의·경고)', hint: '> [!note]', group: '기본 블록' },
  { id: 'decision', ko: '결정', en: 'decision', label: '결정 상자 — 무엇을 왜 정했나 (결정·질문 모아보기에 모임)', hint: '> [!decision]', group: '기본 블록' },
  { id: 'question', ko: '질문', en: 'question', label: '질문 상자 — 아직 답을 못 받은 것 (답 받으면 상자 종류를 "답 받음"으로)', hint: '> [!question]', group: '기본 블록' },
  { id: 'divider', ko: '구분선', en: 'divider', label: '가로선', hint: '---', group: '기본 블록' },
  { id: 'code', ko: '코드', en: 'code', label: '코드 블록 (언어 선택)', hint: '```', group: '기본 블록' },
  { id: 'table', ko: '표', en: 'table', label: '표 삽입', group: '기본 블록' },
  { id: 'diagram', ko: '다이어그램', en: 'mermaid', label: '다이어그램 (흐름도·순서도·간트·원형/막대 차트, Mermaid 코드)', hint: '```mermaid', group: '기본 블록' },
  { id: 'calc', ko: '계산', en: 'calc', label: '계산 블록 (줄마다 식 → 결과, 변수·합계·%)', hint: '```calc', group: '기본 블록' },
  { id: 'footnote', ko: '각주', en: 'footnote', label: '각주 — 번호를 넣고 문서 끝에 내용 쓰기', hint: '[^1]', group: '기본 블록' },
  { id: 'notememo', ko: '노트메모', en: 'memo', label: '노트 전체에 메모 달기 (오른쪽 메모 칸)', group: '기본 블록' },
  { id: 'image', ko: '이미지', en: 'image', label: '이미지 파일 삽입', group: '이미지·파일·링크' },
  { id: 'imagelink', ko: '이미지링크', en: 'imagelink', label: '웹 이미지 주소로 넣기', group: '이미지·파일·링크' },
  { id: 'link', ko: '링크', en: 'link', label: '웹 링크', group: '이미지·파일·링크' },
  { id: 'file', ko: '파일', en: 'file', label: '로컬 파일 링크', group: '이미지·파일·링크' },
  { id: 'folder', ko: '폴더', en: 'folder', label: '로컬 폴더 링크', group: '이미지·파일·링크' },
  { id: 'newfile', ko: '새로만들기', en: 'new', label: '새 파일·폴더 만들고 링크 (Word·엑셀·PowerPoint·내 양식·폴더)', group: '이미지·파일·링크' },
  { id: 'attach', ko: '첨부', en: 'attach', label: '파일 사본 첨부 (attachments/)', group: '이미지·파일·링크' },
  { id: 'page', ko: '문서링크', en: 'page', label: '다른 문서 링크 (Tab 으로 여러 개 체크)', hint: '[[', group: '문서·날짜' },
  { id: 'pages', ko: '문서여러개', en: 'pages', label: '문서 여러 개 골라 링크 목록으로 (검색·태그·기간)', group: '문서·날짜' },
  { id: 'newpage', ko: '새문서링크', en: 'newpage', label: '새 문서 만들고 링크', group: '문서·날짜' },
  { id: 'basket', ko: '바구니', en: 'basket', label: '바구니에 담은 노트들을 링크 목록으로 넣기 (정리 노트 만들 때)', group: '문서·날짜' },
  { id: 'today', ko: '오늘', en: 'today', label: '오늘 날짜', group: '문서·날짜' },
  { id: 'now', ko: '지금', en: 'now', label: '현재 일시', group: '문서·날짜' },
  { id: 'date', ko: '날짜', en: 'date', label: '달력에서 날짜 골라 넣기', group: '문서·날짜' },
  { id: 'due', ko: '마감', en: 'due', label: '할 일 마감일 (📅 날짜)', group: '문서·날짜' },
  { id: 'tag', ko: '태그', en: 'tag', label: '이 문서 태그 입력칸으로 이동', group: '문서·날짜' },
  { id: 'symbol', ko: '기호', en: 'symbol', label: '특수기호 골라 넣기 (→ ≤ ℃ ㎡ Ø ※ ① …)', group: '문서·날짜' },
  { id: 'template', ko: '템플릿', en: 'template', label: '템플릿 내용 삽입', group: '템플릿' },
];

const CHO = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const JUNG = 'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ';
const JONG = ['', 'ㄱ', 'ㄲ', 'ㄳ', 'ㄴ', 'ㄵ', 'ㄶ', 'ㄷ', 'ㄹ', 'ㄺ', 'ㄻ', 'ㄼ', 'ㄽ', 'ㄾ', 'ㄿ', 'ㅀ', 'ㅁ', 'ㅂ', 'ㅄ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];
// 겹받침·복합모음은 낱자로 펼쳐야 '젬'(ㅈㅔㅁ) 같은 중간 상태가 '제목'(ㅈㅔㅁㅗㄱ)과 맞는다
const SPLIT = { ㄳ: 'ㄱㅅ', ㄵ: 'ㄴㅈ', ㄶ: 'ㄴㅎ', ㄺ: 'ㄹㄱ', ㄻ: 'ㄹㅁ', ㄼ: 'ㄹㅂ', ㄽ: 'ㄹㅅ', ㄾ: 'ㄹㅌ', ㄿ: 'ㄹㅍ', ㅀ: 'ㄹㅎ', ㅄ: 'ㅂㅅ', ㅘ: 'ㅗㅏ', ㅙ: 'ㅗㅐ', ㅚ: 'ㅗㅣ', ㅝ: 'ㅜㅓ', ㅞ: 'ㅜㅔ', ㅟ: 'ㅜㅣ', ㅢ: 'ㅡㅣ' };

export function jamo(str) {
  let out = '';
  for (const ch of String(str).toLowerCase()) {
    const c = ch.charCodeAt(0) - 0xac00;
    if (c >= 0 && c < 11172) {
      out += CHO[Math.floor(c / 588)] + JUNG[Math.floor((c % 588) / 28)] + JONG[c % 28];
    } else out += ch;
  }
  return [...out].map((j) => SPLIT[j] || j).join('');
}

/** 초성만 뽑기: '과제10' → 'ㄱㅈ10' */
export function chosung(str) {
  let out = '';
  for (const ch of String(str).toLowerCase()) {
    const c = ch.charCodeAt(0) - 0xac00;
    out += c >= 0 && c < 11172 ? CHO[Math.floor(c / 588)] : ch;
  }
  return out;
}

/** 한글 부분 검색: 자모 단위(송푸 → 송풍기) 또는 초성(ㅅㅍㄱ → 송풍기) */
export function koMatch(text, q) {
  if (!q) return true;
  if (jamo(text).includes(jamo(q))) return true;
  // 초성은 띄어쓰기를 빼고 비교 (ㅈㄱㅇㅁ → 정기 업무)
  return /^[ㄱ-ㅎ0-9a-z\s]+$/i.test(q) && chosung(text).replace(/\s+/g, '').includes(q.replace(/\s+/g, '').toLowerCase());
}

function isFootnoteQuery(q) {
  return (jamo(q).length >= 3 && jamo('각주').startsWith(jamo(q))) || (q.length >= 3 && 'footnote'.startsWith(q.toLowerCase()));
}

export function filterCommands(query) {
  if (!query) return COMMANDS;
  const q = jamo(query);
  // 명령 이름(한글·영어)이 앞부분부터 맞는 것을 먼저, 설명에만 들어 있는 것은 뒤로 (/파일 → '로컬 파일 링크'가 먼저)
  const head = [];
  const rest = [];
  for (const c of COMMANDS) {
    if (jamo(c.ko).startsWith(q) || c.en.startsWith(q.toLowerCase())) head.push(c);
    else if (jamo(c.label).includes(q)) rest.push(c);
  }
  return [...head, ...rest];
}

function textBeforeCaret(root) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount || !sel.isCollapsed) return null;
  const node = sel.anchorNode;
  if (!node || !root.contains(node)) return null;
  const el = node.nodeType === 1 ? node : node.parentElement;
  const block = el && el.closest('p,h1,h2,h3,h4,h5,h6,li,td,th,pre,div[contenteditable]');
  if (!block || !root.contains(block)) return null;
  const r = document.createRange();
  r.setStart(block, 0);
  r.setEnd(sel.anchorNode, sel.anchorOffset);
  return { text: r.toString(), rect: caretRect(sel), inCode: !!el.closest('pre,code') };
}

export function caretRect(sel = window.getSelection()) {
  if (!sel || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0).cloneRange();
  let rect = r.getClientRects()[0];
  if (!rect) {
    const el = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
    rect = el.getBoundingClientRect();
  }
  return rect;
}

export function placePopup(pop, rect) {
  pop.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8))}px`;
  const h = pop.offsetHeight;
  const below = rect.bottom + 4 + h <= window.innerHeight;
  pop.style.top = `${below ? rect.bottom + 4 : Math.max(4, rect.top - h - 4)}px`;
}

export function attachSlash(root, adapter, onTrigger) {
  const pop = document.createElement('div');
  pop.className = 'pop slash-pop';
  pop.hidden = true;
  document.body.appendChild(pop);

  let state = { open: false, query: '', items: [], index: 0 };
  let composing = false;
  let pendingEnter = false;
  let dismissedAt = null; // Esc로 닫은 `/` 위치 — 같은 질의에서 다시 열지 않음

  function render() {
    if (!state.open) { pop.hidden = true; return; }
    pop.hidden = false;
    if (!state.items.length) {
      pop.innerHTML = `<div class="pop-empty">일치하는 명령 없음: /${escapeHtml(state.query)}</div>`;
      return;
    }
    let html = '';
    let lastGroup = '';
    state.items.forEach((c, i) => {
      if (c.group !== lastGroup) { html += `<div class="pop-group">${c.group}</div>`; lastGroup = c.group; }
      html += `<div class="pop-item${i === state.index ? ' active' : ''}" data-i="${i}">
        <span class="pop-label">${c.label}</span>
        <span class="pop-sub">/${c.ko} · /${c.en}${c.hint ? ' · ' + escapeHtml(c.hint) : ''}</span></div>`;
    });
    pop.innerHTML = html;
    pop.querySelector('.pop-item.active')?.scrollIntoView({ block: 'nearest' });
  }

  function check(fromInput = false) {
    const info = textBeforeCaret(root);
    if (!info || info.inCode) { close(); dismissedAt = null; return; }
    if (fromInput && !composing && /\[\[$/.test(info.text)) {
      close();
      onTrigger?.('[[');
      return;
    }
    // `@` (줄 맨 앞이나 띄어쓰기 뒤) → 사람 고르기
    if (fromInput && !composing && /(?:^|[\s(])@$/.test(info.text)) {
      close();
      onTrigger?.('@');
      return;
    }
    let m = info.text.match(/(?:^|\s)\/([^\s/]{0,20})$/);
    // 각주는 글자 바로 뒤에 붙으므로 띄어쓰기 없이도 (`문장/각주`). 날짜·경로의 / 와 헷갈리지 않게 이 명령만
    const glued = !m && info.text.match(/\/([^\s/]{1,20})$/);
    if (glued && isFootnoteQuery(glued[1])) m = glued;
    if (!m) { close(); dismissedAt = null; return; }
    const query = m[1];
    const slashKey = info.text.length - query.length;
    if (dismissedAt === slashKey) return;
    const items = m === glued ? COMMANDS.filter((x) => x.id === 'footnote') : filterCommands(query);
    const changed = query !== state.query || !state.open;
    state = { open: true, query, items, index: changed ? 0 : Math.min(state.index, Math.max(items.length - 1, 0)), slashKey };
    render();
    placePopup(pop, info.rect);
  }

  function close() {
    if (!state.open) return;
    state = { open: false, query: '', items: [], index: 0 };
    render();
  }

  function choose(i) {
    check(); // 실행 직전에 커서 앞 질의를 다시 읽어 삭제 길이를 맞춤
    if (!state.open) return;
    const cmd = state.items[Math.min(i, state.items.length - 1)];
    if (!cmd) return;
    const n = state.query.length + 1;
    close();
    swallowNextEnter();
    adapter.deleteBefore(n);
    adapter.run(cmd.id);
  }

  const onKey = (e) => {
    if (!state.open) return;
    const k = e.key;
    if (e.isComposing || e.keyCode === 229) {
      if (k === 'Enter') pendingEnter = true;
      return; // 조합 중 키는 가로채지 않음 (IME 깨짐 방지)
    }
    if (k === 'ArrowDown' || k === 'ArrowUp') {
      if (!state.items.length) return;
      const d = k === 'ArrowDown' ? 1 : -1;
      state.index = (state.index + d + state.items.length) % state.items.length;
    } else if (k === 'Enter' || k === 'Tab') {
      if (!state.items.length) return;
      e.preventDefault();
      e.stopPropagation();
      choose(state.index);
      return;
    } else if (k === 'Escape') {
      dismissedAt = state.slashKey;
      close();
    } else return;
    e.preventDefault();
    e.stopPropagation();
    render();
  };

  root.addEventListener('keydown', onKey, true);
  root.addEventListener('compositionstart', () => { composing = true; }, true);
  root.addEventListener('compositionend', () => {
    composing = false;
    setTimeout(() => {
      check();
      if (pendingEnter) {
        pendingEnter = false;
        if (state.open && state.items.length) choose(state.index);
      }
    }, 0);
  }, true);
  // rAF 대신 setTimeout: 백그라운드 탭에서도 상태가 밀리지 않게
  root.addEventListener('input', () => setTimeout(() => check(true), 0), true);
  root.addEventListener('compositionupdate', () => setTimeout(check, 0), true);
  root.addEventListener('keyup', () => { if (!composing) setTimeout(check, 0); }, true);
  document.addEventListener('selectionchange', () => { if (!composing && root.contains(document.activeElement)) setTimeout(check, 0); });
  root.addEventListener('focusout', () => setTimeout(() => { if (!root.contains(document.activeElement)) close(); }, 150));
  pop.addEventListener('mousedown', (e) => {
    const item = e.target.closest('.pop-item');
    if (!item) return;
    e.preventDefault();
    choose(Number(item.dataset.i));
  });
  return { close, destroy() { pop.remove(); } };
}
