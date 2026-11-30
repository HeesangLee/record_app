"""링크된 바깥 파일 → attachments/ 사본 ('📎 사본' 줄은 화면이 넣음)."""
import json

from app.store import Store


def test_copy_link_target(tmp_path, monkeypatch):
    s = Store(tmp_path / "rec")
    s.init()
    d = s.create("빈문서", "견적 검토")
    out = tmp_path / "공유" / "견적서 v3.xlsx"
    out.parent.mkdir()
    out.write_bytes(b"xlsx-1")
    r = s.copy_link_target(str(out), d["id"])
    assert r["reused"] is False and r["rel"] == "attachments/견적서 v3.xlsx" and r["link"].startswith("../attachments/")
    assert (s.root / r["rel"]).read_bytes() == b"xlsx-1"
    # 같은 내용이면 새로 만들지 않고 그 사본을, 이름만 같고 내용이 다르면 (2)
    assert s.copy_link_target(out.as_uri(), d["id"])["reused"] is True
    out.write_bytes(b"xlsx-2")
    r2 = s.copy_link_target(str(out), d["id"])
    assert r2["reused"] is False and r2["name"] == "견적서 v3(2).xlsx"
    # 막는 것: 없는 파일·폴더, 실행 파일, 이미 첨부인 것
    import pytest

    from app.store import StoreError
    for bad in (str(tmp_path / "없음.xlsx"), str(out.parent), "../attachments/견적서 v3.xlsx"):
        with pytest.raises(StoreError):
            s.copy_link_target(bad, d["id"])
    exe = out.parent / "설치.exe"
    exe.write_bytes(b"MZ")
    with pytest.raises(StoreError):
        s.copy_link_target(str(exe), d["id"])
    # 큰 파일은 먼저 확인
    monkeypatch.setattr(Store, "COPY_WARN_BYTES", 3)
    assert s.copy_link_target(str(out), d["id"]) == {"need_confirm": True, "size": 6}
    assert s.copy_link_target(str(out), d["id"], confirm=True)["reused"] is True
    monkeypatch.setattr(Store, "COPY_MAX_BYTES", 5)
    with pytest.raises(StoreError):
        s.copy_link_target(str(out), d["id"], confirm=True)
    s.close()


def test_copy_link_api(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from app import config as C
    from app.server import create_app
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(tmp_path / "rec"), "open_browser": False}), encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    f = tmp_path / "보고서.pdf"
    f.write_bytes(b"%PDF")
    with TestClient(create_app(C.load())) as c:
        d = c.post("/api/docs", json={"title": "회의"}).json()
        r = c.post(f"/api/docs/{d['id']}/links/copy", json={"target": str(f)}).json()
        assert r["name"] == "보고서.pdf" and r["link"] == "../attachments/보고서.pdf"
        assert c.post(f"/api/docs/{d['id']}/links/copy", json={"target": str(tmp_path / "x.pdf")}).status_code == 404
