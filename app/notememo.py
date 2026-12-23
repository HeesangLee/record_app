"""노트 메모 (Word 의 메모처럼 문장·노트 전체에 다는 메모와 답글).

문장에는 `<span data-memo="m1">고른 문장</span>` 표시만 두고(다른 md 프로그램에서는 보이지 않음),
내용은 md 파일 맨 끝의 주석 하나에 모은다:

    <!-- 노트메모 (앱의 메모 칸에 보이는 내용)
    [m1] 2026-12-23 10:30 (해결 2026-12-27 09:00)
      대상: 고른 문장
        메모 내용
      답글 2026-12-26 09:00
        답글 내용
    [n1] 2026-12-23 11:00
        노트 전체 메모
    -->

md 를 읽는 mdfile.split_frontmatter 가 이 묶음을 떼어 meta[KEY] 에 넣고, compose 가 다시 붙인다
→ 검색·할 일·내보내기·덧붙이기 등은 메모를 본문으로 보지 않고, 고쳐 써도 메모가 남는다.
메모 하나: {id, at, done(해결한 때, 없으면 ''), quote, text, replies: [{at, text}]}. id 는 문장 m1…, 노트 전체 n1…
"""
from __future__ import annotations

import re

KEY = "__note_memos__"
MARK = "<!-- 노트메모"
HEAD = MARK + " (앱의 메모 칸에 보이는 내용)"
_BLOCK_RE = re.compile(r"^" + MARK + r"[^\n]*\n(.*?)-->[ \t]*(?:\n|\Z)", re.S | re.M)
_FENCE_RE = re.compile(r"^\s*(```|~~~)")
_T = r"\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2})?"
_ITEM_RE = re.compile(rf"^\[([mn]\d+)\][ \t]*({_T})?[ \t]*(?:\(해결[ \t]*({_T})?\))?[ \t]*$")
_REPLY_RE = re.compile(rf"^  답글(?:[ \t]+({_T}))?[ \t]*$")
_QUOTE_RE = re.compile(r"^  대상:[ \t]?(.*)$")
_TIME_RE = re.compile(_T)
QUOTE_MAX = 200


def _enc(s: str) -> str:
    return s.replace("--&", "--&amp;").replace("-->", "--&gt;")


def _dec(s: str) -> str:
    return s.replace("--&gt;", "-->").replace("--&amp;", "--&")


def _text(v) -> str:
    s = str(v or "").replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    return "\n".join(ln.rstrip() for ln in s.split("\n")).strip("\n")


def _time(v) -> str:
    m = _TIME_RE.fullmatch(str(v or "").strip())
    return m.group(0).replace("T", " ") if m else ""


def clean(items) -> list[dict]:
    """화면·파일에서 온 메모 목록을 고른다: 빈 메모는 빼고, 같은 id 는 새 번호로"""
    out, used = [], set()
    items = [x for x in items or [] if isinstance(x, dict)]
    taken = {str(x.get("id")) for x in items}
    for x in items:
        replies = [{"at": _time(r.get("at")), "text": _text(r.get("text"))} for r in x.get("replies") or [] if isinstance(r, dict)]
        replies = [r for r in replies if r["text"].strip()]
        text = _text(x.get("text"))
        if not text.strip() and not replies:
            continue
        mid = str(x.get("id") or "")
        if not re.fullmatch(r"[mn]\d+", mid) or mid in used:
            kind, n = ("m" if mid.startswith("m") else "n"), 1
            while f"{kind}{n}" in used or f"{kind}{n}" in taken:
                n += 1
            mid = f"{kind}{n}"
        used.add(mid)
        done = x.get("done")
        out.append({"id": mid, "at": _time(x.get("at")), "done": _time(done) or ("해결" if done else ""),
                    "quote": re.sub(r"\s+", " ", str(x.get("quote") or "")).strip()[:QUOTE_MAX] if mid[0] == "m" else "",
                    "text": text, "replies": replies})
    return out


def _parse_block(inner: str) -> list[dict]:
    items, cur, buf = [], None, None  # buf: 지금 줄을 담는 곳 (메모 또는 답글)
    for ln in inner.split("\n"):
        m = _ITEM_RE.match(ln)
        if m:
            done = "(해결" in ln
            cur = buf = {"id": m.group(1), "at": m.group(2) or "", "done": (m.group(3) or "해결") if done else "", "quote": "", "lines": [], "replies": []}
            items.append(cur)
            continue
        if cur:
            m = _REPLY_RE.match(ln)
            if m:
                buf = {"at": m.group(1) or "", "lines": []}
                cur["replies"].append(buf)
                continue
            m = _QUOTE_RE.match(ln)
            if m and buf is cur and not cur["quote"] and not cur["lines"]:
                cur["quote"] = _dec(m.group(1))
                continue
        elif ln.strip():  # 머리 줄 없이 손으로 적은 글도 버리지 않는다
            cur = buf = {"id": "", "at": "", "done": "", "quote": "", "lines": [], "replies": []}
            items.append(cur)
        if buf is not None:
            buf["lines"].append(_dec(re.sub(r"^ {1,4}", "", ln)))
    for x in items:
        x["text"] = "\n".join(x.pop("lines"))
        for r in x["replies"]:
            r["text"] = "\n".join(r.pop("lines"))
    return items


def _in_code(before: str) -> bool:
    fence = None
    for ln in before.split("\n"):
        m = _FENCE_RE.match(ln)
        if m:
            fence = None if fence == m.group(1) else fence or m.group(1)
    return fence is not None


def split(body: str) -> tuple[str, list[dict]]:
    """본문에서 메모 묶음을 떼어 낸다 → (본문, 메모). 묶음 뒤에 덧붙은 글은 본문으로 남긴다. 코드 블록 안의 것은 보지 않는다"""
    if MARK not in body:
        return body, []
    items, pos = [], 0
    while m := _BLOCK_RE.search(body, pos):
        if _in_code(body[:m.start()]):
            pos = m.end()
            continue
        items += _parse_block(m.group(1))
        before, after = body[:m.start()].rstrip("\n") + "\n", body[m.end():].lstrip("\n")
        body = before + ("\n" + after if after.strip() else "")
        pos = len(before)
    return body, clean(items)


def join(body: str, items) -> str:
    items = clean(items)
    if not items:
        return body
    out = [HEAD]

    def put(text):
        out.extend("    " + _enc(ln) if ln else "" for ln in text.split("\n"))
    for x in items:
        done = "" if not x["done"] else " (해결)" if x["done"] == "해결" else f" (해결 {x['done']})"
        out.append(f"[{x['id']}]" + (f" {x['at']}" if x["at"] else "") + done)
        if x["quote"]:
            out.append("  대상: " + _enc(x["quote"]))
        put(x["text"])
        for r in x["replies"]:
            out.append("  답글" + (f" {r['at']}" if r["at"] else ""))
            put(r["text"])
    out.append("-->")
    return body.rstrip("\n") + "\n\n" + "\n".join(out) + "\n"


def plain(memos, done: bool | None = None) -> str:
    """찾기용 글자: 메모와 답글 (done 을 주면 해결한 것 / 안 한 것만)"""
    return "\n".join(t for x in memos or [] if done is None or bool(x["done"]) == done
                     for t in [x["text"], *(r["text"] for r in x["replies"])] if t)


_SPAN_RE = re.compile(r"<span(?:\s[^>]*)?>|</span\s*>", re.I)
_ANCHOR_RE = re.compile(r'<span\s+data-memo="[^"]*"\s*>', re.I)


def strip_anchors(md: str) -> str:
    """문장 표시 <span data-memo="…">…</span> 만 걷어 낸다 (글자색 등 다른 span 은 그대로)"""
    if "data-memo" not in (md or ""):
        return md or ""
    out, last, stack = [], 0, []
    for m in _SPAN_RE.finditer(md):
        if m.group(0)[1] != "/":
            drop = bool(_ANCHOR_RE.fullmatch(m.group(0)))
            stack.append(drop)
        else:
            drop = stack.pop() if stack else False
        if drop:
            out.append(md[last:m.start()])
            last = m.end()
    out.append(md[last:])
    return "".join(out)
