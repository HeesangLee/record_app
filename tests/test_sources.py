"""다른 노트 저장소(읽기 전용) 테스트. 임시 폴더에 만든 git 저장소만 쓴다 (네트워크 없음)."""
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from app.sources import SourceError, Sources
from app.store import Store

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="git 없음")

PNG = b"\x89PNG\r\n\x1a\nfake"


def git(cwd, *args):
    subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True)


@pytest.fixture
def remote(tmp_path):
    """기록앱 형식 노트가 있는 원격(bare) 저장소, 브랜치 other-pc"""
    work = tmp_path / "work"
    (work / "notes").mkdir(parents=True)
    (work / "assets").mkdir()
    (work / "notes" / "20261124-1255_A사_회의.md").write_text(
        "---\nid: 20261124-1255\ntitle: A사 회의\ntags: [ProjA]\nupdated: 2026-11-24T13:00:00\n---\n\n"
        "- [ ] 견적 보내기 📅 2026-12-01\n\n![그림](../assets/a.png)\n", encoding="utf-8")
    (work / "notes" / "20261125-0900_2026-11-25_일지.md").write_text(
        "---\nid: 20261125-0900\ntitle: 2026-11-25 일지\ntype: 일지\ntags: [일지]\ndaily: 2026-11-25\n---\n\n## 메모\n- 다른 PC 메모\n",
        encoding="utf-8")
    (work / "assets" / "a.png").write_bytes(PNG)
    (work / "attachments").mkdir()
    (work / "attachments" / "견적 1차.xlsx").write_bytes(b"XLSX")
    ib = work / "inbox"
    ib.mkdir()
    (ib / "20261127 B사 회신.eml").write_bytes(
        "From: 김담당 <kim@b.example>\nTo: me@example.com\nSubject: 2차 점검 일정\nDate: Fri, 27 Nov 2026 10:00:00 +0900\n"
        "Content-Type: text/plain; charset=utf-8\n\n12월 둘째 주 가능합니다.\n".encode("utf-8"))
    (ib / "부품 목록.csv").write_text("품목,수량\n필터,2\n", encoding="utf-8")
    (ib / "통화 메모.txt").write_text("견적 다시 요청", encoding="utf-8")
    (ib / "견적서.xlsx").write_bytes(b"XLSX2")
    (ib / "사진.png").write_bytes(PNG)
    (work / "templates").mkdir()
    (work / "templates" / "빈문서.md").write_text("템플릿", encoding="utf-8")
    git(tmp_path, "init", "-q", "-b", "other-pc", str(work))
    git(work, "-c", "user.name=t", "-c", "user.email=t@example.com", "add", "-A")
    git(work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "첫 백업")
    bare = tmp_path / "remote.git"
    git(tmp_path, "clone", "-q", "--bare", str(work), str(bare))
    return {"url": str(bare), "work": work}


@pytest.fixture
def env(tmp_path, remote, monkeypatch):
    store = Store(tmp_path / "records")
    store.init()
    git(tmp_path, "init", "-q", str(store.root))  # 노트 백업을 쓰면 기록 폴더 자체가 git 저장소
    # 일부 환경(보안 설정·도구가 띄운 터미널)은 safe.bareRepository=explicit → 받아 둔 bare 저장소는 --git-dir 로만 열림
    monkeypatch.setenv("GIT_CONFIG_COUNT", "1")
    monkeypatch.setenv("GIT_CONFIG_KEY_0", "safe.bareRepository")
    monkeypatch.setenv("GIT_CONFIG_VALUE_0", "explicit")
    cfg = {"backup_remote": remote["url"]}
    src = Sources(store.root, cfg)
    yield store, src, cfg
    store.close()


def test_add_fetch_and_list_read_only(env, remote):
    store, src, cfg = env
    assert src.branches("") == ["other-pc"]
    s = src.add("다른 PC", "", "other-pc")  # 주소를 비우면 노트 백업 주소
    assert cfg["sources"][0]["url"] == remote["url"]
    st = src.fetch(s["key"])
    assert st["fetched"] and st["commit_msg"] == "첫 백업"
    items = src.list(s["key"])
    # 기록앱 형식이면 notes/·ai_outputs/ 만 문서 (templates 제외)
    assert {d["title"] for d in items} == {"A사 회의", "2026-11-25 일지"}
    assert [d["title"] for d in src.list(s["key"], "견적")] == ["A사 회의"]
    # 내 기록(인덱스)에는 들어가지 않는다 → 할 일·검색에 섞이지 않음
    assert store.todos()["count"] == 0
    assert not store.list_docs(q="견적")["items"]
    # 작업 폴더가 없는 저장소라 파일로 풀려 있지 않다
    gd = src.git_dir(s["key"])
    assert (gd / "HEAD").is_file() and not list(gd.rglob("*.md"))
    data, _ = src.file(s["key"], "assets/a.png")
    assert data == PNG
    with pytest.raises(SourceError):
        src.file(s["key"], "../x")
    with pytest.raises(SourceError):
        src.add("again", "", "other-pc")


def test_fetch_gets_new_commits(env, remote):
    _store, src, _cfg = env
    s = src.add("", "", "other-pc")
    src.fetch(s["key"])
    work = remote["work"]
    (work / "notes" / "20261126-1000_새_문서.md").write_text("---\nid: 20261126-1000\ntitle: 새 문서\n---\n\n본문\n", encoding="utf-8")
    git(work, "-c", "user.name=t", "-c", "user.email=t@example.com", "add", "-A")
    git(work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "둘째")
    git(work, "push", "-q", remote["url"], "other-pc")
    assert len(src.list(s["key"])) == 2  # 가져오기 전에는 그대로
    src.fetch(s["key"])
    assert len(src.list(s["key"])) == 3


def test_copy_into_my_notes_links_features(env):
    store, src, _cfg = env
    s = src.add("다른 PC", "", "other-pc")
    src.fetch(s["key"])
    path = "notes/20261124-1255_A사_회의.md"
    doc = src.copy(store, s["key"], path)
    assert doc["id"] == "20261124-1255" and doc["path"] == path
    # 복사하면 내 기록이 되어 할 일·검색에 나온다
    assert store.todos()["count"] == 1
    assert (store.root / "assets" / "a.png").read_bytes() == PNG
    assert "copied_from: 다른 PC (other-pc) / notes/" in (store.root / path).read_text(encoding="utf-8")
    assert src.copied_id(store, s["key"], path, "20261124-1255") == "20261124-1255"
    assert src.mark_copied(store, src.list(s["key"]), s["key"])  # 목록에 복사 표시
    with pytest.raises(SourceError) as e:
        src.copy(store, s["key"], path)
    assert e.value.status == 409


def test_copy_handles_id_file_and_daily_conflicts(env):
    store, src, _cfg = env
    # 내 기록에 같은 id(다른 문서)·같은 이름의 다른 그림·같은 날 일지가 이미 있음
    (store.root / "notes" / "20261124-1255_내_문서.md").write_text("---\nid: 20261124-1255\ntitle: 내 문서\n---\n\n내 것\n", encoding="utf-8")
    (store.root / "assets" / "a.png").write_bytes(b"mine")
    store.sync(force=True)
    store.daily("2026-11-25")
    s = src.add("다른 PC", "", "other-pc")
    src.fetch(s["key"])
    doc = src.copy(store, s["key"], "notes/20261124-1255_A사_회의.md")
    assert doc["id"] != "20261124-1255" and doc["copy_info"]["new_id"]
    assert (store.root / "assets" / "a.png").read_bytes() == b"mine"  # 내 그림은 그대로
    assert (store.root / "assets" / "a(2).png").read_bytes() == PNG
    assert "../assets/a%282%29.png" in doc["body"]
    d2 = src.copy(store, s["key"], "notes/20261125-0900_2026-11-25_일지.md")
    assert d2["copy_info"]["daily_dropped"] == "2026-11-25"
    assert store.find_daily("2026-11-25")["id"] != d2["id"]  # 그날 일지는 여전히 내 것


def test_remove_source_deletes_cache(env):
    _store, src, cfg = env
    s = src.add("", "", "other-pc")
    src.fetch(s["key"])
    src.remove(s["key"])
    assert cfg["sources"] == [] and not src.git_dir(s["key"]).exists()


def test_api_endpoints(tmp_path, remote, monkeypatch):
    import json

    from fastapi.testclient import TestClient

    from app.server import create_app
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(tmp_path / "rec2"), "backup_remote": remote["url"], "open_browser": False}),
                    encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    from app import config as C
    with TestClient(create_app(C.load())) as c:
        assert c.get("/api/sources/branches").json()["branches"] == ["other-pc"]
        r = c.post("/api/sources", json={"name": "다른 PC", "branch": "other-pc"}).json()
        key = r["key"]
        items = c.get(f"/api/sources/{key}/docs").json()["items"]
        assert len(items) == 2 and all(not d["copied_id"] for d in items)
        p = next(d["path"] for d in items if d["title"] == "A사 회의")
        assert "견적" in c.get(f"/api/sources/{key}/doc", params={"path": p}).json()["body"]
        assert c.get(f"/src-files/{key}/assets/a.png").content == PNG
        assert c.post(f"/api/sources/{key}/copy", json={"path": p}).status_code == 200
        assert c.post(f"/api/sources/{key}/copy", json={"path": p}).status_code == 409
        assert json.loads(conf.read_text(encoding="utf-8"))["sources"][0]["branch"] == "other-pc"
        assert c.delete(f"/api/sources/{key}").json()["ok"]


def test_open_copy_and_download_attachment(env, tmp_path, monkeypatch):
    store, src, _cfg = env
    s = src.add("다른 PC", "", "other-pc")
    src.fetch(s["key"])
    p = src.open_copy(s["key"], "attachments/견적 1차.xlsx")
    assert p.read_bytes() == b"XLSX" and p.is_relative_to(store.root / ".index" / "sources" / "open")
    assert not os.access(p, os.W_OK)  # 꺼낸 사본은 읽기 전용 표시
    assert src.open_copy(s["key"], "attachments/견적 1차.xlsx") == p  # 다시 열어도 됨 (덮어쓰기)
    with pytest.raises(SourceError):
        src.open_copy(s["key"], "attachments/없는.xlsx")


def test_api_open_and_download(tmp_path, remote, monkeypatch):
    import json

    from fastapi.testclient import TestClient

    from app import osutil
    from app.server import create_app
    opened = []
    monkeypatch.setattr(osutil, "open_path", lambda p: opened.append(p))
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(tmp_path / "rec3"), "backup_remote": remote["url"], "open_browser": False}),
                    encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    from app import config as C
    with TestClient(create_app(C.load())) as c:
        key = c.post("/api/sources", json={"branch": "other-pc"}).json()["key"]
        r = c.get(f"/src-files/{key}/attachments/%EA%B2%AC%EC%A0%81%201%EC%B0%A8.xlsx")
        assert r.content == b"XLSX" and "attachment" in r.headers["content-disposition"]
        assert "filename*=UTF-8''" in r.headers["content-disposition"]
        assert "attachment" in c.get(f"/src-files/{key}/assets/a.png?download=1").headers["content-disposition"]
        assert "content-disposition" not in c.get(f"/src-files/{key}/assets/a.png").headers  # 그림은 화면에
        r = c.post(f"/api/sources/{key}/open", json={"path": "attachments/견적 1차.xlsx"}).json()
        assert r["mode"] == "open" and opened and opened[0].name == "견적 1차.xlsx"
        assert c.post(f"/api/sources/{key}/open", json={"path": "../x"}).status_code == 400


def test_source_inbox_preview_and_copy(env, remote):
    from app.inbox import Inbox
    store, src, _cfg = env
    s = src.add("다른 PC", "", "other-pc")
    src.fetch(s["key"])
    items = {it["name"]: it for it in src.inbox_items(s["key"])}
    assert {k: v["kind"] for k, v in items.items()} == {
        "20261127 B사 회신.eml": "eml", "부품 목록.csv": "csv", "통화 메모.txt": "text", "견적서.xlsx": "other", "사진.png": "image"}
    assert items["20261127 B사 회신.eml"]["title"] == "2차 점검 일정"
    # 그 저장소의 inbox 는 문서 목록·내 inbox 에 섞이지 않음
    assert all(not d["path"].startswith("inbox/") for d in src.list(s["key"]))
    assert Inbox(store).items() == []
    r = src.inbox_preview(s["key"], "20261127 B사 회신.eml")
    assert "12월 둘째 주" in r["eml"]["body"] and r["url"].endswith("/inbox/20261127 B사 회신.eml")
    assert src.inbox_preview(s["key"], "부품 목록.csv")["rows"] == [["품목", "수량"], ["필터", "2"]]
    # 내 inbox 로 복사 → 내 inbox 에서 처리(옮기기·일지·버리기) 가능
    c = src.inbox_copy(store, s["key"], "견적서.xlsx")
    assert c == {"name": "견적서.xlsx", "existed": False}
    assert [it["name"] for it in Inbox(store).items()] == ["견적서.xlsx"]
    assert src.inbox_copy(store, s["key"], "견적서.xlsx")["existed"]  # 같은 내용이면 또 만들지 않음
    assert {it["name"]: bool(it["copied"]) for it in src.inbox_items(s["key"])}["견적서.xlsx"]
    moved = Inbox(store).move("견적서.xlsx", title="B사 견적")
    assert moved["title"] == "B사 견적"
    with pytest.raises(SourceError):
        src.inbox_preview(s["key"], "../x")
    # 원격에서 지운 파일은 다시 받으면 사라진다
    work = remote["work"]
    (work / "inbox" / "통화 메모.txt").unlink()
    git(work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", "정리")
    git(work, "push", "-q", remote["url"], "other-pc")
    src.fetch(s["key"])
    assert "통화 메모.txt" not in {it["name"] for it in src.inbox_items(s["key"])}


def test_copy_many(tmp_path, remote, monkeypatch):
    import json

    from fastapi.testclient import TestClient

    from app import config as C
    from app.server import create_app
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(tmp_path / "rec4"), "backup_remote": remote["url"], "open_browser": False}),
                    encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    with TestClient(create_app(C.load())) as c:
        key = c.post("/api/sources", json={"branch": "other-pc"}).json()["key"]
        paths = [d["path"] for d in c.get(f"/api/sources/{key}/docs").json()["items"]]
        c.post(f"/api/sources/{key}/copy", json={"path": paths[0]})
        r = c.post(f"/api/sources/{key}/copy-many", json={"paths": paths + ["notes/없음.md", paths[1]]}).json()
        assert [x["src"] for x in r["done"]] == [paths[1]] and r["done"][0]["id"]
        assert [x["src"] for x in r["skipped"]] == [paths[0]]  # 이미 복사함
        assert [x["src"] for x in r["failed"]] == ["notes/없음.md"]
        ib = c.post(f"/api/sources/{key}/inbox/copy-many", json={"paths": ["부품 목록.csv", "통화 메모.txt", "없음.txt"]}).json()
        assert sorted(x["name"] for x in ib["done"]) == ["부품 목록.csv", "통화 메모.txt"] and len(ib["failed"]) == 1
        assert sorted(x["name"] for x in c.get("/api/inbox").json()["items"]) == ["부품 목록.csv", "통화 메모.txt"]
