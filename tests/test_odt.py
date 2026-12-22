"""ODT 내보내기 (app/odt.py)"""
import struct
import xml.etree.ElementTree as ET
import zipfile
import zlib

import pytest
from fastapi.testclient import TestClient

from app import odt

T = "{urn:oasis:names:tc:opendocument:xmlns:text:1.0}"
TB = "{urn:oasis:names:tc:opendocument:xmlns:table:1.0}"
ST = "{urn:oasis:names:tc:opendocument:xmlns:style:1.0}"
FO = "{urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0}"
SVG = "{urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0}"
XL = "{http://www.w3.org/1999/xlink}"


def png(w, h):
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress((b"\0" + b"\x99" * w) * h)) + chunk(b"IEND", b""))


def text(el):
    """화면에 보이는 글자 (공백·줄바꿈 요소 포함, 각주 내용은 뺌)"""
    s = el.text or ""
    for c in el:
        if c.tag == T + "s":
            s += " " * int(c.get(T + "c", 1))
        elif c.tag == T + "line-break":
            s += "\n"
        elif c.tag == T + "tab":
            s += "\t"
        elif c.tag != T + "note":
            s += text(c)
        s += c.tail or ""
    return s


def make(tmp_path, body, doc=None, header=False, style=None):
    out = odt.to_odt(doc or {"title": "시험"}, body, tmp_path, tmp_path / "out" / "a.odt", header, style)
    with zipfile.ZipFile(out) as z:
        for n in ("styles.xml", "meta.xml", "META-INF/manifest.xml"):
            ET.fromstring(z.read(n))
        root = ET.fromstring(z.read("content.xml"))
        names = z.namelist()
        manifest = z.read("META-INF/manifest.xml").decode()
        assert all(f'"{n}"' in manifest for n in names if n not in ("mimetype", "META-INF/manifest.xml"))
        defined = {e.get(ST + "name") for x in (root, ET.fromstring(z.read("styles.xml"))) for e in x.iter() if e.get(ST + "name")}
    used = {e.get(k) for e in root.iter() for k in (T + "style-name", TB + "style-name") if e.get(k)}
    assert used <= defined  # 없는 스타일을 가리키지 않음
    return root, names


def props(root, el):
    name = el.get(T + "style-name")
    st = next((s for s in root.iter(ST + "style") if s.get(ST + "name") == name), None)
    return {k: v for c in (st if st is not None else []) for k, v in c.items()}


def paras(root):
    return [text(p) for p in root.iter() if p.tag in (T + "p", T + "h")]


def test_package_header_and_text(tmp_path):
    doc = {"title": "A사 <점검> & 정리", "tags": ["ProjA"], "status": "진행", "summary": "한 줄"}
    root, names = make(tmp_path, "## 제목\n\n앞  **굵게** `a  b`\t끝\x0b\n둘째 줄\n", doc, header=True)
    assert names[0] == "mimetype"
    with zipfile.ZipFile(tmp_path / "out" / "a.odt") as z:
        assert z.infolist()[0].compress_type == zipfile.ZIP_STORED and z.read("mimetype") == odt.MIME.encode()
    ps = paras(root)
    assert ps[:4] == ["A사 <점검> & 정리", "태그: ProjA · 상태: 진행", "한 줄", "제목"]
    assert ps[4] == "앞  굵게 a  b\t끝 둘째 줄"
    assert next(root.iter(T + "h")).get(T + "outline-level") == "2"
    assert "상태: 진행" not in "".join(paras(make(tmp_path, "글", doc)[0]))


def test_lists_and_table_inside_list(tmp_path):
    body = ("3. 셋\n4. 넷\n\n   | a | b |\n   | --- | ---: |\n   | 1 | 2 |\n\n   이어서\n5. 다섯\n   - 안쪽\n\n"
            "- [x] 끝\n- [ ] 할 일\n- 보통\n-\n")
    root, _ = make(tmp_path, body)
    tables = list(root.iter(TB + "table"))
    assert [[text(c) for c in r.iter(TB + "table-cell")] for r in tables[0].iter(TB + "table-row")] == [["a", "b"], ["1", "2"]]
    assert not any(e.tag == TB + "table" for li in root.iter(T + "list") for e in li.iter())  # 목록 안에 표를 넣지 않음 (규격)
    tops = [e for e in root.iter() if e.tag.endswith("}text") and e.tag.startswith("{urn:oasis:names:tc:opendocument:xmlns:office")][0]
    lists = [e for e in tops if e.tag == T + "list"]
    assert [[c.tag.split("}")[1] for c in x] for x in lists] == [["list-item", "list-item"], ["list-header", "list-item"], ["list-item"] * 4]
    assert lists[0][0].get(T + "start-value") == "3" and lists[1][1].get(T + "start-value") == "5"  # 표 뒤에도 번호가 이어짐
    assert text(lists[1][0]) == "이어서" and lists[1][1].find(T + "list").get(T + "style-name") == "LBullet"
    assert [text(x) for x in lists[2]] == ["☑ 끝", "☐ 할 일", "• 보통", ""]


def test_callout_quote_code_caption(tmp_path):
    body = ("> [!decision] 2026-12-22\n> A안으로\n\n> [!warning]\n> 조심\n\n> 그냥 인용\n\n```py\nif x:\n    y  = 1\n```\n\n"
            "표: 결과\n\n| 가 |\n| --- |\n| 1 |\n\n---\n")
    root, _ = make(tmp_path, body)
    ps = paras(root)
    assert ps[1:6] == ["결정 · 2026-12-22", "A안으로", "주의", "조심", "그냥 인용"]
    assert ps[6] == "py\nif x:\n    y  = 1"
    cap = next(p for p in root.iter(T + "p") if text(p) == "표: 결과")
    assert props(root, cap)[FO + "keep-with-next"] == "always"
    box = next(p for p in root.iter(T + "p") if text(p) == "조심")
    assert "#B45309" in props(root, box)[FO + "border-left"]


def test_highlight_align_images_links(tmp_path):
    (tmp_path / "그림 1.png").write_bytes(png(800, 400))
    (tmp_path / "깨짐.png").write_bytes(b"\x89PNG\r\n\x1a\n")
    body = ("==형광== H<sub>2</sub>O ~~취소~~\n\n![배치|200](그림%201.png) ![](그림%201.png) ![없음](none.png) ![깨짐](깨짐.png)\n\n"
            "[문서](다른%20글.md) [웹](https://example.com/?a=1&b=2) [드라이브](D:/x/y.txt) [파일](file:///D:/x/%ED%91%9C.csv)\n\n| 왼 | 가 | 오 |\n| --- | :---: | ---: |\n| a | b |\n")
    root, names = make(tmp_path, body)
    spans = {text(s): props(root, s) for s in root.iter(T + "span")}
    assert spans["형광"][FO + "background-color"] and spans["2"][ST + "text-position"].startswith("sub")
    assert spans["취소"][ST + "text-line-through-style"] == "solid"
    frames = [(e.get(SVG + "width"), e.get(SVG + "height")) for e in root.iter() if e.tag.endswith("}frame")]
    assert frames == [("5.292cm", "2.646cm"), ("15.000cm", "7.500cm")]
    assert [n for n in names if n.startswith("Pictures/")] == ["Pictures/0001.png"]  # 같은 그림은 한 번만
    assert "[그림: 없음]" in spans and "[그림: 깨짐]" in spans
    urls = [a.get(XL + "href") for a in root.iter(T + "a")]
    assert urls == [(tmp_path / "다른 글.md").resolve().as_uri(), "https://example.com/?a=1&b=2", "file:///D:/x/y.txt", "file:///D:/x/%ED%91%9C.csv"]
    cells = [c[0] for c in root.iter(TB + "table-cell")]
    assert [props(root, p).get(FO + "text-align") for p in cells] == [None, "center", "end"] * 2 and text(cells[5]) == ""


def test_footnotes(tmp_path):
    root, _ = make(tmp_path, "가[^b] 나[^1][^b] 없음[^x]\n\n[^1]: 낱말\n[^b]: **굵은** [링크](https://example.com)\n\n[^안씀]: 남은\n")
    notes = [text(n.find(T + "note-body")) for n in root.iter(T + "note")]
    assert notes == ["굵은 링크", "낱말"]
    assert [r.get(T + "ref-name") for r in root.iter(T + "note-ref")] == ["ftn1"]
    assert "가 나, 1 없음[^x]" in paras(root) and "[^안씀]: 남은" in paras(root)


@pytest.mark.parametrize("data,size", [
    (png(7, 5), (7, 5)), (b"GIF89a" + struct.pack("<HH", 9, 4) + b"\0" * 4, (9, 4)),
    (b"BM" + b"\0" * 16 + struct.pack("<ii", 6, -3), (6, 3)),
    (b"\xff\xd8\xff\xe0\x00\x04\x00\x00\xff\xc2\x00\x11\x08" + struct.pack(">HH", 30, 40) + b"\0" * 9, (40, 30)), (b"abc", None), (b"\xff\xd8\xff\xe0", None)])
def test_image_size(data, size):
    assert odt.image_size(data) == size


def test_api(tmp_path, monkeypatch):
    monkeypatch.setenv("RECORD_APP_CONFIG", str(tmp_path / "config.json"))
    from app import config as C
    from app.server import create_app
    with TestClient(create_app(dict(C.DEFAULTS, records_dir=str(tmp_path / "rec"), open_browser=False))) as c:
        ids = [c.post("/api/docs", json={"template": "", "title": t, "folder": "notes"}).json()["id"] for t in ("하나", "둘")]
        one, many = tmp_path / "한 개.odt", tmp_path / "묶음.odt"
        assert c.post(f"/api/docs/{ids[0]}/export", json={"format": "odt", "path": str(one)}).json()["path"] == str(one)
        assert c.post("/api/export-many", json={"ids": ids[::-1], "format": "odt", "path": str(many)}).json()["count"] == 2
        assert c.post(f"/api/docs/{ids[0]}/export", json={"format": "hwp", "path": str(one)}).status_code == 400
    with zipfile.ZipFile(many) as z:
        root = ET.fromstring(z.read("content.xml"))
    ps = [p for p in root.iter(T + "p") if text(p) in ("하나", "둘")]
    assert [text(p) for p in ps] == ["둘", "하나"] and props(root, ps[1])[FO + "break-before"] == "page"


def test_word_keeps_file_links(tmp_path):
    """Word 내보내기도 file: 링크를 글자 그대로가 아니라 링크로"""
    docx = pytest.importorskip("docx")
    from app import export as X
    out = X.to_docx({"title": "t"}, "앞 [표](file:///D:/x/a.csv) [위험](javascript:x)\n", tmp_path, tmp_path, tmp_path / "a.docx", False)
    d = docx.Document(str(out))
    assert "file:///D:/x/a.csv" in [r.target_ref for r in d.part.rels.values() if r.is_external]
    assert d.paragraphs[1].text == "앞 표 [위험](javascript:x)"
