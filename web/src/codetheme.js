// 코드 블록 색상 테마 (highlight.js 스타일). 설정에서 고르고 config.json 의 code_theme 에 저장.
import github from 'highlight.js/styles/github.css?inline';
import atomOneLight from 'highlight.js/styles/atom-one-light.css?inline';
import xcode from 'highlight.js/styles/xcode.css?inline';
import vs from 'highlight.js/styles/vs.css?inline';
import stackoverflowLight from 'highlight.js/styles/stackoverflow-light.css?inline';
import githubDark from 'highlight.js/styles/github-dark.css?inline';
import atomOneDark from 'highlight.js/styles/atom-one-dark.css?inline';
import vs2015 from 'highlight.js/styles/vs2015.css?inline';
import monokai from 'highlight.js/styles/monokai.css?inline';
import nord from 'highlight.js/styles/nord.css?inline';
import tokyoNightDark from 'highlight.js/styles/tokyo-night-dark.css?inline';

export const CODE_THEMES = [
  { key: 'github-dark', label: 'GitHub 다크 (기본)', css: githubDark },
  { key: 'atom-one-dark', label: 'Atom One 다크', css: atomOneDark },
  { key: 'vs2015', label: 'Visual Studio 다크', css: vs2015 },
  { key: 'monokai', label: 'Monokai', css: monokai },
  { key: 'nord', label: 'Nord', css: nord },
  { key: 'tokyo-night-dark', label: 'Tokyo Night', css: tokyoNightDark },
  { key: 'github', label: 'GitHub 라이트', css: github },
  { key: 'atom-one-light', label: 'Atom One 라이트', css: atomOneLight },
  { key: 'vs', label: 'Visual Studio 라이트', css: vs },
  { key: 'xcode', label: 'Xcode 라이트', css: xcode },
  { key: 'stackoverflow-light', label: 'Stack Overflow 라이트', css: stackoverflowLight },
];

export const DEFAULT_CODE_THEME = 'github-dark';

export function applyCodeTheme(key) {
  const t = CODE_THEMES.find((x) => x.key === key) || CODE_THEMES.find((x) => x.key === DEFAULT_CODE_THEME);
  let el = document.getElementById('code-theme');
  if (!el) {
    el = document.createElement('style');
    el.id = 'code-theme';
    document.head.append(el);
  }
  el.textContent = t.css;
  return t.key;
}

// ---------- 화면 테마 (앱 전체 밝게·어둡게) ----------
// config.json 의 ui_theme: system(운영체제 설정 따름) · light · dark. 색상 값은 style.css 의 html[data-theme="dark"]
export const UI_THEMES = [
  { key: 'system', label: '시스템 설정 따름' },
  { key: 'light', label: '밝게' },
  { key: 'dark', label: '어둡게' },
];
const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
let uiTheme = 'system';

function paintUiTheme() {
  const dark = uiTheme === 'dark' || (uiTheme === 'system' && darkMq.matches);
  if (dark) document.documentElement.dataset.theme = 'dark';
  else delete document.documentElement.dataset.theme;
}
// 시스템 따름일 때 운영체제에서 다크 모드를 켜고 끄면 바로 따라 바뀐다
darkMq.addEventListener('change', () => { if (uiTheme === 'system') paintUiTheme(); });
// 브라우저에 따라 change 알림이 빠질 때가 있어, 창으로 돌아올 때도 한 번 더 맞춘다
window.addEventListener('focus', () => { if (uiTheme === 'system') paintUiTheme(); });
document.addEventListener('visibilitychange', () => { if (uiTheme === 'system' && !document.hidden) paintUiTheme(); });

export function applyUiTheme(key, { remember = true } = {}) {
  uiTheme = UI_THEMES.some((t) => t.key === key) ? key : 'system';
  paintUiTheme();
  // 다음 실행 때 첫 화면부터 맞는 색으로 그리도록 (index.html 의 짧은 스크립트가 읽음)
  if (remember) { try { localStorage.setItem('ui_theme', uiTheme); } catch (e) { /* 저장 불가 환경 무시 */ } }
  return uiTheme;
}
