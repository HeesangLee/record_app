"""다른 노트 저장소 (읽기 전용): 다른 git 저장소·브랜치의 md 노트를 받아 보기만 한다.

- 예: 내 노트 백업 저장소의 다른 브랜치(다른 PC의 기록), 팀 문서 저장소.
- 받은 내용은 records/.index/sources/<key>.git 에 **작업 폴더 없는(bare) git 저장소**로 둔다.
  파일로 풀어 두지 않으므로 앱·사용자가 실수로 고칠 수 없고, 백업(.index 제외)에도 올라가지 않는다.
  [가져오기]는 그 브랜치의 최신 커밋 하나만 받는다(--depth 1). 원격에는 아무것도 올리지 않는다.
- 이 문서들은 내 기록(검색 인덱스)에 넣지 않는다 → 할 일·칸반·달력·태그·사람·Ctrl+P 에 섞이지 않는다.
  [내 노트로 복사]를 하면 내 records 에 사본이 생기고, 그때부터 다른 기능과 연동된다.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import re
import subprocess
import threading
from pathlib import Path
from urllib.parse import unquote

from . import mdfile as M
from . import osutil as OS

REF = "refs/heads/src"
RECORD_FOLDERS = ("notes", "ai_outputs")  # 기록앱 형식 저장소면 이 폴더의 md 만 문서로 본다
FILE_DIRS = ("assets", "attachments")
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"}
MAX_MD = 3000  # 이보다 많은 md 는 앞에서부터만


class SourceError(Exception):
    def __init__(self, msg: str, status: int = 400):
        super().__init__(msg)
        self.status = status


def _key(name: str, url: str, branch: str) -> str:
    base = re.sub(r"[^0-9A-Za-z_-]+", "-", f"{branch or name}").strip("-").lower()[:24] or "src"
    return f"{base}-{hashlib.md5(f'{url}#{branch}'.encode()).hexdigest()[:6]}"


def run_git(cwd: Path | None, *args: str, timeout: int = 180, interactive: bool = True, input_bytes: bytes | None = None,
            text: bool = True):
    ssl_opt = ["-c", "http.sslBackend=openssl"] if os.name == "nt" else []
    env = dict(os.environ)
    if not interactive:
        env.update(GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never", GIT_ASKPASS="", SSH_ASKPASS="")
    # 받아 둔 저장소(bare)는 --git-dir 로 꼭 집어 준다. 기록 폴더가 백업용 git 저장소라 그 안의 bare 저장소를
    # 찾아 들어가는 방식(-C)은 safe.bareRepository=explicit 설정에서 막힌다
    where = ["--git-dir", str(cwd)] if cwd else []
    cmd = ["git", *where, *ssl_opt, *args]
    try:
        r = subprocess.run(cmd, capture_output=True, input=input_bytes, timeout=timeout, env=env,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired as e:
        raise SourceError(f"git {args[0]} 시간 초과 ({timeout}초)", 504) from e
    except OSError as e:
        raise SourceError(f"git 을 실행하지 못했습니다: {e}", 500) from e
    if r.returncode != 0:
        msg = (r.stderr or r.stdout).decode("utf-8", "replace").strip()
        raise SourceError(msg or f"git {args[0]} 실패", 502)
    return r.stdout.decode("utf-8", "replace") if text else r.stdout


def _doc_id(meta: dict, path: str) -> str:
    name = path.rsplit("/", 1)[-1]
    return str(meta.get("id") or "").strip() or M.id_from_filename(name) or ("f-" + hashlib.md5(path.encode()).hexdigest()[:10])


def _title(meta: dict, path: str) -> str:
    t = str(meta.get("title") or "").strip()
    if t:
        return t
    stem = path.rsplit("/", 1)[-1][:-3]
    fid = M.id_from_filename(stem + ".md")
    t = stem[len(fid) + 1:] if fid and stem.startswith(fid + "_") else stem
    return t.replace("_", " ")


def _tags(v) -> list[str]:
    if isinstance(v, list):
        return [str(x).strip() for x in v if str(x).strip()]
    if isinstance(v, str) and v.strip():
        return [x.strip() for x in v.split(",") if x.strip()]
    return []


def copy_label(src: dict, path: str) -> str:
    who = src["name"] if src["name"] == src["branch"] else f"{src['name']} ({src['branch']})"
    return f"{who} / {path}"


class Sources:
    def __init__(self, records_root: Path, cfg: dict):
        self.root = Path(records_root)
        self.cfg = cfg
        self.dir = self.root / ".index" / "sources"
        self.lock = threading.Lock()
        self._cache: dict[str, tuple[str, dict]] = {}  # key → (commit, {path: doc})
        self._busy: set[str] = set()

    # ---------- 설정 ----------
    def items(self) -> list[dict]:
        return [s for s in (self.cfg.get("sources") or []) if isinstance(s, dict) and s.get("key")]

    def get(self, key: str) -> dict:
        for s in self.items():
            if s["key"] == key:
                return s
        raise SourceError("등록되지 않은 저장소입니다", 404)

    def git_dir(self, key: str) -> Path:
        return self.dir / f"{key}.git"

    def default_url(self) -> str:
        return (self.cfg.get("backup_remote") or "").strip()

    def add(self, name: str, url: str, branch: str) -> dict:
        url = (url or "").strip() or self.default_url()
        branch = (branch or "").strip()
        if not url:
            raise SourceError("저장소 주소를 넣으세요 (노트 백업 주소가 없어 비워 둘 수 없습니다)")
        if not branch:
            raise SourceError("브랜치를 고르세요")
        if url.startswith("-") or branch.startswith("-") or not re.fullmatch(r"[\w./-]+", branch):
            raise SourceError("저장소 주소나 브랜치 이름이 올바르지 않습니다")
        key = _key(name, url, branch)
        if any(s["key"] == key for s in self.items()):
            raise SourceError("이미 추가한 저장소·브랜치입니다", 409)
        src = {"key": key, "name": (name or "").strip() or branch, "url": url, "branch": branch}
        self.cfg["sources"] = [*self.items(), src]
        return src

    def remove(self, key: str) -> None:
        self.get(key)
        self.cfg["sources"] = [s for s in self.items() if s["key"] != key]
        self._cache.pop(key, None)
        gd = self.git_dir(key)
        if gd.is_dir():
            OS.remove_tree(gd)

    def branches(self, url: str) -> list[str]:
        """원격 저장소의 브랜치 목록 (추가할 때 고르기용)"""
        url = (url or "").strip() or self.default_url()
        if not url or url.startswith("-"):
            raise SourceError("저장소 주소를 넣으세요")
        out = run_git(None, "ls-remote", "--heads", url, timeout=60)
        return sorted(ln.split("refs/heads/", 1)[1] for ln in out.splitlines() if "refs/heads/" in ln)

    # ---------- 받기 ----------
    def _meta_file(self, key: str) -> Path:
        return self.git_dir(key) / "record_app_source.json"

    def status(self, key: str) -> dict:
        s = self.get(key)
        info = {**s, "fetched": False, "busy": key in self._busy}
        mp = self._meta_file(key)
        if mp.is_file():
            try:
                info.update(json.loads(mp.read_text(encoding="utf-8")))
            except (OSError, ValueError):
                pass
        info["fetched"] = bool(self.commit(key))
        return info

    def all_status(self) -> list[dict]:
        return [self.status(s["key"]) for s in self.items()]

    def commit(self, key: str) -> str:
        gd = self.git_dir(key)
        if not (gd / "HEAD").is_file():
            return ""
        try:
            return run_git(gd, "rev-parse", "--verify", "-q", REF, timeout=20).strip()
        except SourceError:
            return ""

    def fetch(self, key: str, interactive: bool = True) -> dict:
        s = self.get(key)
        gd = self.git_dir(key)
        with self.lock:
            if key in self._busy:
                raise SourceError("이미 가져오는 중입니다", 409)
            self._busy.add(key)
        result = {"at": dt.datetime.now().isoformat(timespec="seconds")}
        try:
            if not (gd / "HEAD").is_file():
                gd.mkdir(parents=True, exist_ok=True)
                run_git(None, "init", "-q", "--bare", str(gd), timeout=30)
            run_git(gd, "fetch", "-q", "--depth", "1", "--no-tags", s["url"], f"+refs/heads/{s['branch']}:{REF}",
                    interactive=interactive)
            run_git(gd, "gc", "-q", "--auto", timeout=60)
            log = run_git(gd, "log", "-1", "--format=%H%x09%cI%x09%s", REF, timeout=20).strip().split("\t")
            result.update(ok=True, commit=log[0], commit_time=log[1] if len(log) > 1 else "",
                          commit_msg=log[2] if len(log) > 2 else "", error="")
        except SourceError as e:
            result.update(ok=False, error=str(e))
        finally:
            with self.lock:
                self._busy.discard(key)
        old = {}
        try:
            old = json.loads(self._meta_file(key).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
        if result.get("ok"):
            data = {**result}
        else:  # 실패해도 지난번에 받은 내용은 그대로 보인다
            data = {**old, "error": result["error"], "error_at": result["at"]}
        if gd.is_dir():
            self._meta_file(key).write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        if not result.get("ok"):
            raise SourceError(result["error"], 502)
        return self.status(key)

    # ---------- 읽기 ----------
    def _tree(self, key: str) -> list[tuple[str, str, int]]:
        """[(path, blob sha, size)]"""
        out = run_git(self.git_dir(key), "ls-tree", "-r", "-l", "-z", REF, timeout=60)
        items = []
        for ent in out.split("\0"):
            if not ent or "\t" not in ent:
                continue
            head, path = ent.split("\t", 1)
            parts = head.split()
            if len(parts) >= 4 and parts[1] == "blob":
                items.append((path, parts[2], int(parts[3]) if parts[3].isdigit() else 0))
        return items

    def _blobs(self, key: str, shas: list[str]) -> dict[str, bytes]:
        if not shas:
            return {}
        raw = run_git(self.git_dir(key), "cat-file", "--batch", input_bytes=("\n".join(shas) + "\n").encode(), text=False,
                      timeout=120)
        out, i = {}, 0
        while i < len(raw):
            nl = raw.index(b"\n", i)
            head = raw[i:nl].decode().split()
            i = nl + 1
            if len(head) < 3 or head[1] == "missing":
                continue
            n = int(head[2])
            out[head[0]] = raw[i:i + n]
            i += n + 1
        return out

    def docs(self, key: str) -> dict[str, dict]:
        """{path: doc}. 커밋이 같으면 캐시"""
        self.get(key)
        commit = self.commit(key)
        if not commit:
            return {}
        hit = self._cache.get(key)
        if hit and hit[0] == commit:
            return hit[1]
        tree = self._tree(key)
        record_fmt = any(p.split("/", 1)[0] in RECORD_FOLDERS for p, _s, _n in tree)

        def is_doc(p: str) -> bool:
            if not p.lower().endswith(".md") or any(x.startswith(".") for x in p.split("/")):
                return False
            if record_fmt:
                return p.split("/", 1)[0] in RECORD_FOLDERS
            return p.split("/", 1)[0] != "node_modules"

        mds = [(p, s) for p, s, _n in tree if is_doc(p)][:MAX_MD]
        blobs = self._blobs(key, [s for _p, s in mds])
        docs = {}
        for p, s in mds:
            text = blobs.get(s, b"").decode("utf-8", "replace").lstrip("﻿")
            meta, body = M.split_frontmatter(text)
            folder = p.split("/", 1)[0] if "/" in p else ""
            docs[p] = {
                "path": p, "id": _doc_id(meta, p), "title": _title(meta, p), "folder": folder,
                "type": str(meta.get("type") or ""), "status": str(meta.get("status") or ""),
                "created": str(meta.get("created") or ""), "updated": str(meta.get("updated") or ""),
                "tags": _tags(meta.get("tags")), "summary": str(meta.get("summary") or "").strip(),
                "excerpt": M.first_sentence(body), "body": body, "text": text, "meta": meta,
                "search": M.search_text(body),
            }
        self._cache[key] = (commit, docs)
        return docs

    def list(self, key: str, q: str = "") -> list[dict]:
        terms = [t.casefold() for t in (q or "").split() if t]
        out = []
        for d in self.docs(key).values():
            if terms:
                hay = " ".join([d["title"], d["search"], " ".join(d["tags"]), d["path"]]).casefold()
                if not all(t in hay for t in terms):
                    continue
            out.append({k: d[k] for k in ("path", "id", "title", "folder", "type", "status", "created", "updated", "tags",
                                          "summary", "excerpt")})
        out.sort(key=lambda d: (d["updated"] or d["created"], d["path"]), reverse=True)
        return out

    def doc(self, key: str, path: str) -> dict:
        d = self.docs(key).get(path)
        if not d:
            raise SourceError("문서를 찾을 수 없습니다 (가져오기 뒤에 지워졌을 수 있음)", 404)
        return {k: v for k, v in d.items() if k not in ("text", "meta", "search")}

    def file(self, key: str, path: str) -> tuple[bytes, str]:
        """저장소 안 파일(그림 등) 내용. 문서 보기의 그림 표시용"""
        path = path.strip("/")
        if ".." in path.split("/"):
            raise SourceError("잘못된 경로", 400)
        try:
            data = run_git(self.git_dir(key), "cat-file", "blob", f"{REF}:{path}", text=False, timeout=60)
        except SourceError as e:
            raise SourceError("파일이 없습니다", 404) from e
        return data, path

    def open_copy(self, key: str, path: str) -> Path:
        """기본 프로그램으로 열기용: 저장소 안 파일을 records/.index/sources/open/<key>/ 에 꺼내 둔다 (읽기 전용 표시).
        꺼낸 파일을 고쳐도 저장소·내 기록에는 반영되지 않는다. 열 때마다 최신 내용으로 다시 꺼낸다."""
        data, path = self.file(key, path)
        dest = (self.dir / "open" / key / path).resolve()
        base = (self.dir / "open" / key).resolve()
        if not dest.is_relative_to(base):
            raise SourceError("잘못된 경로", 400)
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.exists():
            try:
                dest.chmod(0o644)
            except OSError:
                pass
        try:
            dest.write_bytes(data)
        except PermissionError as e:  # Windows: 다른 프로그램(엑셀 등)이 열고 있으면 덮어쓸 수 없다
            raise SourceError(f"이미 열려 있는 파일이라 새로 꺼내지 못했습니다. 그 프로그램을 닫고 다시 여세요: {dest.name}", 409) from e
        try:
            dest.chmod(0o444)
        except OSError:
            pass
        return dest

    # ---------- inbox (그 저장소의 들어온 자료) ----------
    # 내 inbox 와 같은 미리 보기(app/inbox.py)를 쓰려고, 그 저장소 inbox/ 바로 아래 파일을
    # records/.index/sources/open/<key>/inbox/ 에 꺼내 둔다(커밋이 바뀌면 다시 맞춤, 읽기 전용 표시).
    def inbox_dir(self, key: str) -> Path:
        self.get(key)
        commit = self.commit(key)
        d = (self.dir / "open" / key / "inbox")
        if not commit:
            return d
        mark = d / ".commit"
        try:
            if mark.read_text(encoding="utf-8") == commit:
                return d
        except OSError:
            pass
        tree = [(p.split("/", 1)[1], sha) for p, sha, _n in self._tree(key)
                if p.startswith("inbox/") and "/" not in p[6:] and not p[6:].startswith(".")]
        blobs = self._blobs(key, [sha for _n, sha in tree])
        d.mkdir(parents=True, exist_ok=True)
        keep = set()
        for name, sha in tree:
            data = blobs.get(sha)
            if data is None:
                continue
            f = d / name
            keep.add(name)
            try:
                if f.is_file() and f.read_bytes() == data:
                    continue
                if f.exists():
                    f.chmod(0o644)
                f.write_bytes(data)
                f.chmod(0o444)
            except OSError:  # 다른 프로그램이 열고 있으면(Windows) 이번에는 지난 내용 그대로
                continue
        for f in d.iterdir():
            if f.is_file() and not f.name.startswith(".") and f.name not in keep:
                try:
                    f.chmod(0o644)
                    f.unlink()
                except OSError:
                    pass
        mark.write_text(commit, encoding="utf-8")
        return d

    def _inbox(self, key: str):
        from .inbox import Inbox

        class SrcInbox(Inbox):
            @property
            def dir(self_inner) -> Path:  # noqa: N805
                return self.inbox_dir(key)
        return SrcInbox(None)

    def inbox_items(self, key: str) -> list[dict]:
        copied = self._copied()
        items = self._inbox(key).items()
        for it in items:
            it["copied"] = copied.get(f"{key}:inbox/{it['name']}", "")
        items.sort(key=lambda x: x["name"], reverse=True)  # git 에는 파일 시각이 없어 이름순 (날짜로 시작하는 이름이 많음)
        return items

    def inbox_preview(self, key: str, name: str) -> dict:
        from .inbox import InboxError
        try:
            r = self._inbox(key).preview(name)
        except InboxError as e:
            raise SourceError(str(e), e.status) from e
        r["url"] = f"/src-files/{key}/inbox/{r['name']}"
        r["copied"] = self._copied().get(f"{key}:inbox/{r['name']}", "")
        return r

    def inbox_copy(self, store, key: str, name: str) -> dict:
        """내 inbox 로 복사 → 내 inbox 에서 [기록으로 옮기기]·[일지에 붙이기]·[버리기] 를 할 수 있다.
        내 inbox 에 같은 내용의 같은 이름이 있으면 그대로 두고, 이름만 같으면 새 이름으로."""
        from .inbox import InboxError
        try:
            src = self._inbox(key).path(name)
        except InboxError as e:
            raise SourceError(str(e), e.status) from e
        data = src.read_bytes()
        mine = store.root / "inbox"
        mine.mkdir(parents=True, exist_ok=True)
        dest = mine / OS.nfc(src.name)
        same = dest.is_file() and dest.read_bytes() == data
        if not same:
            if dest.exists():
                dest = store._unique(mine, dest.name)
            dest.write_bytes(data)
        m = self._copied()
        m[f"{key}:inbox/{OS.nfc(src.name)}"] = dt.datetime.now().isoformat(timespec="minutes")
        self.dir.mkdir(parents=True, exist_ok=True)
        self._copied_file().write_text(json.dumps(m, ensure_ascii=False, indent=1), encoding="utf-8")
        return {"name": dest.name, "existed": same}

    # ---------- 내 노트로 복사 ----------
    def link_files(self, key: str, path: str, body: str) -> list[tuple[str, str]]:
        """문서가 가리키는 저장소 안 그림·첨부: [(md 안 링크 원문, 저장소 기준 경로)]"""
        base = path.rsplit("/", 1)[0] if "/" in path else ""
        out = []
        for _img, _t, raw, target, _m in M.iter_links(body):
            t = (target or "").split("#", 1)[0].strip()
            if not t or re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", t) or t.startswith("/"):
                continue
            parts = []
            for seg in (base.split("/") if base else []) + unquote(t).replace("\\", "/").split("/"):
                if seg in ("", "."):
                    continue
                if seg == "..":
                    if not parts:
                        parts = None
                        break
                    parts.pop()
                else:
                    parts.append(seg)
            if parts and parts[0] in FILE_DIRS:
                out.append((raw, "/".join(parts)))
        return out

    # 복사 기록: {"<key>:<path>": 내 문서 id} — 이 PC 의 records/.index/sources/copied.json
    def _copied_file(self) -> Path:
        return self.dir / "copied.json"

    def _copied(self) -> dict:
        try:
            return json.loads(self._copied_file().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def copied_id(self, store, key: str, path: str, src_id: str = "") -> str:
        """이 문서의 내 사본 id (없으면 ''). 복사 기록이 있고 그 문서가 아직 있거나,
        같은 id 의 내 문서가 이 저장소에서 복사한 것(copied_from)이면 사본으로 본다."""
        did = self._copied().get(f"{key}:{path}", "")
        if did:
            try:
                store.path_of(did)
                return did
            except Exception:  # noqa: BLE001 — 사본을 지웠으면 복사 안 한 것으로
                pass
        if src_id:
            cf = store.copied_from(src_id)
            if cf and cf == copy_label(self.get(key), path):
                return src_id
        return ""

    def mark_copied(self, store, items: list[dict], key: str) -> list[dict]:
        for d in items:
            d["copied_id"] = self.copied_id(store, key, d["path"], d["id"])
        return items

    def copy(self, store, key: str, path: str) -> dict:
        src = self.get(key)
        d = self.docs(key).get(path)
        if not d:
            raise SourceError("문서를 찾을 수 없습니다", 404)
        have = self.copied_id(store, key, path, d["id"])
        if have:
            raise SourceError(f"이미 내 노트로 복사했습니다|{have}", 409)
        tree = {p: s for p, s, _n in self._tree(key)}
        links = [(raw, rel) for raw, rel in self.link_files(key, path, d["body"]) if rel in tree]
        blobs = self._blobs(key, sorted({tree[rel] for _raw, rel in links}))
        files = [(raw, rel, blobs[tree[rel]]) for raw, rel in links if tree[rel] in blobs]
        doc = store.copy_in(d["text"], path, copy_label(src, path), files)
        m = self._copied()
        m[f"{key}:{path}"] = doc["id"]
        self.dir.mkdir(parents=True, exist_ok=True)
        self._copied_file().write_text(json.dumps(m, ensure_ascii=False, indent=1), encoding="utf-8")
        return doc
