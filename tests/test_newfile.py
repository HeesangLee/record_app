"""/새로만들기: 빈 파일·내 양식·폴더 만들기. 데이터는 pytest 임시 폴더에서만."""
import time

import pytest
from fastapi.testclient import TestClient

from app import newfile as NF


@pytest.fixture
def root(tmp_path):
    r = tmp_path / "records"
    (r / "attachments").mkdir(parents=True)
    return r


def test_blank_files_exist_and_open():
    for _k, _label, ext, blank in NF.BUILTIN:
        assert (NF.BLANK_DIR / blank).is_file(), blank
    import zipfile
    for name in ("blank.docx", "blank.xlsx", "blank.pptx"):  # 오피스 파일은 올바른 zip
        assert zipfile.is_zipfile(NF.BLANK_DIR / name)
    openpyxl = pytest.importorskip("openpyxl")
    assert openpyxl.load_workbook(NF.BLANK_DIR / "blank.xlsx").active.title == "Sheet1"


def test_kinds_lists_templates_first(root):
    t = root / "templates" / "files"
    t.mkdir(parents=True)
    (t / "견적서 양식.xlsx").write_bytes(b"x")
    (t / "보고서.hwp").write_bytes(b"y")
    (t / "~$잠금.xlsx").write_bytes(b"")      # 오피스 임시 파일은 뺌
    (t / "위험.bat").write_bytes(b"")          # 실행 파일은 뺌
    items = NF.kinds(root)["items"]
    assert [i["label"] for i in items[:2]] == ["견적서 양식", "보고서"]
    assert items[0]["key"] == "tpl:견적서 양식.xlsx" and items[0]["group"] == "내 양식"
    assert [i["key"] for i in items[2:]] == ["docx", "xlsx", "pptx", "txt", "csv", "drawio", "folder"]


def test_create_in_attachments_never_overwrites(root):
    a = NF.create(root, "xlsx", "견적_ProjA_20261201", "attachments")
    assert a["name"] == "견적_ProjA_20261201.xlsx" and a["rel"] == "attachments/견적_ProjA_20261201.xlsx"
    assert (root / a["rel"]).read_bytes() == (NF.BLANK_DIR / "blank.xlsx").read_bytes()
    b = NF.create(root, "xlsx", "견적_ProjA_20261201.xlsx", "attachments")  # 확장자를 써도 한 번만
    assert b["name"] == "견적_ProjA_20261201 (2).xlsx"
    c = NF.create(root, "txt", ' 메모: "1차"?  .', "attachments")       # 금지 글자·끝 점 빼기
    assert c["name"] == "메모 1차.txt"
    with pytest.raises(NF.NewFileError):
        NF.create(root, "txt", ' / : ', "attachments")
    with pytest.raises(NF.NewFileError):
        NF.create(root, "txt", "CON", "attachments")
    with pytest.raises(NF.NewFileError):
        NF.create(root, "exe", "x", "attachments")


def test_create_outside_folder_template_and_folder(root, tmp_path):
    out = tmp_path / "공유 드라이브" / "ProjA"
    out.mkdir(parents=True)
    t = root / "templates" / "files"
    t.mkdir(parents=True)
    (t / "견적서 양식.xlsx").write_bytes(b"TEMPLATE")
    r = NF.create(root, "tpl:견적서 양식.xlsx", "견적서_A사", str(out))
    assert r["rel"] == "" and (out / "견적서_A사.xlsx").read_bytes() == b"TEMPLATE"
    d = NF.create(root, "folder", "회의 자료", str(out))
    assert d["is_dir"] and (out / "회의 자료").is_dir()
    assert NF.create(root, "folder", "회의 자료", str(out))["name"] == "회의 자료 (2)"
    with pytest.raises(NF.NewFileError):
        NF.create(root, "txt", "x", str(tmp_path / "없는 폴더"))
    with pytest.raises(NF.NewFileError):
        NF.create(root, "txt", "x", "상대/경로")
    with pytest.raises(NF.NewFileError):
        NF.create(root, "tpl:없는 양식.xlsx", "x", "attachments")


def test_undo_only_untouched(root):
    a = NF.create(root, "txt", "지울 것", "attachments")
    assert NF.undo(a["path"], a["mtime"], a["size"]) == {"removed": True}
    b = NF.create(root, "txt", "고친 것", "attachments")
    time.sleep(0.02)
    (root / b["rel"]).write_text("내용", encoding="utf-8")
    assert NF.undo(b["path"], b["mtime"], b["size"])["removed"] is False
    d = NF.create(root, "folder", "폴더", "attachments")
    (root / d["rel"] / "안.txt").write_text("x", encoding="utf-8")
    assert NF.undo(d["path"], d["mtime"], 0)["removed"] is False
    assert NF.undo(str(root / "없음.txt"), time.time(), 0)["removed"] is False


def test_newfile_api(tmp_path, monkeypatch):
    monkeypatch.setenv("RECORD_APP_CONFIG", str(tmp_path / "config.json"))
    from app import config as C
    from app.server import create_app
    cfg = dict(C.DEFAULTS, records_dir=str(tmp_path / "rec"), open_browser=False)
    with TestClient(create_app(cfg)) as c:
        assert any(i["key"] == "docx" for i in c.get("/api/newfile/kinds").json()["items"])
        r = c.post("/api/newfile", json={"kind": "docx", "name": "보고서"}).json()
        assert r["rel"] == "attachments/보고서.docx"
        assert c.post("/api/newfile", json={"kind": "nope", "name": "x"}).status_code == 400
        u = c.post("/api/newfile/undo", json={"path": r["path"], "mtime": r["mtime"], "size": r["size"]}).json()
        assert u["removed"] is True
