"""도움말: 앱 폴더의 README.md 를 화면용 HTML·목차로 만든다 (설명서 원본은 README 하나).

- 제목(##·###·####)마다 이동용 id 를 붙이고 목차를 만든다. 처음 열 곳은 '사용 설명서'.
- README 안의 그림(상대 경로, 예: docs/images/kanban.png)은 /help-files/ 로 바꿔 앱이 보여 준다.
  GitHub 에서도 같은 상대 경로로 보이므로 README 하나로 양쪽에서 쓸 수 있다.
- 외부 링크는 새 창으로 연다. README 가 바뀌면(파일 시각) 다시 만든다.
"""
from __future__ import annotations

import re
import threading
from pathlib import Path

from markdown_it import MarkdownIt

from .osutil import APP_ROOT

README = APP_ROOT / "README.md"
HELP_FILES_DIR = APP_ROOT / "docs"  # 도움말 그림은 docs/ 아래 (docs/images/)
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"}
START_HEADING = "사용 설명서"

_cache: dict[str, tuple[float, dict]] = {}
_lock = threading.Lock()


def slug(text: str, used: set[str]) -> str:
    s = re.sub(r"[^\w\s-]", "", text, flags=re.UNICODE).strip().lower()
    s = re.sub(r"[\s_]+", "-", s) or "section"
    base, n = s, 2
    while s in used:
        s = f"{base}-{n}"
        n += 1
    used.add(s)
    return s


def _is_relative(src: str) -> bool:
    return bool(src) and not re.match(r"^([a-z][a-z0-9+.-]*:|/|#)", src, re.I)


def render(text: str) -> dict:
    """README 글 → {html, toc:[{level, text, id}], start}"""
    md = MarkdownIt("commonmark", {"html": False}).enable(["table", "strikethrough"])
    tokens = md.parse(text)
    used: set[str] = set()
    toc, start = [], ""
    for i, t in enumerate(tokens):
        if t.type == "heading_open":
            level = int(t.tag[1])
            inline = tokens[i + 1]
            title = "".join(c.content for c in (inline.children or []) if c.type in ("text", "code_inline")).strip()
            hid = slug(title, used)
            t.attrSet("id", hid)
            if 2 <= level <= 4:
                toc.append({"level": level, "text": title, "id": hid})
            if not start and title == START_HEADING:
                start = hid
        if t.type == "inline":
            for c in t.children or []:
                if c.type == "image":
                    src = c.attrGet("src") or ""
                    if _is_relative(src):
                        c.attrSet("src", "/help-files/" + src.lstrip("./"))
                    c.attrSet("loading", "lazy")
                elif c.type == "link_open":
                    href = c.attrGet("href") or ""
                    if re.match(r"^https?://", href):
                        c.attrSet("target", "_blank")
                        c.attrSet("rel", "noopener")
                    elif _is_relative(href) and not href.startswith("#"):
                        # 저장소 안 다른 파일 링크(docs/…)는 앱에서 열 수 없으므로 GitHub 의 같은 파일로
                        c.attrSet("href", "https://github.com/HeesangLee/record_app/blob/main/" + href.lstrip("./"))
                        c.attrSet("target", "_blank")
                        c.attrSet("rel", "noopener")
    html = md.renderer.render(tokens, md.options, {})
    return {"html": html, "toc": toc, "start": start}


def load(path: Path = README) -> dict:
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return {"html": "<p>도움말 파일(README.md)을 찾을 수 없습니다.</p>", "toc": [], "start": ""}
    key = str(path)
    with _lock:
        hit = _cache.get(key)
        if hit and hit[0] == mtime:
            return hit[1]
    res = render(path.read_text(encoding="utf-8"))
    with _lock:
        _cache[key] = (mtime, res)
    return res


def file_path(rel: str, base: Path = HELP_FILES_DIR) -> Path | None:
    """/help-files/<rel> → 실제 그림 파일. docs/ 밖이거나 그림이 아니면 None."""
    rel = rel.replace("\\", "/")
    if rel.startswith("docs/"):
        rel = rel[len("docs/"):]
    p = (base / rel).resolve()
    try:
        p.relative_to(base.resolve())
    except ValueError:
        return None
    if p.suffix.lower() not in IMAGE_EXT or not p.is_file():
        return None
    return p
