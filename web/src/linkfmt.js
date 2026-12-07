// 링크 아이콘(맨 아래)과 링크 날짜 글자 만들기 (편집기 칩·링크 말풍선·연결 전체 보기에서 함께 씀). 날짜는 서버가 준 'YYYY-MM-DDTHH:MM:SS'(이 PC 시각)

const pad = (n) => String(n).padStart(2, '0');
function toDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 올해면 '12-04', 아니면 '2025-12-04' */
export function shortDay(iso, now = new Date()) {
  const d = iso && toDate(iso);
  if (!d) return '';
  return d.getFullYear() === now.getFullYear() ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** '오늘' · '어제' · '3일 전' · '2주 전' · '3달 전' · '1년 전' */
export function relDay(iso, now = new Date()) {
  const d = iso && toDate(iso);
  if (!d) return '';
  const a = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const b = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.round((a - b) / 86400000);
  if (days <= 0) return '오늘';
  if (days === 1) return '어제';
  if (days < 14) return `${days}일 전`;
  if (days < 60) return `${Math.floor(days / 7)}주 전`;
  if (days < 365) return `${Math.floor(days / 30)}달 전`;
  return `${Math.floor(days / 365)}년 전`;
}

export const fullTime = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') : '');

export function sizeText(n) {
  if (n == null) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

/** 본문 칩 글자: inline = updated | both, format = date | relative */
export function chipText(info, inline, format) {
  const f = (iso) => (format === 'relative' ? relDay(iso) : shortDay(iso));
  if (!info || !info.updated) return '';
  const up = f(info.updated) + (info.partial ? '+' : '');
  if (inline === 'both' && info.created && shortDay(info.created) !== shortDay(info.updated)) return `${f(info.created)} → ${up}`;
  return up;
}

/** 말풍선·목록용 설명: '생성 11-20 · 수정 12-04 (3일 전) · 45KB' */
export function describe(info) {
  if (!info) return '';
  if (info.kind === 'missing') return '이 PC에 없음';
  if (info.kind === 'unknown') return '날짜 확인 못 함 (네트워크 드라이브 등)';
  const parts = [];
  if (info.created) parts.push(`생성 ${shortDay(info.created)}`);
  if (info.updated) {
    const label = info.kind === 'folder' ? '안쪽 최근 수정' : '수정';
    parts.push(`${label} ${shortDay(info.updated)} (${relDay(info.updated)})${info.partial ? ' — 일부만 셈' : ''}`);
  } else if (info.kind === 'folder' && info.empty) parts.push('빈 폴더');
  if (info.size != null) parts.push(sizeText(info.size));
  return parts.join(' · ');
}

/** 마우스를 올렸을 때 정확한 시각 */
export function describeTitle(info) {
  if (!info || !info.updated) return '';
  const lines = [];
  if (info.created) lines.push(`만든 때: ${fullTime(info.created)}`);
  lines.push(`${info.kind === 'folder' ? '안쪽 파일이 마지막으로 바뀐 때' : '고친 때'}: ${fullTime(info.updated)}`);
  if (info.kind === 'file' && info.created) lines.push('(복사한 파일은 만든 때가 복사한 날일 수 있습니다)');
  if (info.kind === 'folder') lines.push(`(폴더 안 깊이 3단계·2000개까지 봄${info.partial ? ' — 다 세지 못함' : ''})`);
  return lines.join('\n');
}

// ---------- 종류별 아이콘 (본문 링크·연결 전체 보기·/새로만들기가 함께 씀) ----------
export const FILE_ICON = { docx: '📘', doc: '📘', xlsx: '📗', xlsm: '📗', xls: '📗', pptx: '📙', ppt: '📙', txt: '📄', csv: '📊', tsv: '📊', drawio: '🔷', hwp: '📝', hwpx: '📝', md: '📝', pdf: '📕', folder: '📁' };
for (const x of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']) FILE_ICON[x] = '🖼';

const extOf = (name) => (/[^.]\.([A-Za-z0-9]+)$/.exec(name)?.[1] || '').toLowerCase();
/** 파일 이름 → 아이콘 (모르는 종류는 📄) */
export const fileIcon = (name) => FILE_ICON[extOf(name)] || '📄';

/** 본문 링크 주소 → 아이콘 ('' = 붙이지 않음).
 *  kind: 서버가 확인한 종류(doc·file·folder …). 아직 모르거나 이 PC에 없으면 이름으로 짐작 (확장자 없는 PC 경로는 폴더)
 *  opts: {notes, web} 가 false 면 그 종류는 붙이지 않음 */
export function linkIcon(href, kind = '', opts = {}) {
  const s = String(href || '');
  if (/^https?:/i.test(s)) return opts.web === false ? '' : '🌐';
  const isFile = /^file:/i.test(s);
  if (!s || s.startsWith('#') || (!isFile && /^([a-z][a-z0-9+.-]+:|\/\/)/i.test(s))) return ''; // 문서 안 제목, mailto: 등
  let p = s.replace(/[?#].*$/, '');
  try { p = decodeURIComponent(p); } catch { /* % 가 든 이름은 그대로 */ }
  if (kind === 'folder' || /[\\/]$/.test(p)) return FILE_ICON.folder;
  const name = p.split(/[\\/]/).pop();
  const ext = extOf(name);
  if (kind === 'doc' || (!isFile && ext === 'md')) return opts.notes === false ? '' : '📝';
  if (isFile && !ext && kind !== 'file') return FILE_ICON.folder;
  return fileIcon(name);
}
