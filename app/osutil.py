"""운영체제별 차이를 모은 곳 (Windows · macOS · 그 밖의 Linux).

- 파일·폴더 열기, 탐색기/Finder에서 위치 보기
- 파일·폴더 선택 창, 다른 이름으로 저장 창 (서버가 떠 있는 PC에서 뜬다)
- 앱 다시 시작
"""
from __future__ import annotations

import os
import shutil
import stat
import subprocess
import sys
import unicodedata
from pathlib import Path

IS_WIN = os.name == "nt"
IS_MAC = sys.platform == "darwin"
APP_ROOT = Path(__file__).resolve().parent.parent  # record_app 폴더

FILE_MANAGER = "탐색기" if IS_WIN else "Finder" if IS_MAC else "파일 관리자"


def nfc(s: str) -> str:
    """맥은 한글 파일명을 자모 분리(NFD) 형태로 넘겨 주기도 한다 → 저장·링크는 항상 NFC로."""
    return unicodedata.normalize("NFC", s or "")


# ---------- 열기 ----------
def open_path(p: Path) -> None:
    """기본 프로그램으로 파일(또는 폴더)을 연다."""
    if IS_WIN:
        os.startfile(str(p))  # type: ignore[attr-defined]
    elif IS_MAC:
        subprocess.Popen(["open", str(p)])
    else:
        subprocess.Popen(["xdg-open", str(p)])


def reveal_path(p: Path) -> None:
    """파일이 있는 폴더를 열고 그 파일을 선택해 보여 준다."""
    if IS_WIN:
        subprocess.Popen(["explorer", "/select,", str(p)])
    elif IS_MAC:
        subprocess.Popen(["open", "-R", str(p)])
    else:
        subprocess.Popen(["xdg-open", str(p.parent if p.is_file() else p)])


# ---------- 선택 창 ----------
def _osa_str(s: str) -> str:
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _osascript(script: str) -> str:
    """AppleScript 선택 창. 취소하면 ''."""
    r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else ""


def _tk_root():
    import tkinter as tk
    root = tk.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    return root


def pick_dialog(kind: str, initial: str | None) -> str:
    """파일(kind='file') 또는 폴더(kind='folder') 선택 창 → 실제 경로. 취소하면 ''."""
    init_dir = None
    if initial and Path(initial).exists():
        init_dir = initial if Path(initial).is_dir() else str(Path(initial).parent)
    if IS_MAC:
        # 맥에서 tkinter 창은 메인 스레드에서만 뜰 수 있어 서버 스레드에서는 AppleScript를 쓴다
        what = "folder" if kind == "folder" else "file"
        loc = f" default location (POSIX file {_osa_str(init_dir)})" if init_dir else ""
        prompt = "폴더 선택" if kind == "folder" else "파일 선택"
        out = _osascript(f'POSIX path of (choose {what} with prompt {_osa_str(prompt)}{loc})')
        return nfc(out.rstrip("/") if kind == "folder" and out != "/" else out)
    from tkinter import filedialog
    root = _tk_root()
    try:
        opts = {"parent": root}
        if init_dir:
            opts["initialdir"] = init_dir
        if kind == "folder":
            path = filedialog.askdirectory(title="폴더 선택", **opts)
        else:
            path = filedialog.askopenfilename(title="파일 선택", **opts)
        return str(Path(path)) if path else ""
    finally:
        root.destroy()


def pick_files_dialog(initial: str | None) -> list[str]:
    """파일 여러 개 선택 창 (Ctrl·Shift, 맥 ⌘·⇧ 로 여러 개) → 실제 경로 목록. 취소하면 []."""
    init_dir = None
    if initial and Path(initial).exists():
        init_dir = initial if Path(initial).is_dir() else str(Path(initial).parent)
    if IS_MAC:
        loc = f" default location (POSIX file {_osa_str(init_dir)})" if init_dir else ""
        out = _osascript("\n".join([
            f'set fs to choose file with prompt "파일 선택 (여러 개 가능)"{loc} with multiple selections allowed',
            'set out to ""',
            "repeat with f in fs",
            "set out to out & POSIX path of f & linefeed",
            "end repeat",
            "return out"]))
        return [nfc(x) for x in out.splitlines() if x.strip()]
    from tkinter import filedialog
    root = _tk_root()
    try:
        opts = {"parent": root}
        if init_dir:
            opts["initialdir"] = init_dir
        return [str(Path(p)) for p in (filedialog.askopenfilenames(title="파일 선택 (여러 개 가능)", **opts) or ()) if p]
    finally:
        root.destroy()


def save_dialog(initial_dir: str | None, filename: str, ext: str, label: str) -> str:
    """'다른 이름으로 저장' 창 → 저장할 경로. 취소하면 ''."""
    if IS_MAC:
        loc = f" default location (POSIX file {_osa_str(initial_dir)})" if initial_dir and Path(initial_dir).is_dir() else ""
        out = nfc(_osascript(f'POSIX path of (choose file name with prompt "다른 이름으로 저장" '
                             f'default name {_osa_str(filename)}{loc})'))
        if out and not out.lower().endswith(ext):
            out += ext
        return out
    from tkinter import filedialog
    root = _tk_root()
    try:
        opts = {"parent": root, "initialfile": filename, "defaultextension": ext,
                "filetypes": [(label, "*" + ext), ("모든 파일", "*.*")]}
        if initial_dir and Path(initial_dir).is_dir():
            opts["initialdir"] = initial_dir
        path = filedialog.asksaveasfilename(title="다른 이름으로 저장", **opts)
        return str(Path(path)) if path else ""
    finally:
        root.destroy()


# ---------- PDF용 브라우저 ----------
def browser_candidates() -> list[str]:
    if IS_WIN:
        ev = os.path.expandvars
        return [ev(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
                ev(r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"),
                ev(r"%ProgramFiles%\Google\Chrome\Application\chrome.exe"),
                ev(r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"),
                ev(r"%LocalAppData%\Google\Chrome\Application\chrome.exe")]
    if IS_MAC:
        apps = ["Google Chrome.app/Contents/MacOS/Google Chrome",
                "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                "Chromium.app/Contents/MacOS/Chromium",
                "Brave Browser.app/Contents/MacOS/Brave Browser"]
        return [str(base / a) for base in (Path("/Applications"), Path.home() / "Applications") for a in apps]
    return []


# ---------- 폴더 지우기 ----------
def remove_tree(path) -> bool:
    """폴더를 통째로 지운다. Windows 에서는 git 이 만든 파일(.git/objects 등)이 읽기 전용이라
    shutil.rmtree 가 실패하므로, 읽기 전용 표시를 풀고 다시 지운다. 다 지웠으면 True."""
    p = Path(path)
    if not p.exists():
        return True

    def retry(func, target, _exc):
        try:
            os.chmod(target, stat.S_IWRITE | stat.S_IREAD)
            func(target)
        except OSError:
            pass  # 열려 있는 파일 등은 남기고 계속 (결과는 반환값으로 알림)

    if sys.version_info >= (3, 12):
        shutil.rmtree(p, onexc=retry)
    else:
        shutil.rmtree(p, onerror=lambda f, t, e: retry(f, t, e))
    return not p.exists()


# ---------- 다시 시작 ----------
def restart_app(args: list[str]) -> None:
    """실행 스크립트(run.bat / run.sh)로 새 서버를 띄운다.
    스크립트가 패키지 변경(requirements.txt)을 먼저 확인하므로 업데이트 뒤에도 안전하다.
    새 서버는 포트를 쥔 예전 서버를 끄고 자리를 이어받는다."""
    if IS_WIN:
        bat = APP_ROOT / "run.bat"
        flags = getattr(subprocess, "CREATE_NEW_CONSOLE", 0)
        if bat.exists():
            subprocess.Popen(["cmd", "/c", str(bat), *args], cwd=str(APP_ROOT), creationflags=flags)
        else:
            subprocess.Popen([sys.executable, "-m", "app", *args], cwd=str(APP_ROOT), creationflags=flags)
        return
    # 맥·리눅스: 같은 터미널 창에서 실행 스크립트로 프로세스를 바꿔 끼운다 (창이 새로 생기지 않음)
    sh = APP_ROOT / "run.sh"
    os.chdir(APP_ROOT)
    if sh.exists():
        os.execv("/bin/bash", ["/bin/bash", str(sh), *args])
    os.execv(sys.executable, [sys.executable, "-m", "app", *args])
