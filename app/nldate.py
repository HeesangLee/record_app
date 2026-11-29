"""빠른 메모 할 일의 '말로 쓴 날짜' → 마감일.

`[] 견적 회신 금요일` → ("견적 회신", 2026-12-04). 할 일 글의 **맨 끝**에 있는 날짜 표현만 읽는다
('금요일 회의 자료 준비'처럼 글 중간의 날짜 말은 내용일 수 있어서 건드리지 않음). 끝에 '까지'가 붙어도 된다.

알아듣는 말
- 오늘 · 내일 · 모레 · 글피
- N일 후/뒤 · N주 후/뒤 (예: 3일 후, 2주 뒤)
- 요일: 금요일 · 금욜 (오늘 포함 다가오는 그 요일), 이번주 금(요일), 다음주 월(요일), 다다음주 수(요일)
- 이번주·주말(이번 주 토요일), 다음주(다음 주 월요일)
- 월말 · 이번달 말 · 다음달 말, 다음달 N일
- 날짜: 12/5 · 12.5 · 12월 5일 · 2027-01-10 · 2027.1.10 (연도 없이 쓴 날이 지났으면 내년)
"""
from __future__ import annotations

import calendar
import datetime as dt
import re

WD = "월화수목금토일"
_WEEK = {"이번주": 0, "이번 주": 0, "금주": 0, "다음주": 1, "다음 주": 1, "담주": 1, "다다음주": 2, "다다음 주": 2}
_REL = {"오늘": 0, "내일": 1, "낼": 1, "모레": 2, "글피": 3}

# 끝에 붙는 '까지', 마침표·쉼표
_TAIL = r"\s*(?:까지)?\s*[.,!]?\s*$"


def _end_of_month(y: int, m: int) -> dt.date:
    return dt.date(y, m, calendar.monthrange(y, m)[1])


def _add_month(d: dt.date, n: int) -> tuple[int, int]:
    y, m = divmod(d.month - 1 + n, 12)
    return d.year + y, m + 1


def _md(today: dt.date, m: int, d: int, y: int | None = None) -> dt.date | None:
    try:
        x = dt.date(y or today.year, m, d)
    except ValueError:
        return None
    if y is None and x < today:  # 연도 없이 쓴 날이 지났으면 내년
        try:
            x = dt.date(today.year + 1, m, d)
        except ValueError:
            return None
    return x


def _not_past(x: dt.date, today: dt.date, push: int) -> dt.date:
    """'이번주 금'을 토·일요일에 쓰면 이미 지난 날이 된다 → push 일 뒤(7: 다음 그 요일), push 0 이면 오늘로."""
    if x >= today:
        return x
    return x + dt.timedelta(days=push) if push else today


def _rules(today: dt.date):
    week_mon = today - dt.timedelta(days=today.weekday())
    wds = "|".join(WD)
    week_words = "|".join(sorted((re.escape(k) for k in _WEEK), key=len, reverse=True))
    return [
        # 2027-01-10 · 2027.1.10 · 2027/1/10
        (rf"(\d{{4}})[-./](\d{{1,2}})[-./](\d{{1,2}})", lambda m: _md(today, int(m[2]), int(m[3]), int(m[1]))),
        # 12월 5일
        (r"(\d{1,2})\s*월\s*(\d{1,2})\s*일", lambda m: _md(today, int(m[1]), int(m[2]))),
        # 12/5 · 12.5 (앞이 숫자·점이 아니어야 버전 번호 등과 덜 헷갈림)
        (r"(?<![\d./])(\d{1,2})[/.](\d{1,2})", lambda m: _md(today, int(m[1]), int(m[2]))),
        # 3일 후 · 2주 뒤
        (r"(\d{1,3})\s*일\s*(?:후|뒤)", lambda m: today + dt.timedelta(days=int(m[1]))),
        (r"(\d{1,2})\s*주\s*(?:후|뒤)", lambda m: today + dt.timedelta(weeks=int(m[1]))),
        # 다음주 월요일 · 이번주 금 · 다다음주 수욜
        (rf"({week_words})\s*({wds})(?:요일|욜)?", lambda m: _not_past(week_mon + dt.timedelta(weeks=_WEEK[m[1]], days=WD.index(m[2])), today, 7)),
        # 금요일 · 금욜 (오늘 포함 다가오는 그 요일). 한 글자 '금'만은 다른 뜻이 많아 받지 않음
        (rf"({wds})(?:요일|욜)", lambda m: today + dt.timedelta(days=(WD.index(m[1]) - today.weekday()) % 7)),
        # 주말 · 이번주 주말 → 이번 주 토요일, 다음주 주말 → 다음 주 토요일
        (rf"(?:({week_words})\s*)?주말", lambda m: _not_past(week_mon + dt.timedelta(weeks=_WEEK.get(m[1] or "이번주", 0), days=5), today, 0)),
        # 다음주 · 다다음주 (요일 없이) → 그 주 월요일
        (rf"(다음주|다음 주|담주|다다음주|다다음 주)", lambda m: week_mon + dt.timedelta(weeks=_WEEK[m[1]])),
        # 이번주 (요일 없이) → 이번 주 금요일 (업무 주 끝)
        (r"(이번주|이번 주|금주)", lambda m: _not_past(week_mon + dt.timedelta(days=4), today, 0)),
        # 월말 · 이번달 말 · 다음달 말
        (r"(?:이번\s*달\s*)?월\s*말|이번\s*달\s*말", lambda m: _end_of_month(today.year, today.month)),
        (r"다음\s*달\s*말", lambda m: _end_of_month(*_add_month(today, 1))),
        # 다음달 5일
        (r"다음\s*달\s*(\d{1,2})\s*일", lambda m: _md(today, _add_month(today, 1)[1], int(m[1]), _add_month(today, 1)[0])),
        # 오늘 · 내일 · 모레 · 글피
        (r"(오늘|내일|낼|모레|글피)", lambda m: today + dt.timedelta(days=_REL[m[1]])),
    ]


def parse_due(text: str, today: dt.date | None = None) -> tuple[str, str, str]:
    """→ (날짜 말을 뺀 글, 'YYYY-MM-DD' 또는 '', 알아들은 말). 못 알아들으면 (text, '', '')."""
    today = today or dt.date.today()
    s = (text or "").rstrip()
    if not s or "\U0001F4C5" in s:  # 이미 마감일을 직접 붙였으면 그대로
        return text, "", ""
    for pat, fn in _rules(today):
        m = re.search(rf"(?:^|(?<=\s))(?:{pat}){_TAIL}", s)
        if not m:
            continue
        inner = re.match(pat, m.group(0).strip())
        when = fn(inner) if inner else None
        if not when:
            continue
        rest = s[:m.start()].rstrip(" ,·-–—~")
        if not rest:  # 날짜 말만 있으면 할 일 글이 사라지므로 그대로 둔다
            return text, "", ""
        return rest, when.isoformat(), m.group(0).strip()
    return text, "", ""
