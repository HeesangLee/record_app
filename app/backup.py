"""노트 백업: 기록 폴더(records)를 별도 git 저장소로 커밋하고 원격(GitHub 비공개 저장소 등)에 push.

- PC마다 config.json 에서 원격 주소(backup_remote)·브랜치(backup_branch)를 정한다.
  브랜치를 비우면 PC 이름(backup-<PC이름>)을 써서 여러 PC가 같은 저장소에 올려도 서로 덮어쓰지 않는다.
- 백업은 '올리기'만 한다. 다른 PC의 기록을 받아 합치는(동기화) 일은 하지 않는다.
- 인증은 git 자체 설정을 따른다 (Git Credential Manager 브라우저 로그인 또는 SSH 키).
- 검색 인덱스(.index)와 휴지통(.trash)은 올리지 않는다.
"""
from __future__ import annotations

import logging
import os
import re
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path

log = logging.getLogger("record_app")

GITIGNORE = """# 업무기록앱 백업에서 제외 (앱이 자동으로 만든 파일)
.index/
.trash/
*.tmp
~$*
.DS_Store
Thumbs.db
"""
AUTO_INTERVAL = {"off": 0, "hourly": 3600, "daily": 86400}


class BackupError(Exception):
    pass


def git_available() -> bool:
    return shutil.which("git") is not None


def pc_branch() -> str:
    name = re.sub(r"[^A-Za-z0-9._-]+", "-", socket.gethostname()).strip("-.").lower() or "pc"
    return f"backup-{name}"


class Backup:
    def __init__(self, root: Path, cfg: dict, store_lock=None):
        self.root = Path(root)
        self.cfg = cfg
        self.lock = threading.Lock()
        self.store_lock = store_lock
        self.last: dict = {}
        self._timer: threading.Thread | None = None

    @property
    def remote(self) -> str:
        return (self.cfg.get("backup_remote") or "").strip()

    @property
    def branch(self) -> str:
        return (self.cfg.get("backup_branch") or "").strip() or pc_branch()

    @property
    def auto(self) -> str:
        v = self.cfg.get("backup_auto") or "off"
        return v if v in AUTO_INTERVAL else "off"

    def _git(self, *args: str, timeout: int = 120, check: bool = True) -> str:
        # Windows: git 기본(schannel)은 Windows 인증서 저장소 문제로 실패할 수 있어 git 내장 OpenSSL 인증서를 쓴다
        ssl_opt = ["-c", "http.sslBackend=openssl"] if os.name == "nt" else []
        r = subprocess.run(["git", "-C", str(self.root), *ssl_opt, *args], capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=timeout,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if check and r.returncode != 0:
            raise BackupError((r.stderr or r.stdout).strip() or f"git {args[0]} 실패")
        return r.stdout.strip()

    def is_repo(self) -> bool:
        return (self.root / ".git").exists()

    # ---------- 상태 ----------
    def status(self) -> dict:
        out = {"git": git_available(), "repo": self.is_repo(), "remote": self.remote, "branch": self.branch,
               "auto": self.auto, "last": self.last, "pc_branch": pc_branch(),
               "branch_setting": (self.cfg.get("backup_branch") or "").strip()}
        if out["git"] and out["repo"]:
            try:
                out["changed"] = len([ln for ln in self._git("status", "--porcelain").splitlines() if ln.strip()])
                out["last_commit"] = self._git("log", "-1", "--format=%cI%x09%s", check=False)
            except (BackupError, OSError) as e:
                out["error"] = str(e)
        return out

    # ---------- 실행 ----------
    def _ensure_repo(self) -> None:
        if not self.is_repo():
            self._git("init")
            log.info("백업: 기록 폴더에 git 저장소 만듦 %s", self.root)
        gi = self.root / ".gitignore"
        if not gi.exists():
            gi.write_text(GITIGNORE, encoding="utf-8", newline="\n")
        # 이 저장소에서만 쓰는 설정: 한글 파일명 그대로, 줄바꿈 변환 안 함, 커밋 작성자 기본값
        self._git("config", "core.quotepath", "false")
        self._git("config", "core.autocrlf", "false")
        self._git("config", "core.precomposeunicode", "true")
        if not self._git("config", "user.name", check=False):
            self._git("config", "user.name", f"record_app ({socket.gethostname()})")
        if not self._git("config", "user.email", check=False):
            self._git("config", "user.email", "record_app@localhost")
        if self.remote:
            cur = self._git("remote", "get-url", "origin", check=False)
            if not cur:
                self._git("remote", "add", "origin", self.remote)
            elif cur != self.remote:
                self._git("remote", "set-url", "origin", self.remote)

    def run(self, push: bool = True, reason: str = "수동") -> dict:
        if not git_available():
            raise BackupError("git 이 설치되어 있지 않습니다 (Windows: git-scm.com, 맥: xcode-select --install)")
        if not self.lock.acquire(blocking=False):
            raise BackupError("백업이 이미 진행 중입니다")
        try:
            self._ensure_repo()
            branch = self.branch
            if self._git("symbolic-ref", "--short", "HEAD", check=False) != branch:
                # 첫 커밋 전이면 브랜치 이름만 바꾸고, 있으면 그 브랜치로 옮긴다
                if self._git("rev-parse", "--verify", "-q", "HEAD", check=False):
                    if self._git("rev-parse", "--verify", "-q", branch, check=False):
                        self._git("checkout", "-q", branch)
                    else:
                        self._git("checkout", "-q", "-b", branch)
                else:
                    self._git("symbolic-ref", "HEAD", f"refs/heads/{branch}")
            if self.store_lock:  # 저장 중인 파일이 반쯤 들어가지 않게
                with self.store_lock:
                    self._git("add", "-A")
            else:
                self._git("add", "-A")
            committed = False
            if self._git("diff", "--cached", "--name-only"):
                msg = f"백업 {time.strftime('%Y-%m-%d %H:%M')} ({socket.gethostname()}, {reason})"
                self._git("commit", "-q", "-m", msg)
                committed = True
            pushed = False
            if push and self.remote:
                self._git("push", "-q", "-u", "origin", branch, timeout=300)
                pushed = True
            self.last = {"time": time.time(), "committed": committed, "pushed": pushed, "reason": reason}
            log.info("백업 완료 committed=%s pushed=%s", committed, pushed)
            return self.last | {"branch": branch, "remote": self.remote}
        except BackupError as e:
            self.last = {"time": time.time(), "error": str(e), "reason": reason}
            log.warning("백업 실패: %s", e)
            raise
        finally:
            self.lock.release()

    # ---------- 문서 이전 버전 (백업 커밋에서 읽기) ----------
    def history(self, rel: str, doc_id: str = "", limit: int = 200) -> list[dict]:
        """이 문서가 바뀐 백업 커밋 목록, 최신순. 제목을 바꿔 파일명이 바뀌어도(되돌려서 다시 바뀌어도) 이어지도록
        파일명 앞의 id(`YYYYMMDD-HHMM_`)로 찾는다. id 없는 파일명이면 파일 경로로 이름 바뀜을 따라간다."""
        if not (git_available() and self.is_repo()):
            return []
        if not self._git("rev-parse", "--verify", "-q", "HEAD", check=False):
            return []
        fmt = "--format=%x1e%H%x09%cI%x09%s"
        if re.fullmatch(r"\d{8}-\d{4}(-\d+)?", doc_id or "") and Path(rel).name.startswith(doc_id + "_"):
            out = self._git("log", "-n", str(limit), fmt, "--name-status", "-M",
                            "--", f":(glob)**/{doc_id}_*.md", f":(literal){rel}", check=False)
        else:
            out = self._git("log", "--follow", "-n", str(limit), fmt, "--name-status", "--", rel, check=False)
        items = []
        for chunk in out.split("\x1e"):
            lines = [ln for ln in chunk.strip().split("\n") if ln.strip()]
            if not lines:
                continue
            sha, date, msg = (lines[0].split("\t", 2) + ["", ""])[:3]
            path = None
            for ln in lines[1:]:
                parts = ln.split("\t")
                if len(parts) >= 2 and parts[0][:1] != "D":  # 지워진 쪽은 그 커밋에 내용이 없다
                    path = parts[-1]  # 이름 바뀜(R)이면 새 이름
                    break
            if path:
                items.append({"sha": sha, "short": sha[:7], "date": date, "msg": msg, "path": path})
        return items

    def show(self, sha: str, path: str) -> str:
        if not re.fullmatch(r"[0-9a-f]{7,40}", sha or "") or not path or ".." in Path(path).parts or path.startswith("/"):
            raise BackupError("잘못된 버전입니다")
        return self._git("show", f"{sha}:{path}", check=True).replace("\r\n", "\n") if self.is_repo() else ""

    # ---------- 자동 백업 ----------
    def start_auto(self) -> None:
        """backup_auto 가 hourly/daily 이면 백그라운드에서 주기적으로 백업 (설정이 off 면 아무것도 안 함)."""
        if self._timer:
            return

        def loop():
            time.sleep(120)
            while True:
                iv = AUTO_INTERVAL.get(self.auto, 0)
                if iv and self.remote and git_available():
                    last = self.last.get("time") or self._last_commit_time()
                    if time.time() - last >= iv:
                        try:
                            self.run(reason="자동")
                        except Exception:  # noqa: BLE001 - 로그만 남기고 계속
                            pass
                time.sleep(600)

        self._timer = threading.Thread(target=loop, daemon=True, name="backup-auto")
        self._timer.start()

    def _last_commit_time(self) -> float:
        if not self.is_repo():
            return 0.0
        try:
            return float(self._git("log", "-1", "--format=%ct", check=False) or 0)
        except (BackupError, OSError, ValueError):
            return 0.0
