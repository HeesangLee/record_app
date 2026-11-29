"""로컬 기록(.index/history) 테스트."""
import datetime as dt
import json

from app.history import History

T0 = dt.datetime(2026, 11, 29, 10, 0, 0)


def test_observe_throttle_force_and_bulk(tmp_path):
    h = History(tmp_path)
    assert h.observe("a", "v1", now=T0) is False  # 처음 본 내용은 기준만
    assert h.observe("a", "v2", now=T0 + dt.timedelta(minutes=1)) is True  # 첫 고침 → v1 판
    assert h.observe("a", "v3", now=T0 + dt.timedelta(minutes=2)) is False  # 5분 안 → 안 남김
    assert h.observe("a", "v4", reason="replace_all", now=T0 + dt.timedelta(minutes=3)) is True  # 모두 바꾸기 전은 꼭
    assert h.observe("a", "v4", now=T0 + dt.timedelta(minutes=30)) is False  # 그대로면 아무것도
    big = "x" * 2000
    h.observe("a", big, now=T0 + dt.timedelta(minutes=31))
    assert h.observe("a", "짧음", now=T0 + dt.timedelta(minutes=32)) is True  # 크게 지움 → 5분 안이라도
    items = h.list("a")
    assert [x["reason"] for x in items] == ["bulk", "edit", "replace_all", "edit"]
    assert [h.get("a", x["ts"]) for x in items] == [big, "v4", "v3", "v1"]
    assert items[0]["label"] == "크게 지우기 전"


def test_prune_thinning(tmp_path):
    h = History(tmp_path)
    now = T0  # 11-29 10:00
    h.observe("a", "v0", now=now - dt.timedelta(days=45))
    ago = [dt.timedelta(days=40), dt.timedelta(days=20, hours=3), dt.timedelta(days=20, hours=1),
           dt.timedelta(days=3, minutes=40), dt.timedelta(days=3, minutes=10), dt.timedelta(hours=2), dt.timedelta(hours=1)]
    for i, a in enumerate(ago):  # 판은 '바뀌는 때'에 남는다 → 이 시각들에 하나씩
        h.observe("a", f"v{i + 1}", reason="restore", now=now - a)
    h._prune("a", now)
    times = [dt.datetime.fromisoformat(x["date"]) for x in h.list("a")]
    days = lambda t: (now - t).days  # noqa: E731
    assert not [t for t in times if days(t) >= 30]  # 30일 넘은 판은 지움
    assert len([t for t in times if days(t) == 20]) == 1  # 20일 전은 하루에 하나
    assert len([t for t in times if days(t) == 3]) == 1  # 3일 전 같은 시간대(09시)는 하나
    assert len([t for t in times if t.date() == now.date()]) == 2  # 오늘은 모두


def test_store_and_api(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from app import config as C
    from app.server import create_app
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(tmp_path / "rec"), "open_browser": False}), encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    with TestClient(create_app(C.load())) as c:
        d = c.post("/api/docs", json={"title": "회의"}).json()
        did = d["id"]
        c.put(f"/api/docs/{did}", json={"body": "첫 내용\n"})
        c.put(f"/api/docs/{did}", json={"body": "모두 바꾼 내용\n", "reason": "replace_all"})
        h = c.get(f"/api/docs/{did}/history").json()
        loc = [x for x in h["items"] if x["kind"] == "local"]
        assert h["enabled"] and loc[0]["msg"] == "모두 바꾸기 전"
        v = c.get(f"/api/docs/{did}/local/{loc[0]['ts']}").json()
        assert "첫 내용" in v["body"] and {"t": "-", "s": "첫 내용"} in v["diff"]
        # 앱 밖에서 파일을 고침 → 다음에 읽을 때 바뀌기 전 판이 남는다
        p = tmp_path / "rec" / c.get(f"/api/docs/{did}").json()["path"]
        p.write_text(p.read_text(encoding="utf-8").replace("모두 바꾼 내용", "AI가 고친 내용"), encoding="utf-8")
        import os
        import time
        os.utime(p, (time.time() + 5, time.time() + 5))
        time.sleep(1.6)  # 서버는 1.5초에 한 번 폴더를 다시 본다
        c.get("/api/docs?q=")  # 목록을 읽으며 바뀐 파일을 알아챔
        loc = [x for x in c.get(f"/api/docs/{did}/history").json()["items"] if x["kind"] == "local"]
        assert loc[0]["msg"] == "앱 밖에서 바뀌기 전"
        assert "모두 바꾼 내용" in c.get(f"/api/docs/{did}/local/{loc[0]['ts']}").json()["body"]
        # 되돌리기 → 지금 내용은 '되돌리기 전' 판으로
        first = [x for x in loc if "첫 내용" in c.get(f"/api/docs/{did}/local/{x['ts']}").json()["body"]][0]
        r = c.post(f"/api/docs/{did}/local/{first['ts']}/restore").json()
        assert "첫 내용" in r["body"]
        loc = [x for x in c.get(f"/api/docs/{did}/history").json()["items"] if x["kind"] == "local"]
        assert loc[0]["msg"] == "되돌리기 전"
        assert c.get(f"/api/docs/{did}/local/../../x").status_code == 404
        assert c.get(f"/api/docs/{did}/local/zzz").status_code == 404
