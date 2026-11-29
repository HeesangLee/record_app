"""기록 폴더 밖 md 파일(노트에서 링크한 참조 문서)을 앱 안에서 읽기 전용으로 보기.

- 노트의 `[설명](file:///D:/자료/설명.md)` · `[설명](../../다른폴더/설명.md)` 같은 링크를 누르면
  편집기 대신 앱 안에서 문서 스타일로 보여 준다. 열 때마다 파일을 다시 읽는다(다른 프로그램에서 고친 것 바로 반영).
- 원본은 고치지 않는다. 고치려면 [편집기로 열기](연결된 프로그램).
- 그 md 옆의 그림은 /ext-files/ 로 보여 준다(그림 파일만).
- [내 노트로 복사] 하면 notes/ 에 사본을 만들고(그림은 assets/, 그 밖 파일은 attachments/ 로 함께), 그때부터 할 일 등과 연동.
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from urllib.parse import unquote

from . import mdfile as M
from . import osutil as OS

IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"}
MAX_BYTES = 3_000_000


class ExtError(Exception):
    def __init__(self, msg: str, status: int = 400):
        super().__init__(msg)
        self.status = status


def dir_key(d: Path) -> str:
    """폴더 절대 경로 → 화면에서 그림 주소를 만들 때 쓰는 키 (/ext-files/<키>/<상대 경로>)
    맥·리눅스 /Users/a → Users/a, Windows D:\\a → D:/a, 네트워크 \\\\srv\\share\\a → UNC/srv/share/a"""
    s = str(d).replace("\\", "/")
    if s.startswith("//"):
        return "UNC/" + s[2:].strip("/")
    return s.lstrip("/").rstrip("/")


def from_key(key: str) -> Path:
    key = key.replace("\\", "/")
    if key.startswith("UNC/"):
        return Path("//" + key[4:])
    if re.match(r"^[A-Za-z]:(/|$)", key):
        return Path(key)
    return Path("/" + key)


def _is_abs_target(t: str) -> bool:
    return bool(re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", t)) or t.startswith("/") or t.startswith("\\\\")


class ExtMd:
    def __init__(self, store):
        self.store = store

    # ---------- 경로 ----------
    def resolve(self, target: str, doc_id: str | None = None, base: str = "") -> Path:
        t = (target or "").strip()
        if t.startswith("<") and t.endswith(">"):
            t = t[1:-1]
        if not t:
            raise ExtError("링크가 비어 있습니다")
        if base and not _is_abs_target(t):  # 밖 md 안의 상대 링크: 그 md 가 있는 폴더 기준
            return Path(base) / unquote(t.split("#", 1)[0])
        return self.store.resolve_target(t, doc_id)

    def _exists(self, p: Path) -> bool:
        r = self.store._exists_many({"p": p}, timeout=4.0).get("p")
        if r is None:
            raise ExtError(f"파일을 확인하는 데 너무 오래 걸립니다 (끊긴 네트워크 드라이브?): {p}", 504)
        return r

    def in_records(self, p: Path) -> str:
        """기록 폴더 안 문서면 그 id"""
        try:
            rel = p.resolve().relative_to(self.store.root.resolve()).as_posix()
        except (ValueError, OSError):
            return ""
        self.store.sync()
        with self.store.lock:
            r = self.store.db.execute("SELECT id FROM docs WHERE path=?", (rel,)).fetchone()
        return r["id"] if r else ""

    # ---------- 읽기 ----------
    def read(self, target: str, doc_id: str | None = None, base: str = "") -> dict:
        from .inbox import read_text
        p = self.resolve(target, doc_id, base)
        if p.suffix.lower() != ".md":
            raise ExtError("md 파일이 아닙니다", 400)
        if not self._exists(p) or not p.is_file():
            raise ExtError(f"이 PC에 없는 파일입니다: {p}", 404)
        did = self.in_records(p)
        if did:
            return {"in_records": True, "id": did}
        st = p.stat()
        if st.st_size > MAX_BYTES:
            raise ExtError("파일이 너무 커서(3MB 넘음) 앱에서 보여 주지 않습니다. [편집기로 열기]를 쓰세요", 413)
        text = read_text(p)
        meta, body = M.split_frontmatter(text.lstrip("\ufeff"))
        title = str(meta.get("title") or "").strip()
        if not title:
            hm = re.search(r"^#\s+(.+)$", body, re.M)
            title = hm.group(1).strip() if hm else OS.nfc(p.stem)
        tags = meta.get("tags") or []
        import datetime as dt
        return {
            "path": str(p), "dir": str(p.parent), "dir_key": dir_key(p.parent), "name": OS.nfc(p.name), "title": title,
            "tags": tags if isinstance(tags, list) else [str(tags)], "status": str(meta.get("status") or ""),
            "updated": str(meta.get("updated") or dt.datetime.fromtimestamp(st.st_mtime).isoformat(timespec="seconds")),
            "size": st.st_size, "body": body, "copied_id": self.copied_id(p),
        }

    def image(self, key_path: str) -> Path:
        """/ext-files/<키>/<상대 경로> → 그림 파일 (그림만)"""
        p = from_key(unquote(key_path))
        if p.suffix.lower() not in IMAGE_EXT or ".." in p.parts:
            raise ExtError("그림 파일만 보여 줍니다", 404)
        if not self._exists(p) or not p.is_file():
            raise ExtError("파일이 없습니다", 404)
        return p

    # ---------- 내 노트로 복사 ----------
    def _map_file(self) -> Path:
        return self.store.root / ".index" / "ext_copied.json"

    def _map(self) -> dict:
        try:
            return json.loads(self._map_file().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def copied_id(self, p: Path) -> str:
        did = self._map().get(str(p), "")
        if did:
            try:
                self.store.path_of(did)
                return did
            except Exception:  # noqa: BLE001 — 사본을 지웠으면 복사 안 한 것으로
                return ""
        return ""

    def copy(self, path: str) -> dict:
        p = Path(path)
        if p.suffix.lower() != ".md" or not self._exists(p) or not p.is_file():
            raise ExtError("파일이 없습니다", 404)
        if self.in_records(p):
            raise ExtError("이미 기록 폴더 안의 문서입니다", 409)
        have = self.copied_id(p)
        if have:
            raise ExtError(f"이미 내 노트로 복사했습니다|{have}", 409)
        from .inbox import read_text
        text = read_text(p)
        _meta, body = M.split_frontmatter(text.lstrip("\ufeff"))
        files = []
        for _img, _t, raw, target, _m in M.iter_links(body):
            t = (target or "").split("#", 1)[0].strip()
            if not t or _is_abs_target(t) or t.lower().endswith(".md"):
                continue
            f = (p.parent / unquote(t))
            try:
                if not f.is_file() or f.stat().st_size > 50_000_000:
                    continue
                data = f.read_bytes()
            except OSError:
                continue
            folder = "assets" if f.suffix.lower() in IMAGE_EXT else "attachments"
            files.append((raw, f"{folder}/{OS.nfc(f.name)}", data))
        meta, _b = M.split_frontmatter(text.lstrip("\ufeff"))
        if not str(meta.get("title") or "").strip():  # 제목이 없으면 보기와 같이 첫 # 제목을 제목으로
            hm = re.search(r"^#\s+(.+)$", body, re.M)
            if hm:
                meta = {"title": hm.group(1).strip(), **meta}
                text = M.compose(meta, body, list(meta.keys()))
        name = OS.nfc(p.name)
        doc = self.store.copy_in(text, f"notes/{name}", f"외부 파일 / {p}", files)
        m = self._map()
        m[str(p)] = doc["id"]
        self._map_file().write_text(json.dumps(m, ensure_ascii=False, indent=1), encoding="utf-8")
        return doc
