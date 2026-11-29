"""문서를 본 기록: 날짜별 횟수만 records/.index/views.db 에 둔다 (md 는 건드리지 않음).

- .index 는 노트 백업에서 빠지므로 PC마다 따로 쌓인다.
- 한 번으로 치는 기준: 화면에서 3초 넘게 본 것만(화면이 알려 줌). 같은 문서를 30분 안에 다시 보면 세지 않는다.
- 쓰는 곳: 문서 위 '이번 달 n번 · 마지막으로 본 날' + 최근 12주 칸, 목록의 자주 본 정도·정렬,
  오늘 보기 '자주 보는 문서'·'오래 안 본 진행 중 문서', Ctrl+P 순서(자주 + 최근).
"""
from __future__ import annotations

import datetime as dt
import math
import sqlite3
import threading
from pathlib import Path

DEDUP_MIN = 30          # 이 시간 안에 같은 문서를 다시 보면 세지 않음
HALF_LIFE_DAYS = 14     # Ctrl+P 순서: 14일 지난 기록은 반만 친다


def _now() -> dt.datetime:
    return dt.datetime.now().replace(microsecond=0)


class Views:
    def __init__(self, root: Path):
        self.path = Path(root) / ".index" / "views.db"
        self.lock = threading.Lock()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.path, check_same_thread=False)
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS views(doc_id TEXT, day TEXT, n INTEGER, PRIMARY KEY(doc_id, day));
            CREATE TABLE IF NOT EXISTS last_view(doc_id TEXT PRIMARY KEY, at TEXT);
        """)
        self.db.commit()

    def close(self):
        with self.lock:
            self.db.close()

    def record(self, did: str, now: dt.datetime | None = None) -> bool:
        """한 번 봄. 30분 안에 다시 본 것이면 세지 않고 False"""
        now = now or _now()
        with self.lock:
            r = self.db.execute("SELECT at FROM last_view WHERE doc_id=?", (did,)).fetchone()
            counted = True
            if r:
                try:
                    counted = abs(now - dt.datetime.fromisoformat(r[0])) >= dt.timedelta(minutes=DEDUP_MIN)
                except ValueError:
                    pass
            if counted:
                self.db.execute("INSERT INTO views(doc_id, day, n) VALUES(?,?,1) ON CONFLICT(doc_id, day) DO UPDATE SET n=n+1",
                                (did, now.date().isoformat()))
            # 마지막으로 본 때는 더 늦은 쪽 (PC 시계가 뒤로 가도 앞당겨지지 않게)
            self.db.execute("INSERT INTO last_view(doc_id, at) VALUES(?,?) ON CONFLICT(doc_id) DO UPDATE SET at=max(at, excluded.at)",
                            (did, now.isoformat()))
            self.db.commit()
            return counted

    def stats(self, did: str, today: dt.date | None = None) -> dict:
        """문서 위 표시: 최근 30일 횟수, 전체, 마지막으로 본 때, 최근 12주(오래된 주 → 이번 주) 주별 횟수"""
        today = today or dt.date.today()
        with self.lock:
            rows = self.db.execute("SELECT day, n FROM views WHERE doc_id=?", (did,)).fetchall()
            last = self.db.execute("SELECT at FROM last_view WHERE doc_id=?", (did,)).fetchone()
        week0 = today - dt.timedelta(days=today.weekday())  # 이번 주 월요일
        weeks = [0] * 12
        n30 = total = 0
        for day, n in rows:
            d = dt.date.fromisoformat(day)
            total += n
            if (today - d).days < 30:
                n30 += n
            w = (week0 - (d - dt.timedelta(days=d.weekday()))).days // 7
            if 0 <= w < 12:
                weeks[11 - w] += n
        return {"n30": n30, "total": total, "last": last[0] if last else "", "weeks": weeks}

    def summary(self, today: dt.date | None = None) -> dict[str, dict]:
        """모든 문서: {id: {n30, last, score}} — 목록 표시·정렬, 오늘 보기, Ctrl+P 순서"""
        today = today or dt.date.today()
        out: dict[str, dict] = {}
        with self.lock:
            rows = self.db.execute("SELECT doc_id, day, n FROM views").fetchall()
            lasts = dict(self.db.execute("SELECT doc_id, at FROM last_view").fetchall())
        for did, day, n in rows:
            age = (today - dt.date.fromisoformat(day)).days
            o = out.setdefault(did, {"n30": 0, "last": lasts.get(did, ""), "score": 0.0})
            if age < 30:
                o["n30"] += n
            o["score"] += n * math.pow(0.5, max(age, 0) / HALF_LIFE_DAYS)
        for did, at in lasts.items():
            out.setdefault(did, {"n30": 0, "last": at, "score": 0.0})
        for o in out.values():
            o["score"] = round(o["score"], 3)
        return out

    def range_counts(self, date_from: str, date_to: str) -> dict[str, int]:
        """기간(YYYY-MM-DD ~ YYYY-MM-DD) 안에 본 횟수 {id: n} — 주간 정리의 '자주 본 문서'"""
        with self.lock:
            rows = self.db.execute("SELECT doc_id, SUM(n) FROM views WHERE day BETWEEN ? AND ? GROUP BY doc_id",
                                   (date_from, date_to)).fetchall()
        return {did: int(n) for did, n in rows}

    def forget(self, did: str) -> None:
        with self.lock:
            self.db.execute("DELETE FROM views WHERE doc_id=?", (did,))
            self.db.execute("DELETE FROM last_view WHERE doc_id=?", (did,))
            self.db.commit()
