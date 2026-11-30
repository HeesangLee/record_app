"""사람 카드(records/people/)와 주소록 가져오기(vCard·CSV) 테스트. 이름·회사는 모두 가상."""
import json

import pytest

from app import contacts as CT

VCF = (
    "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:홍길동\r\nN:홍;길동;;;\r\nNICKNAME:김과장\r\n"
    "item1.EMAIL;TYPE=INTERNET:hong@example.com\r\nTEL;TYPE=CELL:010-0000-0001\r\n"
    "ORG:A사;설비팀\r\nTITLE:과장\r\nNOTE:오전 통화 선호\\n현장 자주 감\r\nEND:VCARD\r\n"
    "BEGIN:VCARD\r\nVERSION:3.0\r\nN:Smith;John;;;\r\nEMAIL:john@example.com\r\nORG:B Corp\r\nEND:VCARD\r\n"
)
CSV_GOOGLE = (
    "First Name,Middle Name,Last Name,Nickname,Organization Name,Organization Title,Organization Department,"
    "E-mail 1 - Label,E-mail 1 - Value,Phone 1 - Label,Phone 1 - Value,Notes\n"
    "대리,,이,,A사,대리,구매팀,* Work,lee@example.com,Mobile,010-0000-0002,\n"
)


def test_card_save_read_delete(tmp_path):
    c = CT.Contacts(tmp_path)
    assert c.get("김과장") is None and c.all() == {}
    card = c.save("@김과장", {"company": "A사", "position": "과장", "aliases": "홍길동, 김차장", "body": "설비 담당\n"})
    assert card["name"] == "김과장" and card["company"] == "A사" and card["aliases"] == ["홍길동", "김차장"]
    text = (tmp_path / "people" / "김과장.md").read_text(encoding="utf-8")
    assert text.startswith("---\nname: 김과장\ncompany: A사") and "설비 담당" in text
    # 가져오기(fill_only)는 빈 칸만 채우고 사람이 쓴 것은 그대로
    card = c.save("김과장", {"company": "다른회사", "phone": "010", "body": "덮어쓰면 안 됨", "aliases": ["홍길동", "새별칭"]}, fill_only=True)
    assert card["company"] == "A사" and card["phone"] == "010" and card["body"] == "설비 담당"
    assert card["aliases"] == ["홍길동", "김차장", "새별칭"]
    assert list(c.all()) == ["김과장"]
    moved = c.delete("김과장")
    assert moved.startswith(".trash/people/김과장-") and c.get("김과장") is None
    with pytest.raises(CT.ContactError):
        c.delete("김과장")
    for bad in ("", "홍 길동", "a/b", "con", "x" * 31, "이름."):
        with pytest.raises(CT.ContactError):
            c.save(bad, {})


def test_parse_vcard_and_csv():
    v = CT.parse_file("contacts.vcf", VCF.encode("utf-8"))
    assert v[0]["name"] == "김과장" and v[0]["full"] == "홍길동"  # 별명이 있으면 @이름 후보로
    assert v[0]["company"] == "A사" and v[0]["dept"] == "설비팀" and v[0]["position"] == "과장"
    assert v[0]["email"] == "hong@example.com" and v[0]["phone"] == "010-0000-0001" and v[0]["note"] == "오전 통화 선호\n현장 자주 감"
    assert v[1]["name"] == "John_Smith" and v[1]["company"] == "B Corp"
    g = CT.parse_file("contacts.csv", CSV_GOOGLE.encode("utf-8-sig"))
    assert g == [{"full": "이대리", "company": "A사", "dept": "구매팀", "position": "대리", "email": "lee@example.com", "phone": "010-0000-0002", "name": "이대리"}]
    g2 = CT.parse_file("outlook.csv", "First Name,Last Name,Company,Job Title,E-mail Address\n민수,박,C사,팀장,park@example.com\n".encode("cp949"))
    assert g2[0]["name"] == "박민수" and g2[0]["position"] == "팀장"
    with pytest.raises(CT.ContactError):
        CT.parse_file("empty.csv", b"a,b\n")


def test_people_api(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from app import config as C
    from app.server import create_app
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(tmp_path / "rec"), "open_browser": False}), encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    with TestClient(create_app(C.load())) as c:
        d = c.post("/api/docs", json={"title": "회의"}).json()
        c.put(f"/api/docs/{d['id']}", json={"body": "@김과장 과 통화\n"})
        r = c.post("/api/people/import/parse", files={"file": ("c.vcf", VCF.encode("utf-8"), "text/vcard")}).json()
        assert [(e["name"], e["match"]) for e in r["entries"]] == [("김과장", "mention"), ("John_Smith", "new")]
        a = c.post("/api/people/import/apply", json={"entries": r["entries"]}).json()
        assert a == {"created": 2, "filled": 0, "errors": []}
        card = c.get("/api/people/card", params={"name": "김과장"}).json()["card"]
        assert card["aliases"] == ["홍길동"] and card["body"] == "오전 통화 선호\n현장 자주 감"
        people = {p["name"]: p for p in c.get("/api/people").json()["items"]}
        assert people["김과장"]["count"] == 1 and people["김과장"]["card"]["company"] == "A사"
        assert people["John_Smith"]["count"] == 0  # 카드만 있는 사람도 목록에 (자동완성에 쓰임)
        s = c.put("/api/people/card", json={"name": "김과장", "company": "A사", "google": "https://contacts.google.com/person/c1", "body": "고침"}).json()["card"]
        assert s["google"].endswith("/c1") and s["phone"] == "" and s["body"] == "고침"  # 편집 저장은 칸 그대로 (빈 칸은 비움)
        assert c.put("/api/people/card", json={"name": "홍 길동"}).status_code == 400
        assert c.delete("/api/people/card", params={"name": "John_Smith"}).status_code == 200
        assert "John_Smith" not in {p["name"] for p in c.get("/api/people").json()["items"]}
        # 카드는 문서 목록·검색에 섞이지 않는다
        assert all(not x["path"].startswith("people/") for x in c.get("/api/docs").json()["items"])
