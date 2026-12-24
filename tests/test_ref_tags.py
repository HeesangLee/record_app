"""참조 노트까지 태그 넣기: 참조 따라가기(ref_tree)와 수정일을 안 바꾸는 태그 넣기·빼기(change_tags)."""
import pytest

from app.store import Store


@pytest.fixture
def store(tmp_path):
    s = Store(tmp_path / "records")
    s.init()
    yield s
    s.close()


OLD = "2026-01-02T03:04:05"


def note(s, n, links=(), tags="[]", folder="notes", extra=""):
    """n = 파일 번호이자 제목. links = 참조할 (폴더, 번호)"""
    body = "\n".join(f"- [{x}](../{f}/20260102-{x}.md)" for f, x in links)
    p = s.root / folder / f"20260102-{n}.md"
    p.write_text(f"---\nid: 20260102-{n}\ntitle: 노트{n}\ntags: {tags}\n{extra}created: {OLD}\nupdated: {OLD}\n---\n{body}\n", encoding="utf-8")
    return f"20260102-{n}"


def N(*xs):
    return [("notes", x) for x in xs]


def test_tree_levels_cycle_and_special(store):
    a = note(store, "0001", N("0002", "0003", "0004", "9999") + [("ai_outputs", "0007")])
    note(store, "0002", N("0005", "0001", "0003"))        # 되돌아오는 참조, 이미 나온 노트
    note(store, "0003", N("0005"))
    note(store, "0004", N("0006"), tags="[일지]")          # 일지 안의 참조는 따라가지 않음
    note(store, "0005", N("0001"))
    note(store, "0006")
    note(store, "0007", folder="ai_outputs")
    note(store, "0008", N("0001"))                         # 나를 참조하는 노트는 대상이 아님
    r = store.ref_tree(a)
    assert [(d["id"][-1], d["depth"]) for d in r["items"]] == [("1", 0), ("2", 1), ("3", 1), ("4", 1), ("7", 1), ("5", 2)]
    by = {d["id"][-1]: d for d in r["items"]}
    assert by["5"]["from"] == ["노트0002", "노트0003"] and by["3"]["from"] == ["노트0001"]
    assert by["4"]["special"] and by["7"]["ai"] and not by["2"]["special"]
    assert not r["truncated"]
    # 일지에서 시작하면 그 일지의 참조는 따라간다
    assert [d["id"][-1] for d in store.ref_tree("20260102-0004")["items"]] == ["4", "6"]


def test_tree_limit(store):
    a = note(store, "0001", N(*[f"{i:04d}" for i in range(2, 8)]))
    for i in range(2, 8):
        note(store, f"{i:04d}")
    r = store.ref_tree(a, max_docs=3)
    assert len(r["items"]) == 4 and r["truncated"]
    assert not store.ref_tree(a, max_docs=6)["truncated"]


def test_change_keeps_dates_and_undo(store):
    a, b = note(store, "0001", N("0002")), note(store, "0002", tags="[ProjA]")
    plain = store.root / "notes" / "외부 메모.md"
    plain.write_text("머리말 없는 글\n", encoding="utf-8")
    store.sync(force=True)
    c = next(d for d in store.list_docs()["items"] if d["path"].endswith("외부 메모.md"))
    r = store.change_tags([{"id": x, "add": ["#ProjA", " A사 ", "ProjA"]} for x in (a, b, c["id"], "없는-문서")])
    assert [x["added"] for x in r["done"]] == [["ProjA", "A사"], ["A사"], ["ProjA", "A사"]]
    assert [x["id"] for x in r["failed"]] == ["없는-문서"]
    assert store.get_doc(b)["tags"] == ["ProjA", "A사"]
    assert store.get_doc(a)["updated"] == OLD
    assert store.get_doc(c["id"])["updated"] == c["updated"] and plain.read_text(encoding="utf-8").endswith("머리말 없는 글\n")
    r = store.change_tags([{"id": x["id"], "remove": x["added"]} for x in r["done"]])  # 되돌리기
    assert store.get_doc(a)["tags"] == [] and store.get_doc(b)["tags"] == ["ProjA"]


def test_api(tmp_path, monkeypatch):
    monkeypatch.setenv("RECORD_APP_CONFIG", str(tmp_path / "config.json"))
    from fastapi.testclient import TestClient

    from app import config as C
    from app.server import create_app
    with TestClient(create_app(dict(C.DEFAULTS, records_dir=str(tmp_path / "rec"), open_browser=False))) as c:
        i = c.post("/api/docs", json={"template": "빈문서", "title": "가"}).json()["id"]
        f = next((tmp_path / "rec" / "notes").glob("*.md"))
        f.write_text(f.read_text(encoding="utf-8").replace(c.get(f"/api/docs/{i}").json()["updated"], OLD), encoding="utf-8")
        assert [d["id"] for d in c.get(f"/api/docs/{i}/ref-tree").json()["items"]] == [i]
        assert c.get("/api/docs/none/ref-tree").status_code == 404
        r = c.post("/api/docs/tags", json={"changes": [{"id": i, "add": ["ProjA"]}]}).json()
        assert r["done"] == [{"id": i, "added": ["ProjA"], "removed": []}]
        c.post("/api/docs/bulk", json={"ids": [i], "action": "tag_add", "value": "A사"})  # 목록에서 넣어도 수정일 그대로
        d = c.get(f"/api/docs/{i}").json()
        assert d["tags"] == ["ProjA", "A사"] and d["updated"] == OLD
