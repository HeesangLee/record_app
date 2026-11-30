"""inbox 에 화면에서 파일 넣기 (끌어다 놓기) · inbox 폴더 열기."""
import json

from app import osutil as OS


def test_inbox_upload_and_open_folder(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from app import config as C
    from app.server import create_app
    rec = tmp_path / "rec"
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(rec), "open_browser": False}), encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    opened = []
    monkeypatch.setattr(OS, "open_path", lambda p: opened.append(str(p)))
    with TestClient(create_app(C.load())) as c:
        files = [("files", ("회의록 요약.md", "# 회의\n내용\n".encode("utf-8"), "text/markdown")),
                 ("files", ("견적.pdf", b"%PDF", "application/pdf")),
                 ("files", ("설치.exe", b"MZ", "application/octet-stream"))]
        r = c.post("/api/inbox/upload", files=files).json()
        assert [a["name"] for a in r["added"]] == ["회의록 요약.md", "견적.pdf"] and r["added"][0]["kind"] == "md"
        assert len(r["errors"]) == 1 and "실행 파일" in r["errors"][0]
        # 같은 이름은 (2) 로, 원래 파일은 그대로
        r2 = c.post("/api/inbox/upload", files=[("files", ("견적.pdf", b"%PDF-2", "application/pdf"))]).json()
        assert r2["added"][0]["name"] == "견적(2).pdf" and (rec / "inbox" / "견적.pdf").read_bytes() == b"%PDF"
        names = {x["name"] for x in c.get("/api/inbox").json()["items"]}
        assert names == {"회의록 요약.md", "견적.pdf", "견적(2).pdf"}
        r3 = c.post("/api/inbox/open-folder").json()
        assert opened == [str(rec / "inbox")] and r3["path"] == str((rec / "inbox").resolve())
