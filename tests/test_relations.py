"""연결 전체 보기(참조하는 문서·참조 문서·파일/폴더). 데이터는 pytest 임시 폴더에서만."""
import pytest

from app.store import Store, StoreError


@pytest.fixture
def store(tmp_path):
    s = Store(tmp_path / "records")
    s.init()
    yield s
    s.close()


def fname(store, d):
    return store.get_doc(d["id"])["path"].split("/")[-1]


def test_relations_one_level(store, tmp_path):
    out = tmp_path / "공유" / "ProjA"
    (out / "도면").mkdir(parents=True)
    (out / "견적.xlsx").write_bytes(b"x")
    (store.root / "attachments" / "회의록.docx").write_bytes(b"d")
    (store.root / "assets" / "사진.png").write_bytes(b"p")
    b = store.create("빈문서", "B 회의")
    c = store.create("빈문서", "C 참고")
    a = store.create("빈문서", "A 프로젝트")
    store.save(c["id"], {"body": "[견적](file:///" + str(out / "견적.xlsx").replace("\\", "/") + ")\n"})
    store.save(b["id"], {"body": f"[A]({fname(store, a)}) 에서 옴\n[회의록](../attachments/회의록.docx)\n"})
    store.save(a["id"], {"body": (
        f"[B]({fname(store, b)}) · [C]({fname(store, c)}) · [B 다시]({fname(store, b)}) · [없는 문서](20000101-0000_없음.md)\n"
        f"[도면 폴더]({out / '도면'}) · [회의록](../attachments/회의록.docx) · [없는 파일](../attachments/없음.pdf)\n"
        "![사진](../assets/사진.png) [웹](https://example.com) [위치](#개요)\n")})
    r = store.relations(a["id"])
    assert [x["title"] for x in r["backlinks"]] == ["B 회의"]
    assert [x["title"] for x in r["outlinks"]] == ["B 회의", "C 참고"]  # 본문 순서, 한 번씩
    assert [m["rel"] for m in r["missing"]] == ["notes/20000101-0000_없음.md"]
    files = {f["name"]: f for f in r["files"]}
    assert set(files) == {"도면", "회의록.docx", "없음.pdf", "견적.xlsx"}  # 그림·웹·#위치는 기본으로 뺌
    assert files["도면"]["kind"] == "folder" and files["도면"]["exists"] is True and files["도면"]["rel"] == ""
    assert files["회의록.docx"]["rel"] == "attachments/회의록.docx"
    assert {f["title"] for f in files["회의록.docx"]["from"]} == {"A 프로젝트", "B 회의"}  # 두 문서에서 링크
    assert files["없음.pdf"]["exists"] is False
    assert [f["title"] for f in files["견적.xlsx"]["from"]] == ["C 참고"]  # 참조 문서의 파일 (한 단계)
    # 기록 폴더 안 파일이 먼저, 폴더가 파일보다 먼저
    assert [f["name"] for f in r["files"]][:2] == ["없음.pdf", "회의록.docx"]
    r2 = store.relations(a["id"], images=True, web=True)
    kinds = {f["name"]: f["kind"] for f in r2["files"]}
    assert kinds["사진.png"] == "image" and kinds["웹"] == "web"


def test_relations_unknown_doc(store):
    with pytest.raises(StoreError):
        store.relations("20000101-0000")
