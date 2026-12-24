"""기간 정리의 포함·제외 태그.

- 포함: 하나라도 붙어 있으면 넣음(비우면 전부). 제외: 하나라도 붙어 있으면 뺌. 겹치면 제외가 우선.
- 머리말: period_include · period_exclude (비면 안 씀). 예전 period_tag: X 는 포함 [X], 제외 없음으로 읽는다.
- 일지는 태그가 아니라 줄로 거른다 (통째로 빼면 그날 다른 일까지 사라짐).
  포함은 태그 이름이 나온 줄. 제외는 ① 태그 이름으로 시작하는 낱말이 있는 줄 ② 제외 태그 문서로 가는 링크가 있는 줄
  ③ 그 아래 들여쓴 줄. 일지 자체에 제외 태그가 있으면 통째로 뺀다.
"""
from __future__ import annotations

import re
from typing import Callable

from . import mdfile as M


def clean_tags(v) -> list[str]:
    """목록(또는 쉼표 글) → # 과 빈 것·겹침을 뺀 태그 이름 (순서 유지)"""
    if isinstance(v, str):
        v = v.split(",")
    out = (str(x).strip().lstrip("#").strip() for x in (v or []) if x is not None)
    return list(dict.fromkeys(t for t in out if t))


def rename_tags(tags, old: set[str], new: str) -> list[str]:
    """태그 병합: 목록 안의 옛 이름을 새 이름으로 (겹치면 하나)"""
    return list(dict.fromkeys(new if t in old else t for t in clean_tags(tags)))


class PeriodFilter:
    def __init__(self, include=None, exclude=None):
        self.include, self.exclude = clean_tags(include), clean_tags(exclude)
        self._inc = [t.casefold() for t in self.include]
        # 낱말의 앞에서만: '개인' 은 '개인을'·'#개인' 에 맞고 '법인개인' 에는 안 맞음
        self._exc = re.compile(r"(?<!\w)(?:" + "|".join(map(re.escape, self.exclude)) + ")", re.I) if self.exclude else None

    @classmethod
    def from_meta(cls, meta: dict) -> "PeriodFilter":
        inc = meta.get("period_include")
        if inc in (None, "", []):
            inc = [meta["period_tag"]] if meta.get("period_tag") else []
        return cls(inc, meta.get("period_exclude"))

    @property
    def key(self):
        return frozenset(self.include), frozenset(self.exclude)

    def to_meta(self) -> dict:
        return {k: v for k, v in (("period_include", self.include), ("period_exclude", self.exclude)) if v}

    def label(self) -> str:
        parts = [f"{name}: " + " ".join("#" + t for t in tags) for name, tags in (("포함", self.include), ("제외", self.exclude)) if tags]
        return " · ".join(parts)

    def excluded(self, tags: list[str]) -> bool:
        return bool(set(self.exclude) & set(tags))

    def included(self, tags: list[str]) -> bool:
        return not self.include or bool(set(self.include) & set(tags))

    def doc_ok(self, tags: list[str]) -> bool:
        return self.included(tags) and not self.excluded(tags)

    def line_ok(self, text: str) -> bool:
        """일지 줄이 포함 태그에 맞는가 (포함이 비면 모두)"""
        low = text.casefold()
        return not self._inc or any(t in low for t in self._inc)

    def drop_lines(self, body: str, is_excluded_link: Callable[[str], bool]) -> tuple[str, int]:
        """일지 본문에서 제외할 줄을 빈 줄로 (줄 번호 유지) → (본문, 뺀 줄 수)"""
        if not self._exc:
            return body, 0
        out, n, under = [], 0, None  # under: 뺀 줄의 들여쓰기 — 그보다 깊은 줄은 딸린 줄
        for ln in body.split("\n"):
            if not ln.strip():
                out.append(ln)
                continue
            head = re.match(r"#{1,6}\s", ln) is not None
            depth = len(ln.expandtabs(4)) - len(ln.expandtabs(4).lstrip())
            if not head and under is not None and depth > under:
                out.append("")
                n += 1
                continue
            under = None
            links = list(M.iter_links(ln))
            shown = ln
            for _i, text, _raw, _path, m in links:  # 링크 주소(파일 이름)의 글자는 보지 않음
                shown = shown.replace(m.group(0), f"[{text}]")
            if not head and (self._exc.search(shown) or any(is_excluded_link(path) for _i, _t, raw, path, _m in links if M.is_local_md(raw))):
                under = depth
                out.append("")
                n += 1
                continue
            out.append(ln)
        return "\n".join(out), n
