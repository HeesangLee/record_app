"""md 파일 처리: frontmatter 읽기/쓰기, 파일명 규칙, 링크 추출·치환."""
from __future__ import annotations

import datetime as dt
import html
import re
import unicodedata
from pathlib import Path
from urllib.parse import quote, unquote

import yaml

from . import notememo as NM

FM_RE = re.compile(r"\A---\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)", re.S)
INVALID_CHARS = re.compile(r'[\\/:*?"<>|\x00-\x1f]')
TITLE_MAX = 40
TIME_FMT = "%Y-%m-%dT%H:%M:%S"
# 알려진 키의 기본 순서 (기존 파일·템플릿의 순서가 있으면 그것을 유지)
KEY_ORDER = ["id", "title", "type", "created", "updated", "tags", "status", "summary"]


def now() -> dt.datetime:
    return dt.datetime.now().replace(microsecond=0)


def fmt_time(t: dt.datetime) -> str:
    return t.strftime(TIME_FMT)


def _norm_value(v):
    if isinstance(v, dt.datetime):
        return fmt_time(v)
    if isinstance(v, dt.date):
        return v.isoformat()
    return v


def split_frontmatter(text: str) -> tuple[dict, str]:
    """(meta, body) 반환. frontmatter가 없거나 깨졌으면 meta={}.
    노트 메모 묶음(파일 끝 주석)은 본문에서 떼어 meta[NM.KEY] 에 둔다 (compose 가 다시 붙임)."""
    meta, body = _split_fm(text)
    body, memos = NM.split(body)
    if memos:
        meta[NM.KEY] = memos
    return meta, body


def _split_fm(text: str) -> tuple[dict, str]:
    text = text.lstrip("\ufeff")
    m = FM_RE.match(text)
    if not m:
        return {}, text
    try:
        meta = yaml.safe_load(m.group(1)) or {}
        if not isinstance(meta, dict):
            return {}, text
    except yaml.YAMLError:
        return {}, text
    meta = {str(k): _norm_value(v) for k, v in meta.items()}
    body = text[m.end():]
    return meta, body


def _scalar(v) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return str(v)
    s = str(v)
    # created/updated 형식은 따옴표 없이 기록 (기획서 예시와 동일)
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?", s):
        return s
    out = yaml.safe_dump(s, allow_unicode=True, default_flow_style=True, width=10**6).strip()
    if out.endswith("\n..."):
        out = out[:-4].strip()
    if out.endswith("..."):
        out = out[:-3].strip()
    return out


def _value(v) -> str:
    if isinstance(v, list):
        return "[" + ", ".join(_scalar(x) for x in v) + "]"
    if isinstance(v, dict):
        return yaml.safe_dump(v, allow_unicode=True, default_flow_style=True, width=10**6).strip()
    return _scalar(v)


def dump_frontmatter(meta: dict, order: list[str] | None = None) -> str:
    keys = list(order or [])
    for k in KEY_ORDER:
        if k in meta and k not in keys:
            keys.append(k)
    for k in meta:
        if k not in keys:
            keys.append(k)
    lines = ["---"]
    for k in keys:
        if k not in meta or k == NM.KEY:
            continue
        val = _value(meta[k])
        lines.append(f"{k}: {val}" if val != "" else f"{k}:")
    lines.append("---")
    return "\n".join(lines) + "\n"


def compose(meta: dict, body: str, order: list[str] | None = None) -> str:
    body = body.replace("\r\n", "\n")
    if body and not body.startswith("\n"):
        body = "\n" + body
    if not body.endswith("\n"):
        body += "\n"
    return dump_frontmatter(meta, order) + NM.join(body, meta.get(NM.KEY))


def safe_title(title: str) -> str:
    """파일명용 제목: 금지문자 제거, 공백→_, 최대 40자."""
    t = INVALID_CHARS.sub("", unicodedata.normalize("NFC", title or "")).strip()
    t = re.sub(r"\s+", "_", t)
    t = t.strip(". ")  # Windows: 끝의 점·공백 불가
    t = t[:TITLE_MAX].rstrip("._ ")
    return t or "제목없음"


def make_filename(doc_id: str, title: str) -> str:
    return f"{doc_id}_{safe_title(title)}.md"


ID_RE = re.compile(r"^(\d{8}-\d{4}(?:-\d+)?)(?:_|\.md$)")


def id_from_filename(name: str) -> str | None:
    m = ID_RE.match(name)
    return m.group(1) if m else None


# ---------- md 글 → 보이는 글자 ----------
# 편집기는 본문의 `a_b` `R&D` 를 md 에 `a\_b` `R&amp;D` 처럼 저장할 수 있다 → 찾기·목록에서는 화면에 보이는 글자로 되돌린다
_ESC_RE = re.compile(r"\\([!-/:-@\[-`{-~])")
_ENT_RE = re.compile(r"&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});")
_HID_RE = re.compile("[\uE000-\uE07F]")
_PAIR_RE = re.compile(r"(\*\*|~~|(?<![A-Za-z0-9_=])==)(?=[^\s=])([^\n]+?)(?<=\S)\1")
_CODE_RE = re.compile(r"^[ \t]*(```|~~~).*?(?:^[ \t]*\1[^\n]*$|\Z)|(?<!`)(`+)(?!`)[^\n]+?(?<!`)\2(?!`)", re.M | re.S)


# 각주: 본문 `문장[^1]` · 줄 앞 `[^1]: 내용`
FOOTNOTE_REF_RE = re.compile(r"\[\^([^\[\]\s]+)\](?!\()")
FOOTNOTE_DEF_RE = re.compile(r"^ {0,3}\[\^([^\[\]\s]+)\]:[ \t]*(.*)$")


def split_footnotes(body: str) -> tuple[str, dict[str, str]]:
    """본문에서 각주 내용 줄을 떼어 낸다 → (나머지 본문, {이름: 내용}). 코드 블록 안은 보지 않는다."""
    out, notes = [], {}
    fence = cur = None
    for ln in body.split("\n"):
        fm = FENCE_RE.match(ln)
        if fm:
            fence = None if fence == fm.group(1) else fence or fm.group(1)
            cur = None
        elif not fence:
            m = FOOTNOTE_DEF_RE.match(ln)
            if m and m.group(1) not in notes:
                cur = m.group(1)
                notes[cur] = m.group(2).rstrip()
                continue
            if m or not ln.strip():
                cur = None
            elif cur:  # 이어지는 줄
                notes[cur] += "\n" + ln.strip()
                continue
        out.append(ln)
    return "\n".join(out), notes


def _hide_escapes(t: str) -> str:
    """`\\_` 처럼 글자로 쓴 기호를 잠시 다른 글자로 바꿔 꾸밈 기호와 헷갈리지 않게 한다 (_show_escapes 로 되돌림)."""
    return _ESC_RE.sub(lambda m: chr(0xE000 + ord(m.group(1))), t)


def _show_escapes(t: str) -> str:
    t = _ENT_RE.sub(lambda m: html.unescape(m.group(0)), t).replace("\xa0", " ")
    return _HID_RE.sub(lambda m: chr(ord(m.group(0)) - 0xE000), t)


def search_text(body: str) -> str:
    """찾기용 본문: 이스케이프·글자 표기(&amp;)를 풀고 굵게·취소선·형광펜 기호를 뺀다. 코드는 그대로."""
    def conv(t):
        t = re.sub(r"(?m)(?<!^)" + FOOTNOTE_REF_RE.pattern, "", _hide_escapes(t))  # 문장[^1]은 → 문장은
        for _ in range(2):  # ==**겹친 꾸밈**==
            t = _PAIR_RE.sub(r"\2", t)
        return _show_escapes(t)

    out, last = [], 0
    body = NM.strip_anchors(body)
    for m in _CODE_RE.finditer(body or ""):
        # 코드 앞의 역슬래시(\`)는 코드가 아니다
        if m.group(2) and m.start() and body[m.start() - 1] == "\\":
            continue
        out += [conv(body[last:m.start()]), m.group(0)]
        last = m.end()
    out.append(conv((body or "")[last:]))
    return "".join(out)


def first_sentence(body: str, limit: int = 100) -> str:
    """요약 대체용 본문 첫 문장 (md 문법 제거)."""
    text = re.sub(r"```.*?```", " ", split_footnotes(body)[0], flags=re.S)
    out = []
    for line in text.splitlines():
        line = line.strip()
        if not line or re.fullmatch(r"[-*_]{3,}", line) or line.startswith("|"):
            continue
        line = re.sub(r"^#{1,6}\s+", "", line)
        line = re.sub(r"^([-*+]|\d+\.)\s+(\[[ xX]\]\s+)?", "", line)
        line = re.sub(r"^>\s?", "", line)
        line = re.sub(r"!\[([^\]]*)\]\([^)]*\)", lambda m: split_image_alt(m.group(1))[0], line)
        line = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", line)
        line = re.sub(r"</?[a-zA-Z][^>]*>", "", _PAIR_RE.sub(r"\2", FOOTNOTE_REF_RE.sub("", _hide_escapes(line))))
        line = re.sub(r"[*`~]+|(?<!\w)_+|_+(?!\w)", "", line)
        line = _show_escapes(line).strip()
        if line:
            out.append(line)
        if sum(len(x) for x in out) >= limit:
            break
    s = " ".join(out)
    m = re.search(r"^(.+?[.!?。])(\s|$)", s)
    if m and len(m.group(1)) >= 10:
        s = m.group(1)
    return s[:limit] + ("…" if len(s) > limit else "")


# ---------- 링크 ----------
# [text](target) 와 ![alt](target). target 은 <...> 또는 공백 없는 문자열 (+ 선택적 "title")
LINK_RE = re.compile(r'(!?)\[((?:[^\[\]\\]|\\.)*)\]\((<[^>]*>|[^)\s]*)((?:\s+"[^"]*")?)\)')

# 그림의 보이는 폭(px): `![설명|400](…)` (Obsidian 표기, 표 안에서는 `\|400`). web/src/imgsize.js 와 같은 규칙
IMG_SIZE_RE = re.compile(r"\\?\|([1-9]\d{1,3})(?:x([1-9]\d{0,3}))?$")


def split_image_alt(alt: str) -> tuple[str, int | None]:
    """'설명|400' → ('설명', 400). 폭이 없으면 (설명, None)"""
    m = IMG_SIZE_RE.search(alt or "")
    return (alt[:m.start()], int(m.group(1))) if m else (alt or "", None)


def link_target_path(target: str) -> str:
    t = target[1:-1] if target.startswith("<") and target.endswith(">") else target
    t = t.split("#", 1)[0]
    return unquote(t)


def is_local_md(target: str) -> bool:
    t = link_target_path(target)
    return bool(t) and not re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", t) and t.lower().endswith(".md")


def iter_links(body: str):
    """(is_image, text, target_raw, decoded_path, match) 반복."""
    for m in LINK_RE.finditer(body):
        yield m.group(1) == "!", m.group(2), m.group(3), link_target_path(m.group(3)), m


ASCII_WS = " \t\r\n"  # 경로 앞뒤는 이것만 지운다 (str.strip() 은 이름 끝의 전각 공백 U+3000 까지 지움)


def encode_target_keep_korean(rel: str) -> str:
    """md 링크용 경로 인코딩: 공백·괄호 등은 %XX, 한글 등 비ASCII는 그대로."""
    rel = rel.replace("\\", "/")
    out = []
    for ch in rel:
        if ch.isalnum() or ch in "/#:._-~" or (ord(ch) > 0x7F and not ch.isspace() and ch not in "\u200b\u2060\ufeff"):
            out.append(ch)
        else:
            out.append(quote(ch))
    return "".join(out)


def rel_link(from_dir: Path, to_path: Path) -> str:
    import os
    rel = os.path.relpath(to_path, from_dir).replace("\\", "/")
    return encode_target_keep_korean(rel).replace("#", "%23")  # 파일 이름의 # 은 문서 안 위치가 아님


def file_url(path: str) -> str:
    """D:\\a b\\c.txt → file:///D:/a%20b/c.txt (한글 유지)."""
    p = unicodedata.normalize("NFC", path.strip(ASCII_WS).strip('"')).replace("\\", "/")
    if p.startswith("//"):  # UNC
        return "file:" + encode_target_keep_korean(p)
    if p.startswith("/"):  # 맥·리눅스 절대경로 → file:///Users/...
        return "file://" + encode_target_keep_korean(p)
    return "file:///" + encode_target_keep_korean(p)


# ---------- 사람 언급 @이름 ----------
# 앞이 글자·@·. 이 아닌 곳의 `@이름` (메일 주소 a@b.com 은 앞이 글자라 제외). 이름은 한글·영문·숫자·_·.·- 30자까지
MENTION_RE = re.compile(r"(?<![\w@./])@([0-9A-Za-z\uac00-\ud7a3_][0-9A-Za-z\uac00-\ud7a3_.\-]{0,29})")
_INLINE_CODE_RE = re.compile(r"`[^`\n]*`")


def iter_mention_lines(body: str):
    """코드 블록·인라인 코드를 뺀 줄마다 (줄 번호, 줄, [이름…])"""
    fence = None
    for i, ln in enumerate(body.split("\n")):
        fm = FENCE_RE.match(ln)
        if fm:
            fence = None if fence == fm.group(1) else (fence or fm.group(1))
            continue
        if fence or "@" not in ln:
            continue
        names = [m.group(1).rstrip(".-") for m in MENTION_RE.finditer(_INLINE_CODE_RE.sub("", ln))]
        names = [n for n in names if n]
        if names:
            yield i, NM.strip_anchors(ln), names


def mentions(body: str) -> list[str]:
    out: list[str] = []
    for _, _, names in iter_mention_lines(body):
        for n in names:
            if n not in out:
                out.append(n)
    return out


# ---------- 체크박스 (할 일 모아보기) ----------
TASK_RE = re.compile(r"^(\s*)((?:[-*+]|\d+[.)])\s+)\[( |x|X)\](?=\s|$)[ \t]*(.*)$")
FENCE_RE = re.compile(r"^\s*(```|~~~)")
HEADING_RE = re.compile(r"^#{1,6}\s+(.*?)\s*#*\s*$")
# 할 일 마감일: 체크박스 글 뒤의 `📅 2026-12-03` (Obsidian Tasks 와 같은 표기)
DUE_RE = re.compile(r"[ \t]*\U0001F4C5\uFE0F?[ \t]*(\d{4}-\d{2}-\d{2})")
# 할 일 완료일: 체크하면 붙는 `✅ 2026-11-28` (Obsidian Tasks 와 같은 표기)
DONE_RE = re.compile(r"[ \t]*\u2705\uFE0F?[ \t]*(\d{4}-\d{2}-\d{2})")
# 우선순위 (Obsidian Tasks 표기): 🔺 매우 높음 · ⏫ 높음 · 🔼 보통 · 🔽 낮음 · ⏬ 매우 낮음. 없으면 '보통'과 '낮음' 사이
PRIORITY_MARKS = {"\U0001F53A": 5, "\u23EB": 4, "\U0001F53C": 3, "\U0001F53D": 1, "\u23EC": 0}
PRIORITY_NONE = 2
PRIORITY_LABEL = {5: "매우 높음", 4: "높음", 3: "보통", 2: "", 1: "낮음", 0: "매우 낮음"}
PRIO_RE = re.compile(r"[ \t]*(\U0001F53A|\u23EB|\U0001F53C|\U0001F53D|\u23EC)\uFE0F?")
# 반복 (Obsidian Tasks 표기): `🔁 every week` · `every 2 weeks` · `every day` · `every weekday` · `every month` · `every year`
REPEAT_RE = re.compile(r"[ \t]*\U0001F501\uFE0F?[ \t]*(every[^\U0001F4C5\u2705\U0001F53A\u23EB\U0001F53C\U0001F53D\u23EC\U0001F501\u231B\n]*)")
# \uAE30\uB2E4\uB9AC\uB294 \uC77C(\uD68C\uC2E0 \uB300\uAE30): `\u231B 2026-12-01` = \uADF8\uB0A0\uBD80\uD130 \uB0A8(\uBCF4\uD1B5 \uAE00 \uC548\uC758 @\uC774\uB984)\uC744 \uAE30\uB2E4\uB9AC\uB294 \uC911. \uC624\uB298 \uBCF4\uAE30\u00B7\uC0AC\uB78C \uBAA8\uC544\uBCF4\uAE30\uC5D0 'N\uC77C\uC9F8'
WAIT_RE = re.compile(r"[ \t]*\u231B\uFE0F?[ \t]*(\d{4}-\d{2}-\d{2})")


def plain_inline(text: str) -> str:
    """목록에 보여 줄 글자만: 링크·그림·굵게·코드 표시를 걷어 낸다."""
    t = LINK_RE.sub(lambda m: split_image_alt(m.group(2))[0] if m.group(1) else m.group(2), text)
    t = FOOTNOTE_REF_RE.sub("", _hide_escapes(t))
    t = re.sub(r"</?[a-zA-Z][^>]*>|<!--.*?-->", "", t)
    t = _PAIR_RE.sub(r"\2", t)
    t = re.sub(r"(\*\*|__|~~|`)", "", t)
    t = re.sub(r"(?<![\w*])\*(?!\s)([^*]+)(?<!\s)\*(?!\w)", r"\1", t)
    return _show_escapes(t).strip()


def iter_tasks(body: str):
    """본문의 체크박스 항목. 코드 블록 안은 건너뛴다.
    {line(본문 기준 0부터), indent, checked, text(원문), plain, section(바로 위 제목)}"""
    fence = None
    section = ""
    for i, ln in enumerate(body.split("\n")):
        fm = FENCE_RE.match(ln)
        if fm:
            mark = fm.group(1)
            if fence is None:
                fence = mark
            elif fence == mark:
                fence = None
            continue
        if fence:
            continue
        hm = HEADING_RE.match(ln)
        if hm:
            section = plain_inline(hm.group(1))
            continue
        m = TASK_RE.match(ln)
        if m:
            text = m.group(4)
            f = task_fields(text)
            yield {"line": i, "indent": len(m.group(1).expandtabs(4)), "checked": m.group(3) != " ",
                   "text": text, "plain": plain_inline(f["base"]), "section": section,
                   "due": f["due"], "done": f["done"], "priority": f["priority"], "repeat": f["repeat"], "wait": f["wait"]}


# 결정·질문 상자 (콜아웃): `> [!decision] 2026-12-01 제목` · `> [!question]` · 답을 받으면 `> [!answered]`. 한글 `[!결정]`·`[!질문]`도 받음
CALLOUT_HEAD_RE = re.compile(r"^>[ \t]?\[!([A-Za-z가-힣]+)\][-+]?[ \t]*(.*)$")
CALLOUT_ALIASES = {"결정": "decision", "질문": "question", "답함": "answered", "답받음": "answered"}
DECISION_KINDS = ("decision", "question", "answered")


def iter_callouts(body: str):
    """본문의 맨 바깥 콜아웃 상자. 코드 블록 안은 건너뛴다.
    {line(본문 기준 0부터), kind(소문자, 한글 별칭은 영어로), title, text(상자 안 글, 줄바꿈 유지), section(바로 위 제목)}"""
    fence = None
    section = ""
    lines = body.split("\n")
    i = 0
    while i < len(lines):
        ln = lines[i]
        fm = FENCE_RE.match(ln)
        if fm:
            mark = fm.group(1)
            fence = mark if fence is None else (None if fence == mark else fence)
            i += 1
            continue
        if fence:
            i += 1
            continue
        hm = HEADING_RE.match(ln)
        if hm:
            section = plain_inline(hm.group(1))
            i += 1
            continue
        cm = CALLOUT_HEAD_RE.match(ln)
        if not cm:
            i += 1
            continue
        kind = cm.group(1)
        kind = CALLOUT_ALIASES.get(kind, kind.lower())
        start = i
        inner = []
        i += 1
        while i < len(lines) and lines[i].startswith(">"):
            inner.append(re.sub(r"^>[ \t]?", "", lines[i]))
            i += 1
        yield {"line": start, "kind": kind, "title": NM.strip_anchors(cm.group(2)).strip(), "text": NM.strip_anchors("\n".join(inner)).strip(), "section": section}


def task_fields(text: str) -> dict:
    """할 일 글 → {base(표시 기호를 뺀 글), priority(0~5, 없으면 2), prio_mark, repeat('every week' 등), wait, due, done}"""
    dm, cm, pm, rm, wm = DUE_RE.search(text), DONE_RE.search(text), PRIO_RE.search(text), REPEAT_RE.search(text), WAIT_RE.search(text)
    base = text
    for rx in (REPEAT_RE, WAIT_RE, DUE_RE, DONE_RE, PRIO_RE):
        base = rx.sub("", base)
    return {"base": base.strip(), "due": dm.group(1) if dm else "", "done": cm.group(1) if cm else "",
            "prio_mark": pm.group(1) if pm else "", "priority": PRIORITY_MARKS.get(pm.group(1), PRIORITY_NONE) if pm else PRIORITY_NONE,
            "repeat": rm.group(1).strip() if rm else "", "wait": wm.group(1) if wm else ""}


def compose_task_text(base: str, prio_mark: str = "", repeat: str = "", due: str = "", done: str = "", wait: str = "") -> str:
    """표시 기호를 Obsidian Tasks 순서로 다시 붙인다: 글 ⏫ 🔁 every week ⌛ 날짜 📅 날짜 ✅ 날짜"""
    parts = [base.strip()] if base.strip() else []
    if prio_mark:
        parts.append(prio_mark)
    if repeat:
        parts.append(f"\U0001F501 {repeat}")
    if wait:
        parts.append(f"⌛ {wait}")
    if due:
        parts.append(f"\U0001F4C5 {due}")
    if done:
        parts.append(f"\u2705 {done}")
    return " ".join(parts)


def _rebuild(line: str, **changes) -> str:
    m = TASK_RE.match(line)
    if not m:
        raise ValueError("체크박스 줄이 아닙니다")
    f = task_fields(m.group(4))
    f.update(changes)
    text = compose_task_text(f["base"], f["prio_mark"], f["repeat"], f["due"], f["done"], f["wait"])
    head = line[:m.start(4)]
    return head + text if text else head.rstrip() + " "


def set_task_priority(line: str, mark: str) -> str:
    """우선순위 기호를 바꾼다 ('' 이면 지움)."""
    if mark and mark not in PRIORITY_MARKS:
        raise ValueError("알 수 없는 우선순위")
    return _rebuild(line, prio_mark=mark)


REPEAT_RULE_RE = re.compile(r"^every (?:(\d+) )?(day|days|week|weeks|month|months|year|years|weekday)$")


def set_task_wait(line: str, since: str) -> str:
    """기다리는 일 표시 `⌛ 날짜`를 붙이거나 바꾸거나('' 이면) 지운다."""
    if since and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", since):
        raise ValueError("날짜는 YYYY-MM-DD 꼴이어야 합니다")
    return _rebuild(line, wait=since)


def set_task_repeat(line: str, rule: str) -> str:
    """반복 규칙을 바꾼다 ('' 이면 지움)."""
    rule = (rule or "").strip()
    if rule and not REPEAT_RULE_RE.match(rule):
        raise ValueError("반복 규칙은 every day · every 2 weeks · every month · every weekday 같은 꼴이어야 합니다")
    return _rebuild(line, repeat=rule)


def next_repeat_date(rule: str, base: str) -> str:
    """반복 규칙에서 다음 마감일. base(YYYY-MM-DD)는 이번 마감일(없으면 끝낸 날). 모르는 규칙이면 ''."""
    import calendar
    import datetime as _dt
    m = REPEAT_RULE_RE.match((rule or "").strip())
    if not m:
        return ""
    n = int(m.group(1) or 1)
    unit = m.group(2).rstrip("s") if m.group(2) != "days" else "day"
    d = _dt.date.fromisoformat(base)
    if unit == "day":
        x = d + _dt.timedelta(days=n)
    elif unit == "week":
        x = d + _dt.timedelta(weeks=n)
    elif unit == "weekday":
        x = d + _dt.timedelta(days=1)
        while x.weekday() >= 5:
            x += _dt.timedelta(days=1)
    elif unit in ("month", "year"):
        months = n if unit == "month" else 12 * n
        y, mo = divmod(d.month - 1 + months, 12)
        y, mo = d.year + y, mo + 1
        x = _dt.date(y, mo, min(d.day, calendar.monthrange(y, mo)[1]))
    else:
        return ""
    return x.isoformat()


def next_repeat_line(line: str, today: str) -> str | None:
    """반복 할 일을 끝냈을 때 그 아래에 넣을 다음 회차 줄 (체크 안 함, 완료일 없음, 다음 마감일). 반복이 아니면 None."""
    m = TASK_RE.match(line)
    if not m:
        return None
    f = task_fields(m.group(4))
    if not f["repeat"]:
        return None
    nxt = next_repeat_date(f["repeat"], f["due"] or f["done"] or today)
    if not nxt:
        return None
    text = compose_task_text(f["base"], f["prio_mark"], f["repeat"], nxt, "")
    head = line[:m.start(3)] + " " + line[m.start(3) + 1:m.start(4)]
    return head + text


def set_task_due(line: str, due: str) -> str:
    """체크박스 줄의 마감일을 바꾼다 (due 가 비면 지움). 기호 순서: 글 ⏫ 🔁 📅 ✅"""
    return _rebuild(line, due=due)


def set_task_checked(line: str, checked: bool, done_date: str = "") -> str:
    """체크박스를 켜거나 끈다. 켤 때 done_date 가 있으면 줄 끝에 `✅ 날짜`를 붙이고(있던 완료일은 바꿈),
    끌 때는 완료일을 지운다."""
    m = TASK_RE.match(line)
    if not m:
        raise ValueError("체크박스 줄이 아닙니다")
    s = m.start(3)
    head = line[:s] + ("x" if checked else " ") + line[s + 1:m.start(4)]
    text = m.group(4)
    if checked and done_date:
        text = DONE_RE.sub("", text).rstrip()
        text = f"{text} \u2705 {done_date}" if text else f"\u2705 {done_date}"
    elif not checked and DONE_RE.search(text):
        text = DONE_RE.sub("", text).rstrip()
    else:
        return line[:s] + ("x" if checked else " ") + line[s + 1:]
    return head + text if text else head.rstrip() + " "
