// 문서 안 찾기·바꾸기의 글자 처리 (편집기와 상관없이 시험할 수 있게 따로 둠)
// 옵션: caseSensitive(대소문자 구분), wholeWord(단어 단위), regex(정규식). VS Code 찾기와 같은 규칙.

export const MAX_MATCHES = 5000;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// 단어 경계: 한글·영문·숫자·_ 를 글자로 본다 (\b 는 한글을 글자로 보지 않음)
const W = '[\\p{L}\\p{N}_]';

/** 찾을 말 + 옵션 → { re, error }. 빈 말이면 re 없음 */
export function buildRegex(query, { caseSensitive = false, wholeWord = false, regex = false } = {}) {
  if (!query) return { re: null, error: '' };
  let src = regex ? query : escapeRe(query);
  if (wholeWord) src = `(?<!${W})(?:${src})(?!${W})`;
  try {
    return { re: new RegExp(src, 'gu' + (caseSensitive ? '' : 'i') + 'm'), error: '' };
  } catch (e) {
    // 'Invalid regular expression: /(/gimu: Unterminated group' → 'Unterminated group'
    return { re: null, error: '정규식 오류: ' + (e.message || '').replace(/^Invalid regular expression: \/.*\/[a-z]*: /s, '').replace(/^Invalid regular expression: /, '') };
  }
}

/** 글자 안에서 찾기 → [{ from, to, m }] (빈 글자에 맞는 것은 건너뜀) */
export function findAll(text, re, limit = MAX_MATCHES) {
  const out = [];
  if (!re) return out;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) && out.length < limit) {
    if (m[0].length === 0) { re.lastIndex += 1; continue; }
    out.push({ from: m.index, to: m.index + m[0].length, m });
  }
  return out;
}

/** 바꿀 말 만들기. 정규식이면 $1 · $<이름> · $& · $$ 를 바꾸고, \n · \t 는 줄바꿈·탭 (VS Code 와 같게) */
export function expandReplacement(match, repl, regex = false) {
  if (!regex) return repl;
  const m = match.m;
  let out = '';
  for (let i = 0; i < repl.length; i++) {
    const c = repl[i];
    if (c === '\\' && i + 1 < repl.length) {
      const n = repl[i + 1];
      if (n === 'n') { out += '\n'; i++; continue; }
      if (n === 't') { out += '\t'; i++; continue; }
      if (n === '\\') { out += '\\'; i++; continue; }
      out += c;
      continue;
    }
    if (c !== '$' || i + 1 >= repl.length) { out += c; continue; }
    const n = repl[i + 1];
    if (n === '$') { out += '$'; i++; continue; }
    if (n === '&') { out += m[0]; i++; continue; }
    if (n === '<') {
      const end = repl.indexOf('>', i + 2);
      if (end > 0) { out += m.groups?.[repl.slice(i + 2, end)] ?? ''; i = end; continue; }
    }
    if (/[0-9]/.test(n)) {
      // $12 는 그룹이 12개 이상일 때만 12, 아니면 $1 + '2'
      const two = repl.slice(i + 1, i + 3);
      if (/^[0-9]{2}$/.test(two) && Number(two) < m.length && Number(two) > 0) { out += m[Number(two)] ?? ''; i += 2; continue; }
      if (Number(n) > 0 && Number(n) < m.length) { out += m[Number(n)] ?? ''; i++; continue; }
    }
    out += c;
  }
  return out;
}

/** 대소문자 보존: 찾은 말이 모두 대문자면 바꿀 말도 대문자, 첫 글자만 대문자면 첫 글자만 (옵션) */
export function preserveCase(found, repl) {
  if (!repl || !/[a-zA-Z]/.test(found)) return repl;
  if (found === found.toUpperCase()) return repl.toUpperCase();
  if (found[0] === found[0].toUpperCase() && found.slice(1) === found.slice(1).toLowerCase()) return repl[0].toUpperCase() + repl.slice(1);
  return repl;
}
