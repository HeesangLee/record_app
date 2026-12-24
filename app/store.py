"""records 폴더 관리: md 읽기/쓰기, SQLite 인덱스(FTS5 trigram), 링크·백링크, _index.md."""
from __future__ import annotations

import datetime as dt
import hashlib
import html
import json
import os
import re
import shutil
import sqlite3
import threading
import time
from pathlib import Path

from . import mdfile as M
from . import nldate as NL
from . import notememo as NM
from . import osutil as OS
from .periodfilter import PeriodFilter, rename_tags

DOC_FOLDERS = ["notes", "ai_outputs"]
ALL_DIRS = ["notes", "ai_outputs", "inbox", "templates", "assets", "attachments", ".index"]
EXEC_EXT = {".app", ".command", ".sh", ".pkg", ".dmg", ".exe", ".bat", ".cmd", ".com", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".msi", ".scr", ".lnk", ".reg", ".hta", ".cpl"}

DEFAULT_TEMPLATES = {
    "빈문서.md": """---
id: {{id}}
title: {{title}}
type: 메모
created: {{created}}
updated: {{updated}}
tags: []
summary:
---

""",
    "이슈기록.md": """---
id: {{id}}
title: {{title}}
type: 이슈기록
created: {{created}}
updated: {{updated}}
tags: []
status: 진행
summary:
---

## 개요
- 발생일: {{today}}
- 관련:

## 내용


## 원인


## 조치
- {{today}}

## 결과·상태
""",
}

# 데일리 노트(일지): templates/일지.md 가 있으면 그것을, 없으면 이 기본 모양을 쓴다
DAILY_TEMPLATE = """---
id: {{id}}
title: {{title}}
type: 일지
created: {{created}}
updated: {{updated}}
tags: [일지]
summary:
---

## 메모


## 할 일


## 한 일

"""
DAILY_TAG = "일지"
WEEKLY_TAG = "주간정리"
MONTHLY_TAG = "월간정리"
PERIOD_TAG = "기간정리"
SUMMARY_TAGS = (WEEKLY_TAG, MONTHLY_TAG, PERIOD_TAG)  # 기간 정리 문서 (할 일·칸반·오늘 보기 등에서 뺀다)
SPECIAL_TAGS = (DAILY_TAG, *SUMMARY_TAGS)


def is_summary_doc(d: dict) -> bool:
    return d.get("type") in SUMMARY_TAGS or bool(set(SUMMARY_TAGS) & set(d.get("tags") or []))


def is_special_doc(d: dict) -> bool:
    """일지·기간 정리처럼 앱이 만드는 문서"""
    return d.get("type") in SPECIAL_TAGS or bool(set(SPECIAL_TAGS) & set(d.get("tags") or []))
WEEKDAYS_KO = "월화수목금토일"

# 새 records 폴더에 넣을 AI용 안내(CLAUDE.md)와 Claude Code 명령. 없는 파일만 복사 (사람이 고친 것은 덮어쓰지 않음)
RECORDS_DEFAULT_DIR = Path(__file__).resolve().parent / "records_default"


def _read_text(p: Path) -> str:
    data = p.read_bytes()
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = data.decode("cp949", errors="replace")
    return text.replace("\r\n", "\n")


def _write_text(p: Path, text: str) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    os.replace(tmp, p)


def _tags(v) -> list[str]:
    if v is None or v == "":
        return []
    if isinstance(v, str):
        return [t.strip() for t in v.split(",") if t.strip()]
    if isinstance(v, list):
        return [str(t).strip() for t in v if str(t).strip()]
    return [str(v)]


def _truthy(v) -> bool:
    if isinstance(v, bool):
        return v
    return str(v or "").strip().lower() in ("true", "yes", "1", "y", "on", "중요")


def _tag_norm(t: str) -> str:
    """태그 비교용: 소문자, 공백·_·- 제거."""
    return re.sub(r"[\s_\-]+", "", t).casefold()


def _longest_common_substring(a: str, b: str) -> str:
    best, end = 0, 0
    prev = [0] * (len(b) + 1)
    for i in range(1, len(a) + 1):
        cur = [0] * (len(b) + 1)
        for j in range(1, len(b) + 1):
            if a[i - 1] == b[j - 1]:
                cur[j] = prev[j - 1] + 1
                if cur[j] > best:
                    best, end = cur[j], i
        prev = cur
    return a[end - best:end]


def _insert_section(body: str, section: str, new: list[str], make_heading: bool = False) -> str:
    """본문의 `## section` 칸 끝(다음 제목 앞)에 줄들을 넣는다. 칸이 없으면 문서 끝에 (make_heading 이면 `## section` 제목도 만듦)."""
    bl = body.split("\n")
    head = next((i for i, ln in enumerate(bl) if re.match(rf"^#{{1,6}}\s+{section}\s*$", ln)), None)
    if head is None:
        while bl and not bl[-1].strip():
            bl.pop()
        bl += [""] + ([f"## {section}", ""] if make_heading else []) + new + [""]
    else:
        end = next((i for i in range(head + 1, len(bl)) if re.match(r"^#{1,6}\s", bl[i])), len(bl))
        at = end
        while at > head + 1 and not bl[at - 1].strip():
            at -= 1
        gap = [] if at > head + 1 else [""]  # 제목 바로 아래면 빈 줄 하나 띄운다
        bl[at:at] = gap + new + ([""] if end < len(bl) and at == end else [])
    return "\n".join(bl)


class StoreError(Exception):
    def __init__(self, msg: str, status: int = 400):
        super().__init__(msg)
        self.status = status


class Store:
    def __init__(self, root: str | Path):
        self.root = Path(root)
        self.lock = threading.RLock()
        self._last_sync = 0.0
        self._index_timer: threading.Timer | None = None
        self.db: sqlite3.Connection | None = None
        # 본 기록(views.db)에서 기간 안 문서별 횟수 {id: n} — 서버가 붙여 준다 (주간 정리의 '자주 본 문서')
        self.view_counts = None
        self.history = None  # 로컬 기록 (init 에서)

    # ---------- 초기화 ----------
    def init(self) -> dict:
        for d in ALL_DIRS:
            (self.root / d).mkdir(parents=True, exist_ok=True)
        # 앱 안내 파일(CLAUDE.md, .claude/commands)을 앱 기본 안내와 맞춘다 (없으면 넣고, 안 고친 파일은 새 안내로, 고친 파일은 합침)
        from .guides import Guides
        self.guides = Guides(self.root)
        try:
            self.guide_sync = self.guides.sync()
        except OSError as e:  # 안내 파일을 못 맞춰도 앱은 켜져야 한다
            self.guide_sync = {"updated": [], "merged": [], "conflicts": [], "error": str(e)}
        tdir = self.root / "templates"
        if not any(tdir.glob("*.md")):
            for name, text in DEFAULT_TEMPLATES.items():
                _write_text(tdir / name, text)
        self._open_db()
        from .history import History
        self.history = History(self.root)
        self.sync(force=True)
        try:
            self.history.prune_all({r["id"] for r in self.db.execute("SELECT id FROM docs")})
        except OSError:
            pass
        fixed = self.recover_links()
        self.write_index_md()
        return {"recovered_links": fixed}

    def _open_db(self):
        dbp = self.root / ".index" / "index.db"
        self.db = sqlite3.connect(dbp, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        cur = self.db.execute("PRAGMA user_version").fetchone()[0]
        if cur != 6:  # 4·5: 찾기 색인(fts)에 화면에 보이는 글자로 넣음 (M.search_text) · 6: 노트 메모
            self.db.executescript("""
                DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS doc_tags; DROP TABLE IF EXISTS links; DROP TABLE IF EXISTS fts;
                PRAGMA user_version = 6;
            """)
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS docs(
                id TEXT PRIMARY KEY, path TEXT UNIQUE, folder TEXT, title TEXT, type TEXT, status TEXT,
                created TEXT, updated TEXT, tags TEXT, summary TEXT, excerpt TEXT, body TEXT,
                mtime REAL, size INTEGER, important INTEGER DEFAULT 0, memos TEXT DEFAULT '');
            CREATE TABLE IF NOT EXISTS doc_tags(doc_id TEXT, tag TEXT);
            CREATE INDEX IF NOT EXISTS ix_tags ON doc_tags(tag);
            CREATE INDEX IF NOT EXISTS ix_tags_doc ON doc_tags(doc_id);
            CREATE TABLE IF NOT EXISTS links(src_id TEXT, target TEXT);
            CREATE INDEX IF NOT EXISTS ix_links_t ON links(target);
            CREATE INDEX IF NOT EXISTS ix_links_s ON links(src_id);
            CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(id UNINDEXED, title, body, memo, tokenize='trigram');
        """)
        self.db.commit()

    def close(self):
        if self._index_timer:
            self._index_timer.cancel()
            self._index_timer = None
            self.write_index_md()
        if self.db:
            self.db.close()
            self.db = None

    # ---------- 경로 ----------
    def rel(self, p: Path) -> str:
        """records 기준 경로. 맥은 압축 풀기·Finder 복사로 한글 이름이 풀어쓴 형태(NFD)로 남기도 하는데
        링크는 완성형(NFC)이라 서로 다른 파일로 보인다 → 완성형으로 통일한다.
        두 이름을 다른 파일로 보는 디스크(Windows)에서는 실제 이름을 그대로 둬야 열린다."""
        root = self.root.resolve()
        rel = p.resolve().relative_to(root).as_posix()
        n = OS.nfc(rel)
        if n != rel and (root / rel).exists():
            try:
                same = (root / n).samefile(root / rel)
            except OSError:
                same = False
            return n if same else rel
        return n

    @staticmethod
    def _file_key(rel: str) -> str:
        """파일이 쓰이는지 견줄 때의 이름: 대소문자·한글 풀어쓰기 차이를 무시"""
        return OS.nfc(rel).casefold()

    def abs(self, rel: str) -> Path:
        p = (self.root / rel).resolve()
        if not p.is_relative_to(self.root.resolve()):
            raise StoreError("records 폴더 밖 경로", 400)
        return p

    def _scan_files(self) -> dict[str, Path]:
        out = {}
        for folder in DOC_FOLDERS:
            base = self.root / folder
            if not base.exists():
                continue
            for p in base.rglob("*.md"):
                if p.is_file() and not p.name.startswith("."):
                    out[self.rel(p)] = p
        return out

    # ---------- 동기화 ----------
    def sync(self, force: bool = False) -> int:
        """md 폴더를 스캔해 바뀐 파일만 인덱스 갱신. 변경 건수 반환."""
        import time
        with self.lock:
            if not force and time.time() - self._last_sync < 1.5:
                return 0
            self._last_sync = time.time()
            files = self._scan_files()
            known = {r["path"]: (r["mtime"], r["size"], r["id"]) for r in self.db.execute("SELECT path, mtime, size, id FROM docs")}
            changed = 0
            for rel, (_, _, did) in list(known.items()):
                if rel not in files:
                    self._remove_index(did)
                    changed += 1
            for rel, p in sorted(files.items()):
                st = p.stat()
                k = known.get(rel)
                if k and abs(k[0] - st.st_mtime) < 1e-6 and k[1] == st.st_size:
                    continue
                # 색인에 있던 파일이 바뀜 = 앱 밖(AI·다른 편집기)에서 고침 → 바뀌기 전 판을 꼭 남긴다
                self._index_file(p, st, reason="external" if k else "edit")
                changed += 1
            self.db.commit()
            if changed and not force:
                self.schedule_index_md()
            return changed

    def _remove_index(self, did: str):
        self.db.execute("DELETE FROM docs WHERE id=?", (did,))
        self.db.execute("DELETE FROM doc_tags WHERE doc_id=?", (did,))
        self.db.execute("DELETE FROM links WHERE src_id=?", (did,))
        self.db.execute("DELETE FROM fts WHERE id=?", (did,))

    def _parse(self, p: Path, st=None) -> dict:
        st = st or p.stat()
        text = _read_text(p)
        meta, body = M.split_frontmatter(text)
        rel = self.rel(p)
        did = str(meta.get("id") or "").strip() or M.id_from_filename(p.name) or ("f-" + hashlib.md5(rel.encode()).hexdigest()[:10])
        title = str(meta.get("title") or "").strip()
        has_title = bool(title)
        if not title:
            stem = p.stem
            fid = M.id_from_filename(p.name)
            title = stem[len(fid) + 1:] if fid and stem.startswith(fid + "_") else stem
            title = title.replace("_", " ")
        created = str(meta.get("created") or M.fmt_time(dt.datetime.fromtimestamp(st.st_ctime)))
        updated = str(meta.get("updated") or M.fmt_time(dt.datetime.fromtimestamp(st.st_mtime)))
        return {
            "id": did, "path": rel, "folder": rel.split("/", 1)[0], "title": title, "has_title": has_title,
            "type": str(meta.get("type") or ""), "status": str(meta.get("status") or ""),
            "created": created, "updated": updated, "tags": _tags(meta.get("tags")),
            "summary": str(meta.get("summary") or "").strip(), "body": body, "meta": meta, "memos": meta.get(NM.KEY) or [],
            "important": _truthy(meta.get("important")),
            "mtime": st.st_mtime, "size": st.st_size,
        }

    def _index_file(self, p: Path, st=None, reason: str = "edit"):
        d = self._parse(p, st)
        # 같은 id가 다른 경로에 이미 있으면 (복사된 파일 등) 이 파일은 경로 기반 id 사용
        row = self.db.execute("SELECT path FROM docs WHERE id=?", (d["id"],)).fetchone()
        if row and row["path"] != d["path"] and (self.root / row["path"]).exists():
            d["id"] = "f-" + hashlib.md5(d["path"].encode()).hexdigest()[:10]
        old = self.db.execute("SELECT id FROM docs WHERE path=?", (d["path"],)).fetchone()
        if old:
            self._remove_index(old["id"])
        self._remove_index(d["id"])
        self.db.execute(
            "INSERT INTO docs(id,path,folder,title,type,status,created,updated,tags,summary,excerpt,body,mtime,size,important,memos) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (d["id"], d["path"], d["folder"], d["title"], d["type"], d["status"], d["created"], d["updated"],
             json.dumps(d["tags"], ensure_ascii=False), d["summary"], M.first_sentence(d["body"]), d["body"], d["mtime"], d["size"],
             1 if d["important"] else 0, json.dumps(d["memos"], ensure_ascii=False) if d["memos"] else ""))
        self.db.executemany("INSERT INTO doc_tags(doc_id, tag) VALUES(?,?)", [(d["id"], t) for t in d["tags"]])
        self.db.execute("INSERT INTO fts(id, title, body, memo) VALUES(?,?,?,?)",
                        (d["id"], d["title"], M.search_text(d["body"]), NM.plain(d["memos"])))
        base = p.parent
        targets = set()
        for is_img, _t, raw, path, _m in M.iter_links(d["body"]):
            if is_img or not M.is_local_md(raw):
                continue
            try:
                targets.add(self.rel((base / path)))
            except ValueError:
                continue
        self.db.executemany("INSERT INTO links(src_id, target) VALUES(?,?)", [(d["id"], t) for t in targets])
        if self.history:
            try:
                self.history.observe(d["id"], _read_text(p), reason)
            except OSError:
                pass  # 로컬 기록을 못 남겨도 저장은 된다
        return d

    # ---------- 조회 ----------
    def _row(self, r) -> dict:
        return {
            "id": r["id"], "path": r["path"], "folder": r["folder"], "title": r["title"], "type": r["type"],
            "status": r["status"], "created": r["created"], "updated": r["updated"],
            "tags": json.loads(r["tags"] or "[]"), "summary": r["summary"], "excerpt": r["excerpt"],
            "important": bool(r["important"]),
        }

    def path_of(self, did: str) -> Path:
        with self.lock:
            r = self.db.execute("SELECT path FROM docs WHERE id=?", (did,)).fetchone()
            if not r:
                raise StoreError("문서를 찾을 수 없습니다", 404)
            return self.root / r["path"]

    def list_docs(self, q: str = "", tags: list[str] | None = None, tag_mode: str = "and",
                  types: list[str] | None = None, folder: str = "all", date_from: str = "",
                  date_to: str = "", sort: str = "updated", limit: int = 1000,
                  statuses: list[str] | None = None, important: bool = False) -> dict:
        self.sync()
        with self.lock:
            where, args = [], []
            if important:
                where.append("important=1")
            if statuses:  # "" = 상태 없음
                where.append(f"status IN ({','.join('?' * len(statuses))})")
                args += statuses
            if folder in DOC_FOLDERS:
                where.append("folder=?")
                args.append(folder)
            if types:
                where.append(f"type IN ({','.join('?' * len(types))})")
                args += types
            if tags:
                ph = ",".join("?" * len(tags))
                if tag_mode == "or":
                    where.append(f"id IN (SELECT doc_id FROM doc_tags WHERE tag IN ({ph}))")
                    args += tags
                else:
                    where.append(f"id IN (SELECT doc_id FROM doc_tags WHERE tag IN ({ph}) GROUP BY doc_id HAVING COUNT(DISTINCT tag)={len(set(tags))})")
                    args += tags
            date_col = "created" if sort == "created" else "updated"
            if date_from:
                where.append(f"substr({date_col},1,10) >= ?")
                args.append(date_from[:10])
            if date_to:
                where.append(f"substr({date_col},1,10) <= ?")
                args.append(date_to[:10])
            terms = [t for t in (q or "").split() if t]
            for t in terms:  # @이름 은 본문에서만 (사람 목록의 문서 수와 맞게), 나머지는 노트 메모에서도
                memo = not t.startswith("@")
                if len(t) >= 3:
                    where.append("id IN (SELECT id FROM fts WHERE fts MATCH ?)")
                    args.append(("" if memo else "{title body} : ") + '"' + t.replace('"', '""') + '"')
                else:
                    esc = t.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
                    cols = ["body", "memo"] if memo else ["body"]
                    where.append("(title LIKE ? ESCAPE '\\' OR id IN (SELECT id FROM fts WHERE "
                                 + " OR ".join(f"{c} LIKE ? ESCAPE '\\'" for c in cols) + "))")
                    args += [f"%{esc}%"] * (1 + len(cols))
            # status: 진행 → 예정 → 완료 → 그 밖 → 없음, 같은 상태 안에서는 수정일 최신순
            status_order = ("CASE status WHEN '진행' THEN 0 WHEN '예정' THEN 1 WHEN '완료' THEN 2 "
                            "WHEN '' THEN 4 ELSE 3 END, updated DESC")
            order = {"created": "created DESC", "title": "title COLLATE NOCASE ASC",
                     "status": status_order}.get(sort, "updated DESC")
            sql = f"SELECT * FROM docs {'WHERE ' + ' AND '.join(where) if where else ''} ORDER BY {order} LIMIT ?"
            rows = self.db.execute(sql, args + [limit]).fetchall()
            items = []
            for r in rows:
                it = self._row(r)
                # 목록의 할 일 진척률(☑ 3/7): 이 문서의 체크박스 수 (글 없는 빈 체크박스는 뺌)
                if "[" in (r["body"] or ""):
                    tasks = [t for t in M.iter_tasks(r["body"]) if t["plain"]]
                    it["todo_total"] = len(tasks)
                    it["todo_open"] = sum(1 for t in tasks if not t["checked"])
                if terms:
                    it["title_html"] = highlight(r["title"], terms)
                    text = M.search_text(r["body"])
                    it["snippet_html"] = snippet(text, terms)
                    # 제목·본문에 없는 낱말이 노트 메모에 있으면 그 자리도 보여 준다
                    hay = (r["title"] + "\n" + text).lower()
                    rest = [t for t in terms if t.lower() not in hay and not t.startswith("@")]
                    if rest and r["memos"]:
                        memos = json.loads(r["memos"])
                        for done in (False, True):
                            hit = snippet(NM.plain(memos, done), rest)
                            if hit:
                                it["memo_html"], it["memo_done"] = hit, done
                                break
                items.append(it)
            return {"items": items, "count": len(items)}

    def get_doc(self, did: str) -> dict:
        self.sync()
        with self.lock:
            p = self.path_of(did)
            if not p.exists():
                self.sync(force=True)
                p = self.path_of(did)
            d = self._parse(p)
            d.pop("meta")
            d["id"] = did
            d["backlinks"] = self.backlinks(did)
            return d

    def backlinks(self, did: str) -> list[dict]:
        with self.lock:
            r = self.db.execute("SELECT path FROM docs WHERE id=?", (did,)).fetchone()
            if not r:
                return []
            rows = self.db.execute(
                "SELECT DISTINCT d.id, d.title, d.path FROM links l JOIN docs d ON d.id=l.src_id WHERE l.target=? AND d.id<>? ORDER BY d.updated DESC",
                (r["path"], did)).fetchall()
            return [dict(x) for x in rows]

    def tags(self) -> list[dict]:
        with self.lock:
            self.sync()
            # last: 그 태그가 붙은 문서 중 가장 최근 수정일 (태그 목록 '최근 쓴 순')
            rows = self.db.execute(
                "SELECT t.tag, COUNT(*) n, MAX(d.updated) last FROM doc_tags t LEFT JOIN docs d ON d.id=t.doc_id "
                "GROUP BY t.tag ORDER BY n DESC, t.tag").fetchall()
            return [{"tag": r["tag"], "count": r["n"], "last": r["last"] or ""} for r in rows]

    # ---------- 참조한 노트까지 태그 넣기 ----------
    def ref_tree(self, did: str, max_docs: int = 200) -> dict:
        """이 문서에서 참조(문서 링크)를 따라 닿는 문서들. depth = 몇 단계 만에 닿는지(0 = 이 문서), 가까운 것부터 본문 순서대로.
        서로 참조해도 한 번만 나온다. 일지·기간 정리(special)는 나오지만 그 안의 참조는 따라가지 않는다(그날그날 온갖 문서로 번진다).
        이 문서가 일지·기간 정리면 이 문서의 참조는 따라간다. from = 이 문서를 참조한 (한 단계 앞) 문서 제목들."""
        with self.lock:
            self.sync(force=True)
            by_path = {r["path"]: r["id"] for r in self.db.execute("SELECT id, path FROM docs")}

            def row(i: str) -> dict:
                r = self.db.execute("SELECT id, title, path, folder, type, status, tags, body FROM docs WHERE id=?", (i,)).fetchone()
                if not r:
                    raise StoreError("문서를 찾을 수 없습니다", 404)
                d = dict(r) | {"tags": json.loads(r["tags"] or "[]")}
                return d | {"special": is_special_doc(d), "ai": d["folder"] == "ai_outputs"}

            items = {did: row(did) | {"depth": 0, "from": []}}
            level, depth, truncated = [did], 0, False
            while level:
                depth += 1
                nxt = []
                for src in level:
                    s = items[src]
                    if s["special"] and src != did:
                        continue
                    base = (self.root / s["path"]).parent
                    for is_img, _t, raw, path, _m in M.iter_links(s["body"]):
                        if is_img or not M.is_local_md(raw):
                            continue
                        try:
                            i = by_path.get(self.rel(base / path))
                        except (ValueError, OSError):
                            continue
                        if not i or i == src:
                            continue
                        if i not in items:
                            if len(items) > max_docs:
                                truncated = True
                                continue
                            items[i] = row(i) | {"depth": depth, "from": []}
                            nxt.append(i)
                        if items[i]["depth"] == depth and s["title"] not in items[i]["from"]:
                            items[i]["from"].append(s["title"])
                level = nxt
            keys = ("id", "title", "path", "status", "tags", "special", "ai", "depth", "from")
            return {"items": [{k: d[k] for k in keys} for d in items.values()], "truncated": truncated, "max": max_docs}

    def change_tags(self, changes: list[dict]) -> dict:
        """여러 문서의 태그 넣기·빼기: [{id, add, remove}]. 태그만 바꾸므로 updated·파일명·본문은 그대로 둔다
        (오래된 문서가 최근 목록·기간 정리에 '고침'으로 섞이지 않게). done 의 added·removed 는 실제로 바뀐 것만 → 되돌리기에 쓴다."""
        def clean(v) -> list[str]:
            return list(dict.fromkeys(t for t in (str(x).replace(",", " ").strip().lstrip("#").strip() for x in v or []) if t))
        done, failed = [], []
        with self.lock:
            self.sync(force=True)
            for c in changes:
                did, add, remove = c["id"], clean(c.get("add")), set(clean(c.get("remove")))
                try:
                    p = self.path_of(did)
                    if not p.exists():
                        raise StoreError("파일이 없습니다 (외부에서 삭제됨?)", 404)
                    meta, body = M.split_frontmatter(_read_text(p))
                    old = _tags(meta.get("tags"))
                    added = [t for t in add if t not in old]
                    removed = [t for t in old if t in remove]
                    if added or removed:
                        r = self.db.execute("SELECT created, updated FROM docs WHERE id=?", (did,)).fetchone()
                        for k in ("created", "updated"):  # 머리말에 날짜가 없으면 파일 시각을 쓰므로, 고치기 전 값을 적어 둔다
                            if not meta.get(k):
                                meta[k] = r[k]
                        meta["tags"] = [t for t in old if t not in remove] + added
                        _write_text(p, M.compose(meta, body, list(meta.keys())))
                        self._index_file(p)
                    done.append({"id": did, "added": added, "removed": removed})
                except Exception as e:  # noqa: BLE001 - 한 문서가 안 돼도 나머지는 계속
                    failed.append({"id": did, "error": getattr(e, "msg", None) or str(e)})
            self.db.commit()
            self.schedule_index_md()
        return {"done": done, "failed": failed}

    # ---------- 태그 병합 ----------
    def tag_merge_suggestions(self, min_len: int = 3) -> list[dict]:
        """병합 후보 묶음.
        - 대소문자·띄어쓰기·_ - 만 다른 태그 (예: Proja / ProjA / pro-ja)
        - 대소문자 무시하고 min_len 글자 이상 연속으로 같은 부분이 있는 태그 (예: 송풍기 / 송풍기점검)
        묶음마다 tags(사용 횟수 많은 순), 추천 이름(target), 이유를 돌려준다."""
        min_len = max(2, int(min_len))
        counts = {t["tag"]: t["count"] for t in self.tags()}
        names = list(counts)
        norm = {t: _tag_norm(t) for t in names}
        parent = {t: t for t in names}

        def find(x):
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        def union(a, b):
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[rb] = ra

        common: dict[tuple[str, str], str] = {}
        for i, a in enumerate(names):
            for b in names[i + 1:]:
                if norm[a] == norm[b]:
                    union(a, b)
                    continue
                sub = _longest_common_substring(norm[a], norm[b])
                if len(sub) >= min_len:
                    union(a, b)
                    common[(a, b)] = sub
        groups: dict[str, list[str]] = {}
        for t in names:
            groups.setdefault(find(t), []).append(t)
        out = []
        for members in groups.values():
            if len(members) < 2:
                continue
            members.sort(key=lambda t: (-counts[t], t))
            same_norm = len({norm[t] for t in members}) == 1
            subs = sorted({s for (a, b), s in common.items() if a in members and b in members}, key=len, reverse=True)
            out.append({
                "tags": [{"tag": t, "count": counts[t]} for t in members],
                "target": members[0],
                "kind": "case" if same_norm else "similar",
                "reason": "대소문자·띄어쓰기만 다름" if same_norm else f"같은 부분: {', '.join(subs[:3])}",
            })
        out.sort(key=lambda g: (g["kind"] != "case", -sum(t["count"] for t in g["tags"])))
        return out

    def set_important(self, did: str, value: bool) -> dict:
        """중요 표시(★) 켜기·끄기. frontmatter important 만 바꾸고 updated·본문·파일명은 그대로 둔다."""
        with self.lock:
            self.sync(force=True)
            p = self.path_of(did)
            meta, body = M.split_frontmatter(_read_text(p))
            order = list(meta.keys())
            if value:
                meta["important"] = True
                if "important" not in order:
                    order.append("important")
            else:
                meta.pop("important", None)
                order = [k for k in order if k != "important"]
            if not meta.get("id") and M.id_from_filename(p.name):
                meta["id"] = M.id_from_filename(p.name)
                order = ["id"] + [k for k in order if k != "id"]
            _write_text(p, M.compose(meta, body, order))
            self._index_file(p)
            self.db.commit()
            self.schedule_index_md()
            st = p.stat()
            return {"id": did, "important": bool(value), "mtime": st.st_mtime}

    def merge_tags(self, sources: list[str], target: str) -> dict:
        """sources 태그를 모두 target 으로 바꿔 문서 frontmatter에 반영 (notes·ai_outputs 전체).
        태그만 바꾸므로 updated·파일명·본문은 그대로 둔다."""
        target = (target or "").strip().lstrip("#").replace(",", " ").strip()
        src = {s for s in (sources or []) if s and s != target}
        if not target:
            raise StoreError("병합할 태그 이름을 입력하세요")
        if not src:
            raise StoreError("병합할 태그를 두 개 이상 고르세요")
        with self.lock:
            self.sync(force=True)
            ph = ",".join("?" * len(src))
            ids = [r["doc_id"] for r in self.db.execute(f"SELECT DISTINCT doc_id FROM doc_tags WHERE tag IN ({ph})", list(src))]
            changed = []
            for did in ids:
                p = self.path_of(did)
                if not p.exists():
                    continue
                meta, body = M.split_frontmatter(_read_text(p))
                old = _tags(meta.get("tags"))
                new = []
                for t in old:
                    t2 = target if t in src else t
                    if t2 not in new:
                        new.append(t2)
                if new == old:
                    continue
                meta["tags"] = new
                _write_text(p, M.compose(meta, body, list(meta.keys())))
                self._index_file(p)
                changed.append(self.rel(p))
            # 기간 정리에 적힌 포함·제외 태그도 새 이름으로 (안 바꾸면 다시 만들 때 빠져야 할 문서가 섞인다)
            for d in [x for x in self.list_docs(folder="notes", limit=100000)["items"] if is_summary_doc(x)]:
                p = self.root / d["path"]
                meta, body = M.split_frontmatter(_read_text(p))
                new = {k: rename_tags(meta[k], src, target) for k in ("period_include", "period_exclude") if meta.get(k)}
                if meta.get("period_tag") in src:
                    new["period_tag"] = target
                if any(meta[k] != v for k, v in new.items()):
                    _write_text(p, M.compose(meta | new, body, list(meta.keys())))
                    self._index_file(p)
                    changed.append(self.rel(p))
            self.db.commit()
            self.schedule_index_md()
            return {"target": target, "merged": sorted(src), "changed": changed}

    def statuses(self) -> list[dict]:
        """상태별 문서 수. 진행·예정·완료는 0건이어도 항상, 그 밖 값은 있을 때만, 마지막에 없음("")."""
        with self.lock:
            self.sync()
            rows = self.db.execute("SELECT status, COUNT(*) n FROM docs GROUP BY status").fetchall()
            counts = {r["status"]: r["n"] for r in rows}
            names = ["진행", "예정", "완료"] + sorted(k for k in counts if k and k not in ("진행", "예정", "완료")) + [""]
            return [{"status": s, "count": counts.get(s, 0)} for s in names]

    def types(self) -> list[dict]:
        with self.lock:
            self.sync()
            rows = self.db.execute("SELECT type, COUNT(*) n FROM docs WHERE type<>'' GROUP BY type ORDER BY n DESC, type").fetchall()
            names = {r["type"]: r["n"] for r in rows}
            for t in self.templates():
                if t["type"]:
                    names.setdefault(t["type"], 0)
            return [{"type": k, "count": v} for k, v in names.items()]

    def folder_counts(self) -> dict:
        with self.lock:
            rows = self.db.execute("SELECT folder, COUNT(*) n FROM docs GROUP BY folder").fetchall()
            out = {f: 0 for f in DOC_FOLDERS}
            out.update({r["folder"]: r["n"] for r in rows})
            out["all"] = sum(out[f] for f in DOC_FOLDERS)
            out["important"] = self.db.execute("SELECT COUNT(*) FROM docs WHERE important=1").fetchone()[0]
            today = M.now().strftime("%Y-%m-%d")
            todo = overdue = 0
            for r in self.db.execute("SELECT body FROM docs WHERE folder='notes' AND body LIKE '%[ ]%'"):
                for t in M.iter_tasks(r["body"]):
                    if not t["checked"]:
                        todo += 1
                        overdue += bool(t["due"]) and t["due"] < today
            out["todo"], out["todo_overdue"] = todo, overdue
            out["memos"] = sum(not x["done"] for r in self.db.execute("SELECT memos FROM docs WHERE memos<>''") for x in json.loads(r["memos"]))
            inbox = self.root / "inbox"
            out["inbox"] = sum(1 for p in inbox.iterdir() if p.is_file() and not p.name.startswith(".")) if inbox.is_dir() else 0
            return out

    # ---------- 할 일 모아보기 ----------
    def todos(self, q: str = "", done: bool = False, **filters) -> dict:
        """notes/ 문서의 체크 안 된 체크박스를 문서별로 모은다. 문서 조건(태그·상태·기간·정렬)은 목록과 같고,
        검색어는 할 일 글자(또는 문서 제목)에 모두 들어 있는 것만 남긴다. ai_outputs 는 notes 를 옮겨 적은 것이라 뺀다.
        done 이면 반대로 체크한 할 일(한 일)을 모은다. 이때 기간은 문서 수정일이 아니라 완료일(✅)로 거르고,
        기간을 정하면 완료일이 없는 예전 할 일은 뺀다."""
        filters["folder"] = "notes"
        dfrom = dto = ""
        if done:
            dfrom, dto = (filters.pop("date_from", "") or "")[:10], (filters.pop("date_to", "") or "")[:10]
        docs = self.list_docs(limit=100000, **filters)["items"]
        terms = [t.lower() for t in (q or "").split() if t]
        with self.lock:
            bodies = {}
            ids = [d["id"] for d in docs]
            for i in range(0, len(ids), 500):
                chunk = ids[i:i + 500]
                for r in self.db.execute(f"SELECT id, body FROM docs WHERE id IN ({','.join('?' * len(chunk))})", chunk):
                    bodies[r["id"]] = r["body"]
        groups, total = [], 0
        for d in docs:
            items = []
            for t in M.iter_tasks(bodies.get(d["id"], "")):
                if t["checked"] != done or not t["plain"]:
                    continue
                if done and (dfrom or dto) and not (t["done"] and (not dfrom or t["done"] >= dfrom) and (not dto or t["done"] <= dto)):
                    continue
                hay = (t["plain"] + " " + t["section"] + " " + d["title"]).lower()
                if terms and not all(x in hay for x in terms):
                    continue
                items.append(t)
            if items:
                groups.append(d | {"todos": items})
                total += len(items)
        return {"groups": groups, "count": total}

    # ---------- 결정·질문 모아보기 ----------
    def callouts(self, q: str = "", kinds: list[str] | None = None, **filters) -> dict:
        """notes/ 문서의 결정·질문 상자(`> [!decision]`·`[!question]`·`[!answered]`)를 모은다.
        문서 조건(태그·상태·기간)은 목록과 같고, 검색어는 상자 글자·제목·문서 제목에 모두 든 것만.
        날짜는 상자 제목 앞의 YYYY-MM-DD, 없으면 일지 날짜, 그것도 없으면 문서 만든 날."""
        filters["folder"] = "notes"
        want = set(kinds or M.DECISION_KINDS)
        docs = self.list_docs(limit=100000, **filters)["items"]
        terms = [t.lower() for t in (q or "").split() if t]
        with self.lock:
            bodies = {}
            ids = [d["id"] for d in docs]
            for i in range(0, len(ids), 500):
                chunk = ids[i:i + 500]
                for r in self.db.execute(f"SELECT id, body FROM docs WHERE id IN ({','.join('?' * len(chunk))})", chunk):
                    bodies[r["id"]] = r["body"]
        items = []
        for d in docs:
            body = bodies.get(d["id"], "")
            if "[!" not in body:
                continue
            for c in M.iter_callouts(body):
                if c["kind"] not in want:
                    continue
                hay = (c["title"] + " " + c["text"] + " " + d["title"]).lower()
                if terms and not all(x in hay for x in terms):
                    continue
                m = re.match(r"^(\d{4}-\d{2}-\d{2})\s*(.*)$", c["title"])
                date = m.group(1) if m else (str(d.get("daily") or "")[:10] or (d.get("created") or "")[:10])
                items.append({"id": d["id"], "doc_title": d["title"], "tags": d.get("tags", []), "status": d.get("status", ""),
                              "kind": c["kind"], "title": m.group(2) if m else c["title"], "text": c["text"],
                              "line": c["line"], "section": c["section"], "date": date})
        items.sort(key=lambda x: (x["date"], x["id"], x["line"]), reverse=True)
        counts = {k: sum(1 for x in items if x["kind"] == k) for k in M.DECISION_KINDS}
        return {"items": items, "counts": counts}

    # ---------- 노트 메모 모아보기 ----------
    def note_memos(self, q: str = "", done: bool = False, **filters) -> dict:
        """모든 문서의 해결 안 된(done 이면 해결한) 노트 메모를 문서별로. 문서 조건(태그·상태·기간)은 목록과 같고,
        검색어는 메모·답글·고른 문장·문서 제목에 모두 든 것만. 최근에 쓴(답글 포함) 메모가 있는 문서부터."""
        docs = self.list_docs(limit=100000, **filters)["items"]
        terms = [t.lower() for t in (q or "").split() if t]
        with self.lock:
            rows = {r["id"]: r for r in self.db.execute("SELECT id, memos, body FROM docs WHERE memos<>''")}
        groups, total = [], 0
        for d in docs:
            if d["id"] not in rows:
                continue
            anchors = set(" ".join(re.findall(r'data-memo="([^"]*)"', rows[d["id"]]["body"])).split())
            items = []
            for x in json.loads(rows[d["id"]]["memos"]):
                hay = " ".join([NM.plain([x]), x["quote"], d["title"]]).lower()
                if bool(x["done"]) == done and all(t in hay for t in terms):
                    items.append(x | {"lost": x["id"][0] == "m" and x["id"] not in anchors,
                                      "last": max([x["done"] if done else "", x["at"], *(r["at"] for r in x["replies"])])})
            if items:
                items.sort(key=lambda x: x["last"], reverse=True)
                groups.append({k: d[k] for k in ("id", "title", "folder", "status", "tags")} | {"memos": items})
                total += len(items)
        groups.sort(key=lambda g: g["memos"][0]["last"], reverse=True)
        return {"groups": groups, "count": total}

    def _rewrite(self, p: Path, fn) -> float:
        """문서 하나를 읽어 fn(meta, body) → 새 본문 으로 고쳐 쓴다 (updated 갱신, 파일명은 그대로)"""
        meta, body = M.split_frontmatter(_read_text(p))
        order = [k for k in meta if k != NM.KEY]
        body = fn(meta, body)
        if not meta.get("id") and M.id_from_filename(p.name):
            meta["id"] = M.id_from_filename(p.name)
            order = ["id"] + [k for k in order if k != "id"]
        meta["updated"] = M.fmt_time(M.now())
        if "updated" not in order:
            order.append("updated")
        _write_text(p, M.compose(meta, body, order))
        self._index_file(p)
        self.db.commit()
        self.schedule_index_md()
        return p.stat().st_mtime

    @staticmethod
    def _find_memo(meta: dict, mid: str) -> dict:
        memo = next((x for x in meta.get(NM.KEY) or [] if x["id"] == mid), None)
        if memo is None:
            raise StoreError("메모를 찾지 못했습니다. 그 사이 지워졌거나 바뀌었습니다", 409)
        return memo

    def set_memo_done(self, did: str, mid: str, done: bool) -> dict:
        def fn(meta, body):
            self._find_memo(meta, mid)["done"] = M.now().strftime("%Y-%m-%d %H:%M") if done else ""
            return body
        with self.lock:
            self.sync(force=True)
            return {"id": did, "memo": mid, "done": done, "mtime": self._rewrite(self.path_of(did), fn)}

    def memo_to_todo(self, did: str, mid: str) -> dict:
        """메모를 할 일로 바꾼다: 그 노트의 `## 할 일` 칸(없으면 문서 끝에 만듦)에 체크박스로 넣고 메모는 해결로 접는다.
        AI 결과물의 할 일은 모아보기에 안 나오므로 오늘 일지에 문서 링크와 함께 넣는다. 돌려준 값으로 undo_memo_todo."""
        with self.lock:
            self.sync(force=True)
            src = self.path_of(did)
            meta, _ = M.split_frontmatter(_read_text(src))
            memo = self._find_memo(meta, mid)
            if memo["done"]:
                raise StoreError("이미 해결한 메모입니다", 409)
            text = re.sub(r"\s+", " ", memo["text"] or memo["replies"][0]["text"]).strip()
            text = re.sub(r"^(?:[-*+]\s+)?\[[ xX]?\]\s*", "", text) or text
            task, due, _phrase = NL.parse_due(text, M.now().date())
            home = src.parent.name == "notes"
            dst = src if home else self.root / self.daily(create=True)["path"]
            if not home:
                title = re.sub(r"([\[\]\\])", r"\\\1", str(meta.get("title") or src.stem))
                task += f" — [{title}]({M.rel_link(dst.parent, src)})"
            line = f"- [ ] {task}" + (f" \U0001F4C5 {due}" if due else "")
            made = False

            def put(m, body):
                nonlocal made
                made = re.search(r"(?m)^#{1,6}\s+할 일\s*$", body) is None
                if home:
                    self._find_memo(m, mid)["done"] = M.now().strftime("%Y-%m-%d %H:%M")
                return _insert_section(body, "할 일", [line], make_heading=True)
            self._rewrite(dst, put)
            if not home:  # 할 일을 먼저 넣는다: 중간에 멈춰도 메모가 사라지지 않게
                self.set_memo_done(did, mid, True)
            dmeta, body = M.split_frontmatter(_read_text(dst))
            lines = body.split("\n")
            return {"id": did, "memo": mid, "todo_id": str(dmeta.get("id") or did), "todo_title": str(dmeta.get("title") or dst.stem),
                    "daily": not home, "text": line[6:], "due": due, "made_heading": made,
                    "line": next((i for i in range(len(lines) - 1, -1, -1) if lines[i] == line), -1)}

    def undo_memo_todo(self, did: str, mid: str, todo_id: str, line: int, text: str, made_heading: bool = False) -> dict:
        """memo_to_todo 되돌리기: 넣은 줄을 빼고 메모를 다시 연다. 그 사이 줄이 바뀌었으면 아무것도 바꾸지 않는다"""
        with self.lock:
            self.sync(force=True)
            same = todo_id == did

            def take(meta, body):
                lines = body.split("\n")
                want = f"- [ ] {text}"
                at = line if 0 <= line < len(lines) and lines[line] == want else -1
                if at < 0:
                    hits = [i for i, ln in enumerate(lines) if ln == want]
                    if len(hits) != 1:
                        raise StoreError("그 사이 할 일이 바뀌어 되돌리지 못했습니다", 409)
                    at = hits[0]
                if same:
                    self._find_memo(meta, mid)["done"] = ""
                del lines[at]
                if made_heading and not "".join(lines[at:]).strip():  # 우리가 만든 빈 제목도 함께
                    k = at
                    while k and not lines[k - 1].strip():
                        k -= 1
                    if k and re.match(r"^## 할 일\s*$", lines[k - 1]):
                        del lines[k - 1:]
                        while lines and not lines[-1].strip():
                            lines.pop()
                        lines.append("")
                return "\n".join(lines)
            if not same:
                self._find_memo(M.split_frontmatter(_read_text(self.path_of(did)))[0], mid)
            self._rewrite(self.path_of(todo_id), take)
            if not same:
                self.set_memo_done(did, mid, False)
            return {"id": did, "memo": mid}

    # ---------- 사람 언급 (@이름) ----------
    def people(self) -> list[dict]:
        """notes/ 문서에 `@이름`으로 나온 사람과 그 문서 수 (많은 순)."""
        self.sync()
        with self.lock:
            rows = self.db.execute("SELECT id, body, updated FROM docs WHERE folder='notes' AND body LIKE '%@%'").fetchall()
        count: dict[str, int] = {}
        last: dict[str, str] = {}  # 그 사람이 나온 문서 중 가장 최근 수정일
        for r in rows:
            for n in M.mentions(r["body"]):
                count[n] = count.get(n, 0) + 1
                last[n] = max(last.get(n, ""), r["updated"] or "")
        return [{"name": k, "count": v, "last": last[k]} for k, v in sorted(count.items(), key=lambda x: (-x[1], x[0]))]

    def person_hub(self, name: str, mention_days: int = 90, done_days: int = 30) -> dict:
        """사람 하나(@이름): 언급한 문서(상태별), 그 사람이 들어간 남은 할 일·최근 끝낸 할 일, 언급한 줄(최근 문서 순),
        함께 나온 사람·태그. 태그 허브와 같은 모양으로 돌려준다."""
        name = (name or "").strip().lstrip("@")
        if not name:
            raise StoreError("이름이 비어 있습니다")
        notes = self.list_docs(folder="notes", limit=100000, sort="updated")["items"]
        with self.lock:
            bodies = {r["id"]: r["body"] for r in self.db.execute("SELECT id, body FROM docs WHERE folder='notes'")}
        today = M.now().date()
        done_from = (today - dt.timedelta(days=done_days)).isoformat()
        mention_from = (today - dt.timedelta(days=mention_days)).isoformat()
        docs, todos, done, mentions, related = [], [], [], [], {}
        for d in notes:
            body = bodies.get(d["id"], "")
            if "@" not in body:
                continue
            hit_lines = [(i, ln, names) for i, ln, names in M.iter_mention_lines(body) if name in names]
            if not hit_lines:
                continue
            hit_nos = {i for i, _, _ in hit_lines}
            tasks = [t for t in M.iter_tasks(body) if t["plain"]]
            open_ = [t for t in tasks if not t["checked"]]
            dues = sorted(t["due"] for t in open_ if t["due"])
            docs.append(d | {"todo_total": len(tasks), "todo_open": len(open_), "next_due": dues[0] if dues else ""})
            head = {"id": d["id"], "title": d["title"], "important": d["important"], "status": d["status"]}
            for t in tasks:
                if t["line"] not in hit_nos:
                    continue  # 이 사람이 들어간 할 일만
                if not t["checked"]:
                    todos.append(head | {k: t[k] for k in ("line", "text", "plain", "due", "section", "priority", "repeat", "wait")})
                elif t["done"] >= done_from:
                    done.append(head | {k: t[k] for k in ("line", "text", "plain", "done")})
            task_lines = {t["line"] for t in tasks}
            if d["updated"][:10] >= mention_from:
                lines = [re.sub(r"^\s*(?:[-*+]|\d+[.)])\s+", "", ln).strip() for i, ln, _ in hit_lines if i not in task_lines]
                lines = [x for x in lines if x]
                if lines:
                    date = d["updated"][:10]
                    if d["type"] == DAILY_TAG or DAILY_TAG in d["tags"]:
                        meta, _ = M.split_frontmatter(_read_text(self.root / d["path"]))
                        date = str(meta.get("daily") or date)
                    mentions.append({"id": d["id"], "title": d["title"], "date": date, "lines": lines[:20]})
            for n in M.mentions(body):  # 같은 문서에 함께 나온 사람
                if n != name:
                    related["@" + n] = related.get("@" + n, 0) + 1
            for tg in d["tags"]:
                if tg not in SPECIAL_TAGS:
                    related[tg] = related.get(tg, 0) + 1
        mentions.sort(key=lambda x: x["date"], reverse=True)
        todos.sort(key=lambda t: (t["due"] or "9999", -t["priority"], not t["important"]))
        done.sort(key=lambda t: t["done"], reverse=True)
        counts = {s: sum(1 for d in docs if (d["status"] or "") == s) for s in ("진행", "예정", "완료", "")}
        return {"name": name, "docs": docs, "todos": todos, "done": done, "mentions": mentions[:30],
                "related": sorted(({"tag": k, "count": v} for k, v in related.items()), key=lambda x: (-x["count"], x["tag"])),
                "counts": counts, "overdue": sum(1 for t in todos if t["due"] and t["due"] < today.isoformat())}

    # ---------- 태그 허브 ----------
    def tag_hub(self, tag: str, mention_days: int = 90, done_days: int = 30) -> dict:
        """태그(프로젝트·거래처) 하나에 대한 모든 것: 문서(상태별, 할 일 수·가까운 마감), 남은 할 일, 최근 끝낸 할 일,
        일지 언급(그 태그 이름이 나온 일지 줄), 함께 쓰인 태그."""
        tag = (tag or "").strip().lstrip("#")
        if not tag:
            raise StoreError("태그가 비어 있습니다")
        docs = self.list_docs(tags=[tag], folder="notes", limit=100000, sort="updated")["items"]
        notes = self.list_docs(folder="notes", limit=100000)["items"]
        with self.lock:
            bodies = {r["id"]: r["body"] for r in self.db.execute("SELECT id, body FROM docs WHERE folder='notes'")}
        today = M.now().date()
        done_from = (today - dt.timedelta(days=done_days)).isoformat()
        items, todos, done, related = [], [], [], {}
        for d in docs:
            tasks = [t for t in M.iter_tasks(bodies.get(d["id"], "")) if t["plain"]]
            open_ = [t for t in tasks if not t["checked"]]
            dues = sorted(t["due"] for t in open_ if t["due"])
            items.append(d | {"todo_total": len(tasks), "todo_open": len(open_), "next_due": dues[0] if dues else ""})
            head = {"id": d["id"], "title": d["title"], "important": d["important"], "status": d["status"]}
            for t in open_:
                todos.append(head | {k: t[k] for k in ("line", "text", "plain", "due", "section", "priority", "repeat", "wait")})
            for t in tasks:
                if t["checked"] and t["done"] >= done_from:
                    done.append(head | {k: t[k] for k in ("line", "text", "plain", "done")})
            for x in d["tags"]:
                if x != tag:
                    related[x] = related.get(x, 0) + 1
        # 일지 언급: 이 태그가 붙은 일지는 통째로, 아니면 태그 이름(또는 #태그)이 나온 줄만
        low = tag.lower()
        mention_from = (today - dt.timedelta(days=mention_days)).isoformat()
        mentions = []
        for d in notes:
            if not (d["type"] == DAILY_TAG or DAILY_TAG in d["tags"]):
                continue
            meta, _ = M.split_frontmatter(_read_text(self.root / d["path"]))
            date = str(meta.get("daily") or d["created"][:10])
            if date < mention_from:
                continue
            tagged = tag in d["tags"]
            lines = []
            for ln in bodies.get(d["id"], "").split("\n"):
                s = ln.strip()
                if not s or s.startswith("#"):
                    continue
                if tagged or low in s.lower():
                    lines.append(re.sub(r"^[-*+]\s+", "", s))
            if lines:
                mentions.append({"id": d["id"], "title": d["title"], "date": date, "lines": lines[:20]})
        mentions.sort(key=lambda x: x["date"], reverse=True)
        todos.sort(key=lambda t: (t["due"] or "9999", -t["priority"], not t["important"]))
        done.sort(key=lambda t: t["done"], reverse=True)
        counts = {s: sum(1 for d in items if (d["status"] or "") == s) for s in ("진행", "예정", "완료", "")}
        return {"tag": tag, "docs": items, "todos": todos, "done": done, "mentions": mentions,
                "related": sorted(({"tag": k, "count": v} for k, v in related.items()), key=lambda x: (-x["count"], x["tag"])),
                "counts": counts, "overdue": sum(1 for t in todos if t["due"] and t["due"] < today.isoformat())}

    # ---------- 달력 보기 ----------
    def calendar(self, date_from: str, date_to: str, **filters) -> dict:
        """기간(양 끝 포함)의 날짜별 기록: 일지, 마감 할 일(체크 안 한 것), 끝낸 할 일(✅), 새로 만든 문서.
        문서 조건(검색·태그·상태)은 목록과 같다. 일지는 조건과 상관없이 늘 보여 준다."""
        for x in (date_from, date_to):
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", x or ""):
                raise StoreError("기간은 2026-11-01 형식이어야 합니다")
        if date_from > date_to:
            date_from, date_to = date_to, date_from
        filters["folder"] = "notes"
        filters.pop("date_from", None)
        filters.pop("date_to", None)
        docs = self.list_docs(limit=100000, **filters)["items"]
        allnotes = self.list_docs(limit=100000, folder="notes")["items"] if any(filters.get(k) for k in ("q", "tags", "statuses", "important")) else docs
        with self.lock:
            bodies = {r["id"]: r["body"] for r in self.db.execute("SELECT id, body FROM docs WHERE folder='notes'")}
        days: dict[str, dict] = {}

        def day(d: str) -> dict:
            return days.setdefault(d, {"daily": None, "due": [], "done": [], "created": []})

        def inrange(d: str) -> bool:
            return bool(d) and date_from <= d <= date_to

        for d in allnotes:  # 일지는 조건과 상관없이
            if d["type"] == DAILY_TAG or DAILY_TAG in d["tags"]:
                meta, _ = M.split_frontmatter(_read_text(self.root / d["path"]))
                date = str(meta.get("daily") or "")
                if inrange(date):
                    day(date)["daily"] = {"id": d["id"], "title": d["title"]}
        for d in docs:
            head = {"id": d["id"], "title": d["title"], "important": d["important"], "status": d["status"]}
            special = is_special_doc(d)
            if not special and inrange(d["created"][:10]):
                day(d["created"][:10])["created"].append(head)
            for t in M.iter_tasks(bodies.get(d["id"], "")):
                if not t["plain"]:
                    continue
                item = head | {"line": t["line"], "text": t["text"], "plain": t["plain"], "due": t["due"], "done": t["done"],
                               "checked": t["checked"], "section": t["section"], "priority": t["priority"], "repeat": t["repeat"]}
                if not t["checked"] and inrange(t["due"]):
                    day(t["due"])["due"].append(item)
                if t["checked"] and inrange(t["done"]):
                    day(t["done"])["done"].append(item)
        return {"from": date_from, "to": date_to, "days": days}

    # ---------- 칸반 보기 ----------
    def kanban(self, **filters) -> dict:
        """notes/ 문서를 칸반 카드로: 목록과 같은 조건(검색·태그·상태·기간)에 할 일 수·가까운 마감일을 붙인다.
        칸(상태)으로 나누는 것은 화면이 한다. 일지·주간 정리는 상태를 쓰지 않는 문서라 뺀다."""
        filters["folder"] = "notes"
        filters.setdefault("sort", "updated")
        docs = [d for d in self.list_docs(limit=100000, **filters)["items"]
                if not is_special_doc(d)]
        with self.lock:
            bodies = {}
            ids = [d["id"] for d in docs]
            for i in range(0, len(ids), 500):
                chunk = ids[i:i + 500]
                for r in self.db.execute(f"SELECT id, body FROM docs WHERE id IN ({','.join('?' * len(chunk))})", chunk):
                    bodies[r["id"]] = r["body"]
        items = []
        for d in docs:
            tasks = [t for t in M.iter_tasks(bodies.get(d["id"], "")) if t["plain"]]
            open_ = [t for t in tasks if not t["checked"]]
            dues = sorted(t["due"] for t in open_ if t["due"])
            items.append(d | {"todo_total": len(tasks), "todo_open": len(open_), "next_due": dues[0] if dues else ""})
        return {"items": items, "count": len(items)}

    def set_todo(self, did: str, line: int, text: str, checked: bool) -> dict:
        """체크박스 하나를 켜거나 끈다. 켜면 줄 끝에 오늘 완료일 `✅ YYYY-MM-DD`, 끄면 완료일을 지운다.
        반복 할 일(🔁)을 켜면 바로 아래에 다음 회차(다음 마감일)를 넣고, 다시 끄면 그 다음 회차 줄을 지운다."""
        today = M.now().strftime("%Y-%m-%d")
        made = {}

        def post(lines: list[str], i: int, old: str, new: str) -> None:
            if checked:
                nxt = M.next_repeat_line(new, today)
                if nxt and not (i + 1 < len(lines) and lines[i + 1] == nxt):
                    lines.insert(i + 1, nxt)
                    made["next"] = M.task_fields(M.TASK_RE.match(nxt).group(4))["due"]
            else:
                nxt = M.next_repeat_line(old, today)
                if nxt and i + 1 < len(lines) and lines[i + 1] == nxt:
                    del lines[i + 1]
                    made["removed_next"] = True
        r = self._edit_task(did, line, text, lambda ln: M.set_task_checked(ln, checked, today),
                            prefer=lambda t: t["checked"] != checked, post=post)
        return r | {"checked": checked} | made

    def set_todo_priority(self, did: str, line: int, text: str, mark: str) -> dict:
        """우선순위 기호(🔺⏫🔼🔽⏬)를 정하거나('') 지운다."""
        if mark and mark not in M.PRIORITY_MARKS:
            raise StoreError("알 수 없는 우선순위입니다")
        return self._edit_task(did, line, text, lambda ln: M.set_task_priority(ln, mark))

    def set_todo_wait(self, did: str, line: int, text: str, since: str) -> dict:
        """기다리는 일 표시(⌛ 날짜)를 정하거나('') 지운다."""
        since = (since or "").strip()
        if since and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", since):
            raise StoreError("날짜는 YYYY-MM-DD 꼴이어야 합니다")
        return self._edit_task(did, line, text, lambda ln: M.set_task_wait(ln, since))

    def set_todo_repeat(self, did: str, line: int, text: str, rule: str) -> dict:
        """반복 규칙(every week 등)을 정하거나('') 지운다."""
        rule = (rule or "").strip()
        if rule and not M.REPEAT_RULE_RE.match(rule):
            raise StoreError("반복 규칙은 every day · every 2 weeks · every month · every weekday 같은 꼴이어야 합니다")
        return self._edit_task(did, line, text, lambda ln: M.set_task_repeat(ln, rule))

    def set_todo_text(self, did: str, line: int, text: str, new_text: str) -> dict:
        """할 일 글을 통째로 바꾼다 (빠른 메모의 날짜 해석 [되돌리기]용). 체크 상태는 그대로."""
        new_text = (new_text or "").strip()
        if not new_text:
            raise StoreError("할 일 내용이 비어 있습니다")

        def fn(ln: str) -> str:
            mm = M.TASK_RE.match(ln)
            return ln[:mm.start(4)] + new_text
        return self._edit_task(did, line, text, fn) | {"text": new_text}

    def set_todo_due(self, did: str, line: int, text: str, due: str) -> dict:
        """할 일 마감일을 정하거나(YYYY-MM-DD) 지운다('')."""
        due = (due or "").strip()
        if due and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", due):
            raise StoreError("마감일은 2026-12-03 형식이어야 합니다")
        return self._edit_task(did, line, text, lambda ln: M.set_task_due(ln, due)) | {"due": due}

    def _edit_task(self, did: str, line: int, text: str, fn, prefer=None, post=None) -> dict:
        """체크박스 줄 하나를 fn 으로 고친다. 화면이 본 뒤 문서가 바뀌었으면 같은 글자의 항목을 찾아 맞추고,
        못 찾거나 여러 개면 바꾸지 않는다. 본문 수정이므로 updated 를 갱신한다 (파일명은 그대로)."""
        with self.lock:
            self.sync(force=True)
            p = self.path_of(did)
            meta, body = M.split_frontmatter(_read_text(p))
            order = list(meta.keys())
            # 완료일(✅)은 체크할 때 붙고 지워지므로 비교에서 뺀다 (화면의 [되돌리기]는 체크 전 글자를 보냄)
            key = M.DONE_RE.sub("", text).rstrip()
            tasks = [t for t in M.iter_tasks(body) if M.DONE_RE.sub("", t["text"]).rstrip() == key]
            pick = next((t for t in tasks if t["line"] == line), None)
            if pick is None:
                same = [t for t in tasks if prefer is None or prefer(t)]
                if len(same) != 1:
                    raise StoreError("문서 내용이 바뀌어 이 항목을 찾지 못했습니다. 목록을 새로 고칩니다", 409)
                pick = same[0]
            lines = body.split("\n")
            old_line = lines[pick["line"]]
            lines[pick["line"]] = fn(old_line)
            new_text = M.TASK_RE.match(lines[pick["line"]]).group(4)
            if post:  # 줄 넣기·빼기 (반복 할 일의 다음 회차)
                post(lines, pick["line"], old_line, lines[pick["line"]])
            if not meta.get("id") and M.id_from_filename(p.name):
                meta["id"] = M.id_from_filename(p.name)
                order = ["id"] + [k for k in order if k != "id"]
            meta["updated"] = M.fmt_time(M.now())
            if "updated" not in order:
                order.append("updated")
            _write_text(p, M.compose(meta, "\n".join(lines), order))
            self._index_file(p)
            self.db.commit()
            self.schedule_index_md()
            return {"id": did, "line": pick["line"], "text": new_text, "mtime": p.stat().st_mtime}

    # ---------- 템플릿 ----------
    def templates(self) -> list[dict]:
        out = []
        for p in sorted((self.root / "templates").glob("*.md")):
            meta, _ = M.split_frontmatter(_read_text(p).replace("{{", "__").replace("}}", "__"))
            out.append({"name": p.stem, "type": str(meta.get("type") or "")})
        # 빈문서를 맨 뒤로, 이슈기록 우선 (기획서 순서)
        out.sort(key=lambda t: (t["name"] == "빈문서", t["name"]))
        return out

    def render_template(self, name: str, did: str, title: str, t: dt.datetime) -> str:
        p = self.root / "templates" / f"{name}.md"
        if not p.is_file() or not p.resolve().is_relative_to((self.root / "templates").resolve()):
            text = DEFAULT_TEMPLATES["빈문서.md"]
        else:
            text = _read_text(p)
        vars_ = {
            "id": did, "title": title, "created": M.fmt_time(t), "updated": M.fmt_time(t),
            "today": t.strftime("%Y-%m-%d"), "now": t.strftime("%Y-%m-%d %H:%M"),
        }
        meta_text, body = text, ""
        m = M.FM_RE.match(text.lstrip("\ufeff"))
        if m:
            meta_text, body = m.group(0), text.lstrip("\ufeff")[m.end():]
            # frontmatter 안의 제목은 YAML 값으로 안전하게
            meta_vars = dict(vars_, title=M._scalar(title))
            meta_text = re.sub(r"\{\{(\w+)\}\}", lambda mm: str(meta_vars.get(mm.group(1), mm.group(0))), meta_text)
        else:
            meta_text = ""
            body = text
        body = re.sub(r"\{\{(\w+)\}\}", lambda mm: str(vars_.get(mm.group(1), mm.group(0))), body)
        return meta_text + body

    def template_body(self, name: str) -> str:
        """/템플릿 삽입용: frontmatter 제외 본문 (변수 치환)."""
        t = M.now()
        text = self.render_template(name, t.strftime("%Y%m%d-%H%M"), "", t)
        return M.split_frontmatter(text)[1].lstrip("\n")

    # ---------- 생성 ----------
    def _new_id(self, t: dt.datetime) -> str:
        base = t.strftime("%Y%m%d-%H%M")
        existing = {r["id"] for r in self.db.execute("SELECT id FROM docs WHERE id LIKE ?", (base + "%",))}
        for folder in DOC_FOLDERS:
            for p in (self.root / folder).glob(base + "*.md"):
                fid = M.id_from_filename(p.name)
                if fid:
                    existing.add(fid)
        if base not in existing:
            return base
        n = 2
        while f"{base}-{n}" in existing:
            n += 1
        return f"{base}-{n}"

    def create(self, template: str = "빈문서", title: str = "", folder: str = "notes") -> dict:
        if folder not in DOC_FOLDERS:
            raise StoreError("잘못된 폴더")
        with self.lock:
            self.sync(force=True)
            t = M.now()
            did = self._new_id(t)
            text = self.render_template(template, did, title, t)
            meta, body = M.split_frontmatter(text)
            meta["id"] = did
            meta["title"] = title
            meta.setdefault("created", M.fmt_time(t))
            meta.setdefault("updated", M.fmt_time(t))
            meta.setdefault("tags", [])
            order = list(meta.keys())
            p = self.root / folder / M.make_filename(did, title)
            if p.exists():
                raise StoreError("같은 이름의 파일이 이미 있습니다", 409)
            _write_text(p, M.compose(meta, body, order))
            self._index_file(p)
            self.db.commit()
            self.schedule_index_md()
            return self.get_doc(did)

    # ---------- 다른 저장소에서 복사 ----------
    def copy_in(self, text: str, src_path: str, label: str, files: list[tuple[str, str, bytes]]) -> dict:
        """다른 저장소(읽기 전용)의 문서를 내 records 에 사본으로 만든다. files: [(md 안 링크 원문, 저장소 기준 경로, 내용)].

        - 폴더: 원본이 notes/·ai_outputs/ 면 그대로, 아니면 notes/
        - id: 원본 id 를 쓰되 내 기록에 같은 id 가 있으면(다른 PC에서 같은 분에 만든 문서 등) 새 id
        - 그림·첨부: 같은 경로에 없으면 그대로, 내용이 다른 같은 이름이 있으면 새 이름으로 넣고 링크를 고친다
        - 일지(daily): 내 기록에 그날 일지가 이미 있으면 daily 표시를 빼서 일반 문서로 (그날 일지가 둘이 되지 않게)
        - frontmatter copied_from 에 출처를 남긴다
        """
        meta, body = M.split_frontmatter(text.lstrip("﻿"))
        order = list(meta.keys())
        first = src_path.split("/", 1)[0]
        folder = first if first in DOC_FOLDERS and "/" in src_path else "notes"
        name = src_path.rsplit("/", 1)[-1]
        info = {"new_id": False, "daily_dropped": "", "files": 0, "renamed_files": 0}
        with self.lock:
            self.sync(force=True)
            title = str(meta.get("title") or "").strip()
            if not title:
                stem = name[:-3]
                fid = M.id_from_filename(name)
                title = (stem[len(fid) + 1:] if fid and stem.startswith(fid + "_") else stem).replace("_", " ")
                meta["title"] = title
            did = str(meta.get("id") or "").strip() or M.id_from_filename(name) or ""
            taken = bool(did) and self.db.execute("SELECT 1 FROM docs WHERE id=?", (did,)).fetchone() is not None
            if not did or taken or not re.fullmatch(r"\d{8}-\d{4}(-\d+)?", did):
                did = self._new_id(M.now())
                info["new_id"] = taken
            meta["id"] = did
            p = self.root / folder / (name if M.id_from_filename(name) == did else M.make_filename(did, title))
            if p.exists():
                p = self._unique(p.parent, M.make_filename(did, title))
            daily = str(meta.get("daily") or "")
            if daily and self.find_daily(daily):
                meta.pop("daily", None)
                info["daily_dropped"] = daily
            # 그림·첨부
            done: dict[str, str] = {}
            for _raw, rel, data in files:
                if rel in done:
                    continue
                dest = self.root / rel
                if dest.exists() and dest.read_bytes() != data:
                    dest = self._unique(dest.parent, dest.name)
                    info["renamed_files"] += 1
                if not dest.exists():
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(data)
                    info["files"] += 1
                done[rel] = M.rel_link(p.parent, dest)
            for raw, rel, _data in files:
                new = done.get(rel)
                if new and new != raw:
                    body = body.replace(f"]({raw})", f"]({new})")
            meta["copied_from"] = label
            for k in ("title", "id"):
                if k not in order:
                    order.insert(0, k)
            if "copied_from" not in order:
                order.append("copied_from")
            _write_text(p, M.compose(meta, body, order))
            self._index_file(p)
            self.db.commit()
            self.schedule_index_md()
            doc = self.get_doc(did)
            doc["copy_info"] = info
            return doc

    def copied_from(self, did: str) -> str:
        """내 문서의 frontmatter copied_from (없으면 '')"""
        try:
            meta, _ = M.split_frontmatter(_read_text(self.path_of(did)))
        except (StoreError, OSError):
            return ""
        return str(meta.get("copied_from") or "")

    # ---------- 데일리 노트 · 빠른 메모 ----------
    def find_daily(self, date: str) -> dict | None:
        """그날 일지(notes/, frontmatter daily: 날짜). 없으면 None."""
        self.sync()
        with self.lock:
            rows = self.db.execute(
                "SELECT id, path FROM docs WHERE folder='notes' AND (type=? OR id IN (SELECT doc_id FROM doc_tags WHERE tag=?)) "
                "ORDER BY created", (DAILY_TAG, DAILY_TAG)).fetchall()
        for r in rows:
            meta, _ = M.split_frontmatter(_read_text(self.root / r["path"]))
            if str(meta.get("daily") or "") == date:
                return self.get_doc(r["id"])
        return None

    def daily(self, date: str | None = None, create: bool = True) -> dict | None:
        """그날 일지를 찾고, 없으면(create) 만든다. 제목 `2026-11-27 일지`, 태그 일지, frontmatter daily."""
        date = date or M.now().strftime("%Y-%m-%d")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
            raise StoreError("날짜는 2026-11-27 형식이어야 합니다")
        with self.lock:
            d = self.find_daily(date)
            if d or not create:
                return d
            t = M.now()
            did = self._new_id(t)
            title = f"{date} 일지"
            tpl = self.root / "templates" / f"{DAILY_TAG}.md"
            if tpl.is_file():
                text = self.render_template(DAILY_TAG, did, title, t)
            else:
                text = re.sub(r"\{\{(\w+)\}\}", lambda m: {"id": did, "title": M._scalar(title), "created": M.fmt_time(t),
                                                         "updated": M.fmt_time(t)}.get(m.group(1), m.group(0)), DAILY_TEMPLATE)
            meta, body = M.split_frontmatter(text)
            meta.update({"id": did, "title": title})
            meta.setdefault("type", DAILY_TAG)
            meta.setdefault("created", M.fmt_time(t))
            meta.setdefault("updated", M.fmt_time(t))
            tags = _tags(meta.get("tags"))
            meta["tags"] = tags if DAILY_TAG in tags else tags + [DAILY_TAG]
            meta["daily"] = date
            p = self.root / "notes" / M.make_filename(did, title)
            if p.exists():
                raise StoreError("같은 이름의 파일이 이미 있습니다", 409)
            _write_text(p, M.compose(meta, body, list(meta.keys())))
            self._index_file(p)
            self.db.commit()
            self.schedule_index_md()
            return self.get_doc(did)

    def append_daily(self, date: str, section: str, lines: list[str], same=None) -> dict:
        """그날 일지(없으면 만듦)의 `## 칸` 끝에 줄들을 더한다. 이미 같은 줄이 있으면 넣지 않는다 (같은 일정 두 번 옮기기).
        same(있던 줄) → True 면 같은 것으로 본다 (기본: 글자가 같을 때)."""
        with self.lock:
            d = self.daily(date, create=True)
            p = self.root / d["path"]
            meta, body = M.split_frontmatter(_read_text(p))
            have = body.split("\n")
            new = [ln for ln in lines if not any((same(x) if same else x == ln) for x in have)]
            if new:
                meta["updated"] = M.fmt_time(M.now())
                _write_text(p, M.compose(meta, _insert_section(body, section, new), list(meta.keys())))
                self._index_file(p)
                self.db.commit()
                self.schedule_index_md()
            return {"id": d["id"], "title": d["title"], "path": d["path"], "added": len(new), "skipped": len(lines) - len(new)}

    @staticmethod
    def daily_memos(body: str) -> list[str]:
        """일지의 `## 메모` 칸 글머리 줄 (오늘 보기에 최근 것 표시용)."""
        out, inside = [], False
        for ln in body.split("\n"):
            if ln.startswith("#"):
                inside = re.match(r"^#{1,6}\s+메모\s*$", ln) is not None
                continue
            if inside and re.match(r"^[-*+]\s+", ln):
                out.append(NM.strip_anchors(re.sub(r"^[-*+]\s+", "", ln)))
        return out

    def add_memo(self, text: str, did: str = "") -> dict:
        """오늘 일지에 한 줄 메모를 더한다. `[] 할 일`처럼 시작하면 `## 할 일` 칸에 체크박스로,
        아니면 `## 메모` 칸에 `- 14:05 내용`으로. 칸이 없으면 문서 끝에. 여러 줄이면 둘째 줄부터 들여쓴다.
        did 를 주면 그 문서에 덧붙인다 (일지가 아니면 `## 경과` 칸에 `- 2026-12-01 14:05 내용`,
        할 일은 `## 할 일` 칸이 있으면 거기, 없으면 경과 칸에)."""
        lines = [ln.rstrip() for ln in (text or "").strip().replace("\r\n", "\n").split("\n")]
        lines = [ln for ln in lines if ln.strip()]
        if not lines:
            raise StoreError("메모 내용이 비어 있습니다")
        with self.lock:
            if did:
                p = self.path_of(did)
                if p.parent.name not in DOC_FOLDERS:
                    raise StoreError("이 문서에는 메모를 덧붙일 수 없습니다")
            else:
                p = self.root / self.daily(create=True)["path"]
            meta, body = M.split_frontmatter(_read_text(p))
            d = {"id": str(meta.get("id") or M.id_from_filename(p.name) or did), "title": str(meta.get("title") or p.stem)}
            daily = not did or bool(meta.get("daily"))
            has_task_sec = re.search(r"(?m)^#{1,6}\s+할 일\s*$", body) is not None
            order = list(meta.keys())
            t = M.now()
            m = re.match(r"^\[( |x|X)?\]\s*(.*)$", lines[0])
            due = phrase = ""
            if m:
                task = m.group(2)
                # 끝에 말로 쓴 날짜(금요일·내일·12/5 …)는 마감일 📅 로 (체크해서 넣은 할 일은 그대로)
                if (m.group(1) or " ") == " ":
                    rest, due, phrase = NL.parse_due(task, t.date())
                    if due:
                        task = f"{rest} \U0001F4C5 {due}"
                section = "할 일" if daily or has_task_sec else "경과"
                first = f"- [{'x' if (m.group(1) or ' ').lower() == 'x' else ' '}] {task}"
            elif daily:
                section, first = "메모", f"- {t.strftime('%H:%M')} {lines[0]}"
            else:
                section, first = "경과", f"- {t.strftime('%Y-%m-%d %H:%M')} {lines[0]}"
            new = [first] + ["  " + ln for ln in lines[1:]]
            meta["updated"] = M.fmt_time(t)
            _write_text(p, M.compose(meta, _insert_section(body, section, new, make_heading=not daily), order))
            self._index_file(p)
            self.db.commit()
            self.schedule_index_md()
            body_now = M.split_frontmatter(_read_text(p))[1].split("\n")  # [되돌리기]가 찾을 줄 번호
            line_no = next((i for i in range(len(body_now) - 1, -1, -1) if body_now[i] == new[0]), -1)
            out = {"id": d["id"], "title": d["title"], "section": section, "line": new[0], "mtime": p.stat().st_mtime}
            if due:
                out |= {"due": due, "due_phrase": phrase, "task_line": line_no,
                        "task_text": first[6:], "original": m.group(2)}
            return out

    # ---------- 기간 정리 (주간 · 월간 · 직접 고른 기간) ----------
    # 그 기간의 완료한 할 일·일지·고친 문서·진행 중·다가오는 마감·사람·주제를 모은 초안 문서.
    # 같은 기간(+태그)은 한 문서: 있으면 열고, 다시 만들기는 '요약' 칸만 남기고 새로 모은다.
    # 주간은 자세히(할 일·일지 전부), 월간·기간은 묶어서(문서별 개수, 주별 일지, 태그별 문서, 주별 숫자 표, 주간 정리 요약 모음).
    def _period_docs(self, tag: str, key_name: str, key: str) -> list[tuple[str, PeriodFilter]]:
        """같은 기간의 정리 문서들 [(id, 필터)] — 만든 순서"""
        self.sync()
        with self.lock:
            rows = self.db.execute(
                "SELECT id, path FROM docs WHERE folder='notes' AND (type=? OR id IN (SELECT doc_id FROM doc_tags WHERE tag=?)) "
                "ORDER BY created", (tag, tag)).fetchall()
        out = []
        for r in rows:
            meta, _ = M.split_frontmatter(_read_text(self.root / r["path"]))
            if str(meta.get(key_name) or "") == key:
                out.append((r["id"], PeriodFilter.from_meta(meta)))
        return out

    def _find_summary(self, tag: str, key_name: str, key: str, flt: PeriodFilter | None = None) -> dict | None:
        """기간·포함 태그·제외 태그가 모두 같은 정리 문서"""
        want = (flt or PeriodFilter()).key
        return next((self.get_doc(i) for i, f in self._period_docs(tag, key_name, key) if f.key == want), None)

    def find_weekly(self, monday: str) -> dict | None:
        return self._find_summary(WEEKLY_TAG, "weekly", monday)

    @staticmethod
    def _section_lines(body: str, name: str) -> list[str]:
        """`## name` 칸의 내용 줄 (빈 줄 빼고). 칸이 없으면 []."""
        out, inside = [], False
        for ln in body.split("\n"):
            hm = re.match(r"^#{1,6}\s+(.*?)\s*$", ln)
            if hm:
                inside = hm.group(1) == name
                continue
            if inside and ln.strip():
                out.append(ln.rstrip())
        return out

    def weekly_body(self, monday: dt.date, keep_summary: list[str] | None = None) -> str:
        return self.period_body(monday, monday + dt.timedelta(days=6), "week", None, keep_summary)

    def period_body(self, start: dt.date, end: dt.date, kind: str = "week", flt: PeriodFilter | None = None,
                    keep_summary: list[str] | None = None) -> str:
        """start~end 의 기록을 모아 정리 본문을 만든다. 할 일 목록에 다시 잡히지 않도록 체크박스는 쓰지 않는다.
        flt(포함·제외 태그)는 모든 칸에 똑같이 적용한다. 일지는 줄 단위 (periodfilter.py)."""
        flt = flt or PeriodFilter()
        detail = kind == "week"
        s0, s1 = start.isoformat(), end.isoformat()
        due_until = (end + dt.timedelta(days=7)).isoformat()
        today = M.now().strftime("%Y-%m-%d")
        notes_dir = self.root / "notes"

        def md(s: str) -> str:
            return s.replace("[", "\\[").replace("]", "\\]")

        def link(d: dict) -> str:
            return f"[{md(d['title'] or '제목 없음')}]({M.rel_link(notes_dir, self.root / d['path'])})"

        def day(s: str) -> str:
            x = dt.date.fromisoformat(s[:10])
            return f"{x.strftime('%m-%d')} ({WEEKDAYS_KO[x.weekday()]})"

        def clean(text: str) -> str:
            # 마감·완료·우선순위·반복 표시를 뺀 할 일 글
            return M.task_fields(text)["base"]

        def prio(tk: dict) -> str:
            return {5: " 🔺", 4: " ⏫"}.get(tk.get("priority", 2), "")

        def week_of(s: str) -> dt.date:
            x = dt.date.fromisoformat(s[:10])
            return x - dt.timedelta(days=x.weekday())

        is_daily = lambda d: d["type"] == DAILY_TAG or DAILY_TAG in d["tags"]  # noqa: E731
        hit = flt.line_ok
        doc_ok = lambda d: flt.doc_ok(d["tags"])  # noqa: E731
        in_span = lambda d: s0 <= d["updated"][:10] <= s1  # noqa: E731
        all_docs = [d for d in self.list_docs(folder="notes", limit=100000)["items"] if not is_summary_doc(d)]
        all_ai = self.list_docs(folder="ai_outputs", limit=100000)["items"]
        # 제외 태그가 붙은 문서는 여기서 한 번에 뺀다 → 아래 모든 칸에 같게 적용
        docs = [d for d in all_docs if not flt.excluded(d["tags"])]
        ai_docs = [d for d in all_ai if doc_ok(d)]
        gone = [d for d in all_docs + all_ai if flt.excluded(d["tags"])]
        gone_paths = {d["path"] for d in gone}
        n_gone_docs = sum(1 for d in gone if in_span(d) and (is_daily(d) or flt.included(d["tags"])))
        n_gone_lines = 0

        def to_gone(path: str) -> bool:  # 일지의 링크가 제외 태그 문서로 가는가
            return os.path.normpath("notes/" + path).replace("\\", "/") in gone_paths
        with self.lock:
            bodies = {r["id"]: r["body"] for r in self.db.execute("SELECT id, body FROM docs WHERE folder='notes'")}
        done_groups, due_items, dailies = [], [], []
        for d in docs:
            body = bodies.get(d["id"], "")
            daily = is_daily(d)
            if not daily and not doc_ok(d):
                continue
            dropped = 0
            if daily:
                body, dropped = flt.drop_lines(body, to_gone)
                bodies[d["id"]] = body  # 할 일·한 일·메모·사람이 모두 걸러진 본문을 본다
            done = []
            for tk in M.iter_tasks(body):
                if daily and not hit(tk["text"]):
                    continue
                if tk["checked"] and s0 <= tk["done"] <= s1:
                    done.append(tk)
                elif not tk["checked"] and tk["due"] and tk["due"] <= due_until and clean(tk["text"]):
                    due_items.append((tk["due"], -tk["priority"], clean(tk["text"]) + prio(tk), d))
            if done:
                done_groups.append((d, done))
            if daily:
                meta, _ = M.split_frontmatter(_read_text(self.root / d["path"]))
                date = str(meta.get("daily") or "")
                if s0 <= date <= s1:
                    n_gone_lines += dropped
                    did = [ln for ln in self._section_lines(body, "한 일") if hit(ln)]
                    memos = [mm for mm in self.daily_memos(body) if hit(mm)]
                    if did or memos or not (flt.include or dropped):
                        dailies.append((date, d, did, memos))
        n_done = sum(len(x) for _, x in done_groups)
        changed = [d for d in docs + ai_docs if s0 <= d["updated"][:10] <= s1 and not is_daily(d) and doc_ok(d)]
        out = [f"{s0} ~ {s1} 기록을 모은 초안입니다. **요약** 칸은 직접 쓰세요. 나머지는 오늘 보기의 [기간 정리]에서 다시 모을 수 있습니다 (요약 칸은 그대로 남음).",
               ""]
        if flt.label():  # 어떤 필터로 모았는지 + 빠진 수 (업무 줄이 잘못 빠졌으면 알아채게)
            note = f" (이 기간의 문서 {n_gone_docs}개, 일지 {n_gone_lines}줄 빠짐)" if flt.exclude else ""
            out += [f"> {flt.label()}{note}", ""]
        out += ["## 요약", ""]
        out += (keep_summary or []) + ([""] if keep_summary else ["", ""])

        if not detail:
            # 그 기간 주간 정리들의 '요약' 칸 모음 (매주 몇 줄씩 써 두면 월간보고 초안이 된다).
            # 필터가 같은 것만: 다르게 거른 요약에는 이 정리에서 뺀 내용이 있을 수 있다
            weeks, others = [], []
            for d in self.list_docs(folder="notes", limit=100000)["items"]:
                if not (d["type"] == WEEKLY_TAG or WEEKLY_TAG in d["tags"]):
                    continue
                meta, body = M.split_frontmatter(_read_text(self.root / d["path"]))
                mon = str(meta.get("weekly") or "")
                try:
                    mon_d = dt.date.fromisoformat(mon)
                except ValueError:
                    continue
                if mon_d <= end and mon_d + dt.timedelta(days=6) >= start:
                    lines = self._section_lines(body, "요약")
                    if lines:
                        same = PeriodFilter.from_meta(meta).key == flt.key
                        (weeks if same else others).append((mon, d, [NM.strip_anchors(x) for x in lines]))
            have = {mon for mon, *_ in weeks}
            others = [x for x in others if x[0] not in have]
            if weeks or not flt.include:
                out += ["## 주간 정리 요약 모음", ""]
                for mon, d, lines in sorted(weeks, key=lambda x: x[0]):
                    out.append(f"### {day(mon)} 주 · {link(d)}")
                    out += lines + [""]
                if others:
                    out += ["- 포함·제외 태그가 달라 넣지 않은 주간 정리: "
                            + ", ".join(link(d) for _m, d, _l in sorted(others, key=lambda x: x[0])), ""]
                elif not weeks:
                    out += ["- 이 기간에 요약을 쓴 주간 정리가 없습니다. 주간 정리의 요약 칸을 채워 두면 여기에 모입니다.", ""]
            # 주별 숫자
            wk: dict[dt.date, list[int]] = {}
            w = start - dt.timedelta(days=start.weekday())
            while w <= end:
                wk[w] = [0, 0, 0, 0]  # 끝낸 할 일, 새 문서, 고친 문서, 일지
                w += dt.timedelta(days=7)
            for _d, items in done_groups:
                for tk in items:
                    wk.setdefault(week_of(tk["done"]), [0, 0, 0, 0])[0] += 1
            for d in changed:
                if s0 <= d["created"][:10] <= s1:
                    wk.setdefault(week_of(d["created"]), [0, 0, 0, 0])[1] += 1
                else:
                    wk.setdefault(week_of(d["updated"]), [0, 0, 0, 0])[2] += 1
            for date, *_ in dailies:
                wk.setdefault(week_of(date), [0, 0, 0, 0])[3] += 1
            out += ["## 숫자 요약", "", "| 주 | 끝낸 할 일 | 새 문서 | 고친 문서 | 일지 |", "|---|---|---|---|---|"]
            tot = [0, 0, 0, 0]
            for w0 in sorted(wk):
                v = wk[w0]
                tot = [a + b for a, b in zip(tot, v)]
                out.append(f"| {w0.strftime('%m-%d')}~{(w0 + dt.timedelta(days=6)).strftime('%m-%d')} | " + " | ".join(map(str, v)) + " |")
            out += ["| **합계** | " + " | ".join(f"**{x}**" for x in tot) + " |", ""]

        out += [f"## 완료한 할 일 ({n_done})", ""]
        if done_groups:
            for d, items in sorted(done_groups, key=lambda x: max(t["done"] for t in x[1]), reverse=True):
                items = sorted(items, key=lambda t: t["done"])
                if detail:
                    out.append(f"- {link(d)}")
                    for tk in items:
                        out.append(f"  - {clean(tk['text']) or '(내용 없음)'} — {day(tk['done'])}")
                else:  # 문서마다 개수 + 앞 5개
                    names = [clean(tk["text"]) or "(내용 없음)" for tk in items]
                    more = f" 외 {len(names) - 5}개" if len(names) > 5 else ""
                    out.append(f"- {link(d)} — {len(names)}개: {', '.join(names[:5])}{more}")
        else:
            out.append(f"- {'이번 주에' if detail else '이 기간에'} 완료로 체크한 할 일이 없습니다.")

        out += ["", "## 일지", ""]
        if not dailies:
            out += [f"- {'이번 주' if detail else '이 기간'} 일지가 없습니다.", ""]
        elif detail:
            for date, d, did_lines, memos in sorted(dailies, key=lambda x: x[0]):
                out.append(f"### {day(date)} · {link(d)}")
                out += did_lines
                out += [f"- {mm}" for mm in memos]
                if not did_lines and not memos:
                    out.append("- (적은 내용 없음)")
                out.append("")
        else:  # 주별로 묶어 '한 일'만, 메모는 개수
            by_week: dict[dt.date, list] = {}
            for x in sorted(dailies, key=lambda x: x[0]):
                by_week.setdefault(week_of(x[0]), []).append(x)
            for w0 in sorted(by_week):
                out.append(f"### {w0.strftime('%m-%d')} 주")
                for date, d, did_lines, memos in by_week[w0]:
                    did = " · ".join(re.sub(r"^\s*(?:[-*+]|\d+[.)])\s+", "", ln).strip() for ln in did_lines if ln.strip())
                    extra = f" (메모 {len(memos)}개)" if memos else ""
                    if did or extra:
                        out.append(f"- [{day(date)}]({M.rel_link(notes_dir, self.root / d['path'])}): {did or '한 일 없음'}{extra}")
                out.append("")

        out += [f"## 새로 쓰거나 고친 문서 ({len(changed)})", ""]

        def changed_line(d: dict) -> str:
            extra = ["새 문서" if s0 <= d["created"][:10] <= s1 else f"고침 {day(d['updated'])}"]
            if d["folder"] == "ai_outputs":
                extra.insert(0, "AI 결과물")
            if d["status"]:
                extra.append(d["status"])
            if d["tags"] and detail:
                extra.append(" ".join("#" + x for x in d["tags"]))
            return f"- {link(d)} — {' · '.join(extra)}"

        if not changed:
            out.append("- 없음")
        elif detail:
            out += [changed_line(d) for d in sorted(changed, key=lambda d: d["updated"], reverse=True)]
        else:  # 태그(주제)별로 묶음: 가장 많이 쓴 태그 순, 문서는 첫 태그 칸에
            count: dict[str, int] = {}
            for d in changed:
                for t in d["tags"]:
                    count[t] = count.get(t, 0) + 1
            groups: dict[str, list] = {}
            for d in changed:
                key = max(d["tags"], key=lambda t: (count[t], t)) if d["tags"] else ""
                groups.setdefault(key, []).append(d)
            for key in sorted(groups, key=lambda k: (k == "", -len(groups[k]), k)):
                out.append(f"### {'#' + key if key else '태그 없음'} ({len(groups[key])})")
                out += [changed_line(d) for d in sorted(groups[key], key=lambda d: d["updated"], reverse=True)]
                out.append("")
            out.pop()

        doing = [d for d in docs if d["status"] == "진행" and doc_ok(d)]
        out += ["", f"## 진행 중 ({len(doing)})", ""]
        for d in sorted(doing, key=lambda d: d["updated"]):
            idle = (dt.date.fromisoformat(today) - dt.date.fromisoformat(d["updated"][:10])).days
            out.append(f"- {link(d)} — 마지막 수정 {day(d['updated'])}" + (f" ({idle}일째 그대로)" if idle > 14 else ""))
        if not doing:
            out.append("- 없음")
        out += ["", "## 다음 주까지 마감 (지난 마감 포함)" if detail else f"## {due_until}까지 마감 (기간 끝 다음 1주, 지난 마감 포함)", ""]
        for due, _p, text, d in sorted(due_items, key=lambda x: (x[0], x[1])):
            out.append(f"- {text} \U0001F4C5 {due}{' (지남)' if due < today else ''} — {link(d)}")
        if not due_items:
            out.append("- 없음")

        # 이 기간 기록에 나온 사람·주제 (그 기간에 쓰거나 고친 문서 수)
        span_docs = [d for d in docs if s0 <= d["updated"][:10] <= s1 and doc_ok(d)]
        people: dict[str, int] = {}
        topics: dict[str, int] = {}
        for d in span_docs:
            for n in M.mentions(bodies.get(d["id"], "")):
                people[n] = people.get(n, 0) + 1
            for t in d["tags"]:
                if t not in SPECIAL_TAGS and t not in flt.include:
                    topics[t] = topics.get(t, 0) + 1
        if people or topics:
            out += ["", "## 이번 주에 다룬 사람·주제" if detail else "## 이 기간에 다룬 사람·주제", ""]
            top = lambda m: " · ".join(f"{k} {v}" for k, v in sorted(m.items(), key=lambda x: (-x[1], x[0]))[:12])  # noqa: E731
            if people:
                out.append(f"- 사람: {top({'@' + k: v for k, v in people.items()})}")
            if topics:
                out.append(f"- 태그: {top({'#' + k: v for k, v in topics.items()})}")
        # 이 기간에 이 PC에서 자주 본 문서 (본 기록, PC마다 다름)
        seen = self.view_counts(s0, s1) if self.view_counts else {}
        by_id = {d["id"]: d for d in docs + ai_docs if doc_ok(d) and not is_daily(d)}
        least, most = (2, 5) if detail else (3, 8)
        often = sorted(((n, by_id[i]) for i, n in seen.items() if i in by_id and n >= least),
                       key=lambda x: (-x[0], x[1]["title"]))[:most]
        if often:
            out += ["", "## 이번 주 자주 본 문서 (이 PC)" if detail else "## 이 기간에 자주 본 문서 (이 PC)", ""]
            out += [f"- {link(d)} — {n}번" for n, d in often]
        if not detail:
            out += ["", "---", "", "문장으로 다듬은 보고서가 필요하면 AI 명령(Claude Code)의 기간 요약·보고서 초안에 이 문서를 함께 주세요."]
        return "\n".join(out) + "\n"

    def period(self, kind: str = "week", date: str | None = None, start: str = "", end: str = "", tag: str = "",
               regenerate: bool = False, include=None, exclude=None) -> dict:
        """기간 정리 문서를 만들거나 연다. kind: week(date 가 속한 월~일) · month(date 가 속한 달) · range(start~end).
        include·exclude: 포함·제외 태그 목록 (tag 는 예전 방식 = include 하나). 기간과 두 태그가 모두 같은 문서가 있으면
        열고(existed), regenerate 면 요약 칸만 남기고 다시 모은다. others: 같은 기간인데 필터가 다른 문서들."""
        flt = PeriodFilter(include or ([tag] if tag else []), exclude)
        try:
            if kind == "week":
                d0 = dt.date.fromisoformat(date or M.now().strftime("%Y-%m-%d"))
                a = d0 - dt.timedelta(days=d0.weekday())
                b = a + dt.timedelta(days=6)
                iso = a.isocalendar()
                tagname, key_name, key = WEEKLY_TAG, "weekly", a.isoformat()
                title = f"{iso[0]}-W{iso[1]:02d} 주간 정리 ({a.strftime('%m-%d')}~{b.strftime('%m-%d')})"
            elif kind == "month":
                d0 = dt.date.fromisoformat(date or M.now().strftime("%Y-%m-%d"))
                a = d0.replace(day=1)
                b = (a + dt.timedelta(days=32)).replace(day=1) - dt.timedelta(days=1)
                tagname, key_name, key = MONTHLY_TAG, "period", a.strftime("%Y-%m")
                title = f"{key} 월간 정리"
            elif kind == "range":
                a, b = dt.date.fromisoformat(start), dt.date.fromisoformat(end)
                if a > b:
                    a, b = b, a
                tagname, key_name, key = PERIOD_TAG, "period", f"{a.isoformat()}~{b.isoformat()}"
                title = f"기간 정리 {a.isoformat()} ~ {b.isoformat()}"
            else:
                raise StoreError("kind 는 week · month · range 중 하나")
        except ValueError:
            raise StoreError("날짜는 2026-11-27 형식이어야 합니다")
        if (b - a).days > 731:
            raise StoreError("기간은 2년까지 고를 수 있습니다")
        title += "".join(f" #{t}" for t in flt.include)
        with self.lock:
            same_period = self._period_docs(tagname, key_name, key)
            did = next((i for i, f in same_period if f.key == flt.key), "")
            d = self.get_doc(did) if did else None
            extra = {"filter": {"include": flt.include, "exclude": flt.exclude, "label": flt.label()},
                     "others": [{"id": i, "title": self.get_doc(i)["title"], "label": f.label()} for i, f in same_period if i != did]}
            if d and not regenerate:
                return d | extra | {"existed": True}
            if not d and any(f.key[0] == flt.key[0] for _i, f in same_period):  # 제외만 다른 문서가 있으면 제목으로 구별
                title += f" (제외 {' '.join('#' + t for t in flt.exclude)})" if flt.exclude else " (전체)"
            t = M.now()
            if d:
                p = self.root / d["path"]
                meta, old_body = M.split_frontmatter(_read_text(p))
                order = list(meta.keys())
                keep = self._section_lines(old_body, "요약")
                meta["updated"] = M.fmt_time(t)
                _write_text(p, M.compose(meta, self.period_body(a, b, kind, flt, keep), order))
                self._index_file(p)
                self.db.commit()
                self.schedule_index_md()
                return self.get_doc(d["id"]) | extra | {"existed": True, "regenerated": True}
            did = self._new_id(t)
            meta = {"id": did, "title": title, "type": tagname, "created": M.fmt_time(t), "updated": M.fmt_time(t),
                    "tags": [tagname], "summary": "", key_name: key, **flt.to_meta()}
            p = self.root / "notes" / M.make_filename(did, title)
            if p.exists():
                raise StoreError("같은 이름의 파일이 이미 있습니다", 409)
            _write_text(p, M.compose(meta, self.period_body(a, b, kind, flt), list(meta.keys())))
            self._index_file(p)
            self.db.commit()
            self.schedule_index_md()
            return self.get_doc(did) | extra | {"existed": False}

    def weekly(self, date: str | None = None, regenerate: bool = False) -> dict:
        """date 가 속한 주(월~일)의 주간 정리 (period('week') 와 같음)"""
        return self.period("week", date, regenerate=regenerate)

    # ---------- 어제 한 일 · 오늘 할 일 (아침 정리) ----------
    def morning(self, today: str | None = None, limit: int = 20) -> dict:
        """'어제'는 지난 근무일부터 어제까지 (월요일이면 금~일). 끝낸 할 일·일지의 한 일·고친 문서,
        오늘 할 일은 마감 지남·오늘 마감·높은 우선순위(🔺⏫)·오늘 일지의 할 일. 메신저에 붙일 글(text)도 만든다."""
        t = dt.date.fromisoformat(today) if today else M.now().date()
        back = {0: 3, 6: 2, 5: 1}.get(t.weekday(), 1)  # 월 → 금, 일 → 금, 토 → 금
        start, end = t - dt.timedelta(days=back), t - dt.timedelta(days=1)
        s0, s1, ts = start.isoformat(), end.isoformat(), t.isoformat()
        wd = lambda x: f"{x.month}/{x.day} {WEEKDAYS_KO[x.weekday()]}"  # noqa: E731
        label = f"어제 ({wd(end)})" if start == end else f"지난 {WEEKDAYS_KO[start.weekday()]}요일부터 어제까지 ({wd(start)}~{wd(end)})"
        items = self.list_docs(limit=100000)["items"]
        with self.lock:
            bodies = {r["id"]: r["body"] for r in self.db.execute("SELECT id, body FROM docs")}
        is_daily = lambda d: d["type"] == DAILY_TAG or DAILY_TAG in d["tags"]  # noqa: E731
        is_weekly = is_summary_doc
        done, did, changed, todo = [], [], [], []
        today_daily = None
        for d in items:
            body = bodies.get(d["id"], "")
            daily_date = ""
            if is_daily(d):
                meta, _ = M.split_frontmatter(_read_text(self.root / d["path"]))
                daily_date = str(meta.get("daily") or "")
                if s0 <= daily_date <= s1:
                    for ln in self._section_lines(body, "한 일"):
                        txt = M.plain_inline(re.sub(r"^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?", "", ln)).strip()
                        if txt:
                            did.append({"text": txt, "date": daily_date, "id": d["id"]})
                if daily_date == ts:
                    today_daily = d
            for tk in M.iter_tasks(body) if d["folder"] == "notes" else []:
                if not tk["plain"]:
                    continue
                row = {"text": tk["plain"], "id": d["id"], "title": d["title"], "due": tk["due"], "priority": tk["priority"],
                       "line": tk["line"], "raw": tk["text"], "daily": bool(daily_date)}
                if tk["checked"]:
                    if s0 <= tk["done"] <= s1:
                        done.append(row | {"done": tk["done"]})
                    continue
                why = ("past" if tk["due"] and tk["due"] < ts else "today" if tk["due"] == ts
                       else "today_daily" if daily_date == ts else "high" if tk["priority"] >= 4 else "")
                if why:
                    todo.append(row | {"why": why})
            if not is_daily(d) and not is_weekly(d) and s0 <= d["updated"][:10] <= s1:
                changed.append({"id": d["id"], "title": d["title"], "status": d["status"],
                                "new": s0 <= d["created"][:10] <= s1, "folder": d["folder"]})
        rank = {"past": 0, "today": 1, "today_daily": 2, "high": 3}
        todo.sort(key=lambda x: (rank[x["why"]], x["due"] or "9999", -x["priority"]))
        done.sort(key=lambda x: x["done"])
        lines = [f"[{label} 한 일]"]
        lines += [f"- {x['text']}" + ("" if x["daily"] else f" ({x['title']})") for x in done]
        lines += [f"- {x['text']}" for x in did]
        lines += [f"- {'새 문서' if x['new'] else '문서 정리'}: {x['title']}" for x in changed if x["folder"] == "notes"][:8]
        if len(lines) == 1:
            lines.append("- (기록 없음)")
        lines += ["", f"[오늘 ({wd(t)}) 할 일]"]
        tag = {"past": "마감 지남", "today": "오늘 마감", "today_daily": "", "high": "중요"}
        for x in todo[:limit]:
            note = tag[x["why"]] + (f" {x['due'][5:].replace('-', '/')}" if x["why"] == "past" else "")
            lines.append(f"- {x['text']}" + (f" [{note}]" if note else "") + ("" if x["daily"] else f" ({x['title']})"))
        if not todo:
            lines.append("- (정한 할 일 없음)")
        return {"label": label, "from": s0, "to": s1, "today": ts, "done": done, "did": did, "changed": changed,
                "todo": todo[:limit], "todo_more": max(0, len(todo) - limit),
                "today_daily": today_daily["id"] if today_daily else "", "text": "\n".join(lines)}

    # ---------- 저장 ----------
    def save(self, did: str, data: dict) -> dict:
        """data: title, body, memos(노트 메모), tags, summary, type, status, base_mtime, force"""
        with self.lock:
            self.sync(force=True)
            p = self.path_of(did)
            if not p.exists():
                raise StoreError("파일이 없습니다 (외부에서 삭제됨?)", 404)
            st = p.stat()
            base = data.get("base_mtime")
            if base is not None and not data.get("force") and abs(float(base) - st.st_mtime) > 1e-3:
                raise StoreError("다른 곳에서 파일이 수정되었습니다", 409)
            meta, old_body = M.split_frontmatter(_read_text(p))
            order = list(meta.keys())
            old_title = str(meta.get("title") or "")
            if not meta.get("id"):
                # 외부에서 만든 파일: 파일명 id 또는 새 id 부여
                meta["id"] = did if re.fullmatch(r"\d{8}-\d{4}(-\d+)?", did) else self._new_id(M.now())
                order = ["id"] + order
            if "title" in data:
                meta["title"] = data["title"].strip()
            if "tags" in data:
                meta["tags"] = _tags(data["tags"])
            if "summary" in data:
                meta["summary"] = (data["summary"] or "").strip()
            for k in ("type", "status"):
                if k in data and (data[k] or k in meta):
                    meta[k] = data[k] or ""
            body = data["body"] if "body" in data else old_body
            if "memos" in data:
                meta[NM.KEY] = NM.clean(data["memos"])
            meta.setdefault("created", M.fmt_time(dt.datetime.fromtimestamp(st.st_ctime)))
            meta["updated"] = M.fmt_time(M.now())
            new_title = str(meta.get("title") or "")
            new_p = p
            renamed = None
            if new_title != old_title or M.id_from_filename(p.name) is None:
                fid = str(meta["id"]) if re.fullmatch(r"\d{8}-\d{4}(-\d+)?", str(meta["id"])) else None
                if fid:
                    cand = p.with_name(M.make_filename(fid, new_title))
                    if cand.name != p.name and not cand.exists():
                        new_p = cand
            _write_text(p, M.compose(meta, body, order))
            if new_p != p:
                old_rel = self.rel(p)
                os.replace(p, new_p)
                renamed = (old_rel, self.rel(new_p))
            # 다른 곳에서 바뀐 파일을 '내 내용으로 덮어쓰기' 한 것이면 덮어쓰인 내용을 꼭 남긴다
            overwrote = base is not None and data.get("force") and abs(float(base) - st.st_mtime) > 1e-3
            reason = data.get("reason") or ("overwrite" if overwrote else "edit")
            self._index_file(new_p, reason=reason)
            updated_others = []
            if renamed:
                updated_others = self._update_links_after_rename(renamed[0], new_p, old_title, new_title, exclude=did)
            self.db.commit()
            self.schedule_index_md()
            doc = self.get_doc(str(meta["id"]))
            doc["renamed"] = renamed
            doc["updated_links_in"] = updated_others
            return doc

    def _update_links_after_rename(self, old_rel: str, new_p: Path, old_title: str, new_title: str, exclude: str) -> list[str]:
        srcs = [r["src_id"] for r in self.db.execute("SELECT DISTINCT src_id FROM links WHERE target=?", (old_rel,))]
        changed = []
        for sid in srcs:
            if sid == exclude:
                continue
            sp = self.path_of(sid)
            if self._rewrite_links(sp, {old_rel: new_p}, {old_rel: (old_title, new_title)}):
                changed.append(sid)
        return changed

    def _rewrite_links(self, src: Path, mapping: dict[str, Path], titles: dict | None = None) -> bool:
        """src 문서 안의 링크 중 mapping(구 rel 경로 → 새 절대경로)에 해당하는 것을 고친다. updated는 건드리지 않음."""
        text = _read_text(src)
        meta_m = M.FM_RE.match(text.lstrip("\ufeff"))
        head = text[: meta_m.end()] if meta_m else ""
        body = text[len(head):]
        titles = titles or {}
        hit = False

        def repl(m):
            nonlocal hit
            is_img, label, raw, rest = m.group(1), m.group(2), m.group(3), m.group(4)
            path = M.link_target_path(raw)
            if is_img or not path or re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", path):
                return m.group(0)
            try:
                key = self.rel(src.parent / path)
            except ValueError:
                return m.group(0)
            if key not in mapping:
                return m.group(0)
            hit = True
            frag = ""
            rawp = raw[1:-1] if raw.startswith("<") else raw
            if "#" in rawp:
                frag = "#" + rawp.split("#", 1)[1]
            new_target = M.rel_link(src.parent, mapping[key]) + frag
            if key in titles and label == titles[key][0] and titles[key][1]:
                label = titles[key][1].replace("[", "\\[").replace("]", "\\]")
            return f"{is_img}[{label}]({new_target}{rest})"

        new_body = M.LINK_RE.sub(repl, body)
        if hit and new_body != body:
            _write_text(src, head + new_body)
            self._index_file(src)
            return True
        return False

    def recover_links(self) -> int:
        """끊긴 문서 링크를 파일명 속 id로 찾아 복구 (외부에서 파일명이 바뀐 경우)."""
        with self.lock:
            id_to_path = {r["id"]: self.root / r["path"] for r in self.db.execute("SELECT id, path FROM docs")}
            fixed = 0
            for r in self.db.execute("SELECT id, path, body FROM docs").fetchall():
                src = self.root / r["path"]
                mapping = {}
                for is_img, _l, raw, path, _m in M.iter_links(r["body"]):
                    if is_img or not M.is_local_md(raw):
                        continue
                    target = src.parent / path
                    if target.exists():
                        continue
                    fid = M.id_from_filename(Path(path).name)
                    if fid and fid in id_to_path and id_to_path[fid].exists():
                        try:
                            mapping[self.rel(target)] = id_to_path[fid]
                        except ValueError:
                            pass
                if mapping and self._rewrite_links(src, mapping):
                    fixed += 1
            self.db.commit()
            return fixed

    # ---------- 삭제·휴지통 ----------
    # .trash/{지운시각}_{원래파일명}.md  +  .trash/_trash.json { 휴지통파일명: {orig, title, deleted} }
    TRASH_MANIFEST = "_trash.json"
    _TRASH_TS = re.compile(r"^(\d{14})_(.+)$")

    @property
    def trash_dir(self) -> Path:
        return self.root / ".trash"

    def _trash_manifest(self) -> dict:
        p = self.trash_dir / self.TRASH_MANIFEST
        try:
            return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}
        except (OSError, ValueError):
            return {}

    def _save_trash_manifest(self, data: dict) -> None:
        self.trash_dir.mkdir(exist_ok=True)
        _write_text(self.trash_dir / self.TRASH_MANIFEST, json.dumps(data, ensure_ascii=False, indent=1) + "\n")

    def _trash_file(self, name: str) -> Path:
        """휴지통 파일명 검증 (하위 경로·목록 파일 불가)."""
        if not name or "/" in name or "\\" in name or name.startswith(".") or name == self.TRASH_MANIFEST or not name.lower().endswith(".md"):
            raise StoreError("잘못된 휴지통 파일 이름", 400)
        p = self.trash_dir / name
        if not p.is_file():
            raise StoreError("휴지통에 그 파일이 없습니다", 404)
        return p

    def delete(self, did: str) -> dict:
        """삭제 = records/.trash/ 로 이동 (복구 가능). 원래 위치는 _trash.json 에 기록."""
        with self.lock:
            p = self.path_of(did)
            self.trash_dir.mkdir(exist_ok=True)
            t = M.now()
            dest = self._unique(self.trash_dir, f"{t.strftime('%Y%m%d%H%M%S')}_{p.name}")
            orig = self.rel(p)
            title = self._parse(p)["title"]
            shutil.move(str(p), dest)
            man = self._trash_manifest()
            man[dest.name] = {"orig": orig, "title": title, "deleted": M.fmt_time(t)}
            self._save_trash_manifest(man)
            self._remove_index(did)
            self.db.commit()
            self.schedule_index_md()
            return {"trashed": self.rel(dest), "name": dest.name}

    def _trash_info(self, p: Path, man: dict) -> dict:
        rec = man.get(p.name) or {}
        m = self._TRASH_TS.match(p.name)
        deleted = rec.get("deleted")
        if not deleted and m:
            deleted = dt.datetime.strptime(m.group(1), "%Y%m%d%H%M%S").isoformat(timespec="seconds")
        orig = rec.get("orig") or f"notes/{m.group(2) if m else p.name}"
        meta, body = M.split_frontmatter(_read_text(p))
        title = str(meta.get("title") or "").strip() or rec.get("title") or Path(orig).stem
        return {"name": p.name, "title": title, "orig": orig, "deleted": deleted or "",
                "tags": _tags(meta.get("tags")), "status": str(meta.get("status") or ""),
                "excerpt": M.first_sentence(body), "restorable": not (self.root / orig).exists()}

    def list_trash(self) -> list[dict]:
        if not self.trash_dir.is_dir():
            return []
        man = self._trash_manifest()
        items = [self._trash_info(p, man) for p in self.trash_dir.glob("*.md") if p.name != self.TRASH_MANIFEST]
        items.sort(key=lambda x: x["deleted"], reverse=True)
        return items

    def trash_count(self) -> int:
        return sum(1 for _ in self.trash_dir.glob("*.md")) if self.trash_dir.is_dir() else 0

    def get_trash(self, name: str) -> dict:
        p = self._trash_file(name)
        info = self._trash_info(p, self._trash_manifest())
        info["body"] = M.split_frontmatter(_read_text(p))[1]
        return info

    def restore_trash(self, name: str) -> dict:
        """원래 위치·이름으로 되돌림. 그 자리에 이미 파일이 있으면 409."""
        with self.lock:
            p = self._trash_file(name)
            man = self._trash_manifest()
            info = self._trash_info(p, man)
            folder = info["orig"].split("/", 1)[0]
            dest = self.root / (info["orig"] if folder in DOC_FOLDERS and "/" in info["orig"] else f"notes/{Path(info['orig']).name}")
            if dest.exists():
                raise StoreError(f"원래 위치에 같은 이름의 파일이 있습니다: {self.rel(dest)}", 409)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(p), dest)
            man.pop(name, None)
            self._save_trash_manifest(man)
            d = self._index_file(dest)
            self.db.commit()
            self.schedule_index_md()
            return {"id": d["id"], "path": self.rel(dest), "title": d["title"]}

    def purge_trash(self, name: str, with_files: bool = False) -> dict:
        """영구 삭제 (되돌릴 수 없음). with_files: 이 문서만 쓰던 그림·첨부도 함께 영구 삭제."""
        with self.lock:
            p = self._trash_file(name)
            files = self.exclusive_files(name) if with_files else []
            p.unlink()
            man = self._trash_manifest()
            if man.pop(name, None) is not None:
                self._save_trash_manifest(man)
            removed = []
            for f in files:
                fp = self.root / f["rel"]
                if fp.is_file():
                    fp.unlink()
                    removed.append(f["rel"])
            return {"ok": True, "removed_files": removed}

    # ---------- 휴지통 비우기 ----------
    # 휴지통 = .trash/ 의 문서(*.md) + 쓰지 않는 파일 정리로 옮긴 .trash/files/ + inbox 에서 버린 .trash/inbox/
    def _trash_extra(self, sub: str) -> list[Path]:
        d = self.trash_dir / sub
        return [f for f in d.rglob("*") if f.is_file()] if d.is_dir() else []

    def _trash_exclusive_all(self) -> list[dict]:
        """휴지통 문서들만 쓰고 살아 있는 문서(notes·ai_outputs·templates)에서는 쓰지 않는 그림·첨부"""
        docs = [p for p in self.trash_dir.glob("*.md") if p.name != self.TRASH_MANIFEST] if self.trash_dir.is_dir() else []
        mine: set[str] = set()
        for p in docs:
            try:
                mine |= self._file_refs(p)
            except OSError:
                continue
        if not mine:
            return []
        live: set[str] = set()
        for folder in (*DOC_FOLDERS, "templates"):
            base = self.root / folder
            for md in (base.rglob("*.md") if base.is_dir() else []):
                try:
                    live |= self._file_refs(md)
                except OSError:
                    continue
        out = []
        for d in self.FILE_DIRS:
            base = self.root / d
            if base.is_dir():
                out += [self._file_info(f) for f in base.rglob("*") if f.is_file()
                        and self._file_key(self.rel(f)) in mine and self._file_key(self.rel(f)) not in live]
        return out

    def trash_summary(self) -> dict:
        """비우기 전에 보여 줄 것: 문서 수, 문서만 쓰던 그림·첨부, 정리한 파일·버린 inbox 자료 수와 크기"""
        with self.lock:
            size = lambda fs: sum(f.stat().st_size for f in fs)  # noqa: E731
            docs = [p for p in self.trash_dir.glob("*.md") if p.name != self.TRASH_MANIFEST] if self.trash_dir.is_dir() else []
            files, inbox = self._trash_extra("files"), self._trash_extra("inbox")
            return {"docs": len(docs), "docs_size": size(docs), "files": self._trash_exclusive_all(),
                    "trashed_files": {"count": len(files), "size": size(files)}, "inbox": {"count": len(inbox), "size": size(inbox)}}

    def empty_trash(self, with_files: bool = True) -> dict:
        """휴지통 비우기 (되돌릴 수 없음): 휴지통 문서 전부, .trash/files, .trash/inbox 를 영구 삭제.
        with_files: 휴지통 문서만 쓰던 그림·첨부(assets·attachments)도 함께."""
        with self.lock:
            exclusive = self._trash_exclusive_all() if with_files else []
            docs = [p for p in self.trash_dir.glob("*.md") if p.name != self.TRASH_MANIFEST] if self.trash_dir.is_dir() else []
            for p in docs:
                p.unlink()
            man = self.trash_dir / self.TRASH_MANIFEST
            if man.exists():
                man.unlink()
            removed_files = []
            for f in exclusive:
                fp = self.root / f["rel"]
                if fp.is_file():
                    fp.unlink()
                    removed_files.append(f["rel"])
            extra = 0
            for sub in ("files", "inbox"):
                extra += len(self._trash_extra(sub))
                d = self.trash_dir / sub
                if d.is_dir():
                    OS.remove_tree(d)
            return {"docs": len(docs), "removed_files": removed_files, "extra": extra}

    # ---------- AI 명령 (Claude Code용) ----------
    def ai_commands(self) -> dict:
        """records/.claude/commands/*.md (사용자가 고친 것 우선, 없으면 앱 기본본)를 읽어 화면에서 복사할 수 있게 돌려준다."""
        found: dict[str, Path] = {}
        for base in (RECORDS_DEFAULT_DIR / ".claude" / "commands", self.root / ".claude" / "commands"):
            if base.is_dir():
                for p in base.glob("*.md"):
                    found[p.stem] = p  # records 쪽이 나중에 덮어씀
        order = ["period-summary", "topic-summary", "issue-status", "todo-list", "fill-summary", "draft-report", "write-doc"]
        cmds = []
        for name in sorted(found, key=lambda n: (order.index(n) if n in order else len(order), n)):
            meta, body = M.split_frontmatter(_read_text(found[name]))
            cmds.append({"name": name, "description": str(meta.get("description") or name),
                         "argument_hint": str(meta.get("argument-hint") or ""), "body": body.strip(),
                         "takes_args": "$ARGUMENTS" in body})
        rules = self.root / "AI작성규칙.md"  # 기록 바탕 글쓰기 규칙 (사람이 고쳐 씀)
        return {"records_dir": str(self.root.resolve()), "commands": cmds, "rules_file": str(rules.resolve()) if rules.is_file() else ""}

    # ---------- 쓰이지 않는 그림·첨부 ----------
    # 그림(assets/)·첨부(attachments/)가 어느 md 에서도 링크되지 않으면 '쓰이지 않는 파일'.
    # 휴지통(.trash)의 문서도 복구될 수 있으므로 참조로 친다.
    FILE_DIRS = ("assets", "attachments")
    _HTML_REF = re.compile(r"""(?:src|href)\s*=\s*["']([^"']+)["']""", re.I)

    def _all_md_files(self) -> list[Path]:
        out = []
        for folder in (*DOC_FOLDERS, "templates"):
            base = self.root / folder
            if base.is_dir():
                out += [p for p in base.rglob("*.md") if p.is_file()]
        if self.trash_dir.is_dir():
            out += [p for p in self.trash_dir.glob("*.md") if p.is_file()]
        return out

    def _file_refs(self, md: Path, text: str | None = None) -> set[str]:
        """md 안에서 assets/·attachments/ 파일을 가리키는 링크 → records 기준 경로(소문자) 집합."""
        from urllib.parse import unquote
        if text is None:
            text = _read_text(md)
        targets = [path for _i, _t, _raw, path, _m in M.iter_links(text)]
        targets += [unquote(x) for x in self._HTML_REF.findall(text)]
        root = self.root.resolve()
        out = set()
        for t in targets:
            t = (t or "").strip()
            if not t or t.startswith("#"):
                continue
            if t.lower().startswith("file:"):
                p = self.resolve_target(t, None)
            elif re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", t):
                continue
            else:
                p = md.parent / t.split("#", 1)[0]
            try:
                rel = p.resolve().relative_to(root).as_posix()
            except (ValueError, OSError):
                continue
            if rel.split("/", 1)[0] in self.FILE_DIRS:
                out.add(self._file_key(rel))
        return out

    def _referenced_files(self, exclude: Path | None = None) -> set[str]:
        refs: set[str] = set()
        for md in self._all_md_files():
            if exclude is not None and md.resolve() == exclude.resolve():
                continue
            try:
                refs |= self._file_refs(md)
            except OSError:
                continue
        return refs

    def _file_info(self, p: Path) -> dict:
        st = p.stat()
        rel = self.rel(p)
        return {"rel": rel, "name": p.name, "folder": rel.split("/", 1)[0], "size": st.st_size,
                "mtime": dt.datetime.fromtimestamp(st.st_mtime).isoformat(timespec="seconds"),
                "is_image": p.suffix.lower() in {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"}}

    def unused_files(self, min_age_days: float = 1.0) -> dict:
        """어디에서도 링크하지 않는 그림·첨부. 붙인 지 min_age_days 안 된 것은 (다시 실행 대비) 제외하고 개수만 알려 준다."""
        with self.lock:
            refs = self._referenced_files()
            cutoff = time.time() - min_age_days * 86400
            items, recent = [], 0
            for d in self.FILE_DIRS:
                base = self.root / d
                if not base.is_dir():
                    continue
                for p in base.rglob("*"):
                    if not p.is_file() or self._file_key(self.rel(p)) in refs:
                        continue
                    if p.stat().st_mtime > cutoff:
                        recent += 1
                        continue
                    items.append(self._file_info(p))
            items.sort(key=lambda x: x["mtime"], reverse=True)
            return {"items": items, "recent_skipped": recent, "total_size": sum(i["size"] for i in items)}

    def trash_files(self, rels: list[str]) -> dict:
        """그림·첨부를 .trash/files/<원래폴더>/ 로 옮김 (탐색기에서 되살릴 수 있음). 그새 링크된 파일은 옮기지 않음."""
        with self.lock:
            refs = self._referenced_files()
            moved, skipped = [], []
            for rel in rels or []:
                p = self.abs(rel)
                r = self.rel(p)
                if r.split("/", 1)[0] not in self.FILE_DIRS or not p.is_file():
                    skipped.append({"rel": rel, "reason": "그림·첨부 폴더의 파일이 아니거나 없음"})
                    continue
                if self._file_key(r) in refs:
                    skipped.append({"rel": rel, "reason": "문서에서 사용 중"})
                    continue
                dest = self._unique(self.trash_dir / "files" / Path(r).parent, p.name)
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(p), dest)
                moved.append({"rel": r, "to": self.rel(dest)})
            return {"moved": moved, "skipped": skipped}

    def exclusive_files(self, name: str) -> list[dict]:
        """휴지통 문서 name 만 쓰고 다른 어디에서도 쓰지 않는 그림·첨부."""
        with self.lock:
            p = self._trash_file(name)
            mine = self._file_refs(p)
            if not mine:
                return []
            others = self._referenced_files(exclude=p)
            out = []
            for d in self.FILE_DIRS:
                base = self.root / d
                if base.is_dir():
                    out += [self._file_info(f) for f in base.rglob("*") if f.is_file()
                            and self._file_key(self.rel(f)) in mine and self._file_key(self.rel(f)) not in others]
            return out

    # ---------- 파일 ----------
    def _unique(self, folder: Path, name: str) -> Path:
        p = folder / name
        stem, ext = p.stem, p.suffix
        n = 2
        while p.exists():
            p = folder / f"{stem}({n}){ext}"
            n += 1
        return p

    def save_asset(self, filename: str, data: bytes, did: str | None) -> dict:
        with self.lock:
            ext = (Path(filename).suffix or ".png").lower()
            if ext not in {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"}:
                raise StoreError("이미지 파일이 아닙니다")
            stem = M.INVALID_CHARS.sub("", OS.nfc(Path(filename).stem)).strip().replace(" ", "_")
            ts = M.now().strftime("%Y%m%d-%H%M%S")
            name = f"{ts}{ext}" if stem.lower() in ("", "image", "blob", "clipboard") else f"{ts}_{stem[:40]}{ext}"
            p = self._unique(self.root / "assets", name)
            p.write_bytes(data)
            return self._file_result(p, did)

    def save_attachment(self, filename: str, data: bytes, did: str | None) -> dict:
        with self.lock:
            name = M.INVALID_CHARS.sub("", OS.nfc(Path(filename).name)).strip() or "file"
            p = self._unique(self.root / "attachments", name)
            p.write_bytes(data)
            return self._file_result(p, did)

    COPY_WARN_BYTES = 20 * 1024 * 1024  # 이보다 크면 한 번 확인 (노트 백업 저장소가 커짐)
    COPY_MAX_BYTES = 100 * 1024 * 1024  # GitHub 파일 하나 제한

    def copy_link_target(self, target: str, did: str | None, confirm: bool = False) -> dict:
        """링크된 바깥 파일의 사본을 attachments/ 에. 내용이 같은 사본이 이미 있으면 그것을 쓴다 (reused).
        큰 파일은 confirm 없이는 {'need_confirm': True, 'size'} 만 돌려준다."""
        p = self.resolve_target(target, did)
        if not p.is_file():
            raise StoreError("원본 파일이 없습니다 (옮겨졌거나 지워졌을 수 있음). 폴더는 사본을 만들지 않습니다", 404)
        if p.suffix.lower() in EXEC_EXT:
            raise StoreError("실행 파일은 사본을 만들지 않습니다")
        rp = p.resolve()
        if any(rp.is_relative_to((self.root / d).resolve()) for d in ("attachments", "assets")):
            raise StoreError("이미 기록 폴더의 첨부 파일입니다")
        size = p.stat().st_size
        if size > self.COPY_MAX_BYTES:
            raise StoreError(f"파일이 너무 큽니다 ({size / 1048576:.0f}MB, 100MB까지). 노트 백업(GitHub)에 올라가지 않습니다")
        if size > self.COPY_WARN_BYTES and not confirm:
            return {"need_confirm": True, "size": size}
        data = p.read_bytes()
        digest = hashlib.sha256(data).digest()
        att = self.root / "attachments"
        with self.lock:
            for f in (att.iterdir() if att.is_dir() else []):
                try:
                    if f.is_file() and f.stat().st_size == size and hashlib.sha256(f.read_bytes()).digest() == digest:
                        return self._file_result(f, did) | {"reused": True, "size": size}
                except OSError:
                    continue
            return self.save_attachment(p.name, data, did) | {"reused": False, "size": size}

    def _file_result(self, p: Path, did: str | None) -> dict:
        base = self.path_of(did).parent if did else self.root / "notes"
        return {"rel": self.rel(p), "link": M.rel_link(base, p), "name": p.name}

    def remove_attachment(self, rel: str) -> None:
        p = self.abs(rel)
        if not p.is_relative_to((self.root / "attachments").resolve()) and not p.is_relative_to((self.root / "assets").resolve()):
            raise StoreError("첨부·이미지 폴더의 파일만 지울 수 있습니다")
        if p.is_file():
            p.unlink()

    def resolve_target(self, target: str, did: str | None) -> Path:
        """링크 대상 → 로컬 경로. file:// URL, 절대경로, 문서 기준 상대경로 지원."""
        from urllib.parse import unquote, urlparse
        t = target.strip(" \t\r\n")  # 전각 공백(U+3000)으로 끝나는 폴더 이름이 있어 ASCII 공백만
        if t.lower().startswith("file:"):
            u = urlparse(t)
            path = unquote(u.path)
            if u.netloc:  # UNC: file://server/share/...
                return Path(f"//{u.netloc}{path}")
            if re.match(r"^/[A-Za-z]:", path):
                path = path[1:]
            return Path(path)
        t = unquote(t.split("#", 1)[0])
        if re.match(r"^[A-Za-z]:[\\/]", t) or t.startswith("\\\\"):
            return Path(t)
        base = self.path_of(did).parent if did else self.root
        return (base / t).resolve()

    # ---------- 끊긴 링크 ----------
    @staticmethod
    def _checkable(target: str) -> bool:
        """확인할 링크인가: 웹 주소·메일·문서 안 위치(#)·그 밖의 프로그램 주소는 확인하지 않는다."""
        t = (target or "").strip(" \t\r\n")
        if t.startswith("<") and t.endswith(">"):
            t = t[1:-1]
        if not t or t.startswith("#"):
            return False
        if re.match(r"^[A-Za-z]:[\\/]", t) or t.startswith("\\\\"):
            return True
        m = re.match(r"^([A-Za-z][A-Za-z0-9+.-]*):", t)
        return not m or m.group(1).lower() == "file"

    def _exists_many(self, paths: dict[str, Path], timeout: float = 2.0) -> dict[str, bool | None]:
        """여러 경로가 있는지 한꺼번에 확인. 끊긴 네트워크 드라이브처럼 오래 걸리면 None(모름)."""
        from concurrent.futures import ThreadPoolExecutor, wait
        out: dict[str, bool | None] = {}
        if not paths:
            return out
        ex = ThreadPoolExecutor(max_workers=min(8, len(paths)))
        futs = {k: ex.submit(p.exists) for k, p in paths.items()}
        wait(futs.values(), timeout=timeout)
        for k, f in futs.items():
            out[k] = f.result() if f.done() and not f.exception() else None
        ex.shutdown(wait=False, cancel_futures=True)
        return out

    def _kind_many(self, paths: dict[str, Path], timeout: float = 2.0) -> dict[str, str | bool | None]:
        """여러 경로 → 'file' · 'dir' · False(없음) · None(오래 걸려 모름: 끊긴 네트워크 드라이브 등)."""
        from concurrent.futures import ThreadPoolExecutor, wait

        def kind(p: Path):
            return ("dir" if p.is_dir() else "file") if p.exists() else False
        out: dict[str, str | bool | None] = {}
        if not paths:
            return out
        ex = ThreadPoolExecutor(max_workers=min(8, len(paths)))
        futs = {k: ex.submit(kind, p) for k, p in paths.items()}
        wait(futs.values(), timeout=timeout)
        for k, f in futs.items():
            out[k] = f.result() if f.done() and not f.exception() else None
        ex.shutdown(wait=False, cancel_futures=True)
        return out

    # ---------- 연결 전체 보기 ----------
    def relations(self, did: str, images: bool = False, web: bool = False, max_files: int = 500) -> dict:
        """이 문서의 연결: 참조하는 문서(백링크) · 이 문서가 참조하는 문서(+없는 문서 링크) ·
        이 문서와 그 참조 문서들이 링크한 파일·폴더(한 단계). 그림(images)·웹 주소(web)는 고를 때만."""
        with self.lock:
            me = self.db.execute("SELECT id, title, path, body FROM docs WHERE id=?", (did,)).fetchone()
            if not me:
                raise StoreError("문서를 찾을 수 없습니다", 404)
            by_path = {r["path"]: dict(r) for r in self.db.execute("SELECT id, title, path, status, created, updated, body FROM docs")}
        root = self.root.resolve()

        def rel_of(p: Path) -> str:
            try:
                return self.rel(Path(os.path.normpath(p)))
            except (ValueError, OSError):
                return ""

        # 이 문서가 참조하는 문서 (본문 순서대로, 한 번씩)
        outs, missing, seen = [], [], set()
        base = (self.root / me["path"]).parent
        for is_img, _t, raw, path, _m in M.iter_links(me["body"]):
            if is_img or not M.is_local_md(raw):
                continue
            rel = rel_of(base / path)
            d = by_path.get(rel)
            if d and d["id"] != did:
                if d["id"] not in seen:
                    seen.add(d["id"])
                    outs.append({k: d[k] for k in ("id", "title", "path", "status", "updated")})
            elif not d and rel and not (self.root / rel).exists() and rel not in {m["rel"] for m in missing}:
                missing.append({"target": raw, "rel": rel})

        # 파일·폴더: 이 문서 + 참조 문서들의 링크 (문서 링크·문서 안 위치는 빼고)
        files: dict[str, dict] = {}
        sources = [dict(me)] + [by_path[o["path"]] for o in outs]
        for src in sources:
            sbase = (self.root / src["path"]).parent
            for is_img, text, raw, path, _m in M.iter_links(src.get("body") or ""):
                t = raw[1:-1] if raw.startswith("<") and raw.endswith(">") else raw
                if not t or t.startswith("#"):
                    continue
                if re.match(r"^(https?|mailto):", t, re.I):
                    if not web or is_img:
                        continue
                    key, item = "web:" + t, {"name": text or t, "path": t, "rel": "", "kind": "web"}
                else:
                    if not self._checkable(raw):
                        continue
                    if is_img and not images:
                        continue
                    if M.is_local_md(raw) and not re.match(r"^([A-Za-z]:[\\/]|\\\\|/)", path) and rel_of(sbase / path):
                        continue  # 기록 폴더 안 문서(없는 문서 포함) → 위 '참조하는 문서'·'없는 문서' 쪽
                    try:
                        p = self.resolve_target(t, src["id"])
                    except (StoreError, ValueError, OSError):
                        continue
                    p = Path(os.path.normpath(str(p)))
                    key = os.path.normcase(str(p))
                    item = {"name": OS.nfc(p.name) or str(p), "path": str(p), "rel": rel_of(p), "kind": "image" if is_img else "file"}
                if key not in files:
                    if len(files) >= max_files:
                        continue
                    files[key] = item | {"from": []}
                if not any(f["id"] == src["id"] for f in files[key]["from"]):
                    files[key]["from"].append({"id": src["id"], "title": src["title"]})
        kinds = self._kind_many({k: Path(v["path"]) for k, v in files.items() if v["kind"] != "web"})
        out_files = []
        for k, v in files.items():
            st = kinds.get(k, True) if v["kind"] != "web" else True
            if st == "dir":
                v["kind"] = "folder"
            v["exists"] = None if st is None else bool(st)
            out_files.append(v)
        out_files.sort(key=lambda x: (x["kind"] == "web", not x["rel"], x["kind"] != "folder", x["name"].lower()))
        # 날짜 (화면 표시용): 파일·폴더는 파일 시각, 참조 문서는 머리말. newer = 이 문서의 마지막 수정보다 나중에 바뀜
        from .linkdates import LinkDates
        if not hasattr(self, "_linkdates"):
            self._linkdates = LinkDates()
        info = self._linkdates.info_many({k: Path(v["path"]) for k, v in files.items()
                                          if v["kind"] in ("file", "folder", "image") and v.get("exists")}, timeout=3.0)
        my_updated = by_path.get(me["path"], {}).get("updated") or ""
        for k, v in files.items():
            i = info.get(k) or {}
            v.update({x: i.get(x) for x in ("created", "updated", "size", "partial") if i.get(x) is not None})
            v["newer"] = bool(v.get("updated") and my_updated and v["updated"][:19] > my_updated[:19])
        for o in outs:
            o["newer"] = bool(o.get("updated") and my_updated and o["updated"][:19] > my_updated[:19])
            o["created"] = by_path.get(o["path"], {}).get("created", "")
        return {"doc": {"id": me["id"], "title": me["title"]}, "note_updated": my_updated, "backlinks": self.backlinks(did), "outlinks": outs,
                "missing": missing, "files": out_files, "truncated": len(files) >= max_files}

    # ---------- 링크 날짜 (화면 표시용) ----------
    def links_info(self, did: str, targets: list[str], timeout: float = 2.0) -> dict:
        """이 노트의 링크 대상마다 생성일·수정일. 노트(md)는 머리말(인덱스), 파일·폴더는 파일 시각.
        newer: 대상 수정일이 이 노트의 마지막 수정보다 나중(노트를 쓴 뒤 원본이 바뀜). 웹·문서 안 위치는 뺀다.
        → {"note_updated", "items": {대상 원문: {kind: doc|file|folder|missing|unknown, created, updated, size, partial, newer, id, title}}}"""
        from .linkdates import LinkDates
        if not hasattr(self, "_linkdates"):
            self._linkdates = LinkDates()
        self.sync()
        with self.lock:
            me = self.db.execute("SELECT updated, path FROM docs WHERE id=?", (did,)).fetchone()
            if not me:
                raise StoreError("문서를 찾을 수 없습니다", 404)
            by_path = {r["path"]: dict(r) for r in self.db.execute("SELECT id, title, path, created, updated FROM docs")}
        root = self.root.resolve()
        note_updated = me["updated"] or ""
        items: dict[str, dict] = {}
        paths: dict[str, Path] = {}
        for t in list(dict.fromkeys(targets or []))[:300]:
            raw = t[1:-1] if t.startswith("<") and t.endswith(">") else t
            if not raw or raw.startswith("#") or re.match(r"^(https?|mailto):", raw, re.I) or not self._checkable(raw):
                continue
            try:
                p = Path(os.path.normpath(str(self.resolve_target(raw, did))))
            except (StoreError, ValueError, OSError):
                continue
            try:
                rel = p.resolve().relative_to(root).as_posix()
            except (ValueError, OSError):
                rel = ""
            d = by_path.get(rel) if rel else None
            if d:
                items[t] = {"kind": "doc", "id": d["id"], "title": d["title"], "created": d["created"] or "", "updated": d["updated"] or ""}
            else:
                paths[t] = p
        items.update(self._linkdates.info_many(paths, timeout))
        for v in items.values():
            v["newer"] = bool(v.get("updated") and note_updated and v["updated"][:19] > note_updated[:19])
        return {"note_updated": note_updated, "items": items}

    def check_links(self, did: str, targets: list[str]) -> dict:
        """이 문서의 링크·그림 대상 중 없는 것. {broken: [대상 원문], unknown: [확인 못 한 것]}"""
        paths = {}
        for t in dict.fromkeys(targets or []):
            if not self._checkable(t):
                continue
            raw = t[1:-1] if t.startswith("<") and t.endswith(">") else t
            try:
                paths[t] = self.resolve_target(raw, did)
            except (StoreError, ValueError, OSError):
                continue
        res = self._exists_many(paths)
        return {"broken": [t for t, ok in res.items() if ok is False], "unknown": [t for t, ok in res.items() if ok is None]}

    def broken_links(self) -> dict:
        """모든 문서(notes·ai_outputs)에서 대상이 없는 링크·그림을 모은다."""
        self.sync()
        with self.lock:
            rows = self.db.execute("SELECT id, path, title, body FROM docs ORDER BY updated DESC").fetchall()
        found, paths = [], {}
        for r in rows:
            for is_img, text, raw, _path, _m in M.iter_links(r["body"]):
                if not self._checkable(raw):
                    continue
                t = raw[1:-1] if raw.startswith("<") and raw.endswith(">") else raw
                try:
                    p = self.resolve_target(t, r["id"])
                except (StoreError, ValueError, OSError):
                    continue
                key = str(p)
                paths[key] = p
                found.append({"id": r["id"], "title": r["title"], "path": r["path"], "image": is_img,
                              "text": text, "target": t, "resolved": key})
        res = self._exists_many(paths, timeout=5.0)
        items = [f | {"unknown": res.get(f["resolved"]) is None} for f in found if res.get(f["resolved"]) is not True]
        return {"items": items, "count": sum(1 for x in items if not x["unknown"]),
                "unknown": sum(1 for x in items if x["unknown"])}

    def open_target(self, target: str, did: str | None, reveal: bool = False) -> dict:
        p = self.resolve_target(target, did)
        if not p.exists():
            if reveal and p.parent.is_dir():
                # 파일은 없어도 폴더가 있으면 그 폴더를 연다
                OS.open_path(p.parent)
                return {"opened": str(p.parent), "mode": "folder", "missing": str(p)}
            raise StoreError(f"파일·폴더가 없습니다: {p}", 404)
        if reveal or (p.is_file() and p.suffix.lower() in EXEC_EXT):
            # 실행 파일은 실행하지 않고 탐색기(Finder)에서 위치만 연다
            OS.reveal_path(p)
            return {"opened": str(p), "mode": "select"}
        OS.open_path(p)
        return {"opened": str(p), "mode": "open"}

    # ---------- _index.md ----------
    def schedule_index_md(self, delay: float = 2.0):
        if self._index_timer:
            self._index_timer.cancel()
        self._index_timer = threading.Timer(delay, self._index_md_timer)
        self._index_timer.daemon = True
        self._index_timer.start()

    def _index_md_timer(self):
        try:
            self.write_index_md()
        except Exception as e:  # noqa: BLE001
            print(f"[index.md] 생성 실패: {e}")

    def write_index_md(self) -> Path:
        with self.lock:
            if not self.db:
                return self.root / "_index.md"
            rows = self.db.execute("SELECT * FROM docs ORDER BY created DESC").fetchall()
            def cell(s: str) -> str:
                return (s or "").replace("|", "\\|").replace("\n", " ").strip()
            lines = [
                "# 문서 목록 (자동 생성)",
                "",
                f"> 업무기록앱이 자동으로 만드는 파일입니다. 직접 수정하지 마세요. 갱신: {M.fmt_time(M.now())} · 총 {len(rows)}건",
                "> 요약 칸의 `(본문)` 표시는 summary가 비어 있어 본문 첫 문장을 대신 보여 준 것입니다. 제목 앞 ★ 는 사람이 중요 표시한 문서(frontmatter `important: true`)입니다.",
                "",
            ]
            labels = {"notes": "notes — 사람이 쓴 기록", "ai_outputs": "ai_outputs — AI 결과물"}
            for folder in DOC_FOLDERS:
                rs = [r for r in rows if r["folder"] == folder]
                lines += [f"## {labels[folder]} ({len(rs)})", ""]
                if not rs:
                    lines += ["(없음)", ""]
                    continue
                lines += ["| 제목 | 종류 | 상태 | 태그 | 생성 | 수정 | 요약 |", "|---|---|---|---|---|---|---|"]
                for r in rs:
                    link = M.encode_target_keep_korean(r["path"])
                    title = cell(r["title"]).replace("[", "\\[").replace("]", "\\]") or "(제목 없음)"
                    summ = cell(r["summary"]) or (f"(본문) {cell(r['excerpt'])}" if r["excerpt"] else "")
                    tags = ", ".join(json.loads(r["tags"] or "[]"))
                    star = "★ " if r["important"] else ""
                    lines.append(f"| {star}[{title}]({link}) | {cell(r['type'])} | {cell(r['status'])} | {cell(tags)} | {r['created'][:16].replace('T', ' ')} | {r['updated'][:16].replace('T', ' ')} | {summ} |")
                lines.append("")
            p = self.root / "_index.md"
            text = "\n".join(lines)
            if not p.exists() or _read_text(p).split("\n", 3)[3:] != text.split("\n", 3)[3:]:
                _write_text(p, text)
            return p


def highlight(text: str, terms: list[str]) -> str:
    out = html.escape(text or "")
    for t in sorted(set(terms), key=len, reverse=True):
        out = re.sub(re.escape(html.escape(t)), lambda m: f"<mark>{m.group(0)}</mark>", out, flags=re.I)
    return out


def snippet(body: str, terms: list[str], width: int = 90) -> str:
    plain = re.sub(r"\s+", " ", body or "")
    low = plain.lower()
    pos = min((low.find(t.lower()) for t in terms if low.find(t.lower()) >= 0), default=-1)
    if pos < 0:
        return ""
    start = max(0, pos - 30)
    s = plain[start:start + width]
    return ("…" if start else "") + highlight(s, terms) + ("…" if start + width < len(plain) else "")
