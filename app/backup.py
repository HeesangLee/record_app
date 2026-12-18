"""노트 백업: 기록 폴더(records)를 별도 git 저장소로 커밋하고 원격(GitHub 비공개 저장소 등)에 push.

- PC마다 config.json 에서 원격 주소(backup_remote)·브랜치(backup_branch)를 정한다.
  브랜치를 비우면 PC 이름(backup-<PC이름>)을 써서 여러 PC가 같은 저장소에 올려도 서로 덮어쓰지 않는다.
- 백업은 '올리기'만 한다. 다른 PC의 기록을 받아 합치는(동기화) 일은 하지 않는다.
- 인증은 git 자체 설정을 따른다 (Git Credential Manager 브라우저 로그인 또는 SSH 키).
- 검색 인덱스(.index)와 휴지통(.trash)은 올리지 않는다.
"""
from __future__ import annotations

import json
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
RETRY_SEC = 20 * 60          # 자동 백업이 네트워크 문제로 실패하면 이만큼 뒤 다시 시도
STALE_LOCK_SEC = 10 * 60     # 이보다 오래된 .git/index.lock 은 비정상 종료로 남은 것으로 보고 지운다
LAST_FILE = "record_app_backup.json"  # .git 안에 두는 마지막 백업 결과 (다시 시작해도 실패 알림 유지)
# GitHub 은 파일 하나가 100MB 를 넘으면 올리기를 통째로 거절한다 → 이보다 큰 파일은 백업에서 뺀다(기록 폴더에는 그대로)
MAX_FILE_BYTES = 95 * 1024 * 1024
EXCLUDE_BEGIN = "# record_app: 너무 커서 백업에서 뺀 파일 (앱이 관리, 백업할 때마다 다시 씀)"
EXCLUDE_END = "# record_app: 끝"

# git 오류 글자 → (종류, 한 줄 설명, 사용자 조치). 위에서부터 먼저 맞는 것
_KINDS = [
    ("busy", ["백업이 이미 진행 중"], "다른 백업이 진행 중입니다", "잠시 뒤 저절로 끝납니다. 따로 할 일은 없습니다."),
    ("nogit", ["git 이 설치되어 있지 않습니다"], "git 이 설치되어 있지 않습니다",
     "git 을 설치하세요 (Windows: git-scm.com, 맥: 터미널에서 xcode-select --install). 설치 뒤 앱을 다시 시작합니다."),
    ("lock", ["index.lock", "another git process"], "지난번 git 작업이 비정상 종료되어 잠겨 있습니다",
     "기록 폴더의 .git/index.lock 파일을 지운 뒤 [다시 시도]하세요. 10분 넘게 남은 잠금은 앱이 자동으로 지웁니다."),
    ("disk", ["no space left", "disk full", "디스크"], "디스크 공간이 부족합니다", "공간을 확보한 뒤 [다시 시도]하세요."),
    ("ssl", ["ssl certificate", "certificate", "ssl_error", "schannel", "unable to get local issuer"],
     "인증서 오류로 GitHub에 연결하지 못했습니다",
     "회사 PC라면 GitHub 최상위 인증서가 빠져 있을 수 있습니다. IT 담당자에게 인증서 확인을 요청하거나 사외망에서 [다시 시도]하세요."),
    ("auth", ["authentication failed", "could not read username", "terminal prompts disabled", "permission denied (publickey",
              "403", "401", "invalid username or password", "access denied", "logon failed", "credential"],
     "GitHub 로그인이 필요합니다 (로그인 만료 또는 권한 없음)",
     "[다시 시도]를 누르면 GitHub 로그인 창이 뜹니다. 창이 안 뜨면 터미널에서 gh auth login 을 실행하세요. SSH 주소라면 Deploy key 쓰기 권한을 확인하세요."),
    ("notfound", ["repository not found", "does not appear to be a git repository", "not found"],
     "원격 저장소를 찾을 수 없습니다", "GitHub에서 저장소가 있는지 확인하고, 지웠거나 이름을 바꿨으면 [백업 설정]에서 주소를 고치세요."),
    ("toolarge", ["exceeds github's file size limit", "gh001", "large files detected"],
     "100MB 넘는 파일이 있어 GitHub에 올리지 못했습니다",
     "앱을 업데이트한 뒤 [다시 시도]하세요. 95MB 넘는 파일은 백업에서 저절로 빠지고(기록 폴더에는 그대로), 아직 올리지 못한 백업은 그 파일을 빼고 다시 묶어 올립니다."),
    ("rejected", ["rejected", "non-fast-forward", "fetch first", "failed to push some refs"],
     "원격 브랜치에 이 PC에 없는 기록이 있어 올리지 못했습니다",
     "다른 PC가 같은 브랜치를 쓰는 것 같습니다. [백업 설정]에서 브랜치 칸을 비우거나 이 PC만의 이름으로 바꾸세요."),
    ("network", ["could not resolve host", "timed out", "시간 초과", "connection", "unable to access", "network",
                 "proxy", "failed to connect", "early eof", "remote end hung up"],
     "네트워크 문제로 GitHub에 연결하지 못했습니다",
     "인터넷 연결을 확인하세요. 자동 백업이면 20분 뒤 저절로 다시 시도합니다. 커밋은 이 PC에 남아 있어 나중에 한꺼번에 올라갑니다."),
]


def classify(err: str) -> dict:
    low = (err or "").lower()
    for kind, keys, title, action in _KINDS:
        if any(k.lower() in low for k in keys):
            if kind == "toolarge":  # 어느 파일인지 (GitHub 메시지: "File inbox/a.zip is 133.84 MB; this exceeds …")
                names = list(dict.fromkeys(re.findall(r"File (.+?) is [\d.]+ MB", err or "")))
                if names:
                    title = f"{title}: {', '.join(names[:3])}{' 외' if len(names) > 3 else ''}"
            return {"kind": kind, "title": title, "action": action}
    return {"kind": "other", "title": "백업 중 오류가 났습니다",
            "action": "[자세히]의 오류 내용을 확인하세요. 잠시 뒤 [다시 시도]해 보고, 계속되면 오류 내용을 개발자에게 알려 주세요."}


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
        self.last: dict = self._load_last()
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

    def _git(self, *args: str, timeout: int = 120, check: bool = True, interactive: bool = True, input: str | None = None) -> str:
        # Windows: git 기본(schannel)은 Windows 인증서 저장소 문제로 실패할 수 있어 git 내장 OpenSSL 인증서를 쓴다
        ssl_opt = ["-c", "http.sslBackend=openssl"] if os.name == "nt" else []
        env = None
        if not interactive:  # 자동 백업: 로그인 창을 띄우지 않고 실패로 알린다 (20분마다 창이 뜨지 않게)
            env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never", GIT_ASKPASS="", SSH_ASKPASS="")
        try:
            r = subprocess.run(["git", "-C", str(self.root), *ssl_opt, *args], capture_output=True, text=True,
                               encoding="utf-8", errors="replace", timeout=timeout, env=env, input=input,
                               creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except subprocess.TimeoutExpired as e:
            raise BackupError(f"git {args[0]} 시간 초과 ({timeout}초)") from e
        except OSError as e:
            raise BackupError(f"git 을 실행하지 못했습니다: {e}") from e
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
                out["unpushed"] = self.unpushed()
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
            err = "git 이 설치되어 있지 않습니다 (Windows: git-scm.com, 맥: xcode-select --install)"
            self._set_last({"time": time.time(), "error": err, "reason": reason, "stage": "start"} | classify(err))
            raise BackupError(err)
        if not self.lock.acquire(blocking=False):
            raise BackupError("백업이 이미 진행 중입니다")
        interactive = reason != "자동"
        stage = "commit"
        committed = False
        try:
            self._clear_stale_lock()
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
            skipped = self._exclude_large()
            if self.store_lock:  # 저장 중인 파일이 반쯤 들어가지 않게
                with self.store_lock:
                    self._git("add", "-A")
            else:
                self._git("add", "-A")
            if self._git("diff", "--cached", "--name-only"):
                msg = f"백업 {time.strftime('%Y-%m-%d %H:%M')} ({socket.gethostname()}, {reason})"
                self._git("commit", "-q", "-m", msg)
                committed = True
            pushed = False
            repacked = False
            if push and self.remote:
                repacked = self._repack_unpushed_without_large()
                stage = "push"
                self._git("push", "-q", "-u", "origin", branch, timeout=300, interactive=interactive)
                pushed = True
            now = time.time()
            last = {"time": now, "committed": committed, "pushed": pushed, "reason": reason, "ok_time": now}
            if skipped:
                last["skipped"] = skipped
            if repacked:
                last["repacked"] = repacked
            if pushed or not self.remote:
                last["pushed_time"] = now
            elif self.last.get("pushed_time"):
                last["pushed_time"] = self.last["pushed_time"]
            self._set_last(last)
            log.info("백업 완료 committed=%s pushed=%s", committed, pushed)
            return self.last | {"branch": branch, "remote": self.remote}
        except BackupError as e:
            skipped = locals().get("skipped") or []
            # 실패해도 지난 성공 시각은 남겨 둔다 ('마지막 성공: 3일 전' 표시용)
            keep = {k: self.last[k] for k in ("ok_time", "pushed_time") if self.last.get(k)}
            fails = (self.last.get("fails") or 0) + 1 if self.last.get("error") else 1
            self._set_last(keep | {"time": time.time(), "error": str(e), "reason": reason, "stage": stage,
                                   "committed": committed, "fails": fails} | classify(str(e))
                          | ({"skipped": skipped} if skipped else {}))
            log.warning("백업 실패(%s): %s", stage, e)
            raise
        finally:
            self.lock.release()

    # ---------- 너무 큰 파일 ----------
    def _exclude_large(self) -> list[dict]:
        """MAX_FILE_BYTES 넘는 파일을 .git/info/exclude 의 앱 칸에 적고, 이미 커밋된 것이면 다음 커밋부터 뺀다.
        기록 폴더의 파일은 건드리지 않는다. 뺀 파일 [{path, size}] (작아지거나 지워지면 다음 백업 때 칸에서 빠짐)."""
        big = []
        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames[:] = [d for d in dirnames if d not in (".git", ".index", ".trash")]
            for name in filenames:
                p = Path(dirpath) / name
                try:
                    size = p.stat().st_size
                except OSError:
                    continue
                if size > MAX_FILE_BYTES:
                    b = {"path": p.relative_to(self.root).as_posix(), "size": size}
                    man = p.with_name(p.name + ".나눔") / "나눔.json"  # 나눠서 백업해 둔 조각 (app/split.py)
                    if man.is_file():
                        b["split"] = "stale" if p.stat().st_mtime > man.stat().st_mtime else "ok"
                    big.append(b)
        big.sort(key=lambda x: x["path"])
        ex = self.root / ".git" / "info" / "exclude"
        try:
            old = ex.read_text(encoding="utf-8")
        except OSError:
            old = ""
        kept = re.sub(rf"\n?{re.escape(EXCLUDE_BEGIN)}\n.*?{re.escape(EXCLUDE_END)}\n?", "\n", old, flags=re.S).rstrip("\n")
        block = ""
        if big:
            # 앞에 / 를 붙여 그 자리의 그 파일만, gitignore 특수 글자는 \ 로
            esc = [("/" + re.sub(r"([*?\[\]!#\\])", r"\\\1", b["path"])) for b in big]
            block = "\n".join([EXCLUDE_BEGIN, *esc, EXCLUDE_END]) + "\n"
        new = (kept + "\n" if kept else "") + block
        if new != old:
            ex.parent.mkdir(parents=True, exist_ok=True)
            ex.write_text(new, encoding="utf-8", newline="\n")
        for b in big:  # 이미 올려 둔 적이 있는 큰 파일: 저장소에서만 빼기 (파일은 그대로)
            if self._git("ls-files", "--", f":(literal){b['path']}", check=False):
                self._git("rm", "-q", "--cached", "--", f":(literal){b['path']}")
        if big:
            log.warning("백업: 너무 커서 뺀 파일 %s", ", ".join(b["path"] for b in big))
        return big

    def _large_in_unpushed(self, base: str) -> list[str]:
        """base..HEAD 커밋들에 든 너무 큰 파일 경로 (GitHub 이 거절할 것)"""
        objs = self._git("rev-list", "--objects", f"{base}..HEAD", check=False)
        if not objs:
            return []
        paths = {}
        for ln in objs.splitlines():
            sha, _, path = ln.partition(" ")
            if path:
                paths[sha] = path
        if not paths:
            return []
        out = self._git("cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)", input="\n".join(paths) + "\n", check=False)
        big = []
        for ln in out.splitlines():
            parts = ln.split()
            if len(parts) == 3 and parts[1] == "blob" and parts[2].isdigit() and int(parts[2]) > MAX_FILE_BYTES:
                big.append(paths.get(parts[0], parts[0]))
        return sorted(set(big))

    def _repack_unpushed_without_large(self) -> list[str]:
        """아직 올리지 않은 커밋에 너무 큰 파일이 들어 있으면(앱을 고치기 전에 커밋된 것) 그 커밋들을 지금 상태
        (큰 파일 빠짐) 하나로 다시 묶는다. 이미 올라간 기록과 기록 폴더 파일은 그대로. 다시 묶은 파일 경로를 돌려준다."""
        ref = f"refs/remotes/origin/{self.branch}"
        if not self._git("rev-parse", "--verify", "-q", ref, check=False):
            return []  # 한 번도 올린 적 없는 브랜치: 기준이 없어 건드리지 않는다
        big = self._large_in_unpushed(ref)
        if not big:
            return []
        n = self._git("rev-list", "--count", f"{ref}..HEAD", check=False)
        self._git("reset", "-q", "--soft", ref)
        self._exclude_large()  # 큰 파일이 다시 들어가지 않게 (index 에서 빼기)
        for path in big:
            self._git("rm", "-q", "--cached", "--ignore-unmatch", "--", f":(literal){path}")
        if self._git("diff", "--cached", "--name-only"):
            msg = (f"백업 {time.strftime('%Y-%m-%d %H:%M')} ({socket.gethostname()}, 큰 파일을 빼고 올리지 못한 백업 {n}개를 다시 묶음)")
            self._git("commit", "-q", "-m", msg)
        log.warning("백업: 올리지 못한 커밋 %s개를 큰 파일(%s)을 빼고 다시 묶음", n, ", ".join(big))
        return big

    def unpushed(self) -> int | None:
        """원격에 아직 올라가지 않은 커밋 수 (원격이 없거나 한 번도 올린 적 없으면 None)."""
        if not (self.remote and self.is_repo()):
            return None
        ref = f"refs/remotes/origin/{self.branch}"
        if not self._git("rev-parse", "--verify", "-q", ref, check=False):
            n = self._git("rev-list", "--count", "HEAD", check=False)
            return int(n) if n.isdigit() else None
        n = self._git("rev-list", "--count", f"{ref}..HEAD", check=False)
        return int(n) if n.isdigit() else None

    def _clear_stale_lock(self) -> None:
        lock = self.root / ".git" / "index.lock"
        try:
            if lock.exists() and time.time() - lock.stat().st_mtime > STALE_LOCK_SEC:
                lock.unlink()
                log.warning("백업: 오래된 .git/index.lock 을 지움")
        except OSError:
            pass

    def _last_path(self) -> Path:
        return self.root / ".git" / LAST_FILE

    def _load_last(self) -> dict:
        try:
            return json.loads(self._last_path().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def _set_last(self, last: dict) -> None:
        self.last = last
        if self.is_repo():
            try:
                self._last_path().write_text(json.dumps(last, ensure_ascii=False), encoding="utf-8")
            except OSError:
                pass

    def retry_due(self) -> bool:
        """자동 백업 재시도 시각인가: 네트워크·잠금·진행중 실패는 20분 뒤, 그 밖의 실패는 원래 주기대로."""
        if not self.last.get("error"):
            return False
        quick = self.last.get("kind") in ("network", "lock", "busy", "other")
        wait = RETRY_SEC if quick else max(AUTO_INTERVAL.get(self.auto, 0), RETRY_SEC)
        return time.time() - float(self.last.get("time") or 0) >= wait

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
                    if self.last.get("error"):
                        due = self.retry_due()
                    else:
                        last = self.last.get("time") or self._last_commit_time()
                        due = time.time() - last >= iv
                    if due:
                        try:
                            self.run(reason="자동")
                        except Exception:  # noqa: BLE001 - 로그만 남기고 계속
                            pass
                time.sleep(300)

        self._timer = threading.Thread(target=loop, daemon=True, name="backup-auto")
        self._timer.start()

    def _last_commit_time(self) -> float:
        if not self.is_repo():
            return 0.0
        try:
            return float(self._git("log", "-1", "--format=%ct", check=False) or 0)
        except (BackupError, OSError, ValueError):
            return 0.0
