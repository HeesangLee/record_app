"""로컬 기록: 문서 내용이 바뀌기 직전의 판을 이 PC에 남긴다 (IDE 의 Local History).

- records/.index/history/<문서 id>/ 에 `latest.md`(앱이 마지막으로 본 내용)와 `YYYYMMDD-HHMMSS_<까닭>.md`(이전 판)를 둔다.
  .index 는 노트 백업에서 빠지므로 PC마다 따로 쌓이고, md 파일 자체는 건드리지 않는다.
- 문서가 바뀔 때마다(앱 저장·할 일 체크·태그 병합·AI 나 다른 편집기가 고침 …) 바뀌기 전 내용(latest)을 판으로 남긴다.
  - 보통 저장은 5분에 한 판만 (계속 고치는 동안 너무 많아지지 않게)
  - 모두 바꾸기·되돌리기·덮어쓰기·크게 지움·앱 밖에서 바뀜은 꼭 남긴다
- 오래될수록 듬성듬성: 오늘은 모두, 7일까지 한 시간에 하나, 30일까지 하루에 하나, 그보다 오래된 판은 지운다.
"""
from __future__ import annotations

import datetime as dt
import re
import shutil
import threading
from pathlib import Path

THROTTLE = dt.timedelta(minutes=5)
KEEP_DAYS = 30
LABELS = {
    "edit": "저장 전", "external": "앱 밖에서 바뀌기 전", "replace_all": "모두 바꾸기 전", "restore": "되돌리기 전",
    "overwrite": "덮어쓰기 전", "bulk": "크게 지우기 전",
}
FORCE = {"external", "replace_all", "restore", "overwrite", "bulk"}
_NAME = re.compile(r"^(\d{8}-\d{6})_([a-z_]+?)(?:-\d+)?\.md$")


def _safe(did: str) -> str:
    return re.sub(r"[^0-9A-Za-z_-]", "_", did)[:80] or "_"


class History:
    def __init__(self, root: Path):
        self.dir = Path(root) / ".index" / "history"
        self.lock = threading.Lock()

    def _ddir(self, did: str) -> Path:
        return self.dir / _safe(did)

    def _snaps(self, did: str) -> list[tuple[dt.datetime, str, Path]]:
        d = self._ddir(did)
        out = []
        if d.is_dir():
            for p in d.iterdir():
                m = _NAME.match(p.name)
                if m:
                    out.append((dt.datetime.strptime(m.group(1), "%Y%m%d-%H%M%S"), m.group(2), p))
        out.sort(key=lambda x: (x[0], x[2].stat().st_mtime_ns), reverse=True)  # 같은 초면 나중에 만든 것이 먼저
        return out

    def observe(self, did: str, text: str, reason: str = "edit", now: dt.datetime | None = None) -> bool:
        """문서의 지금 내용을 알린다. 앞서 본 내용과 다르면 앞의 내용을 판으로 남긴다(조건에 맞을 때). 남겼으면 True"""
        now = (now or dt.datetime.now()).replace(microsecond=0)
        d = self._ddir(did)
        latest = d / "latest.md"
        with self.lock:
            try:
                prev = latest.read_text(encoding="utf-8")
            except OSError:
                prev = None
            if prev == text:
                return False
            saved = False
            if prev is not None:
                if reason == "edit" and len(prev) - len(text) > 500 and len(text) < len(prev) * 0.7:
                    reason = "bulk"  # 크게 지움
                snaps = self._snaps(did)
                recent = snaps[0][0] if snaps else None
                if reason in FORCE or recent is None or now - recent >= THROTTLE:
                    if not (snaps and snaps[0][2].read_text(encoding="utf-8") == prev):  # 같은 판 두 번은 안 남김
                        name = f"{now.strftime('%Y%m%d-%H%M%S')}_{reason if reason in LABELS else 'edit'}.md"
                        p = d / name
                        n = 2
                        while p.exists():  # 같은 초에 두 번
                            p = d / name.replace(".md", f"-{n}.md")
                            n += 1
                        d.mkdir(parents=True, exist_ok=True)
                        p.write_text(prev, encoding="utf-8")
                        saved = True
                        self._prune(did, now)
            d.mkdir(parents=True, exist_ok=True)
            latest.write_text(text, encoding="utf-8")
            return saved

    def _prune(self, did: str, now: dt.datetime) -> None:
        """오늘은 모두, 7일까지 시간마다 하나, 30일까지 날마다 하나 (각 칸에서 가장 최근 판), 그보다 오래되면 지움"""
        seen = set()
        for t, _r, p in self._snaps(did):  # 최신순
            age = now - t
            if t.date() == now.date():
                continue
            if age > dt.timedelta(days=KEEP_DAYS):
                key = None
            elif age <= dt.timedelta(days=7):
                key = ("h", t.strftime("%Y%m%d%H"))
            else:
                key = ("d", t.strftime("%Y%m%d"))
            if key is None or key in seen:
                p.unlink(missing_ok=True)
            else:
                seen.add(key)

    def prune_all(self, live_ids: set[str], now: dt.datetime | None = None) -> None:
        """켤 때 한 번: 모든 문서의 오래된 판 정리. 지운 지 30일 넘은 문서(색인에 없음)의 기록은 통째로 지움"""
        now = now or dt.datetime.now()
        if not self.dir.is_dir():
            return
        live = {_safe(x) for x in live_ids}
        for d in self.dir.iterdir():
            if not d.is_dir():
                continue
            with self.lock:
                self._prune(d.name, now)
            if d.name not in live:
                try:
                    last = max(p.stat().st_mtime for p in d.iterdir())
                except ValueError:
                    last = 0
                if now.timestamp() - last > KEEP_DAYS * 86400:
                    shutil.rmtree(d, ignore_errors=True)

    def list(self, did: str) -> list[dict]:
        return [{"ts": p.stem, "date": t.isoformat(), "reason": r, "label": LABELS.get(r, r), "size": p.stat().st_size}
                for t, r, p in self._snaps(did)]

    def get(self, did: str, ts: str) -> str:
        if not re.fullmatch(r"\d{8}-\d{6}_[a-z_]+(-\d+)?", ts or ""):
            raise FileNotFoundError(ts)
        return (self._ddir(did) / f"{ts}.md").read_text(encoding="utf-8")
