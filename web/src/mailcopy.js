// 메일용 복사: 문서(또는 고른 부분)를 Outlook·Gmail·메신저에 붙여도 모양이 남게 HTML 로 복사한다.
// 메일 프로그램은 <style>·class 를 거의 무시하므로 모든 모양을 style="" 로 붙이고(앱 테마와 무관한 밝은 모양),
// 화면에만 있는 것(접기 단추·링크 날짜·코드 블록 원문 등)은 빼고, 그림은 파일 안에 넣는다(data:).

const FONT = "'Malgun Gothic','맑은 고딕','Apple SD Gothic Neo',sans-serif";
const MONO = "Consolas,'D2Coding',monospace";
const MAX_IMG_W = 640;            // 메일 본문 폭에 맞게
const MAX_IMG_BYTES = 4 * 1024 * 1024;

const CALLOUT = {
  note: ['#1D4ED8', '#F3F6FE'], tip: ['#15803D', '#F0FDF4'], important: ['#7C3AED', '#F5F3FF'],
  warning: ['#B45309', '#FFFBEB'], caution: ['#B42318', '#FEF2F2'], decision: ['#0F766E', '#F0FDFA'],
  question: ['#C2410C', '#FFF7ED'], answered: ['#6B7280', '#F9FAFB'],
};

// 태그별 모양 (PDF 인쇄 모양과 같은 계열)
const TAG_STYLE = {
  H1: 'font-size:16pt;font-weight:700;margin:16px 0 6px;',
  H2: 'font-size:13.5pt;font-weight:700;margin:14px 0 4px;',
  H3: 'font-size:12pt;font-weight:700;margin:12px 0 2px;',
  H4: 'font-size:11pt;font-weight:700;margin:10px 0 2px;',
  P: 'margin:0 0 6px;',
  UL: 'margin:0 0 6px;padding-left:22px;',
  OL: 'margin:0 0 6px;padding-left:22px;',
  LI: 'margin:0;',
  BLOCKQUOTE: 'margin:0 0 8px;padding:2px 12px;border-left:3px solid #C9C9C3;color:#45453F;',
  TABLE: 'border-collapse:collapse;margin:6px 0 10px;',
  TH: 'border:1px solid #BFBFB8;padding:5px 8px;vertical-align:top;text-align:left;background:#F4F4F2;font-weight:700;',
  TD: 'border:1px solid #BFBFB8;padding:5px 8px;vertical-align:top;text-align:left;',
  PRE: `margin:0 0 8px;padding:10px 12px;background:#F6F8FA;border:1px solid #E2E2DE;font-family:${MONO};font-size:9.5pt;line-height:1.45;white-space:pre-wrap;word-break:break-all;`,
  CODE: `font-family:${MONO};font-size:0.9em;background:#F1F1EE;padding:1px 4px;`,
  MARK: 'background:#FEF08A;color:inherit;',
  HR: 'border:0;border-top:2px solid #E2E2DE;margin:12px 0;',
  A: 'color:#1D4ED8;text-decoration:underline;',
  KBD: `font-family:${MONO};font-size:0.85em;border:1px solid #C9C9C3;padding:0 4px;`,
  SUP: 'font-size:0.75em;vertical-align:super;line-height:0;',
  SUB: 'font-size:0.75em;vertical-align:sub;line-height:0;',
  IMG: 'max-width:100%;height:auto;',
};

const blobToDataUrl = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(r.result);
  r.onerror = () => rej(r.error);
  r.readAsDataURL(blob);
});

function loadImage(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('그림을 읽지 못함'));
    img.src = src;
  });
}

// 다이어그램(svg) → png. 글자 상자(foreignObject)가 있어 그리지 못하면 null (그 자리는 안내 글)
async function svgToPng(svg) {
  const box = svg.getBoundingClientRect();
  let w = box.width || svg.viewBox?.baseVal?.width || 600;
  let h = box.height || svg.viewBox?.baseVal?.height || 400;
  const k = Math.min(1, MAX_IMG_W / w);
  w = Math.round(w * k); h = Math.round(h * k);
  const copy = svg.cloneNode(true);
  copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  copy.setAttribute('width', w); copy.setAttribute('height', h);
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(copy));
  try {
    const img = await loadImage(url);
    const c = document.createElement('canvas');
    c.width = w * 2; c.height = h * 2; // 선명하게 2배로 그리고 표시는 원래 크기
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    return { src: c.toDataURL('image/png'), w, h };
  } catch { return null; }
}

async function imgToData(img) {
  const src = img.getAttribute('src') || '';
  if (src.startsWith('data:')) return src;
  const r = await fetch(img.src);
  if (!r.ok) throw new Error(String(r.status));
  const blob = await r.blob();
  if (blob.size > MAX_IMG_BYTES) throw new Error('큼');
  if (/svg/.test(blob.type)) { // 메일 프로그램은 svg 그림을 거의 못 보여 줌 → png
    const im = await loadImage(URL.createObjectURL(blob));
    const c = document.createElement('canvas');
    c.width = im.naturalWidth || 600; c.height = im.naturalHeight || 400;
    c.getContext('2d').drawImage(im, 0, 0);
    return c.toDataURL('image/png');
  }
  return blobToDataUrl(blob);
}

const unwrap = (el) => el.replaceWith(...el.childNodes);

/**
 * live: 화면에 그려진 원본 요소(그림 크기·다이어그램을 읽음), frag: 복사할 부분(live 안의 것을 복제한 것)
 * → { html, text, notes:[안내] }
 */
export async function buildMailHtml(frag, live) {
  const notes = [];
  const root = document.createElement('div');
  root.append(frag);

  // 1) 화면에만 있는 것 빼기
  root.querySelectorAll('.fold-btn, .link-date, .cb-empty, .cb-error, .ProseMirror-separator, .ProseMirror-trailingBreak, .ProseMirror-gapcursor, .img-grip, .floatbar, button')
    .forEach((x) => x.remove());
  root.querySelectorAll('pre.cb-preview').forEach((x) => { if (x.nextElementSibling?.classList.contains('cb-render')) x.remove(); });
  root.querySelectorAll('.fold-hidden, .is-folded').forEach((x) => x.classList.remove('fold-hidden', 'is-folded'));

  // 2) 화면에서 ::before 로 보이던 글자를 실제 글자로
  root.querySelectorAll('sup[data-fn]').forEach((x) => {
    const n = x.getAttribute('data-n') || x.getAttribute('data-fn') || '';
    if (x.classList.contains('fn-label')) { // 각주 내용 줄 "[^1]: 내용" → "1. 내용"
      const next = x.nextSibling;
      if (next?.nodeType === 3) next.textContent = next.textContent.replace(/^\s*:\s*/, '');
      x.replaceWith(document.createTextNode(`${n}. `));
      return;
    }
    x.textContent = (x.classList.contains('fn-next') ? ', ' : '') + n;
  });
  root.querySelectorAll('blockquote[data-callout]').forEach((q) => {
    const [line, bg] = CALLOUT[q.getAttribute('data-callout')] || CALLOUT.note;
    const label = q.getAttribute('data-label');
    if (label) { const p = document.createElement('p'); const b = document.createElement('b'); b.textContent = label; p.append(b); q.prepend(p); }
    q.setAttribute('style', `margin:0 0 8px;padding:6px 12px;border-left:4px solid ${line};background:${bg};color:#1C1C1A;`);
    q.dataset.styled = '1';
  });
  root.querySelectorAll('li[data-checked]').forEach((li) => {
    const done = li.getAttribute('data-checked') === 'true';
    li.querySelector(':scope > label')?.remove();
    const body = li.querySelector(':scope > div');
    const mark = document.createTextNode(done ? '☑ ' : '☐ ');
    if (body) {
      const first = body.firstElementChild?.tagName === 'P' ? body.firstElementChild : body;
      first.prepend(mark);
      if (done) body.setAttribute('style', 'color:#6B6B66;text-decoration:line-through;');
      unwrap(body);
    } else li.prepend(mark);
  });
  root.querySelectorAll('ul[data-type="taskList"]').forEach((ul) => { ul.setAttribute('style', 'list-style:none;margin:0 0 6px;padding-left:4px;'); ul.dataset.styled = '1'; });

  // 3) 링크: 받는 사람이 열 수 있는 웹·메일 주소만 남기고, 내 PC 파일·노트 링크는 글자만
  let dropped = 0;
  root.querySelectorAll('a').forEach((a) => {
    const href = a.getAttribute('href') || '';
    if (/^(https?:|mailto:)/i.test(href)) { a.setAttribute('href', href); a.removeAttribute('target'); return; }
    dropped++;
    unwrap(a);
  });
  if (dropped) notes.push(`내 PC 파일·노트 링크 ${dropped}개는 글자만 넣었습니다`);

  // 4) 다이어그램 → png 그림
  const liveSvgs = [...(live?.querySelectorAll('.cb-mermaid svg') || [])];
  for (const r of [...root.querySelectorAll('.cb-mermaid')]) {
    const svg = r.querySelector('svg');
    const src = svg && (liveSvgs.find((s) => s.id && s.id === svg.id) || svg);
    const png = src ? await svgToPng(src) : null;
    if (png) {
      const img = document.createElement('img');
      img.src = png.src; img.width = png.w; img.height = png.h;
      img.setAttribute('style', `width:${png.w}px;height:${png.h}px;`);
      const p = document.createElement('p'); p.append(img);
      r.replaceWith(p);
    } else { r.replaceWith(Object.assign(document.createElement('p'), { textContent: '(다이어그램 — 그림으로 넣지 못했습니다)' })); notes.push('다이어그램 일부를 그림으로 넣지 못했습니다'); }
  }
  // 계산 블록: 줄마다 "식 …… 값" 표로
  root.querySelectorAll('.cb-calc').forEach((c) => {
    const t = document.createElement('table');
    c.querySelectorAll('.calc-row').forEach((row) => {
      const tr = t.insertRow();
      const a = tr.insertCell(); a.textContent = row.querySelector('.calc-expr')?.textContent || '';
      const b = tr.insertCell(); b.textContent = row.querySelector('.calc-res, .calc-err')?.textContent || '';
      b.setAttribute('style', 'border-bottom:1px dotted #D6D6D1;padding:1px 0 1px 16px;text-align:right;font-weight:700;');
      a.setAttribute('style', `border-bottom:1px dotted #D6D6D1;padding:1px 0;font-family:${row.classList.contains('label') ? 'inherit;font-weight:700' : MONO};`);
    });
    t.setAttribute('style', `border-collapse:collapse;margin:6px 0 10px;font-size:9.5pt;`); t.dataset.styled = '1';
    c.replaceWith(t);
  });

  // 5) 그림: 화면 크기대로, 파일은 본문 안에
  const liveImgs = [...(live?.querySelectorAll('img') || [])];
  let failed = 0;
  for (const img of [...root.querySelectorAll('img')]) {
    if (img.src.startsWith('data:image/png') && img.width) continue; // 위에서 만든 다이어그램
    const twin = liveImgs.find((x) => x.getAttribute('src') === img.getAttribute('src'));
    let w = twin?.getBoundingClientRect().width || img.naturalWidth || 0;
    let hgt = twin?.getBoundingClientRect().height || img.naturalHeight || 0;
    if (w > MAX_IMG_W) { hgt = Math.round(hgt * MAX_IMG_W / w); w = MAX_IMG_W; }
    try {
      img.src = await imgToData(img);
      if (w) { img.width = Math.round(w); img.setAttribute('style', `width:${Math.round(w)}px;` + (hgt ? `height:${Math.round(hgt)}px;` : '')); }
    } catch { failed++; img.replaceWith(document.createTextNode(`[그림: ${img.alt || img.getAttribute('src')?.split('/').pop() || ''}]`)); }
  }
  if (failed) notes.push(`그림 ${failed}개는 넣지 못했습니다 (너무 크거나 읽지 못함)`);

  // 6) 표: 메일 프로그램용 테두리 속성도 (Outlook 은 style 만으로 테두리를 빼먹기도 함)
  root.querySelectorAll('.tableWrapper').forEach(unwrap);
  root.querySelectorAll('table').forEach((t) => { if (!t.dataset.styled) { t.setAttribute('border', '1'); t.setAttribute('cellpadding', '5'); t.setAttribute('cellspacing', '0'); } });
  root.querySelectorAll('colgroup').forEach((x) => x.remove());

  // 7) 모든 요소에 모양 붙이고 class·화면용 속성은 지움
  root.querySelectorAll('*').forEach((el) => {
    const keep = el.dataset.styled ? el.getAttribute('style') || '' : '';
    let st = keep || TAG_STYLE[el.tagName] || '';
    if (!keep) {
      if (el.tagName === 'P' && el.classList.contains('cap')) st += 'font-size:9pt;color:#6B6B66;';
      if (el.tagName === 'P' && el.classList.contains('fn-def')) st += 'font-size:9pt;color:#45453F;';
      if (el.tagName === 'CODE' && el.parentElement?.tagName === 'PRE') st = 'font-family:inherit;';
      if (el.tagName === 'P' && /^(TD|TH|LI)$/.test(el.parentElement?.tagName) && !el.nextElementSibling) st = 'margin:0;';
      if (el.tagName === 'IMG' && el.getAttribute('style')) st = 'max-width:100%;';
      const align = el.style?.textAlign; // 표 칸 맞춤
      if (align && (el.tagName === 'TD' || el.tagName === 'TH')) st = st.replace(/text-align:[^;]+;/, '') + `text-align:${align};`;
      if (el.tagName === 'IMG' && el.getAttribute('style')) st += el.getAttribute('style');
      if (el.tagName === 'SPAN' && el.classList.contains('mention')) st += 'color:#1D4ED8;';
    }
    for (const a of [...el.attributes]) {
      if (!['href', 'src', 'alt', 'width', 'height', 'colspan', 'rowspan', 'border', 'cellpadding', 'cellspacing'].includes(a.name)) el.removeAttribute(a.name);
    }
    if (st) el.setAttribute('style', st);
  });
  // 코드 블록 안 색칠(span) 은 글자만
  root.querySelectorAll('pre span').forEach(unwrap);

  const html = `<div style="font-family:${FONT};font-size:10.5pt;line-height:1.6;color:#1C1C1A;">${root.innerHTML}</div>`;
  // 글자만 붙는 곳(메모장 등)용: 화면 밖에 잠깐 그려 줄바꿈이 살아 있는 글자로
  root.style.cssText = 'position:fixed;left:-9999px;top:0;width:700px;';
  document.body.append(root);
  const text = root.innerText;
  root.remove();
  return { html, text, notes };
}

/** HTML·글자 함께 클립보드로. 클립보드 API 가 막혔으면 화면 밖에 그려 고른 뒤 복사 */
export async function copyHtml(html, text) {
  try {
    await navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob([text], { type: 'text/plain' }),
    })]);
    return true;
  } catch { /* 예전 방식 */ }
  const box = document.createElement('div');
  box.contentEditable = 'true';
  box.style.cssText = 'position:fixed;left:-9999px;top:0;';
  box.innerHTML = html;
  (document.querySelector('.modal') || document.body).append(box);
  const r = document.createRange();
  r.selectNodeContents(box);
  const sel = getSelection();
  sel.removeAllRanges(); sel.addRange(r);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  box.remove();
  return ok;
}
