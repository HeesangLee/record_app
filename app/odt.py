"""문서 내보내기: ODT (OpenOffice·LibreOffice Writer).

ODT 는 XML 몇 개를 zip 으로 묶은 형식이라 추가 부품 없이 직접 만든다 (ODF 1.2 — OpenOffice 4 도 읽음).
md 를 읽는 규칙(형광펜·각주·캡션)은 Word 내보내기(app/export.py)와 같은 것을 쓴다.
목록은 글머리 글자가 아니라 실제 목록으로 넣어, 고칠 때 번호가 저절로 이어진다.
"""
from __future__ import annotations

import datetime as dt
import io
import re
import struct
import unicodedata
import zipfile
from pathlib import Path
from urllib.parse import quote, unquote
from xml.sax.saxutils import escape, quoteattr

from . import notememo as NM
from .export import FONT, IMAGE_EXT, MONO, _caption_side, header_line, md_parser
from .mdfile import split_footnotes, split_image_alt

MIME = "application/vnd.oasis.opendocument.text"
LINK, MUTED, LINE = "#1D4ED8", "#6B6B66", "#C9C9C3"
PAGE_CM = 16.6      # A4 폭 21cm - 좌우 여백 2.2cm
IMAGE_MAX_CM = 15.0  # Word 내보내기와 같은 최대 폭
PX_CM = 2.54 / 96
MEDIA = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".bmp": "image/bmp"}

NS = " ".join(f'xmlns:{k}="{v}"' for k, v in {
    "office": "urn:oasis:names:tc:opendocument:xmlns:office:1.0",
    "style": "urn:oasis:names:tc:opendocument:xmlns:style:1.0",
    "text": "urn:oasis:names:tc:opendocument:xmlns:text:1.0",
    "table": "urn:oasis:names:tc:opendocument:xmlns:table:1.0",
    "draw": "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0",
    "fo": "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0",
    "svg": "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0",
    "xlink": "http://www.w3.org/1999/xlink",
    "dc": "http://purl.org/dc/elements/1.1/",
    "meta": "urn:oasis:names:tc:opendocument:xmlns:meta:1.0",
}.items())

# 상자 `> [!kind] 제목`: (이름표, 선 색, 바탕) — 화면의 web/src/editor.js CALLOUTS, mailcopy.js 와 같은 이름·색
CALLOUT = {
    "note": ("메모", "#1D4ED8", "#F3F6FE"), "tip": ("팁", "#15803D", "#F0FDF4"), "important": ("중요", "#7C3AED", "#F5F3FF"),
    "warning": ("주의", "#B45309", "#FFFBEB"), "caution": ("경고", "#B42318", "#FEF2F2"), "decision": ("결정", "#0F766E", "#F0FDFA"),
    "question": ("질문", "#C2410C", "#FFF7ED"), "answered": ("답 받음", "#6B7280", "#F9FAFB"),
}
CALLOUT_RE = re.compile(r"^\[!(\w+)\]\s*")
TASK_RE = re.compile(r"^\[( |x|X)\]\s")
SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
BAD_XML = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")


def _text(s: str) -> str:
    """글자 → ODF XML. ODF 는 이어진 공백을 하나로 줄이므로 <text:s/> 로 적는다."""
    s = escape(BAD_XML.sub("", s))
    s = re.sub(r"^ +| {2,}", lambda m: f'<text:s text:c="{len(m.group())}"/>', s)
    return s.replace("\t", "<text:tab/>").replace("\r", "").replace("\n", "<text:line-break/>")


def _attrs(props: dict) -> str:
    return "".join(f" {k}={quoteattr(str(v))}" for k, v in props.items())


def _width(s: str) -> int:
    return sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in s)


def image_size(b: bytes) -> tuple[int, int] | None:
    """그림의 (폭, 높이) 화소. 읽지 못하면 None"""
    try:
        if b[:8] == b"\x89PNG\r\n\x1a\n":
            return struct.unpack(">II", b[16:24])
        if b[:4] == b"GIF8":
            return struct.unpack("<HH", b[6:10])
        if b[:2] == b"BM":
            w, h = struct.unpack("<ii", b[18:26])
            return abs(w), abs(h)
        if b[:2] == b"\xff\xd8":
            i = 2
            while i + 9 < len(b):
                if b[i] != 0xFF:
                    return None
                m = b[i + 1]
                if m == 0xFF:  # 채움
                    i += 1
                elif m == 0x01 or 0xD0 <= m <= 0xD8:  # 길이가 없는 표시
                    i += 2
                elif 0xC0 <= m <= 0xCF and m not in (0xC4, 0xC8, 0xCC):
                    h, w = struct.unpack(">HH", b[i + 5:i + 9])
                    return w, h
                else:
                    i += 2 + struct.unpack(">H", b[i + 2:i + 4])[0]
    except struct.error:
        pass
    return None


class _OdtWriter:
    def __init__(self, base_dir: Path, style: dict | None = None):
        self.base_dir = base_dir
        self.style = style or {}
        self.font = self.style.get("font") or FONT
        self.size = self.style.get("size") or 10.5
        self.out: list[str] = []
        self.autos: dict[tuple, tuple[str, str]] = {}  # 자동 스타일 {내용: (이름, XML)}
        self.fonts = {self.font, FONT, MONO}
        self.pics: dict[Path, tuple[str, bytes]] = {}
        self.n_frame = self.n_table = 0
        self.notes: dict[str, str] = {}
        self.note_no: dict[str, int] = {}
        self.ns = ""
        self.lists: list[dict] = []
        self.in_box = 0  # 인용·상자의 깊이
        self.suspended = False  # 목록 안의 표: ODF 목록에는 표를 넣을 수 없어 목록을 닫았다가 다시 연다

    # ---- 스타일
    def _auto(self, prefix: str, key: tuple, make) -> str:
        key = (prefix, *key)
        if key not in self.autos:
            name = f"{prefix}{len(self.autos) + 1}"
            self.autos[key] = (name, make(name))
        return self.autos[key][0]

    def pstyle(self, parent: str, **props) -> str:
        """문단 스타일 이름. props 의 이름은 fo_margin_left → fo:margin-left"""
        p = {k.replace("_", ":", 1).replace("_", "-"): v for k, v in props.items() if v is not None}
        if not p:
            return parent
        return self._auto("P", (parent, *sorted(p.items())), lambda n: (
            f'<style:style style:name="{n}" style:family="paragraph" style:parent-style-name="{parent}">'
            f"<style:paragraph-properties{_attrs(p)}/></style:style>"))

    def span(self, xml: str, name=None, size=None, bold=None, italic=None, color=None, strike=None, highlight=None, script=None) -> str:
        p: dict = {}
        if name:
            self.fonts.add(name)
            p |= {"style:font-name": name, "style:font-name-asian": FONT, "style:font-name-complex": name}
        for a in ("", "-asian", "-complex"):
            ns = "style" if a else "fo"
            if size:
                p[f"{ns}:font-size{a}"] = f"{size}pt"
            if bold:
                p[f"{ns}:font-weight{a}"] = "bold"
            if italic:
                p[f"{ns}:font-style{a}"] = "italic"
        if color:
            p["fo:color"] = color
        if strike:
            p |= {"style:text-line-through-style": "solid", "style:text-line-through-type": "single"}
        if highlight:
            p["fo:background-color"] = "#FEF08A"
        if script:
            p["style:text-position"] = f"{'super' if script == 'sup' else 'sub'} 58%"
        if not p or not xml:
            return xml
        st = self._auto("T", tuple(sorted(p.items())), lambda n: (
            f'<style:style style:name="{n}" style:family="text"><style:text-properties{_attrs(p)}/></style:style>'))
        return f'<text:span text:style-name="{st}">{xml}</text:span>'

    # ---- 링크·그림
    def _link_url(self, href: str) -> str:
        """상대경로 링크(첨부·다른 문서)는 파일을 어디에 두어도 열리도록 file:/// 절대경로로"""
        raw = unquote(href)
        if re.match(r"^[a-zA-Z]:[\\/]", raw):
            return "file:///" + quote(raw.replace("\\", "/"), safe="/:")
        if SCHEME_RE.match(href):
            return href
        return (self.base_dir / raw.split("#", 1)[0]).resolve().as_uri()

    def image(self, src: str, alt: str) -> str:
        alt, px = split_image_alt(alt)
        t = unquote(src.split("#", 1)[0])
        if t and not SCHEME_RE.match(t):
            p = (self.base_dir / t).resolve()
            try:
                if p.suffix.lower() in IMAGE_EXT and p.is_file():
                    if p not in self.pics:
                        self.pics[p] = (f"Pictures/{len(self.pics) + 1:04d}{p.suffix.lower()}", p.read_bytes())
                    name, data = self.pics[p]
                    wh = image_size(data)
                    if wh and wh[0] and wh[1]:
                        w = min((px or wh[0]) * PX_CM, IMAGE_MAX_CM)
                        self.n_frame += 1
                        return (f'<draw:frame draw:style-name="Fr" draw:name="그림{self.n_frame}" text:anchor-type="as-char" '
                                f'svg:width="{w:.3f}cm" svg:height="{w * wh[1] / wh[0]:.3f}cm" draw:z-index="0">'
                                f'<draw:image xlink:href="{name}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>'
                                f"<svg:title>{escape(BAD_XML.sub('', alt))}</svg:title></draw:frame>")
                    del self.pics[p]  # 크기를 못 읽는(깨진) 그림은 글로
            except OSError:
                pass
        return self.span(_text(f"[그림: {alt or Path(t).name}]"), color=MUTED, italic=True)

    # ---- 인라인
    def inline(self, children, base: dict | None = None) -> str:
        style = dict(base or {})
        depth = {"strong": 0, "em": 0, "s": 0}
        out: list[str] = []
        in_link = False
        ty = None
        for t in children or []:
            prev, ty = ty, t.type
            m = re.match(r"(strong|em|s)_(open|close)$", ty)
            if m:
                depth[m.group(1)] += 1 if m.group(2) == "open" else -1
                continue
            if ty in ("mark_open", "mark_close"):
                style["highlight"] = ty == "mark_open"
                continue
            cur = dict(style)
            for k, prop in (("strong", "bold"), ("em", "italic"), ("s", "strike")):
                if depth[k] > 0:
                    cur[prop] = True
            if in_link:
                cur["color"] = LINK
            if ty == "link_open":
                url = self._link_url(t.attrGet("href") or "")
                out.append(f'<text:a xlink:type="simple" xlink:href={quoteattr(BAD_XML.sub("", url))} text:style-name="Internet_20_link">')
                in_link = True
            elif ty == "link_close":
                out.append("</text:a>")
                in_link = False
            elif ty == "text":
                out.append(self.span(_text(t.content), **cur))
            elif ty == "code_inline":
                out.append(self.span(_text(t.content), **{**cur, "name": MONO, "size": cur.get("size") or 9.5}))
            elif ty == "softbreak":
                out.append(self.span("<text:s/>", **cur))
            elif ty == "hardbreak":
                out.append("<text:line-break/>")
            elif ty == "footnote_ref":
                if prev == "footnote_ref":  # 붙은 번호 2·3 이 23 으로 보이지 않게
                    out.append(self.span(", ", script="sup"))
                out.append(self.footnote(t.content))
            elif ty == "image":
                out.append(self.image(t.attrGet("src") or "", t.content))
            elif ty == "html_inline":  # 모양을 옮길 수 있는 태그만, 나머지 태그는 글자만 남긴다
                m = re.match(r"<(/?)(mark|sub|sup|br)\b", t.content, re.I)
                tag = m.group(2).lower() if m else ""
                if tag == "br":
                    out.append("<text:line-break/>")
                elif tag == "mark":
                    style["highlight"] = not m.group(1)
                elif tag:
                    style["script"] = None if m.group(1) else tag
        return "".join(out)

    def footnote(self, name: str) -> str:
        """실제 각주. 같은 각주를 다시 가리키면 그 번호를 따라가는 상호 참조로"""
        name = self.ns + name
        if name in self.note_no:
            no = self.note_no[name]
            return self.span(f'<text:note-ref text:note-class="footnote" text:reference-format="text" text:ref-name="ftn{no}">{no}</text:note-ref>',
                             script="sup")
        no = self.note_no[name] = len(self.note_no) + 1
        kids = [c for t in self.mdi.parseInline(self.notes[name], {}) for c in t.children or []]
        for c in kids:
            if c.type == "image":
                c.type, c.content = "text", f"[그림: {split_image_alt(c.content)[0]}]"
        return (f'<text:note text:id="ftn{no}" text:note-class="footnote"><text:note-citation>{no}</text:note-citation>'
                f'<text:note-body><text:p text:style-name="Footnote">{self.inline(kids)}</text:p></text:note-body></text:note>')

    # ---- 목록
    def _put(self, xml: str):
        self._resume()
        self.out.append(xml)
        if self.lists:
            self.lists[-1]["empty"] = False

    def _suspend(self):
        if self.lists and not self.suspended:
            if self.lists[-1]["empty"] and self.lists[-1]["item"]:
                self.out.append('<text:p text:style-name="List_20_Text"/>')
                self.lists[-1]["empty"] = False
            for e in reversed(self.lists):
                self.out.append((f"</{e['item']}>" if e["item"] else "") + "</text:list>")
            self.suspended = True

    def _resume(self):
        if not self.suspended:
            return
        self.suspended = False
        for e in self.lists:
            self.out.append(f'<text:list text:style-name="{e["style"]}">')
            e["restart"] = True
            if e["item"]:  # 이어지는 내용이라 번호를 새로 매기지 않는다
                e["item"] = "text:list-header"
                self.out.append("<text:list-header>")

    def _list_open(self, tokens, i):
        t = tokens[i]
        ordered = t.type == "ordered_list_open"
        task, j = False, i + 1
        while tokens[j].level > t.level:
            if tokens[j].type == "list_item_open" and tokens[j].level == t.level + 1 and tokens[j + 1].type == "paragraph_open":
                task = task or bool(TASK_RE.match(tokens[j + 2].content))
            j += 1
        self._resume()
        if self.lists:
            self.lists[-1]["empty"] = False
        e = {"ordered": ordered, "n": int(t.attrGet("start") or 1) - 1, "task": task, "restart": True, "item": None, "empty": True, "first": False,
             "style": "LTask" if task else ("LNum" if ordered else "LBullet") + ("Box" if self.in_box else "")}
        self.lists.append(e)
        self.out.append(f'<text:list text:style-name="{e["style"]}">')

    def _item_open(self):
        self._resume()
        e = self.lists[-1]
        e["n"] += 1
        start = f' text:start-value="{e["n"]}"' if e["restart"] and e["ordered"] and not e["task"] else ""
        e |= {"restart": False, "item": "text:list-item", "empty": True, "first": True}
        self.out.append(f"<text:list-item{start}>")

    def _item_close(self):
        e = self.lists[-1]
        if not self.suspended:
            if e["empty"]:
                self.out.append('<text:p text:style-name="List_20_Text"/>')
            self.out.append(f"</{e['item']}>")
        e["item"] = None

    def _list_close(self):
        self.lists.pop()
        if not self.suspended:
            self.out.append("</text:list>")
        elif not self.lists:
            self.suspended = False

    # ---- 블록
    def write(self, md_text: str):
        mdi = self.mdi = md_parser()
        rest, notes = split_footnotes(md_text)
        # 본문에 번호가 없는 내용은 각주로 넣을 자리가 없다 → 끝에 글로 남긴다
        used = {c.content for t in mdi.parse(rest, {"notes": notes}) for c in t.children or [] if c.type == "footnote_ref"}
        mine = {k: v for k, v in notes.items() if k in used}
        self.notes.update({self.ns + k: v for k, v in mine.items()})
        rest += "".join(f"\n\n\\[^{k}\\]: {v}" for k, v in notes.items() if k not in used)
        self._blocks(mdi.parse(rest, {"notes": mine}))

    def _box(self, quotes: list, **extra) -> dict:
        """인용·상자 안 문단의 왼쪽 선·바탕·들여쓰기"""
        if not quotes:
            return extra
        co = CALLOUT.get(quotes[-1]["kind"])
        p = {"fo_border_left": f"2.25pt solid {co[1] if co else LINE}", "fo_border_top": "none", "fo_border_right": "none",
             "fo_border_bottom": "none", "fo_padding_left": "0.25cm", "fo_background_color": co[2] if co else None}
        # 상자 안에서 시작한 목록은 목록 스타일의 들여쓰기를 그대로 쓴다. 글머리가 0.1cm 에서 시작하므로 다른 문단도 0.1cm 로 맞춘다
        if quotes[-1]["lists"] == len(self.lists):
            p |= {"fo_margin_left": f"{0.1 + 0.5 * (len(quotes) - 1) + 0.7 * len(self.lists):.2f}cm", "fo_text_indent": "0cm"}
        return p | extra

    def _blocks(self, tokens):
        i = 0
        quotes: list[dict] = []
        while i < len(tokens):
            t = tokens[i]
            ty = t.type
            if ty == "heading_open":
                level = min(int(t.tag[1]), 6)
                st = self.pstyle(f"Heading_20_{level}", **self._box(quotes))
                self._put(f'<text:h text:style-name="{st}" text:outline-level="{level}">{self.inline(tokens[i + 1].children)}</text:h>')
                i += 3
                continue
            if ty == "paragraph_open":
                self._paragraph(tokens, i, quotes)
                i += 3
                continue
            if ty in ("bullet_list_open", "ordered_list_open"):
                self._list_open(tokens, i)
            elif ty in ("bullet_list_close", "ordered_list_close"):
                self._list_close()
            elif ty == "list_item_open":
                self._item_open()
            elif ty == "list_item_close":
                self._item_close()
            elif ty == "blockquote_open":
                quotes.append({"kind": "", "first": True, "lists": len(self.lists)})
                self.in_box += 1
            elif ty == "blockquote_close":
                quotes.pop()
                self.in_box -= 1
            elif ty in ("fence", "code_block"):
                lang = (t.info or "").strip().split(" ")[0]
                head = self.span(_text(lang), size=8, color=MUTED) + "<text:line-break/>" if lang else ""
                # 줄마다 앞 공백(들여쓰기)을 지킨다
                code = "<text:line-break/>".join(_text(x) for x in t.content.rstrip("\n").split("\n"))
                keep = "always" if _caption_side(tokens, i + 1) == "below" else None
                ind = f"{0.7 * len(self.lists):.2f}cm" if self.lists else None
                self._put(f'<text:p text:style-name="{self.pstyle("Preformatted_20_Text", fo_margin_left=ind, fo_keep_with_next=keep)}">{head}{code}</text:p>')
            elif ty == "hr":
                self._put('<text:p text:style-name="Horizontal_20_Line"/>')
            elif ty == "table_open":
                i = self.table(tokens, i)
                continue
            elif ty == "html_block":
                self._put(f'<text:p text:style-name="Standard">{self.span(_text(t.content.strip()), name=MONO, size=9, color=MUTED)}</text:p>')
            i += 1

    def _paragraph(self, tokens, i: int, quotes: list):
        children = list(tokens[i + 1].children or [])
        side = _caption_side(tokens, i)
        # 캡션과 그림·표가 다른 쪽으로 갈라지지 않게
        keep = "always" if side == "above" or _caption_side(tokens, i + 3) == "below" else None
        prefix = ""
        top = "0.2cm" if quotes and quotes[-1]["first"] else None  # 이어진 상자끼리 붙어 보이지 않게
        if self.lists and self.lists[-1]["first"]:
            e = self.lists[-1]
            e["first"] = False
            if e["task"]:  # 할 일이 섞인 목록: 표시를 글자로 (항목마다 다르므로)
                m = TASK_RE.match(children[0].content) if children and children[0].type == "text" else None
                if m:
                    children[0].content = children[0].content[m.end():]
                    prefix = "☑ " if m.group(1).lower() == "x" else "☐ "
                else:
                    prefix = f"{e['n']}. " if e["ordered"] else "• "
        if quotes and quotes[-1]["first"]:
            quotes[-1]["first"] = False
            m = CALLOUT_RE.match(children[0].content) if children and children[0].type == "text" else None
            if m and m.group(1).lower() in CALLOUT:
                kind = quotes[-1]["kind"] = m.group(1).lower()
                children[0].content = children[0].content[m.end():]
                cut = next((k for k, c in enumerate(children) if c.type in ("softbreak", "hardbreak")), len(children))
                label, color, _bg = CALLOUT[kind]
                head = self.inline(children[:cut], {"bold": True, "color": color})
                children = children[cut + 1:]
                # 화면과 같게: 제목이 있으면 제목만, 결정·질문은 '결정 · 제목'
                if not head:
                    head = self.span(_text(label), bold=True, color=color)
                elif kind in ("decision", "question", "answered"):
                    head = self.span(_text(label + " · "), bold=True, color=color) + head
                st = self.pstyle("Standard", **self._box(quotes, fo_margin_top=top, fo_keep_with_next="always" if children else None))
                self._put(f'<text:p text:style-name="{st}">{head}</text:p>')
                if not children:
                    return
                top = None
        if side:
            parent = "Caption"
            extra = {"fo_margin_bottom": "0.07cm" if side == "above" else "0.28cm"}
        else:
            parent, extra = ("List_20_Text" if self.lists else "Standard"), {}
        muted = quotes and not quotes[-1]["kind"]
        xml = _text(prefix) + self.inline(children, {"color": MUTED} if muted else None)
        self._put(f'<text:p text:style-name="{self.pstyle(parent, **self._box(quotes, fo_margin_top=top, fo_keep_with_next=keep, **extra))}">{xml}</text:p>')

    def table(self, tokens, i: int) -> int:
        rows: list[list] = []
        aligns: list[str | None] = []
        head = 0
        in_head = False
        j = i + 1
        while tokens[j].type != "table_close":
            t = tokens[j]
            if t.type in ("thead_open", "thead_close"):
                in_head = t.type == "thead_open"
            elif t.type == "tr_open":
                rows.append([])
                head += in_head
            elif t.type == "inline":
                rows[-1].append(t.children)
                if in_head:
                    m = re.search(r"text-align:\s*(center|right)", str(tokens[j - 1].attrGet("style") or ""))
                    aligns.append(m.group(1) if m else None)
            j += 1
        if not rows:
            return j + 1
        self._suspend()
        ncol = max(len(r) for r in rows)
        # Writer 는 열 폭을 내용에 맞춰 주지 않는다 → 가장 긴 칸의 글자 수로 나눈다 (너무 좁거나 넓지 않게)
        weights = []
        for c in range(ncol):
            longest = max((_width("".join(x.content for x in r[c] or [] if x.type in ("text", "code_inline"))) for r in rows if c < len(r)), default=0)
            weights.append(min(max(longest, 6), 30) * 1.15 + 3)  # + 칸 안쪽 여백
        self.n_table += 1
        below = _caption_side(tokens, j + 1) == "below"  # 표 아래 캡션은 표에 붙인다
        gap, keep = ("0.07cm", ' fo:keep-with-next="always"') if below else ("0.35cm", "")
        ts = self._auto("Ta", (gap, keep), lambda n: (
            f'<style:style style:name="{n}" style:family="table"><style:table-properties style:width="{PAGE_CM}cm" table:align="margins" '
            f'fo:margin-top="0.1cm" fo:margin-bottom="{gap}"{keep}/></style:style>'))
        x = [f'<table:table table:name="표{self.n_table}" table:style-name="{ts}">']
        for w in weights:
            cm = f"{PAGE_CM * w / sum(weights):.3f}cm"
            cs = self._auto("Co", (cm,), lambda n, cm=cm: (
                f'<style:style style:name="{n}" style:family="table-column"><style:table-column-properties style:column-width="{cm}"/></style:style>'))
            x.append(f'<table:table-column table:style-name="{cs}"/>')
        head_text = self.style.get("tableHeadText")
        for r, row in enumerate(rows):
            if head and r == 0:
                x.append("<table:table-header-rows>")
            is_head = r < head
            fill = (self.style.get("tableHead") or "F4F4F2") if is_head else self.style.get("tableStripe") if (r - head) % 2 == 1 else ""
            ce = self._auto("Ce", (fill,), lambda n, fill=fill: (
                f'<style:style style:name="{n}" style:family="table-cell"><style:table-cell-properties fo:padding="0.12cm" fo:border="0.5pt solid {LINE}"'
                + (f' fo:background-color="#{fill}"' if fill else "") + "/></style:style>"))
            x.append("<table:table-row>")
            for c in range(ncol):
                base = {"bold": True, "color": f"#{head_text}" if head_text else None} if is_head else None
                al = {"center": "center", "right": "end"}.get(aligns[c] if c < len(aligns) else None)
                st = self.pstyle("Table_20_Contents", fo_text_align=al)
                x.append(f'<table:table-cell table:style-name="{ce}" office:value-type="string"><text:p text:style-name="{st}">'
                         f"{self.inline(row[c], base) if c < len(row) else ''}</text:p></table:table-cell>")
            x.append("</table:table-row>")
            if head and r == head - 1:
                x.append("</table:table-header-rows>")
        x.append("</table:table>")
        self.out.append("".join(x))
        return j + 1

    def head(self, doc: dict, with_header: bool, new_page: bool):
        extra = {"fo_break_before": "page"} if new_page else {"fo_margin_top": "0.85cm"} if self.out else {}
        self.out.append(f'<text:p text:style-name="{self.pstyle("Title", **extra)}">{_text(doc.get("title") or "제목 없음")}</text:p>')
        line = header_line(doc) if with_header else ""
        if line:
            rule = {"fo_border_bottom": f"0.75pt solid {LINE}", "fo_border_top": "none", "fo_border_left": "none", "fo_border_right": "none",
                    "fo_padding_bottom": "0.05cm"}
            summary = doc.get("summary")
            self.out.append(f'<text:p text:style-name="{self.pstyle("Standard", **({} if summary else rule))}">'
                            f"{self.span(_text(line), size=9, color=MUTED)}</text:p>")
            if summary:
                self.out.append(f'<text:p text:style-name="{self.pstyle("Standard", **rule)}">'
                                f"{self.span(_text(summary), size=10, italic=True, color=MUTED)}</text:p>")

    # ---- 파일
    def _fonts(self) -> str:
        return "<office:font-face-decls>" + "".join(
            f'<style:font-face style:name="{f}" svg:font-family="&apos;{f}&apos;"/>' for f in sorted(self.fonts)) + "</office:font-face-decls>"

    def styles_xml(self) -> str:
        def tp(size=None, bold=False, italic=False, color=None, font=None):
            p = {}
            if font:
                p |= {"style:font-name": font, "style:font-name-asian": FONT if font == MONO else font, "style:font-name-complex": font}
            for a in ("", "-asian", "-complex"):
                ns = "style" if a else "fo"
                if size:
                    p[f"{ns}:font-size{a}"] = f"{size}pt"
                if bold is not None:
                    p[f"{ns}:font-weight{a}"] = "bold" if bold else "normal"
                if italic is not None:
                    p[f"{ns}:font-style{a}"] = "italic" if italic else "normal"
            if color:
                p["fo:color"] = color
            return f"<style:text-properties{_attrs(p)}/>"

        def ps(name, display, props, text="", parent="Standard", level=None, nxt=None):
            return (f'<style:style style:name="{name}" style:display-name="{display}" style:family="paragraph"'
                    + (f' style:parent-style-name="{parent}"' if parent else "") + (f' style:next-style-name="{nxt}"' if nxt else "")
                    + (f' style:default-outline-level="{level}"' if level else "") + ' style:class="text">'
                    f"<style:paragraph-properties {props}/>{text}</style:style>")

        def levels(kind, extra=0.0):  # extra: 상자 안은 왼쪽 선과의 간격만큼 글머리 자리를 넓힌다 (좁으면 글이 다음 탭으로 밀림)
            x = []
            for k in range(1, 11):
                left, hang = 0.7 * k + extra, 0.6 + extra
                follow = "nothing" if kind == "task" else "listtab"
                pos = (f'<style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment '
                       f'text:label-followed-by="{follow}"' + (f' text:list-tab-stop-position="{left:.2f}cm"' if follow == "listtab" else "")
                       + f' fo:text-indent="-{hang:.2f}cm" fo:margin-left="{left:.2f}cm"/></style:list-level-properties>')
                if kind == "bullet":
                    x.append(f'<text:list-level-style-bullet text:level="{k}" text:bullet-char="{"•" if k % 2 else "◦"}">{pos}</text:list-level-style-bullet>')
                else:
                    fmt = 'style:num-format=""' if kind == "task" else 'style:num-suffix="." style:num-format="1"'
                    x.append(f'<text:list-level-style-number text:level="{k}" {fmt}>{pos}</text:list-level-style-number>')
            return "".join(x)

        hs = self.style.get("h") or {1: 18, 2: 15, 3: 13}
        hc = "#" + (self.style.get("hColor") or "1C1C1A")
        s = [
            '<style:default-style style:family="paragraph"><style:paragraph-properties style:tab-stop-distance="1.25cm" style:writing-mode="page"/>'
            f'<style:text-properties fo:language="ko" fo:country="KR" style:language-asian="ko" style:country-asian="KR" '
            f'style:font-name="{self.font}" style:font-name-asian="{self.font}" style:font-name-complex="{self.font}" '
            f'fo:font-size="{self.size}pt" style:font-size-asian="{self.size}pt" style:font-size-complex="{self.size}pt"/></style:default-style>',
            '<style:default-style style:family="graphic"/>',
            ps("Standard", "Standard", 'fo:margin-top="0cm" fo:margin-bottom="0.14cm" fo:line-height="120%"', parent=None),
            ps("Title", "Title", 'fo:margin-top="0cm" fo:margin-bottom="0.1cm" fo:keep-with-next="always"', tp(20, True), nxt="Standard"),
            ps("Heading", "Heading", 'fo:margin-top="0.4cm" fo:margin-bottom="0.12cm" fo:keep-with-next="always"', tp(12, True, color=hc), nxt="Standard"),
            *(ps(f"Heading_20_{k}", f"Heading {k}", 'fo:keep-with-next="always"', tp(hs.get(k, 12), True, color=hc), parent="Heading", level=k, nxt="Standard")
              for k in range(1, 7)),
            ps("List_20_Text", "List Text", 'fo:margin-bottom="0.04cm"'),
            ps("Table_20_Contents", "Table Contents", 'fo:margin-bottom="0cm"'),
            ps("Caption", "Caption", 'fo:margin-bottom="0.28cm"', tp(9, color=MUTED)),
            ps("Preformatted_20_Text", "Preformatted Text", 'fo:margin-bottom="0.21cm" fo:padding="0.15cm" fo:border="none" fo:background-color="#F1F1EE"',
               tp(9, font=MONO)),
            ps("Horizontal_20_Line", "Horizontal Line", f'fo:margin-bottom="0.35cm" fo:padding="0cm" fo:border-top="none" fo:border-left="none" '
               f'fo:border-right="none" fo:border-bottom="0.75pt solid {LINE}"', tp(6)),
            ps("Footnote", "Footnote", 'fo:margin-left="0.5cm" fo:text-indent="-0.5cm" fo:margin-bottom="0cm"', tp(9)),
            f'<style:style style:name="Internet_20_link" style:display-name="Internet link" style:family="text"><style:text-properties fo:color="{LINK}" '
            'style:text-underline-style="solid" style:text-underline-width="auto" style:text-underline-color="font-color"/></style:style>',
            '<style:style style:name="Footnote_20_anchor" style:display-name="Footnote anchor" style:family="text">'
            '<style:text-properties style:text-position="super 58%"/></style:style>',
            '<style:style style:name="Graphics" style:family="graphic"/>',
            *(f'<text:list-style style:name="{n}" style:display-name="{d}">{levels(k, x)}</text:list-style>'
              for n, d, k, x in (("LBullet", "기록 글머리", "bullet", 0), ("LNum", "기록 번호", "num", 0), ("LTask", "기록 할 일", "task", 0),
                                 ("LBulletBox", "기록 상자 글머리", "bullet", 0.3), ("LNumBox", "기록 상자 번호", "num", 0.3))),
            '<text:notes-configuration text:note-class="footnote" text:citation-body-style-name="Footnote_20_anchor" '
            'text:citation-style-name="Footnote_20_anchor" text:default-style-name="Footnote" style:num-format="1" text:start-value="0" '
            'text:footnotes-position="page" text:start-numbering-at="document"/>',
        ]
        return (f'<?xml version="1.0" encoding="UTF-8"?>\n<office:document-styles {NS} office:version="1.2">{self._fonts()}'
                f'<office:styles>{"".join(s)}</office:styles><office:automatic-styles><style:page-layout style:name="pm1">'
                '<style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" style:print-orientation="portrait" '
                'fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2.2cm" fo:margin-right="2.2cm">'
                f'<style:footnote-sep style:width="0.018cm" style:distance-before-sep="0.1cm" style:distance-after-sep="0.1cm" style:adjustment="left" '
                f'style:rel-width="25%" style:color="{LINE}"/></style:page-layout-properties></style:page-layout></office:automatic-styles>'
                '<office:master-styles><style:master-page style:name="Standard" style:page-layout-name="pm1"/></office:master-styles></office:document-styles>')

    def content_xml(self) -> str:
        autos = "".join(x for _n, x in self.autos.values())
        fr = ('<style:style style:name="Fr" style:family="graphic" style:parent-style-name="Graphics"><style:graphic-properties '
              'style:vertical-pos="top" style:vertical-rel="baseline" fo:padding="0cm" fo:border="none"/></style:style>')
        return (f'<?xml version="1.0" encoding="UTF-8"?>\n<office:document-content {NS} office:version="1.2">{self._fonts()}'
                f'<office:automatic-styles>{autos}{fr}</office:automatic-styles><office:body><office:text>{"".join(self.out)}'
                "</office:text></office:body></office:document-content>")

    def package(self, title: str) -> bytes:
        now = dt.datetime.now().isoformat(timespec="seconds")
        meta = (f'<?xml version="1.0" encoding="UTF-8"?>\n<office:document-meta {NS} office:version="1.2"><office:meta>'
                f"<meta:generator>record_app</meta:generator><dc:title>{escape(BAD_XML.sub('', title))}</dc:title>"
                f"<meta:creation-date>{now}</meta:creation-date><dc:date>{now}</dc:date></office:meta></office:document-meta>")
        files = [("content.xml", "text/xml", self.content_xml().encode()), ("styles.xml", "text/xml", self.styles_xml().encode()),
                 ("meta.xml", "text/xml", meta.encode())]
        files += [(n, MEDIA[Path(n).suffix], b) for n, b in self.pics.values()]
        manifest = ('<?xml version="1.0" encoding="UTF-8"?>\n<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" '
                    f'manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="{MIME}"/>'
                    + "".join(f'<manifest:file-entry manifest:full-path="{n}" manifest:media-type="{m}"/>' for n, m, _b in files) + "</manifest:manifest>")
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("mimetype", MIME, zipfile.ZIP_STORED)  # 규격: 맨 앞에, 압축하지 않고
            for n, _m, b in files:
                z.writestr(n, b)
            z.writestr("META-INF/manifest.xml", manifest)
        return buf.getvalue()


def to_odt_many(items: list, out: Path, with_header: bool, style: dict | None = None, page_break: bool = True) -> Path:
    """문서(여러 개면 고른 순서대로)를 ODT 파일 하나로. items: [(문서 정보, md 본문, 그 문서 폴더)]"""
    w = _OdtWriter(items[0][2], style)
    for k, (doc, md_body, base_dir) in enumerate(items):
        w.base_dir, w.ns = base_dir, f"{k}\x1f"
        w.head(doc, with_header, new_page=page_break and k > 0)
        w.write(NM.strip_anchors(md_body))  # 노트 메모 표시는 내보내지 않는다
    data = w.package(items[0][0].get("title") or "")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(data)
    return out


def to_odt(doc: dict, md_body: str, base_dir: Path, out: Path, with_header: bool, style: dict | None = None) -> Path:
    return to_odt_many([(doc, md_body, base_dir)], out, with_header, style)
