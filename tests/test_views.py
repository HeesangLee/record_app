"""문서를 본 기록(.index/views.db) 테스트."""
import datetime as dt
import json

from app.views import Views

T0 = dt.datetime(2026, 11, 30, 9, 0, 0)  # 월요일


def test_record_dedup_and_stats(tmp_path):
    v = Views(tmp_path)
    assert v.record("a", T0) is True
    assert v.record("a", T0 + dt.timedelta(minutes=10)) is False  # 30분 안에 다시 봄 → 세지 않음
    assert v.record("a", T0 + dt.timedelta(minutes=45)) is True
    v.record("a", T0 - dt.timedelta(days=7))   # 지난주
    v.record("a", T0 - dt.timedelta(days=40))  # 30일 넘음, 12주 안
    v.record("a", T0 - dt.timedelta(days=200))  # 12주 밖
    s = v.stats("a", T0.date())
    assert s["n30"] == 3 and s["total"] == 5
    assert s["weeks"][-1] == 2 and s["weeks"][-2] == 1 and sum(s["weeks"]) == 4 and len(s["weeks"]) == 12
    assert s["last"].startswith("2026-11-30T09:45")  # 마지막으로 본 때 (가장 최근 기록)
    assert v.stats("없음", T0.date()) == {"n30": 0, "total": 0, "last": "", "weeks": [0] * 12}
    v.close()


def test_summary_score_prefers_recent(tmp_path):
    v = Views(tmp_path)
    for i in range(3):
        v.record("old", T0 - dt.timedelta(days=60, hours=i))
    v.record("new", T0)
    sm = v.summary(T0.date())
    assert sm["new"]["score"] > sm["old"]["score"]  # 최근 한 번 > 두 달 전 세 번
    assert sm["old"]["n30"] == 0 and sm["new"]["n30"] == 1
    v.forget("new")
    assert "new" not in v.summary(T0.date())
    v.close()


def test_api(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from app import config as C
    from app.server import create_app
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(tmp_path / "rec"), "open_browser": False}), encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    with TestClient(create_app(C.load())) as c:
        a = c.post("/api/docs", json={"title": "연락처"}).json()
        b = c.post("/api/docs", json={"title": "B사 이슈"}).json()
        daily = c.get("/api/daily?create=true").json()["doc"]
        r = c.post(f"/api/docs/{a['id']}/view").json()
        assert r["counted"] and r["views"]["n30"] == 1
        assert c.post(f"/api/docs/{a['id']}/view").json()["counted"] is False
        c.post(f"/api/docs/{daily['id']}/view")
        assert c.post("/api/docs/없는문서/view").status_code == 404
        assert c.get(f"/api/docs/{a['id']}").json()["views"]["n30"] == 1
        items = c.get("/api/docs?sort=views").json()["items"]
        assert items[0]["id"] in (a["id"], daily["id"]) and items[0]["views30"] == 1
        assert {it["id"]: it["views30"] for it in items}[b["id"]] == 0
        assert c.get("/api/docs?sort=viewed").json()["items"][-1]["last_view"] == ""
        ov = c.get("/api/views").json()
        assert [d["id"] for d in ov["frequent"]] == [a["id"]]  # 일지는 자주 보는 문서에서 뺌
        assert ov["scores"][a["id"]] > 0
        # 오래 안 본 진행 중 문서: 기준 0일이면 진행 문서가 나온다
        c.put(f"/api/docs/{b['id']}", json={"status": "진행", "force": True})
        assert [d["id"] for d in c.get("/api/views?stale_days=-1").json()["stale"]] == [b["id"]]
        assert c.get("/api/views").json()["stale"] == []
        assert (tmp_path / "rec" / ".index" / "views.db").is_file()
