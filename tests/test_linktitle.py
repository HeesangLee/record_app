"""웹 주소 제목 가져오기 (본문에 주소를 붙여넣으면 [제목](주소))"""
import io

from app import linktitle as L


def test_parse_title_prefers_og_and_cleans():
    assert L.parse_title('<meta property="og:title" content="A사 &amp; [공지]"><title>x</title>') == "A사 & (공지)"
    assert L.parse_title('<meta content="ProjA 소개" property="og:title">') == "ProjA 소개"
    assert L.parse_title("<title>\n  ProjA   안내 \n</title>") == "ProjA 안내"
    assert L.parse_title("<p>제목 없음</p>") is None


def test_decode_korean_legacy_charset():
    raw = '<meta charset="euc-kr"><title>한글 제목</title>'.encode("cp949")
    assert "한글 제목" in L._decode(raw, None)
    assert "한글" in L._decode("<title>한글</title>".encode("cp949"), None)  # 표시가 없어도 UTF-8 실패 → CP949
    assert L._decode("<title>a</title>".encode(), "utf-8") == "<title>a</title>"


class _Resp(io.BytesIO):
    def __init__(self, body, ctype="text/html; charset=utf-8"):
        super().__init__(body)
        import email.message
        self.headers = email.message.Message()
        self.headers["Content-Type"] = ctype

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_fetch_title_only_web_and_cached(monkeypatch):
    L._cache.clear()
    calls = []

    def fake(req, timeout, context):
        calls.append(req.full_url)
        return _Resp("<title>예시 페이지</title>".encode())

    monkeypatch.setattr(L.urllib.request, "urlopen", fake)
    assert L.fetch_title("https://a.example/x") == "예시 페이지"
    assert L.fetch_title("https://a.example/x") == "예시 페이지"
    assert len(calls) == 1  # 두 번째는 기억한 것
    assert L.fetch_title("file:///D:/a.txt") is None and L.fetch_title("javascript:alert(1)") is None
    monkeypatch.setattr(L.urllib.request, "urlopen", lambda *a, **k: _Resp(b"%PDF-1.7", "application/pdf"))
    assert L.fetch_title("https://a.example/doc.pdf") is None


def test_fetch_title_network_error_is_none(monkeypatch):
    L._cache.clear()

    def boom(*a, **k):
        raise L.urllib.error.URLError("no route")

    monkeypatch.setattr(L.urllib.request, "urlopen", boom)
    assert L.fetch_title("https://down.example/") is None
