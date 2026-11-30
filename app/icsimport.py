"""일정 파일(.ics, 회의 초대 등)을 기록으로: 그날 일지 `## 메모` 에 한 줄 + 구글 캘린더 '새 일정' 링크.

- 해석은 gcal.parse_ics 를 쓴다 (종일·시간·TZID·UTC·반복 규칙).
- 시각은 이 PC 시간대로 바꿔 적는다.
- 구글 캘린더 링크는 calendar.google.com 의 일정 만들기 화면 주소 (로그인·설정 없이 사람이 [저장]만 누름).
"""
from __future__ import annotations

import datetime as dt
import re
from urllib.parse import urlencode

from . import gcal as G

DESC_MAX = 1500
FREQ_KO = {"DAILY": "매일", "WEEKLY": "매주", "MONTHLY": "매월", "YEARLY": "매년"}


class IcsError(Exception):
    pass


def _local(x):
    if isinstance(x, dt.datetime):
        return x.astimezone().replace(tzinfo=None)
    return x


def _rrule_text(rule: dict) -> str:
    return ";".join(f"{k}={v}" for k, v in rule.items())


def events(text: str) -> list[dict]:
    """화면·저장에 쓸 모양으로. 취소된 일정과 반복 중 한 번만 바꾼 일정(RECURRENCE-ID)은 뺀다."""
    if "BEGIN:VCALENDAR" not in text[:4000].upper() and "BEGIN:VEVENT" not in text.upper():
        raise IcsError("일정 파일(.ics) 형식이 아닙니다")
    out = []
    for e in G.parse_ics(text):
        if e.get("status") == "CANCELLED" or e.get("recurrence_id"):
            continue
        start, allday = e["start"], e.get("allday", False)
        end = e.get("end") or (start + e["duration"] if e.get("duration") else None)
        s, en = _local(start), _local(end) if end else None
        if allday:
            last = (en - dt.timedelta(days=1)) if isinstance(en, dt.date) and en > s else s  # 종일 일정의 끝은 다음 날로 적힘
            item = {"date": s.isoformat(), "end_date": last.isoformat(), "start": "", "end": ""}
        else:
            item = {"date": s.date().isoformat(), "start": s.strftime("%H:%M"),
                    "end_date": en.date().isoformat() if en else s.date().isoformat(), "end": en.strftime("%H:%M") if en else ""}
        item |= {"allday": allday, "title": (e.get("title") or "(제목 없음)").strip(), "location": (e.get("location") or "").strip(),
                 "description": (e.get("description") or "").strip()[:DESC_MAX], "rrule": _rrule_text(e["rrule"]) if e.get("rrule") else "",
                 "uid": e.get("uid", "")}
        item["repeat"] = FREQ_KO.get(e.get("rrule", {}).get("FREQ", ""), "반복") if item["rrule"] else ""
        item["google_url"] = google_url(item, start, end)
        out.append(item)
    if not out:
        raise IcsError("파일에 옮길 일정이 없습니다")
    out.sort(key=lambda x: (x["date"], x["start"]))
    return out


def google_url(item: dict, start, end) -> str:
    """구글 캘린더 '새 일정' 화면 주소. 시간 일정은 UTC(…Z), 종일은 날짜(끝은 다음 날)."""
    if item["allday"]:
        e = (end if isinstance(end, dt.date) and end > start else start + dt.timedelta(days=1))
        dates = f"{start:%Y%m%d}/{e:%Y%m%d}"
    else:
        s = start.astimezone(dt.timezone.utc)
        e = (end or start + dt.timedelta(hours=1)).astimezone(dt.timezone.utc)
        dates = f"{s:%Y%m%dT%H%M%SZ}/{e:%Y%m%dT%H%M%SZ}"
    q = {"action": "TEMPLATE", "text": item["title"], "dates": dates}
    if item["location"]:
        q["location"] = item["location"]
    if item["description"]:
        q["details"] = item["description"][:1000]
    if item["rrule"]:
        q["recur"] = "RRULE:" + item["rrule"]
    return "https://calendar.google.com/calendar/render?" + urlencode(q)


def _one_line(t: str) -> str:
    return re.sub(r"\s+", " ", t).strip()


def _link_text(t: str) -> str:
    return _one_line(t).replace("[", "(").replace("]", ")") or "(제목 없음)"


def event_key(item: dict) -> str:
    """같은 일정인지 볼 때 쓰는 줄 앞부분: `- 14:00~15:00 [일정] 제목` (장소·출처 링크는 달라도 같은 일정)"""
    when = "종일" if item["allday"] else item["start"] + (f"~{item['end']}" if item["end"] and item["end"] != item["start"] else "")
    if item["end_date"] != item["date"]:
        when += f" (~{item['end_date'][5:].replace('-', '/')})"
    return f"- {when} [일정] {_one_line(item['title'])}"


def prep_key(item: dict) -> str:
    return f"- [ ] {_one_line(item['title'])} 준비"


def daily_line(item: dict, link: str = "", source: tuple[str, str] | None = None) -> str:
    """일지 `## 메모` 한 줄: `- 14:00~15:00 [일정] A사 회의 (3층 회의실) · 매주 반복 · 출처 [노트](…)`.
    source=(노트 제목, 링크): 노트에 있던 .ics 면 그 노트를, 아니면(inbox) link 로 초대장 파일을 단다."""
    parts = [event_key(item)]
    if item["location"]:
        parts[0] += f" ({_one_line(item['location'])})"
    if item["repeat"]:
        parts.append(f"{item['repeat']} 반복")
    if source:
        parts.append(f"출처 [{_link_text(source[0])}]({source[1]})")
    elif link:
        parts.append(f"[초대장]({link})")
    return " · ".join(parts)


def prep_line(item: dict, source: tuple[str, str] | None = None) -> str:
    """`- [ ] 제목 준비 ([노트](…)) 📅 날짜` — 링크는 마감일 앞에 (Obsidian Tasks 표기: 기호는 끝에)"""
    src = f" ([{_link_text(source[0])}]({source[1]}))" if source else ""
    return f"{prep_key(item)}{src} 📅 {item['date']}"


def same_event(line: str, key: str) -> bool:
    return line == key or line.startswith(key + " (") or line.startswith(key + " ·")
