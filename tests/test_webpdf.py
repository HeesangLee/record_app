"""웹페이지 → PDF (app/webpdf.py)와 공용 인쇄 (export.print_to_pdf). 진짜 브라우저·인터넷은 쓰지 않는다"""
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from fastapi.testclient import TestClient

from app import export as X
from app import webpdf as W

PDF = b"%PDF-1.4\n...\n%%EOF\n"


@pytest.fixture
def site():
    pages = {"/a": (200, "text/html; charset=utf-8", "<title>설치 안내 &amp; 점검 / ProjA</title>"), "/no": (200, "text/html", "<p>제목 없음</p>"),
             "/block": (403, "text/html", "x"), "/gone": (404, "text/html", "x"), "/err": (503, "text/html", "x"), "/z.zip": (200, "application/zip", "PK"),
             "/%EB%8F%84%EB%A9%B4.pdf": (200, "application/pdf", PDF.decode())}

    class H(BaseHTTPRequestHandler):
        def do_GET(self):
            code, ct, body = pages.get(self.path.split("?")[0], (404, "text/html", ""))
            self.send_response(code)
            self.send_header("Content-Type", ct)
            self.end_headers()
            self.wfile.write(body.encode())

        def log_message(self, *a):
            pass
    s = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=s.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{s.server_port}"
    s.shutdown()
    s.server_close()


@pytest.fixture
def printed(monkeypatch):
    urls = []

    def fake(url, target, **kw):
        urls.append(url)
        target.write_bytes(PDF)
    monkeypatch.setattr(X, "print_to_pdf", fake)
    return urls


def test_clean_url():
    assert W.clean_url(" HTTPS://example.com/가 나?q=값&x=%20#절 ") == "https://example.com/%EA%B0%80%20%EB%82%98?q=%EA%B0%92&x=%20#%EC%A0%88"
    assert W.clean_url("http://한글.kr:8080") == "http://xn--bj0bj06e.kr:8080/"
    for bad in ("file:///C:/x", "javascript:alert(1)", "--flag", "http://", "ftp://a/b"):
        with pytest.raises(W.WebPdfError):
            W.clean_url(bad)


def test_save_page_and_names(site, printed):
    name, data, was = W.save(site + "/a")
    assert name.startswith("설치_안내_&_점검_ProjA_20") and name.endswith(".pdf") and data == PDF and not was
    assert W.save(site + "/no", "링크 글자")[0].startswith("링크_글자_")
    assert W.save(site + "/no", site)[0].startswith("127.0.0.1_")  # 링크 글자가 주소면 사이트 이름
    assert W.save(site + "/block", "막힘")[1] == PDF  # 프로그램 접속만 막는 사이트: 브라우저로 해 봄
    assert len(printed) == 4


def test_pdf_url_is_downloaded_and_errors(site, printed):
    name, data, was = W.save(site + "/도면.pdf")
    assert name.startswith("도면_") and data == PDF and was
    for path, msg in (("/gone", "404"), ("/err", "503"), ("/z.zip", "파일입니다")):
        with pytest.raises(W.WebPdfError, match=msg):
            W.save(site + path)
    with pytest.raises(W.WebPdfError, match="연결하지 못했습니다"):
        W.save("http://127.0.0.1:1/")
    assert printed == []  # 오류 화면을 PDF 로 남기지 않음
    assert not W._busy.locked()


class FakeProc:
    """Edge 처럼 바로 끝나고(returncode 0) 파일은 나중에, 또는 실패"""
    code, late = 0, None

    def __init__(self, cmd, **kw):
        type(self).cmd = cmd
        self.returncode = self.code
        if self.late:
            out = next(c.split("=", 1)[1] for c in cmd if c.startswith("--print-to-pdf="))

            def write():
                with open(out, "wb") as f:
                    f.write(PDF[:8])
                    f.flush()
                    threading.Event().wait(0.3)
                    f.write(PDF[8:])
            threading.Timer(self.late, write).start()

    def poll(self):
        return self.returncode

    def wait(self, timeout=None):
        return self.returncode


def test_print_waits_for_file_after_browser_exits(tmp_path, monkeypatch):
    monkeypatch.setattr(X, "find_browser", lambda: "browser")
    monkeypatch.setattr(X.subprocess, "Popen", type("Late", (FakeProc,), {"late": 0.4}))
    X.print_to_pdf("https://example.com/", tmp_path / "o.pdf", timeout=10)
    assert (tmp_path / "o.pdf").read_bytes() == PDF  # 쓰는 도중이 아니라 다 써진 뒤
    monkeypatch.setattr(X.subprocess, "Popen", type("Bad", (FakeProc,), {"code": 3}))
    with pytest.raises(X.ExportError, match="브라우저 오류 3"):
        X.print_to_pdf("https://example.com/", tmp_path / "p.pdf", timeout=10)
    monkeypatch.setattr(X.subprocess, "Popen", FakeProc)
    with pytest.raises(X.ExportError, match="시간 안에"):
        X.print_to_pdf("https://example.com/", tmp_path / "q.pdf", timeout=0.3)


def test_api(tmp_path, monkeypatch, site, printed):
    monkeypatch.setenv("RECORD_APP_CONFIG", str(tmp_path / "config.json"))
    from app import config as C
    from app.server import create_app
    with TestClient(create_app(dict(C.DEFAULTS, records_dir=str(tmp_path / "rec"), open_browser=False))) as c:
        did = c.post("/api/docs", json={"template": "", "title": "웹", "folder": "notes"}).json()["id"]
        r = c.post(f"/api/docs/{did}/links/webpdf", json={"url": site + "/a"}).json()
        assert r["link"].startswith("../attachments/") and (tmp_path / "rec" / r["rel"]).read_bytes() == PDF
        r2 = c.post(f"/api/docs/{did}/links/webpdf", json={"url": site + "/a"}).json()
        assert r2["rel"] != r["rel"]  # 다시 저장해도 예전 것을 덮어쓰지 않음
        bad = c.post(f"/api/docs/{did}/links/webpdf", json={"url": site + "/gone"})
        assert bad.status_code == 400 and "404" in bad.json()["detail"]
        assert c.post("/api/docs/none/links/webpdf", json={"url": site + "/a"}).status_code == 404
