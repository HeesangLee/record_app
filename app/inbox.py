"""inbox: 밖에서 들어온 자료(메일 요약, 받은 문서, 내보낸 회의록 …)를 받아 두는 records/inbox/ 폴더.

- 사람이 끌어다 넣든, Claude Code 가 넣든 아무 파일이나 둔다. 기록(notes/)으로 치지 않아 검색·목록에는 안 나온다.
- 앱 안에서 종류별로 미리 보기: md·글(txt/log/json…)·csv(표)·그림·PDF·메일(.eml)·Word(.docx, 글과 표만).
  그 밖의 종류(엑셀·한글 …)는 [기본 프로그램으로 열기].
- 처리: [기록으로 옮기기](제목·태그·상태를 붙여 notes/ 새 문서로, 원본은 첨부로) · [일지에 붙이기](오늘 일지 메모로)
  · [버리기](records/.trash/inbox/ 로 옮김, 지우지 않음).
"""
from __future__ import annotations

import csv
import io
import mimetypes
import re
import shutil
from email import policy
from email.parser import BytesParser
from html.parser import HTMLParser
from pathlib import Path

from . import mdfile as M
from . import osutil as OS

TEXT_EXT = {".txt", ".log", ".json", ".xml", ".yaml", ".yml", ".ini", ".cfg", ".py", ".js", ".sql"}
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"}
PREVIEW_MAX_CHARS = 200_000
CSV_MAX_ROWS = 300


class InboxError(Exception):
    def __init__(self, msg: str, status: int = 400):
        super().__init__(msg)
        self.status = status


def kind_of(name: str) -> str:
    ext = Path(name).suffix.lower()
    if ext == ".md":
        return "md"
    if ext in TEXT_EXT:
        return "text"
    if ext in (".csv", ".tsv"):
        return "csv"
    if ext in IMAGE_EXT:
        return "image"
    if ext == ".pdf":
        return "pdf"
    if ext == ".eml":
        return "eml"
    if ext == ".docx":
        return "docx"
    if ext in (".xlsx", ".xlsm"):
        return "xlsx"
    if ext == ".ics":
        return "ics"
    return "other"


def read_text(p: Path) -> str:
    """UTF-8(BOM 포함) → 안 되면 한글 Windows(cp949) 로 읽는다."""
    data = p.read_bytes()
    for enc in ("utf-8-sig", "cp949"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


class _HtmlText(HTMLParser):
    """메일 HTML 본문 → 글자 (줄바꿈 정도만 살림)"""
    BLOCK = {"p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "table"}

    def __init__(self):
        super().__init__()
        self.out: list[str] = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self.skip += 1
        elif tag in self.BLOCK:
            self.out.append("\n")

    def handle_endtag(self, tag):
        if tag in ("script", "style"):
            self.skip = max(0, self.skip - 1)
        elif tag in self.BLOCK:
            self.out.append("\n")

    def handle_data(self, data):
        if not self.skip:
            self.out.append(data)

    def text(self) -> str:
        t = "".join(self.out)
        t = re.sub(r"[ \t\r\f\v]+", " ", t)
        return re.sub(r"\n\s*\n+", "\n\n", t).strip()


def parse_eml(p: Path) -> dict:
    msg = BytesParser(policy=policy.default).parse(p.open("rb"))
    body = msg.get_body(preferencelist=("plain", "html"))
    text = ""
    if body is not None:
        try:
            text = body.get_content()
        except (LookupError, UnicodeDecodeError):
            text = body.get_payload(decode=True).decode("utf-8", errors="replace")
        if body.get_content_type() == "text/html":
            h = _HtmlText()
            h.feed(text)
            text = h.text()
    attachments = [a.get_filename() or "(이름 없음)" for a in msg.iter_attachments()]
    return {"subject": str(msg.get("subject") or ""), "from": str(msg.get("from") or ""), "to": str(msg.get("to") or ""),
            "date": str(msg.get("date") or ""), "body": text.strip(), "attachments": attachments}


def docx_markdown(p: Path) -> tuple[str, str]:
    """Word 문서 → (제목 추정, md 글). 글자 모양·그림은 빼고 제목·문단·목록·표만."""
    try:
        import docx
    except ImportError as e:  # 선택 부품 (requirements-optional.txt)
        from .export import DOCX_MISSING
        raise RuntimeError(DOCX_MISSING) from e
    d = docx.Document(str(p))
    out: list[str] = []
    title = (d.core_properties.title or "").strip()
    body = d.element.body
    for child in body.iterchildren():
        tag = child.tag.rsplit("}", 1)[-1]
        if tag == "p":
            para = docx.text.paragraph.Paragraph(child, d)
            txt = para.text.strip()
            if not txt:
                continue
            style = (para.style.name if para.style is not None else "") or ""
            m = re.match(r"(?:Heading|제목)\s*(\d)", style)
            if m:
                level = min(3, int(m.group(1)))
                out.append("#" * level + " " + txt)
                title = title or txt
            elif style.lower().startswith(("list", "목록")):
                out.append("- " + txt)
            else:
                out.append(txt)
        elif tag == "tbl":
            table = docx.table.Table(child, d)
            rows = [[c.text.strip().replace("\n", " ").replace("|", "\\|") for c in r.cells] for r in table.rows]
            if rows:
                n = max(len(r) for r in rows)
                rows = [r + [""] * (n - len(r)) for r in rows]
                out.append("| " + " | ".join(rows[0]) + " |")
                out.append("|" + "---|" * n)
                out += ["| " + " | ".join(r) + " |" for r in rows[1:]]
        out.append("")
    if not title:
        title = next((x for x in out if x.strip()), "")[:60]
    return title.lstrip("# ").strip(), "\n".join(out).strip() + "\n"


def csv_rows(p: Path, limit: int = CSV_MAX_ROWS) -> list[list[str]]:
    text = read_text(p)
    try:
        dialect = csv.Sniffer().sniff(text[:4096], delimiters=",\t;")
    except csv.Error:
        dialect = csv.excel_tab if p.suffix.lower() == ".tsv" else csv.excel
    return [row for _, row in zip(range(limit), csv.reader(io.StringIO(text), dialect))]


def rows_markdown(rows: list[list[str]]) -> str:
    if not rows:
        return ""
    n = max(len(r) for r in rows)
    esc = lambda s: s.replace("|", "\\|").replace("\n", " ")  # noqa: E731
    rows = [[esc(c) for c in r] + [""] * (n - len(r)) for r in rows]
    return "\n".join(["| " + " | ".join(rows[0]) + " |", "|" + "---|" * n] + ["| " + " | ".join(r) + " |" for r in rows[1:]]) + "\n"


class Inbox:
    def __init__(self, store):
        self.store = store

    @property
    def dir(self) -> Path:
        return self.store.root / "inbox"

    def path(self, name: str) -> Path:
        name = OS.nfc(name or "")
        if not name or "/" in name or "\\" in name or name.startswith(".") or name in ("..",):
            raise InboxError("잘못된 파일 이름입니다")
        p = self.dir / name
        if not p.is_file():
            # 맥에서 NFD 로 들어온 파일 이름도 찾는다
            p = next((x for x in self.dir.iterdir() if x.is_file() and OS.nfc(x.name) == name), p) if self.dir.is_dir() else p
        if not p.is_file():
            raise InboxError("inbox 에 그 파일이 없습니다 (옮겨졌거나 지워졌을 수 있음)", 404)
        return p

    def count(self) -> int:
        return sum(1 for p in self.dir.iterdir() if p.is_file() and not p.name.startswith(".")) if self.dir.is_dir() else 0

    # ---------- 목록 · 미리 보기 ----------
    def title_guess(self, p: Path, kind: str) -> str:
        try:
            if kind == "md":
                meta, body = M.split_frontmatter(read_text(p))
                t = str(meta.get("title") or "").strip()
                if not t:
                    hm = re.search(r"^#{1,3}\s+(.+)$", body, re.M)
                    t = hm.group(1).strip() if hm else ""
                return t or p.stem
            if kind == "eml":
                return parse_eml(p)["subject"] or p.stem
            if kind == "docx":
                return docx_markdown(p)[0] or p.stem
        except Exception:  # noqa: BLE001 - 깨진 파일이어도 목록은 보여야 함
            pass
        return OS.nfc(p.stem)

    def items(self) -> list[dict]:
        if not self.dir.is_dir():
            return []
        out = []
        for p in self.dir.iterdir():
            if not p.is_file() or p.name.startswith("."):
                continue
            kind = kind_of(p.name)
            st = p.stat()
            snippet = ""
            if kind in ("md", "text"):
                try:
                    snippet = M.first_sentence(M.split_frontmatter(read_text(p))[1], 120)
                except OSError:
                    pass
            out.append({"name": OS.nfc(p.name), "kind": kind, "size": st.st_size, "mtime": st.st_mtime,
                        "title": self.title_guess(p, kind), "snippet": snippet})
        out.sort(key=lambda x: x["mtime"], reverse=True)
        return out

    def preview(self, name: str) -> dict:
        p = self.path(name)
        kind = kind_of(p.name)
        res = {"name": OS.nfc(p.name), "kind": kind, "size": p.stat().st_size, "mtime": p.stat().st_mtime,
               "title": self.title_guess(p, kind), "url": "/api/inbox/file/" + OS.nfc(p.name)}
        try:
            if kind == "md":
                res["markdown"] = M.split_frontmatter(read_text(p))[1][:PREVIEW_MAX_CHARS]
            elif kind == "text":
                res["text"] = read_text(p)[:PREVIEW_MAX_CHARS]
            elif kind == "csv":
                res["rows"] = csv_rows(p)
            elif kind == "eml":
                res["eml"] = parse_eml(p)
            elif kind == "docx":
                res["markdown"] = docx_markdown(p)[1][:PREVIEW_MAX_CHARS]
            elif kind == "xlsx":
                from .sheets import read_sheets, SheetError
                try:
                    res["sheets"] = read_sheets(p)["sheets"]
                except SheetError as e:
                    res["error"] = str(e)
            elif kind == "ics":
                from .icsimport import events
                res["events"] = events(read_text(p))
        except Exception as e:  # noqa: BLE001
            res["error"] = f"미리 보기를 만들지 못했습니다: {e}"
        return res

    # ---------- 처리 ----------
    def _discard(self, p: Path) -> str:
        dest_dir = self.store.root / ".trash" / "inbox"
        dest_dir.mkdir(parents=True, exist_ok=True)
        dest = self.store._unique(dest_dir, f"{M.now().strftime('%Y%m%d%H%M%S')}_{p.name}")
        shutil.move(str(p), dest)
        parts = p.with_name(p.name + ".나눔")  # 나눠서 백업해 둔 조각 폴더도 함께 (inbox 에 홀로 남지 않게)
        if parts.is_dir():
            shutil.move(str(parts), self.store._unique(dest_dir, Path(dest).name + ".나눔"))
        return self.store.rel(dest)

    def discard(self, name: str) -> dict:
        return {"trashed": self._discard(self.path(name))}

    def _attach(self, p: Path) -> dict:
        data = p.read_bytes()
        if kind_of(p.name) == "image":
            return self.store.save_asset(p.name, data, None) | {"image": True}
        return self.store.save_attachment(p.name, data, None)

    def content_md(self, p: Path, include_text: bool = True) -> tuple[str, str]:
        """옮길 때의 (새 문서 본문, 첨부 링크 줄). md·글은 본문으로, 그 밖은 원본을 첨부로 넣고 뽑은 글을 덧붙인다."""
        kind = kind_of(p.name)
        if kind == "md":
            return M.split_frontmatter(read_text(p))[1].strip() + "\n", ""
        if kind == "text":
            t = read_text(p).strip()
            return (f"```\n{t}\n```\n" if p.suffix.lower() in (".json", ".xml", ".yaml", ".yml", ".py", ".js", ".sql") else t + "\n"), ""
        att = self._attach(p)
        label = OS.nfc(p.name)  # 링크 글자는 원래 파일 이름 (그림은 assets/ 에 시각이 붙은 이름으로 저장됨)
        link = f"![{label}]({att['link']})" if att.get("image") else f"\U0001F4BE 원본: [{label}]({att['link']})"
        if not include_text:
            return link + "\n", link
        if kind == "csv":
            return link + "\n\n" + rows_markdown(csv_rows(p)), link
        if kind == "eml":
            e = parse_eml(p)
            head = [f"- 보낸 사람: {e['from']}", f"- 받는 사람: {e['to']}", f"- 날짜: {e['date']}"]
            if e["attachments"]:
                head.append("- 메일 첨부: " + ", ".join(e["attachments"]))
            return link + "\n\n" + "\n".join(head) + "\n\n" + e["body"] + "\n", link
        if kind == "docx":
            return link + "\n\n" + docx_markdown(p)[1], link
        return link + "\n", link

    def move(self, name: str, title: str = "", tags: list[str] | None = None, status: str = "", include_text: bool = True) -> dict:
        """기록으로 옮기기: notes/ 에 새 문서(제목·태그·상태), 본문은 내용(+원본 첨부). inbox 파일은 .trash/inbox/ 로."""
        p = self.path(name)
        title = (title or "").strip() or self.title_guess(p, kind_of(p.name))
        body, _ = self.content_md(p, include_text)
        d = self.store.create("빈문서", title)
        saved = self.store.save(d["id"], {"body": body, "tags": [t for t in (tags or []) if t.strip()], "status": status or ""})
        self._discard(p)
        return saved

    def to_daily(self, name: str) -> dict:
        """일지에 붙이기: 오늘 일지 메모로. 글은 앞부분(20줄)을, 그 밖은 원본을 첨부하고 링크를."""
        p = self.path(name)
        kind = kind_of(p.name)
        if kind in ("md", "text"):
            lines = [ln for ln in M.split_frontmatter(read_text(p))[1].strip().split("\n") if ln.strip()][:20]
            text = f"[{self.title_guess(p, kind)}] " + "\n".join(lines) if lines else self.title_guess(p, kind)
        elif kind == "eml":
            e = parse_eml(p)
            att = self._attach(p)
            body_lines = [ln for ln in e["body"].split("\n") if ln.strip()][:10]
            text = f"메일: {e['subject']} ({e['from']}) [원본]({att['link']})" + ("\n" + "\n".join(body_lines) if body_lines else "")
        else:
            att = self._attach(p)
            label = OS.nfc(p.name)
            text = (f"![{label}]({att['link']})" if att.get("image") else f"\U0001F4BE [{label}]({att['link']})")
        r = self.store.add_memo(text)
        self._discard(p)
        return r

    def ics_to_daily(self, name: str, picks: list[int], prep_todo: bool = False) -> dict:
        """일정 파일의 고른 일정을 그날 일지에 (원본은 첨부로 남기고 inbox 파일은 .trash/inbox/ 로)."""
        p = self.path(name)
        r = ics_to_daily(self.store, read_text(p), picks, prep_todo, attach=lambda: self._attach(p))
        r["trashed"] = self._discard(p)
        return r

    def open(self, name: str) -> dict:
        OS.open_path(self.path(name))
        return {"ok": True}

    def open_folder(self) -> dict:
        """inbox 폴더를 탐색기(Finder)로 연다 (없으면 만든다)."""
        self.dir.mkdir(parents=True, exist_ok=True)
        OS.open_path(self.dir)
        return {"path": str(self.dir.resolve())}

    UPLOAD_MAX_BYTES = 200 * 1024 * 1024

    def add(self, filename: str, data: bytes) -> dict:
        """앱 화면에 끌어다 놓은 파일을 inbox 에 넣는다. 같은 이름이 있으면 `이름(2).확장자`. 실행 파일·폴더 이름은 막음."""
        from .store import EXEC_EXT
        name = M.INVALID_CHARS.sub("", OS.nfc(Path(filename or "").name)).strip()
        if not name or name.startswith("."):
            raise InboxError("파일 이름이 비어 있거나 숨김 파일입니다")
        if Path(name).suffix.lower() in EXEC_EXT:
            raise InboxError(f"실행 파일은 inbox 에 넣지 않습니다: {name}")
        if len(data) > self.UPLOAD_MAX_BYTES:
            raise InboxError(f"파일이 너무 큽니다 ({len(data) / 1048576:.0f}MB, 200MB까지): {name}")
        self.dir.mkdir(parents=True, exist_ok=True)
        p = self.store._unique(self.dir, name)
        p.write_bytes(data)
        return {"name": OS.nfc(p.name), "kind": kind_of(p.name), "size": len(data)}

    def file(self, name: str) -> tuple[Path, str]:
        p = self.path(name)
        return p, mimetypes.guess_type(p.name)[0] or "application/octet-stream"


def ics_to_daily(store, text: str, picks: list[int], prep_todo: bool, attach=None, link_path=None, source_doc: dict | None = None) -> dict:
    """고른 일정(번호)을 날짜별 일지 `## 메모` 에 `- 14:00~15:00 [일정] 제목 …` 으로. prep_todo 면 `## 할 일` 에 `준비` 할 일(마감 = 일정 날)도.
    source_doc: .ics 가 링크된 노트 → 그 노트를 '출처'로 링크 (그 일지 자신이면 링크 없음).
    attach(): 원본을 attachments/ 에 넣고 {'rel'} 을 돌려줌 (inbox 에서 올 때). link_path: 이미 기록 안에 있는 원본 파일 경로.
    같은 날·시간·제목의 [일정] 줄(준비 할 일)이 이미 있으면 건너뛴다 (출처가 달라도)."""
    from .icsimport import daily_line, event_key, events, prep_key, prep_line, same_event
    evs = events(text)
    chosen = [evs[i] for i in sorted(set(picks)) if 0 <= i < len(evs)]
    if not chosen:
        raise InboxError("옮길 일정을 고르세요")
    src = None
    if attach:
        src = store.root / attach()["rel"]
    elif link_path:
        src = link_path
    added, skipped, days = 0, 0, []
    for ev in chosen:
        d = store.daily(ev["date"], create=True)
        here = (store.root / d["path"]).parent
        own = bool(source_doc) and source_doc["id"] == d["id"]  # .ics 가 그 일지 자신에 있던 것
        source = (source_doc.get("title") or "", M.rel_link(here, store.root / source_doc["path"])) if source_doc and not own else None
        link = M.rel_link(here, src) if src and not source and not own else ""
        key, pk = event_key(ev), prep_key(ev)
        r = store.append_daily(ev["date"], "메모", [daily_line(ev, link, source)], same=lambda a, k=key: same_event(a, k))
        if prep_todo:
            r2 = store.append_daily(ev["date"], "할 일", [prep_line(ev, source)],
                                    same=lambda a, k=pk: a == k or a.startswith(k + " ") or a.startswith(k.replace("[ ]", "[x]", 1) + " "))
            added += r2["added"]
        added += r["added"]
        skipped += r["skipped"]
        days.append({"date": ev["date"], "id": r["id"], "title": r["title"]})
    return {"added": added, "skipped": skipped, "days": days}
