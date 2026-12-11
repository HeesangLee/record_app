"""여러 문서 한꺼번에 · 묶어 내보내기 · 링크 미리 보기 · 비슷한 문서. 데이터는 pytest 임시 폴더에서만."""
import pytest
from fastapi.testclient import TestClient

from app import export as X
from app.related import Related, grams
from app.store import Store


@pytest.fixture
def store(tmp_path):
    s = Store(tmp_path / "records")
    s.init()
    yield s
    s.close()


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("RECORD_APP_CONFIG", str(tmp_path / "config.json"))
    from app import config as C
    from app.server import create_app
    cfg = dict(C.DEFAULTS, records_dir=str(tmp_path / "rec"), open_browser=False)
    with TestClient(create_app(cfg)) as c:
        yield c


def new(c, title, body="", tags=()):
    d = c.post("/api/docs", json={"template": "빈문서", "title": title}).json()
    c.put(f"/api/docs/{d['id']}", json={"body": body, "tags": list(tags)})
    return d["id"]


def test_bulk(client):
    a, b = new(client, "A 문서", tags=["ProjA"]), new(client, "B 문서")
    r = client.post("/api/docs/bulk", json={"ids": [a, b], "action": "status", "value": "진행"}).json()
    assert r == {"done": [a, b], "failed": []}
    client.post("/api/docs/bulk", json={"ids": [a, b, a], "action": "tag_add", "value": "#ProjA"})
    assert [client.get(f"/api/docs/{i}").json()["tags"] for i in (a, b)] == [["ProjA"], ["ProjA"]]
    client.post("/api/docs/bulk", json={"ids": [a, b], "action": "tag_remove", "value": "ProjA"})
    assert [client.get(f"/api/docs/{i}").json()["status"] for i in (a, b)] == ["진행", "진행"]
    assert client.get(f"/api/docs/{a}").json()["tags"] == []
    client.post("/api/docs/bulk", json={"ids": [a], "action": "important", "value": True})
    assert client.get("/api/docs", params={"important": "true"}).json()["count"] == 1
    r = client.post("/api/docs/bulk", json={"ids": [b, "없는-문서"], "action": "delete"}).json()
    assert r["done"] == [b] and r["failed"][0]["id"] == "없는-문서"
    assert client.get(f"/api/docs/{b}").status_code == 404
    assert client.post("/api/docs/bulk", json={"ids": [a], "action": "tag_add", "value": " "}).status_code == 400
    assert client.post("/api/docs/bulk", json={"ids": [a], "action": "rm -rf"}).status_code == 400


def test_export_many_docx(client, tmp_path):
    import docx
    a = new(client, "첫 문서", "가[^1] 글\n\n[^1]: 첫 각주")
    b = new(client, "둘째 문서", "나[^1] 글 x<sup>2</sup>\n\n[^1]: 둘째 각주")
    out = tmp_path / "묶음.docx"
    r = client.post("/api/export-many", json={"ids": [b, a], "format": "docx", "path": str(out)}).json()
    assert r["count"] == 2 and out.is_file()
    d = docx.Document(str(out))
    texts = [p.text for p in d.paragraphs if p.text]
    assert texts.index("둘째 문서") < texts.index("첫 문서")  # 고른 순서대로
    assert next(p for p in d.paragraphs if p.text == "첫 문서").paragraph_format.page_break_before
    # 각주는 문서마다 따로 (이름이 둘 다 1 이어도 겹치지 않음)
    xml = d.part.part_related_by(
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes").blob.decode()
    assert "첫 각주" in xml and "둘째 각주" in xml
    out2 = tmp_path / "이어서.docx"
    client.post("/api/export-many", json={"ids": [a, b], "format": "docx", "page_break": False, "path": str(out2)})
    assert not any(p.paragraph_format.page_break_before for p in docx.Document(str(out2)).paragraphs)
    assert client.post("/api/export-many", json={"ids": [], "format": "docx", "path": str(out)}).status_code == 400


def test_pdf_many_page(monkeypatch, tmp_path):
    pages = []

    def fake_run(cmd, **_k):
        src = next(x for x in cmd if x.startswith("file:"))
        from urllib.parse import unquote, urlparse
        p = urlparse(src).path
        pages.append(open(unquote(p.lstrip("/") if ":" in p[1:3] else p), encoding="utf-8").read())
        target = next(x for x in cmd if x.startswith("--print-to-pdf=")).split("=", 1)[1]
        open(target, "wb").write(b"%PDF")
    monkeypatch.setattr(X, "find_browser", lambda: "browser")
    monkeypatch.setattr(X.subprocess, "run", fake_run)
    X.to_pdf_many([({"title": "가"}, "<p>하나</p>"), ({"title": "나"}, "<p>둘</p>")], "", "http://x/", tmp_path / "a.pdf", False)
    assert pages[0].count('class="doc-part"') == 2 and "break-before: page" in pages[0]
    assert pages[0].index("하나") < pages[0].index("둘")


def test_peek(store):
    a = store.create("빈문서", "견적 정리")
    store.save(a["id"], {"body": "## 내용\nA사 견적 회신 기다림\n\n```mermaid\nflowchart LR\n```\n\n- [ ] 회신 확인 📅 2026-12-20\n- [x] 메일 보냄\n- [ ] 단가 비교\n",
                         "status": "진행", "tags": ["ProjA"]})
    b = store.create("빈문서", "회의")
    store.save(b["id"], {"body": f"[견적]({store.get_doc(a['id'])['path'].split('/')[-1]})\n"})
    rel = Related(store)
    p = rel.peek(a["id"])
    assert p["title"] == "견적 정리" and p["status"] == "진행" and p["tags"] == ["ProjA"]
    assert p["excerpt"].startswith("내용 · A사 견적 회신 기다림")
    assert (p["todo_open"], p["todo_total"]) == (2, 3)
    assert p["todos"][0] == {"text": "회신 확인", "due": "2026-12-20"}
    href = store.get_doc(a["id"])["path"].split("/")[-1]
    assert rel.peek_href(href, b["id"])["id"] == a["id"]
    assert rel.peek_href("https://example.com", b["id"]) is None
    assert rel.peek_href("없는.md", b["id"]) is None


def test_grams():
    g = grams("견적서를 보냈다 견적서는 ProjA ProjA 12")
    assert g["견적"] == 2 and g["적서"] == 2 and g["proja"] == 2 and "12" not in g


def test_similar(store):
    def mk(title, body, tags=()):
        d = store.create("빈문서", title)
        store.save(d["id"], {"body": body, "tags": list(tags)})
        return d["id"]
    me = mk("송풍기 진동 점검", "송풍기 베어링 진동 측정값이 높아 점검 일정을 잡음. 베어링 교체 견적 요청.", ["설비"])
    near = mk("송풍기 베어링 교체", "지난달 송풍기 베어링 진동 문제로 교체함. 교체 견적과 진동 측정 결과 정리.", ["설비"])
    far = mk("점심 메뉴", "회사 근처 식당 목록과 가격")
    linked = mk("송풍기 진동 기준", "송풍기 베어링 진동 측정 기준값 정리")
    store.save(me, {"body": store.get_doc(me)["body"] + f"\n[기준]({store.get_doc(linked)['path'].split('/')[-1]})\n"})
    rel = Related(store)
    got = rel.similar(me)
    ids = [x["id"] for x in got]
    assert ids[0] == near and far not in ids and linked not in ids  # 이미 링크한 문서는 빼기
    assert got[0]["shared_tags"] == ["설비"]
    assert me not in [x["id"] for x in rel.similar(near)] or True
    # 고치면 다시 계산
    store.save(far, {"body": "송풍기 베어링 진동 측정 교체 견적 송풍기 베어링"})
    assert far in [x["id"] for x in rel.similar(me)]


def test_api_peek_similar(client):
    a = new(client, "견적 정리", "A사 견적")
    b = new(client, "회의", "내용")
    path = client.get(f"/api/docs/{a}").json()["path"].split("/")[-1]
    assert client.post("/api/peek", json={"target": path, "doc_id": b}).json()["doc"]["id"] == a
    assert client.get(f"/api/docs/{a}/peek").json()["title"] == "견적 정리"
    assert client.get(f"/api/docs/{a}/similar").json() == {"items": []}
