"""웹페이지를 PDF 로 저장 (본문 웹 링크 말풍선의 [PDF로 저장]).

- 먼저 주소에 접속해 본다: 없는 페이지·연결 실패를 그대로 인쇄하면 '오류 화면 PDF' 가 남기 때문. 제목도 이때 읽는다.
- 주소가 PDF 파일이면 인쇄하지 않고 그 파일을 그대로 받는다.
- 인쇄는 PDF 내보내기와 같은 Edge·Chrome (export.print_to_pdf). 내 브라우저의 로그인은 쓰지 않으므로 로그인해야 보이는 내용은 담기지 않는다.
"""
from __future__ import annotations

import datetime as dt
import re
import socket
import ssl
import threading
import urllib.error
import urllib.request
from urllib.parse import quote, unquote, urlsplit, urlunsplit

from . import export as X
from . import linktitle as LT
from . import mdfile as M

TIMEOUT = 15
MAX_PDF = 95 * 1024 * 1024  # 노트 백업이 빼는 크기 (backup.MAX_FILE_BYTES)
_busy = threading.Lock()


class WebPdfError(Exception):
    pass


def clean_url(url: str) -> str:
    """http(s) 주소만. 한글 주소는 %XX·퓨니코드로 (이미 %XX 인 것은 그대로)"""
    u = urlsplit(url.strip())
    if u.scheme.lower() not in ("http", "https") or not u.hostname:
        raise WebPdfError("웹 주소(http·https)만 PDF로 저장할 수 있습니다")
    try:
        host = u.hostname if u.hostname.isascii() else u.hostname.encode("idna").decode()
        host = f"[{host}]" if ":" in host else host
        port = f":{u.port}" if u.port else ""
    except ValueError as e:
        raise WebPdfError("웹 주소가 올바르지 않습니다") from e
    safe = "%/:=&?~#+!$,;'@()*[]"
    return urlunsplit((u.scheme.lower(), host + port, quote(u.path or "/", safe=safe), quote(u.query, safe=safe), quote(u.fragment, safe=safe)))


def probe(url: str) -> dict:
    """접속해 보기 → {'title': 제목 | None, 'pdf': PDF 파일이면 그 내용 | None}"""
    req = urllib.request.Request(url, headers={"User-Agent": LT.UA, "Accept": "text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5",
                                               "Accept-Language": "ko,en;q=0.8"})
    for ctx in LT._contexts():
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT, context=ctx) as r:
                ctype = (r.headers.get("Content-Type") or "").lower()
                if "application/pdf" in ctype:
                    data = r.read(MAX_PDF + 1)
                    if len(data) > MAX_PDF:
                        raise WebPdfError("PDF 파일이 너무 큽니다 (95MB까지)")
                    if not data.startswith(b"%PDF"):
                        raise WebPdfError("PDF 파일을 받지 못했습니다")
                    name = unquote(urlsplit(r.geturl()).path.rsplit("/", 1)[-1])
                    return {"title": re.sub(r"\.pdf$", "", name, flags=re.I) or None, "pdf": data}
                if ctype and not any(x in ctype for x in ("html", "xml", "text/")):
                    raise WebPdfError(f"웹페이지가 아니라 파일입니다 ({ctype.split(';')[0]}). [열기]로 내려받으세요")
                return {"title": LT.parse_title(LT._decode(r.read(LT.MAX_BYTES), r.headers.get_content_charset())), "pdf": None}
        except urllib.error.HTTPError as e:
            if e.code in (404, 410) or e.code >= 500:
                raise WebPdfError(f"페이지를 열 수 없습니다 (HTTP {e.code})") from e
            return {"title": None, "pdf": None}  # 401·403 등: 프로그램 접속만 막는 사이트가 많다 → 브라우저로 해 본다
        except urllib.error.URLError as e:
            if isinstance(e.reason, ssl.SSLError):
                continue  # 다음 인증서로
            if isinstance(e.reason, socket.gaierror):
                raise WebPdfError("페이지에 연결하지 못했습니다 (없는 주소이거나 인터넷이 끊김)") from e
            raise WebPdfError(f"페이지에 연결하지 못했습니다: {e.reason}") from e
        except ssl.SSLError:
            continue
        except (OSError, ValueError) as e:
            raise WebPdfError(f"페이지에 연결하지 못했습니다: {e}") from e
    return {"title": None, "pdf": None}  # 인증서 문제: 판단은 브라우저에 맡긴다


def save(url: str, fallback_title: str = "") -> tuple[str, bytes, bool]:
    """→ (파일 이름, PDF 내용, 원래 PDF 파일이었는지). 이름은 `페이지제목_저장날짜.pdf`"""
    url = clean_url(url)
    if not _busy.acquire(blocking=False):
        raise WebPdfError("다른 웹페이지를 PDF로 저장하는 중입니다. 끝난 뒤 다시 해 주세요")
    try:
        got = probe(url)
        data = got["pdf"]
        if data is None:
            with X.browser_tmp() as tmp:
                out = tmp / "page.pdf"
                # 머리글·바닥글(날짜·제목·주소·쪽)을 남긴다: 언제 어디서 저장한 것인지 PDF 만 봐도 알게
                X.print_to_pdf(url, out, timeout=75, footer=True, wait_ms=10000)
                data = out.read_bytes()
            if len(data) > MAX_PDF:
                raise WebPdfError("만든 PDF가 너무 큽니다 (95MB까지)")
        title = got["title"] or fallback_title.strip()
        if not title or re.match(r"https?://", title, re.I):
            title = urlsplit(url).hostname or "웹페이지"
        return f"{M.safe_title(title)}_{dt.date.today():%Y%m%d}.pdf", data, got["pdf"] is not None
    except X.ExportError as e:
        raise WebPdfError(str(e)) from e
    finally:
        _busy.release()
