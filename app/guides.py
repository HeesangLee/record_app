"""앱이 기록 폴더에 넣어 두는 안내 파일(CLAUDE.md, .claude/commands/*.md)을 앱의 기본 안내와 맞춘다.

예전에는 기록 폴더를 처음 만들 때만 복사해서, 앱이 새 기능 안내를 더해도 기록 폴더 파일은 그대로였다.
이제 앱을 켤 때마다(업데이트 뒤 다시 시작 포함) 맞춘다.
- 마지막으로 맞춘 기본 안내를 records/.index/defaults_base/ 에 둔다(PC마다, 백업 제외).
- 사용자가 고치지 않은 파일: 새 기본 안내로 바꾼다.
- 사용자가 고친 파일: 줄 단위로 합친다(앱이 바꾼 곳과 사용자가 고친 곳이 겹치지 않으면). 겹치면 그대로 두고 화면에 알린다
  → [앱 안내로 바꾸기](지금 파일은 .trash/files/안내/ 에 보관) 또는 [내 것 그대로 두기].
  (사용자가 파일 맨 끝에 붙인 칸은 앱이 같은 자리에 새 칸을 더해도 맨 끝에 남겨 합친다)
- 기준 파일이 없는 첫 실행: 지금 파일의 줄이 모두 기본 안내에 있으면(빠진 줄만 있으면) 새 안내로, 아니면 알린다.
"""
from __future__ import annotations

import datetime as dt
import difflib
import re
from pathlib import Path

DEFAULT_DIR = Path(__file__).resolve().parent / "records_default"


def _read(p: Path) -> str:
    return p.read_text(encoding="utf-8").replace("\r\n", "\n")


def _write(p: Path, text: str) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_text(text, encoding="utf-8", newline="\n")
    tmp.replace(p)


def merge3(base: str, mine: str, theirs: str) -> str | None:
    """3-way 합치기: 줄 단위로 합쳐 보고, 겹치면 '사용자가 파일 맨 끝에 붙인 칸'을 떼어 놓고 다시 합친 뒤 맨 끝에 도로 붙인다.
    그래도 겹치면 None."""
    m = _merge_lines(base, mine, theirs)
    if m is not None:
        return m
    # 앱도 맨 끝에 새 칸을 더하면 같은 자리라 겹친다 → 앱 안내 먼저, 사용자 칸은 늘 맨 끝
    core, tail = _split_tail(base, mine)
    if not tail:
        return None
    if _headings(tail) & _headings(theirs):  # 같은 제목의 칸이 앱 안내에도 있으면 둘이 되므로 사람이 고른다
        return None
    m = _merge_lines(base, core, theirs)
    return None if m is None else m.rstrip("\n") + "\n\n" + tail + "\n"


def _headings(text: str) -> set[str]:
    return {ln.strip() for ln in text.split("\n") if re.match(r"#{1,6}\s", ln)}


def _split_tail(base: str, mine: str) -> tuple[str, str]:
    """mine → (맨 끝에 붙인 칸을 뺀 글, 그 칸). 제목(#)으로 시작하는 칸만 — 낱줄은 앞 칸에 딸린 것일 수 있어 떼지 않는다."""
    b, m = base.rstrip("\n").split("\n"), mine.rstrip("\n").split("\n")
    tag, i1, _i2, j1, _j2 = difflib.SequenceMatcher(None, b, m, autojunk=False).get_opcodes()[-1]
    tail = "\n".join(m[j1:]).strip("\n")
    if tag != "insert" or i1 != len(b) or not re.match(r"#{1,6}\s", tail):
        return mine, ""
    return "\n".join(m[:j1]) + base[len(base.rstrip("\n")):], tail


def _merge_lines(base: str, mine: str, theirs: str) -> str | None:
    """줄 단위 3-way: base→mine(사용자) 과 base→theirs(앱) 의 바뀐 곳이 겹치지 않으면 둘 다 반영. 겹치면 None."""
    b, m, t = base.split("\n"), mine.split("\n"), theirs.split("\n")

    def edits(new):
        return [(i1, i2, new[j1:j2]) for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, b, new, autojunk=False).get_opcodes()
                if tag != "equal"]

    em, et = edits(m), edits(t)

    def clash(a, c) -> bool:
        (a1, a2, ra), (c1, c2, rc) = a, c
        if (a1, a2, ra) == (c1, c2, rc):
            return False  # 똑같이 고침
        if a1 == a2 and c1 == c2:
            return a1 == c1  # 같은 자리에 서로 다른 줄을 넣음
        if a1 == a2:
            return c1 < a1 < c2  # 넣은 자리가 상대가 고친 범위 안
        if c1 == c2:
            return a1 < c1 < a2
        return max(a1, c1) < min(a2, c2)  # 고친 범위가 겹침

    if any(clash(a, c) for a in em for c in et):
        return None
    out, i, seen = [], 0, set()
    for i1, i2, rep in sorted(em + et, key=lambda e: (e[0], e[1])):
        key = (i1, i2, tuple(rep))
        if key in seen:  # 같은 고침을 둘 다 했으면 한 번만
            continue
        seen.add(key)
        out += b[i:i1] + rep
        i = max(i, i2)
    out += b[i:]
    return "\n".join(out)


class Guides:
    def __init__(self, root: Path):
        self.root = Path(root)
        self.base_dir = self.root / ".index" / "defaults_base"
        self.conflicts: list[str] = []

    def files(self) -> list[str]:
        return sorted(p.relative_to(DEFAULT_DIR).as_posix() for p in DEFAULT_DIR.rglob("*") if p.is_file())

    def sync(self) -> dict:
        updated, merged, conflicts = [], [], []
        for rel in self.files():
            new = _read(DEFAULT_DIR / rel)
            dest, base_p = self.root / rel, self.base_dir / rel
            if not dest.exists():
                _write(dest, new)
                _write(base_p, new)
                continue
            cur = _read(dest)
            base = _read(base_p) if base_p.exists() else None
            if cur == new:
                if base != new:
                    _write(base_p, new)
                continue
            if base is None:
                # 처음: 고친 줄 없이 빠진 줄만 있으면 새 안내로
                if {ln for ln in cur.split("\n") if ln.strip()} <= set(new.split("\n")):
                    _write(dest, new)
                    _write(base_p, new)
                    updated.append(rel)
                else:
                    conflicts.append(rel)
                continue
            if base == new:  # 앱 안내는 그대로, 사용자만 고침 → 둘 것
                continue
            if cur == base:
                _write(dest, new)
                updated.append(rel)
            else:
                m = merge3(base, cur, new)
                if m is None:
                    conflicts.append(rel)
                    continue
                _write(dest, m)
                merged.append(rel)
            _write(base_p, new)
        self.conflicts = conflicts
        return {"updated": updated, "merged": merged, "conflicts": conflicts}

    def _check(self, rel: str) -> str:
        if rel not in self.files():
            raise ValueError("앱 안내 파일이 아닙니다")
        return rel

    def detail(self, rel: str) -> dict:
        rel = self._check(rel)
        cur = _read(self.root / rel) if (self.root / rel).exists() else ""
        new = _read(DEFAULT_DIR / rel)
        diff = list(difflib.unified_diff(cur.split("\n"), new.split("\n"), "지금 파일", "앱 안내", lineterm="", n=1))
        return {"rel": rel, "diff": diff[2:]}

    def apply_default(self, rel: str) -> dict:
        """앱 안내로 바꾸기 (지금 파일은 .trash/files/안내/ 에 보관)"""
        rel = self._check(rel)
        dest = self.root / rel
        backup = ""
        if dest.exists():
            b = self.root / ".trash" / "files" / "안내" / f"{dt.datetime.now().strftime('%Y%m%d%H%M%S')}_{rel.replace('/', '_')}"
            _write(b, _read(dest))
            backup = b.relative_to(self.root).as_posix()
        new = _read(DEFAULT_DIR / rel)
        _write(dest, new)
        _write(self.base_dir / rel, new)
        self.conflicts = [x for x in self.conflicts if x != rel]
        return {"rel": rel, "backup": backup}

    def keep_mine(self, rel: str) -> dict:
        """내 것 그대로 두기: 이번 앱 안내는 넘어간다 (앱 안내가 다시 바뀌면 그때 다시 합친다)"""
        rel = self._check(rel)
        _write(self.base_dir / rel, _read(DEFAULT_DIR / rel))
        self.conflicts = [x for x in self.conflicts if x != rel]
        return {"rel": rel}
