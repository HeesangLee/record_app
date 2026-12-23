// 목차 아래에 보일 할 일: 문서의 할 일을 순서대로 (글 없는 할 일은 뺌)
/** fields: 할 일 글을 {base, prio, due …} 로 나누는 함수 (editor.js taskFields) */
export function docTodos(doc, fields) {
  const out = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'taskItem') return;
    const text = node.firstChild?.textContent || '';
    const $p = doc.resolve(pos);
    let depth = 0;
    for (let d = $p.depth; d > 0; d--) if ($p.node(d).type.name === 'taskItem') depth++;
    const t = { pos, depth, checked: !!node.attrs.checked, text, ...fields(text) };
    if (t.base) out.push(t);
  });
  return out;
}
