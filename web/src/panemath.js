// 나란히 보기의 폭 계산 (화면 없이 시험할 수 있게 따로 둠). 오른쪽 칸 폭은 전체(사이드바까지) 폭의 % 로 기억한다
export const PANE = { def: 36, min: 20, max: 70, left: 360, right: 280 };

/** 끌어서 정한 폭(px) → %. 편집 칸(left)과 오른쪽 칸(right)이 너무 좁아지지 않게. room = 두 칸이 함께 쓰는 폭 */
export function panePct(px, room, total) {
  const w = Math.max(PANE.right, Math.min(px, room - PANE.left));
  return Math.round(Math.min(PANE.max, Math.max(PANE.min, (w / total) * 100)) * 10) / 10;
}

/** 열 때 노트 목록을 잠깐 숨겨야 하는지: 편집 칸이 480px 보다 좁아지거나 오른쪽 칸이 제 폭을 못 얻으면 */
export const needsRoom = (leftW, rightW, total) => total > 1000 && (leftW < 480 || rightW < 400);
