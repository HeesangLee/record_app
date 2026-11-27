"""실행: python -m app  → 서버 시작 후 브라우저 자동 열기."""
from __future__ import annotations

import faulthandler
import json
import logging
import logging.config
import os
import socket
import urllib.request
import sys
from pathlib import Path
import threading
import time
import webbrowser

import uvicorn

from . import config as C
from .server import create_app


def _port_in_use(host: str, port: int) -> bool:
    with socket.socket() as s:
        s.settimeout(0.5)
        return s.connect_ex((host, port)) == 0


APP_DIR = Path(__file__).resolve().parent


def _code_mtime() -> float:
    """서버 코드(app/*.py)와 화면(app/static) 중 가장 최근 수정 시각."""
    files = list(APP_DIR.glob("*.py")) + list((APP_DIR / "static").rglob("*"))
    return max((f.stat().st_mtime for f in files if f.is_file()), default=0.0)


def _running_version(port: int) -> dict | None:
    """그 포트에서 이 앱이 돌고 있으면 {started, pid}, 아니면 None."""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/version", timeout=2) as r:
            data = json.loads(r.read().decode("utf-8"))
        return data if data.get("app") == "record_app" else None
    except (OSError, ValueError):
        # /api/version이 없는 첫 버전 서버도 이 앱이면 교체 대상
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/meta", timeout=2) as r:
                return {"started": 0.0} if "templates" in json.loads(r.read().decode("utf-8")) else None
        except (OSError, ValueError):
            return None


def _shutdown_running(port: int) -> None:
    try:
        req = urllib.request.Request(f"http://127.0.0.1:{port}/api/shutdown", data=b"", method="POST")
        urllib.request.urlopen(req, timeout=3).read()
    except OSError:
        # /api/shutdown이 없는 첫 버전: 포트를 쥔 프로세스를 직접 종료
        _kill_port_owner(port)


def _kill_port_owner(port: int) -> None:
    import subprocess
    if os.name != "nt":
        pids = subprocess.run(["lsof", "-ti", f"tcp:{port}", "-sTCP:LISTEN"], capture_output=True, text=True).stdout.split()
        for pid in pids:
            subprocess.run(["kill", pid], capture_output=True)
        return
    out = subprocess.run(["netstat", "-ano", "-p", "TCP"], capture_output=True, text=True, errors="ignore").stdout
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 5 and parts[1].endswith(f":{port}") and parts[3] == "LISTENING":
            subprocess.run(["taskkill", "/PID", parts[4], "/F"], capture_output=True)


# ---------- 기록(로그) ----------
# 검은 창을 닫으면 오류 메시지가 사라지므로 logs/ 에 파일로 남긴다
LOG_DIR = APP_DIR.parent / "logs"
LOG_CONFIG = {
    "version": 1,
    "disable_existing_loggers": False,
    "formatters": {"std": {"format": "%(asctime)s %(levelname)s [%(name)s] %(message)s"}},
    "handlers": {
        "console": {"class": "logging.StreamHandler", "formatter": "std", "level": "WARNING"},
        "file": {"class": "logging.handlers.RotatingFileHandler", "formatter": "std", "level": "INFO",
                 "filename": str(LOG_DIR / "server.log"), "maxBytes": 1_000_000, "backupCount": 3, "encoding": "utf-8"},
    },
    "loggers": {
        "uvicorn": {"handlers": ["console", "file"], "level": "INFO", "propagate": False},
        "uvicorn.error": {"handlers": ["console", "file"], "level": "INFO", "propagate": False},
        "uvicorn.access": {"handlers": ["file"], "level": "WARNING", "propagate": False},
        "record_app": {"handlers": ["console", "file"], "level": "INFO", "propagate": False},
    },
}
_crash_file = None


def _setup_logging() -> None:
    global _crash_file
    LOG_DIR.mkdir(exist_ok=True)
    logging.config.dictConfig(LOG_CONFIG)
    # 파이썬 자체가 비정상 종료될 때(멈춤·강제 종료 포함) 스레드 상태를 crash.log 에
    _crash_file = open(LOG_DIR / "crash.log", "a", encoding="utf-8")  # noqa: SIM115
    _crash_file.write(f"\n=== 시작 {time.strftime('%Y-%m-%d %H:%M:%S')} pid={os.getpid()} ===\n")
    _crash_file.flush()
    faulthandler.enable(_crash_file)

    def _hook(exc_type, exc, tb):
        logging.getLogger("record_app").critical("처리되지 않은 오류", exc_info=(exc_type, exc, tb))
    sys.excepthook = _hook
    threading.excepthook = lambda a: _hook(a.exc_type, a.exc_value, a.exc_traceback)


def _watchdog(port: int) -> None:
    """30초마다 자기 서버에 물어보고, 20초 넘게 답이 없으면(멈춤) 모든 스레드 상태를 crash.log 에 남긴다."""
    time.sleep(10)
    dumped = False
    while True:
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/api/version", timeout=20).read()
            dumped = False
        except OSError as e:
            if not dumped and _crash_file:
                _crash_file.write(f"\n--- {time.strftime('%Y-%m-%d %H:%M:%S')} 서버 응답 없음 ({e}) — 스레드 상태 ---\n")
                faulthandler.dump_traceback(_crash_file, all_threads=True)
                _crash_file.flush()
                logging.getLogger("record_app").error("서버가 20초 넘게 응답하지 않음 — logs/crash.log 확인")
                dumped = True
        time.sleep(30)


def main() -> None:
    # --config 경로: 다른 설정 파일 사용 (테스트용 records 폴더 등)
    if "--config" in sys.argv:
        i = sys.argv.index("--config")
        if i + 1 < len(sys.argv):
            os.environ["RECORD_APP_CONFIG"] = str(Path(sys.argv[i + 1]).resolve())
    cfg = C.load()
    _setup_logging()
    host, port = cfg["host"], int(cfg["port"])
    url = f"http://{'localhost' if host in ('127.0.0.1', '0.0.0.0') else host}:{port}/"
    if _port_in_use("127.0.0.1", port):
        running = _running_version(port)
        if running is None:
            print(f"포트 {port}를 다른 프로그램이 쓰고 있습니다. config.json의 port를 바꾸세요.")
            sys.exit(1)
        if "--replace" not in sys.argv and running["started"] >= _code_mtime():
            print(f"이미 실행 중입니다: {url}")
            if cfg.get("open_browser", True) and "--no-browser" not in sys.argv:
                webbrowser.open(url)
            return
        # 프로그램이 갱신된 뒤에도 예전 서버가 떠 있으면 끄고 새로 시작
        print("이전 버전 서버가 실행 중이라 끄고 새로 시작합니다…")
        _shutdown_running(port)
        for _ in range(50):
            if not _port_in_use("127.0.0.1", port):
                break
            time.sleep(0.1)
        else:
            print("이전 서버를 끄지 못했습니다. 열려 있는 검은 창을 닫고 다시 실행하세요.")
            sys.exit(1)
    print(f"records 폴더: {cfg['records_dir']}")
    app = create_app(cfg)
    if cfg.get("open_browser", True) and "--no-browser" not in sys.argv:
        def _open():
            for _ in range(50):
                if _port_in_use("127.0.0.1", port):
                    webbrowser.open(url)
                    return
                time.sleep(0.2)
        threading.Thread(target=_open, daemon=True).start()
    print(f"업무기록앱: {url}  (종료: 이 창에서 Ctrl+C)")
    print(f"오류 기록: {LOG_DIR}")
    threading.Thread(target=_watchdog, args=(port,), daemon=True).start()
    logging.getLogger("record_app").info("시작 records=%s port=%s pid=%s", cfg["records_dir"], port, os.getpid())
    uvicorn.run(app, host=host, port=port, log_config=LOG_CONFIG)


if __name__ == "__main__":
    main()
