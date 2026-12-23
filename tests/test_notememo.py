"""노트 메모 (app/notememo.py): 저장 형식, 본문과 섞이지 않는지, 고쳐 써도 남는지, 내보내기에서 빠지는지"""
import zipfile

import pytest
from fastapi.testclient import TestClient

from app import mdfile as M
from app import notememo as NM

MEMOS = [
    {"id": "m1", "at": "2026-12-23 10:30", "done": "", "quote": "단가 5% 인상", "text": "확인 필요\n\n- [ ] 할일 아님 @김과장",
     "replies": [{"at": "2026-12-26 09:00", "text": "회신 옴\n    들여쓴 줄"}]},
    {"id": "n1", "at": "2026-12-23 11:00", "done": "2026-12-27 09:00", "quote": "", "text": "# 전체 --> 메모 --&gt; <b> [m9]\n[m2]\n  답글\n  대상: 아님", "replies": []},
]
BODY = '\n## 내용\n<span data-memo="m1">단가 5% 인상</span> 요청\n\n- [ ] <span data-memo="m1">회신</span> 확인 📅 2026-12-30\n'


def test_format_round_trip():
    text = M.compose({"id": "a", "title": "가", NM.KEY: MEMOS}, BODY)
    assert NM.KEY not in text and text.count("-->") == 1 and text.endswith("-->\n")
    meta, body = M.split_frontmatter(text)
    assert body == BODY and meta[NM.KEY] == MEMOS
    assert M.compose(meta, body, list(meta)) == text  # 여러 번 고쳐 써도 같음
    # 머리말이 없는 파일, 메모가 없는 파일
    meta, body = M.split_frontmatter(NM.join("본문\n", MEMOS))
    assert body == "본문\n" and len(meta[NM.KEY]) == 2
    assert M.split_frontmatter("---\nid: a\n---\n본문\n\n\n") == ({"id": "a"}, "본문\n\n\n")


def test_hand_edited_files():
    # 묶음 뒤에 덧붙은 글은 본문, 묶음 둘은 합치고 같은 번호는 새로, 머리 줄 없는 글도 버리지 않음
    text = "앞\n\n<!-- 노트메모\n그냥 적은 글\n[m1] 2026-12-23\n    하나\n-->\n\n뒤에 덧붙임\n\n<!-- 노트메모\n[m1]\n  둘\n[m5] (해결)\n    셋\n-->\n"
    body, memos = NM.split(text)
    assert body == "앞\n\n뒤에 덧붙임\n"
    assert [(m["id"], m["text"], bool(m["done"])) for m in memos] == [("n1", "그냥 적은 글", False), ("m1", "하나", False), ("m2", "둘", False), ("m5", "셋", True)]
    for keep in ("```\n<!-- 노트메모\n[m1]\n    예시\n-->\n```\n", "<!-- 노트메모 끝이 없음\n[m1]\n    가\n", "<!-- 보통 주석 -->\n"):
        assert NM.split(keep) == (keep, [])
    assert NM.clean([{"id": "m1", "text": " "}, "x", {"id": "../x", "text": "가", "at": "엉터리"}]) == [
        {"id": "n1", "at": "", "done": "", "quote": "", "text": "가", "replies": []}]


def test_strip_anchors():
    s = '가 <span data-memo="m1">나 <span style="color:red">다</span> 라</span> <span class="x">마</span>'
    assert NM.strip_anchors(s) == '가 나 <span style="color:red">다</span> 라 <span class="x">마</span>'


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.setenv("RECORD_APP_CONFIG", str(tmp_path / "config.json"))
    from app import config as C
    from app.server import create_app
    with TestClient(create_app(dict(C.DEFAULTS, records_dir=str(tmp_path / "rec"), open_browser=False))) as c:
        yield c, tmp_path


def test_app_keeps_memos_out_of_body(app):
    c, tmp = app
    did = c.post("/api/docs", json={"template": "", "title": "견적", "folder": "notes"}).json()["id"]
    d = c.put(f"/api/docs/{did}", json={"body": BODY, "memos": MEMOS}).json()
    path = tmp / "rec" / d["path"]
    assert d["memos"] == MEMOS and "노트메모" not in d["body"]
    # 할 일·사람·검색은 본문만
    todos = lambda: [t for g in c.get("/api/todos").json()["groups"] for t in g["todos"]]  # noqa: E731
    assert [t["plain"] for t in todos()] == ["회신 확인"]
    assert "김과장" not in str(c.get("/api/people").json())
    assert c.get("/api/docs", params={"q": "단가 5% 인상 요청"}).json()["count"] == 1
    assert c.get("/api/docs", params={"q": "data-memo"}).json()["count"] == 0
    # 다른 기능이 고쳐 써도 메모가 남음: 할 일 체크, 빠른 메모 덧붙이기, 중요 표시, 본문만 저장, 제목 바꾸기
    t = todos()[0]
    assert c.put(f"/api/docs/{did}/todo", json={"line": t["line"], "text": t["text"], "checked": True}).status_code == 200
    assert c.post("/api/daily/memo", json={"text": "덧붙임", "doc_id": did}).status_code == 200
    c.put(f"/api/docs/{did}/important", json={"value": True})
    d = c.put(f"/api/docs/{did}", json={"title": "견적 2"}).json()
    path = tmp / "rec" / d["path"]
    assert d["memos"] == MEMOS and "덧붙임" in d["body"] and path.read_text(encoding="utf-8").rstrip().endswith("-->")
    d = c.put(f"/api/docs/{did}", json={"body": "\n새 본문\n"}).json()
    assert d["memos"] == MEMOS
    # 모두 지우면 묶음도 사라짐, 이전 버전으로 되돌리면 메모도 돌아옴
    d = c.put(f"/api/docs/{did}", json={"memos": [], "reason": "replace_all"}).json()
    assert d["memos"] == [] and "노트메모" not in path.read_text(encoding="utf-8")
    ts = c.get(f"/api/docs/{did}/history").json()["items"][0]["ts"]
    assert {"label": "메모", "old": "2개", "new": "0개"} in c.get(f"/api/docs/{did}/local/{ts}").json()["meta_changes"]
    assert c.post(f"/api/docs/{did}/local/{ts}/restore").json()["memos"] == MEMOS


@pytest.mark.parametrize("fmt,part", [("docx", "word/document.xml"), ("odt", "content.xml")])
def test_export_without_memos(app, fmt, part):
    c, tmp = app
    did = c.post("/api/docs", json={"template": "", "title": "보고", "folder": "notes"}).json()["id"]
    c.put(f"/api/docs/{did}", json={"body": BODY, "memos": MEMOS})
    out = tmp / f"o.{fmt}"
    assert c.post(f"/api/docs/{did}/export", json={"format": fmt, "path": str(out)}).status_code == 200
    xml = zipfile.ZipFile(out).read(part).decode("utf-8")
    assert "단가 5% 인상" in xml and "확인 필요" not in xml and "data-memo" not in xml and "노트메모" not in xml
