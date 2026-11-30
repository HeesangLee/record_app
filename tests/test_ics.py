"""일정 파일(.ics) → 일지 한 줄 + 구글 캘린더 '새 일정' 링크. 일정 이름·장소는 가상."""
import datetime as dt
import json
from urllib.parse import parse_qs, urlparse

from app import icsimport as IC
from app import mdfile as M

ICS = """BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:a1
DTSTART:20261203T050000Z
DTEND:20261203T060000Z
SUMMARY:A사 설비 회의
LOCATION:3층 회의실
DESCRIPTION:안건: 설치 일정\\n참석: 김과장
BEGIN:VALARM
TRIGGER:-PT10M
END:VALARM
END:VEVENT
BEGIN:VEVENT
UID:a2
DTSTART;VALUE=DATE:20261210
DTEND;VALUE=DATE:20261212
SUMMARY:B사 현장 방문
RRULE:FREQ=WEEKLY;COUNT=3
END:VEVENT
BEGIN:VEVENT
UID:a3
DTSTART:20261204T050000Z
SUMMARY:취소된 회의
STATUS:CANCELLED
END:VEVENT
END:VCALENDAR
"""


def test_events_and_lines():
    evs = IC.events(ICS)
    assert [e["title"] for e in evs] == ["A사 설비 회의", "B사 현장 방문"]  # 취소된 일정은 뺀다
    a, b = evs
    local = dt.datetime(2026, 12, 3, 5, tzinfo=dt.timezone.utc).astimezone()
    assert a["date"] == local.date().isoformat() and a["start"] == local.strftime("%H:%M") and not a["allday"]
    assert a["description"] == "안건: 설치 일정\n참석: 김과장"
    assert b["allday"] and b["date"] == "2026-12-10" and b["end_date"] == "2026-12-11" and b["repeat"] == "매주"
    q = parse_qs(urlparse(a["google_url"]).query)
    assert q["action"] == ["TEMPLATE"] and q["text"] == ["A사 설비 회의"] and q["dates"] == ["20261203T050000Z/20261203T060000Z"]
    assert q["location"] == ["3층 회의실"]
    qb = parse_qs(urlparse(b["google_url"]).query)
    assert qb["dates"] == ["20261210/20261212"] and qb["recur"] == ["RRULE:FREQ=WEEKLY;COUNT=3"]
    assert IC.daily_line(a, "../attachments/x.ics").endswith("[일정] A사 설비 회의 (3층 회의실) · [초대장](../attachments/x.ics)")
    assert IC.daily_line(b) == "- 종일 (~12/11) [일정] B사 현장 방문 · 매주 반복"


def test_inbox_ics_to_daily(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from app import config as C
    from app.server import create_app
    rec = tmp_path / "rec"
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(rec), "open_browser": False}), encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    monkeypatch.setattr(M, "now", lambda: dt.datetime(2026, 11, 30, 9, 0, 0))
    with TestClient(create_app(C.load())) as c:
        (rec / "inbox" / "초대.ics").write_text(ICS, encoding="utf-8")
        pv = c.get("/api/inbox/preview/초대.ics").json()
        assert pv["kind"] == "ics" and len(pv["events"]) == 2
        r = c.post("/api/inbox/ics/초대.ics", json={"picks": [1], "prep_todo": True}).json()
        assert r["added"] == 2 and r["days"][0]["date"] == "2026-12-10" and r["trashed"].startswith(".trash/inbox/")
        assert not (rec / "inbox" / "초대.ics").exists() and (rec / "attachments" / "초대.ics").exists()
        body = c.get(f"/api/docs/{r['days'][0]['id']}").json()["body"]
        memo = body.split("## 메모")[1].split("## 할 일")[0]
        assert "- 종일 (~12/11) [일정] B사 현장 방문 · 매주 반복 · [초대장](../attachments/초대.ics)" in memo
        assert "- [ ] B사 현장 방문 준비 \U0001F4C5 2026-12-10" in body.split("## 할 일")[1]
        # 문서에 링크된 .ics: 기록 안 파일은 그대로 링크, 같은 일정을 또 옮기면 넣지 않는다
        ev = c.get("/api/ics/events", params={"target": "../attachments/초대.ics", "doc_id": r["days"][0]["id"]}).json()
        assert ev["name"] == "초대.ics" and len(ev["events"]) == 2
        r2 = c.post("/api/ics/to-daily", json={"target": "../attachments/초대.ics", "doc_id": r["days"][0]["id"], "picks": [0, 1]}).json()
        assert r2["added"] == 1 and r2["skipped"] == 1
        assert c.post("/api/ics/to-daily", json={"target": "../attachments/초대.ics", "doc_id": r["days"][0]["id"], "picks": []}).status_code == 400
        assert c.get("/api/ics/events", params={"target": "없는.ics"}).status_code == 404


def test_note_ics_links_source_note(tmp_path, monkeypatch):
    """노트에 붙은 .ics → 일지 줄·준비 할 일에 그 노트를 출처로 링크. 같은 일정은 출처가 달라도 한 번만"""
    from fastapi.testclient import TestClient

    from app import config as C
    from app.server import create_app
    rec = tmp_path / "rec"
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(rec), "open_browser": False}), encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    monkeypatch.setattr(M, "now", lambda: dt.datetime(2026, 11, 30, 9, 0, 0))
    with TestClient(create_app(C.load())) as c:
        (rec / "attachments" / "초대.ics").write_text(ICS, encoding="utf-8")
        note = c.post("/api/docs", json={"title": "B사 [설치] 회의"}).json()
        c.put(f"/api/docs/{note['id']}", json={"body": "[초대](../attachments/초대.ics)\n"})
        r = c.post("/api/ics/to-daily", json={"target": "../attachments/초대.ics", "doc_id": note["id"], "picks": [1], "prep_todo": True}).json()
        assert r["added"] == 2
        daily = c.get(f"/api/docs/{r['days'][0]['id']}").json()
        link = "(" + note["path"].split("/")[-1].replace("[", "%5B").replace("]", "%5D") + ")"  # 같은 notes/ 폴더, 괄호는 링크용으로 바꿔 씀
        assert f"- 종일 (~12/11) [일정] B사 현장 방문 · 매주 반복 · 출처 [B사 (설치) 회의]{link}" in daily["body"]
        assert f"- [ ] B사 현장 방문 준비 ([B사 (설치) 회의]{link}) \U0001F4C5 2026-12-10" in daily["body"]
        assert "초대장" not in daily["body"]  # 초대장은 노트에 이미 있으므로 출처 노트만
        assert any(b["id"] == daily["id"] for b in c.get(f"/api/docs/{note['id']}").json()["backlinks"])  # 노트 쪽에 일지가 백링크로
        # 같은 일정을 inbox 에서 또 넣어도 (출처가 달라도) 건너뜀
        (rec / "inbox" / "초대.ics").write_text(ICS, encoding="utf-8")
        r2 = c.post("/api/inbox/ics/초대.ics", json={"picks": [1], "prep_todo": True}).json()
        assert r2["added"] == 0 and r2["skipped"] == 1
        # 일지 자신에 붙은 .ics 면 자기 링크를 달지 않는다
        (rec / "attachments" / "자기.ics").write_text(ICS.replace("B사 현장 방문", "C사 점검"), encoding="utf-8")
        r3 = c.post("/api/ics/to-daily", json={"target": "../attachments/자기.ics", "doc_id": daily["id"], "picks": [1]}).json()
        body = c.get(f"/api/docs/{daily['id']}").json()["body"]
        assert r3["added"] == 1 and "- 종일 (~12/11) [일정] C사 점검 · 매주 반복\n" in body
