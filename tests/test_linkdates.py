"""링크 날짜(화면 표시용) 테스트. 임시 폴더만 쓴다."""
import datetime as dt
import json
import os
import time
from pathlib import Path

from app import linkdates as LD
from app.store import Store


def touch(p: Path, when: dt.datetime, data: bytes = b"x"):
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)
    os.utime(p, (when.timestamp(), when.timestamp()))


def test_folder_uses_newest_inside(tmp_path):
    f = tmp_path / "자료"
    touch(f / "a.txt", dt.datetime(2026, 11, 1, 9))
    touch(f / "sub" / "b.txt", dt.datetime(2026, 12, 3, 10))  # 안쪽 파일을 고침
    touch(f / ".hidden", dt.datetime(2026, 12, 9, 10))  # 숨김 파일은 안 셈
    os.utime(f, (dt.datetime(2026, 10, 1).timestamp(),) * 2)  # 폴더 자신의 시각은 오래됨
    r = LD.LinkDates().info_many({"f": f, "x": tmp_path / "없음.txt", "a": f / "a.txt"})
    assert r["f"]["kind"] == "folder" and r["f"]["updated"].startswith("2026-12-03T10") and not r["f"]["partial"]
    assert r["x"] == {"kind": "missing"}
    assert r["a"]["kind"] == "file" and r["a"]["size"] == 1 and r["a"]["updated"].startswith("2026-11-01")
    # 깊이·개수 제한을 넘으면 partial
    deep = tmp_path / "deep"
    touch(deep / "1" / "2" / "3" / "4.txt", dt.datetime(2026, 12, 4))
    assert LD.LinkDates().info_many({"d": deep})["d"]["partial"] is True
    empty = tmp_path / "빈폴더"
    empty.mkdir()
    assert LD.LinkDates().info_many({"e": empty})["e"]["empty"] is True


def test_cache_folders_only(tmp_path):
    p = tmp_path / "a.txt"
    touch(p, dt.datetime(2026, 11, 1))
    f = tmp_path / "f"
    touch(f / "b.txt", dt.datetime(2026, 11, 1))
    ld = LD.LinkDates()
    assert ld.info_many({"a": p})["a"]["updated"].startswith("2026-11-01")
    assert ld.info_many({"f": f})["f"]["updated"].startswith("2026-11-01")
    touch(p, dt.datetime(2026, 12, 1))
    touch(f / "b.txt", dt.datetime(2026, 12, 1))
    assert ld.info_many({"a": p})["a"]["updated"].startswith("2026-12-01")  # 파일은 늘 새로
    assert ld.info_many({"f": f})["f"]["updated"].startswith("2026-11-01")  # 폴더는 20초 동안 기억
    ld.cache.clear()
    assert ld.info_many({"f": f})["f"]["updated"].startswith("2026-12-01")


def test_store_links_info_and_relations(tmp_path):
    s = Store(tmp_path / "records")
    s.init()
    other = s.create("빈문서", "참고 노트")
    ext = tmp_path / "PC 자료"
    touch(ext / "견적.xlsx", dt.datetime(2026, 11, 20, 9))
    later = dt.datetime.now() + dt.timedelta(days=1)
    touch(ext / "새 사양.pdf", later)  # 노트를 고친 뒤 바뀐 파일
    me = s.create("빈문서", "정리 노트")
    links = [Path(other["path"]).name, (ext / "견적.xlsx").as_uri(), (ext / "새 사양.pdf").as_uri(), ext.as_uri(),
             "https://example.com", "#제목", (ext / "없음.docx").as_uri()]
    s.save(me["id"], {"body": "\n".join(f"[x]({u})" for u in links) + "\n"})
    r = s.links_info(me["id"], links)
    it = r["items"]
    assert it[links[0]]["kind"] == "doc" and it[links[0]]["id"] == other["id"] and it[links[0]]["created"]
    assert it[links[1]]["kind"] == "file" and it[links[1]]["newer"] is False
    assert it[links[2]]["newer"] is True  # 노트를 고친 뒤 바뀜
    assert it[links[3]]["kind"] == "folder" and it[links[3]]["newer"] is True  # 안쪽에 나중에 바뀐 파일
    assert links[4] not in it and links[5] not in it  # 웹·문서 안 위치는 뺀다
    assert it[links[6]]["kind"] == "missing"
    # md 는 바뀌지 않는다 (화면 표시용)
    assert "수정" not in (s.root / s.get_doc(me["id"])["path"]).read_text(encoding="utf-8")
    rel = s.relations(me["id"])
    files = {f["name"]: f for f in rel["files"]}
    assert files["견적.xlsx"]["updated"].startswith("2026-11-20") and files["새 사양.pdf"]["newer"] is True
    assert files["PC 자료"]["kind"] == "folder" and files["PC 자료"]["updated"]
    assert rel["outlinks"][0]["created"] and "newer" in rel["outlinks"][0]
    s.close()


def test_api_and_settings(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from app import config as C
    from app.server import create_app
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(tmp_path / "rec"), "open_browser": False}), encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    f = tmp_path / "a.txt"
    touch(f, dt.datetime(2026, 11, 2))
    with TestClient(create_app(C.load())) as c:
        d = c.post("/api/docs", json={"title": "노트"}).json()
        r = c.post(f"/api/docs/{d['id']}/links/info", json={"targets": [f.as_uri()]}).json()
        assert r["items"][f.as_uri()]["kind"] == "file" and r["note_updated"]
        assert c.get("/api/meta").json()["settings"]["link_dates"] == {"inline": "off", "format": "date", "newer_mark": True}
        s = c.put("/api/settings", json={"link_dates": {"inline": "both", "format": "relative", "newer_mark": False, "x": 1}}).json()
        assert s["link_dates"] == {"inline": "both", "format": "relative", "newer_mark": False}
        assert s["link_icons"] == {"notes": True, "web": True}  # 본문 링크 앞 아이콘: 기본 켬
        assert c.put("/api/settings", json={"link_icons": {"web": False, "x": 1}}).json()["link_icons"] == {"notes": True, "web": False}
        assert s["auto_symbols"] is True  # 글을 칠 때 기호로 바꾸기: 기본 켬
        assert c.put("/api/settings", json={"auto_symbols": False}).json()["auto_symbols"] is False
        assert s["link_style"] == {"color": True, "underline": "solid"}  # 본문 링크 모양: 기본은 파란색 + 밑줄
        put = lambda v: c.put("/api/settings", json={"link_style": v}).json()["link_style"]
        assert put({"color": False, "underline": "soft", "x": 1}) == {"color": False, "underline": "soft"}
        assert put({"underline": "이상한 값"}) == {"color": True, "underline": "solid"}
        c.put("/api/settings", json={"link_dates": {"inline": "이상한 값"}})
        assert c.get("/api/meta").json()["settings"]["link_dates"]["inline"] == "off"
    assert json.loads(conf.read_text(encoding="utf-8"))["link_dates"]["inline"] == "off"
    time.sleep(0)
