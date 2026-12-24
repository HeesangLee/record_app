"""문서 내보내기: Word(docx)·PDF.

- docx: md 본문을 markdown-it 으로 읽어 python-docx 서식으로 옮긴다 (제목·목록·체크박스·표·코드·인용·그림·링크).
- pdf : 화면에 그려진 본문 HTML(코드 색상 포함)을 인쇄용 HTML로 감싸 Edge·Chrome 헤드리스로 PDF 인쇄.
"""
from __future__ import annotations

import html as H
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import unquote

# Word 변환 부품(python-docx)은 선택 설치다 (requirements-optional.txt). 없어도 앱·PDF 내보내기는 돌아가야 한다
try:
    from docx import Document
    from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_COLOR_INDEX
    from docx.opc.constants import CONTENT_TYPE as CT, RELATIONSHIP_TYPE as RT
    from docx.opc.packuri import PackURI
    from docx.opc.part import Part
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Cm, Pt, RGBColor
    from lxml import etree  # python-docx 가 쓰는 부품
    DOCX_ERROR = ""
except ImportError as _e:
    DOCX_ERROR = str(_e)
    Document = WD_ALIGN_PARAGRAPH = WD_COLOR_INDEX = OxmlElement = qn = Cm = Pt = None

    def RGBColor(*_a):  # noqa: N802 - 아래 색 상수 정의용 자리표시
        return None

DOCX_MISSING = ("Word 변환 부품(python-docx)이 이 PC에 설치되지 않았습니다. 앱 폴더의 logs/install.log 에 이유가 있습니다. "
                "원인을 해결한 뒤 run.bat(맥은 run.command)을 다시 실행하면 설치를 다시 시도합니다.")
from markdown_it import MarkdownIt

from . import notememo as NM
from .mdfile import FOOTNOTE_REF_RE, split_footnotes, split_image_alt

FONT = "맑은 고딕"
MONO = "Consolas"
LINK_COLOR = RGBColor(0x1D, 0x4E, 0xD8)
MUTED = RGBColor(0x6B, 0x6B, 0x66)
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".bmp"}


class ExportError(Exception):
    pass


# ---------------------------------------------------------------- 공통
def header_line(doc: dict) -> str:
    """머리 정보 한 줄: 태그 · 상태 · 종류 · 작성 · 수정."""
    fmt = lambda s: (s or "").replace("T", " ")[:16]  # noqa: E731
    parts = []
    if doc.get("tags"):
        parts.append("태그: " + ", ".join(doc["tags"]))
    if doc.get("status"):
        parts.append("상태: " + doc["status"])
    if doc.get("type"):
        parts.append("종류: " + doc["type"])
    if doc.get("created"):
        parts.append("작성 " + fmt(doc["created"]))
    if doc.get("updated"):
        parts.append("수정 " + fmt(doc["updated"]))
    return " · ".join(parts)


# ---------------------------------------------------------------- docx
def _set_font(run, name=FONT, size=None, bold=None, italic=None, color=None, strike=None, highlight=None, script=None):
    run.font.name = name
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = OxmlElement("w:rFonts")
        rpr.append(rfonts)
    for a in ("w:ascii", "w:hAnsi", "w:cs"):
        rfonts.set(qn(a), name)
    # 한글은 고정폭 글꼴(Consolas 등)에 없으므로 동아시아 글꼴은 늘 맑은 고딕
    rfonts.set(qn("w:eastAsia"), FONT)
    if size:
        run.font.size = Pt(size)
    if bold is not None:
        run.font.bold = bold
    if italic is not None:
        run.font.italic = italic
    if strike is not None:
        run.font.strike = strike
    if color is not None:
        run.font.color.rgb = color
    if highlight:
        run.font.highlight_color = WD_COLOR_INDEX.YELLOW
    if script == "sub":
        run.font.subscript = True
    elif script == "sup":
        run.font.superscript = True


def _mark_rule(state, silent: bool) -> bool:
    """markdown-it 규칙: 형광펜 `==글==` → mark_open · 안쪽 · mark_close (화면의 web/src/mdtext.js HIGHLIGHT_RE 와 같은 규칙)"""
    m = HIGHLIGHT_RE.match(state.src, state.pos, state.posMax)
    if not m or m.group(1)[-1].isspace():
        return False
    if not silent:
        end, pos_max = m.end(), state.posMax
        state.push("mark_open", "mark", 1)
        state.pos, state.posMax = m.start(1), m.end(1)
        state.md.inline.tokenize(state)
        state.push("mark_close", "mark", -1)
        state.posMax = pos_max
        state.pos = end
    else:
        state.pos = m.end()
    return True


def _footnote_rule(state, silent: bool) -> bool:
    """markdown-it 규칙: 내용이 있는 각주 번호 `[^1]` → footnote_ref (content = 이름)"""
    m = FOOTNOTE_REF_RE.match(state.src, state.pos, state.posMax)
    if not m or m.group(1) not in state.env.get("notes", {}):
        return False
    if not silent:
        state.push("footnote_ref", "", 0).content = m.group(1)
    state.pos = m.end()
    return True


def md_parser() -> MarkdownIt:
    """Word·ODT 내보내기가 함께 쓰는 md 읽기 (표·취소선·형광펜·각주)"""
    mdi = MarkdownIt("commonmark").enable(["table", "strikethrough"])
    mdi.inline.ruler.before("emphasis", "mark", _mark_rule)
    mdi.inline.ruler.before("link", "footnote_ref", _footnote_rule)
    # markdown-it 은 file: 주소를 링크로 보지 않는다 → 내 PC 의 파일·폴더 링크는 이 앱의 기본 기능이라 허용
    basic = mdi.validateLink
    mdi.validateLink = lambda url: url.strip().lower().startswith("file:") or basic(url)
    return mdi


HIGHLIGHT_RE = re.compile(r"==(?!=)(?=\S)((?:`[^`]*`|\\.|[^=`\\]|=(?!=))+?)==(?!=)", re.S)


# Word·ODT 가 함께 씀.
# 상자 `> [!kind] 제목`: (이름표, 선 색, 바탕) — 화면의 web/src/editor.js CALLOUTS, mailcopy.js 와 같은 이름·색
CALLOUT = {
    "note": ("메모", "#1D4ED8", "#F3F6FE"), "tip": ("팁", "#15803D", "#F0FDF4"), "important": ("중요", "#7C3AED", "#F5F3FF"),
    "warning": ("주의", "#B45309", "#FFFBEB"), "caution": ("경고", "#B42318", "#FEF2F2"), "decision": ("결정", "#0F766E", "#F0FDFA"),
    "question": ("질문", "#C2410C", "#FFF7ED"), "answered": ("답 받음", "#6B7280", "#F9FAFB"),
}
CALLOUT_RE = re.compile(r"^\[!(\w+)\]\s*")


def _shade(paragraph, fill="F1F1EE"):
    ppr = paragraph._p.get_or_add_pPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)
    ppr.insert_element_before(shd, *_AFTER_SHD)


# w:pPr 안의 순서가 정해져 있다: 테두리 → 바탕 → 간격·들여쓰기 …
_AFTER_SHD = ("w:tabs", "w:suppressAutoHyphens", "w:kinsoku", "w:wordWrap", "w:overflowPunct", "w:topLinePunct", "w:autoSpaceDE",
              "w:autoSpaceDN", "w:bidi", "w:adjustRightInd", "w:snapToGrid", "w:spacing", "w:ind", "w:contextualSpacing",
              "w:mirrorIndents", "w:suppressOverlap", "w:jc", "w:textDirection", "w:textAlignment", "w:textboxTightWrap",
              "w:outlineLvl", "w:divId", "w:cnfStyle", "w:rPr", "w:sectPr", "w:pPrChange")


def _border_left(paragraph, color="C9C9C3"):
    ppr = paragraph._p.get_or_add_pPr()
    bdr = OxmlElement("w:pBdr")
    left = OxmlElement("w:left")
    for k, v in (("w:val", "single"), ("w:sz", "18"), ("w:space", "8"), ("w:color", color)):
        left.set(qn(k), v)
    bdr.append(left)
    ppr.insert_element_before(bdr, "w:shd", *_AFTER_SHD)


def _border_bottom(paragraph, color="C9C9C3"):
    ppr = paragraph._p.get_or_add_pPr()
    bdr = OxmlElement("w:pBdr")
    b = OxmlElement("w:bottom")
    for k, v in (("w:val", "single"), ("w:sz", "6"), ("w:space", "1"), ("w:color", color)):
        b.set(qn(k), v)
    bdr.append(b)
    ppr.append(bdr)


def _add_hyperlink(paragraph, url: str, text: str, style: dict):
    """python-docx 에 하이퍼링크 API 가 없어 XML 로 직접 만든다."""
    r_id = paragraph.part.relate_to(url, "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink", is_external=True)
    link = OxmlElement("w:hyperlink")
    link.set(qn("r:id"), r_id)
    new_run = paragraph.add_run(text)
    _set_font(new_run, **{**style, "color": LINK_COLOR})
    new_run.font.underline = True
    link.append(new_run._element)
    paragraph._p.append(link)


# 그림·표 바로 위나 아래의 '그림: …' '표: …' 문단은 캡션 (화면의 web/src/caption.js 와 같은 규칙)
CAPTION_RE = re.compile(r"\s*(그림|표)\s*(?:\d+(?:[-.]\d+)*)?\s*[:：]")


def _caption_side(tokens, i: int) -> str | None:
    """tokens[i](paragraph_open)가 캡션이면 'above'(대상의 위) / 'below'(대상의 아래)."""
    if i < 0 or i >= len(tokens) or tokens[i].type != "paragraph_open":
        return None

    def has_image(tok):
        return any(c.type == "image" for c in tok.children or [])

    def target(j, para_inline):  # 옆 블록의 종류
        if not 0 <= j < len(tokens):
            return None
        t = tokens[j]
        if t.type in ("table_open", "table_close"):
            return "표"
        if t.type == "fence":
            return "그림" if (t.info or "").strip().split(" ")[0].lower() == "mermaid" else None
        if t.type in ("paragraph_open", "paragraph_close"):
            return "그림" if has_image(tokens[para_inline]) else None
        return None

    inline = tokens[i + 1]
    m = CAPTION_RE.match("".join(c.content for c in inline.children or [] if c.type in ("text", "code_inline")))
    if not m or has_image(inline):
        return None
    kind = m.group(1)
    # 옆 블록은 바로 붙은 토큰 (같은 목록·인용 안). 여는 토큰은 뒤, 닫는 토큰은 앞에서만 나온다
    prev = target(i - 1, i - 2)
    nxt = target(i + 3, i + 4)
    if prev == kind and nxt == kind:
        return "above" if kind == "표" else "below"
    return "below" if prev == kind else "above" if nxt == kind else None


class _DocxWriter:
    def __init__(self, base_dir: Path, records_root: Path, style: dict | None = None):
        self.base_dir = base_dir
        self.root = records_root
        # 문서 스타일(설정 > 문서 스타일)에서 온 글꼴·크기·제목 색·표 음영. 없으면 기본 모양
        self.style = style or {}
        self.font = self.style.get("font") or FONT
        self.notes: dict[str, str] = {}  # 각주 {이름: 내용}
        self.note_no: dict[str, int] = {}  # 본문에 나온 순서대로 매긴 번호
        self.ns = ""  # 여러 문서를 한 파일로 묶을 때 문서마다 각주 이름 앞에 붙여 겹치지 않게
        self._mdi = None
        self.doc = Document()
        st = self.doc.styles["Normal"]
        st.font.name = self.font
        st.font.size = Pt(self.style.get("size") or 10.5)
        rpr = st.element.get_or_add_rPr()
        rfonts = rpr.find(qn("w:rFonts"))
        if rfonts is None:
            rfonts = OxmlElement("w:rFonts")
            rpr.append(rfonts)
        for a in ("w:ascii", "w:hAnsi", "w:eastAsia", "w:cs"):
            rfonts.set(qn(a), self.font)
        cap = self.doc.styles["Caption"]  # Word 의 '캡션' 스타일 (Word 에서 한꺼번에 바꿀 수 있음)
        cap.font.size = Pt(9)
        cap.font.bold = False
        cap.font.color.rgb = MUTED
        sec = self.doc.sections[0]
        sec.left_margin = sec.right_margin = Cm(2.2)
        sec.top_margin = sec.bottom_margin = Cm(2.0)

    # ---- 링크·그림 경로
    def _resolve_local(self, target: str) -> Path | None:
        t = unquote(target.split("#", 1)[0])
        if not t or re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", t):
            return None
        p = (self.base_dir / t).resolve()
        return p if p.exists() else None

    def _link_url(self, href: str) -> str:
        """상대경로 링크(첨부·다른 문서)는 Word에서도 열리도록 file:/// 절대경로로 바꾼다."""
        if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", href):
            return href
        p = (self.base_dir / unquote(href.split("#", 1)[0])).resolve()
        return p.as_uri()

    # ---- 인라인
    def inline(self, paragraph, children, base_style: dict | None = None):
        style = dict(base_style or {})
        stack = []
        link = None
        link_text = []
        ty = None
        for t in children or []:
            prev, ty = ty, t.type
            if ty in ("strong_open", "em_open", "s_open"):
                stack.append(ty)
                continue
            if ty in ("strong_close", "em_close", "s_close"):
                if stack:
                    stack.pop()
                continue
            if ty in ("mark_open", "mark_close"):
                style["highlight"] = ty == "mark_open"
                continue
            if ty == "html_inline":  # 모양을 옮길 수 있는 태그만, 나머지는 글자만 남긴다
                m = re.match(r"<(/?)(mark|sub|sup)\b", t.content, re.I)
                if m and m.group(2).lower() == "mark":
                    style["highlight"] = not m.group(1)
                elif m:
                    style["script"] = None if m.group(1) else m.group(2).lower()
            cur = dict(style)
            if "strong_open" in stack:
                cur["bold"] = True
            if "em_open" in stack:
                cur["italic"] = True
            if "s_open" in stack:
                cur["strike"] = True
            if ty == "link_open":
                link = t.attrGet("href") or ""
                link_text = []
                continue
            if ty == "link_close":
                text = "".join(link_text) or link
                _add_hyperlink(paragraph, self._link_url(link), text, cur)
                link = None
                continue
            if ty == "text":
                if link is not None:
                    link_text.append(t.content)
                else:
                    _set_font(paragraph.add_run(t.content), **cur)
            elif ty == "code_inline":
                if link is not None:
                    link_text.append(t.content)
                else:
                    r = paragraph.add_run(t.content)
                    _set_font(r, name=MONO, size=9.5, **{k: v for k, v in cur.items() if k not in ("name", "size")})
            elif ty == "softbreak":
                (link_text.append(" ") if link is not None else paragraph.add_run(" "))
            elif ty == "hardbreak":
                paragraph.add_run().add_break()
            elif ty == "footnote_ref":
                if prev == "footnote_ref":  # 붙은 번호 2·3 이 23 으로 보이지 않게
                    _set_font(paragraph.add_run(", "), **{**cur, "script": "sup"})
                self.footnote_ref(paragraph, t.content, cur)
            elif ty == "image":
                self.image(paragraph, t.attrGet("src") or "", t.content)
            elif ty == "html_inline":
                if re.match(r"<br\s*/?>", t.content, re.I):
                    paragraph.add_run().add_break()
                # 그 밖의 인라인 HTML 태그는 글자만 남긴다
        return paragraph

    def image(self, paragraph, src: str, alt: str):
        alt, px = split_image_alt(alt)
        p = self._resolve_local(src)
        if p and p.suffix.lower() in IMAGE_EXT:
            try:
                # 정한 폭(`|400`, 화면 96dpi 기준)이나 원래 크기로 넣고, 본문 폭(15cm)보다 넓으면 줄인다
                shape = paragraph.add_run().add_picture(str(p))
                width = min(px * 9525 if px else shape.width, Cm(15))  # 1px = 9525 EMU
                if width != shape.width:
                    shape.height = int(shape.height * width / shape.width)
                    shape.width = width
                return
            except Exception:  # noqa: BLE001 — 깨진 그림은 대체 글로
                pass
        r = paragraph.add_run(f"[그림: {alt or Path(unquote(src)).name}]")
        _set_font(r, color=MUTED, italic=True)

    # ---- 블록
    def write(self, md_text: str, finish: bool = True):
        mdi = md_parser()
        rest, notes = split_footnotes(md_text)
        # 본문에 번호가 없는 내용은 각주로 넣을 자리가 없다 → 끝에 글로 남긴다
        used = {c.content for t in mdi.parse(rest, {"notes": notes}) for c in t.children or [] if c.type == "footnote_ref"}
        mine = {k: v for k, v in notes.items() if k in used}
        self.notes.update({self.ns + k: v for k, v in mine.items()})
        rest += "".join(f"\n\n\\[^{k}\\]: {v}" for k, v in notes.items() if k not in used)
        self._mdi = mdi
        self._blocks(mdi.parse(rest, {"notes": mine}))
        if finish:
            self.finish()
        return self.doc

    def finish(self):
        """모든 문서를 쓴 뒤 각주 파일을 만든다"""
        if self.note_no:
            self._write_footnotes(self._mdi)

    def _box(self, para, quotes: list, lists: int):
        """인용·상자 안 문단의 들여쓰기·왼쪽 선·바탕"""
        para.paragraph_format.left_indent = Cm(0.5 * len(quotes) + 0.6 * lists)
        co = CALLOUT.get(quotes[-1]["kind"])
        _border_left(para, co[1][1:] if co else "C9C9C3")
        if co:
            _shade(para, co[2][1:])

    def _callout_head(self, children: list, quotes: list, lists: int) -> list:
        """인용의 첫 문단이 `[!종류] 제목` 으로 시작하면 이름표 줄을 쓰고 남은 글을 돌려준다 (화면·ODT 와 같은 모양)"""
        q = quotes[-1]
        q["first"] = False
        m = CALLOUT_RE.match(children[0].content) if children and children[0].type == "text" else None
        if not m or m.group(1).lower() not in CALLOUT:
            return children
        kind = q["kind"] = m.group(1).lower()
        children[0].content = children[0].content[m.end():]
        cut = next((k for k, c in enumerate(children) if c.type in ("softbreak", "hardbreak")), len(children))
        title, rest = children[:cut], children[cut + 1:]
        label, color, _bg = CALLOUT[kind]
        style = {"bold": True, "color": RGBColor.from_string(color[1:])}
        has_title = any(c.content.strip() or c.type == "image" for c in title)
        para = self.doc.add_paragraph()
        para.paragraph_format.space_after = Pt(2 if rest else 4)
        para.paragraph_format.keep_with_next = bool(rest)
        self._box(para, quotes, lists)
        # 제목이 있으면 제목만, 결정·질문은 '결정 · 제목'
        if not has_title or kind in ("decision", "question", "answered"):
            _set_font(para.add_run(label + (" · " if has_title else "")), name=self.font, **style)
        if has_title:
            self.inline(para, title, style)
        return rest

    def _blocks(self, tokens):
        i = 0
        list_stack: list[dict] = []  # {"ordered": bool, "n": int}
        quotes: list[dict] = []  # {"first": 첫 문단 전인지, "kind": 상자 종류}
        while i < len(tokens):
            t = tokens[i]
            ty = t.type
            if ty == "heading_open":
                level = int(t.tag[1])
                para = self.doc.add_heading(level=min(level, 4))
                for r in para.runs:
                    r.text = ""
                self.inline(para, tokens[i + 1].children, {"name": self.font})
                hs = self.style.get("h") or {1: 18, 2: 15, 3: 13}
                hc = (self.style.get("hColors") or {}).get(level) or self.style.get("hColor") or "1C1C1A"
                for r in para.runs:
                    _set_font(r, name=self.font, size=hs.get(level, 12), bold=True, color=RGBColor.from_string(hc))
                i += 3
                continue
            if ty == "paragraph_open":
                children = list(tokens[i + 1].children or [])
                if quotes and quotes[-1]["first"]:
                    children = self._callout_head(children, quotes, len(list_stack))
                    if not children:  # 이름표만 있는 문단
                        i += 3
                        continue
                para = self.doc.add_paragraph()
                para.paragraph_format.space_after = Pt(4)
                side = _caption_side(tokens, i)
                if side:
                    para.style = "Caption"
                    para.paragraph_format.space_after = Pt(2 if side == "above" else 8)
                # 캡션과 그림·표가 다른 쪽으로 갈라지지 않게
                if side == "above" or _caption_side(tokens, i + 3) == "below":
                    para.paragraph_format.keep_with_next = True
                if list_stack:
                    depth = len(list_stack) - 1
                    top = list_stack[-1]
                    if top.get("first"):
                        top["first"] = False
                        # 체크박스 `[ ] ` `[x] `
                        mark = None
                        if children and children[0].type == "text":
                            m = re.match(r"^\[( |x|X)\]\s", children[0].content)
                            if m:
                                mark = "☑ " if m.group(1).lower() == "x" else "☐ "
                                children[0].content = children[0].content[m.end():]
                        if mark:
                            bullet = mark
                        elif top["ordered"]:
                            top["n"] += 1
                            bullet = f"{top['n']}. "
                        else:
                            bullet = "• " if depth % 2 == 0 else "◦ "
                        _set_font(para.add_run(bullet))
                        para.paragraph_format.first_line_indent = Cm(-0.6)
                    para.paragraph_format.left_indent = Cm(0.6 + 0.6 * (depth + 1))
                    para.paragraph_format.space_after = Pt(1)
                if quotes:
                    self._box(para, quotes, len(list_stack))
                self.inline(para, children, {"color": MUTED} if quotes and not quotes[-1]["kind"] else None)
                i += 3
                continue
            if ty in ("bullet_list_open", "ordered_list_open"):
                start = int(t.attrGet("start") or 1)
                list_stack.append({"ordered": ty == "ordered_list_open", "n": start - 1})
            elif ty in ("bullet_list_close", "ordered_list_close"):
                list_stack.pop()
            elif ty == "list_item_open":
                if list_stack:
                    list_stack[-1]["first"] = True
            elif ty == "blockquote_open":
                quotes.append({"first": True, "kind": None})
            elif ty == "blockquote_close":
                quotes.pop()
            elif ty in ("fence", "code_block"):
                lang = (t.info or "").strip().split(" ")[0]
                lines = t.content.rstrip("\n").split("\n")
                para = self.doc.add_paragraph()
                _shade(para)
                para.paragraph_format.space_after = Pt(6)
                if lang:
                    r = para.add_run(lang + "\n")
                    _set_font(r, name=MONO, size=8, color=MUTED)
                for k, line in enumerate(lines):
                    r = para.add_run(line)
                    _set_font(r, name=MONO, size=9)
                    if k < len(lines) - 1:
                        r.add_break()
            elif ty == "hr":
                _border_bottom(self.doc.add_paragraph())
            elif ty == "table_open":
                i = self.table(tokens, i)
                continue
            elif ty == "html_block":
                para = self.doc.add_paragraph()
                r = para.add_run(t.content.strip())
                _set_font(r, name=MONO, size=9, color=MUTED)
            i += 1

    def footnote_ref(self, paragraph, name: str, style: dict):
        """Word 각주 번호. 같은 각주를 다시 가리키면 번호만 위 첨자로"""
        name = self.ns + name
        if name in self.note_no:
            _set_font(paragraph.add_run(str(self.note_no[name])), **{**style, "script": "sup"})
            return
        self.note_no[name] = len(self.note_no) + 1
        run = paragraph.add_run()
        _set_font(run, **{**style, "script": "sup"})
        ref = OxmlElement("w:footnoteReference")
        ref.set(qn("w:id"), str(self.note_no[name]))
        run._r.append(ref)

    def _write_footnotes(self, mdi):
        """python-docx 에 각주 API 가 없어 footnotes.xml 을 직접 만든다."""
        root = OxmlElement("w:footnotes")
        for fid, kind in ((-1, "separator"), (0, "continuationSeparator")):
            note = OxmlElement("w:footnote")
            note.set(qn("w:type"), kind)
            note.set(qn("w:id"), str(fid))
            p, r = OxmlElement("w:p"), OxmlElement("w:r")
            r.append(OxmlElement(f"w:{kind}"))
            p.append(r)
            note.append(p)
            root.append(note)
        for name, no in self.note_no.items():
            para = self.doc.add_paragraph()
            para.paragraph_format.space_after = Pt(0)
            mark = para.add_run()
            _set_font(mark, size=9, script="sup")
            mark._r.append(OxmlElement("w:footnoteRef"))
            _set_font(para.add_run(" "), size=9)
            for t in mdi.parseInline(self.notes[name], {}):
                # 각주 파일은 본문과 링크·그림 목록이 따로다 → 링크는 글자로, 그림은 설명으로
                kids = []
                for c in t.children or []:
                    if c.type in ("link_open", "link_close"):
                        continue
                    if c.type == "image":
                        c.type, c.content = "text", f"[그림: {split_image_alt(c.content)[0]}]"
                    kids.append(c)
                self.inline(para, kids, {"size": 9})
            note = OxmlElement("w:footnote")
            note.set(qn("w:id"), str(no))
            note.append(para._p)  # 본문에서 떼어 옮김
            root.append(note)
        blob = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
        main = self.doc.part
        main.relate_to(Part(PackURI("/word/footnotes.xml"), CT.WML_FOOTNOTES, blob, main.package), RT.FOOTNOTES)

    def table(self, tokens, i):
        rows: list[list] = []
        aligns: list[str | None] = []  # 열 맞춤 (`:---:` `---:`)
        header_rows = 0
        in_head = False
        j = i + 1
        while tokens[j].type != "table_close":
            ty = tokens[j].type
            if ty == "thead_open":
                in_head = True
            elif ty == "thead_close":
                in_head = False
            elif ty == "tr_open":
                rows.append([])
                if in_head:
                    header_rows += 1
            elif ty == "inline":
                rows[-1].append(tokens[j].children)
                m = re.search(r"text-align:\s*(center|right)", str(tokens[j - 1].attrGet("style") or ""))
                if in_head:
                    aligns.append(m.group(1) if m else None)
            j += 1
        if rows:
            ncol = max(len(r) for r in rows)
            tbl = self.doc.add_table(rows=len(rows), cols=ncol)
            tbl.style = "Table Grid"
            for ri, row in enumerate(rows):
                for ci in range(ncol):
                    cell = tbl.cell(ri, ci)
                    para = cell.paragraphs[0]
                    head = ri < header_rows
                    if ci < len(aligns) and aligns[ci]:
                        para.alignment = WD_ALIGN_PARAGRAPH.CENTER if aligns[ci] == "center" else WD_ALIGN_PARAGRAPH.RIGHT
                    if ci < len(row):
                        self.inline(para, row[ci], {"bold": True} if head else None)
                    if head:
                        _shade(para, self.style.get("tableHead") or "F4F4F2")
                        if self.style.get("tableHeadText"):
                            for r in para.runs:
                                r.font.color.rgb = RGBColor.from_string(self.style["tableHeadText"])
                    elif self.style.get("tableStripe") and (ri - header_rows) % 2 == 1:
                        _shade(para, self.style["tableStripe"])
            if _caption_side(tokens, j + 1) != "below":  # 표 아래 캡션은 표에 붙인다
                self.doc.add_paragraph()
        return j + 1


def to_docx(doc: dict, md_body: str, base_dir: Path, records_root: Path, out: Path, with_header: bool, style: dict | None = None) -> Path:
    if DOCX_ERROR:
        raise ExportError(DOCX_MISSING)
    return to_docx_many([(doc, md_body, base_dir)], records_root, out, with_header, style)


def _docx_head(w: "_DocxWriter", doc: dict, with_header: bool, new_page: bool):
    title = w.doc.add_paragraph()
    _set_font(title.add_run(doc.get("title") or "제목 없음"), size=20, bold=True)
    title.paragraph_format.space_after = Pt(2)
    if new_page:
        title.paragraph_format.page_break_before = True
    elif w.doc.paragraphs[0] is not title:
        title.paragraph_format.space_before = Pt(24)
    if with_header and header_line(doc):
        p = w.doc.add_paragraph()
        _set_font(p.add_run(header_line(doc)), size=9, color=MUTED)
        if doc.get("summary"):
            p2 = w.doc.add_paragraph()
            _set_font(p2.add_run(doc["summary"]), size=10, italic=True, color=MUTED)
        _border_bottom(w.doc.paragraphs[-1])


def to_docx_many(items: list, records_root: Path, out: Path, with_header: bool, style: dict | None = None,
                 page_break: bool = True) -> Path:
    """여러 문서를 Word 파일 하나로. items: [(문서 정보, md 본문, 그 문서 폴더)], 고른 순서대로"""
    if DOCX_ERROR:
        raise ExportError(DOCX_MISSING)
    w = _DocxWriter(items[0][2] if items else records_root, records_root, style)
    for k, (doc, md_body, base_dir) in enumerate(items):
        w.base_dir, w.ns = base_dir, (f"{k}\x1f" if len(items) > 1 else "")
        _docx_head(w, doc, with_header, new_page=page_break and k > 0)
        w.write(NM.strip_anchors(md_body), finish=False)  # 노트 메모 표시는 내보내지 않는다
    w.finish()
    out.parent.mkdir(parents=True, exist_ok=True)
    w.doc.save(str(out))
    return out


# ---------------------------------------------------------------- pdf
PRINT_CSS = """
@page { size: A4; margin: 18mm 16mm; }
* { box-sizing: border-box; }
body { font-family: 'Malgun Gothic', '맑은 고딕', sans-serif; color: #1C1C1A; font-size: 10.5pt; line-height: 1.6; margin: 0; }
h1.doc-title { font-size: 20pt; margin: 0 0 4px; }
.doc-meta { color: #6B6B66; font-size: 9pt; margin-bottom: 2px; }
.doc-summary { color: #6B6B66; font-style: italic; font-size: 10pt; }
.doc-sep { border: 0; border-top: 1px solid #D6D6D1; margin: 10px 0 14px; }
h1 { font-size: 16pt; margin: 16px 0 4px; } h2 { font-size: 13.5pt; margin: 14px 0 4px; } h3 { font-size: 12pt; margin: 12px 0 2px; }
p { margin: 0 0 4px; }
ul, ol { margin: 0 0 4px; padding-left: 22px; }
li p { margin: 0; }
blockquote { margin: 0 0 6px; padding: 2px 12px; border-left: 3px solid #C9C9C3; color: #45453F; }
blockquote[data-callout] { border-left: 4px solid #1D4ED8; background: #F3F6FE; color: #1C1C1A; padding: 6px 12px; }
blockquote[data-callout]::before { content: attr(data-label); display: block; font-weight: 700; font-size: 9pt; }
blockquote[data-callout="tip"] { border-left-color: #15803D; background: #F0FDF4; }
blockquote[data-callout="important"] { border-left-color: #7C3AED; background: #F5F3FF; }
blockquote[data-callout="warning"] { border-left-color: #B45309; background: #FFFBEB; }
blockquote[data-callout="caution"] { border-left-color: #B42318; background: #FEF2F2; }
blockquote[data-callout="decision"] { border-left-color: #0F766E; background: #F0FDFA; }
blockquote[data-callout="question"] { border-left-color: #C2410C; background: #FFF7ED; }
blockquote[data-callout="answered"] { border-left-color: #6B7280; background: #F9FAFB; }
pre.cb-preview { display: none; }
.cb-render { margin: 6px 0 10px; page-break-inside: avoid; }
.cb-mermaid { text-align: center; }
.cb-mermaid svg { max-width: 100%; height: auto; }
.calc-view { font-family: Consolas, 'D2Coding', monospace; font-size: 9.5pt; max-width: 15cm; }
.calc-row { display: flex; justify-content: space-between; gap: 16px; border-bottom: 1px dotted #D6D6D1; }
.calc-row.label .calc-expr { font-weight: 700; font-family: inherit; }
.calc-res { font-weight: 700; } .calc-err { color: #B42318; } .calc-gap { height: 6px; } .cb-empty { display: none; }
hr { border: 0; border-top: 2px solid #E2E2DE; margin: 12px 0; }
a { color: #1D4ED8; }
code { font-family: Consolas, monospace; font-size: 0.9em; background: #F1F1EE; padding: 1px 4px; border-radius: 3px; }
pre { padding: 10px 12px; border-radius: 6px; font-family: Consolas, monospace; font-size: 9pt; line-height: 1.45; white-space: pre-wrap; word-break: break-all; border: 1px solid #E2E2DE; page-break-inside: avoid; }
pre code { background: none; padding: 0; font-size: inherit; }
img { max-width: 100%; height: auto; }
table { border-collapse: collapse; width: 100%; margin: 6px 0; page-break-inside: avoid; }
p.cap { font-size: 9pt; color: #6B6B66; }
sup[data-fn] { font-size: 0.75em; line-height: 0; }
sup[data-fn]::before { content: attr(data-n); }
sup.fn-next::before { content: ', ' attr(data-n); }
sup.fn-label { vertical-align: baseline; font-size: 1em; }
p.fn-def { font-size: 9pt; color: #45453F; }
p.fn-def:not(p.fn-def + p.fn-def)::before { content: ''; display: block; width: 4cm; border-top: 1px solid #C9C9C3; margin: 12px 0 6px; }
mark { background: #FEF08A; color: inherit; }
kbd { font-family: Consolas, monospace; font-size: 0.85em; border: 1px solid #C9C9C3; border-radius: 3px; padding: 0 4px; }
.tiptap p.cap-below { margin: 2px 0 8px; break-before: avoid; }
.tiptap .cb-mermaid + p.cap-below { text-align: center; }
.tiptap p.cap-above { margin-bottom: 2px; break-after: avoid; }
.tiptap p.cap-above + * { margin-top: 0; }
.tiptap p.cap-above + .tableWrapper > table { margin-top: 2px; }
td, th { border: 1px solid #C9C9C3; padding: 5px 7px; vertical-align: top; text-align: left; overflow-wrap: anywhere; }
th { background: #F4F4F2; }
ul[data-type="taskList"] { list-style: none; padding-left: 4px; }
ul[data-type="taskList"] li { display: flex; gap: 6px; }
ul[data-type="taskList"] li > label { flex: none; }
ul[data-type="taskList"] li[data-checked="true"] > div { color: #6B6B66; text-decoration: line-through; }
.raw-html { white-space: pre-wrap; font-family: Consolas, monospace; font-size: 9pt; color: #45453F; border: 1px dashed #C9C9C3; padding: 6px; }
"""


def find_browser() -> str | None:
    from .osutil import browser_candidates
    for c in browser_candidates():
        if c and Path(c).is_file():
            return c
    for name in ("msedge", "chrome", "google-chrome", "chromium", "chromium-browser", "microsoft-edge"):
        if shutil.which(name):
            return shutil.which(name)
    return None


def _pdf_done(p: Path) -> bool:
    """PDF 가 끝까지 써졌는지 (끝 표시 %%EOF)"""
    try:
        with p.open("rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 1024))
            return b"%%EOF" in f.read()
    except OSError:
        return False


@contextmanager
def browser_tmp():
    """브라우저 인쇄용 임시 폴더. Edge 가 뒤에서 프로필을 닫는 동안은 지워지지 않으므로 뒤에서 몇 번 더 지운다"""
    d = Path(tempfile.mkdtemp(prefix="record_app_pdf_"))

    def clean():
        for _ in range(30):
            shutil.rmtree(d, ignore_errors=True)
            if not d.exists():
                return
            time.sleep(1)
    try:
        yield d
    finally:
        threading.Thread(target=clean, daemon=True).start()


def print_to_pdf(url: str, target: Path, timeout: int = 60, footer: bool = False, wait_ms: int = 5000):
    """Edge·Chrome 헤드리스로 url 을 target 에 인쇄. target 은 비어 있는 임시 폴더 안이어야 한다 (프로필도 그 옆에 둠).
    Edge 는 실행 파일이 먼저 끝나고 PDF 는 몇 초 뒤에 나오고, Chrome 은 다 쓰고도 한참 안 끝나기도 한다
    → 프로그램이 끝났는지가 아니라 파일이 다 써졌는지를 본다."""
    exe = find_browser()
    if not exe:
        raise ExportError("PDF로 만들 브라우저(Edge 또는 Chrome)를 찾을 수 없습니다")
    cmd = [exe, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
           "--disable-component-update", "--disable-background-networking", "--disable-sync", "--mute-audio",
           f"--user-data-dir={target.parent / 'profile'}", *([] if footer else ["--no-pdf-header-footer"]),
           f"--virtual-time-budget={wait_ms}", f"--print-to-pdf={target}", url]
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    end = time.monotonic() + timeout
    try:
        while not _pdf_done(target):
            if proc.poll():  # 0 이 아닌 값으로 끝남 = 실행 실패
                raise ExportError(f"PDF를 만들지 못했습니다 (브라우저 오류 {proc.returncode})")
            if time.monotonic() > end:
                raise ExportError("PDF 만들기가 시간 안에 끝나지 않았습니다")
            time.sleep(0.1)
    finally:
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()  # 우리가 띄운 것만
            proc.wait(timeout=5)


def _clean_body_html(body_html: str) -> str:
    """편집기 화면 HTML에서 편집용 흔적 제거."""
    s = re.sub(r'<img[^>]*class="ProseMirror-separator"[^>]*>', "", body_html)
    s = re.sub(r'<br class="ProseMirror-trailingBreak">', "", s)
    s = re.sub(r'\s(contenteditable|draggable|data-placeholder)="[^"]*"', "", s)
    s = re.sub(r'<input type="checkbox"([^>]*)>', lambda m: '<input type="checkbox"' + m.group(1) + ' disabled>', s)
    return s


def to_pdf(doc: dict, body_html: str, theme_css: str, base_url: str, out: Path, with_header: bool, timeout: int = 60,
           style_css: str = "") -> Path:
    return to_pdf_many([(doc, body_html)], theme_css, base_url, out, with_header, timeout, style_css)


def _pdf_head(doc: dict, with_header: bool) -> str:
    head = f'<h1 class="doc-title">{H.escape(doc.get("title") or "제목 없음")}</h1>'
    if with_header and header_line(doc):
        head += f'<div class="doc-meta">{H.escape(header_line(doc))}</div>'
        if doc.get("summary"):
            head += f'<div class="doc-summary">{H.escape(doc["summary"])}</div>'
    return head + '<hr class="doc-sep">'


def to_pdf_many(items: list, theme_css: str, base_url: str, out: Path, with_header: bool, timeout: int = 60,
                style_css: str = "", page_break: bool = True) -> Path:
    """여러 문서를 PDF 하나로. items: [(문서 정보, 화면에 그린 본문 HTML)], 고른 순서대로"""
    parts = "".join(f'<section class="doc-part">{_pdf_head(doc, with_header)}<div class="tiptap">{_clean_body_html(html)}</div></section>'
                    for doc, html in items)
    sep = ".doc-part + .doc-part { break-before: page; }" if page_break else ".doc-part + .doc-part { margin-top: 28px; }"
    first = items[0][0] if items else {}
    page = (f'<!doctype html><html lang="ko"><head><meta charset="utf-8"><base href="{H.escape(base_url)}">'
            f"<title>{H.escape(first.get('title') or '')}</title><style>{PRINT_CSS}{sep}</style><style>{style_css}</style><style>{theme_css}</style></head>"
            f"<body>{parts}</body></html>")
    timeout = max(timeout, 30 + 10 * len(items))
    out.parent.mkdir(parents=True, exist_ok=True)
    with browser_tmp() as tmp:
        src = tmp / "page.html"
        src.write_text(page, encoding="utf-8")
        target = tmp / "out.pdf"
        print_to_pdf(src.as_uri(), target, timeout)
        shutil.copyfile(target, out)
    return out
