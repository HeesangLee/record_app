"""기간 정리의 포함·제외 태그."""
import datetime as dt
import json
import re

import pytest
from fastapi.testclient import TestClient

from app import mdfile as M
from app.periodfilter import PeriodFilter, clean_tags
from app.store import Store

CAL, OK = "\U0001F4C5", "\u2705"


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(M, "now", lambda: dt.datetime(2026, 11, 27, 15, 0, 0))
    s = Store(tmp_path / "records")
    s.init()
    yield s
    s.close()


def doc(s, title, tags, name, folder="notes", status="진행"):
    d = s.create("빈문서", title, folder)
    s.save(d["id"], {"tags": tags, "status": status, "body":
           f"@{name} 과 통화\n\n- [x] {title} 끝낸 일 {OK} 2026-11-25\n- [ ] {title} 남은 일 {CAL} 2026-12-02\n"})
    return s.get_doc(d["id"])


def fill(s):
    d = {"work": doc(s, "설치", ["ProjA"], "김과장"), "etc": doc(s, "점검", ["ProjB"], "이대리"),
         "own": doc(s, "취미글", ["개인"], "박작가"), "both": doc(s, "겹침글", ["ProjA", "개인"], "최작가"),
         "ai": doc(s, "취미요약", ["개인"], "정작가", "ai_outputs")}
    day = s.daily("2026-11-25")
    own = d["own"]["path"].split("/")[-1]
    body = day["body"].replace("## 메모\n", "## 메모\n\n- 09:00 A사 전화\n- 20:00 개인을 정리 @윤작가\n", 1)
    body = body.replace("## 한 일\n", f"## 한 일\n\n- ProjA 현장 점검\n- 개인 일\n  - 딸린 줄 @한작가\n- 초고 씀 [글]({own})\n- 법인개인 구분 회의\n- [x] 개인 할 일 {OK} 2026-11-25\n", 1)
    s.save(day["id"], {"body": body})
    d["day"] = s.get_doc(day["id"])
    s.view_counts = lambda a, b: {x["id"]: 9 for x in d.values()}
    return d


def test_filter_rules():
    assert clean_tags(["#A", " A ", "", "B"]) == ["A", "B"]
    f = PeriodFilter(["A", "B"], ["C"])
    assert f.doc_ok(["B"]) and not f.doc_ok(["D"]) and not f.doc_ok(["A", "C"])  # 겹치면 제외 우선
    assert not PeriodFilter(["A"], ["A"]).doc_ok(["A"]) and PeriodFilter().doc_ok([])
    assert PeriodFilter(["A", "B"]).key == PeriodFilter(["#B", "A"]).key
    old = PeriodFilter.from_meta({"period_tag": "A"})
    assert old.include == ["A"] and old.exclude == [] and f.label() == "포함: #A #B · 제외: #C"


@pytest.mark.parametrize("kind", ["week", "month", "range"])
def test_exclude_applies_to_every_section(store, kind):
    fill(store)
    args = {"start": "2026-11-23", "end": "2026-11-29"} if kind == "range" else {}
    full = store.period(kind, "2026-11-25", **args)["body"]
    assert "취미글" in full and "@박작가" in full and "취미요약" in full and "> " not in full  # 기본은 전체 포함
    r = store.period(kind, "2026-11-25", exclude=["#개인"], **args)
    b = r["body"]
    for gone in ("취미글", "겹침글", "취미요약", "박작가", "최작가", "윤작가", "한작가", "딸린 줄", "초고", "개인 일", "개인 할 일"):
        assert gone not in b, gone
    assert "ProjA 현장 점검" in b and "법인개인 구분 회의" in b  # 다른 업무 줄은 남음
    assert "설치 끝낸 일" in b and "점검 남은 일" in b and "@김과장" in b
    assert "#개인" not in b.replace("제외: #개인", "")
    assert "> 제외: #개인 (이 기간의 문서 3개, 일지 5줄 빠짐)" in b
    assert "자주 본 문서" in b and "완료한 할 일 (2)" in b
    if kind == "week":
        assert "A사 전화" in b
    meta, _ = M.split_frontmatter((store.root / r["path"]).read_text(encoding="utf-8"))
    assert meta["period_exclude"] == ["개인"] and "period_include" not in meta


def test_include_many_and_exclude_wins(store):
    fill(store)
    b = store.period("week", include=["ProjA", "ProjB"], exclude=["개인"])["body"]
    assert "설치 끝낸 일" in b and "점검 끝낸 일" in b and "겹침글" not in b and "취미글" not in b
    assert "ProjA 현장 점검" in b and "법인개인" not in b  # 포함이 있으면 일지는 그 태그가 나온 줄만
    assert "포함: #ProjA #ProjB · 제외: #개인" in b


def test_excluded_daily_and_all_lines_gone(store):
    d = fill(store)
    store.save(d["day"]["id"], {"tags": ["일지", "개인"]})
    assert "현장 점검" not in store.period("week", exclude=["개인"])["body"]
    e = store.daily("2026-11-26")
    store.save(e["id"], {"body": "## 한 일\n\n- 개인 일만\n"})
    assert "2026-11-26 일지" not in store.period("month", exclude=["개인"])["body"]


def test_same_doc_only_when_filters_equal(store):
    fill(store)
    p = store.period("week")
    x = store.period("week", exclude=["개인"])
    assert x["id"] != p["id"] and x["title"].endswith("(제외 #개인)") and [o["id"] for o in x["others"]] == [p["id"]]
    assert store.period("week")["id"] == p["id"] and store.period("week", exclude=["#개인"])["existed"]
    i = store.period("week", include=["ProjA", "ProjB"])
    assert i["title"].endswith("#ProjA #ProjB") and store.period("week", include=["ProjB", "ProjA"])["id"] == i["id"]
    assert store.period("month", exclude=["개인"])["title"] == "2026-11 월간 정리"  # 다른 문서가 없으면 제목은 그대로
    assert store.period("month")["title"] == "2026-11 월간 정리 (전체)"
    # 다시 만들기: 요약 칸과 필터가 남음
    store.save(x["id"], {"body": x["body"].replace("## 요약\n\n", "## 요약\n\n내 요약\n", 1)})
    r = store.period("week", exclude=["개인"], regenerate=True)
    assert r["id"] == x["id"] and "내 요약" in r["body"] and "취미글" not in r["body"]


def test_old_period_tag_still_opens(store):
    fill(store)
    r = store.period("range", start="2026-11-01", end="2026-11-30", tag="ProjA")
    p = store.root / r["path"]
    old = re.sub(r"period_include: \[ProjA\]", "period_tag: ProjA", p.read_text(encoding="utf-8"))
    assert "period_tag: ProjA" in old
    p.write_text(old, encoding="utf-8")
    store.sync(force=True)
    for kw in ({"tag": "ProjA"}, {"include": ["ProjA"]}):
        assert store.period("range", start="2026-11-01", end="2026-11-30", **kw)["id"] == r["id"]
    assert store.period("range", start="2026-11-01", end="2026-11-30", include=["ProjA"], exclude=["개인"])["id"] != r["id"]
    again = store.period("range", start="2026-11-01", end="2026-11-30", include=["ProjA"], regenerate=True)
    assert again["id"] == r["id"] and "period_tag: ProjA" in (store.root / again["path"]).read_text(encoding="utf-8")


def test_weekly_summaries_only_same_filter(store):
    fill(store)
    for ex, text in ((None, "전체 요약"), (["개인"], "업무 요약")):
        w = store.period("week", exclude=ex)
        store.save(w["id"], {"body": w["body"].replace("## 요약\n\n", f"## 요약\n\n{text}\n", 1)})
    b = store.period("month", exclude=["개인"])["body"]
    assert "업무 요약" in b and "전체 요약" not in b and "넣지 않은 주간 정리" not in b
    b = store.period("month", exclude=["다른것"])["body"]
    assert "요약\n업무" not in b and "넣지 않은 주간 정리: [" in b


def test_api_default_exclude_and_merge(tmp_path, monkeypatch):
    from app import config as C
    from app.server import create_app
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(tmp_path / "rec"), "open_browser": False}), encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    with TestClient(create_app(C.load())) as c:
        assert c.get("/api/meta").json()["settings"]["period_exclude"] == []
        d = c.post("/api/docs", json={"title": "취미글"}).json()
        c.put(f"/api/docs/{d['id']}", json={"tags": ["개인"], "body": "글\n"})
        assert "취미글" in c.post("/api/period", json={"kind": "week"}).json()["body"]
        assert c.put("/api/settings", json={"period_exclude": ["#개인", "개인", ""]}).json()["period_exclude"] == ["개인"]
        for kind in ("week", "month"):
            r = c.post("/api/period", json={"kind": kind}).json()
            assert r["filter"]["exclude"] == ["개인"] and "취미글" not in r["body"]
        assert c.post("/api/weekly", json={}).json()["filter"]["exclude"] == ["개인"]
        free = c.post("/api/period", json={"kind": "week", "exclude": []}).json()  # 이번에만 풀기
        assert free["existed"] and "취미글" in free["body"]
        # 태그 병합 → 기본 제외와 정리 문서의 필터도 새 이름으로
        c.post("/api/tags/merge", json={"sources": ["개인"], "target": "취미"})
        assert c.get("/api/meta").json()["settings"]["period_exclude"] == ["취미"]
        r = c.post("/api/period", json={"kind": "week"}).json()
        assert r["existed"] and r["filter"]["exclude"] == ["취미"]
        assert "취미글" not in c.post("/api/period", json={"kind": "week", "regenerate": True}).json()["body"]
