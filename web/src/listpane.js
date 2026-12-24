// 노트 목록을 숨긴 채 목록을 봐야 하는 일을 하면 다시 보이기: 언제 보일지 (화면 없이 시험할 수 있게 따로 둠)

/** 목록 조건 가운데 '다시 보이기'를 가르는 것만 */
export const listState = (f) => ({ folder: f.folder, q: (f.q || '').trim(), tags: [...f.tags].sort().join('\n'), statuses: [...f.statuses].sort().join('\n') });

/**
 * 폴더를 바꾸면 늘 보인다. 검색어·태그·상태는 새로 걸 때만(풀 때는 그대로).
 * wide: 칸반·달력처럼 원래 목록 없이 넓게 쓰는 화면 → 검색·태그·상태로는 목록을 꺼내지 않는다
 */
export function shouldReveal(prev, next, wide = false) {
  if (!prev) return false; // 처음 여는 때: 숨긴 채로 둔다
  if (prev.folder !== next.folder) return true;
  if (wide) return false;
  return ['q', 'tags', 'statuses'].some((k) => next[k] && next[k] !== prev[k]);
}
