// 글자 수: 화면에 보이는 본문 글자만 센다 (md 기호·그림·각주 번호는 빼고, 줄바꿈은 공백에도 넣지 않음)
const seg = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('ko', { granularity: 'grapheme' }) : null;
// 한 글자가 여러 코드로 된 것(이모지, 풀어쓴 한글, 결합 문자)이 있을 때만 묶어 센다 — 보통 글은 길이가 곧 글자 수라 빠르다
const COMPLEX = /[\u0300-\u036f\u1100-\u11ff\u200d\u20d0-\u20ff\ufe00-\ufe0f\ud800-\udfff]/;

function len(s) {
  if (!COMPLEX.test(s)) return s.length;
  if (!seg) return [...s.normalize('NFC')].length;
  let n = 0;
  for (const _ of seg.segment(s)) n += 1;
  return n;
}

/** 글 → { all: 공백 포함, noSpace: 공백 제외 } */
export function countChars(text) {
  const s = String(text || '').replace(/[\r\n\u2028\u2029\u200b\ufeff]/g, '');
  return { all: len(s), noSpace: len(s.replace(/\s/g, '')) };
}
