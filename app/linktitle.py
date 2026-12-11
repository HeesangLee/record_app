"""웹 주소의 페이지 제목 가져오기 (본문에 주소를 붙여넣으면 [제목](주소) 로 바꾸는 데 씀).

- http·https 만, 6초 안에, 앞 512KB 만 읽는다. og:title → <title> 순.
- 글자 인코딩: 응답 머리(charset) → <meta charset> → UTF-8 → CP949(EUC-KR) 순으로 시도 (국내 옛 사이트).
- 인증서: certifi 로 먼저, 안 되면 운영체제 인증서로 (회사망 프록시가 자체 인증서를 쓰는 경우).
- 결과(실패 포함)는 30분 동안 기억한다.
"""
from __future__ import annotations

import html as H
import re
import ssl
import time
import urllib.error
import urllib.request

TIMEOUT = 6
MAX_BYTES = 512 * 1024
CACHE_SEC = 30 * 60
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
      "Chrome/131.0 Safari/537.36 record_app")
_cache: dict[str, tuple[float, str | None]] = {}

_OG = [re.compile(r'<meta[^>]+property=["\']og:title["\'][^>]*content=["\']([^"\']*)["\']', re.I),
       re.compile(r'<meta[^>]+content=["\']([^"\']*)["\'][^>]*property=["\']og:title["\']', re.I)]
_TITLE = re.compile(r"<title[^>]*>(.*?)</title>", re.I | re.S)
_META_CS = re.compile(rb'<meta[^>]+charset=["\']?([A-Za-z0-9_\-]+)', re.I)


def _contexts():
    try:
        import certifi
        yield ssl.create_default_context(cafile=certifi.where())
    except Exception:  # noqa: BLE001 - certifi 가 없으면 바로 운영체제 인증서
        pass
    yield ssl.create_default_context()


def _decode(raw: bytes, header_cs: str | None) -> str:
    tried = []
    m = _META_CS.search(raw[:4096])
    for cs in (header_cs, m.group(1).decode("ascii", "ignore") if m else None, "utf-8", "cp949"):
        if not cs or cs.lower() in tried:
            continue
        tried.append(cs.lower())
        try:
            return raw.decode("cp949" if cs.lower() in ("euc-kr", "ks_c_5601-1987") else cs)
        except (LookupError, UnicodeDecodeError):
            continue
    return raw.decode("utf-8", "replace")


def parse_title(text: str) -> str | None:
    for rx in _OG:
        m = rx.search(text)
        if m and m.group(1).strip():
            return clean(m.group(1))
    m = _TITLE.search(text)
    return clean(m.group(1)) if m and m.group(1).strip() else None


def clean(s: str) -> str | None:
    s = re.sub(r"\s+", " ", H.unescape(H.unescape(s))).strip()
    s = s.replace("[", "(").replace("]", ")")  # md 링크 글자 안의 [ ] 는 헷갈리게 하므로
    return s[:200] or None


def fetch_title(url: str) -> str | None:
    if not re.match(r"^https?://[^\s/]+", url, re.I):
        return None
    hit = _cache.get(url)
    if hit and time.time() - hit[0] < CACHE_SEC:
        return hit[1]
    title = None
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html,application/xhtml+xml",
                                               "Accept-Language": "ko,en;q=0.8"})
    for ctx in _contexts():
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT, context=ctx) as r:
                ctype = r.headers.get("Content-Type", "")
                if "html" not in ctype.lower() and ctype:
                    break  # PDF·그림 등은 제목이 없다
                title = parse_title(_decode(r.read(MAX_BYTES), r.headers.get_content_charset()))
            break
        except urllib.error.URLError as e:
            if isinstance(getattr(e, "reason", None), ssl.SSLError):
                continue  # 다음 인증서로
            break
        except (ssl.SSLError, OSError, ValueError):
            continue
    if len(_cache) > 500:
        _cache.clear()
    _cache[url] = (time.time(), title)
    return title
