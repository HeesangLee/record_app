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
