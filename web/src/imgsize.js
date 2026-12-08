// 그림의 보이는 크기: 설명 뒤에 폭(px)을 적는다 `![설명|400](그림)` (Obsidian 과 같은 표기, `|400x300` 도 읽음). 그림 파일은 그대로
const SIZE_RE = /^(.*?)[|]([1-9][0-9]{1,3})(?:x([1-9][0-9]{0,3}))?$/s;

/** '설명|400' → { alt: '설명', width: 400, height: null } */
export function splitAlt(text) {
  const m = SIZE_RE.exec(text || '');
  if (!m) return { alt: text || '', width: null, height: null };
  return { alt: m[1], width: Number(m[2]), height: m[3] ? Number(m[3]) : null };
}

export function joinAlt(alt, width, height) {
  return width ? `${alt || ''}|${width}${height ? `x${height}` : ''}` : alt || '';
}

/** 붙여넣은 HTML의 width="400" · "400px" → 400 (%·이상한 값은 버림) */
export function toPx(v) {
  const m = /^\s*(\d+)(?:\.\d+)?(?:px)?\s*$/.exec(String(v ?? ''));
  const n = m ? Number(m[1]) : 0;
  return n >= 10 && n <= 9999 ? n : null;
}

export const IMG_SIZES = [{ label: '작게', width: 240 }, { label: '보통', width: 480 }, { label: '크게', width: 720 }];
