// 참조 노트까지 태그 넣기: 어떤 노트가 보이고, 기본으로 체크되고, 실제로 바뀌는지 (화면 없이 시험할 수 있게 따로 둠)

/** 고른 범위(depth: 1 · 2 · Infinity) 안의 노트. 이 노트(0단계)는 늘 들어간다 */
export const inRange = (items, depth) => items.filter((d) => d.depth <= depth);

/** 처음 체크: 일지·기간 정리·AI 결과물은 꺼 둔다. 이 노트 자신은 무엇이든 켠다 */
export const defaultOn = (d) => d.depth === 0 || !(d.special || d.ai);

/** 이 노트에 새로 붙을 태그 */
export const missingTags = (d, tags) => tags.filter((t) => !d.tags.includes(t));

/** 서버에 보낼 것: 보이는 범위에서 체크했고 새로 붙을 태그가 있는 노트만. picked: Map(id → 사용자가 바꾼 체크) */
export function tagChanges(items, depth, picked, tags) {
  return inRange(items, depth)
    .filter((d) => picked.get(d.id) ?? defaultOn(d))
    .map((d) => ({ id: d.id, add: missingTags(d, tags) }))
    .filter((c) => c.add.length);
}

/** 되돌리기: 이번에 실제로 붙은 태그만 뺀다 (원래 있던 것은 그대로) */
export const undoChanges = (done) => done.filter((x) => x.added.length).map((x) => ({ id: x.id, remove: x.added }));
