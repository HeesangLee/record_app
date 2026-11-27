"""GitHub에서 새 버전 확인·업데이트.

두 가지 설치 방식을 모두 지원한다.
- git 방식: 앱 폴더가 `git clone` 으로 받은 저장소(.git 있음) → `git fetch` 로 확인, fast-forward 로 갱신.
  이 PC에서 고친 뒤 아직 커밋·push 하지 않은 내용이 있으면 덮어쓰지 않고 안내만 한다 (개발용 PC 보호).
- zip 방식: GitHub에서 zip 으로 받아 푼 폴더 → GitHub API 로 최신 커밋을 확인하고 zip 을 받아 덮어쓴다.
  config.json · .venv · logs 등 PC별 파일은 건드리지 않는다.

업데이트 뒤에는 /api/restart 로 다시 시작해야 서버 코드가 바뀐다.
"""
from __future__ import annotations

import io
import json
import logging
import os
import shutil
import ssl
import subprocess
import tempfile
import threading
import time
import urllib.request
import zipfile
from pathlib import Path

from .osutil import APP_ROOT

log = logging.getLogger("record_app")

UA = {"User-Agent": "record_app-updater", "Accept": "application/vnd.github+json"}
VERSION_FILE = APP_ROOT / ".app_version"     # zip 방식: 설치된 커밋 sha (git 에 올리지 않음)
MANIFEST_FILE = APP_ROOT / ".app_files.json"  # zip 방식: 설치한 파일 목록 (지워진 파일 정리용)
COMMIT_FILE = APP_ROOT / "app" / "_commit.txt"  # GitHub zip 에서는 커밋 sha 로 바뀌어 들어온다 (export-subst)
# 업데이트로 덮어쓰거나 지우지 않는 PC별 파일·폴더
PRESERVE = {"config.json", ".venv", "logs", "test_data", ".app_version", ".app_files.json", ".git",
            "node_modules", ".pytest_cache", "__pycache__", ".claude"}
CACHE_SEC = 3600


class UpdateError(Exception):
    pass


def _git(*args: str, timeout: int = 60) -> str:
    # Windows: git 기본(schannel)은 Windows 인증서 저장소 문제로 실패할 수 있어 git 내장 OpenSSL 인증서를 쓴다
    ssl_opt = ["-c", "http.sslBackend=openssl"] if os.name == "nt" else []
    r = subprocess.run(["git", *ssl_opt, *args], cwd=str(APP_ROOT), capture_output=True, text=True,
                       encoding="utf-8", errors="replace", timeout=timeout,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if r.returncode != 0:
        raise UpdateError((r.stderr or r.stdout).strip() or f"git {' '.join(args)} 실패")
    return r.stdout.strip()


def _ssl_context() -> ssl.SSLContext:
    """certifi 인증서 목록을 쓴다. 회사 PC에서 Windows 인증서 저장소에 GitHub 최상위 인증서가 빠져 있어
    '인증서 만료' 오류가 나는 경우가 있기 때문 (certifi 가 없으면 운영체제 기본)."""
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


def _urlopen(req, timeout: int):
    return urllib.request.urlopen(req, timeout=timeout, context=_ssl_context())


def _get_json(url: str, timeout: int = 15):
    req = urllib.request.Request(url, headers=UA)
    with _urlopen(req, timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def mode() -> str:
    return "git" if (APP_ROOT / ".git").exists() and shutil.which("git") else "zip"


def local_sha() -> str:
    """지금 설치된 커밋 sha. 알 수 없으면 ''."""
    if mode() == "git":
        try:
            return _git("rev-parse", "HEAD")
        except (UpdateError, OSError):
            return ""
    for f in (VERSION_FILE, COMMIT_FILE):
        try:
            s = f.read_text(encoding="utf-8").split()[0].strip()
        except (OSError, IndexError):
            continue
        if s and "$" not in s:
            return s
    return ""


def local_info() -> dict:
    sha = local_sha()
    info = {"mode": mode(), "sha": sha, "short": sha[:7], "date": ""}
    if info["mode"] == "git" and sha:
        try:
            info["date"] = _git("log", "-1", "--format=%cI")
        except (UpdateError, OSError):
            pass
    else:
        try:
            parts = COMMIT_FILE.read_text(encoding="utf-8").split()
            if len(parts) > 1 and "$" not in parts[1]:
                info["date"] = parts[1]
        except OSError:
            pass
    return info


class Updater:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.lock = threading.Lock()
        self._cache: dict | None = None

    @property
    def repo(self) -> str:
        return (self.cfg.get("update_repo") or "").strip().strip("/")

    @property
    def branch(self) -> str:
        return (self.cfg.get("update_branch") or "main").strip()

    # ---------- 확인 ----------
    def check(self, force: bool = False) -> dict:
        if not self.repo:
            return {"enabled": False, "available": False, "reason": "config.json 의 update_repo 가 비어 있습니다"}
        with self.lock:
            if not force and self._cache and time.time() - self._cache["checked"] < CACHE_SEC:
                return self._cache
            try:
                res = self._check_git() if mode() == "git" else self._check_zip()
            except (UpdateError, OSError, ValueError) as e:
                log.warning("업데이트 확인 실패: %s", e)
                res = {"available": False, "error": f"업데이트 확인 실패: {e}"}
            res |= {"enabled": True, "repo": self.repo, "branch": self.branch, "mode": mode(),
                    "local": local_info(), "checked": time.time()}
            self._cache = res
            return res

    def _check_git(self) -> dict:
        url = f"https://github.com/{self.repo}.git"
        _git("fetch", "--quiet", url, f"+refs/heads/{self.branch}:refs/remotes/update/{self.branch}", timeout=60)
        ref = f"refs/remotes/update/{self.branch}"
        remote = _git("rev-parse", ref)
        behind = int(_git("rev-list", "--count", f"HEAD..{ref}") or 0)
        ahead = int(_git("rev-list", "--count", f"{ref}..HEAD") or 0)
        log_lines = _git("log", "--format=%h%x09%cI%x09%s", "-n", "30", f"HEAD..{ref}").splitlines() if behind else []
        changes = [dict(zip(("sha", "date", "msg"), ln.split("\t", 2))) for ln in log_lines]
        dirty = [ln for ln in _git("status", "--porcelain", "--untracked-files=no").splitlines() if ln.strip()]
        reason = ""
        if behind and dirty:
            reason = f"이 PC에 커밋하지 않은 수정 파일이 {len(dirty)}개 있어 자동 업데이트를 하지 않습니다. 커밋하거나 되돌린 뒤 git pull 하세요."
        elif behind and ahead:
            reason = f"이 PC에 아직 올리지 않은 커밋이 {ahead}개 있습니다. git pull 로 직접 합치세요."
        return {"available": behind > 0, "remote": {"sha": remote, "short": remote[:7]},
                "behind": behind, "ahead": ahead, "changes": changes,
                "can_apply": behind > 0 and not reason, "reason": reason}

    def _check_zip(self) -> dict:
        c = _get_json(f"https://api.github.com/repos/{self.repo}/commits/{self.branch}")
        remote = c["sha"]
        rinfo = {"sha": remote, "short": remote[:7], "date": c["commit"]["committer"]["date"],
                 "msg": c["commit"]["message"].split("\n", 1)[0]}
        local = local_sha()
        if local and local == remote:
            return {"available": False, "remote": rinfo, "behind": 0, "changes": [], "can_apply": False, "reason": ""}
        changes, behind = [], None
        if local:
            try:
                cmp = _get_json(f"https://api.github.com/repos/{self.repo}/compare/{local}...{remote}")
                behind = cmp.get("ahead_by", 0)
                changes = [{"sha": x["sha"][:7], "date": x["commit"]["committer"]["date"],
                            "msg": x["commit"]["message"].split("\n", 1)[0]} for x in reversed(cmp.get("commits", []))][:30]
                if behind == 0:  # 설치된 쪽이 더 최신(개발 중)
                    return {"available": False, "remote": rinfo, "behind": 0, "changes": [], "can_apply": False, "reason": ""}
            except (OSError, ValueError, KeyError):
                pass
        if not changes:
            changes = [{"sha": rinfo["short"], "date": rinfo["date"], "msg": rinfo["msg"]}]
        return {"available": True, "remote": rinfo, "behind": behind, "changes": changes, "can_apply": True,
                "reason": "" if local else "설치된 버전을 알 수 없어 최신 버전으로 맞춥니다"}

    # ---------- 적용 ----------
    def apply(self) -> dict:
        info = self.check(force=True)
        if info.get("error"):
            raise UpdateError(info["error"])
        if not info.get("available"):
            return {"updated": False, "message": "이미 최신 버전입니다"}
        if not info.get("can_apply"):
            raise UpdateError(info.get("reason") or "자동 업데이트를 할 수 없습니다")
        req_before = _read(APP_ROOT / "requirements.txt")
        with self.lock:
            if mode() == "git":
                _git("merge", "--ff-only", f"refs/remotes/update/{self.branch}")
            else:
                self._apply_zip(info["remote"]["sha"])
            self._cache = None
        log.info("업데이트 완료 → %s", info["remote"]["short"])
        return {"updated": True, "to": info["remote"]["short"],
                "requirements_changed": _read(APP_ROOT / "requirements.txt") != req_before}

    def _apply_zip(self, sha: str) -> None:
        url = f"https://codeload.github.com/{self.repo}/zip/{sha}"
        req = urllib.request.Request(url, headers={"User-Agent": UA["User-Agent"]})
        with _urlopen(req, 120) as r:
            data = r.read()
        with tempfile.TemporaryDirectory(prefix="record_app_update_") as tmp:
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                z.extractall(tmp)
            tops = [p for p in Path(tmp).iterdir() if p.is_dir()]
            if len(tops) != 1 or not (tops[0] / "app" / "__main__.py").exists():
                raise UpdateError("받은 파일이 이 앱의 저장소가 아닙니다")
            src = tops[0]
            new_files = sorted(p.relative_to(src).as_posix() for p in src.rglob("*")
                               if p.is_file() and p.relative_to(src).parts[0] not in PRESERVE)
            for rel in new_files:
                dest = APP_ROOT / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src / rel, dest)
        # 예전 버전에는 있었지만 새 버전에서 빠진 파일 정리 (직접 만든 파일은 목록에 없으므로 안전)
        try:
            old = set(json.loads(MANIFEST_FILE.read_text(encoding="utf-8")))
        except (OSError, ValueError):
            old = set()
        for rel in old - set(new_files):
            p = APP_ROOT / rel
            if p.is_file() and Path(rel).parts[0] not in PRESERVE:
                p.unlink()
        MANIFEST_FILE.write_text(json.dumps(new_files, ensure_ascii=False, indent=0), encoding="utf-8")
        VERSION_FILE.write_text(sha + "\n", encoding="utf-8")


def _read(p: Path) -> str:
    try:
        return p.read_text(encoding="utf-8")
    except OSError:
        return ""
