"""서버 코드가 실행 뒤에 바뀌면 [다시 시작] 알림 (server_stale)"""
from pathlib import Path

import app as A
from fastapi.testclient import TestClient

from app import config as C
from app import server as S


def test_change_while_loading_is_stale(tmp_path, monkeypatch):
    monkeypatch.setenv("RECORD_APP_CONFIG", str(tmp_path / "config.json"))
    newest = max(p.stat().st_mtime for p in Path(A.__file__).parent.glob("*.py"))
    for loaded_at, stale in ((newest + 1, False), (newest - 1, True)):  # 둘째: 코드를 읽는 도중에 파일이 바뀜
        monkeypatch.setattr(A, "LOADED_AT", loaded_at)
        with TestClient(S.create_app(dict(C.DEFAULTS, records_dir=str(tmp_path / "rec"), open_browser=False))) as c:
            v = c.get("/api/version").json()
            assert v["server_stale"] is stale and v["started"] == loaded_at
