"""파일 선택 창: 여러 개 고르기. 실제 창은 띄우지 않는다."""
from fastapi.testclient import TestClient

from app import osutil as OS


def test_pick_multiple_files(tmp_path, monkeypatch):
    from app.server import create_app
    cfg = {"records_dir": str(tmp_path / "records")}
    monkeypatch.setenv("RECORD_APP_CONFIG", str(tmp_path / "config.json"))
    got = []
    monkeypatch.setattr(OS, "pick_files_dialog", lambda initial: got.append(initial) or ["D:/a/1.xlsx", "D:/a/2 (1).pdf"])
    monkeypatch.setattr(OS, "pick_dialog", lambda kind, initial: f"one:{kind}")
    with TestClient(create_app(cfg)) as c:
        r = c.post("/api/pick", json={"kind": "file", "multiple": True, "initial": "D:/a"}).json()
        assert r == {"path": "D:/a/1.xlsx", "paths": ["D:/a/1.xlsx", "D:/a/2 (1).pdf"]} and got == ["D:/a"]
        assert c.post("/api/pick", json={"kind": "file"}).json() == {"path": "one:file"}
        assert c.post("/api/pick", json={"kind": "folder", "multiple": True}).json() == {"path": "one:folder"}
        monkeypatch.setattr(OS, "pick_files_dialog", lambda initial: [])
        assert c.post("/api/pick", json={"kind": "file", "multiple": True}).json() == {"path": "", "paths": []}


def test_mac_script_returns_all_paths(monkeypatch, tmp_path):
    seen = []
    monkeypatch.setattr(OS, "IS_MAC", True)
    monkeypatch.setattr(OS, "_osascript", lambda s: seen.append(s) or "/Users/a/1.xlsx\n/Users/a/\u1112\u116c.pdf")
    assert OS.pick_files_dialog(str(tmp_path)) == ["/Users/a/1.xlsx", "/Users/a/\ud68c.pdf"]  # NFD → NFC
    assert "multiple selections allowed" in seen[0] and "default location" in seen[0]
