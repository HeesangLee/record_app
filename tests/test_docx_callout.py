"""Word 내보내기의 상자(`> [!종류] 제목`): 화면·ODT 와 같은 이름표·색."""
import pytest

pytest.importorskip("docx")
from docx import Document  # noqa: E402
from docx.oxml.ns import qn  # noqa: E402

from app.export import to_docx  # noqa: E402


def paras(tmp_path, body):
    doc = {"title": "시험", "id": "x", "type": "", "status": "", "created": "", "updated": "", "tags": [], "summary": ""}
    out = to_docx(doc, body, tmp_path, tmp_path, tmp_path / "a.docx", False)
    return [p for p in Document(out).paragraphs if p.text.strip()]


def look(p):
    ppr = p._p.pPr
    left, shd = ppr.find(".//" + qn("w:left")), ppr.find(qn("w:shd"))
    return (left.get(qn("w:color")) if left is not None else None, shd.get(qn("w:fill")) if shd is not None else None)


def test_callouts(tmp_path):
    body = ("> [!decision] 2026-12-22 **확정**\n> A안으로\n\n> [!warning]\n> 조심\n>\n> - [ ] 할 일\n\n> [!note] 제목만\n\n"
            "> [!NOTE]\n\n> 그냥 인용\n\n> [!모름] 그대로\n\n본문 [!note] 글자\n")
    ps = paras(tmp_path, body)
    texts = [p.text for p in ps]
    k = texts.index("결정 · 2026-12-22 확정")
    assert texts[k:] == ["결정 · 2026-12-22 확정", "A안으로", "주의", "조심", "☐ 할 일", "제목만", "메모", "그냥 인용", "[!모름] 그대로", "본문 [!note] 글자"]
    ps = ps[k:]
    assert [look(p) for p in ps] == [("0F766E", "F0FDFA")] * 2 + [("B45309", "FFFBEB")] * 3 + [("1D4ED8", "F3F6FE")] * 2 + [("C9C9C3", None)] * 2 + [(None, None)]
    assert all(r.bold and str(r.font.color.rgb) == "0F766E" for r in ps[0].runs if r.text.strip())
    assert ps[0].paragraph_format.keep_with_next and not ps[1].runs[0].bold
    # Word 가 정한 순서: 테두리 → 바탕 → 간격 → 들여쓰기
    order = [c.tag.split("}")[1] for c in ps[1]._p.pPr]
    assert [x for x in order if x in ("pBdr", "shd", "spacing", "ind")] == ["pBdr", "shd", "spacing", "ind"]


def test_nested_quote(tmp_path):
    texts = [p.text for p in paras(tmp_path, "> [!tip] 겉\n> 글\n>\n> > [!caution]\n> > 속\n>\n> 다시 겉\n")]
    assert texts[-5:] == ["겉", "글", "경고", "속", "다시 겉"]
