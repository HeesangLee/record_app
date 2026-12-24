// 화면에 보이는 단축키 이름을 운영체제에 맞게.
// 'Mod+Z' → Windows `Ctrl+Z` · 맥 `⌘Z` / 'Ctrl+Alt+M' → 맥도 Control 을 누르는 키라 `⌃⌥M`
// 두 키가 아예 다르면 'Alt+←|⌘[' 처럼 `Windows|맥` 으로 쓴다
const MAC_NAMES = { Mod: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧' };

export function keyName(combo, mac) {
  const [win, own] = combo.split('|');
  if (!mac) return win.replace('Mod', 'Ctrl');
  if (own) return own;
  return win.split('+').map((k) => MAC_NAMES[k] || k).join('');
}

/** 글 속의 `{Mod+K}` 를 바꾼다 (index.html 의 설명 글) */
export const fillKeys = (text, mac) => text.replace(/\{([^{}]+)\}/g, (_m, combo) => keyName(combo, mac));
