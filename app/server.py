"""FastAPI 서버: API + 정적 UI + records 파일 제공."""
from __future__ import annotations

import datetime as dt
import difflib
import logging
import mimetypes
import os
import re
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import config as C
from . import mdfile as M
from . import notememo as NM
from . import osutil as OS
from .periodfilter import clean_tags, rename_tags
from .store import Store, StoreError

STATIC = Path(__file__).resolve().parent / "static"
log = logging.getLogger("record_app")

# Windows 레지스트리에 .js 가 text/plain 으로 잡혀 있으면 모듈 스크립트가 막힌다
for _ext, _type in ((".js", "text/javascript"), (".mjs", "text/javascript"), (".css", "text/css"),
                    (".svg", "image/svg+xml"), (".md", "text/markdown; charset=utf-8")):
    mimetypes.add_type(_type, _ext)


class CreateReq(BaseModel):
    template: str = "빈문서"
    title: str = ""
    folder: str = "notes"


class SaveReq(BaseModel):
    title: str | None = None
    body: str | None = None
    memos: list[dict] | None = None  # 노트 메모 전체 (app/notememo.py)
    tags: list[str] | None = None
    summary: str | None = None
    type: str | None = None
    status: str | None = None
    base_mtime: float | None = None
    force: bool = False
    reason: str | None = None  # 로컬 기록: replace_all(모두 바꾸기) 등이면 바뀌기 전 판을 꼭 남김


class OpenReq(BaseModel):
    target: str
    doc_id: str | None = None
    reveal: bool = False


class ImportantReq(BaseModel):
    value: bool


class ExportReq(BaseModel):
    format: str  # pdf | docx | odt
    header: bool = False
    html: str = ""  # pdf: 화면에 그려진 본문 HTML (코드 색상 포함)
    theme_css: str = ""
    path: str | None = None  # 주면 저장 창 없이 그 경로에 저장 (시험·같은 곳 다시 저장용, 절대경로만)


class BulkReq(BaseModel):
    ids: list[str]
    action: str  # status | tag_add | tag_remove | important | delete
    value: str | bool | None = None


class TagChange(BaseModel):
    id: str
    add: list[str] = []
    remove: list[str] = []


class TagChangesReq(BaseModel):
    changes: list[TagChange]


class ExportManyReq(BaseModel):
    ids: list[str]
    format: str  # pdf | docx | odt
    header: bool = False
    page_break: bool = True  # 문서마다 새 쪽
    htmls: dict[str, str] = {}  # pdf: 문서별 화면 HTML
    theme_css: str = ""
    name: str = ""  # 저장 창의 기본 이름
    path: str | None = None


class FilesReq(BaseModel):
    rels: list[str]


class MergeReq(BaseModel):
    sources: list[str]
    target: str


class PickReq(BaseModel):
    kind: str = "file"  # file | folder
    initial: str | None = None
    multiple: bool = False  # 파일 여러 개 (응답 paths)


class NewFileReq(BaseModel):
    kind: str             # docx·xlsx·pptx·txt·csv·drawio · tpl:<양식 파일 이름> · folder
    name: str
    location: str = "attachments"  # attachments 또는 이 PC 폴더 전체 경로


class NewFileUndoReq(BaseModel):
    path: str
    mtime: float
    size: int = 0


class SettingsReq(BaseModel):
    records_dir: str | None = None
    show_summary: bool | None = None
    open_browser: bool | None = None
    auto_symbols: bool | None = None  # 글을 칠 때 --> 를 → 로 (이 PC)
    code_theme: str | None = None
    ui_theme: str | None = None
    update_check: bool | None = None
    update_mode: str | None = None
    doc_style: dict | None = None
    doc_styles_user: list | None = None  # 내 스타일 (이름 붙여 저장한 문서 스타일, 이 PC)
    pinned_tags: list[str] | None = None  # 사이드바에 늘 보이게 고정한 태그·사람 (이 PC)
    pinned_people: list[str] | None = None
    period_exclude: list[str] | None = None  # 기간 정리 기본 제외 태그 (이 PC)
    link_dates: dict | None = None  # 링크 날짜 표시 {inline: off|updated|both, format: date|relative, newer_mark: bool} (이 PC)
    link_icons: dict | None = None  # 본문 링크 앞 아이콘 {notes: bool, web: bool} (이 PC)
    link_style: dict | None = None  # 본문 링크 모양 {color: bool, underline: solid|soft|none} (이 PC)


class PersonCardReq(BaseModel):
    name: str
    company: str = ""
    dept: str = ""
    position: str = ""
    phone: str = ""
    email: str = ""
    google: str = ""
    aliases: list[str] = []
    body: str = ""


class LinkCopyReq(BaseModel):
    target: str
    confirm: bool = False  # 큰 파일(20MB 넘음)도 복사


class SplitReq(BaseModel):
    target: str               # 링크 주소(문서 기준) 또는 기록 폴더 기준 경로
    doc_id: str | None = None


class WebPdfReq(BaseModel):
    url: str
    title: str = ""  # 페이지 제목을 못 읽을 때 쓸 이름 (링크 글자)


class IcsPickReq(BaseModel):
    picks: list[int]  # 고른 일정 번호 (목록 순서)
    prep_todo: bool = False
    target: str = ""  # 문서에 링크된 .ics (inbox 가 아닐 때)
    doc_id: str = ""


class PeopleImportReq(BaseModel):
    entries: list[dict]


class InboxMoveReq(BaseModel):
    title: str = ""
    tags: list[str] = []
    status: str = ""
    include_text: bool = True


class TodoPrioReq(BaseModel):
    line: int
    text: str
    mark: str = ""


class TodoRepeatReq(BaseModel):
    line: int
    text: str
    rule: str = ""


class TodoWaitReq(BaseModel):
    line: int
    text: str
    since: str = ""  # 기다리기 시작한 날 (비우면 지움)


class TodoTextReq(BaseModel):
    line: int
    text: str
    new_text: str


class TodoDueReq(BaseModel):
    line: int
    text: str
    due: str = ""


class MemoDoneReq(BaseModel):
    done: bool


class MemoTodoUndoReq(BaseModel):
    todo_id: str
    line: int
    text: str
    made_heading: bool = False


class MemoReq(BaseModel):
    text: str
    doc_id: str = ""  # 비우면 오늘 일지


class GcalReq(BaseModel):
    name: str | None = None
    url: str | None = None
    color: str | None = None
    show: bool | None = None


class WeeklyReq(BaseModel):
    date: str = ""
    regenerate: bool = False


class PeriodReq(BaseModel):
    kind: str = "week"  # week · month · range
    date: str = ""
    start: str = ""
    end: str = ""
    tag: str = ""  # 예전 방식 (include 하나)
    include: list[str] | None = None  # 포함 태그: 하나라도 있으면
    exclude: list[str] | None = None  # 제외 태그. None 이면 설정의 기본 제외, [] 면 이번에만 풀기
    regenerate: bool = False


class LinksReq(BaseModel):
    targets: list[str]


class TodoReq(BaseModel):
    line: int
    text: str
    checked: bool


class RestoreReq(BaseModel):
    path: str


class SourceAddReq(BaseModel):
    name: str = ""
    url: str = ""
    branch: str = ""


class ExtMdReq(BaseModel):
    target: str = ""
    doc_id: str | None = None
    base: str = ""
    path: str = ""


class GuideReq(BaseModel):
    rel: str


class SourceCopyReq(BaseModel):
    path: str


class SourceCopyManyReq(BaseModel):
    paths: list[str]


class BackupSettingsReq(BaseModel):
    remote: str | None = None
    branch: str | None = None
    auto: str | None = None


def create_app(cfg: dict | None = None) -> FastAPI:
    cfg = cfg or C.load()
    store = Store(cfg["records_dir"])
    info = store.init()
    if info["recovered_links"]:
        print(f"[시작] 끊긴 문서 링크 {info['recovered_links']}개 파일 복구")
    from .views import Views
    views = Views(store.root)
    store.view_counts = views.range_counts  # 주간 정리 '이번 주 자주 본 문서'

    @asynccontextmanager
    async def lifespan(_app):
        yield
        store.close()
        views.close()

    from .backup import AUTO_INTERVAL, MAX_FILE_BYTES, Backup, BackupError, classify
    from .updater import Updater, UpdateError, local_info
    updater = Updater(cfg)
    app_version = local_info()  # 실행 중인 버전 (업데이트 뒤에는 다시 시작하므로 한 번만 계산)
    backup = Backup(store.root, cfg, store.lock)
    backup.start_auto()

    app = FastAPI(title="업무기록앱", lifespan=lifespan)
    app.state.store = store
    app.state.cfg = cfg

    @app.exception_handler(Exception)
    async def _any_err(req: Request, exc: Exception):
        # 예상 못 한 오류는 logs/server.log 에 남기고 화면에는 짧게
        log.exception("처리 중 오류: %s %s", req.method, req.url.path)
        return JSONResponse({"detail": f"서버 오류: {type(exc).__name__}: {exc}"}, status_code=500)

    @app.exception_handler(StoreError)
    async def _store_err(_req: Request, exc: StoreError):
        return JSONResponse({"detail": str(exc)}, status_code=exc.status)

    from .contacts import ContactError, Contacts, suggest_name
    contacts = Contacts(store.root)  # 사람 카드 (records/people/)
    from .related import Related
    related = Related(store)  # 링크 미리 보기 · 비슷한 문서

    @app.exception_handler(ContactError)
    async def _contact_err(_req: Request, exc: ContactError):
        return JSONResponse({"detail": str(exc)}, status_code=exc.status)

    # ---------- 문서 ----------
    @app.get("/api/docs")
    def list_docs(q: str = "", tags: str = "", tag_mode: str = "and", types: str = "", folder: str = "all",
                  date_from: str = "", date_to: str = "", sort: str = "updated", statuses: str | None = None,
                  important: bool = False):
        SEP = "\x1f"  # 여러 값 구분자 (statuses는 빈 값 = 상태 없음도 유지)
        split = lambda s: [x for x in s.split(SEP) if x] if s else []  # noqa: E731
        by_view = sort in ("views", "viewed")
        res = store.list_docs(q=q, tags=split(tags), tag_mode=tag_mode, types=split(types), folder=folder,
                              date_from=date_from, date_to=date_to, sort="updated" if by_view else sort,
                              statuses=None if statuses is None else statuses.split(SEP), important=important)
        vs = views.summary()
        for it in res["items"]:
            v = vs.get(it["id"])
            it["views30"] = v["n30"] if v else 0
            it["last_view"] = v["last"] if v else ""
        if sort == "views":  # 자주 본 순: 최근 30일 횟수 → 같으면 최근 본 순 (안정 정렬이라 그다음은 수정일순)
            res["items"].sort(key=lambda it: (it["views30"], it["last_view"]), reverse=True)
        elif sort == "viewed":  # 최근 본 순: 본 적 없는 문서는 뒤로
            res["items"].sort(key=lambda it: it["last_view"], reverse=True)
        res["folders"] = store.folder_counts()
        return res

    @app.get("/api/docs/{did}")
    def get_doc(did: str):
        d = store.get_doc(did)
        d["views"] = views.stats(did)
        return d

    @app.get("/api/docs/{did}/peek")
    def peek_doc(did: str):
        """링크에 마우스를 올렸을 때: 제목·상태·태그·요약·앞부분·남은 할 일"""
        return related.peek(did)

    @app.post("/api/peek")
    def peek_href(req: OpenReq):
        return {"doc": related.peek_href(req.target, req.doc_id)}

    @app.get("/api/link-title")
    def link_title(url: str):
        """웹 주소의 페이지 제목 (붙여넣은 주소를 [제목](주소) 로). 못 가져오면 title=None"""
        from . import linktitle
        return {"url": url, "title": linktitle.fetch_title(url)}

    @app.get("/api/docs/{did}/similar")
    def similar_docs(did: str, limit: int = 5):
        """링크는 없지만 내용이 비슷한 문서"""
        return {"items": related.similar(did, limit=max(1, min(limit, 20)))}

    @app.post("/api/docs/{did}/view")
    def view_doc(did: str):
        """화면에서 3초 넘게 본 문서 (30분 안에 다시 보면 세지 않음)"""
        store.path_of(did)  # 없는 문서면 404
        counted = views.record(did)
        return {"counted": counted, "views": views.stats(did)}

    @app.get("/api/morning")
    def morning(date: str = ""):
        """어제 한 일 · 오늘 할 일 (아침 정리)"""
        try:
            return store.morning(date or None)
        except ValueError as e:
            raise HTTPException(400, "날짜는 2026-11-27 형식이어야 합니다") from e

    @app.get("/api/views")
    def views_overview(stale_days: int = 30, top: int = 5):
        """오늘 보기·Ctrl+P: 자주 보는 문서(일지·주간 정리 빼고), 오래 안 본 진행 중 문서, 문서별 점수"""
        from .store import is_special_doc as skip
        vs = views.summary()
        docs = store.list_docs(sort="updated")["items"]
        frequent = sorted((d | {"views30": vs[d["id"]]["n30"], "last_view": vs[d["id"]]["last"]}
                           for d in docs if d["id"] in vs and vs[d["id"]]["n30"] > 0 and not skip(d)),
                          key=lambda d: (d["views30"], d["last_view"]), reverse=True)[:top]
        cut = (dt.datetime.now() - dt.timedelta(days=stale_days)).isoformat(timespec="seconds")
        stale = []
        for d in docs:
            if d["status"] != "진행":
                continue
            last = max(vs.get(d["id"], {}).get("last", ""), d["updated"] or "")  # 본 때·고친 때 중 늦은 것
            if last and last < cut:
                stale.append(d | {"last_touch": last})
        stale.sort(key=lambda d: d["last_touch"])
        return {"frequent": frequent, "stale": stale, "scores": {k: v["score"] for k, v in vs.items() if v["score"] > 0}}

    @app.post("/api/docs")
    def create_doc(req: CreateReq):
        return store.create(req.template, req.title, req.folder)

    @app.put("/api/docs/{did}")
    def save_doc(did: str, req: SaveReq):
        data = {k: v for k, v in req.model_dump().items() if v is not None}
        return store.save(did, data)

    @app.put("/api/docs/{did}/important")
    def set_important(did: str, req: ImportantReq):
        return store.set_important(did, req.value)

    @app.post("/api/docs/{did}/links/check")
    def check_links(did: str, req: LinksReq):
        return store.check_links(did, req.targets[:2000])

    # 링크 날짜 (화면에만 표시): 링크한 노트·파일·폴더의 생성일·수정일, 이 노트보다 나중에 바뀌었는지
    @app.post("/api/docs/{did}/links/info")
    def links_info(did: str, req: LinksReq):
        return store.links_info(did, req.targets[:300])

    # 연결 전체 보기: 참조하는 문서 · 참조하는 문서 · 파일·폴더 (문서 메뉴 ⋯ → 연결 전체 보기)
    @app.get("/api/docs/{did}/relations")
    def relations(did: str, images: bool = False, web: bool = False):
        return store.relations(did, images=images, web=web)

    @app.post("/api/docs/{did}/links/copy")
    def copy_link(did: str, req: LinkCopyReq, request: Request):
        """링크된 바깥 파일의 사본을 attachments/ 에 (링크 아래 '💾' 줄은 화면이 넣는다)"""
        _local_only(request)
        r = store.copy_link_target(req.target, did, req.confirm)
        if not r.get("need_confirm"):
            log.info("링크 사본 %s → %s%s", req.target, r["rel"], " (같은 사본 다시 씀)" if r["reused"] else "")
        return r

    # ---------- 큰 파일 나눠서 백업 (app/split.py) ----------
    def _split_path(req: SplitReq) -> Path:
        p = store.resolve_target(req.target, req.doc_id)
        try:
            rel = p.resolve().relative_to(store.root.resolve())
        except ValueError:
            raise HTTPException(400, "기록 폴더 안의 파일만 나눌 수 있습니다 (밖의 파일은 백업되지 않음 — 먼저 [사본 첨부])") from None
        if rel.parts and rel.parts[0] in (".git", ".index", ".trash"):
            raise HTTPException(400, "이 위치의 파일은 나눌 수 없습니다")
        return p

    def _split_out(r: dict, req: SplitReq) -> dict:
        p = r.pop("path", None) or r.pop("dir")
        base = store.path_of(req.doc_id).parent if req.doc_id else store.root
        return r | {"rel": store.rel(p), "link": M.rel_link(base, p), "name_out": p.name}

    @app.post("/api/split/info")
    def split_info(req: SplitReq):
        from . import split as SP
        p = _split_path(req)
        try:
            return SP.info(p) | {"rel": store.rel(p), "limit": MAX_FILE_BYTES}
        except SP.SplitError as e:
            raise HTTPException(400, str(e)) from None

    @app.post("/api/split")
    def split_file(req: SplitReq, request: Request):
        """큰 파일을 같은 폴더의 <이름>.나눔/ 에 90MB 조각으로 (원본은 그대로, 조각이 노트 백업에 들어감)"""
        from . import split as SP
        _local_only(request)
        p = _split_path(req)
        try:
            r = SP.split(p)
        except SP.SplitError as e:
            raise HTTPException(400, str(e)) from None
        log.info("나눔 %s → %s조각", store.rel(p), r["parts"])
        return _split_out(r, req)

    @app.post("/api/split/join")
    def split_join(req: SplitReq, request: Request):
        """조각 폴더 → 원래 파일을 폴더 옆에 되살림 (SHA-256 확인)"""
        from . import split as SP
        _local_only(request)
        d = _split_path(req)
        if d.is_file() and d.name == SP.MANIFEST:
            d = d.parent
        try:
            r = SP.join(d)
        except SP.SplitError as e:
            raise HTTPException(400, str(e)) from None
        log.info("나눔 되살림 %s", store.rel(r["path"]))
        return _split_out(r, req)

    @app.post("/api/docs/{did}/links/webpdf")
    def web_pdf(did: str, req: WebPdfReq, request: Request):
        """링크된 웹페이지를 PDF 로 attachments/ 에 (링크 아래 '💾' 줄은 화면이 넣는다)"""
        _local_only(request)
        from . import webpdf
        store.path_of(did)  # 없는 문서면 만들기 전에 멈춤
        try:
            name, data, was_pdf = webpdf.save(req.url, req.title)
        except webpdf.WebPdfError as e:
            raise HTTPException(400, str(e)) from None
        r = store.save_attachment(name, data, did)
        log.info("웹페이지 PDF → %s", r["rel"])
        return r | {"size": len(data), "was_pdf": was_pdf}

    @app.get("/api/links/broken")
    def broken_links():
        return store.broken_links()

    @app.get("/api/daily")
    def get_daily(date: str = "", create: bool = False):
        d = store.daily(date or None, create=create)
        return {"doc": d, "memos": store.daily_memos(d["body"]) if d else []}

    @app.post("/api/daily/memo")
    def add_memo(req: MemoReq):
        return store.add_memo(req.text, req.doc_id)

    @app.post("/api/weekly")
    def weekly(req: WeeklyReq):
        return store.period("week", req.date or None, regenerate=req.regenerate, exclude=clean_tags(cfg.get("period_exclude")))

    @app.post("/api/period")
    def period(req: PeriodReq):
        """기간 정리: 주간 · 월간 · 직접 고른 기간(+태그)"""
        exclude = clean_tags(cfg.get("period_exclude")) if req.exclude is None else req.exclude
        return store.period(req.kind, req.date or None, req.start, req.end, req.tag, req.regenerate, req.include, exclude)

    # ---------- 달력 보기 · 구글 캘린더 ----------
    from . import gcal as G

    def gcal_list() -> list[dict]:
        out = []
        for c in cfg.get("gcal") or []:
            out.append({"id": c.get("id"), "name": c.get("name") or "캘린더", "color": c.get("color") or G.COLORS[0],
                        "show": c.get("show", True) is not False, "url_masked": G.mask(c.get("url", ""))})
        return out

    def gcal_find(cid: str) -> dict:
        for c in cfg.get("gcal") or []:
            if c.get("id") == cid:
                return c
        raise HTTPException(404, "캘린더를 찾을 수 없습니다")

    def gcal_check_url(url: str) -> str:
        url = (url or "").strip()
        if url.startswith("webcal://"):
            url = "https://" + url[len("webcal://"):]
        if not re.match(r"^https://", url):
            raise HTTPException(400, "https:// 로 시작하는 iCal 주소를 넣으세요 (구글 캘린더 설정 > 캘린더 통합 > iCal 형식의 비공개 주소)")
        return url

    @app.get("/api/calendar")
    def get_calendar(date_from: str, date_to: str, q: str = "", tags: str = "", tag_mode: str = "and",
                     statuses: str | None = None, refresh: bool = False):
        SEP = "\x1f"
        split = lambda s: [x for x in s.split(SEP) if x] if s else []  # noqa: E731
        res = store.calendar(date_from, date_to, q=q, tags=split(tags), tag_mode=tag_mode,
                             statuses=None if statuses is None else statuses.split(SEP))
        a, b = dt.date.fromisoformat(res["from"]), dt.date.fromisoformat(res["to"])
        events, errors = [], []
        for c in cfg.get("gcal") or []:
            if c.get("show", True) is False or not c.get("url"):
                continue
            raw, err = G.load_events(c["url"], force=refresh)
            if err:
                errors.append({"id": c.get("id"), "name": c.get("name"), "error": err})
            for e in G.expand(raw, a, b):
                events.append(e | {"cal": c.get("id"), "color": c.get("color") or G.COLORS[0]})
        return res | {"events": events, "gcal": gcal_list(), "gcal_errors": errors}

    @app.get("/api/gcal")
    def gcal_get():
        return {"items": gcal_list(), "colors": G.COLORS}

    @app.post("/api/gcal")
    def gcal_add(req: GcalReq):
        url = gcal_check_url(req.url or "")
        if any(c.get("url") == url for c in cfg.get("gcal") or []):
            raise HTTPException(409, "이미 등록한 캘린더입니다")
        try:
            events = G.parse_ics(G.fetch(url))  # 넣기 전에 실제로 읽히는지 확인
        except G.GcalError as e:
            raise HTTPException(400, str(e)) from e
        used = {c.get("id") for c in cfg.get("gcal") or []}
        cid = next(f"c{i}" for i in range(1, 1000) if f"c{i}" not in used)
        n = len(cfg.get("gcal") or [])
        item = {"id": cid, "name": (req.name or "").strip() or f"캘린더 {n + 1}", "url": url,
                "color": req.color or G.COLORS[n % len(G.COLORS)], "show": True}
        cfg["gcal"] = list(cfg.get("gcal") or []) + [item]
        C.save(cfg)
        return {"items": gcal_list(), "added": cid, "event_count": len(events)}

    @app.put("/api/gcal/{cid}")
    def gcal_update(cid: str, req: GcalReq):
        c = gcal_find(cid)
        if req.name is not None and req.name.strip():
            c["name"] = req.name.strip()
        if req.color and re.fullmatch(r"#[0-9A-Fa-f]{6}", req.color):
            c["color"] = req.color
        if req.show is not None:
            c["show"] = req.show
        if req.url:
            url = gcal_check_url(req.url)
            try:
                G.parse_ics(G.fetch(url))
            except G.GcalError as e:
                raise HTTPException(400, str(e)) from e
            c["url"] = url
        C.save(cfg)
        return {"items": gcal_list()}

    @app.delete("/api/gcal/{cid}")
    def gcal_delete(cid: str):
        gcal_find(cid)
        cfg["gcal"] = [c for c in cfg.get("gcal") or [] if c.get("id") != cid]
        C.save(cfg)
        return {"items": gcal_list()}

    # ---------- inbox (들어온 자료) ----------
    from .inbox import Inbox, InboxError
    inbox = Inbox(store)

    def _inbox(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except InboxError as e:
            raise HTTPException(e.status, str(e)) from e

    @app.get("/api/inbox")
    def inbox_list():
        return {"items": inbox.items()}

    @app.get("/api/inbox/preview/{name}")
    def inbox_preview(name: str):
        return _inbox(inbox.preview, name)

    @app.get("/api/inbox/file/{name}")
    def inbox_file(name: str):
        p, mt = _inbox(inbox.file, name)
        return FileResponse(p, media_type=mt, headers={"Cache-Control": "no-cache", "Content-Disposition": "inline"})

    @app.post("/api/inbox/move/{name}")
    def inbox_move(name: str, req: InboxMoveReq):
        return _inbox(inbox.move, name, req.title, req.tags, req.status, req.include_text)

    @app.post("/api/inbox/daily/{name}")
    def inbox_daily(name: str):
        return _inbox(inbox.to_daily, name)

    # ---------- 일정 파일(.ics) → 일지 ----------
    from .icsimport import IcsError

    @app.exception_handler(IcsError)
    async def _ics_err(_req: Request, exc: IcsError):
        return JSONResponse({"detail": str(exc)}, status_code=400)

    @app.post("/api/inbox/ics/{name}")
    def inbox_ics(name: str, req: IcsPickReq):
        return _inbox(inbox.ics_to_daily, name, req.picks, req.prep_todo)

    def _ics_file(target: str, doc_id: str) -> Path:
        p = store.resolve_target(target, doc_id or None)
        if p.suffix.lower() != ".ics" or not p.is_file():
            raise HTTPException(404, "일정 파일(.ics)을 찾을 수 없습니다")
        return p

    @app.get("/api/ics/events")
    def ics_events(target: str, request: Request, doc_id: str = ""):
        """문서에 링크된 .ics 의 일정 목록 (+ 구글 캘린더 '새 일정' 주소)"""
        _local_only(request)
        from .icsimport import events
        from .inbox import read_text
        p = _ics_file(target, doc_id)
        return {"name": p.name, "events": events(read_text(p))}

    @app.post("/api/ics/to-daily")
    def ics_to_daily(req: IcsPickReq, request: Request):
        """링크된 .ics 의 고른 일정을 그날 일지에, 그 노트를 출처로 링크해서 (초대장은 그 노트에 이미 있음).
        노트 없이 기록 폴더 밖 파일이면 attachments/ 에 사본을 두고 링크"""
        _local_only(request)
        from .inbox import ics_to_daily as to_daily
        from .inbox import read_text
        p = _ics_file(req.target, req.doc_id)
        src_doc = store.get_doc(req.doc_id) if req.doc_id else None
        inside = p.resolve().is_relative_to(store.root.resolve())
        attach = None if inside or src_doc else (lambda: store.save_attachment(p.name, p.read_bytes(), None))
        return _inbox(to_daily, store, read_text(p), req.picks, req.prep_todo, attach=attach, link_path=p if inside else None, source_doc=src_doc)

    @app.post("/api/inbox/open-folder")
    def inbox_open_folder(request: Request):
        _local_only(request)
        return _inbox(inbox.open_folder)

    @app.post("/api/inbox/upload")
    def inbox_upload(files: list[UploadFile] = File(...)):
        """화면에 끌어다 놓은 파일들을 inbox 에. 못 넣은 파일은 errors 로 (나머지는 넣음)"""
        added, errors = [], []
        for f in files:
            try:
                added.append(inbox.add(f.filename or "", f.file.read()))
            except InboxError as e:
                errors.append(str(e))
        log.info("inbox 에 넣음 %d개%s", len(added), f" (못 넣음 {len(errors)})" if errors else "")
        return {"added": added, "errors": errors}

    @app.post("/api/inbox/open/{name}")
    def inbox_open(name: str, request: Request):
        _local_only(request)
        return _inbox(inbox.open, name)

    @app.delete("/api/inbox/{name}")
    def inbox_discard(name: str):
        return _inbox(inbox.discard, name)

    @app.get("/api/people")
    def people():
        """문서에 나온 @이름 + 사람 카드만 있는 사람(문서 0개). 카드가 있으면 회사·부서·직함·별칭을 붙인다"""
        items = store.people()
        cards = contacts.all()
        seen = set()
        for p in items:
            seen.add(p["name"])
            c = cards.get(p["name"])
            if c:
                p["card"] = {k: c[k] for k in ("company", "dept", "position", "aliases")}
        for name, c in cards.items():
            if name not in seen:
                items.append({"name": name, "count": 0, "last": "", "card": {k: c[k] for k in ("company", "dept", "position", "aliases")}})
        return {"items": items}

    @app.get("/api/people/card")
    def person_card(name: str):
        return {"card": contacts.get(name)}

    @app.put("/api/people/card")
    def save_person_card(req: PersonCardReq):
        return {"card": contacts.save(req.name, req.model_dump(exclude={"name"}))}

    @app.delete("/api/people/card")
    def delete_person_card(name: str):
        return {"trashed": contacts.delete(name)}

    @app.post("/api/people/import/parse")
    def people_import_parse(file: UploadFile = File(...)):
        """vCard·CSV 를 읽어 카드 후보를 돌려준다 (아직 저장 안 함). match: card(카드 있음)·mention(문서에 나온 사람)·new"""
        from .contacts import parse_file
        entries = parse_file(file.filename or "", file.file.read())
        cards = contacts.all()
        mentioned = {p["name"] for p in store.people()}
        for e in entries:
            e["match"] = "card" if e["name"] in cards else "mention" if e["name"] in mentioned else "new"
        log.info("주소록 가져오기 읽음 %s: %d명", file.filename, len(entries))
        return {"entries": entries}

    @app.post("/api/people/import/apply")
    def people_import_apply(req: PeopleImportReq):
        """고른 후보로 카드를 만들거나, 이미 있으면 빈 칸만 채운다 (사람이 쓴 내용은 덮어쓰지 않음)"""
        created = filled = 0
        errors = []
        for e in req.entries:
            name = str(e.get("name") or "").strip()
            try:
                had = contacts.get(name) is not None
                data = {k: e.get(k) for k in ("company", "dept", "position", "phone", "email") if e.get(k)}
                if e.get("note"):
                    data["body"] = e["note"]
                alias = suggest_name(str(e.get("full") or ""))  # 별명(김과장)으로 만들면 본 이름(홍길동)을 별칭으로
                if alias and alias != name:
                    data["aliases"] = [alias]
                contacts.save(name, data, fill_only=had)
                created += 0 if had else 1
                filled += 1 if had else 0
            except ContactError as ex:
                errors.append(f"{name or '(이름 없음)'}: {ex}")
        return {"created": created, "filled": filled, "errors": errors}

    @app.get("/api/people/hub")
    def person_hub(name: str):
        return store.person_hub(name)

    @app.get("/api/tags/hub")
    def tag_hub(tag: str):
        return store.tag_hub(tag)

    @app.get("/api/kanban")
    def kanban(q: str = "", tags: str = "", tag_mode: str = "and", date_from: str = "", date_to: str = "",
               statuses: str | None = None, important: bool = False):
        SEP = "\x1f"
        split = lambda s: [x for x in s.split(SEP) if x] if s else []  # noqa: E731
        return store.kanban(q=q, tags=split(tags), tag_mode=tag_mode, date_from=date_from, date_to=date_to,
                            statuses=None if statuses is None else statuses.split(SEP), important=important)

    @app.get("/api/todos")
    def list_todos(q: str = "", tags: str = "", tag_mode: str = "and", date_from: str = "", date_to: str = "",
                   sort: str = "updated", statuses: str | None = None, important: bool = False, done: bool = False):
        SEP = "\x1f"
        split = lambda s: [x for x in s.split(SEP) if x] if s else []  # noqa: E731
        res = store.todos(q=q, done=done, tags=split(tags), tag_mode=tag_mode, date_from=date_from, date_to=date_to, sort=sort,
                          statuses=None if statuses is None else statuses.split(SEP), important=important)
        res["folders"] = store.folder_counts()
        return res

    @app.get("/api/callouts")
    def list_callouts(q: str = "", kinds: str = "", tags: str = "", tag_mode: str = "and", date_from: str = "", date_to: str = "",
                      statuses: str | None = None, important: bool = False):
        SEP = "\x1f"
        split = lambda s: [x for x in s.split(SEP) if x] if s else []  # noqa: E731
        return store.callouts(q=q, kinds=split(kinds) or None, tags=split(tags), tag_mode=tag_mode, date_from=date_from, date_to=date_to,
                              statuses=None if statuses is None else statuses.split(SEP), important=important)

    # 노트 메모: 모아보기 · 해결 · 할 일로 바꾸기 (문장·노트 전체 메모, notememo.py)
    @app.get("/api/note-memos")
    def list_note_memos(q: str = "", tags: str = "", tag_mode: str = "and", date_from: str = "", date_to: str = "",
                        statuses: str | None = None, important: bool = False, done: bool = False):
        SEP = "\x1f"
        split = lambda s: [x for x in s.split(SEP) if x] if s else []  # noqa: E731
        return store.note_memos(q=q, done=done, tags=split(tags), tag_mode=tag_mode, date_from=date_from, date_to=date_to,
                                statuses=None if statuses is None else statuses.split(SEP), important=important)

    @app.put("/api/docs/{did}/note-memos/{mid}/done")
    def set_memo_done(did: str, mid: str, req: MemoDoneReq):
        return store.set_memo_done(did, mid, req.done)

    @app.post("/api/docs/{did}/note-memos/{mid}/todo")
    def memo_to_todo(did: str, mid: str):
        return store.memo_to_todo(did, mid)

    @app.post("/api/docs/{did}/note-memos/{mid}/todo/undo")
    def undo_memo_todo(did: str, mid: str, req: MemoTodoUndoReq):
        return store.undo_memo_todo(did, mid, req.todo_id, req.line, req.text, req.made_heading)

    @app.put("/api/docs/{did}/todo")
    def set_todo(did: str, req: TodoReq):
        return store.set_todo(did, req.line, req.text, req.checked)

    @app.put("/api/docs/{did}/todo/priority")
    def set_todo_priority(did: str, req: TodoPrioReq):
        return store.set_todo_priority(did, req.line, req.text, req.mark)

    @app.put("/api/docs/{did}/todo/wait")
    def set_todo_wait(did: str, req: TodoWaitReq):
        return store.set_todo_wait(did, req.line, req.text, req.since)

    @app.put("/api/docs/{did}/todo/repeat")
    def set_todo_repeat(did: str, req: TodoRepeatReq):
        return store.set_todo_repeat(did, req.line, req.text, req.rule)

    @app.put("/api/docs/{did}/todo/text")
    def set_todo_text(did: str, req: TodoTextReq):
        return store.set_todo_text(did, req.line, req.text, req.new_text)

    @app.put("/api/docs/{did}/todo/due")
    def set_todo_due(did: str, req: TodoDueReq):
        return store.set_todo_due(did, req.line, req.text, req.due)

    @app.delete("/api/docs/{did}")
    def delete_doc(did: str):
        return store.delete(did)

    # 목록에서 여러 문서를 골라 한꺼번에: 상태 · 태그 넣기/빼기 · 중요 · 휴지통
    @app.post("/api/docs/bulk")
    def bulk_docs(req: BulkReq):
        if req.action not in ("status", "tag_add", "tag_remove", "important", "delete"):
            raise HTTPException(400, "알 수 없는 동작입니다")
        if req.action in ("tag_add", "tag_remove") and not str(req.value or "").strip():
            raise HTTPException(400, "태그를 적어 주세요")
        if req.action in ("tag_add", "tag_remove"):  # 태그만 바꾸므로 수정일은 그대로
            key = "add" if req.action == "tag_add" else "remove"
            r = store.change_tags([{"id": did, key: [req.value]} for did in dict.fromkeys(req.ids)])
            log.info("여러 문서 %s: %d개 (실패 %d)", req.action, len(r["done"]), len(r["failed"]))
            return {"done": [x["id"] for x in r["done"]], "failed": r["failed"]}
        done, failed = [], []
        for did in dict.fromkeys(req.ids):
            try:
                if req.action == "status":
                    store.save(did, {"status": str(req.value or "")})
                elif req.action == "important":
                    store.set_important(did, bool(req.value))
                else:
                    store.delete(did)
                done.append(did)
            except Exception as e:  # noqa: BLE001 - 한 문서가 안 돼도 나머지는 계속
                failed.append({"id": did, "error": getattr(e, "msg", None) or str(e)})
        log.info("여러 문서 %s: %d개 (실패 %d)", req.action, len(done), len(failed))
        return {"done": done, "failed": failed}

    # ---------- 참조한 노트까지 태그 넣기 ----------
    @app.get("/api/docs/{did}/ref-tree")
    def ref_tree(did: str):
        return store.ref_tree(did)

    @app.post("/api/docs/tags")
    def change_tags(req: TagChangesReq):
        r = store.change_tags([c.model_dump() for c in req.changes])
        log.info("참조 노트 태그: %d개 (실패 %d)", len(r["done"]), len(r["failed"]))
        return r

    # ---------- 태그 병합 ----------
    @app.get("/api/tags/suggest")
    def tag_suggest(min_len: int = 3):
        return {"groups": store.tag_merge_suggestions(min_len), "tags": store.tags()}

    @app.post("/api/tags/merge")
    def tag_merge(req: MergeReq):
        r = store.merge_tags(req.sources, req.target)
        old = clean_tags(cfg.get("period_exclude"))
        new = rename_tags(old, set(r["merged"]), r["target"])
        if new != old:  # 기간 정리 기본 제외 태그도 새 이름으로 (안 바꾸면 조용히 다시 섞인다)
            cfg["period_exclude"] = new
            C.save(cfg)
        return r

    # ---------- 휴지통 ----------
    @app.get("/api/trash-summary")
    def trash_summary():
        return store.trash_summary()

    @app.post("/api/trash-empty")
    def trash_empty(with_files: bool = True):
        return store.empty_trash(with_files)

    @app.get("/api/trash")
    def trash_list():
        return {"items": store.list_trash()}

    @app.get("/api/trash/{name}")
    def trash_get(name: str):
        return store.get_trash(name)

    @app.post("/api/trash/{name}/restore")
    def trash_restore(name: str):
        return store.restore_trash(name)

    @app.get("/api/trash/{name}/files")
    def trash_exclusive_files(name: str):
        return {"items": store.exclusive_files(name)}

    @app.delete("/api/trash/{name}")
    def trash_purge(name: str, with_files: bool = False):
        return store.purge_trash(name, with_files)

    # ---------- AI 명령 ----------
    @app.get("/api/ai/commands")
    def ai_commands():
        return store.ai_commands()

    # ---------- 쓰이지 않는 그림·첨부 정리 ----------
    @app.get("/api/files/unused")
    def files_unused(min_age_days: float = 1.0):
        return store.unused_files(min_age_days)

    @app.post("/api/files/trash")
    def files_trash(req: FilesReq):
        return store.trash_files(req.rels)

    @app.get("/api/meta")
    def meta():
        return {"tags": store.tags(), "statuses": store.statuses(), "types": store.types(), "templates": store.templates(),
                "folders": store.folder_counts(), "trash": store.trash_count(), "settings": public_settings(),
                "guide_conflicts": store.guides.conflicts, "guide_sync": store.guide_sync}

    # ---------- 앱 안내 파일 (records/CLAUDE.md, .claude/commands) ----------
    @app.get("/api/guides")
    def guides_status():
        return {"files": store.guides.files(), "conflicts": [store.guides.detail(r) for r in store.guides.conflicts],
                "last": store.guide_sync}

    @app.post("/api/guides/apply")
    def guides_apply(req: GuideReq):
        try:
            return store.guides.apply_default(req.rel)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.post("/api/guides/keep")
    def guides_keep(req: GuideReq):
        try:
            return store.guides.keep_mine(req.rel)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.get("/api/templates/{name}/body")
    def template_body(name: str):
        return {"body": store.template_body(name)}

    # ---------- 파일 ----------
    @app.post("/api/assets")
    def upload_asset(file: UploadFile = File(...), doc_id: str = Form("")):
        data = file.file.read()
        log.info("이미지 받음 %s %d바이트 (문서 %s)", file.filename, len(data), doc_id)
        return store.save_asset(file.filename or "image.png", data, doc_id or None)

    @app.post("/api/attachments")
    def upload_attachment(file: UploadFile = File(...), doc_id: str = Form("")):
        data = file.file.read()
        log.info("첨부 받음 %s %d바이트 (문서 %s)", file.filename, len(data), doc_id)
        return store.save_attachment(file.filename or "file", data, doc_id or None)

    @app.delete("/api/files")
    def delete_file(rel: str):
        store.remove_attachment(rel)
        return {"ok": True}

    @app.post("/api/open")
    def open_target(req: OpenReq):
        return store.open_target(req.target, req.doc_id, req.reveal)

    # ---------- /새로만들기: 빈 파일·양식·폴더 만들기 (이 PC에서만) ----------
    @app.get("/api/newfile/kinds")
    def newfile_kinds(request: Request):
        _local_only(request)
        from . import newfile
        return newfile.kinds(store.root)

    @app.post("/api/newfile")
    def newfile_create(req: NewFileReq, request: Request):
        _local_only(request)
        from . import newfile
        try:
            r = newfile.create(store.root, req.kind, req.name, req.location)
        except newfile.NewFileError as e:
            raise HTTPException(e.status, str(e)) from e
        log.info("새로 만듦: %s", r["path"])
        return r

    @app.post("/api/newfile/template-dir")
    def newfile_template_dir(request: Request):
        _local_only(request)
        from . import newfile
        d = store.root / newfile.TEMPLATE_SUB
        d.mkdir(parents=True, exist_ok=True)
        OS.open_path(d)
        return {"path": str(d)}

    @app.post("/api/newfile/undo")
    def newfile_undo(req: NewFileUndoReq, request: Request):
        _local_only(request)
        from . import newfile
        return newfile.undo(req.path, req.mtime, req.size)

    @app.post("/api/resolve")
    def resolve(req: OpenReq):
        p = store.resolve_target(req.target, req.doc_id)
        return {"path": str(p), "exists": p.exists(), "is_dir": p.is_dir()}

    pick_lock = threading.Lock()

    @app.post("/api/pick")
    def pick(req: PickReq):
        if not pick_lock.acquire(blocking=False):
            raise HTTPException(409, "이미 선택 창이 열려 있습니다")
        try:
            if req.multiple and req.kind == "file":
                paths = OS.pick_files_dialog(req.initial)
                return {"path": paths[0] if paths else "", "paths": paths}
            return {"path": OS.pick_dialog(req.kind, req.initial)}
        finally:
            pick_lock.release()

    # ---------- 내보내기 (PDF·Word·ODT) ----------
    export_kinds = {"pdf": "PDF 문서", "docx": "Word 문서", "odt": "OpenDocument 문서"}
    last_export_dir = {"dir": str(Path.home() / "Documents")}

    @app.post("/api/docs/{did}/export")
    def export_doc(did: str, req: ExportReq):
        from . import export as X
        from . import mdfile as M
        fmt = req.format.lower()
        if fmt not in export_kinds:
            raise HTTPException(400, "pdf · docx · odt 만 됩니다")
        d = store.get_doc(did)
        if fmt == "pdf" and not X.find_browser():
            raise HTTPException(400, "PDF로 만들 브라우저(Edge 또는 Chrome)를 찾을 수 없습니다. 둘 중 하나를 설치하세요")
        ext = "." + fmt
        if req.path:
            if not Path(req.path).is_absolute():
                raise HTTPException(400, "저장 경로는 절대경로여야 합니다")
            out = req.path
        else:
            if not pick_lock.acquire(blocking=False):
                raise HTTPException(409, "이미 선택 창이 열려 있습니다")
            try:
                out = OS.save_dialog(last_export_dir["dir"], (M.safe_title(d["title"]) if d.get("title") else "문서") + ext, ext,
                                   export_kinds[fmt])
            finally:
                pick_lock.release()
        if not out:
            return {"cancelled": True}
        outp = Path(out)
        if outp.suffix.lower() != ext:
            outp = outp.with_suffix(outp.suffix + ext) if outp.suffix else outp.with_suffix(ext)
        try:
            if fmt == "docx":
                src = store.path_of(did)
                X.to_docx(d, d["body"], src.parent, store.root, outp, req.header, style=DS.docx_style(DS.resolve(cfg.get("doc_style"))))
            elif fmt == "odt":
                from . import odt
                odt.to_odt(d, d["body"], store.path_of(did).parent, outp, req.header, style=DS.docx_style(DS.resolve(cfg.get("doc_style"))))
            else:
                X.to_pdf(d, req.html, req.theme_css, f"http://127.0.0.1:{cfg['port']}/", outp, req.header,
                         style_css=DS.print_css(DS.resolve(cfg.get("doc_style"))))
        except PermissionError as e:
            raise HTTPException(409, f"저장할 수 없습니다 (파일이 열려 있나요?): {outp}") from e
        except X.ExportError as e:
            raise HTTPException(500, str(e)) from e
        last_export_dir["dir"] = str(outp.parent)
        log.info("내보내기 %s → %s", fmt, outp)
        return {"path": str(outp), "size": outp.stat().st_size}

    # 여러 문서를 Word·PDF 하나로 (고른 순서대로)
    @app.post("/api/export-many")
    def export_many(req: ExportManyReq):
        from . import export as X
        from . import mdfile as M
        fmt = req.format.lower()
        if fmt not in export_kinds:
            raise HTTPException(400, "pdf · docx · odt 만 됩니다")
        ids = list(dict.fromkeys(req.ids))
        if not ids:
            raise HTTPException(400, "문서를 골라 주세요")
        docs = [store.get_doc(i) for i in ids]
        if fmt == "pdf" and not X.find_browser():
            raise HTTPException(400, "PDF로 만들 브라우저(Edge 또는 Chrome)를 찾을 수 없습니다. 둘 중 하나를 설치하세요")
        ext = "." + fmt
        if req.path:
            if not Path(req.path).is_absolute():
                raise HTTPException(400, "저장 경로는 절대경로여야 합니다")
            out = req.path
        else:
            if not pick_lock.acquire(blocking=False):
                raise HTTPException(409, "이미 선택 창이 열려 있습니다")
            try:
                name = M.safe_title(req.name) if req.name.strip() else f"문서 {len(docs)}개 묶음_{dt.date.today():%Y%m%d}"
                out = OS.save_dialog(last_export_dir["dir"], name + ext, ext, export_kinds[fmt])
            finally:
                pick_lock.release()
        if not out:
            return {"cancelled": True}
        outp = Path(out)
        if outp.suffix.lower() != ext:
            outp = outp.with_suffix(outp.suffix + ext) if outp.suffix else outp.with_suffix(ext)
        try:
            if fmt != "pdf":
                items = [(d, d["body"], store.path_of(d["id"]).parent) for d in docs]
                style = DS.docx_style(DS.resolve(cfg.get("doc_style")))
            if fmt == "docx":
                X.to_docx_many(items, store.root, outp, req.header, style=style, page_break=req.page_break)
            elif fmt == "odt":
                from . import odt
                odt.to_odt_many(items, outp, req.header, style=style, page_break=req.page_break)
            else:
                X.to_pdf_many([(d, req.htmls.get(d["id"], "")) for d in docs], req.theme_css, f"http://127.0.0.1:{cfg['port']}/", outp,
                              req.header, style_css=DS.print_css(DS.resolve(cfg.get("doc_style"))), page_break=req.page_break)
        except PermissionError as e:
            raise HTTPException(409, f"저장할 수 없습니다 (파일이 열려 있나요?): {outp}") from e
        except X.ExportError as e:
            raise HTTPException(500, str(e)) from e
        last_export_dir["dir"] = str(outp.parent)
        log.info("묶어 내보내기 %s %d개 → %s", fmt, len(docs), outp)
        return {"path": str(outp), "size": outp.stat().st_size, "count": len(docs)}

    @app.get("/rec/{path:path}")
    def rec_file(path: str):
        p = store.abs(path)
        if p.relative_to(store.root.resolve()).parts[:1] in ((".index",), (".trash",)) or not p.is_file():
            raise HTTPException(404)
        return FileResponse(p)

    def _local_only(request: Request):
        if request.client and request.client.host not in ("127.0.0.1", "::1", "localhost", "testclient"):
            raise HTTPException(403)

    # ---------- 실행 관리 (run.bat 재실행 시 이전 버전 서버 교체용) ----------
    from . import LOADED_AT as started  # 이 함수까지 오는 데 몇 초 걸리므로 지금 시각을 쓰면 그 사이 바뀐 코드를 놓친다

    APP_DIR = Path(__file__).resolve().parent

    def _mtime(paths) -> float:
        return max((p.stat().st_mtime for p in paths if p.is_file()), default=0.0)

    @app.get("/api/version")
    def version():
        # server_stale: 서버 코드(app/*.py)가 실행 뒤에 바뀜 → 다시 시작 필요
        # ui_build: 화면 파일(index.html) 수정 시각 → 바뀌면 새로고침만 하면 됨
        return {"app": "record_app", "started": started, "pid": os.getpid(),
                "server_stale": _mtime(APP_DIR.glob("*.py")) > started,
                "ui_build": _mtime([STATIC / "index.html"]), "platform": "win" if OS.IS_WIN else "mac" if OS.IS_MAC else "linux"}

    # ---------- GitHub 업데이트 ----------
    @app.get("/api/update/check")
    def update_check(force: bool = False):
        return updater.check(force=force)

    @app.post("/api/update/apply")
    def update_apply(request: Request):
        _local_only(request)
        try:
            return updater.apply()
        except UpdateError as e:
            raise HTTPException(409, str(e)) from e

    # ---------- 노트 백업 (git) ----------
    @app.get("/api/backup")
    def backup_status():
        return backup.status()

    @app.put("/api/backup/settings")
    def backup_settings(req: BackupSettingsReq):
        if req.remote is not None:
            cfg["backup_remote"] = req.remote.strip()
        if req.branch is not None:
            cfg["backup_branch"] = req.branch.strip()
        if req.auto is not None:
            if req.auto not in AUTO_INTERVAL:
                raise HTTPException(400, "auto 는 off · hourly · daily 중 하나")
            cfg["backup_auto"] = req.auto
        C.save(cfg)
        return backup.status()

    # ---------- 문서 이전 버전 (노트 백업 커밋) ----------
    def _version_doc(text: str) -> dict:
        meta, body = M.split_frontmatter(text)
        tags = meta.get("tags") or []
        return {"title": str(meta.get("title") or ""), "tags": tags if isinstance(tags, list) else [str(tags)],
                "status": str(meta.get("status") or ""), "summary": str(meta.get("summary") or ""),
                "type": str(meta.get("type") or ""), "updated": str(meta.get("updated") or ""),
                "body": body.lstrip("\n"), "memos": meta.get(NM.KEY) or []}

    def _memo_change(v: dict, cur: dict) -> list[dict]:
        old, new = v["memos"], cur.get("memos") or []
        return [] if old == new else [{"label": "메모", "old": f"{len(old)}개", "new": f"{len(new)}개" + (" (내용 다름)" if len(old) == len(new) else "")}]

    def _diff(old: str, new: str, ctx: int = 2) -> list[dict]:
        """줄 단위 비교: t = ' ' 같음, '-' 이 버전에만, '+' 지금만, '…' 생략(n줄). 바뀐 곳 앞뒤 ctx 줄만 남긴다."""
        # 앞뒤 빈 줄 차이는 저장 방식 차이일 뿐이라 비교에서 뺀다
        a, b = old.strip("\n").split("\n"), new.strip("\n").split("\n")
        full = []
        for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
            if tag == "equal":
                full += [{"t": " ", "s": x} for x in a[i1:i2]]
            else:
                full += [{"t": "-", "s": x} for x in a[i1:i2]] + [{"t": "+", "s": x} for x in b[j1:j2]]
        near = [i for i, x in enumerate(full) if x["t"] != " "]
        keep = set()
        for i in near:
            keep.update(range(i - ctx, i + ctx + 1))
        out, skipped = [], 0
        for i, x in enumerate(full):
            if i in keep:
                if skipped:
                    out.append({"t": "…", "n": skipped})
                    skipped = 0
                out.append(x)
            else:
                skipped += 1
        if skipped and out:
            out.append({"t": "…", "n": skipped})
        return out

    @app.get("/api/docs/{did}/history")
    def doc_history(did: str):
        """이전 버전: 노트 백업(git) 커밋 + 로컬 기록(이 PC에서 바뀌기 직전 판)을 시간순으로"""
        d = store.get_doc(did)
        local = [{"kind": "local", "ts": x["ts"], "date": x["date"], "msg": x["label"], "path": d["path"], "size": x["size"]}
                 for x in store.history.list(did)]
        items, changed, err = [], True, ""
        if backup.is_repo():
            try:
                items = [x | {"kind": "backup"} for x in backup.history(d["path"], d["id"])]
                changed = bool(backup._git("status", "--porcelain", "--", d["path"], check=False)) or not items
            except (BackupError, OSError) as e:
                err = str(e)
        merged = sorted(items + local, key=lambda x: x["date"][:19], reverse=True)
        return {"enabled": bool(merged), "items": merged, "changed": changed, "path": d["path"], "backup": backup.is_repo(),
                "error": err, "reason": "" if merged else
                "아직 이전 버전이 없습니다. 문서를 고치면 바뀌기 전 판이 이 PC에 남고(로컬 기록), 노트 백업을 쓰면 백업 때마다 남습니다."}

    def _compare(did: str, v: dict) -> dict:
        cur = store.get_doc(did)
        meta_changes = []
        for k, label in (("title", "제목"), ("tags", "태그"), ("status", "상태"), ("summary", "요약")):
            if v[k] != (cur.get(k) or ([] if k == "tags" else "")):
                meta_changes.append({"label": label, "old": v[k], "new": cur.get(k)})
        return {"meta_changes": meta_changes + _memo_change(v, cur), "diff": _diff(v["body"], (cur.get("body") or "").lstrip("\n"))}

    @app.get("/api/docs/{did}/local/{ts}")
    def doc_local_version(did: str, ts: str):
        d = store.get_doc(did)
        try:
            v = _version_doc(store.history.get(did, ts))
        except OSError as e:
            raise HTTPException(404, "이 판을 찾을 수 없습니다 (오래되어 정리되었을 수 있음)") from e
        return v | {"ts": ts, "path": d["path"]} | _compare(did, v)

    @app.post("/api/docs/{did}/local/{ts}/restore")
    def doc_local_restore(did: str, ts: str, request: Request):
        _local_only(request)
        store.get_doc(did)
        try:
            v = _version_doc(store.history.get(did, ts))
        except OSError as e:
            raise HTTPException(404, "이 판을 찾을 수 없습니다") from e
        data = {"title": v["title"], "body": "\n" + v["body"], "memos": v["memos"], "tags": v["tags"], "summary": v["summary"],
                "status": v["status"], "force": True, "reason": "restore"}  # 지금 내용은 '되돌리기 전' 판으로 남음
        if v["type"]:
            data["type"] = v["type"]
        return store.save(did, data)

    @app.get("/api/docs/{did}/history/{sha}")
    def doc_version(did: str, sha: str, path: str):
        cur = store.get_doc(did)
        try:
            v = _version_doc(backup.show(sha, path))
        except (BackupError, OSError) as e:
            raise HTTPException(404, f"이 버전을 읽을 수 없습니다: {e}") from e
        meta_changes = []
        for k, label in (("title", "제목"), ("tags", "태그"), ("status", "상태"), ("summary", "요약")):
            if v[k] != (cur.get(k) or ([] if k == "tags" else "")):
                meta_changes.append({"label": label, "old": v[k], "new": cur.get(k)})
        return v | {"sha": sha, "path": path, "meta_changes": meta_changes + _memo_change(v, cur),
                    "diff": _diff(v["body"], (cur.get("body") or "").lstrip("\n"))}

    @app.post("/api/docs/{did}/history/{sha}/restore")
    def doc_restore(did: str, sha: str, req: RestoreReq, request: Request):
        _local_only(request)
        store.get_doc(did)
        try:
            v = _version_doc(backup.show(sha, req.path))
            # 되돌리기 전 지금 내용을 백업 커밋으로 남겨, 되돌린 것도 다시 되돌릴 수 있게 한다 (push 는 다음 백업 때)
            backup.run(push=False, reason="되돌리기 전")
        except (BackupError, OSError) as e:
            raise HTTPException(409, f"되돌리지 못했습니다: {e}") from e
        data = {"title": v["title"], "body": "\n" + v["body"], "memos": v["memos"], "tags": v["tags"], "summary": v["summary"],
                "status": v["status"], "force": True, "reason": "restore"}
        if v["type"]:
            data["type"] = v["type"]
        return store.save(did, data)

    @app.post("/api/backup/run")
    def backup_run(request: Request):
        _local_only(request)
        try:
            return backup.run(reason="수동")
        except BackupError as e:
            c = classify(str(e))
            raise HTTPException(409, f"{c['title']} — {c['action']}") from e

    @app.post("/api/restart")
    def restart(request: Request):
        """새 버전 서버로 바꾼다. Windows: 새 검은 창에서 run.bat 실행 → 새 서버가 이 서버를 끄고 자리를 이어받음.
        맥: 같은 터미널에서 run.sh 로 프로세스를 바꿔 끼움."""
        _local_only(request)
        import sys
        args = [a for a in sys.argv[1:] if a not in ("--no-browser", "--replace")] + ["--no-browser", "--replace"]
        log.info("다시 시작 요청 %s", args)

        def _go():
            if not OS.IS_WIN:
                store.close()
            OS.restart_app(args)
        threading.Timer(0.3, _go).start()  # 응답을 먼저 보낸다
        return {"ok": True}

    @app.post("/api/shutdown")
    def shutdown(request: Request):
        _local_only(request)
        store.close()
        threading.Timer(0.3, lambda: os._exit(0)).start()  # 응답을 보낸 뒤 종료
        return {"ok": True}

    # ---------- 설정 ----------
    from . import docstyle as DS

    # ---------- 다른 노트 저장소 (읽기 전용) ----------
    from .sources import SourceError, Sources
    sources = Sources(store.root, cfg)

    def _src_err(e: SourceError):
        return HTTPException(e.status, str(e))

    @app.get("/api/sources")
    def sources_list():
        return {"items": sources.all_status(), "default_url": sources.default_url()}

    @app.get("/api/sources/branches")
    def sources_branches(url: str = ""):
        try:
            u = url.strip() or sources.default_url()
            # 이 PC가 백업에 쓰는 브랜치 (내 노트이므로 보통 추가할 필요 없음)
            mine = backup.branch if u == sources.default_url() else ""
            return {"url": u, "branches": sources.branches(url), "mine": mine}
        except SourceError as e:
            raise _src_err(e) from e

    @app.post("/api/sources")
    def sources_add(req: SourceAddReq):
        try:
            src = sources.add(req.name, req.url, req.branch)
        except SourceError as e:
            raise _src_err(e) from e
        C.save(cfg)
        try:
            return sources.fetch(src["key"])
        except SourceError as e:  # 추가는 됐고 받기만 실패 → 화면에서 오류와 [다시 가져오기]
            return {**sources.status(src["key"]), "error": str(e)}

    @app.delete("/api/sources/{key}")
    def sources_remove(key: str):
        try:
            sources.remove(key)
        except SourceError as e:
            raise _src_err(e) from e
        C.save(cfg)
        return {"ok": True}

    @app.post("/api/sources/{key}/fetch")
    def sources_fetch(key: str):
        try:
            return sources.fetch(key)
        except SourceError as e:
            raise _src_err(e) from e

    @app.get("/api/sources/{key}/docs")
    def sources_docs(key: str, q: str = ""):
        try:
            items = sources.mark_copied(store, sources.list(key, q), key)
            return {"source": sources.status(key), "items": items}
        except SourceError as e:
            raise _src_err(e) from e

    @app.get("/api/sources/{key}/doc")
    def sources_doc(key: str, path: str):
        try:
            d = sources.doc(key, path)
            d["copied_id"] = sources.copied_id(store, key, path, d["id"])
            return d
        except SourceError as e:
            raise _src_err(e) from e

    @app.get("/src-files/{key}/{path:path}")
    def sources_file(key: str, path: str, download: bool = False):
        from urllib.parse import quote

        from fastapi.responses import Response
        try:
            sources.get(key)
            data, p = sources.file(key, path)
        except SourceError as e:
            raise _src_err(e) from e
        mt = mimetypes.guess_type(p)[0] or "application/octet-stream"
        if mt == "application/pdf" and not download:  # inbox 미리 보기의 PDF 는 브라우저 PDF 보기로
            return Response(data, media_type=mt, headers={"Cache-Control": "no-cache", "Content-Disposition": "inline"})
        if download or not mt.startswith("image/"):  # 그림만 화면에 보여 주고, 다른 파일은 내려받기로
            name = p.rsplit("/", 1)[-1]
            return Response(data, media_type=mt, headers={
                "Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}",
                "Content-Security-Policy": "sandbox"})
        return Response(data, media_type=mt, headers={"Cache-Control": "no-cache", "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'"})

    @app.post("/api/sources/{key}/open")
    def sources_open(key: str, req: SourceCopyReq):
        """저장소 안 첨부를 기본 프로그램으로 열기 (꺼내 둔 사본을 연다. 실행 파일은 위치만)"""
        from .store import EXEC_EXT
        try:
            p = sources.open_copy(key, req.path)
        except SourceError as e:
            raise _src_err(e) from e
        if p.suffix.lower() in EXEC_EXT:
            OS.reveal_path(p)
            return {"opened": str(p), "mode": "select"}
        OS.open_path(p)
        return {"opened": str(p), "mode": "open"}

    @app.get("/api/sources/{key}/inbox")
    def sources_inbox(key: str):
        try:
            return {"items": sources.inbox_items(key)}
        except SourceError as e:
            raise _src_err(e) from e

    @app.get("/api/sources/{key}/inbox/preview")
    def sources_inbox_preview(key: str, name: str):
        try:
            return sources.inbox_preview(key, name)
        except SourceError as e:
            raise _src_err(e) from e

    @app.post("/api/sources/{key}/inbox/copy")
    def sources_inbox_copy(key: str, req: SourceCopyReq):
        try:
            return sources.inbox_copy(store, key, req.path)
        except SourceError as e:
            raise _src_err(e) from e

    def _copy_many(fn, paths: list[str]) -> dict:
        """여러 개 복사: 하나가 실패해도 나머지는 계속. 이미 복사한 것은 건너뜀(skipped)"""
        done, skipped, failed = [], [], []
        for p in dict.fromkeys(paths or []):  # 같은 것 두 번은 한 번만
            try:
                done.append({**fn(p), "src": p})
            except SourceError as e:
                if e.status == 409:
                    skipped.append({"src": p, "reason": str(e).split("|", 1)[0]})
                else:
                    failed.append({"src": p, "error": str(e)})
            except StoreError as e:
                failed.append({"src": p, "error": str(e)})
        return {"done": done, "skipped": skipped, "failed": failed}

    @app.post("/api/sources/{key}/copy-many")
    def sources_copy_many(key: str, req: SourceCopyManyReq):
        try:
            sources.get(key)
        except SourceError as e:
            raise _src_err(e) from e
        return _copy_many(lambda p: {k: v for k, v in sources.copy(store, key, p).items() if k in ("id", "title", "path")}, req.paths)

    @app.post("/api/sources/{key}/inbox/copy-many")
    def sources_inbox_copy_many(key: str, req: SourceCopyManyReq):
        try:
            sources.get(key)
        except SourceError as e:
            raise _src_err(e) from e
        return _copy_many(lambda p: sources.inbox_copy(store, key, p), req.paths)

    @app.post("/api/sources/{key}/copy")
    def sources_copy(key: str, req: SourceCopyReq):
        try:
            return sources.copy(store, key, req.path)
        except SourceError as e:
            raise _src_err(e) from e

    # ---------- 기록 폴더 밖 md (읽기 전용 보기) ----------
    from .extmd import ExtError, ExtMd
    extmd = ExtMd(store)

    def _ext(fn, *a):
        try:
            return fn(*a)
        except ExtError as e:
            raise HTTPException(e.status, str(e)) from e

    # 표 파일(xlsx·csv) 미리 보기: 문서의 링크 대상(첨부·PC의 원래 위치)을 시트별 값으로 (보기 전용, 이 PC에서만)
    @app.get("/api/sheet")
    def sheet_preview(target: str, request: Request, doc: str = ""):
        _local_only(request)
        from . import sheets
        try:
            p = store.resolve_target(target, doc or None)
        except StoreError as e:
            raise HTTPException(e.status, str(e)) from e
        if not sheets.is_sheet(p.name):
            raise HTTPException(400, "표 파일(xlsx·xlsm·csv·tsv)만 미리 볼 수 있습니다")
        if not p.is_file():
            raise HTTPException(404, "파일이 없습니다: " + str(p))
        try:
            return {"name": p.name, "path": str(p)} | sheets.read_sheets(p)
        except sheets.SheetError as e:
            raise HTTPException(400, str(e)) from e

    @app.post("/api/extmd")
    def extmd_read(req: ExtMdReq, request: Request):
        _local_only(request)
        return _ext(extmd.read, req.target, req.doc_id, req.base)

    @app.post("/api/extmd/copy")
    def extmd_copy(req: ExtMdReq, request: Request):
        _local_only(request)
        return _ext(extmd.copy, req.path)

    @app.get("/ext-files/{path:path}")
    def extmd_file(path: str, request: Request):
        _local_only(request)
        p = _ext(extmd.image, path)
        return FileResponse(p, headers={"Cache-Control": "no-cache",
                                        "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'"})

    @app.get("/api/doc-styles")
    def doc_styles():
        return {"presets": DS.presets_info(), "fonts": [{"key": k, "label": DS.FONT_LABELS[k], "css": v} for k, v in DS.FONTS.items()]}

    def link_dates_cfg() -> dict:
        v = cfg.get("link_dates") if isinstance(cfg.get("link_dates"), dict) else {}
        return {"inline": v.get("inline") if v.get("inline") in ("off", "updated", "both") else "off",
                "format": v.get("format") if v.get("format") in ("date", "relative") else "date",
                "newer_mark": v.get("newer_mark") is not False}

    def link_icons_cfg() -> dict:
        v = cfg.get("link_icons") if isinstance(cfg.get("link_icons"), dict) else {}
        return {"notes": v.get("notes") is not False, "web": v.get("web") is not False}

    def link_style_cfg() -> dict:
        v = cfg.get("link_style") if isinstance(cfg.get("link_style"), dict) else {}
        return {"color": v.get("color") is not False,
                "underline": v.get("underline") if v.get("underline") in ("solid", "soft", "none") else "solid"}

    def public_settings():
        return {k: cfg.get(k) for k in ("records_dir", "show_summary", "open_browser", "autosave_ms", "port", "code_theme", "ui_theme",
                                        "update_repo", "update_branch")} | {
            "update_mode": C.update_mode(cfg), "update_check": C.update_mode(cfg) != "off",
            "doc_style": DS.clean(cfg.get("doc_style")), "doc_style_values": DS.resolve(cfg.get("doc_style")),
            "doc_styles_user": DS.clean_users(cfg.get("doc_styles_user")),
            "period_exclude": clean_tags(cfg.get("period_exclude")),
            "pinned_tags": list(cfg.get("pinned_tags") or []), "pinned_people": list(cfg.get("pinned_people") or []),
            "auto_symbols": cfg.get("auto_symbols") is not False,
            "link_dates": link_dates_cfg(), "link_icons": link_icons_cfg(), "link_style": link_style_cfg(),
            "config_path": str(C.config_path()), "version": app_version,
            # 설정 > 공유하기: 이 앱의 GitHub 저장소 (업데이트 저장소를 비운 PC에서도 원래 저장소를 알려 줌)
            "app_repo": (cfg.get("update_repo") or C.DEFAULTS["update_repo"] or "").strip().strip("/"),
            # 실제로 쓰는 기록 폴더의 전체 경로 (경로 복사용: config 의 records_dir 이 상대 경로·~ 이어도 맞게)
            "records_root": str(store.root.resolve())}

    @app.put("/api/settings")
    def put_settings(req: SettingsReq):
        restart = False
        if req.records_dir is not None and req.records_dir.strip() and req.records_dir.strip() != cfg["records_dir"]:
            cfg["records_dir"] = req.records_dir.strip()
            restart = True
        if req.show_summary is not None:
            cfg["show_summary"] = req.show_summary
        if req.code_theme:
            cfg["code_theme"] = req.code_theme.strip()
        if req.ui_theme in ("system", "light", "dark"):
            cfg["ui_theme"] = req.ui_theme
        if req.open_browser is not None:
            cfg["open_browser"] = req.open_browser
        if req.auto_symbols is not None:
            cfg["auto_symbols"] = req.auto_symbols
        if req.link_dates is not None:
            cfg["link_dates"] = req.link_dates
            cfg["link_dates"] = link_dates_cfg()  # 모르는 값은 기본으로
        if req.link_icons is not None:
            cfg["link_icons"] = req.link_icons
            cfg["link_icons"] = link_icons_cfg()
        if req.link_style is not None:
            cfg["link_style"] = req.link_style
            cfg["link_style"] = link_style_cfg()
        if req.doc_styles_user is not None:
            cfg["doc_styles_user"] = DS.clean_users(req.doc_styles_user)
        if req.doc_style is not None:
            cfg["doc_style"] = DS.clean(req.doc_style)
        # 지금 고른 내 스타일이 목록에서 지워졌으면 모양(바탕+조정 값)은 그대로 두고 이름 연결만 뗀다
        ds = cfg.get("doc_style")
        if isinstance(ds, dict) and ds.get("user") and ds["user"] not in {u["id"] for u in DS.clean_users(cfg.get("doc_styles_user"))}:
            cfg["doc_style"] = {k: v for k, v in DS.clean(ds).items() if k != "user"}
        if req.period_exclude is not None:
            cfg["period_exclude"] = clean_tags(req.period_exclude)
        for key in ("pinned_tags", "pinned_people"):
            v = getattr(req, key)
            if v is not None:  # 빈 이름·겹침 빼고 순서 유지, 너무 많으면 앞 200개
                cfg[key] = list(dict.fromkeys(s.strip().lstrip("@") if key == "pinned_people" else s.strip() for s in v if s and s.strip()))[:200]
        if req.update_mode is not None:
            if req.update_mode not in C.UPDATE_MODES:
                raise HTTPException(400, "update_mode 는 confirm · auto · off 중 하나")
            cfg["update_mode"] = req.update_mode
            cfg["update_check"] = req.update_mode != "off"  # 예전 버전과 같은 뜻을 유지
        elif req.update_check is not None:
            cfg["update_check"] = req.update_check
            cfg["update_mode"] = "confirm" if req.update_check else "off"
        C.save(cfg)
        return public_settings() | {"restart_required": restart}

    # ---------- UI ----------
    if (STATIC / "assets").exists():
        app.mount("/assets", StaticFiles(directory=STATIC / "assets"), name="ui-assets")

    # ---------- 도움말 (README) ----------
    from . import help as HELP

    @app.get("/api/help")
    def get_help():
        return HELP.load()

    @app.get("/help-files/{rel:path}")
    def help_file(rel: str):
        p = HELP.file_path(rel)
        if not p:
            raise HTTPException(404, "도움말 그림을 찾을 수 없습니다")
        return FileResponse(p, headers={"Cache-Control": "no-cache"})

    @app.get("/")
    def index():
        if not (STATIC / "index.html").exists():
            return JSONResponse({"detail": "UI가 빌드되지 않았습니다 (web 폴더에서 npm run build)"}, status_code=500)
        return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})

    return app
