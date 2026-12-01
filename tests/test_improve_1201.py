"""2026-12-01 개선: 다른 문서에 빠른 기록 · 기다리는 일(⌛) · 결정·질문 상자. 데이터는 pytest 임시 폴더에서만."""
import pytest

from app import mdfile as M
from app.store import Store, StoreError


@pytest.fixture
def store(tmp_path):
    s = Store(tmp_path / "records")
    s.init()
    yield s
    s.close()


def body_of(store, did):
    return store.get_doc(did)["body"]


# ---------- 1. 다른 문서에 빠른 기록 ----------
def test_memo_to_other_doc_makes_progress_section(store):
    d = store.create("빈문서", "A사 설치 이슈")
    store.save(d["id"], {"body": "## 개요\n\n송풍기 소음\n"})
    r = store.add_memo("고객 회신 받음", d["id"])
    assert r["id"] == d["id"] and r["section"] == "경과"
    body = body_of(store, d["id"])
    assert "## 경과" in body
    line = next(ln for ln in body.split("\n") if ln.endswith("고객 회신 받음"))
    assert line.startswith("- 20") and line[12:13] == " "  # - YYYY-MM-DD HH:MM 내용
    # 두 번째는 같은 경과 칸 끝에 (제목을 또 만들지 않음)
    store.add_memo("현장 점검 예약", d["id"])
    body = body_of(store, d["id"])
    assert body.count("## 경과") == 1
    assert body.index("고객 회신 받음") < body.index("현장 점검 예약")


def test_memo_task_to_other_doc_uses_todo_section_if_any(store):
    d = store.create("빈문서", "ProjA")
    store.save(d["id"], {"body": "## 할 일\n\n- [ ] 도면 확인\n\n## 메모\n\n내용\n"})
    r = store.add_memo("[] 견적 회신", d["id"])
    assert r["section"] == "할 일"
    lines = body_of(store, d["id"]).split("\n")
    assert lines.index("- [ ] 견적 회신") == lines.index("- [ ] 도면 확인") + 1
    # 할 일 칸이 없는 문서면 경과 칸에
    e = store.create("빈문서", "ProjB")
    assert store.add_memo("[] 자료 요청", e["id"])["section"] == "경과"


def test_memo_without_doc_still_goes_to_daily(store):
    r = store.add_memo("오늘 메모")
    assert r["section"] == "메모"
    assert "오늘 메모" in body_of(store, r["id"])


def test_memo_unknown_doc(store):
    with pytest.raises(StoreError):
        store.add_memo("x", "20000101-0000")


# ---------- 2. 기다리는 일 ⌛ ----------
def test_wait_marker_parse_and_compose():
    f = M.task_fields("@김과장 견적 회신 ⏫ ⌛ 2026-11-21 📅 2026-12-05")
    assert f["wait"] == "2026-11-21" and f["due"] == "2026-12-05" and f["base"] == "@김과장 견적 회신"
    # 표시 순서: 글 ⏫ 🔁 ⌛ 📅 ✅
    line = M.set_task_wait("- [ ] 회신 받기 🔁 every week 📅 2026-12-05", "2026-12-01")
    assert line == "- [ ] 회신 받기 🔁 every week ⌛ 2026-12-01 📅 2026-12-05"
    assert M.set_task_wait(line, "") == "- [ ] 회신 받기 🔁 every week 📅 2026-12-05"
    with pytest.raises(ValueError):
        M.set_task_wait(line, "내일")
    # 다음 회차에는 기다림 표시를 넘기지 않는다
    nxt = M.next_repeat_line("- [x] 회신 받기 🔁 every week ⌛ 2026-12-01 📅 2026-12-05 ✅ 2026-12-04", "2026-12-04")
    assert nxt == "- [ ] 회신 받기 🔁 every week 📅 2026-12-12"


def test_set_todo_wait_and_listing(store):
    d = store.create("빈문서", "견적")
    store.save(d["id"], {"body": "- [ ] @김과장 견적 회신 📅 2026-12-05\n- [ ] 도면 검토\n"})
    store.set_todo_wait(d["id"], 0, "@김과장 견적 회신 📅 2026-12-05", "2026-11-21")
    assert body_of(store, d["id"]).strip().split("\n")[0] == "- [ ] @김과장 견적 회신 ⌛ 2026-11-21 📅 2026-12-05"
    todos = {t["plain"]: t for g in store.todos()["groups"] for t in g["todos"]}
    assert todos["@김과장 견적 회신"]["wait"] == "2026-11-21"
    assert todos["도면 검토"]["wait"] == ""
    hub = store.person_hub("김과장")
    assert hub["todos"][0]["wait"] == "2026-11-21"
    with pytest.raises(StoreError):
        store.set_todo_wait(d["id"], 0, "@김과장 견적 회신 ⌛ 2026-11-21 📅 2026-12-05", "12/1")


# ---------- 3. 결정·질문 상자 ----------
def test_iter_callouts():
    body = ("## 회의\n\n> [!decision] 2026-11-20 B안으로\n> 소음이 적음\n> 비용 비슷\n\n"
            "> [!질문] 일정?\n> A사 답 기다림\n\n> 그냥 인용\n\n```\n> [!question] 코드 안\n```\n> [!note] 메모\n")
    cs = list(M.iter_callouts(body))
    assert [(c["kind"], c["title"]) for c in cs] == [("decision", "2026-11-20 B안으로"), ("question", "일정?"), ("note", "메모")]
    assert cs[0]["text"] == "소음이 적음\n비용 비슷" and cs[0]["section"] == "회의" and cs[0]["line"] == 2


def test_store_callouts_filters_and_dates(store):
    a = store.create("빈문서", "ProjA 회의")
    store.save(a["id"], {"tags": ["ProjA"], "body": "> [!decision] 2026-11-20 B안\n> @김과장 동의\n\n> [!question]\n> 설치 일정\n\n> [!tip] 팁\n> 무시\n"})
    b = store.create("빈문서", "ProjB 회의")
    store.save(b["id"], {"tags": ["ProjB"], "body": "> [!answered] 2026-11-25 전원\n> 380V\n"})
    r = store.callouts()
    assert r["counts"] == {"decision": 1, "question": 1, "answered": 1}
    dec = next(x for x in r["items"] if x["kind"] == "decision")
    assert dec["date"] == "2026-11-20" and dec["title"] == "B안" and dec["doc_title"] == "ProjA 회의"
    q = next(x for x in r["items"] if x["kind"] == "question")
    assert q["date"] == a["created"][:10]  # 제목에 날짜가 없으면 문서 만든 날
    assert {x["kind"] for x in store.callouts(tags=["ProjB"])["items"]} == {"answered"}
    assert [x["kind"] for x in store.callouts(q="@김과장")["items"]] == ["decision"]
    assert [x["kind"] for x in store.callouts(kinds=["question"])["items"]] == ["question"]
