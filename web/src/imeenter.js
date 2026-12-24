// 한글 조합 중에 친 Enter 를 한 번만 처리하기 (고르기 창)
// 조합 중 Enter 는 조합이 끝난 뒤 최신 결과를 읽어 고른다. 그런데 브라우저·OS 에 따라 그 뒤에 보통 Enter 가 한 번 더 온다
// (맥: 조합이 끝나자마자). 결과를 읽는 동안 온 그 Enter 까지 고르면 두 번 골라져 새 문서·링크가 둘씩 생겼다.
export function imeEnter(pick) {
  let pending = false; // 조합 중에 Enter 를 눌렀음
  let busy = false; // 조합이 끝나 고르는 중
  return {
    /** Enter keydown → 지금 골라도 되면 true */
    key(composing) {
      if (composing) { pending = true; return false; }
      pending = false;
      return !busy;
    },
    /** compositionend → 조합 중 Enter 가 있었으면 한 번 고름 */
    async end() {
      if (!pending || busy) return;
      pending = false;
      busy = true;
      try { await pick(); } finally { busy = false; }
    },
  };
}
