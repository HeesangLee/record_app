"""문서 스타일: 제목 1·2·3 색 따로. 비우면 공통 제목 색(hColor)을 따른다."""
import re
import zipfile

import pytest

from app import docstyle as DS
from app.odt import to_odt

STYLE = {"preset": "word", "custom": {"h1Color": "#AA0000", "h3Color": "#00AA00"}}  # word 의 공통 색은 #2F5496
DOC = {"title": "시험", "id": "x", "type": "", "status": "", "created": "", "updated": "", "tags": [], "summary": ""}
BODY = "# 하나\n\n## 둘\n\n### 셋\n\n#### 넷\n"


def test_resolve_and_css():
    v = DS.resolve(STYLE)
    assert [DS.heading_color(v, n) for n in (1, 2, 3)] == ["#AA0000", "#2F5496", "#00AA00"]
    css = DS.print_css(v)
    assert all(x in css for x in (".tiptap h1 { color: #AA0000; }", ".tiptap h2 { color: #2F5496; }", ".tiptap h3 { color: #00AA00; }"))
    assert not re.search(r"h\d \{ color", DS.print_css(DS.resolve({})))  # 정한 색이 없으면 기본 모양
    assert DS.clean({"custom": {"h1Color": "red", "h2Color": "", "h3Color": "#123456"}})["custom"] == {"h2Color": "", "h3Color": "#123456"}


def test_docx(tmp_path):
    pytest.importorskip("docx")
    from docx import Document

    from app.export import to_docx
    out = to_docx(DOC, BODY, tmp_path, tmp_path, tmp_path / "a.docx", False, style=DS.docx_style(DS.resolve(STYLE)))
    got = {p.text: str(p.runs[-1].font.color.rgb) for p in Document(out).paragraphs if p.text in ("하나", "둘", "셋", "넷")}
    assert got == {"하나": "AA0000", "둘": "2F5496", "셋": "00AA00", "넷": "2F5496"}


def test_odt(tmp_path):
    to_odt(DOC, BODY, tmp_path, tmp_path / "a.odt", False, style=DS.docx_style(DS.resolve(STYLE)))
    xml = zipfile.ZipFile(tmp_path / "a.odt").read("styles.xml").decode()
    got = [re.search(rf'style:name="Heading_20_{k}".*?fo:color="(#\w+)"', xml, re.S).group(1) for k in (1, 2, 3, 4)]
    assert got == ["#AA0000", "#2F5496", "#00AA00", "#2F5496"]
