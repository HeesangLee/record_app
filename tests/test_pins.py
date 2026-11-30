"""사이드바 📌 고정(태그·사람)은 이 PC 설정(config.json)에 저장된다."""
import json


def test_pinned_tags_people_saved(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from app import config as C
    from app.server import create_app
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(tmp_path / "rec"), "open_browser": False}), encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    with TestClient(create_app(C.load())) as c:
        s = c.get("/api/meta").json()["settings"]
        assert s["pinned_tags"] == [] and s["pinned_people"] == []
        r = c.put("/api/settings", json={"pinned_tags": ["ProjA", " ProjA ", "", "A사"], "pinned_people": ["@김과장", "이대리"]}).json()
        assert r["pinned_tags"] == ["ProjA", "A사"]  # 빈 값·겹침 빼고 순서 유지
        assert r["pinned_people"] == ["김과장", "이대리"]  # 앞의 @ 는 뗀다
        r = c.put("/api/settings", json={"show_summary": True}).json()  # 다른 설정을 바꿔도 고정은 그대로
        assert r["pinned_tags"] == ["ProjA", "A사"]
    saved = json.loads(conf.read_text(encoding="utf-8"))
    assert saved["pinned_tags"] == ["ProjA", "A사"] and saved["pinned_people"] == ["김과장", "이대리"]
