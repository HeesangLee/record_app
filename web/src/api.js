// 서버 API 호출 모음
import { keyName } from './keys.js';

export class ApiError extends Error {
  constructor(status, detail) { super(detail || `오류 ${status}`); this.status = status; }
}

async function req(method, url, body, isForm, timeoutMs = 0) {
  const opt = { method, headers: {} };
  let timer = null;
  if (timeoutMs) {
    const ac = new AbortController();
    opt.signal = ac.signal;
    timer = setTimeout(() => ac.abort(), timeoutMs);
  }
  if (body !== undefined) {
    if (isForm) opt.body = body;
    else { opt.body = JSON.stringify(body); opt.headers['Content-Type'] = 'application/json'; }
  }
  let r;
  try { r = await fetch(url, opt); } catch (e) {
    if (e.name === 'AbortError') throw new ApiError(0, `서버 응답이 ${Math.round(timeoutMs / 1000)}초 넘게 없습니다`);
    throw new ApiError(0, '서버에 연결할 수 없습니다 (검은 창이 닫혔는지 확인)');
  } finally { clearTimeout(timer); }
  let data = null;
  try { data = await r.json(); } catch { /* 빈 응답 */ }
  if (!r.ok) throw new ApiError(r.status, data && data.detail);
  return data;
}

function listParams(p) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) {
    if (Array.isArray(v)) { if (v.length) sp.set(k, v.join('\x1f')); } else if (v !== '' && v != null) sp.set(k, v);
  }
  return sp;
}

export const api = {
  meta: () => req('GET', '/api/meta'),
  list: (p) => req('GET', '/api/docs?' + listParams(p)),
  todos: (p) => req('GET', '/api/todos?' + listParams(p)),
  callouts: (p) => req('GET', '/api/callouts?' + listParams(p)),
  noteMemos: (p) => req('GET', '/api/note-memos?' + listParams(p)),
  memoDone: (id, mid, done) => req('PUT', `/api/docs/${encodeURIComponent(id)}/note-memos/${mid}/done`, { done }),
  memoTodo: (id, mid) => req('POST', `/api/docs/${encodeURIComponent(id)}/note-memos/${mid}/todo`),
  memoTodoUndo: (id, mid, r) => req('POST', `/api/docs/${encodeURIComponent(id)}/note-memos/${mid}/todo/undo`, { todo_id: r.todo_id, line: r.line, text: r.text, made_heading: r.made_heading }),
  sheet: (target, doc = '') => req('GET', '/api/sheet?' + new URLSearchParams({ target, doc })),
  relations: (id, { images = false, web = false } = {}) => req('GET', `/api/docs/${encodeURIComponent(id)}/relations?` + new URLSearchParams({ images, web })),
  kanban: (p) => req('GET', '/api/kanban?' + listParams(p)),
  history: (id) => req('GET', `/api/docs/${encodeURIComponent(id)}/history`),
  version: (id, sha, path) => req('GET', `/api/docs/${encodeURIComponent(id)}/history/${sha}?path=${encodeURIComponent(path)}`),
  localVersion: (id, ts) => req('GET', `/api/docs/${encodeURIComponent(id)}/local/${encodeURIComponent(ts)}`),
  restoreLocal: (id, ts) => req('POST', `/api/docs/${encodeURIComponent(id)}/local/${encodeURIComponent(ts)}/restore`),
  restoreVersion: (id, sha, path) => req('POST', `/api/docs/${encodeURIComponent(id)}/history/${sha}/restore`, { path }),
  copyLink: (id, target, confirm) => req('POST', `/api/docs/${encodeURIComponent(id)}/links/copy`, { target, confirm }),
  linksInfo: (id, targets) => req('POST', `/api/docs/${encodeURIComponent(id)}/links/info`, { targets }),
  checkLinks: (id, targets) => req('POST', `/api/docs/${encodeURIComponent(id)}/links/check`, { targets }),
  brokenLinks: () => req('GET', '/api/links/broken'),
  setTodoPriority: (id, line, text, mark) => req('PUT', `/api/docs/${encodeURIComponent(id)}/todo/priority`, { line, text, mark }),
  setTodoWait: (id, line, text, since) => req('PUT', `/api/docs/${encodeURIComponent(id)}/todo/wait`, { line, text, since }),
  setTodoRepeat: (id, line, text, rule) => req('PUT', `/api/docs/${encodeURIComponent(id)}/todo/repeat`, { line, text, rule }),
  setTodoText: (id, line, text, newText) => req('PUT', `/api/docs/${encodeURIComponent(id)}/todo/text`, { line, text, new_text: newText }),
  setTodoDue: (id, line, text, due) => req('PUT', `/api/docs/${encodeURIComponent(id)}/todo/due`, { line, text, due }),
  daily: (create = false, date = '') => req('GET', `/api/daily?create=${create ? 'true' : 'false'}${date ? '&date=' + date : ''}`),
  calendar: (p) => req('GET', '/api/calendar?' + listParams(p)),
  help: () => req('GET', '/api/help'),
  inboxList: () => req('GET', '/api/inbox'),
  inboxPreview: (name) => req('GET', '/api/inbox/preview/' + encodeURIComponent(name)),
  inboxMove: (name, data) => req('POST', '/api/inbox/move/' + encodeURIComponent(name), data),
  inboxDaily: (name) => req('POST', '/api/inbox/daily/' + encodeURIComponent(name)),
  inboxOpenFolder: () => req('POST', '/api/inbox/open-folder'),
  inboxUpload: (files) => { const fd = new FormData(); for (const f of files) fd.append('files', f); return req('POST', '/api/inbox/upload', fd, true); },
  inboxIcs: (name, picks, prep) => req('POST', '/api/inbox/ics/' + encodeURIComponent(name), { picks, prep_todo: prep }),
  icsEvents: (target, docId) => req('GET', '/api/ics/events?' + new URLSearchParams({ target, doc_id: docId || '' })),
  icsToDaily: (target, docId, picks, prep) => req('POST', '/api/ics/to-daily', { target, doc_id: docId || '', picks, prep_todo: prep }),
  inboxOpen: (name) => req('POST', '/api/inbox/open/' + encodeURIComponent(name)),
  inboxDiscard: (name) => req('DELETE', '/api/inbox/' + encodeURIComponent(name)),
  inboxFileUrl: (name) => '/api/inbox/file/' + encodeURIComponent(name),
  docStyles: () => req('GET', '/api/doc-styles'),
  srcList: () => req('GET', '/api/sources'),
  srcBranches: (url) => req('GET', '/api/sources/branches?url=' + encodeURIComponent(url || '')),
  srcAdd: (data) => req('POST', '/api/sources', data),
  srcRemove: (key) => req('DELETE', '/api/sources/' + encodeURIComponent(key)),
  srcFetch: (key) => req('POST', `/api/sources/${encodeURIComponent(key)}/fetch`),
  srcDocs: (key, q = '') => req('GET', `/api/sources/${encodeURIComponent(key)}/docs?q=${encodeURIComponent(q)}`),
  srcDoc: (key, path) => req('GET', `/api/sources/${encodeURIComponent(key)}/doc?path=${encodeURIComponent(path)}`),
  srcOpen: (key, path) => req('POST', `/api/sources/${encodeURIComponent(key)}/open`, { path }),
  srcFileUrl: (key, path, download = false) => `/src-files/${encodeURIComponent(key)}/${path.split('/').map(encodeURIComponent).join('/')}${download ? '?download=1' : ''}`,
  srcInbox: (key) => req('GET', `/api/sources/${encodeURIComponent(key)}/inbox`),
  srcInboxPreview: (key, name) => req('GET', `/api/sources/${encodeURIComponent(key)}/inbox/preview?name=${encodeURIComponent(name)}`),
  srcInboxCopy: (key, name) => req('POST', `/api/sources/${encodeURIComponent(key)}/inbox/copy`, { path: name }),
  extMd: (target, docId, base = '') => req('POST', '/api/extmd', { target, doc_id: docId || null, base }),
  extMdCopy: (path) => req('POST', '/api/extmd/copy', { path }),
  srcCopy: (key, path) => req('POST', `/api/sources/${encodeURIComponent(key)}/copy`, { path }),
  people: () => req('GET', '/api/people'),
  personHub: (name) => req('GET', '/api/people/hub?name=' + encodeURIComponent(name)),
  personCard: (name) => req('GET', '/api/people/card?name=' + encodeURIComponent(name)),
  savePersonCard: (data) => req('PUT', '/api/people/card', data),
  deletePersonCard: (name) => req('DELETE', '/api/people/card?name=' + encodeURIComponent(name)),
  peopleImportParse: (file) => { const fd = new FormData(); fd.append('file', file); return req('POST', '/api/people/import/parse', fd, true); },
  peopleImportApply: (entries) => req('POST', '/api/people/import/apply', { entries }),
  tagHub: (tag) => req('GET', '/api/tags/hub?tag=' + encodeURIComponent(tag)),
  gcalList: () => req('GET', '/api/gcal'),
  gcalAdd: (data) => req('POST', '/api/gcal', data),
  gcalUpdate: (id, data) => req('PUT', `/api/gcal/${encodeURIComponent(id)}`, data),
  gcalDelete: (id) => req('DELETE', `/api/gcal/${encodeURIComponent(id)}`),
  addMemo: (text, docId = '') => req('POST', '/api/daily/memo', { text, doc_id: docId }),
  weekly: (date = '', regenerate = false) => req('POST', '/api/weekly', { date, regenerate }),
  period: (p) => req('POST', '/api/period', p),
  setTodo: (id, line, text, checked) => req('PUT', `/api/docs/${encodeURIComponent(id)}/todo`, { line, text, checked }),
  get: (id) => req('GET', `/api/docs/${encodeURIComponent(id)}`),
  create: (template, title = '', folder = 'notes') => req('POST', '/api/docs', { template, title, folder }),
  save: (id, data) => req('PUT', `/api/docs/${encodeURIComponent(id)}`, data),
  remove: (id) => req('DELETE', `/api/docs/${encodeURIComponent(id)}`),
  templateBody: (name) => req('GET', `/api/templates/${encodeURIComponent(name)}/body`),
  upload: (kind, file, docId) => {
    const fd = new FormData();
    fd.append('file', file, file.name || 'image.png');
    fd.append('doc_id', docId || '');
    return req('POST', kind === 'image' ? '/api/assets' : '/api/attachments', fd, true, 120000);
  },
  removeFile: (rel) => req('DELETE', '/api/files?rel=' + encodeURIComponent(rel)),
  resolve: (target, docId) => req('POST', '/api/resolve', { target, doc_id: docId || null }),
  open: (target, docId, reveal = false) => req('POST', '/api/open', { target, doc_id: docId || null, reveal }),
  pick: (kind, initial) => req('POST', '/api/pick', { kind, initial: initial || null }),
  pickFiles: async (initial) => { const r = await req('POST', '/api/pick', { kind: 'file', initial: initial || null, multiple: true }); return r.paths || (r.path ? [r.path] : []); },
  newfileKinds: () => req('GET', '/api/newfile/kinds'),
  newfile: (kind, name, location) => req('POST', '/api/newfile', { kind, name, location }),
  newfileUndo: (path, mtime, size) => req('POST', '/api/newfile/undo', { path, mtime, size }),
  newfileTemplateDir: () => req('POST', '/api/newfile/template-dir', {}),
  settings: (s) => req('PUT', '/api/settings', s),
  tagSuggest: (minLen) => req('GET', `/api/tags/suggest?min_len=${minLen}`),
  tagMerge: (sources, target) => req('POST', '/api/tags/merge', { sources, target }),
  trashList: () => req('GET', '/api/trash'),
  trashGet: (name) => req('GET', `/api/trash/${encodeURIComponent(name)}`),
  trashRestore: (name) => req('POST', `/api/trash/${encodeURIComponent(name)}/restore`),
  trashPurge: (name, withFiles = false) => req('DELETE', `/api/trash/${encodeURIComponent(name)}?with_files=${withFiles}`),
  guides: () => req('GET', '/api/guides'),
  guideApply: (rel) => req('POST', '/api/guides/apply', { rel }),
  guideKeep: (rel) => req('POST', '/api/guides/keep', { rel }),
  morning: () => req('GET', '/api/morning'),
  srcCopyMany: (key, paths) => req('POST', `/api/sources/${encodeURIComponent(key)}/copy-many`, { paths }),
  srcInboxCopyMany: (key, names) => req('POST', `/api/sources/${encodeURIComponent(key)}/inbox/copy-many`, { paths: names }),
  viewDoc: (id) => req('POST', `/api/docs/${encodeURIComponent(id)}/view`),
  viewsOverview: (staleDays = 30) => req('GET', `/api/views?stale_days=${staleDays}`),
  trashSummary: () => req('GET', '/api/trash-summary'),
  trashEmpty: (withFiles = true) => req('POST', `/api/trash-empty?with_files=${withFiles}`),
  trashFiles: (name) => req('GET', `/api/trash/${encodeURIComponent(name)}/files`),
  setImportant: (id, value) => req('PUT', `/api/docs/${encodeURIComponent(id)}/important`, { value }),
  updateCheck: (force = false) => req('GET', '/api/update/check' + (force ? '?force=true' : ''), undefined, false, 90000),
  updateApply: () => req('POST', '/api/update/apply', undefined, false, 300000),
  backupStatus: () => req('GET', '/api/backup'),
  backupSettings: (b) => req('PUT', '/api/backup/settings', b),
  backupRun: () => req('POST', '/api/backup/run', undefined, false, 600000),
  exportDoc: (id, body) => req('POST', `/api/docs/${encodeURIComponent(id)}/export`, body),
  exportMany: (body) => req('POST', '/api/export-many', body),
  bulk: (ids, action, value = null) => req('POST', '/api/docs/bulk', { ids, action, value }),
  refTree: (id) => req('GET', `/api/docs/${encodeURIComponent(id)}/ref-tree`),
  changeTags: (changes) => req('POST', '/api/docs/tags', { changes }),
  peek: (id) => req('GET', `/api/docs/${encodeURIComponent(id)}/peek`),
  peekHref: (target, docId) => req('POST', '/api/peek', { target, doc_id: docId || null }),
  splitInfo: (target, docId) => req('POST', '/api/split/info', { target, doc_id: docId || null }),
  split: (target, docId) => req('POST', '/api/split', { target, doc_id: docId || null }, false, 600000),
  splitJoin: (target, docId) => req('POST', '/api/split/join', { target, doc_id: docId || null }, false, 600000),
  webPdf: (id, url, title) => req('POST', `/api/docs/${encodeURIComponent(id)}/links/webpdf`, { url, title }, false, 150000),
  linkTitle: (url) => req('GET', '/api/link-title?url=' + encodeURIComponent(url)),
  similar: (id) => req('GET', `/api/docs/${encodeURIComponent(id)}/similar`),
  aiCommands: () => req('GET', '/api/ai/commands'),
  filesUnused: (days = 1) => req('GET', `/api/files/unused?min_age_days=${days}`),
  filesTrash: (rels) => req('POST', '/api/files/trash', { rels }),
};

// ---------- 경로 유틸 (app/mdfile.py 와 같은 규칙) ----------
// 경로 앞뒤의 줄바꿈·ASCII 공백만 지운다. String.trim() 은 전각 공백(U+3000)까지 지워,
// 이름 끝에 전각 공백이 붙은 폴더(한글 문서에서 복사한 이름에 흔함)를 없는 곳으로 만든다
export const trimPath = (s) => s.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
const ODD_SPACE = /[\s\u200b\u2060]/; // 전각 공백·줄바꿈 없는 공백 등: 눈에 안 보이므로 링크 주소에서는 %XX 로

export function encodeKeepKorean(rel) {
  let out = '';
  for (const ch of rel.replace(/\\/g, '/')) {
    if (/[A-Za-z0-9]/.test(ch) || '/#:._-~'.includes(ch) || (ch.codePointAt(0) > 0x7f && !ODD_SPACE.test(ch))) out += ch;
    else out += encodeURIComponent(ch).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  }
  return out;
}

// 운영체제별 화면 문구 (브라우저와 서버는 같은 PC)
export const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgent);
export const FM = IS_MAC ? 'Finder' : '탐색기';
export const K = (combo) => keyName(combo, IS_MAC); // 단축키 이름: K('Mod+Z') → Ctrl+Z · 맥 ⌘Z

export function fileUrl(path) {
  const p = trimPath(path).replace(/^["']|["']$/g, '').normalize('NFC').replace(/\\/g, '/');
  if (p.startsWith('//')) return 'file:' + encodeKeepKorean(p);
  if (p.startsWith('/')) return 'file://' + encodeKeepKorean(p); // 맥: /Users/...
  return 'file:///' + encodeKeepKorean(p);
}

/** 로컬 경로 텍스트인지 (한 줄, 따옴표 허용): D:\a\b.txt · \\서버\공유 · /Users/a/b.txt */
export function looksLikePath(text) {
  const t = trimPath(text).replace(/^["']|["']$/g, '');
  if (!t || /[\r\n]/.test(t) || t.length > 400) return null;
  if (/^[a-zA-Z]:[\\/]/.test(t) || /^\\\\[^\\]+\\/.test(t)) return t;
  if (/^\/(Users|Volumes|Applications|Library|System|private|tmp|opt|home|mnt|media|srv)\//.test(t)) return t;
  return null;
}

export function baseName(p) {
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export function dirOf(rel) {
  const i = rel.lastIndexOf('/');
  return i < 0 ? '' : rel.slice(0, i);
}

/** records 기준 상대경로 결합 + ../ 정리. 밖으로 벗어나면 null */
export function joinRel(dir, target) {
  const parts = (dir ? dir.split('/') : []);
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(seg);
  }
  return parts.join('/');
}

/** from 폴더(records 상대)에서 to 파일(records 상대)로 가는 상대경로 */
export function relPath(fromDir, to) {
  const a = fromDir ? fromDir.split('/') : [];
  const b = to.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...Array(a.length - i).fill('..'), ...b.slice(i)].join('/');
}

export function isExternal(href) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href);
}

export function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}
