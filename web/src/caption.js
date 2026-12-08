// 그림·표 캡션: 그림·표 바로 위나 아래 문단이 '그림: …' / '표: …' 이면 캡션으로 보여 준다 (md 는 보통 문단 그대로).
// Word 내보내기(app/export.py CAPTION_RE, _caption_side)와 같은 규칙을 쓴다.
const CAPTION_RE = /^\s*(그림|표)\s*(?:\d+(?:[-.]\d+)*)?\s*[:：]/;

/** '그림: 배치도' → '그림', '표 2-1: 결과' → '표', 캡션 글이 아니면 null */
export function captionKind(text) {
  return CAPTION_RE.exec(text || '')?.[1] || null;
}

/** 앞·뒤 블록의 종류('그림'|'표'|null)로 캡션 자리 정하기. 양쪽에 있으면 그림은 앞 그림의 아래, 표는 뒤 표의 위.
 * 'below'(대상의 아래) | 'above'(대상의 위) | null(캡션 아님) */
export function captionSide(kind, prev, next) {
  if (!kind) return null;
  const below = prev === kind, above = next === kind;
  if (below && above) return kind === '표' ? 'above' : 'below';
  return below ? 'below' : above ? 'above' : null;
}
