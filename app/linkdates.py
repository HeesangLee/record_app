"""링크 날짜: 노트가 링크한 파일·폴더의 생성일·수정일을 읽는다 (화면 표시용, md 에는 쓰지 않음).

- 파일: 생성일 = 맥 st_birthtime · Windows st_birthtime/st_ctime (리눅스는 없음), 수정일 = st_mtime, 크기
- 폴더: 생성일 = 폴더 생성 시각, 수정일 = **안에서 가장 최근에 바뀐 파일**의 시각
  (폴더 자신의 수정 시각은 안쪽 파일을 고쳐도 바뀌지 않아서). 깊이 3단계·2000개·시간 제한까지만 세고, 넘으면 partial
- 끊긴 네트워크 드라이브처럼 오래 걸리면 unknown. 폴더(안쪽을 세는 데 품이 듦)만 20초 동안 기억한다.
  파일은 매번 새로 읽는다 (엑셀에서 고치고 바로 돌아와도 새 날짜가 보이게).
"""
from __future__ import annotations

import datetime as dt
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor, wait
from pathlib import Path

CACHE_SEC = 20
FOLDER_DEPTH = 3
FOLDER_MAX = 2000


def iso(ts: float | None) -> str:
    return dt.datetime.fromtimestamp(ts).isoformat(timespec="seconds") if ts else ""


def birth(st: os.stat_result) -> float | None:
    b = getattr(st, "st_birthtime", None)
    if b:
        return b
    return st.st_ctime if os.name == "nt" else None  # Windows 의 ctime 은 만든 시각, 다른 OS 는 '바뀐 시각'이라 쓰지 않음


def newest_inside(folder: Path, deadline: float) -> tuple[float | None, bool]:
    """폴더 안(깊이 3단계) 파일 중 가장 최근 수정 시각, 다 못 셌으면 partial=True. 숨김 파일·폴더는 뺀다"""
    newest, seen, partial = None, 0, False
    stack = [(folder, 0)]
    while stack:
        d, depth = stack.pop()
        try:
            with os.scandir(d) as it:
                for e in it:
                    if time.monotonic() > deadline or seen >= FOLDER_MAX:
                        return newest, True
                    if e.name.startswith(".") or e.name.startswith("~$"):
                        continue
                    seen += 1
                    try:
                        if e.is_dir(follow_symlinks=False):
                            if depth + 1 < FOLDER_DEPTH:
                                stack.append((Path(e.path), depth + 1))
                            else:
                                partial = True
                            continue
                        m = e.stat().st_mtime
                    except OSError:
                        continue
                    if newest is None or m > newest:
                        newest = m
        except OSError:
            continue
    return newest, partial


def stat_one(p: Path, deadline: float) -> dict:
    try:
        st = p.stat()
    except FileNotFoundError:
        return {"kind": "missing"}
    except OSError:
        return {"kind": "unknown"}
    if p.is_dir():
        inner, partial = newest_inside(p, deadline)
        return {"kind": "folder", "created": iso(birth(st)), "updated": iso(inner or st.st_mtime),
                "partial": partial, "empty": inner is None and not partial}
    return {"kind": "file", "created": iso(birth(st)), "updated": iso(st.st_mtime), "size": st.st_size}


class LinkDates:
    def __init__(self):
        self.cache: dict[str, tuple[float, dict]] = {}
        self.lock = threading.Lock()

    def info_many(self, paths: dict[str, Path], timeout: float = 2.0) -> dict[str, dict]:
        """{키: 경로} → {키: {kind, created, updated, size, partial}}. 오래 걸린 것은 {kind: unknown}"""
        out: dict[str, dict] = {}
        now = time.time()
        todo: dict[str, Path] = {}
        with self.lock:
            for k, p in paths.items():
                hit = self.cache.get(os.path.normcase(str(p)))
                if hit and now - hit[0] < CACHE_SEC:
                    out[k] = hit[1]
                else:
                    todo[k] = p
        if not todo:
            return out
        deadline = time.monotonic() + max(0.2, timeout - 0.2)
        ex = ThreadPoolExecutor(max_workers=min(8, len(todo)))
        futs = {k: ex.submit(stat_one, p, deadline) for k, p in todo.items()}
        wait(futs.values(), timeout=timeout)
        for k, f in futs.items():
            r = f.result() if f.done() and not f.exception() else {"kind": "unknown"}
            out[k] = r
            if r["kind"] == "folder":
                with self.lock:
                    self.cache[os.path.normcase(str(todo[k]))] = (now, r)
        ex.shutdown(wait=False, cancel_futures=True)
        with self.lock:
            if len(self.cache) > 5000:  # 오래 켜 두어도 커지지 않게
                for key in [k for k, (t, _r) in self.cache.items() if now - t > CACHE_SEC]:
                    self.cache.pop(key, None)
        return out
