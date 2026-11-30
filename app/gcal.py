"""구글 캘린더(등 iCal) 일정 읽기 — 달력 보기에 함께 표시 (읽기 전용).

- 구글 캘린더 설정 > 캘린더 통합 > 'iCal 형식의 비공개 주소'를 config.json 의 gcal 목록에 넣는다.
  주소 자체가 열쇠라 로그인은 없다. 주소는 PC별 config.json 에만 두고 화면에는 가려서 보여 준다.
- 외부 라이브러리 없이 필요한 만큼만 해석한다: 종일·시간 일정, TZID·UTC 시각, 반복(RRULE의 DAILY·WEEKLY·
  MONTHLY·YEARLY, INTERVAL·COUNT·UNTIL·BYDAY(서수 포함)·BYMONTHDAY·BYMONTH), EXDATE, 반복 중 한 번만 바꾼
  일정(RECURRENCE-ID), 취소된 일정. 그 밖의 드문 규칙(BYSETPOS 등)은 첫 일정 기준으로 근사한다.
- 받은 내용은 15분 동안 메모리에 보관한다. 받지 못하면 지난번 내용과 오류를 함께 돌려준다.
"""
from __future__ import annotations

import calendar as _cal
import datetime as dt
import re
import ssl
import threading
import time
import urllib.error
import urllib.request

CACHE_SEC = 15 * 60
MAX_OCCURRENCES = 5000
WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]
COLORS = ["#2563EB", "#EA580C", "#16A34A", "#9333EA", "#DB2777", "#0891B2", "#CA8A04", "#64748B"]

_cache: dict[str, tuple[float, list[dict]]] = {}
_lock = threading.Lock()


class GcalError(Exception):
    pass


# ---------- 받기 ----------
def _ssl_context() -> ssl.SSLContext:
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


def fetch(url: str, timeout: int = 15) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "record_app-calendar"})
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_ssl_context()) as r:
            data = r.read()
    except urllib.error.HTTPError as e:
        if e.code in (401, 403, 404):
            raise GcalError("주소로 일정을 읽을 수 없습니다. 비공개 주소가 재설정되었거나 틀렸을 수 있습니다") from e
        raise GcalError(f"캘린더 서버 오류 (HTTP {e.code})") from e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise GcalError(f"캘린더에 연결하지 못했습니다 (인터넷·회사망 차단 확인): {getattr(e, 'reason', e)}") from e
    text = data.decode("utf-8", errors="replace")
    if "BEGIN:VCALENDAR" not in text[:2000]:
        raise GcalError("iCal(.ics) 형식이 아닙니다. 'iCal 형식의 비공개 주소'를 넣었는지 확인하세요")
    return text


def load_events(url: str, force: bool = False) -> tuple[list[dict], str]:
    """(VEVENT 목록, 오류) — 15분 캐시, 실패하면 지난 내용 + 오류."""
    with _lock:
        hit = _cache.get(url)
    if hit and not force and time.time() - hit[0] < CACHE_SEC:
        return hit[1], ""
    try:
        events = parse_ics(fetch(url))
    except GcalError as e:
        return (hit[1] if hit else []), str(e)
    with _lock:
        _cache[url] = (time.time(), events)
    return events, ""


# ---------- 해석 ----------
def _unescape(v: str) -> str:
    return re.sub(r"\\([\\;,nN])", lambda m: "\n" if m.group(1) in "nN" else m.group(1), v)


def _lines(text: str):
    """줄 접기(다음 줄이 공백·탭으로 시작) 풀고 (이름, 속성, 값)."""
    buf = ""
    for raw in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if raw[:1] in (" ", "\t") and buf:
            buf += raw[1:]
            continue
        if buf:
            yield _split(buf)
        buf = raw
    if buf:
        yield _split(buf)


def _split(line: str):
    # 속성 값에 따옴표 안 ':'이 있을 수 있어 따옴표 밖 첫 ':'에서 자른다
    q = False
    for i, ch in enumerate(line):
        if ch == '"':
            q = not q
        elif ch == ":" and not q:
            head, value = line[:i], line[i + 1:]
            break
    else:
        return line.upper(), {}, ""
    parts = head.split(";")
    params = {}
    for p in parts[1:]:
        if "=" in p:
            k, v = p.split("=", 1)
            params[k.upper()] = v.strip('"')
    return parts[0].upper(), params, value


def _tz(name: str):
    try:
        from zoneinfo import ZoneInfo
        return ZoneInfo(name)
    except Exception:  # noqa: BLE001 - Windows 에 tz 데이터가 없으면 이 PC 시간으로 본다
        return None


def parse_time(value: str, params: dict):
    """→ (값, 종일 여부). 종일이면 date, 아니면 tz 가 붙은 datetime(모르면 이 PC 시간대)."""
    value = value.strip()
    if params.get("VALUE") == "DATE" or re.fullmatch(r"\d{8}", value):
        return dt.datetime.strptime(value[:8], "%Y%m%d").date(), True
    utc = value.endswith("Z")
    t = dt.datetime.strptime(value.rstrip("Z")[:15], "%Y%m%dT%H%M%S")
    if utc:
        return t.replace(tzinfo=dt.timezone.utc), False
    tz = _tz(params["TZID"]) if params.get("TZID") else None
    return (t.replace(tzinfo=tz) if tz else t.astimezone()), False


def _duration(v: str) -> dt.timedelta:
    m = re.fullmatch(r"([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?", v.strip())
    if not m:
        return dt.timedelta(0)
    w, d, h, mi, s = (int(x or 0) for x in m.groups()[1:])
    td = dt.timedelta(weeks=w, days=d, hours=h, minutes=mi, seconds=s)
    return -td if m.group(1) == "-" else td


def parse_ics(text: str) -> list[dict]:
    events, cur, depth = [], None, 0
    for name, params, value in _lines(text):
        if name == "BEGIN" and value.upper() == "VEVENT":
            cur, depth = {"exdates": []}, 1
            continue
        if cur is None:
            continue
        if name == "BEGIN":
            depth += 1  # VALARM 등 안쪽 묶음은 건너뜀
            continue
        if name == "END":
            depth -= 1
            if depth == 0:
                if "start" in cur:
                    events.append(cur)
                cur = None
            continue
        if depth != 1:
            continue
        try:
            if name == "DTSTART":
                cur["start"], cur["allday"] = parse_time(value, params)
            elif name == "DTEND":
                cur["end"], _ = parse_time(value, params)
            elif name == "DURATION":
                cur["duration"] = _duration(value)
            elif name == "SUMMARY":
                cur["title"] = _unescape(value)
            elif name == "LOCATION":
                cur["location"] = _unescape(value)
            elif name == "DESCRIPTION":
                cur["description"] = _unescape(value)
            elif name == "UID":
                cur["uid"] = value
            elif name == "RRULE":
                cur["rrule"] = dict(p.split("=", 1) for p in value.split(";") if "=" in p)
            elif name == "EXDATE":
                for v in value.split(","):
                    cur["exdates"].append(parse_time(v, params)[0])
            elif name == "RECURRENCE-ID":
                cur["recurrence_id"], _ = parse_time(value, params)
            elif name == "STATUS":
                cur["status"] = value.upper()
        except ValueError:
            continue
    return events


# ---------- 반복 펼치기 ----------
def _nth_weekdays(year: int, month: int, wd: int, n: int | None) -> list[int]:
    days = [d for d in range(1, _cal.monthrange(year, month)[1] + 1) if dt.date(year, month, d).weekday() == wd]
    if n is None:
        return days
    if n > 0:
        return days[n - 1:n]
    return [days[n]] if n < 0 and len(days) >= -n else []  # -1 = 마지막 그 요일


def _byday(rule: dict) -> list[tuple[int | None, int]]:
    out = []
    for x in filter(None, rule.get("BYDAY", "").split(",")):
        m = re.fullmatch(r"([+-]?\d+)?([A-Z]{2})", x.strip().upper())
        if m and m.group(2) in WEEKDAYS:
            out.append((int(m.group(1)) if m.group(1) else None, WEEKDAYS.index(m.group(2))))
    return out


def _month_days(rule: dict, year: int, month: int, default_day: int) -> list[int]:
    last = _cal.monthrange(year, month)[1]
    days = set()
    byday = _byday(rule)
    for n, wd in byday:
        days.update(_nth_weekdays(year, month, wd, n))
    for x in filter(None, rule.get("BYMONTHDAY", "").split(",")):
        d = int(x)
        d = d if d > 0 else last + 1 + d
        if 1 <= d <= last:
            days.add(d)
    if not byday and not rule.get("BYMONTHDAY") and default_day <= last:
        days.add(default_day)
    return sorted(days)


def _occurrences(start, rule: dict, until_hint):
    """반복 시작 시각들 (시작 시각과 같은 시간대, 순서대로). until_hint 를 넘으면 멈춘다."""
    freq = rule.get("FREQ", "").upper()
    interval = max(1, int(rule.get("INTERVAL", "1") or 1))
    count = int(rule["COUNT"]) if rule.get("COUNT", "").isdigit() else None
    until = None
    if rule.get("UNTIL"):
        try:
            until, _ = parse_time(rule["UNTIL"], {})
        except ValueError:
            until = None
    is_date = not isinstance(start, dt.datetime)

    def at(d: dt.date):
        return d if is_date else start.replace(year=d.year, month=d.month, day=d.day)

    def past_until(x) -> bool:
        if until is None:
            return False
        if is_date or not isinstance(until, dt.datetime):
            return (x if is_date else x.date()) > (until if not isinstance(until, dt.datetime) else until.date())
        return x > until

    n = 0
    d0 = start if is_date else start.date()
    for k in range(MAX_OCCURRENCES):
        if freq == "DAILY":
            cands = [d0 + dt.timedelta(days=k * interval)]
        elif freq == "WEEKLY":
            wk = d0 - dt.timedelta(days=d0.weekday()) + dt.timedelta(weeks=k * interval)
            wds = sorted({wd for _, wd in _byday(rule)} or {d0.weekday()})
            cands = [wk + dt.timedelta(days=w) for w in wds]
        elif freq == "MONTHLY":
            y, m = divmod(d0.month - 1 + k * interval, 12)
            y, m = d0.year + y, m + 1
            cands = [dt.date(y, m, d) for d in _month_days(rule, y, m, d0.day)]
        elif freq == "YEARLY":
            y = d0.year + k * interval
            months = [int(x) for x in filter(None, rule.get("BYMONTH", "").split(","))] or [d0.month]
            cands = [dt.date(y, mm, d) for mm in sorted(months) for d in _month_days(rule, y, mm, d0.day)]
        else:
            yield start
            return
        if freq in ("DAILY", "WEEKLY") and rule.get("BYMONTH"):
            months = {int(x) for x in rule["BYMONTH"].split(",") if x}
            cands = [c for c in cands if c.month in months]
        for c in cands:
            if c < d0:
                continue
            x = at(c)
            if past_until(x):
                return
            n += 1
            if count is not None and n > count:
                return
            yield x
        first = cands[0] if cands else None
        if first is not None and (first if is_date else at(first)) > until_hint:
            return


def _local(x):
    """화면 표시용: 종일이면 date 그대로, 시각이면 이 PC 시간대의 tz 없는 datetime."""
    if not isinstance(x, dt.datetime):
        return x
    return x.astimezone().replace(tzinfo=None) if x.tzinfo else x


def _key(x) -> str:
    x = _local(x)
    return x.isoformat() if isinstance(x, dt.datetime) else x.isoformat()


def expand(events: list[dict], date_from: dt.date, date_to: dt.date) -> list[dict]:
    """기간(양 끝 포함) 안의 일정 목록. {title, start, end, allday, location, date} (date = 시작 날짜, 이 PC 기준)."""
    hint_dt = dt.datetime.combine(date_to + dt.timedelta(days=1), dt.time()).astimezone()
    overrides = {}
    for e in events:
        if e.get("recurrence_id") is not None and e.get("uid"):
            overrides.setdefault(e["uid"], set()).add(_key(e["recurrence_id"]))
    out = []
    for e in events:
        if e.get("status") == "CANCELLED" and e.get("recurrence_id") is None:
            continue
        start = e["start"]
        allday = e.get("allday", False)
        if "end" in e:
            length = e["end"] - start
        elif "duration" in e:
            length = e["duration"]
        else:
            length = dt.timedelta(days=1) if allday else dt.timedelta(0)
        if e.get("rrule") and e.get("recurrence_id") is None:
            hint = date_to + dt.timedelta(days=1) if allday else hint_dt
            starts = _occurrences(start, e["rrule"], hint)
        else:
            if e.get("status") == "CANCELLED":
                continue
            starts = [start]
        ex = {_key(x) for x in e.get("exdates", [])} | (overrides.get(e.get("uid"), set()) if e.get("recurrence_id") is None and e.get("rrule") else set())
        for s in starts:
            if e.get("rrule") and e.get("recurrence_id") is None and _key(s) in ex:
                continue
            ls, le = _local(s), _local(s + length)
            sd = ls if allday else ls.date()
            ed = le if allday else le.date()
            if allday:
                last = ed - dt.timedelta(days=1) if ed > sd else sd
            else:
                last = ed if le.time() != dt.time() or ed == sd else ed - dt.timedelta(days=1)
            if last < date_from or sd > date_to:
                continue
            out.append({"title": e.get("title") or "(제목 없음)", "location": e.get("location", ""), "allday": allday,
                        "start": ls.isoformat(), "end": le.isoformat(), "date": sd.isoformat(), "last": last.isoformat()})
    out.sort(key=lambda x: (x["date"], not x["allday"], x["start"]))
    return out


def mask(url: str) -> str:
    """화면에 보여 줄 때 비밀 부분을 가린다."""
    m = re.match(r"(https?://[^/]+/)(.*)$", url or "")
    if not m:
        return "…"
    tail = m.group(2)
    return m.group(1) + (tail[:6] + "…" + tail[-12:] if len(tail) > 24 else "…")
