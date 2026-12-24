"""맥에서 풀어쓴 형태(NFD)로 남은 한글 파일 이름: 링크(완성형)와 같은 파일로 본다."""
import os
import time
import unicodedata

import pytest

from app.store import Store


def nfd(s):
    return unicodedata.normalize("NFD", s)


@pytest.fixture
def store(tmp_path):
    s = Store(tmp_path / "records")
    s.init()
    yield s
    s.close()


@pytest.fixture
def same_name(tmp_path):
    """두 형태를 같은 이름으로 보는 디스크(맥)에서만"""
    (tmp_path / nfd("가")).write_text("x", encoding="utf-8")
    if not (tmp_path / "가").exists():
        pytest.skip("완성형·풀어쓴 이름을 다른 파일로 보는 디스크")


def old_file(p):
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(b"x")
    t = time.time() - 5 * 86400
    os.utime(p, (t, t))


def note(s, title, body):
    d = s.create("빈문서", title, "notes")
    s.save(d["id"], {"body": body})
    return s.get_doc(d["id"])


def test_used_attachment_is_not_unused(store):
    att, img = store.root / "attachments" / nfd("견적서.xlsx"), store.root / "assets" / nfd("그림.png")
    free = store.root / "attachments" / nfd("안씀.txt")
    for p in (att, img, free):
        old_file(p)
    note(store, "첨부", "[견적](../attachments/견적서.xlsx)\n\n![](../assets/그림.png)\n")
    items = store.unused_files()["items"]
    assert [unicodedata.normalize("NFC", x["name"]) for x in items] == ["안씀.txt"]
    r = store.trash_files(["attachments/" + nfd("견적서.xlsx"), items[0]["rel"]])
    assert att.exists() and not free.exists()
    assert len(r["moved"]) == 1 and r["skipped"][0]["reason"] == "문서에서 사용 중"


def test_trashed_note_files(store):
    old_file(store.root / "attachments" / nfd("견적서.xlsx"))
    d = note(store, "첨부", "[견적](../attachments/견적서.xlsx)\n")
    assert len(store.exclusive_files(store.delete(d["id"])["name"])) == 1


def test_note_with_nfd_name(store, same_name):
    name = "20261220-0900_들어온_노트.md"
    (store.root / "notes" / nfd(name)).write_text("---\nid: 20261220-0900\ntitle: 들어온 노트\n---\n\n글\n", encoding="utf-8")
    store.sync(force=True)
    src = note(store, "링크", f"[들어온 노트]({name})\n")
    assert store.get_doc("20261220-0900")["path"] == "notes/" + name
    rel = store.relations(src["id"])
    assert [x["id"] for x in rel["outlinks"]] == ["20261220-0900"] and not rel["missing"]
    assert [x["id"] for x in store.backlinks("20261220-0900")] == [src["id"]]
    assert store.sync(force=True) == 0  # 이름 때문에 매번 다시 색인하지 않음
    store.save("20261220-0900", {"title": "바뀐 제목"})
    assert store.get_doc(src["id"])["body"].strip() == "[바뀐 제목](20261220-0900_바뀐_제목.md)"


def test_distinct_files_keep_real_name(store, same_name, monkeypatch):
    """두 형태를 다른 파일로 보는 디스크에서는 실제 이름 그대로 (고치면 열리지 않음)"""
    p = store.root / "attachments" / nfd("견적서.xlsx")
    old_file(p)
    monkeypatch.setattr(type(p), "samefile", lambda a, b: False)
    assert store.rel(p) == "attachments/" + nfd("견적서.xlsx")
