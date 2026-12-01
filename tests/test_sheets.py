"""표 파일(엑셀·CSV) 미리 보기. 데이터는 pytest 임시 폴더에서만."""
import datetime as dt

import pytest
from fastapi.testclient import TestClient

from app import sheets
from app.inbox import kind_of

openpyxl = pytest.importorskip("openpyxl")  # 선택 부품


def make_xlsx(p):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "견적"
    ws.append(["품목", "수량", "단가", "금액"])
    ws.append(["볼트", 10, 500, "=B2*C2"])
    ws.append(["너트", 30, 40.5, None])
    ws.append([dt.datetime(2026, 12, 1), True, 0.125, None])
    ws.append([None, None, None, None])  # 끝의 빈 줄은 빠짐
    s2 = wb.create_sheet("숨김")
    s2.append(["x"])
    s2.sheet_state = "hidden"
    wb.create_sheet("빈 시트")
    wb.save(p)


def test_read_xlsx_values_and_trim(tmp_path):
    p = tmp_path / "견적.xlsx"
    make_xlsx(p)
    r = sheets.read_sheets(p)["sheets"]
    assert [s["name"] for s in r] == ["견적", "숨김", "빈 시트"]
    rows = r[0]["rows"]
    assert rows[0] == ["품목", "수량", "단가", "금액"]
    assert rows[1][:3] == ["볼트", "10", "500"]
    assert rows[1][3] == ""  # openpyxl 로 저장한 수식은 계산 값이 없음 (엑셀이 저장하면 값이 들어감)
    assert rows[2][:3] == ["너트", "30", "40.5"]
    assert rows[3][:3] == ["2026-12-01", "TRUE", "0.125"]
    assert len(rows) == 4 and not r[0]["truncated"]
    assert r[1]["hidden"] is True and r[2]["rows"] == []


def test_read_csv_and_errors(tmp_path):
    c = tmp_path / "a.csv"
    c.write_text("이름,금액\n가,1000\n", encoding="utf-8")
    assert sheets.read_sheets(c)["sheets"][0]["rows"] == [["이름", "금액"], ["가", "1000"]]
    bad = tmp_path / "깨짐.xlsx"
    bad.write_bytes(b"not a zip")
    with pytest.raises(sheets.SheetError):
        sheets.read_sheets(bad)
    with pytest.raises(sheets.SheetError):
        sheets.read_sheets(tmp_path / "a.txt")
    assert kind_of("x.XLSX") == "xlsx" and kind_of("x.xlsm") == "xlsx"


def test_sheet_api_and_inbox_preview(tmp_path, monkeypatch):
    monkeypatch.setenv("RECORD_APP_CONFIG", str(tmp_path / "config.json"))
    from app import config as C
    from app.server import create_app
    rec = tmp_path / "rec"
    cfg = dict(C.DEFAULTS, records_dir=str(rec), open_browser=False)
    with TestClient(create_app(cfg)) as c:
        d = c.post("/api/docs", json={"template": "빈문서", "title": "견적 검토"}).json()
        make_xlsx(rec / "attachments" / "견적.xlsx")
        r = c.get("/api/sheet", params={"target": "../attachments/%EA%B2%AC%EC%A0%81.xlsx", "doc": d["id"]})
        assert r.status_code == 200, r.text
        assert r.json()["sheets"][0]["rows"][0][0] == "품목"
        assert c.get("/api/sheet", params={"target": "../attachments/없음.xlsx", "doc": d["id"]}).status_code == 404
        assert c.get("/api/sheet", params={"target": "../notes/x.md", "doc": d["id"]}).status_code == 400
        make_xlsx(rec / "inbox" / "받은 견적.xlsx")
        p = c.get("/api/inbox/preview/받은 견적.xlsx").json()
        assert p["kind"] == "xlsx" and p["sheets"][0]["name"] == "견적"
