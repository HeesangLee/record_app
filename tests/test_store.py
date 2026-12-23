"""서버 핵심 로직 테스트. 모든 데이터는 pytest 임시 폴더에서만 다룬다."""
import os
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import mdfile as M
from app.store import Store, StoreError


@pytest.fixture
def store(tmp_path):
    s = Store(tmp_path / "records")
    s.init()
    yield s
    s.close()


def read(p: Path) -> str:
    return p.read_text(encoding="utf-8")


# ---------- mdfile ----------
def test_safe_title_rules():
    assert M.safe_title('A사 회의: 설치/점검 "1차"?') == "A사_회의_설치점검_1차"
    assert len(M.safe_title("가" * 80)) == 40
    assert M.safe_title("   ") == "제목없음"
    assert M.safe_title("끝에 점.") == "끝에_점"


def test_frontmatter_roundtrip_keeps_order_and_unknown_keys():
    text = "---\nid: 20261123-1130\ntitle: '회의: 1차'\ntype: 회의록\ncreated: 2026-11-23T11:30:00\nupdated: 2026-11-23T14:02:11\ntags: [ProjA, A사]\ncustom: 값\nsummary:\n---\n\n본문\n"
    meta, body = M.split_frontmatter(text)
    assert meta["created"] == "2026-11-23T11:30:00"
    assert meta["tags"] == ["ProjA", "A사"]
    out = M.compose(meta, body, list(meta.keys()))
    assert out == text
    meta2, _ = M.split_frontmatter(out)
    assert meta2["title"] == "회의: 1차"


def test_first_sentence():
    body = "## 개요\n- **배관** 사양 불일치로 설치 지연. 다음 문장\n"
    assert M.first_sentence(body) == "개요 배관 사양 불일치로 설치 지연."


def test_file_url_and_rel_link(tmp_path):
    assert M.file_url(r"D:\Work\프로젝트\A사 도면\a(1).pdf") == "file:///D:/Work/프로젝트/A사%20도면/a%281%29.pdf"
    assert M.file_url(r"\\server\공유\x.txt") == "file://server/공유/x.txt"


def test_fullwidth_space_at_end_of_folder_name(store, tmp_path):
    """폴더 이름 끝의 전각 공백(U+3000)을 지우지 않고 %XX 로 남겨, 링크가 실제 폴더를 가리킨다"""
    d = tmp_path / "ProjA 기술수요조사\u3000"
    d.mkdir()
    url = M.file_url(str(d) + "  \n")  # 끝의 ASCII 공백·줄바꿈만 지움
    assert url.endswith("ProjA%20기술수요조사%E3%80%80")
    p = store.resolve_target(url, None)
    assert p.name == "ProjA 기술수요조사\u3000" and p.is_dir()
    assert M.encode_target_keep_korean("a\u00a0b\u200b") == "a%C2%A0b%E2%80%8B"
    assert M.rel_link(tmp_path / "ai_outputs", tmp_path / "notes" / "a b.md") == "../notes/a%20b.md"


# ---------- 생성·저장·파일명 ----------
def test_create_uses_template_and_filename(store):
    d = store.create("이슈기록", "A사 설치 지연")
    p = store.root / d["path"]
    assert p.parent.name == "notes"
    assert p.name == f"{d['id']}_A사_설치_지연.md"
    text = read(p)
    assert "type: 이슈기록" in text and "status: 진행" in text and "## 원인" in text
    assert "{{" not in text
    assert d["type"] == "이슈기록" and d["status"] == "진행"


def test_same_minute_gets_suffix(store):
    a = store.create("빈문서", "하나")
    b = store.create("빈문서", "둘")
    c = store.create("빈문서", "셋")
    if a["id"][:13] == c["id"][:13]:
        assert b["id"] == a["id"] + "-2" and c["id"] == a["id"] + "-3"


def test_save_updates_meta_and_renames(store):
    d = store.create("빈문서", "처음 제목")
    old = store.root / d["path"]
    time.sleep(1.1)
    st = old.stat().st_mtime
    r = store.save(d["id"], {"title": "바뀐 제목", "body": "내용\n", "tags": ["A", "B"], "summary": "요약", "base_mtime": st})
    new = store.root / r["path"]
    assert not old.exists() and new.exists()
    assert new.name == f"{d['id']}_바뀐_제목.md"
    meta, body = M.split_frontmatter(read(new))
    assert meta["tags"] == ["A", "B"] and meta["summary"] == "요약" and meta["updated"] > meta["created"]
    assert body.strip() == "내용"


def test_save_conflict_detected(store):
    d = store.create("빈문서", "충돌")
    p = store.root / d["path"]
    st = p.stat().st_mtime
    time.sleep(0.05)
    p.write_text(read(p) + "외부 수정\n", encoding="utf-8")
    os.utime(p, (st + 5, st + 5))
    with pytest.raises(StoreError) as e:
        store.save(d["id"], {"body": "x", "base_mtime": st})
    assert e.value.status == 409
    store.save(d["id"], {"body": "x", "base_mtime": st, "force": True})


# ---------- 링크·백링크·복구 ----------
def test_backlinks_and_rename_updates_links(store):
    a = store.create("빈문서", "대상 문서")
    b = store.create("빈문서", "참조 문서")
    link = M.rel_link(store.root / "notes", store.root / a["path"])
    store.save(b["id"], {"body": f"참고: [대상 문서]({link}) 끝\n"})
    out_dir = store.root / "ai_outputs"
    (out_dir / "정리.md").write_text(f"---\ntitle: AI 정리\n---\n[링크](../{M.encode_target_keep_korean(a['path'])})\n", encoding="utf-8")
    store.sync(force=True)
    titles = {x["title"] for x in store.get_doc(a["id"])["backlinks"]}
    assert titles == {"참조 문서", "AI 정리"}

    r = store.save(a["id"], {"title": "새 이름"})
    assert r["renamed"]
    bt = read(store.root / store.get_doc(b["id"])["path"])
    assert f"[새 이름]({a['id']}_새_이름.md)" in bt  # 링크 텍스트가 옛 제목이면 함께 갱신
    ct = read(out_dir / "정리.md")
    assert f"[링크](../notes/{a['id']}_새_이름.md)" in ct
    assert len(store.get_doc(a["id"])["backlinks"]) == 2


def test_recover_links_by_id_after_external_rename(store, tmp_path):
    a = store.create("빈문서", "원래 이름")
    b = store.create("빈문서", "참조")
    store.save(b["id"], {"body": f"[원래 이름]({Path(a['path']).name})\n"})
    pa = store.root / a["path"]
    pa.rename(pa.with_name(f"{a['id']}_밖에서_바꿈.md"))
    store.close()
    s2 = Store(store.root)
    info = s2.init()
    assert info["recovered_links"] == 1
    assert f"({a['id']}_밖에서_바꿈.md)" in read(s2.root / s2.get_doc(b["id"])["path"])
    s2.close()


# ---------- 목록·필터·검색 ----------
def test_list_filters_and_search(store):
    x = store.create("이슈기록", "희석장치 설치 지연")
    y = store.create("빈문서", "가스 라인 점검")
    z = store.create("빈문서", "사양 협의 메모")
    store.save(x["id"], {"tags": ["ProjA", "A사"], "body": "배관 사양 불일치로 설치 2주 지연\n"})
    store.save(y["id"], {"tags": ["ProjA"], "body": "누설 시험 통과, 레귤레이터 교체\n"})
    store.save(z["id"], {"tags": ["A사"], "body": "희석 비율 범위를 협의함\n"})
    ids = lambda r: {i["id"] for i in r["items"]}  # noqa: E731
    assert ids(store.list_docs(tags=["ProjA", "A사"], tag_mode="and")) == {x["id"]}
    assert ids(store.list_docs(tags=["ProjA", "A사"], tag_mode="or")) == {x["id"], y["id"], z["id"]}
    assert ids(store.list_docs(types=["이슈기록"])) == {x["id"]}
    assert ids(store.list_docs(q="레귤레이터")) == {y["id"]}  # trigram
    assert ids(store.list_docs(q="희석")) == {x["id"], z["id"]}  # 2글자 → LIKE
    assert ids(store.list_docs(q="협")) == {z["id"]}  # 1글자
    assert ids(store.list_docs(q="사양 지연")) == {x["id"]}  # 여러 단어 AND
    r = store.list_docs(q="레귤레이터")
    assert "<mark>레귤레이터</mark>" in r["items"][0]["snippet_html"]
    assert ids(store.list_docs(tags=["A사"], q="비율")) == {z["id"]}
    today = M.now().strftime("%Y-%m-%d")
    assert len(store.list_docs(date_from=today)["items"]) == 3
    assert len(store.list_docs(date_to="2000-01-01")["items"]) == 0
    titles = [i["title"] for i in store.list_docs(sort="title")["items"]]
    assert titles == sorted(titles)
    store.save(y["id"], {"status": "완료"})
    store.save(z["id"], {"status": "예정"})
    assert [i["id"] for i in store.list_docs(sort="status")["items"]] == [x["id"], z["id"], y["id"]]  # 진행→예정→완료
    assert ids(store.list_docs(statuses=["진행", "완료"])) == {x["id"], y["id"]}
    w = store.create("빈문서", "상태 없음")
    assert ids(store.list_docs(statuses=[""])) == {w["id"]}
    st = {s["status"]: s["count"] for s in store.statuses()}
    assert st == {"진행": 1, "예정": 1, "완료": 1, "": 1}
    tags = {t["tag"]: t["count"] for t in store.tags()}
    assert tags == {"ProjA": 2, "A사": 2}


def test_external_file_without_frontmatter(store):
    p = store.root / "notes" / "메모 그냥.md"
    p.write_text("# 외부 파일\n본문입니다.\n", encoding="utf-8")
    store.sync(force=True)
    items = store.list_docs()["items"]
    it = next(i for i in items if i["path"] == "notes/메모 그냥.md")
    assert it["title"] == "메모 그냥"
    d = store.save(it["id"], {"title": "외부 파일 정리"})
    assert M.id_from_filename(Path(d["path"]).name) == d["id"]
    assert "id: " in read(store.root / d["path"])


def test_index_md_and_claude_md(store):
    store.create("빈문서", "목록 | 확인")
    store.write_index_md()
    text = read(store.root / "_index.md")
    assert "목록 \\| 확인" in text and "## notes" in text and "## ai_outputs" in text
    assert "## 꼭 지킬 것" in read(store.root / "CLAUDE.md")
    assert (store.root / ".claude" / "commands" / "period-summary.md").exists()
    assert {t["name"] for t in store.templates()} == {"이슈기록", "빈문서"}


def test_existing_claude_md_not_overwritten(tmp_path):
    root = tmp_path / "r3"
    root.mkdir()
    (root / "CLAUDE.md").write_text("내가 고친 안내\n", encoding="utf-8")
    s = Store(root)
    s.init()
    assert read(root / "CLAUDE.md") == "내가 고친 안내\n"
    assert len(list((root / ".claude" / "commands").glob("*.md"))) == 7
    assert (root / "AI작성규칙.md").is_file()
    s.close()


def test_template_body_and_existing_templates_not_overwritten(tmp_path):
    root = tmp_path / "r2"
    (root / "templates").mkdir(parents=True)
    (root / "templates" / "회의록.md").write_text("---\ntype: 회의록\n---\n## 참석자\n- {{today}}\n", encoding="utf-8")
    s = Store(root)
    s.init()
    assert [t["name"] for t in s.templates()] == ["회의록"]
    assert s.template_body("회의록").startswith("## 참석자\n- " + M.now().strftime("%Y-%m-%d"))
    s.close()


def test_files_and_resolve(store):
    d = store.create("빈문서", "첨부")
    a = store.save_asset("image.png", b"\x89PNG", d["id"])
    assert a["rel"].startswith("assets/") and a["link"].startswith("../assets/")
    f1 = store.save_attachment("보고서 v1.pdf", b"1", d["id"])
    f2 = store.save_attachment("보고서 v1.pdf", b"2", d["id"])
    assert f1["name"] == "보고서 v1.pdf" and f2["name"] == "보고서 v1(2).pdf"
    assert f1["link"] == "../attachments/보고서%20v1.pdf"
    assert store.resolve_target(f1["link"], d["id"]) == (store.root / "attachments" / "보고서 v1.pdf").resolve()
    assert store.resolve_target("file:///D:/Work/프로젝트/A사%20도면", None) == Path("D:/Work/프로젝트/A사 도면")
    store.remove_attachment(f2["rel"])
    assert not (store.root / f2["rel"]).exists()
    with pytest.raises(StoreError):
        store.remove_attachment("notes/" + Path(d["path"]).name)


def test_delete_moves_to_trash(store):
    d = store.create("빈문서", "지울 문서")
    r = store.delete(d["id"])
    assert (store.root / r["trashed"]).exists()
    assert all(i["id"] != d["id"] for i in store.list_docs()["items"])


def test_trash_list_restore_purge(store):
    a = store.create("빈문서", "복구할 문서")
    b = store.create("빈문서", "참조")
    store.save(a["id"], {"body": "내용 A\n", "tags": ["T"]})
    store.save(b["id"], {"body": f"[복구할 문서]({Path(a['path']).name})\n"})
    orig = a["path"]
    name = store.delete(a["id"])["name"]
    items = store.list_trash()
    assert [(i["name"], i["title"], i["orig"], i["tags"]) for i in items] == [(name, "복구할 문서", orig, ["T"])]
    assert store.trash_count() == 1
    assert store.get_trash(name)["body"].strip() == "내용 A"
    assert store.get_doc(b["id"])["backlinks"] == []
    # 복구: 원래 경로·id 그대로, 링크도 다시 이어짐
    r = store.restore_trash(name)
    assert r["path"] == orig and r["id"] == a["id"]
    assert [x["id"] for x in store.get_doc(a["id"])["backlinks"]] == [b["id"]]
    assert store.list_trash() == []
    # 원래 자리에 같은 이름 파일이 있으면 복구 거부
    name2 = store.delete(a["id"])["name"]
    (store.root / orig).write_text("---\ntitle: 새로 생김\n---\n", encoding="utf-8")
    with pytest.raises(StoreError) as e:
        store.restore_trash(name2)
    assert e.value.status == 409
    # 영구 삭제
    store.purge_trash(name2)
    assert not (store.trash_dir / name2).exists() and store.list_trash() == []
    # 잘못된 이름(경로 탈출 등)은 거부
    for bad in ("../notes/x.md", "_trash.json", "없는파일.md"):
        with pytest.raises(StoreError):
            store.purge_trash(bad)


def test_trash_legacy_file_without_manifest(store):
    """기록(_trash.json) 없이 들어 있던 예전 휴지통 파일 → notes/ 원래 이름으로 복구."""
    store.trash_dir.mkdir(exist_ok=True)
    (store.trash_dir / "20261124121404_20261124-1209_예전_문서.md").write_text("---\nid: 20261124-1209\ntitle: 예전 문서\n---\n본문\n", encoding="utf-8")
    it = store.list_trash()[0]
    assert it["orig"] == "notes/20261124-1209_예전_문서.md" and it["deleted"] == "2026-11-24T12:14:04"
    r = store.restore_trash(it["name"])
    assert r["path"] == "notes/20261124-1209_예전_문서.md" and r["id"] == "20261124-1209"


# ---------- API ----------
def test_api_flow(tmp_path, monkeypatch):
    monkeypatch.setenv("RECORD_APP_CONFIG", str(tmp_path / "config.json"))
    from app import config as C
    from app.server import create_app
    cfg = dict(C.DEFAULTS, records_dir=str(tmp_path / "rec"), open_browser=False)
    with TestClient(create_app(cfg)) as c:
        m = c.get("/api/meta").json()
        assert [t["name"] for t in m["templates"]] == ["이슈기록", "빈문서"]
        d = c.post("/api/docs", json={"template": "이슈기록", "title": "API 문서"}).json()
        r = c.put(f"/api/docs/{d['id']}", json={"body": "검색어테스트 본문\n", "tags": ["T1"], "base_mtime": d["mtime"]})
        assert r.status_code == 200
        assert c.put(f"/api/docs/{d['id']}", json={"body": "x", "base_mtime": d["mtime"] - 100}).status_code == 409
        lst = c.get("/api/docs", params={"q": "검색어테스트"}).json()
        assert lst["count"] == 1 and lst["folders"]["notes"] == 1
        up = c.post("/api/assets", files={"file": ("image.png", b"\x89PNG", "image/png")}, data={"doc_id": d["id"]}).json()
        assert c.get("/rec/" + up["rel"]).content == b"\x89PNG"
        assert c.get("/rec/.index/index.db").status_code == 404
        assert c.get("/api/docs/없는id").status_code == 404


# ---------- 태그 병합 ----------
def test_tag_merge_suggestions_and_merge(store):
    a = store.create("빈문서", "가")
    b = store.create("빈문서", "나")
    c = store.create("빈문서", "다")
    store.save(a["id"], {"tags": ["Proja", "송풍기"], "body": "본문 A\n"})
    store.save(b["id"], {"tags": ["ProjA", "송풍기점검"]})
    store.save(c["id"], {"tags": ["pro-ja", "회의", "Proja"]})
    groups = store.tag_merge_suggestions(3)
    case = next(g for g in groups if g["kind"] == "case")
    assert {t["tag"] for t in case["tags"]} == {"Proja", "ProjA", "pro-ja"}
    assert case["target"] == "Proja"  # 가장 많이 쓴 태그 추천
    sim = next(g for g in groups if g["kind"] == "similar")
    assert {t["tag"] for t in sim["tags"]} == {"송풍기", "송풍기점검"} and "송풍기" in sim["reason"]
    assert not any("회의" in {t["tag"] for t in g["tags"]} for g in groups)
    assert all(g["kind"] != "similar" for g in store.tag_merge_suggestions(4))  # 기준 글자수 올리면 빠짐

    pa = store.root / store.get_doc(a["id"])["path"]
    before = M.split_frontmatter(read(pa))[0]
    r = store.merge_tags(["Proja", "ProjA", "pro-ja"], "ProjA")
    assert len(r["changed"]) == 2  # 이미 ProjA만 쓰던 문서(나)는 바꿀 필요 없음
    assert store.get_doc(a["id"])["tags"] == ["ProjA", "송풍기"]
    assert store.get_doc(c["id"])["tags"] == ["ProjA", "회의"]  # 중복은 하나로
    after_meta, after_body = M.split_frontmatter(read(pa))
    assert after_meta["updated"] == before["updated"] and after_body.strip() == "본문 A"  # 태그만 바뀜
    assert {t["tag"]: t["count"] for t in store.tags()}["ProjA"] == 3
    assert "Proja" not in {t["tag"] for t in store.tags()}
    # 새 이름으로 병합(이름 바꾸기)
    store.merge_tags(["송풍기", "송풍기점검"], "송풍기 설비")
    assert store.get_doc(b["id"])["tags"] == ["ProjA", "송풍기 설비"]
    with pytest.raises(StoreError):
        store.merge_tags(["회의"], "회의")


# ---------- 쓰이지 않는 그림·첨부 ----------
def _age(p: Path, days: float):
    t = time.time() - days * 86400
    os.utime(p, (t, t))


def test_unused_files_and_trash_files(store):
    a = store.create("빈문서", "그림 문서")
    b = store.create("빈문서", "다른 문서")
    used = store.save_asset("image.png", b"1", a["id"])
    gone = store.save_asset("image.png", b"2", a["id"])           # 붙였다가 지운 그림
    att = store.save_attachment("보고서 v1.pdf", b"3", a["id"])     # 본문 링크로 사용
    html_img = store.save_asset("x.png", b"4", a["id"])            # HTML <img> 로 사용
    shared = store.save_attachment("공용.xlsx", b"5", b["id"])     # 다른 문서에서 사용
    fresh = store.save_attachment("방금.txt", b"6", a["id"])       # 방금 붙였다 지움 → 하루 지나기 전엔 제외
    store.save(a["id"], {"body": f"![]({used['link']})\n[보고서]({att['link']})\n<img src=\"{html_img['link']}\">\n"})
    store.save(b["id"], {"body": f"[공용]({shared['link']})\n"})
    for f in (used, gone, att, html_img, shared):
        _age(store.root / f["rel"], 3)
    r = store.unused_files(1)
    assert [i["rel"] for i in r["items"]] == [gone["rel"]]
    assert r["recent_skipped"] == 1 and r["items"][0]["is_image"]
    assert {i["rel"] for i in store.unused_files(0)["items"]} == {gone["rel"], fresh["rel"]}
    # 휴지통으로 옮김 — 사용 중인 파일은 거부
    t = store.trash_files([gone["rel"], used["rel"], "notes/" + Path(a["path"]).name])
    assert [m["rel"] for m in t["moved"]] == [gone["rel"]]
    assert {s["rel"] for s in t["skipped"]} == {used["rel"], "notes/" + Path(a["path"]).name}
    assert not (store.root / gone["rel"]).exists()
    assert (store.root / t["moved"][0]["to"]).exists() and t["moved"][0]["to"].startswith(".trash/files/assets/")
    assert store.list_trash() == []  # 파일 휴지통은 문서 휴지통 목록에 섞이지 않음


def test_trashed_doc_keeps_files_and_purge_with_files(store):
    a = store.create("빈문서", "지울 문서")
    b = store.create("빈문서", "남는 문서")
    only = store.save_asset("image.png", b"1", a["id"])
    both = store.save_attachment("공용.pdf", b"2", a["id"])
    store.save(a["id"], {"body": f"![]({only['link']}) [공용]({both['link']})\n"})
    store.save(b["id"], {"body": f"[공용]({both['link']})\n"})
    for f in (only, both):
        _age(store.root / f["rel"], 3)
    name = store.delete(a["id"])["name"]
    assert store.unused_files(1)["items"] == []  # 휴지통 문서의 그림은 '사용 중'
    assert [f["rel"] for f in store.exclusive_files(name)] == [only["rel"]]
    r = store.purge_trash(name, with_files=True)
    assert r["removed_files"] == [only["rel"]]
    assert not (store.root / only["rel"]).exists() and (store.root / both["rel"]).exists()


def test_empty_trash(store):
    a = store.create("빈문서", "지울 문서 1")
    b = store.create("빈문서", "지울 문서 2")
    keep = store.create("빈문서", "남는 문서")
    only = store.save_asset("a.png", b"1", a["id"])
    shared = store.save_attachment("공용.pdf", b"2", a["id"])
    store.save(a["id"], {"body": f"![]({only['link']}) [공용]({shared['link']})\n"})
    store.save(keep["id"], {"body": f"[공용]({shared['link']})\n"})
    store.delete(a["id"])
    store.delete(b["id"])
    # 쓰지 않는 파일 정리·inbox 버리기로 휴지통에 들어간 것
    (store.trash_dir / "files" / "assets").mkdir(parents=True)
    (store.trash_dir / "files" / "assets" / "old.png").write_bytes(b"old")
    (store.trash_dir / "inbox").mkdir()
    (store.trash_dir / "inbox" / "20261129_메일.eml").write_bytes(b"mail")
    sm = store.trash_summary()
    assert sm["docs"] == 2 and [f["rel"] for f in sm["files"]] == [only["rel"]]
    assert sm["trashed_files"]["count"] == 1 and sm["inbox"]["count"] == 1
    r = store.empty_trash(with_files=True)
    assert r == {"docs": 2, "removed_files": [only["rel"]], "extra": 2}
    assert store.list_trash() == [] and store.trash_count() == 0
    assert not (store.root / only["rel"]).exists() and (store.root / shared["rel"]).exists()  # 살아 있는 문서가 쓰는 건 남김
    assert not (store.trash_dir / "files").exists() and not (store.trash_dir / "inbox").exists()
    assert store.get_doc(keep["id"])["title"] == "남는 문서"
    # 그림·첨부를 남기는 선택
    c = store.create("빈문서", "지울 문서 3")
    f = store.save_asset("c.png", b"3", c["id"])
    store.save(c["id"], {"body": f"![]({f['link']})\n"})
    store.delete(c["id"])
    assert store.empty_trash(with_files=False)["removed_files"] == []
    assert (store.root / f["rel"]).exists()
    assert store.empty_trash() == {"docs": 0, "removed_files": [], "extra": 0}  # 빈 휴지통도 문제없음


def test_ai_commands_prefers_user_copy(store):
    r = store.ai_commands()
    assert r["records_dir"] == str(store.root.resolve())
    names = [c["name"] for c in r["commands"]]
    assert names[:7] == ["period-summary", "topic-summary", "issue-status", "todo-list", "fill-summary", "draft-report", "write-doc"]
    # 기록 바탕 글쓰기: 작성 규칙 파일이 기록 폴더에 깔리고, 명령이 그 파일을 읽게 한다
    assert r["rules_file"] == str((store.root / "AI작성규칙.md").resolve()) and (store.root / "AI작성규칙.md").is_file()
    wd = r["commands"][6]
    assert wd["takes_args"] and "AI작성규칙.md" in wd["body"] and "ai_outputs/" in wd["body"]
    assert "AI작성규칙.md" in (store.root / "CLAUDE.md").read_text(encoding="utf-8")
    # 글을 쓰는 명령은 모두 작성 규칙을 읽고, 표만 뽑는 명령은 읽지 않는다
    assert {c["name"] for c in r["commands"] if "AI작성규칙.md" in c["body"]} == {"write-doc", "draft-report", "period-summary", "topic-summary"}
    ps = r["commands"][0]
    assert ps["takes_args"] and "$ARGUMENTS" in ps["body"] and ps["argument_hint"]
    # 사용자가 records 쪽 명령을 고치면 그 내용이 쓰인다
    (store.root / ".claude" / "commands" / "todo-list.md").write_text("---\ndescription: 내 할일\n---\n내 방식으로 모아줘\n", encoding="utf-8")
    td = next(c for c in store.ai_commands()["commands"] if c["name"] == "todo-list")
    assert td["description"] == "내 할일" and td["body"] == "내 방식으로 모아줘" and not td["takes_args"]


# ---------- 내보내기 ----------
def test_export_docx(store, tmp_path):
    from docx import Document
    from app import export as X
    a = store.create("빈문서", "내보낼 문서")
    img = store.save_asset("image.png", bytes.fromhex(
        "89504e470d0a1a0a0000000d4948445200000001000000010806000000"
        "1f15c4890000000d4944415478da63f8ffffff7f0009fb03fd2a86e38a0000000049454e44ae426082"), a["id"])
    store.save(a["id"], {"tags": ["T"], "status": "진행", "body":
        f"## 제목\n\n- 하나\n- [x] 끝\n\n1. 첫째\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n```py\nx = 1\n```\n\n![]({img['link']}) [웹](https://example.com)\n"})
    d = store.get_doc(a["id"])
    out = X.to_docx(d, d["body"], (store.root / d["path"]).parent, store.root, tmp_path / "a.docx", True)
    doc = Document(str(out))
    texts = [p.text for p in doc.paragraphs]
    assert texts[0] == "내보낼 문서" and "상태: 진행" in texts[1]
    assert "• 하나" in texts and "☑ 끝" in texts and "1. 첫째" in texts
    assert [[c.text for c in r.cells] for r in doc.tables[0].rows] == [["a", "b"], ["1", "2"]]
    assert len(doc.inline_shapes) == 1
    out2 = X.to_docx(d, d["body"], (store.root / d["path"]).parent, store.root, tmp_path / "b.docx", False)
    assert "상태: 진행" not in Document(str(out2)).paragraphs[1].text  # 머리 정보 빼기


def test_image_display_width(store, tmp_path):
    """그림의 보이는 폭 `![설명|400](…)`: Word 크기, 목록 글"""
    import struct
    import zlib
    from docx import Document
    from docx.shared import Cm
    from app import export as X, mdfile as M

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    png = (bytes.fromhex("89504e470d0a1a0a") + chunk(b"IHDR", struct.pack(">IIBBBBB", 800, 400, 8, 0, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(bytes(801) * 400)) + chunk(b"IEND", b""))
    a = store.create("빈문서", "그림 크기")
    link = store.save_asset("image.png", png, a["id"])["link"]
    body = (f"![배치도|200]({link})\n\n![|2000]({link})\n\n![없음|300](../assets/none.png)\n\n"
            f"| a | b |\n| - | - |\n| ![칸\\|100]({link}) | 2 |\n")
    store.save(a["id"], {"body": body})
    d = store.get_doc(a["id"])
    assert d["body"].strip() == body.strip()
    doc = Document(str(X.to_docx(d, d["body"], (store.root / d["path"]).parent, store.root, tmp_path / "a.docx", False)))
    xml = doc.element.body.xpath(".//wp:inline/wp:extent")  # 표 안의 그림까지
    sizes = [(int(x.get("cx")), int(x.get("cy"))) for x in xml]
    assert sizes[0] == (200 * 9525, 100 * 9525)
    assert sizes[1][0] == Cm(15) and abs(sizes[1][1] - Cm(15) / 2) < 2  # 본문 폭까지만
    assert sizes[2] == (100 * 9525, 50 * 9525) and len(doc.tables[0].rows[1].cells) == 2
    assert any(p.text == "[그림: 없음]" for p in doc.paragraphs)
    assert M.plain_inline(f"앞 ![배치도|200]({link}) [글|300](x.md)") == "앞 배치도 글|300"
    assert M.first_sentence(f"![배치도|200]({link})") == "배치도"


def test_caption_docx(store, tmp_path):
    """그림·표 바로 위·아래의 '그림: …' '표: …' 문단은 Word 캡션"""
    from docx import Document
    from app import export as X
    body = """표: 맨 앞 본문

끝

![a](../assets/none.png)

그림 1: **배치도**

표: 점검 결과

| a | b |
| - | - |
| 표: 칸 | 2 |

그림: 표 옆은 아님

| c |
| - |
| 1 |

표: 아래 캡션

- ![b](../assets/none.png)

  그림: 목록 안

```mermaid
graph TD
```

그림: 흐름도
"""
    a = store.create("빈문서", "캡션")
    store.save(a["id"], {"body": body})
    d = store.get_doc(a["id"])
    doc = Document(str(X.to_docx(d, d["body"], (store.root / d["path"]).parent, store.root, tmp_path / "c.docx", False)))
    caps = [p.text for p in doc.paragraphs if p.style.name == "Caption"]
    assert caps == ["그림 1: 배치도", "표: 점검 결과", "표: 아래 캡션", "그림: 목록 안", "그림: 흐름도"]
    by = {p.text: p for p in doc.paragraphs}
    assert by["[그림: a]"].paragraph_format.keep_with_next and by["표: 점검 결과"].paragraph_format.keep_with_next
    assert by["표: 아래 캡션"]._p.getprevious().tag.endswith("}tbl")  # 표에 바로 붙음


def test_search_symbols(store):
    """md 에 이스케이프로 저장된 글자도 화면에 보이는 글자로 찾기"""
    from app import mdfile as M
    a = store.create("빈문서", "기호")
    body = ("R&amp;D qq\\_ww\\_ee 온도&lt;50 \\[초안\\] 3\\*4\\*5 **중요**한 ==형광==펜 x==1, y==2\n\n"
            "`a\\_code` 와\n\n```\nb\\_code &amp; **c**d\n```\n\n뒤 zz\\_yy\n")
    store.save(a["id"], {"body": body})
    find = lambda q: [i["id"] for i in store.list_docs(q=q)["items"]]  # noqa: E731
    for q in ("R&D", "R&", "qq_ww_ee", "온도<50", "[초안]", "3*4*5", "중요한", "형광펜", "x==1", "a\\_code", "b\\_code", "**c**d", "zz_yy"):
        assert find(q) == [a["id"]], q
    assert find("R%D") == [] and find("&amp;D") == []
    it = store.list_docs(q="qq_ww_ee")["items"][0]
    assert "<mark>qq_ww_ee</mark>" in it["snippet_html"] and "R&amp;D" in it["snippet_html"]
    assert it["excerpt"].startswith("R&D qq_ww_ee 온도<50 [초안] 3*4*5 중요한 형광펜 x==1")
    assert store.get_doc(a["id"])["body"].strip() == body.strip()  # 본문은 그대로
    assert M.plain_inline("온도<50 습도>30 <b>굵</b> a\\_b R&amp;D ==형광== D:\\work") == "온도<50 습도>30 굵 a_b R&D 형광 D:\\work"


def test_highlight_align_docx(store, tmp_path):
    """형광펜·첨자·표 열 맞춤 → Word"""
    from docx import Document
    from docx.enum.text import WD_ALIGN_PARAGRAPH as WA
    from app import export as X
    body = ("앞 ==형광 **굵게**== 뒤 a == b == c `==코드==` \\==아님==\n\nH<sub>2</sub>O <mark>표시</mark> 끝\n\n"
            "| 왼 | 가 | 오 |\n| --- | :---: | ---: |\n| a | b | 10 |\n")
    a = store.create("빈문서", "형광")
    store.save(a["id"], {"body": body})
    d = store.get_doc(a["id"])
    doc = Document(str(X.to_docx(d, d["body"], (store.root / d["path"]).parent, store.root, tmp_path / "h.docx", False)))
    p1 = next(p for p in doc.paragraphs if p.text.startswith("앞"))
    p2 = next(p for p in doc.paragraphs if p.text.startswith("H"))
    assert p1.text == "앞 형광 굵게 뒤 a == b == c ==코드== ==아님=="
    assert "".join(r.text for r in p1.runs if r.font.highlight_color) == "형광 굵게"
    assert [r.text for r in p2.runs if r.font.subscript] == ["2"] and [r.text for r in p2.runs if r.font.highlight_color] == ["표시"]
    for row in doc.tables[0].rows:
        assert [c.paragraphs[0].alignment for c in row.cells] == [None, WA.CENTER, WA.RIGHT]


def test_footnotes(store, tmp_path):
    """각주 `[^1]` · `[^1]: 내용`: Word 실제 각주, 검색·목록 글"""
    import zipfile
    from docx import Document
    from app import export as X, mdfile as M
    body = ("첫 문장[^b]은 여기. 둘째[^1][^b] 없음[^x] `[^1]` \\[^1\\]\n\n| 표[^t] |\n| --- |\n| 1 |\n\n"
            "```\n[^1]: 코드 안\n```\n\n[^1]: 낱말\n[^b]: **굵은** `코드` [링크](https://example.com) 내용\n이어진 줄\n\n[^t]: 표 각주\n\n[^안씀]: 남은 내용\n\n끝 문단\n")
    a = store.create("빈문서", "각주")
    store.save(a["id"], {"body": body})
    d = store.get_doc(a["id"])
    assert d["body"].strip() == body.strip()
    out = X.to_docx(d, d["body"], (store.root / d["path"]).parent, store.root, tmp_path / "f.docx", False)
    doc = Document(str(out))
    texts = [p.text for p in doc.paragraphs]
    assert "첫 문장은 여기. 둘째, 1 없음[^x] [^1] [^1]" in texts  # 두 번째로 가리킨 것은 번호만
    assert "[^안씀]: 남은 내용" in texts and "끝 문단" in texts and not any("낱말" in t for t in texts)
    ids = [r.get(X.qn("w:id")) for r in doc.element.body.iter(X.qn("w:footnoteReference"))]
    assert ids == ["1", "2", "3"]
    with zipfile.ZipFile(out) as z:
        xml = z.read("word/footnotes.xml")
        assert b"footnotes+xml" in z.read("[Content_Types].xml") and b"footnotes.xml" in z.read("word/_rels/document.xml.rels")
    root = X.etree.fromstring(xml)
    notes = {n.get(X.qn("w:id")): "".join(t.text or "" for t in n.iter(X.qn("w:t"))).strip() for n in root}
    assert notes == {"-1": "", "0": "", "1": "굵은 코드 링크 내용 이어진 줄", "2": "낱말", "3": "표 각주"}
    assert b"hyperlink" not in xml
    for q in ("문장은", "낱말", "남은 내용"):
        assert [i["id"] for i in store.list_docs(q=q)["items"]] == [a["id"]], q
    assert M.first_sentence("가나다[^1] 라마\n\n[^1]: 각주 글\n") == "가나다 라마"
    # 각주가 없는 문서에는 각주 파일을 만들지 않는다
    store.save(a["id"], {"body": "글[^1]\n"})
    d = store.get_doc(a["id"])
    out = X.to_docx(d, d["body"], (store.root / d["path"]).parent, store.root, tmp_path / "g.docx", False)
    with zipfile.ZipFile(out) as z:
        assert "word/footnotes.xml" not in z.namelist()


# ---------- 중요(★) ----------
def test_important_star(store):
    a = store.create("빈문서", "중요한 문서")
    b = store.create("빈문서", "보통 문서")
    store.save(a["id"], {"body": "본문\n", "tags": ["T"]})
    before = store.get_doc(a["id"])
    r = store.set_important(a["id"], True)
    assert r["important"] is True
    d = store.get_doc(a["id"])
    assert d["important"] and d["updated"] == before["updated"] and d["body"] == before["body"]  # 수정일·본문 그대로
    assert "important: true" in read(store.root / d["path"])
    assert [i["id"] for i in store.list_docs(important=True)["items"]] == [a["id"]]
    assert store.folder_counts()["important"] == 1
    assert next(i for i in store.list_docs()["items"] if i["id"] == b["id"])["important"] is False
    # 내용 저장해도 별표 유지
    store.save(a["id"], {"body": "고친 본문\n"})
    assert store.get_doc(a["id"])["important"]
    store.write_index_md()
    assert "★ [중요한 문서]" in read(store.root / "_index.md")
    # 끄면 frontmatter 에서 빠짐
    store.set_important(a["id"], False)
    assert "important" not in read(store.root / store.get_doc(a["id"])["path"])
    assert store.list_docs(important=True)["items"] == []



# ---------- 할 일 모아보기 ----------
def test_iter_tasks_skips_code_and_tracks_section():
    body = "\n## 조치\n- [ ] 장비 **점검** [도면](a.md)\n  - [x] 끝남\n1. [ ] 번호\n```\n- [ ] 코드 안\n```\n* [X] 대문자\n"
    ts = list(M.iter_tasks(body))
    assert [(t["line"], t["checked"], t["plain"]) for t in ts] == [
        (2, False, "장비 점검 도면"), (3, True, "끝남"), (4, False, "번호"), (8, True, "대문자")]
    assert ts[0]["section"] == "조치" and ts[1]["indent"] == 2
    assert M.set_task_checked("  - [ ] 가", True) == "  - [x] 가"
    assert M.set_task_checked("1. [X] 가", False) == "1. [ ] 가"


def test_todos_collect_and_toggle(store):
    a = store.create("빈문서", "A사 설치")
    b = store.create("빈문서", "회의")
    store.save(a["id"], {"body": "## 할 일\n- [ ] 도면 받기\n- [x] 견적 보내기\n- [ ] 일정 잡기\n", "tags": ["ProjA"], "status": "진행"})
    store.save(b["id"], {"body": "- [ ] 회의록 공유\n", "tags": ["회의"]})
    ai = store.create("빈문서", "AI 정리", folder="ai_outputs")
    store.save(ai["id"], {"body": "- [ ] 도면 받기\n"})  # ai_outputs 는 모으지 않는다
    r = store.todos()
    assert r["count"] == 3 and {g["id"] for g in r["groups"]} == {a["id"], b["id"]}
    assert store.folder_counts()["todo"] == 3
    # 문서 조건(태그·상태)과 검색어(할 일 글자)
    assert [g["id"] for g in store.todos(tags=["ProjA"])["groups"]] == [a["id"]]
    assert store.todos(statuses=["진행"])["count"] == 2
    assert [t["plain"] for g in store.todos(q="일정")["groups"] for t in g["todos"]] == ["일정 잡기"]
    # 체크하면 md 파일에 반영되고 목록에서 빠짐, updated 갱신
    t = next(t for t in store.todos(tags=["ProjA"])["groups"][0]["todos"] if t["plain"] == "도면 받기")
    before = store.get_doc(a["id"])
    time.sleep(1.1)
    store.set_todo(a["id"], t["line"], t["text"], True)
    d = store.get_doc(a["id"])
    assert "- [x] 도면 받기" in read(store.root / d["path"]) and d["updated"] != before["updated"]
    assert store.todos()["count"] == 2
    # 화면이 본 뒤 줄이 밀려도 같은 글자의 항목을 찾아 되돌린다
    store.save(a["id"], {"body": "메모 추가\n\n" + store.get_doc(a["id"])["body"]})
    store.set_todo(a["id"], t["line"], t["text"], False)
    assert "- [ ] 도면 받기" in read(store.root / store.get_doc(a["id"])["path"])
    # 항목이 사라졌으면 바꾸지 않음
    with pytest.raises(StoreError):
        store.set_todo(a["id"], 0, "없는 항목", True)

# ---------- 맥 대응 · 업데이트 · 노트 백업 ----------
def test_mac_paths_and_nfc():
    import unicodedata
    from app import osutil
    nfd = unicodedata.normalize("NFD", "회의록")
    assert osutil.nfc(nfd) == "회의록"
    assert M.safe_title(nfd + " 1차") == "회의록_1차"
    assert M.file_url("/Users/kim/문서/a b.pdf") == "file:///Users/kim/문서/a%20b.pdf"


def test_upload_name_is_nfc(store):
    import unicodedata
    r = store.save_attachment(unicodedata.normalize("NFD", "견적서.hwp"), b"x", None)
    assert r["name"] == "견적서.hwp"


def _make_zip(files: dict, top="record_app-abc") -> bytes:
    import io
    import zipfile
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for rel, data in files.items():
            z.writestr(f"{top}/{rel}", data)
    return buf.getvalue()


def test_updater_zip_apply_keeps_pc_files(tmp_path, monkeypatch):
    from app import updater as U
    root = tmp_path / "app_root"
    (root / "app").mkdir(parents=True)
    (root / "app" / "__main__.py").write_text("old", encoding="utf-8")
    (root / "app" / "gone.py").write_text("old", encoding="utf-8")
    (root / "config.json").write_text('{"mine": 1}', encoding="utf-8")
    (root / "logs").mkdir()
    (root / "logs" / "server.log").write_text("log", encoding="utf-8")
    monkeypatch.setattr(U, "APP_ROOT", root)
    monkeypatch.setattr(U, "VERSION_FILE", root / ".app_version")
    monkeypatch.setattr(U, "MANIFEST_FILE", root / ".app_files.json")
    monkeypatch.setattr(U, "COMMIT_FILE", root / "app" / "_commit.txt")
    (root / ".app_files.json").write_text('["app/__main__.py", "app/gone.py"]', encoding="utf-8")
    data = _make_zip({"app/__main__.py": "new", "app/static/index.html": "<html>", "config.json": "{}",
                      "requirements.txt": "x"})

    class R:
        def __init__(self, d): self.d = d
        def read(self): return self.d
        def __enter__(self): return self
        def __exit__(self, *a): return False
    monkeypatch.setattr(U, "_urlopen", lambda req, timeout=0: R(data))
    U.Updater({"update_repo": "me/record_app"})._apply_zip("abc123")
    assert (root / "app" / "__main__.py").read_text(encoding="utf-8") == "new"
    assert (root / "app" / "static" / "index.html").exists()
    assert not (root / "app" / "gone.py").exists()          # 새 버전에서 빠진 파일 정리
    assert (root / "config.json").read_text(encoding="utf-8") == '{"mine": 1}'  # PC 설정 유지
    assert (root / "logs" / "server.log").exists()
    assert U.local_sha() == "abc123"


def test_updater_disabled_without_repo():
    from app.updater import Updater
    assert Updater({"update_repo": ""}).check()["enabled"] is False


def test_backup_local_commit(tmp_path):
    import shutil as sh
    if not sh.which("git"):
        pytest.skip("git 없음")
    from app.backup import Backup
    root = tmp_path / "records"
    (root / "notes").mkdir(parents=True)
    (root / ".index").mkdir()
    (root / "notes" / "a.md").write_text("# 가\n", encoding="utf-8")
    (root / ".index" / "index.db").write_bytes(b"db")
    b = Backup(root, {"backup_remote": "", "backup_branch": "backup-test"})
    r = b.run()
    assert r["committed"] and not r["pushed"] and r["branch"] == "backup-test"
    files = b._git("ls-files").splitlines()
    assert "notes/a.md" in files and not any(f.startswith(".index") for f in files)
    assert b.run()["committed"] is False  # 바뀐 것이 없으면 커밋 안 함
    st = b.status()
    assert st["repo"] and st["changed"] == 0


def test_doc_history_and_restore(tmp_path, monkeypatch):
    import shutil as sh
    if not sh.which("git"):
        pytest.skip("git 없음")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(tmp_path / "config.json"))
    from app import config as C
    from app.server import create_app
    cfg = dict(C.DEFAULTS, records_dir=str(tmp_path / "rec"), open_browser=False, backup_branch="backup-test")
    with TestClient(create_app(cfg)) as c:
        d = c.post("/api/docs", json={"template": "빈문서", "title": "첫 제목"}).json()
        did = d["id"]
        # 백업 전에는 이전 버전 없음
        assert c.get(f"/api/docs/{did}/history").json()["enabled"] is False
        c.put(f"/api/docs/{did}", json={"body": "줄1\n줄2\n줄3\n", "tags": ["A"], "status": "진행", "force": True})
        assert c.post("/api/backup/run").status_code == 200
        # 제목(파일명)과 본문을 바꾸고 다시 백업
        c.put(f"/api/docs/{did}", json={"title": "바뀐 제목", "body": "줄1\n고친 줄\n줄3\n", "tags": ["B"], "force": True})
        assert c.post("/api/backup/run").status_code == 200
        c.put(f"/api/docs/{did}", json={"body": "줄1\n고친 줄\n줄3\n백업 안 된 줄\n", "force": True})
        h = c.get(f"/api/docs/{did}/history").json()
        bk = [x for x in h["items"] if x["kind"] == "backup"]
        assert h["enabled"] and h["changed"] and len(bk) == 2
        assert any(x["kind"] == "local" for x in h["items"])  # 로컬 기록(바뀌기 전 판)도 함께 나온다
        old = bk[1]
        assert "첫_제목" in old["path"] and "바뀐_제목" in h["path"]  # 파일명이 바뀐 것도 따라감
        v = c.get(f"/api/docs/{did}/history/{old['sha']}", params={"path": old["path"]}).json()
        assert v["title"] == "첫 제목" and v["tags"] == ["A"] and "줄2" in v["body"]
        assert {"t": "-", "s": "줄2"} in v["diff"] and {"t": "+", "s": "백업 안 된 줄"} in v["diff"]
        assert {m["label"] for m in v["meta_changes"]} == {"제목", "태그"}
        # 되돌리면 예전 내용이 되고, 되돌리기 전 내용은 새 백업 커밋으로 남는다
        r = c.post(f"/api/docs/{did}/history/{old['sha']}/restore", json={"path": old["path"]})
        assert r.status_code == 200
        nd = r.json()
        assert nd["title"] == "첫 제목" and nd["tags"] == ["A"] and "줄2" in nd["body"] and "백업 안 된 줄" not in nd["body"]
        h2 = c.get(f"/api/docs/{did}/history").json()
        bk2 = [x for x in h2["items"] if x["kind"] == "backup"]
        assert len(bk2) == 3 and "되돌리기 전" in bk2[0]["msg"]
        assert any(x["kind"] == "local" and x["msg"] == "되돌리기 전" for x in h2["items"])
        pre = bk2[0]
        assert "백업 안 된 줄" in c.get(f"/api/docs/{did}/history/{pre['sha']}", params={"path": pre["path"]}).json()["body"]
        # 잘못된 버전 값은 거절
        assert c.get(f"/api/docs/{did}/history/zzz", params={"path": "notes/x.md"}).status_code == 404
        assert c.get(f"/api/docs/{did}/history/{old['sha']}", params={"path": "../x.md"}).status_code == 404


def test_backup_failure_classify_and_recover(tmp_path):
    import shutil as sh
    import subprocess
    if not sh.which("git"):
        pytest.skip("git 없음")
    from app import backup as B
    assert B.classify("fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com")["kind"] == "network"
    assert B.classify("remote: Repository not found.")["kind"] == "notfound"
    assert B.classify("! [rejected] backup-x -> backup-x (fetch first)")["kind"] == "rejected"
    assert B.classify("fatal: Authentication failed for 'https://github.com/a/b.git/'")["kind"] == "auth"
    assert B.classify("The requested URL returned error: 403")["kind"] == "auth"
    assert B.classify("SSL certificate problem: certificate has expired")["kind"] == "ssl"
    assert B.classify("fatal: Unable to create '.git/index.lock': File exists.")["kind"] == "lock"
    assert B.classify("뭔가 이상함")["kind"] == "other"

    root = tmp_path / "records"
    (root / "notes").mkdir(parents=True)
    (root / "notes" / "a.md").write_text("가\n", encoding="utf-8")
    remote = tmp_path / "remote.git"  # 아직 없음 → push 실패
    cfg = {"backup_remote": str(remote), "backup_branch": "backup-test", "backup_auto": "hourly"}
    b = B.Backup(root, cfg)
    with pytest.raises(B.BackupError):
        b.run(reason="자동")
    last = b.last
    assert last["error"] and last["stage"] == "push" and last["committed"] and last["kind"] == "notfound"
    assert last["fails"] == 1 and not last.get("ok_time")
    # 다시 시작해도(새 객체) 실패 기록이 남아 있고, 안 올라간 커밋 수를 알려 준다
    b2 = B.Backup(root, cfg)
    assert b2.last["error"] == last["error"]
    st = b2.status()
    assert st["unpushed"] == 1 and st["last"]["title"]
    # 재시도 시각: notfound 는 사람이 고쳐야 하므로 원래 주기(1시간) 뒤
    b2.last["time"] -= B.RETRY_SEC + 1
    assert b2.retry_due() is False
    b2.last["kind"] = "network"
    assert b2.retry_due() is True
    with pytest.raises(B.BackupError):
        b2.run()
    assert b2.last["fails"] == 2
    # 원격을 만들면 다시 시도가 성공하고 실패 기록이 지워진다
    subprocess.run(["git", "init", "-q", "--bare", str(remote)], check=True)
    r = b2.run()
    assert r["pushed"] and not b2.last.get("error") and b2.last["pushed_time"]
    assert b2.status()["unpushed"] == 0
    # 오래된 index.lock 은 자동으로 지움
    lock = root / ".git" / "index.lock"
    lock.write_text("", encoding="utf-8")
    old = time.time() - B.STALE_LOCK_SEC - 5
    os.utime(lock, (old, old))
    (root / "notes" / "a.md").write_text("나\n", encoding="utf-8")
    assert b2.run()["committed"] and not lock.exists()


def test_broken_links(store, tmp_path):
    a = store.create("빈문서", "링크 대상")
    b = store.create("빈문서", "링크 많은 문서")
    ext = tmp_path / "바깥 폴더"
    ext.mkdir()
    (ext / "있는 파일.txt").write_text("x", encoding="utf-8")
    (store.root / "assets" / "있는그림.png").write_bytes(b"\x89PNG")
    ok_url = "file:///" + str(ext / "있는 파일.txt").replace("\\", "/").replace(" ", "%20")
    gone_url = "file:///" + str(ext / "없는 파일.txt").replace("\\", "/").replace(" ", "%20")
    a_name = Path(a["path"]).name
    body = (f"[대상]({a_name}) [없는 문서](없는문서.md) ![그림](../assets/있는그림.png) ![없는그림](../assets/없음.png)\n"
            f"[있는 파일]({ok_url}) [없는 파일]({gone_url}) [웹](https://example.com) [위치](#제목) [메일](mailto:a@b.c)\n")
    store.save(b["id"], {"body": body})
    targets = [a_name, "없는문서.md", "../assets/있는그림.png", "../assets/없음.png", ok_url, gone_url,
               "https://example.com", "#제목", "mailto:a@b.c"]
    r = store.check_links(b["id"], targets)
    assert set(r["broken"]) == {"없는문서.md", "../assets/없음.png", gone_url} and r["unknown"] == []
    allr = store.broken_links()
    assert allr["count"] == 3 and {x["target"] for x in allr["items"]} == {"없는문서.md", "../assets/없음.png", gone_url}
    assert all(x["id"] == b["id"] for x in allr["items"]) and any(x["image"] for x in allr["items"])


def test_todo_due_dates(store):
    cal = chr(0x1F4C5)
    ts = list(M.iter_tasks(f"- [ ] 견적 회신 {cal} 2026-12-03\n- [ ] 마감 없음\n- [x] 끝 {cal} 2020-01-01\n"))
    assert [(t["plain"], t["due"]) for t in ts] == [("견적 회신", "2026-12-03"), ("마감 없음", ""), ("끝", "2020-01-01")]
    assert M.set_task_due(f"- [ ] 가 {cal} 2026-01-01", "2026-02-02") == f"- [ ] 가 {cal} 2026-02-02"
    assert M.set_task_due("  - [ ] 가  ", "2026-02-02") == f"  - [ ] 가 {cal} 2026-02-02"
    assert M.set_task_due(f"- [ ] 가 {cal} 2026-01-01", "") == "- [ ] 가"
    d = store.create("빈문서", "마감 시험")
    store.save(d["id"], {"body": f"- [ ] 지난 일 {cal} 2000-01-01\n- [ ] 먼 일 {cal} 2999-01-01\n- [ ] 날짜 없음\n- [x] 끝난 일 {cal} 2000-01-01\n"})
    c = store.folder_counts()
    assert c["todo"] == 3 and c["todo_overdue"] == 1
    items = store.todos()["groups"][0]["todos"]
    assert {t["plain"]: t["due"] for t in items} == {"지난 일": "2000-01-01", "먼 일": "2999-01-01", "날짜 없음": ""}
    t = next(t for t in items if t["plain"] == "날짜 없음")
    r = store.set_todo_due(d["id"], t["line"], t["text"], "2999-12-31")
    assert r["due"] == "2999-12-31" and r["text"] == f"날짜 없음 {cal} 2999-12-31"
    t = next(t for t in store.todos()["groups"][0]["todos"] if t["plain"] == "지난 일")
    store.set_todo_due(d["id"], t["line"], t["text"], "")
    body = read(store.root / store.get_doc(d["id"])["path"])
    assert "- [ ] 지난 일\n" in body and f"- [ ] 날짜 없음 {cal} 2999-12-31" in body
    assert store.folder_counts()["todo_overdue"] == 0
    with pytest.raises(StoreError):
        store.set_todo_due(d["id"], t["line"], "지난 일", "12월 3일")


def test_daily_note_and_quick_memo(store):
    today = M.now().strftime("%Y-%m-%d")
    assert store.daily(create=False) is None
    r1 = store.add_memo("첫 메모")
    store.add_memo("둘째\n이어진 줄")
    r3 = store.add_memo("[] 견적 회신")
    assert r1["section"] == "메모" and r3["section"] == "할 일" and r3["line"] == "- [ ] 견적 회신"
    d = store.daily(create=False)
    assert d["title"] == f"{today} 일지" and "일지" in d["tags"] and d["type"] == "일지"
    text = read(store.root / d["path"])
    assert f"daily: {today}" in text
    memo_part = text.split("## 메모", 1)[1].split("## 할 일", 1)[0]
    assert "첫 메모" in memo_part and "  이어진 줄" in memo_part and memo_part.index("첫 메모") < memo_part.index("둘째")
    assert "- [ ] 견적 회신" in text.split("## 할 일", 1)[1].split("## 한 일", 1)[0]
    assert [m.split(" ", 1)[1] for m in store.daily_memos(d["body"])] == ["첫 메모", "둘째"]
    assert store.daily(create=True)["id"] == d["id"]  # 같은 날은 한 문서
    assert any(t["plain"] == "견적 회신" for g in store.todos()["groups"] for t in g["todos"])
    # 사용자가 칸 제목을 지워도 문서 끝에 붙인다
    store.save(d["id"], {"body": "자유 형식\n"})
    store.add_memo("끝에 붙음")
    assert read(store.root / store.get_doc(d["id"])["path"]).rstrip().endswith("끝에 붙음")
    # 사용자 템플릿 templates/일지.md 가 있으면 그것을 쓴다
    (store.root / "templates" / "일지.md").write_text("---\nid: {{id}}\ntitle: {{title}}\ntags: []\n---\n\n## 메모\n\n## 회의\n", encoding="utf-8")
    d2 = store.daily("2026-01-05", create=True)
    t2 = read(store.root / d2["path"])
    assert "## 회의" in t2 and "daily: 2026-01-05" in t2 and "일지" in d2["tags"]
    with pytest.raises(StoreError):
        store.add_memo("   ")


def test_task_done_date(store, monkeypatch):
    cal, ok = chr(0x1F4C5), chr(0x2705)
    # 켜면 줄 끝에 완료일, 마감일은 그대로 앞에, 끄면 완료일만 지움
    assert M.set_task_checked("- [ ] 가", True, "2026-11-28") == f"- [x] 가 {ok} 2026-11-28"
    line = M.set_task_checked(f"  - [ ] 가 {cal} 2026-12-01", True, "2026-11-28")
    assert line == f"  - [x] 가 {cal} 2026-12-01 {ok} 2026-11-28"
    assert M.set_task_checked(line, False) == f"  - [ ] 가 {cal} 2026-12-01"
    assert M.set_task_checked("- [ ] 가", True) == "- [x] 가"  # 날짜를 안 주면 체크만
    assert M.set_task_checked(f"- [x] 가 {ok} 2026-01-01", True, "2026-11-28") == f"- [x] 가 {ok} 2026-11-28"
    # 마감일을 바꿔도 완료일은 맨 끝에 남는다
    assert M.set_task_due(f"- [x] 가 {cal} 2026-12-01 {ok} 2026-11-28", "2026-12-05") == f"- [x] 가 {cal} 2026-12-05 {ok} 2026-11-28"
    t = next(M.iter_tasks(f"- [x] 도면 {cal} 2026-12-01 {ok} 2026-11-28\n"))
    assert (t["plain"], t["due"], t["done"]) == ("도면", "2026-12-01", "2026-11-28")
    # 할 일 목록에서 체크하면 오늘 날짜가 붙고, 되돌리면 지워진다
    today = M.now().strftime("%Y-%m-%d")
    d = store.create("빈문서", "완료일")
    store.save(d["id"], {"body": "- [ ] 견적 보내기\n"})
    t = store.todos()["groups"][0]["todos"][0]
    r = store.set_todo(d["id"], t["line"], t["text"], True)
    assert r["text"] == f"견적 보내기 {ok} {today}"
    assert f"- [x] 견적 보내기 {ok} {today}" in read(store.root / store.get_doc(d["id"])["path"])
    store.set_todo(d["id"], r["line"], r["text"], False)
    assert "- [ ] 견적 보내기\n" in read(store.root / store.get_doc(d["id"])["path"])


def test_weekly_summary(store, monkeypatch):
    import datetime as dt
    cal, ok = chr(0x1F4C5), chr(0x2705)
    fixed = dt.datetime(2026, 11, 27, 15, 0, 0)  # 금요일 → 주간 11-23(월) ~ 11-29(일)
    monkeypatch.setattr(M, "now", lambda: fixed)
    a = store.create("빈문서", "A사 [설치]")
    store.save(a["id"], {"status": "진행", "tags": ["ProjA"], "body":
        f"- [x] 도면 받기 {ok} 2026-11-25\n- [x] 지난주 일 {ok} 2026-11-20\n- [ ] 견적 회신 {cal} 2026-12-02\n"
        f"- [ ] 먼 일 {cal} 2027-01-01\n- [ ] 늦은 일 {cal} 2026-11-01\n"})
    store.add_memo("A사 전화")
    daily = store.daily(create=False)
    store.save(daily["id"], {"body": store.get_doc(daily["id"])["body"].replace("## 한 일\n", "## 한 일\n\n- 현장 점검\n")})
    r = store.weekly()
    assert r["existed"] is False and r["title"] == "2026-W48 주간 정리 (11-23~11-29)"
    assert "주간정리" in r["tags"] and r["type"] == "주간정리"
    body = r["body"]
    done = body.split("## 완료한 할 일 (1)", 1)[1].split("## 일지", 1)[0]
    assert "도면 받기 — 11-25 (수)" in done and "지난주 일" not in done
    assert "[A사 \\[설치\\]](" in done  # 제목의 대괄호는 링크가 깨지지 않게 이스케이프
    journal = body.split("## 일지", 1)[1].split("## 새로 쓰거나", 1)[0]
    assert "11-27 (금)" in journal and "- 현장 점검" in journal and "A사 전화" in journal
    changed = body.split("## 새로 쓰거나 고친 문서", 1)[1].split("## 진행 중", 1)[0]
    assert "새 문서 · 진행 · #ProjA" in changed and "일지" not in changed
    due = body.split("## 다음 주까지 마감", 1)[1]
    assert "견적 회신" in due and "늦은 일" in due and "(지남)" in due and "먼 일" not in due
    assert "- [ ]" not in body and "- [x]" not in body  # 할 일 목록에 다시 잡히지 않게
    # 같은 주는 한 문서: 다시 부르면 그대로 열고, 다시 만들면 요약 칸만 남긴다
    assert store.weekly("2026-11-29")["id"] == r["id"]
    store.save(r["id"], {"body": body.replace("## 요약\n\n", "## 요약\n\n이번 주 핵심: 설치 준비\n", 1).replace("## 진행 중", "직접 쓴 줄\n\n## 진행 중")})
    r2 = store.weekly(regenerate=True)
    assert r2["id"] == r["id"] and r2["regenerated"]
    assert "이번 주 핵심: 설치 준비" in r2["body"] and "직접 쓴 줄" not in r2["body"]
    # 주간 정리 문서 자신은 다음 정리의 '고친 문서'에 들어가지 않는다
    assert r["title"] not in r2["body"].split("## 새로 쓰거나 고친 문서", 1)[1].split("## 진행 중", 1)[0]
    # 다른 주는 새 문서
    assert store.weekly("2026-11-20")["id"] != r["id"]
    with pytest.raises(StoreError):
        store.weekly("11월 27일")


def test_done_todos_view(store, monkeypatch):
    import datetime as dt
    ok = chr(0x2705)
    monkeypatch.setattr(M, "now", lambda: dt.datetime(2026, 11, 28, 10, 0, 0))
    a = store.create("빈문서", "A사")
    store.save(a["id"], {"tags": ["ProjA"], "body":
        f"- [x] 도면 받기 {ok} 2026-11-25\n- [x] 예전 일\n- [ ] 남은 일\n- [x] 지난달 일 {ok} 2026-10-10\n"})
    b = store.create("빈문서", "회의")
    store.save(b["id"], {"body": f"- [x] 회의록 공유 {ok} 2026-11-27\n"})
    r = store.todos(done=True)
    assert r["count"] == 4 and all(t["checked"] for g in r["groups"] for t in g["todos"])
    assert {t["plain"]: t["done"] for g in r["groups"] for t in g["todos"]}["예전 일"] == ""
    assert store.todos()["count"] == 1  # 남은 할 일은 그대로
    # 기간은 완료일 기준, 완료일 없는 예전 할 일은 빠짐
    r = store.todos(done=True, date_from="2026-11-01", date_to="2026-11-30")
    assert sorted(t["plain"] for g in r["groups"] for t in g["todos"]) == ["도면 받기", "회의록 공유"]
    # 태그·검색어는 남은 할 일과 같이
    assert [t["plain"] for g in store.todos(done=True, tags=["ProjA"], q="도면")["groups"] for t in g["todos"]] == ["도면 받기"]
    # 한 일에서 체크를 풀면 남은 할 일로 돌아가고 완료일은 지워진다
    t = next(t for g in store.todos(done=True)["groups"] for t in g["todos"] if t["plain"] == "회의록 공유")
    store.set_todo(b["id"], t["line"], t["text"], False)
    assert "- [ ] 회의록 공유\n" in read(store.root / store.get_doc(b["id"])["path"])
    assert store.todos(done=True)["count"] == 3 and store.todos()["count"] == 2


def test_kanban_cards(store):
    cal = chr(0x1F4C5)
    a = store.create("빈문서", "A사 설치")
    store.save(a["id"], {"status": "진행", "tags": ["ProjA"], "body":
        f"- [x] 도면\n- [ ] 견적 {cal} 2026-12-05\n- [ ] 일정 {cal} 2026-12-01\n- [ ] 메모\n"})
    b = store.create("빈문서", "B사")
    store.save(b["id"], {"status": "예정", "tags": ["ProjB"]})
    c = store.create("빈문서", "상태 없음")
    store.add_memo("일지는 칸반에서 빠짐")
    store.weekly()
    r = store.kanban()
    by = {d["id"]: d for d in r["items"]}
    assert set(by) == {a["id"], b["id"], c["id"]}
    assert (by[a["id"]]["todo_open"], by[a["id"]]["todo_total"], by[a["id"]]["next_due"]) == (3, 4, "2026-12-01")
    assert by[b["id"]]["todo_total"] == 0 and by[b["id"]]["next_due"] == ""
    assert [d["id"] for d in store.kanban(tags=["ProjA"])["items"]] == [a["id"]]
    assert [d["id"] for d in store.kanban(statuses=["예정"])["items"]] == [b["id"]]
    # 카드를 다른 칸으로 옮기면 상태만 바뀐다 (본문은 그대로)
    body = store.get_doc(a["id"])["body"]
    store.save(a["id"], {"status": "완료"})
    d = store.get_doc(a["id"])
    assert d["status"] == "완료" and d["body"] == body


# ---------- 달력 보기 · 구글 캘린더(iCal) ----------
ICS_SAMPLE = """BEGIN:VCALENDAR\r
VERSION:2.0\r
BEGIN:VTIMEZONE\r
TZID:Asia/Seoul\r
END:VTIMEZONE\r
BEGIN:VEVENT\r
UID:once@x\r
DTSTART;VALUE=DATE:20261203\r
DTEND;VALUE=DATE:20261205\r
SUMMARY:워크숍\\, 1박\r
END:VEVENT\r
BEGIN:VEVENT\r
UID:weekly@x\r
DTSTART;TZID=Asia/Seoul:20261102T100000\r
DTEND;TZID=Asia/Seoul:20261102T110000\r
RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261231T000000Z\r
EXDATE;TZID=Asia/Seoul:20261209T100000\r
SUMMARY:주간 회의\r
LOCATION:3층 회의실\r
BEGIN:VALARM\r
SUMMARY:알림이라 무시\r
END:VALARM\r
END:VEVENT\r
BEGIN:VEVENT\r
UID:weekly@x\r
RECURRENCE-ID;TZID=Asia/Seoul:20261207T100000\r
DTSTART;TZID=Asia/Seoul:20261207T140000\r
DTEND;TZID=Asia/Seoul:20261207T150000\r
SUMMARY:주간 회의 (오후로 변경)\r
END:VEVENT\r
BEGIN:VEVENT\r
UID:monthly@x\r
DTSTART:20261101T010000Z\r
DURATION:PT30M\r
RRULE:FREQ=MONTHLY;BYDAY=-1FR;COUNT=3\r
SUMMARY:월말 보고\r
END:VEVENT\r
BEGIN:VEVENT\r
UID:cancel@x\r
DTSTART;VALUE=DATE:20261210\r
STATUS:CANCELLED\r
SUMMARY:취소됨\r
END:VEVENT\r
BEGIN:VEVENT\r
UID:long@x\r
DTSTART;VALUE=DATE:20261215\r
SUMMARY:아주 긴 설명이 접혀서\r
  이어지는 제목\r
END:VEVENT\r
END:VCALENDAR\r
"""


def test_ics_parse_and_expand(monkeypatch):
    import datetime as dt
    from app import gcal as G
    monkeypatch.setattr(G, "_local", lambda x: x.astimezone(dt.timezone(dt.timedelta(hours=9))).replace(tzinfo=None)
                        if isinstance(x, dt.datetime) and x.tzinfo else x)  # 테스트는 한국 시간 기준으로 고정
    evs = G.parse_ics(ICS_SAMPLE)
    assert len(evs) == 6 and all("VALARM" not in (e.get("title") or "") for e in evs)
    out = G.expand(evs, dt.date(2026, 12, 1), dt.date(2026, 12, 31))
    titles = [(e["date"], e["title"]) for e in out]
    # 종일 2일짜리(끝 날짜는 포함 안 함), 이스케이프 풀기
    ws = next(e for e in out if e["title"] == "워크숍, 1박")
    assert ws["allday"] and ws["date"] == "2026-12-03" and ws["last"] == "2026-12-04"
    # 매주 월·수, 12/9는 EXDATE로 빠지고, 12/7은 오후로 바뀐 일정 하나만
    weekly = [e for e in out if e["title"].startswith("주간 회의")]
    assert [e["date"] for e in weekly] == ["2026-12-02", "2026-12-07", "2026-12-14", "2026-12-16", "2026-12-21", "2026-12-23", "2026-12-28", "2026-12-30"]
    dec7 = [e for e in weekly if e["date"] == "2026-12-07"]
    assert len(dec7) == 1 and dec7[0]["title"] == "주간 회의 (오후로 변경)" and dec7[0]["start"].endswith("T14:00:00")
    assert weekly[0]["start"] == "2026-12-02T10:00:00" and weekly[0]["end"] == "2026-12-02T11:00:00"
    assert weekly[0]["location"] == "3층 회의실"
    # 매달 마지막 금요일, 3번만 (11/27, 12/25, 1/29) — UTC 01:00 → 한국 10:00
    monthly = [e for e in out if e["title"] == "월말 보고"]
    assert [(e["date"], e["start"][11:16]) for e in monthly] == [("2026-12-25", "10:00")]
    assert len([e for e in G.expand(evs, dt.date(2026, 11, 1), dt.date(2027, 6, 30)) if e["title"] == "월말 보고"]) == 3
    assert ("2026-12-10", "취소됨") not in titles
    assert ("2026-12-15", "아주 긴 설명이 접혀서 이어지는 제목") in titles  # 줄 접기 풀기
    # 비공개 주소는 화면에 가려서
    m = G.mask("https://calendar.google.com/calendar/ical/abc%40gmail.com/private-0123456789abcdef/basic.ics")
    assert m.startswith("https://calendar.google.com/") and "private-0123456789abcdef" not in m


def test_calendar_days(store, monkeypatch):
    import datetime as dt
    cal, ok = chr(0x1F4C5), chr(0x2705)
    monkeypatch.setattr(M, "now", lambda: dt.datetime(2026, 11, 20, 9, 0, 0))
    a = store.create("빈문서", "A사 설치")
    store.save(a["id"], {"tags": ["ProjA"], "body": f"- [ ] 견적 {cal} 2026-11-25\n- [x] 도면 {cal} 2026-11-21 {ok} 2026-11-22\n- [ ] 먼 일 {cal} 2027-01-01\n"})
    b = store.create("빈문서", "B사")
    store.save(b["id"], {"tags": ["ProjB"], "body": f"- [ ] 회신 {cal} 2026-11-25\n"})
    store.add_memo("메모")
    r = store.calendar("2026-11-01", "2026-11-30")
    days = r["days"]
    assert sorted(t["plain"] for t in days["2026-11-25"]["due"]) == ["견적", "회신"]
    assert [t["plain"] for t in days["2026-11-22"]["done"]] == ["도면"]
    assert "2026-11-21" not in days  # 끝낸 할 일은 마감일이 아니라 완료일에
    assert days["2026-11-20"]["daily"]["title"] == "2026-11-20 일지"
    assert {d["title"] for d in days["2026-11-20"]["created"]} == {"A사 설치", "B사"}  # 일지는 '새 문서'에서 뺌
    # 태그 조건: 다른 프로젝트 할 일은 빠지고 일지는 그대로
    r2 = store.calendar("2026-11-01", "2026-11-30", tags=["ProjA"])
    assert [t["plain"] for t in r2["days"]["2026-11-25"]["due"]] == ["견적"] and r2["days"]["2026-11-20"]["daily"]
    with pytest.raises(StoreError):
        store.calendar("11월", "2026-11-30")


def test_calendar_api_and_gcal_settings(tmp_path, monkeypatch):
    from app import config as Cfg, gcal as G
    from app.server import create_app
    cfgfile = tmp_path / "config.json"
    monkeypatch.setenv("RECORD_APP_CONFIG", str(cfgfile))
    cfg = dict(Cfg.DEFAULTS, records_dir=str(tmp_path / "records"), update_check=False, open_browser=False, gcal=[])
    Cfg.save(cfg)
    secret = "https://calendar.google.com/calendar/ical/me%40gmail.com/private-SECRET123456789/basic.ics"
    monkeypatch.setattr(G, "fetch", lambda url, timeout=15: ICS_SAMPLE if url == secret else (_ for _ in ()).throw(G.GcalError("주소로 일정을 읽을 수 없습니다")))
    G._cache.clear()
    with TestClient(create_app(Cfg.load())) as c:
        assert c.post("/api/gcal", json={"url": "http://x.ics"}).status_code == 400
        assert c.post("/api/gcal", json={"url": "https://wrong.example/x.ics"}).status_code == 400
        r = c.post("/api/gcal", json={"name": "개인", "url": secret}).json()
        assert r["event_count"] == 6 and r["items"][0]["name"] == "개인"
        assert "SECRET" not in str(r) and "SECRET" not in c.get("/api/gcal").text  # 주소는 화면에 안 보냄
        assert "SECRET" in cfgfile.read_text(encoding="utf-8")  # config.json 에만
        assert c.post("/api/gcal", json={"url": secret}).status_code == 409
        cal = c.get("/api/calendar", params={"date_from": "2026-12-01", "date_to": "2026-12-31"}).json()
        assert any(e["title"] == "워크숍, 1박" and e["cal"] == "c1" for e in cal["events"]) and not cal["gcal_errors"]
        c.put("/api/gcal/c1", json={"show": False, "color": "#16A34A"})
        cal = c.get("/api/calendar", params={"date_from": "2026-12-01", "date_to": "2026-12-31"}).json()
        assert cal["events"] == [] and cal["gcal"][0]["show"] is False and cal["gcal"][0]["color"] == "#16A34A"
        assert c.delete("/api/gcal/c1").json()["items"] == []


def test_help_render_and_files(tmp_path):
    from app import help as HELP
    md = ("# 앱\n소개\n\n## 사용 설명서\n\n### 칸반 보기\n![칸반](docs/images/kanban.jpg)\n그림 설명\n\n### 칸반 보기\n같은 제목\n\n"
          "[밖](https://example.com) [안](docs/02_진행상황.md) [위로](#앱)\n\n<script>alert(1)</script>\n")
    r = HELP.render(md)
    assert r["start"] == "사용-설명서"
    assert [(t["level"], t["id"]) for t in r["toc"]] == [(2, "사용-설명서"), (3, "칸반-보기"), (3, "칸반-보기-2")]
    assert 'src="/help-files/docs/images/kanban.jpg"' in r["html"] and 'id="칸반-보기-2"' in r["html"]
    assert 'href="https://example.com" target="_blank"' in r["html"]
    assert "github.com/HeesangLee/record_app/blob/main/docs/02_" in r["html"] and 'href="#%EC%95%B1"' in r["html"]  # 주소는 인코딩됨
    assert "<script>" not in r["html"]  # README 안 HTML 은 글자로
    # 그림 파일: docs/ 안의 그림만
    base = tmp_path / "docs"
    (base / "images").mkdir(parents=True)
    (base / "images" / "a.png").write_bytes(b"\x89PNG")
    (base / "secret.txt").write_text("x")
    (tmp_path / "config.json").write_text("{}")
    assert HELP.file_path("docs/images/a.png", base) == (base / "images" / "a.png").resolve()
    assert HELP.file_path("images/a.png", base) is not None
    assert HELP.file_path("docs/secret.txt", base) is None
    assert HELP.file_path("../config.json", base) is None
    assert HELP.file_path("docs/../../config.json", base) is None
    # 실제 README 도 읽히고, 목차와 그림이 있다
    real = HELP.load()
    assert real["start"] and any(t["text"] == "도움말 (F1)" for t in real["toc"])
    for src in __import__("re").findall(r'src="/help-files/([^"]+)"', real["html"]):
        assert HELP.file_path(src) is not None, src


def test_update_mode_setting(tmp_path, monkeypatch):
    import json
    from app import config as Cfg
    from app.server import create_app
    cfgfile = tmp_path / "config.json"
    monkeypatch.setenv("RECORD_APP_CONFIG", str(cfgfile))
    # 예전 설정: update_mode 없이 update_check false → '확인 안 함', 없으면 기본 '확인 후 업데이트'
    cfgfile.write_text(json.dumps({"records_dir": str(tmp_path / "r"), "update_check": False}), encoding="utf-8")
    assert Cfg.update_mode(Cfg.load()) == "off"
    cfgfile.write_text(json.dumps({"records_dir": str(tmp_path / "r")}), encoding="utf-8")
    assert Cfg.update_mode(Cfg.load()) == "confirm"
    with TestClient(create_app(Cfg.load() | {"open_browser": False})) as c:
        assert c.get("/api/meta").json()["settings"]["update_mode"] == "confirm"
        s = c.put("/api/settings", json={"update_mode": "auto"}).json()
        assert s["update_mode"] == "auto" and s["update_check"] is True
        saved = json.loads(cfgfile.read_text(encoding="utf-8"))
        assert saved["update_mode"] == "auto" and saved["update_check"] is True
        assert c.put("/api/settings", json={"update_mode": "off"}).json()["update_check"] is False
        assert c.put("/api/settings", json={"update_mode": "sometimes"}).status_code == 400
        # 예전 화면이 update_check 만 보내도 맞춰진다
        assert c.put("/api/settings", json={"update_check": True}).json()["update_mode"] == "confirm"


def test_nldate_parse_due():
    import datetime as dt
    from app.nldate import parse_due
    wed, sun = dt.date(2026, 11, 25), dt.date(2026, 11, 29)  # 수요일, 일요일

    def due(text, today=wed):
        return parse_due(text, today)[1]
    assert parse_due("견적 회신 금요일", wed) == ("견적 회신", "2026-11-27", "금요일")
    assert due("견적 회신 금요일까지") == "2026-11-27" and due("회신 금욜") == "2026-11-27"
    assert due("보고 오늘") == "2026-11-25" and due("보고 내일") == "2026-11-26" and due("보고 모레") == "2026-11-27"
    assert due("보고 수요일") == "2026-11-25"  # 오늘이 그 요일이면 오늘
    assert due("도면 다음주 월요일") == "2026-11-30" and due("샘플 다다음주 수") == "2026-12-09"
    assert due("자료 이번주 금") == "2026-11-27" and due("자료 이번주 금", sun) == "2026-12-04"  # 일요일에 쓰면 다가오는 금
    assert due("대청소 주말") == "2026-11-28" and due("대청소 주말", sun) == "2026-11-29"
    assert due("준비 다음주") == "2026-11-30" and due("마무리 이번주") == "2026-11-27"
    assert due("리뷰 3일 후") == "2026-11-28" and due("교육 2주 뒤") == "2026-12-09"
    assert due("정산 월말") == "2026-11-30" and due("청구 다음달 말") == "2026-12-31" and due("결제 다음달 5일") == "2026-12-05"
    assert due("발주 12/5") == "2026-12-05" and due("계약 12월 3일") == "2026-12-03" and due("발주 12.5") == "2026-12-05"
    assert due("신년 1/10") == "2027-01-10" and due("출장 2027-01-10") == "2027-01-10"  # 지난 날짜는 내년
    # 끝이 아닌 날짜 말, 날짜 아닌 말, 날짜만 있는 글, 이미 마감일이 있는 글, 없는 날짜는 그대로
    for text in ["금요일 회의 자료 준비", "버전 1.2.3 확인", "금 시세 확인", "내일", "원가 15일", "이미 \U0001F4C5 2026-12-01 내일",
                 "회의 2/30", "회의 내일모레요"]:
        assert parse_due(text, wed) == (text, "", ""), text


def test_quick_memo_due_and_undo(store, monkeypatch):
    import datetime as dt
    cal = chr(0x1F4C5)
    monkeypatch.setattr(M, "now", lambda: dt.datetime(2026, 11, 25, 9, 30, 0))  # 수요일
    r = store.add_memo("[] 견적 회신 금요일까지")
    assert r["due"] == "2026-11-27" and r["due_phrase"] == "금요일까지" and r["original"] == "견적 회신 금요일까지"
    d = store.daily(create=False)
    text = read(store.root / d["path"])
    assert f"- [ ] 견적 회신 {cal} 2026-11-27" in text
    t = next(t for g in store.todos()["groups"] for t in g["todos"] if t["plain"] == "견적 회신")
    assert t["due"] == "2026-11-27" and t["line"] == r["task_line"] and t["text"] == r["task_text"]
    # [되돌리기]: 쓴 그대로, 마감일 없이
    store.set_todo_text(r["id"], r["task_line"], r["task_text"], r["original"])
    assert "- [ ] 견적 회신 금요일까지\n" in read(store.root / d["path"])
    # 날짜 말이 없거나 일반 메모·체크해서 넣은 할 일은 그대로
    assert "due" not in store.add_memo("[] 그냥 할 일")
    assert "due" not in store.add_memo("내일 다시 전화")
    assert "due" not in store.add_memo("[x] 끝낸 일 내일")
    with pytest.raises(StoreError):
        store.set_todo_text(r["id"], r["task_line"], r["original"], "  ")


def test_tag_hub(store, monkeypatch):
    import datetime as dt
    cal, ok = chr(0x1F4C5), chr(0x2705)
    monkeypatch.setattr(M, "now", lambda: dt.datetime(2026, 11, 25, 9, 0, 0))
    a = store.create("빈문서", "A사 설치")
    store.save(a["id"], {"status": "진행", "tags": ["ProjA", "A사"], "body":
        f"- [ ] 견적 {cal} 2026-11-20\n- [ ] 도면 {cal} 2026-12-01\n- [x] 사진 {ok} 2026-11-24\n- [x] 옛일 {ok} 2026-09-01\n"})
    b = store.create("빈문서", "A사 회의")
    store.save(b["id"], {"status": "완료", "tags": ["ProjA"], "body": "- [ ] 회의록 공유\n"})
    c = store.create("빈문서", "다른 일")
    store.save(c["id"], {"tags": ["ProjB"], "body": f"- [ ] 남의 일 {cal} 2026-11-21\n"})
    store.add_memo("ProjA 담당자 통화")
    store.add_memo("점심")
    r = store.tag_hub("#ProjA")
    assert r["tag"] == "ProjA" and {d["id"] for d in r["docs"]} == {a["id"], b["id"]}
    da = next(d for d in r["docs"] if d["id"] == a["id"])
    assert (da["todo_open"], da["todo_total"], da["next_due"]) == (2, 4, "2026-11-20")
    assert [t["plain"] for t in r["todos"]] == ["견적", "도면", "회의록 공유"]  # 마감 순, 마감 없는 것 뒤
    assert r["overdue"] == 1 and [t["plain"] for t in r["done"]] == ["사진"]  # 30일 넘은 완료는 뺌
    assert r["counts"] == {"진행": 1, "예정": 0, "완료": 1, "": 0}
    assert r["related"] == [{"tag": "A사", "count": 1}]
    assert len(r["mentions"]) == 1 and r["mentions"][0]["lines"] == [r["mentions"][0]["lines"][0]] and "ProjA 담당자 통화" in r["mentions"][0]["lines"][0]
    with pytest.raises(StoreError):
        store.tag_hub("  ")


def test_task_priority_and_repeat_format():
    cal, ok, rep, hi, lo = chr(0x1F4C5), chr(0x2705), chr(0x1F501), chr(0x23EB), chr(0x1F53D)
    t = next(M.iter_tasks(f"- [ ] 주간 보고 {hi} {rep} every week {cal} 2026-11-27\n"))
    assert (t["plain"], t["priority"], t["repeat"], t["due"]) == ("주간 보고", 4, "every week", "2026-11-27")
    assert next(M.iter_tasks("- [ ] 그냥\n"))["priority"] == M.PRIORITY_NONE
    # 기호 순서는 글 ⏫ 🔁 📅 ✅ 로 맞춘다
    assert M.set_task_priority(f"- [ ] 가 {cal} 2026-12-01", hi) == f"- [ ] 가 {hi} {cal} 2026-12-01"
    assert M.set_task_priority(f"- [ ] 가 {hi} {cal} 2026-12-01", lo) == f"- [ ] 가 {lo} {cal} 2026-12-01"
    assert M.set_task_priority(f"- [ ] 가 {hi}", "") == "- [ ] 가"
    assert M.set_task_repeat(f"- [ ] 가 {hi} {cal} 2026-12-01", "every 2 weeks") == f"- [ ] 가 {hi} {rep} every 2 weeks {cal} 2026-12-01"
    assert M.set_task_repeat(f"- [ ] 가 {rep} every day", "") == "- [ ] 가"
    assert M.set_task_due(f"- [x] 가 {hi} {rep} every week {cal} 2026-12-01 {ok} 2026-11-28", "2026-12-05") == \
        f"- [x] 가 {hi} {rep} every week {cal} 2026-12-05 {ok} 2026-11-28"
    with pytest.raises(ValueError):
        M.set_task_repeat("- [ ] 가", "매주")
    # 다음 마감일: 마감일 기준(없으면 끝낸 날), 월말은 그 달 마지막 날로, 평일은 주말 건너뜀
    nx = M.next_repeat_date
    assert nx("every day", "2026-11-28") == "2026-11-29" and nx("every 3 days", "2026-11-28") == "2026-12-01"
    assert nx("every week", "2026-11-27") == "2026-12-04" and nx("every 2 weeks", "2026-11-27") == "2026-12-11"
    assert nx("every month", "2026-01-31") == "2026-02-28" and nx("every year", "2028-02-29") == "2029-02-28"
    assert nx("every weekday", "2026-11-27") == "2026-11-30" and nx("every 6 months", "2026-11-30") == "2027-05-30"
    assert nx("every fortnight", "2026-11-27") == ""
    assert M.next_repeat_line(f"  - [x] 보고 {hi} {rep} every week {cal} 2026-11-27 {ok} 2026-11-28", "2026-11-28") == \
        f"  - [ ] 보고 {hi} {rep} every week {cal} 2026-12-04"
    assert M.next_repeat_line(f"- [x] 물주기 {rep} every 3 days {ok} 2026-11-28", "2026-11-28") == f"- [ ] 물주기 {rep} every 3 days {cal} 2026-12-01"
    assert M.next_repeat_line("- [x] 한 번", "2026-11-28") is None


def test_repeat_todo_creates_next_and_undo(store, monkeypatch):
    import datetime as dt
    cal, ok, rep, hi = chr(0x1F4C5), chr(0x2705), chr(0x1F501), chr(0x23EB)
    monkeypatch.setattr(M, "now", lambda: dt.datetime(2026, 11, 28, 10, 0, 0))
    d = store.create("빈문서", "정기 업무")
    store.save(d["id"], {"body": f"- [ ] 주간 보고 {rep} every week {cal} 2026-11-27\n- [ ] 다른 일\n"})
    t = next(t for t in store.todos()["groups"][0]["todos"] if t["plain"] == "주간 보고")
    r = store.set_todo(d["id"], t["line"], t["text"], True)
    assert r["next"] == "2026-12-04"
    body = read(store.root / store.get_doc(d["id"])["path"])
    assert f"- [x] 주간 보고 {rep} every week {cal} 2026-11-27 {ok} 2026-11-28\n- [ ] 주간 보고 {rep} every week {cal} 2026-12-04\n- [ ] 다른 일" in body
    assert [x["due"] for g in store.todos()["groups"] for x in g["todos"] if x["plain"] == "주간 보고"] == ["2026-12-04"]
    # [되돌리기](체크 끄기)는 만든 다음 회차도 지운다
    r2 = store.set_todo(d["id"], r["line"], r["text"], False)
    assert r2.get("removed_next")
    body = read(store.root / store.get_doc(d["id"])["path"])
    assert body.count("주간 보고") == 1 and f"- [ ] 주간 보고 {rep} every week {cal} 2026-11-27\n" in body
    # 우선순위·반복 바꾸기 API
    t = next(t for t in store.todos()["groups"][0]["todos"] if t["plain"] == "다른 일")
    r3 = store.set_todo_priority(d["id"], t["line"], t["text"], hi)
    assert r3["text"] == f"다른 일 {hi}"
    r4 = store.set_todo_repeat(d["id"], r3["line"], r3["text"], "every weekday")
    assert r4["text"] == f"다른 일 {hi} {rep} every weekday"
    with pytest.raises(StoreError):
        store.set_todo_priority(d["id"], r4["line"], r4["text"], "!")
    with pytest.raises(StoreError):
        store.set_todo_repeat(d["id"], r4["line"], r4["text"], "가끔")


def test_list_progress_counts(store):
    d = store.create("빈문서", "진척")
    store.save(d["id"], {"body": "- [x] 하나\n- [ ] 둘\n- [ ] 셋\n- [ ] \n"})
    e = store.create("빈문서", "할 일 없음")
    by = {x["id"]: x for x in store.list_docs()["items"]}
    assert (by[d["id"]]["todo_total"], by[d["id"]]["todo_open"]) == (3, 2)  # 글 없는 빈 체크박스는 뺌
    assert "todo_total" not in by[e["id"]]


def test_mentions_and_person_hub(store, monkeypatch):
    import datetime as dt
    cal, ok = chr(0x1F4C5), chr(0x2705)
    # 줄 읽기: 메일 주소·코드 안·끝 마침표
    lines = list(M.iter_mention_lines("회의 @김과장, @Lee.\nmail a@b.com\n`@코드안` @이대리\n```\n@블록안\n```\n(@박팀장)"))
    assert [n for _, _, ns in lines for n in ns] == ["김과장", "Lee", "이대리", "박팀장"]
    monkeypatch.setattr(M, "now", lambda: dt.datetime(2026, 11, 25, 9, 0, 0))
    a = store.create("빈문서", "A사 설치")
    store.save(a["id"], {"status": "진행", "tags": ["ProjA"], "body":
        f"@김과장 과 일정 협의\n- [ ] @김과장 견적 회신 요청 {cal} 2026-11-20\n- [ ] 장비 반입 {cal} 2026-12-01\n"
        f"- [x] @김과장 도면 받기 {ok} 2026-11-24\n- [ ] @이대리 사진 정리\n"})
    b = store.create("빈문서", "다른 회의")
    store.save(b["id"], {"status": "완료", "body": "참석: @이대리\n"})
    store.add_memo("@김과장 전화 — 다음주 방문")
    people = store.people()
    pc = [{"name": p["name"], "count": p["count"]} for p in people]
    assert pc[0] == {"name": "김과장", "count": 2} and {"name": "이대리", "count": 2} in pc
    assert all(p["last"].startswith("2026-11-25") for p in people)  # 사람 목록 '최근 쓴 순'용
    tags = {t["tag"]: t for t in store.tags()}
    assert tags["ProjA"]["count"] == 1 and tags["ProjA"]["last"].startswith("2026-11-25")
    r = store.person_hub("@김과장")
    assert r["name"] == "김과장" and {d["title"] for d in r["docs"]} == {"A사 설치", "2026-11-25 일지"}
    assert [t["plain"] for t in r["todos"]] == ["@김과장 견적 회신 요청"]  # 이 사람이 들어간 할 일만
    assert [t["plain"] for t in r["done"]] == ["@김과장 도면 받기"] and r["overdue"] == 1
    texts = [ln for m in r["mentions"] for ln in m["lines"]]
    assert "@김과장 과 일정 협의" in texts and any("전화" in x for x in texts) and not any("견적" in x for x in texts)  # 할 일 줄은 언급에서 뺌
    assert {"tag": "@이대리", "count": 1} in r["related"] and {"tag": "ProjA", "count": 1} in r["related"]
    assert store.person_hub("없는사람")["docs"] == []
    with pytest.raises(StoreError):
        store.person_hub("@")


def _make_inbox_samples(root):
    import docx
    inbox = root / "inbox"
    inbox.mkdir(exist_ok=True)
    (inbox / "메일요약.md").write_text("---\ntitle: A사 메일 요약\n---\n\n## 요점\n- 견적 회신 필요\n", encoding="utf-8")
    (inbox / "통화.txt").write_bytes("B사 담당자 통화\n다음주 방문".encode("cp949"))  # 한글 Windows 메모장
    (inbox / "단가.csv").write_text("품목,단가\n배관,1000\n밸브,2000\n", encoding="utf-8")
    (inbox / "회신.eml").write_bytes(
        "Subject: =?utf-8?b?7J287KCVIO2ajOyLoA==?=\r\nFrom: kim@example.com\r\nTo: me@example.com\r\nDate: Mon, 23 Nov 2026 10:00:00 +0900\r\n"
        "MIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<html><body><p>안녕하세요</p><p>일정 회신 드립니다</p><script>x()</script></body></html>\r\n".encode("utf-8"))
    d = docx.Document()
    d.add_heading("설치 계획서", level=1)
    d.add_paragraph("A사 현장 설치 순서")
    t = d.add_table(rows=2, cols=2)
    t.cell(0, 0).text, t.cell(0, 1).text, t.cell(1, 0).text, t.cell(1, 1).text = "단계", "날짜", "반입", "12/2"
    d.save(str(inbox / "계획.docx"))
    (inbox / "현장.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 20)
    (inbox / "도면.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")
    (inbox / ".숨김").write_text("x")
    return inbox


def test_inbox_list_preview(store):
    from app.inbox import Inbox, InboxError
    _make_inbox_samples(store.root)
    ib = Inbox(store)
    items = {x["name"]: x for x in ib.items()}
    assert set(items) == {"메일요약.md", "통화.txt", "단가.csv", "회신.eml", "계획.docx", "현장.png", "도면.pdf"}  # 숨김 파일 제외
    assert items["메일요약.md"]["title"] == "A사 메일 요약" and items["회신.eml"]["title"] == "일정 회신"
    assert items["계획.docx"]["title"] == "설치 계획서" and items["통화.txt"]["snippet"].startswith("B사 담당자 통화")
    assert store.folder_counts()["inbox"] == 7
    assert "견적 회신 필요" in ib.preview("메일요약.md")["markdown"]
    assert ib.preview("통화.txt")["text"].startswith("B사 담당자 통화")  # cp949 도 읽음
    assert ib.preview("단가.csv")["rows"] == [["품목", "단가"], ["배관", "1000"], ["밸브", "2000"]]
    e = ib.preview("회신.eml")["eml"]
    assert e["from"] == "kim@example.com" and "일정 회신 드립니다" in e["body"] and "x()" not in e["body"]
    md = ib.preview("계획.docx")["markdown"]
    assert "# 설치 계획서" in md and "| 단계 | 날짜 |" in md and "| 반입 | 12/2 |" in md
    assert ib.preview("도면.pdf")["kind"] == "pdf" and ib.preview("현장.png")["url"].endswith("현장.png")
    for bad in ("../config.json", ".숨김", "없는파일.md", ""):
        with pytest.raises(InboxError):
            ib.path(bad)


def test_inbox_move_daily_discard(store):
    from app.inbox import Inbox
    _make_inbox_samples(store.root)
    ib = Inbox(store)
    d = ib.move("메일요약.md", tags=["A사"], status="진행")
    assert d["title"] == "A사 메일 요약" and d["tags"] == ["A사"] and d["status"] == "진행" and "견적 회신 필요" in d["body"]
    assert not (store.root / "inbox" / "메일요약.md").exists() and any((store.root / ".trash" / "inbox").glob("*메일요약.md"))
    d2 = ib.move("계획.docx", title="설치 계획")
    assert d2["title"] == "설치 계획" and "원본: [계획.docx](../attachments/" in d2["body"] and "| 반입 | 12/2 |" in d2["body"]
    assert (store.root / "attachments" / "계획.docx").exists()
    d3 = ib.move("회신.eml", include_text=False)
    assert "원본" in d3["body"] and "일정 회신" not in d3["body"]
    d4 = ib.move("현장.png")
    assert "![현장.png](../assets/" in d4["body"]
    r = ib.to_daily("통화.txt")
    assert r["section"] == "메모"
    daily = read(store.root / store.daily(create=False)["path"])
    assert "[통화] B사 담당자 통화" in daily and "다음주 방문" in daily
    ib.to_daily("도면.pdf")
    assert "💾 [도면.pdf](../attachments/도면.pdf)" in read(store.root / store.daily(create=False)["path"])
    ib.discard("단가.csv")
    assert ib.items() == [] and store.folder_counts()["inbox"] == 0
    # inbox 의 md 는 기록(검색·목록)에 들어가지 않는다
    (store.root / "inbox" / "새것.md").write_text("내용 inbox전용단어\n", encoding="utf-8")
    assert store.list_docs(q="inbox전용단어")["count"] == 0


def test_doc_style_presets_and_clean():
    from app import docstyle as DS
    assert len(DS.PRESETS) >= 8 and all(set(v) <= set(DS.DEFAULT) for _, _, v in DS.PRESETS.values())  # 모르는 키 없음
    v = DS.resolve({"preset": "github", "custom": {"size": 99, "hColor": "#123456", "font": "comic", "evil": "x", "tableHead": "red", "hWeight": "800"}})
    assert v["size"] == 22 and v["hColor"] == "#123456" and v["font"] == "system" and v["hRule"] == "h12"  # 범위·목록 밖은 막음
    assert v["tableHead"] == "#F6F8FA" and v["hWeight"] == 800 and "evil" not in v
    assert DS.clean({"preset": "없는것"}) == {"preset": "default", "custom": {}}
    css = DS.print_css(DS.resolve({"preset": "word"}))
    assert "th { background: #4472C4; }" in css and "th { color: #FFFFFF; }" in css and "#D9E2F3" in css and "Malgun Gothic" in css
    d = DS.docx_style(DS.resolve({"preset": "word"}))
    assert d["font"] == "맑은 고딕" and d["hColor"] == "2F5496" and d["tableHead"] == "4472C4" and d["tableStripe"] == "D9E2F3"


def test_doc_style_settings_and_docx(tmp_path, monkeypatch):
    import docx
    from app import config as Cfg, docstyle as DS, export as X
    from app.server import create_app
    cfgfile = tmp_path / "config.json"
    monkeypatch.setenv("RECORD_APP_CONFIG", str(cfgfile))
    Cfg.save(dict(Cfg.DEFAULTS, records_dir=str(tmp_path / "r"), update_check=False, open_browser=False))
    with TestClient(create_app(Cfg.load())) as c:
        assert c.get("/api/meta").json()["settings"]["doc_style"] == {"preset": "default", "custom": {}}
        assert len(c.get("/api/doc-styles").json()["presets"]) == len(DS.PRESETS)
        s = c.put("/api/settings", json={"doc_style": {"preset": "notion", "custom": {"size": 17, "bad": 1}}}).json()
        assert s["doc_style"] == {"preset": "notion", "custom": {"size": 17.0}} and s["doc_style_values"]["h1"] == 30
    # Word 내보내기: 제목 색·표 머리 행 음영이 스타일을 따른다
    out = tmp_path / "a.docx"
    X.to_docx({"title": "보고"}, "# 개요\n\n| 항목 | 값 |\n|---|---|\n| 가 | 1 |\n| 나 | 2 |\n| 다 | 3 |\n", tmp_path, tmp_path, out, False,
              style=DS.docx_style(DS.resolve({"preset": "word"})))
    d = docx.Document(str(out))
    h = next(p for p in d.paragraphs if p.text == "개요")
    assert str(h.runs[0].font.color.rgb) == "2F5496" and h.runs[0].font.name == "맑은 고딕"
    xml = d.tables[0]._tbl.xml
    assert 'w:fill="4472C4"' in xml and 'w:fill="D9E2F3"' in xml


def test_weekly_markers_people_ai_and_views(store, monkeypatch):
    import datetime as dt
    cal, ok = chr(0x1F4C5), chr(0x2705)
    fixed = dt.datetime(2026, 11, 27, 15, 0, 0)
    monkeypatch.setattr(M, "now", lambda: fixed)
    a = store.create("빈문서", "B사 점검")
    store.save(a["id"], {"tags": ["B사"], "body":
        f"@김과장 과 통화\n\n- [x] 정기 보고 ⏫ 🔁 every week {ok} 2026-11-26\n- [ ] 부품 견적 ⏫ {cal} 2026-12-01\n- [ ] 일반 일 {cal} 2026-12-01\n"})
    ai = store.create("빈문서", "주간 AI 정리", folder="ai_outputs")
    store.view_counts = lambda f, t: {a["id"]: 3, ai["id"]: 1}
    body = store.weekly()["body"]
    done = body.split("## 완료한 할 일", 1)[1].split("## 일지", 1)[0]
    assert "정기 보고 — 11-26" in done and "every week" not in done and "⏫" not in done  # 표시 기호는 뺀다
    due = body.split("## 다음 주까지 마감", 1)[1].split("##", 1)[0]
    assert due.index("부품 견적 ⏫") < due.index("일반 일")  # 같은 날이면 높은 우선순위 먼저
    changed = body.split("## 새로 쓰거나 고친 문서", 1)[1].split("## 진행 중", 1)[0]
    assert "AI 결과물" in changed and "주간 AI 정리" in changed
    who = body.split("## 이번 주에 다룬 사람·주제", 1)[1]
    assert "@김과장 1" in who and "#B사 1" in who
    seen = body.split("## 이번 주 자주 본 문서 (이 PC)", 1)[1]
    assert "B사 점검" in seen and "3번" in seen and "주간 AI 정리" not in seen  # 2번 미만은 뺌


def test_morning_summary(store, monkeypatch):
    import datetime as dt
    cal, ok = chr(0x1F4C5), chr(0x2705)
    monkeypatch.setattr(M, "now", lambda: dt.datetime(2026, 11, 30, 9, 0, 0))  # 월요일
    a = store.create("빈문서", "A사 설치")
    store.save(a["id"], {"body":
        f"- [x] 도면 받기 {ok} 2026-11-27\n- [x] 지난주 일 {ok} 2026-11-20\n- [ ] 견적 회신 {cal} 2026-11-28\n"
        f"- [ ] 체크리스트 {cal} 2026-11-30\n- [ ] 중요한 일 ⏫\n- [ ] 그냥 일\n"})
    d = store.daily("2026-11-27")
    store.save(d["id"], {"body": d["body"].replace("## 한 일\n", "## 한 일\n\n- 현장 점검\n")})
    t = store.daily("2026-11-30")
    store.save(t["id"], {"body": t["body"].replace("## 할 일\n", "## 할 일\n\n- [ ] 오전 회의 준비\n")})
    r = store.morning()
    assert r["from"] == "2026-11-27" and r["to"] == "2026-11-29" and "금요일부터" in r["label"]  # 월요일이면 금~일
    assert [x["text"] for x in r["done"]] == ["도면 받기"]
    assert [x["text"] for x in r["did"]] == ["현장 점검"]
    assert [(x["text"], x["why"]) for x in r["todo"]] == [
        ("견적 회신", "past"), ("체크리스트", "today"), ("오전 회의 준비", "today_daily"), ("중요한 일", "high")]
    assert "그냥 일" not in r["text"] and "[마감 지남 11/28]" in r["text"] and "- 현장 점검" in r["text"]
    assert r["today_daily"] == t["id"]
    assert store.morning("2026-12-02")["label"].startswith("어제 (12/1")  # 화요일이면 어제 하루


def test_period_month_range_and_tag(store, monkeypatch):
    import datetime as dt
    cal, ok = chr(0x1F4C5), chr(0x2705)
    monkeypatch.setattr(M, "now", lambda: dt.datetime(2026, 11, 27, 15, 0, 0))
    a = store.create("빈문서", "A사 설치")
    store.save(a["id"], {"tags": ["ProjA"], "status": "진행", "body":
        f"- [x] 도면 받기 {ok} 2026-11-05\n- [x] 견적 {ok} 2026-11-20\n- [x] 지난달 일 {ok} 2026-10-30\n- [ ] 회신 {cal} 2026-12-03\n"})
    b = store.create("빈문서", "B사 점검")
    store.save(b["id"], {"tags": ["ProjB"], "body": f"- [x] 부품 확인 {ok} 2026-11-12\n"})
    d1 = store.daily("2026-11-10")
    store.save(d1["id"], {"body": d1["body"].replace("## 한 일\n", "## 한 일\n\n- ProjA 현장 점검\n- 사무 정리\n")})
    # 주간 정리 요약 → 월간 정리에 모인다
    w = store.weekly("2026-11-10")
    store.save(w["id"], {"body": w["body"].replace("## 요약\n\n", "## 요약\n\nA사 점검 마침\n", 1)})
    m = store.period("month", "2026-11-15")
    assert m["title"] == "2026-11 월간 정리" and m["type"] == "월간정리" and m["existed"] is False
    body = m["body"]
    assert "## 주간 정리 요약 모음" in body and "A사 점검 마침" in body
    assert "## 숫자 요약" in body and "| **합계** | **3** |" in body  # 11월에 끝낸 할 일 3개
    done = body.split("## 완료한 할 일 (3)", 1)[1].split("## 일지", 1)[0]
    assert "2개: 도면 받기, 견적" in done and "지난달 일" not in done
    assert "### 11-09 주" in body and "ProjA 현장 점검 · 사무 정리" in body  # 일지는 주별로
    changed = body.split("## 새로 쓰거나 고친 문서", 1)[1].split("## 진행 중", 1)[0]
    assert "### #ProjA (1)" in changed and "### #ProjB (1)" in changed
    assert "## 2026-12-07까지 마감" in body and "회신" in body
    assert "- [ ]" not in body and "- [x]" not in body
    # 같은 달은 한 문서, 다시 만들면 요약만 남김
    assert store.period("month", "2026-11-01")["id"] == m["id"]
    # 기간 + 태그: 그 태그 문서만, 일지는 태그 이름이 나온 줄만
    r = store.period("range", start="2026-11-01", end="2026-11-30", tag="ProjA")
    assert r["title"] == "기간 정리 2026-11-01 ~ 2026-11-30 #ProjA" and r["type"] == "기간정리"
    rb = r["body"]
    assert "도면 받기" in rb and "부품 확인" not in rb and "ProjA 현장 점검" in rb and "사무 정리" not in rb
    assert "주간 정리 요약 모음" not in rb  # 태그 정리에는 주간 요약을 섞지 않음
    assert store.period("range", start="2026-11-30", end="2026-11-01", tag="#ProjA")["id"] == r["id"]  # 순서·# 상관없이 같은 문서
    assert store.period("range", start="2026-11-01", end="2026-11-30")["id"] != r["id"]  # 태그 없으면 다른 문서
    # 정리 문서들은 할 일·칸반·오늘 할 일에 섞이지 않음
    ids = {m["id"], r["id"], w["id"]}
    assert not ids & {c["id"] for c in store.kanban()["items"]}
    assert not ids & {x["id"] for x in store.morning("2026-11-28")["changed"]}
    with pytest.raises(StoreError):
        store.period("range", start="2020-01-01", end="2026-01-01")
    with pytest.raises(StoreError):
        store.period("year")


def test_remove_tree_read_only_files(tmp_path):
    """Windows: git 이 만든 읽기 전용 파일이 있어도 폴더를 지운다."""
    import stat
    from app import osutil as OS
    d = tmp_path / "x.git" / "objects" / "ab"
    d.mkdir(parents=True)
    f = d / "cdef"
    f.write_bytes(b"obj")
    os.chmod(f, stat.S_IREAD)
    assert OS.remove_tree(tmp_path / "x.git") is True
    assert not (tmp_path / "x.git").exists()
    assert OS.remove_tree(tmp_path / "없는폴더") is True


# ---------- 문서 스타일: 내 스타일 (2026-12-04) ----------
def test_user_doc_styles_clean_and_settings(tmp_path, monkeypatch):
    from app import docstyle as DS
    users = DS.clean_users([
        {"id": "u1", "name": "  우리 팀   보고서 ", "base": "word", "custom": {"hColor": "#112233", "size": 99, "bad": 1}},
        {"id": "u2", "name": "우리 팀 보고서", "base": "notion"},      # 이름 겹침(대소문자·띄어쓰기 무시) → 뺌
        {"id": "U3!", "name": "잘못된 id"},                             # id 형식 → 뺌
        {"id": "u4", "name": "", "base": "notion"},                     # 빈 이름 → 뺌
        {"id": "u5", "name": "모르는 바탕", "base": "nope"},            # 바탕 → default
    ])
    assert [u["name"] for u in users] == ["우리 팀 보고서", "모르는 바탕"]
    assert users[0]["custom"] == {"hColor": "#112233", "size": 22.0} and users[1]["base"] == "default"
    assert DS.clean({"preset": "word", "custom": {}, "user": "u1"})["user"] == "u1"
    assert "user" not in DS.clean({"preset": "word", "user": "../x"})

    monkeypatch.setenv("RECORD_APP_CONFIG", str(tmp_path / "config.json"))
    from app import config as C
    from app.server import create_app
    cfg = dict(C.DEFAULTS, records_dir=str(tmp_path / "rec"), open_browser=False)
    with TestClient(create_app(cfg)) as c:
        s = c.put("/api/settings", json={"doc_styles_user": [{"id": "u1", "name": "A", "base": "word", "custom": {"hColor": "#AA0000"}}],
                                         "doc_style": {"preset": "word", "custom": {"hColor": "#AA0000"}, "user": "u1"}}).json()
        assert s["doc_styles_user"][0]["name"] == "A" and s["doc_style"]["user"] == "u1"
        assert s["doc_style_values"]["hColor"] == "#AA0000"
        # 쓰는 중인 내 스타일을 지우면 모양은 그대로, 이름 연결만 뗌
        s = c.put("/api/settings", json={"doc_styles_user": []}).json()
        assert s["doc_styles_user"] == [] and "user" not in s["doc_style"] and s["doc_style_values"]["hColor"] == "#AA0000"


def test_doc_style_table_width():
    """표 너비: 처음 값은 내용에 맞춤, 고른 값만 남기고 모르는 값은 버린다"""
    from app import docstyle as DS
    assert DS.resolve(None)["tableWidth"] == "fit"
    assert DS.resolve({"preset": "word", "custom": {"tableWidth": "full"}})["tableWidth"] == "full"
    assert DS.clean({"custom": {"tableWidth": "50%"}})["custom"] == {}
