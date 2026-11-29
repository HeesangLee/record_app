"""기록 폴더 밖 md 읽기 전용 보기 테스트 (임시 폴더만 사용)."""
import json
from pathlib import Path

import pytest

from app.extmd import ExtError, ExtMd, dir_key, from_key
from app.store import Store

PNG = b"\x89PNG\r\n\x1a\nfake"


@pytest.fixture
def env(tmp_path):
    store = Store(tmp_path / "records")
    store.init()
    ext = tmp_path / "참고 자료"
    (ext / "img").mkdir(parents=True)
    (ext / "img" / "a.png").write_bytes(PNG)
    (ext / "견적.xlsx").write_bytes(b"XLSX")
    (ext / "설명.md").write_text("# 장비 설명서\n\n- [ ] 점검 📅 2026-12-01\n\n![그림](img/a.png)\n\n[견적](견적.xlsx) [다른 문서](다른.md)\n",
                                encoding="utf-8")
    (ext / "다른.md").write_text("---\ntitle: 다른 문서\ntags: [B사]\n---\n\n본문\n", encoding="utf-8")
    yield store, ExtMd(store), ext
    store.close()


def test_dir_key_roundtrip():
    assert dir_key(Path("/Users/a/b")) == "Users/a/b" and from_key("Users/a/b") == Path("/Users/a/b")
    assert from_key("D:/Work/x").as_posix().startswith("D:")
    assert from_key("UNC/srv/share/x").as_posix() == "//srv/share/x"


def test_read_external_md_read_only(env):
    store, ext, folder = env
    d = store.create(title="참고 링크")
    rel = "../../" + folder.name + "/설명.md"  # notes/ 기준 상대 링크
    r = ext.read(rel, d["id"])
    assert r["title"] == "장비 설명서" and "점검" in r["body"] and r["dir"] == str(folder.resolve())
    assert r["copied_id"] == ""
    # file:// 링크도
    assert ext.read((folder / "설명.md").as_uri(), None)["title"] == "장비 설명서"
    # 밖 md 안의 상대 링크는 그 md 폴더 기준
    assert ext.read("다른.md", None, r["dir"])["title"] == "다른 문서"
    # 그림만 보여 준다
    assert ext.image(r["dir_key"] + "/img/a.png").read_bytes() == PNG
    with pytest.raises(ExtError):
        ext.image(r["dir_key"] + "/견적.xlsx")
    # 할 일·검색에 섞이지 않음, 원본은 그대로
    assert store.todos()["count"] == 0
    assert "점검" in (folder / "설명.md").read_text(encoding="utf-8")


def test_read_errors_and_in_records(env):
    store, ext, folder = env
    with pytest.raises(ExtError) as e:
        ext.read(str(folder / "없음.md"))
    assert e.value.status == 404
    with pytest.raises(ExtError):
        ext.read(str(folder / "견적.xlsx"))
    d = store.create(title="내 문서")
    r = ext.read(str(store.root / d["path"]))
    assert r == {"in_records": True, "id": d["id"]}


def test_copy_external_md(env):
    store, ext, folder = env
    p = str((folder / "설명.md").resolve())
    doc = ext.copy(p)
    assert doc["path"].startswith("notes/") and doc["title"] == "장비 설명서"
    assert store.todos()["count"] == 1  # 복사하면 연동
    assert (store.root / "assets" / "a.png").read_bytes() == PNG
    assert (store.root / "attachments" / "견적.xlsx").read_bytes() == b"XLSX"
    body = doc["body"]
    assert "../assets/a.png" in body and "../attachments/견적.xlsx" in body and "(다른.md)" in body
    assert "copied_from: 외부 파일 /" in (store.root / doc["path"]).read_text(encoding="utf-8")
    assert ext.read(p)["copied_id"] == doc["id"]
    with pytest.raises(ExtError) as e:
        ext.copy(p)
    assert e.value.status == 409
    assert json.loads((store.root / ".index" / "ext_copied.json").read_text(encoding="utf-8"))[p] == doc["id"]


def test_api(tmp_path, env, monkeypatch):
    from fastapi.testclient import TestClient

    from app import config as C
    from app.server import create_app
    store, _ext, folder = env
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(tmp_path / "rec2"), "open_browser": False}), encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    with TestClient(create_app(C.load())) as c:
        r = c.post("/api/extmd", json={"target": (folder / "설명.md").as_uri()}).json()
        assert r["title"] == "장비 설명서"
        img = "/ext-files/" + "/".join(__import__("urllib.parse").parse.quote(s) for s in (r["dir_key"] + "/img/a.png").split("/"))
        assert c.get(img).content == PNG
        assert c.post("/api/extmd", json={"target": str(folder / "없음.md")}).status_code == 404
        d = c.post("/api/extmd/copy", json={"path": r["path"]}).json()
        assert d["title"] == "장비 설명서"
