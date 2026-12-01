"""노트의 `/새로만들기`: 탐색기의 '새로 만들기'처럼 빈 파일(또는 내 양식)·폴더를 만들고 노트에 링크를 넣게 한다.

- 기본 빈 파일: app/new_files/ 의 작은 파일을 복사만 한다 (부품 설치 없음).
- 내 양식: 기록 폴더 templates/files/ 에 넣어 둔 파일 (예: 견적서 양식.xlsx, 보고서 양식.hwp). 파일 이름이 메뉴 이름.
- 위치: 기록 폴더 attachments/(기본, 노트 백업에 함께) 또는 이 PC의 폴더(절대 경로).
- 절대 덮어쓰지 않는다: 이름이 겹치면 '이름 (2).xlsx'. 실행 파일·모르는 확장자는 만들지 않는다.
- 되돌리기: 만든 뒤 고치지 않은 파일(크기·시각 그대로)·빈 폴더만 지운다.
"""
from __future__ import annotations

import os
import re
import shutil
import time
from pathlib import Path

from . import osutil as OS

BLANK_DIR = Path(__file__).resolve().parent / "new_files"
BUILTIN = [  # (key, 메뉴 이름, 확장자, 빈 파일)
    ("docx", "Word 문서", ".docx", "blank.docx"),
    ("xlsx", "Excel 통합 문서", ".xlsx", "blank.xlsx"),
    ("pptx", "PowerPoint 프레젠테이션", ".pptx", "blank.pptx"),
    ("txt", "텍스트 문서", ".txt", "blank.txt"),
    ("csv", "CSV (쉼표로 나눈 표)", ".csv", "blank.csv"),
    ("drawio", "draw.io 다이어그램", ".drawio", "blank.drawio"),
]
TEMPLATE_SUB = Path("templates") / "files"
EXEC_EXT = {".app", ".command", ".sh", ".pkg", ".dmg", ".exe", ".bat", ".cmd", ".com", ".ps1", ".vbs", ".vbe", ".js", ".jse",
            ".wsf", ".msi", ".scr", ".lnk", ".reg", ".hta", ".cpl", ".url"}
BAD_CHARS = re.compile(r'[\\/:*?"<>|\x00-\x1f]')
NAME_MAX = 120
UNDO_WINDOW = 24 * 3600  # 하루가 지난 것은 되돌리기로 지우지 않음


class NewFileError(Exception):
    def __init__(self, msg: str, status: int = 400):
        super().__init__(msg)
        self.status = status


def _templates(root: Path) -> list[Path]:
    d = root / TEMPLATE_SUB
    if not d.is_dir():
        return []
    out = [p for p in d.iterdir() if p.is_file() and not p.name.startswith((".", "~$")) and p.suffix.lower() not in EXEC_EXT and p.suffix]
    return sorted(out, key=lambda p: OS.nfc(p.name).lower())


def kinds(root: Path) -> dict:
    """메뉴: 내 양식(앞) · 기본 빈 파일 · 새 폴더. key 는 만들 때 그대로 돌려준다."""
    items = [{"key": "tpl:" + OS.nfc(p.name), "label": OS.nfc(p.stem), "ext": p.suffix.lower(), "group": "내 양식"} for p in _templates(root)]
    items += [{"key": k, "label": label, "ext": ext, "group": "새 파일"} for k, label, ext, _ in BUILTIN]
    items.append({"key": "folder", "label": "새 폴더", "ext": "", "group": "새 폴더"})
    return {"items": items, "template_dir": str(root / TEMPLATE_SUB)}


def _source(root: Path, key: str) -> tuple[Path | None, str]:
    """만들 종류 → (복사할 원본, 확장자). 폴더면 (None, '')."""
    if key == "folder":
        return None, ""
    if key.startswith("tpl:"):
        name = key[4:]
        for p in _templates(root):
            if OS.nfc(p.name) == name:
                return p, p.suffix.lower()
        raise NewFileError("양식 파일을 찾을 수 없습니다: " + name, 404)
    for k, _label, ext, blank in BUILTIN:
        if k == key:
            return BLANK_DIR / blank, ext
    raise NewFileError("모르는 종류입니다: " + key)


def clean_name(name: str, ext: str) -> str:
    """파일·폴더 이름 다듬기: 금지 글자 빼기, 끝의 점·공백 빼기, 확장자가 없으면 붙이기."""
    n = BAD_CHARS.sub("", OS.nfc(name or "")).strip().rstrip(". ")
    if ext and n.lower().endswith(ext):
        n = n[: -len(ext)].rstrip(". ")
    n = n[:NAME_MAX].strip()
    if not n:
        raise NewFileError("이름을 입력하세요")
    if n.upper().split(".")[0] in {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}:
        raise NewFileError("Windows 에서 쓸 수 없는 이름입니다")
    return n + ext


def _unique(folder: Path, name: str, is_dir: bool) -> Path:
    p = folder / name
    if not p.exists():
        return p
    stem, ext = (name, "") if is_dir else (Path(name).stem, Path(name).suffix)
    for i in range(2, 1000):
        q = folder / f"{stem} ({i}){ext}"
        if not q.exists():
            return q
    raise NewFileError("같은 이름이 너무 많습니다")


def _folder(root: Path, location: str) -> Path:
    loc = (location or "attachments").strip()
    if loc == "attachments":
        d = root / "attachments"
        d.mkdir(parents=True, exist_ok=True)
        return d
    p = Path(loc)
    if not p.is_absolute():
        raise NewFileError("위치는 attachments 또는 이 PC 폴더의 전체 경로여야 합니다")
    try:
        ok = p.is_dir()
    except OSError:
        ok = False
    if not ok:
        raise NewFileError("폴더가 없거나 열 수 없습니다: " + str(p), 404)
    return p


def create(root: Path, key: str, name: str, location: str = "attachments") -> dict:
    """만들고 {path, rel(기록 폴더 안이면 records 기준 경로, 아니면 ''), name, is_dir, mtime, size} 를 돌려준다."""
    src, ext = _source(root, key)
    folder = _folder(root, location)
    is_dir = src is None
    target = _unique(folder, clean_name(name, ext), is_dir)
    try:
        if is_dir:
            target.mkdir()
        else:
            # 혹시 그 사이 생긴 같은 이름을 덮어쓰지 않도록 'x' 로 연다
            with open(src, "rb") as f, open(target, "xb") as g:
                shutil.copyfileobj(f, g)
            os.chmod(target, 0o666 & ~_umask())  # 양식이 읽기 전용이어도 만든 파일은 고칠 수 있게
    except FileExistsError as e:
        raise NewFileError("같은 이름의 파일이 막 생겼습니다. 다시 시도하세요", 409) from e
    except OSError as e:
        raise NewFileError(f"만들지 못했습니다 ({e.strerror or e}): {target}") from e
    st = target.stat()
    try:
        rel = target.resolve().relative_to(root.resolve()).as_posix()
    except ValueError:
        rel = ""
    return {"path": str(target), "rel": rel, "name": OS.nfc(target.name), "is_dir": is_dir,
            "mtime": st.st_mtime, "size": 0 if is_dir else st.st_size}


def _umask() -> int:
    m = os.umask(0)
    os.umask(m)
    return m


def undo(path: str, mtime: float, size: int) -> dict:
    """방금 만든 것을 지운다. 그 뒤 고친 파일(크기·시각이 다름)·안에 무엇을 넣은 폴더·하루 지난 것은 지우지 않는다."""
    p = Path(path)
    if not p.exists():
        return {"removed": False, "reason": "이미 없습니다"}
    st = p.stat()
    if time.time() - mtime > UNDO_WINDOW:
        return {"removed": False, "reason": "만든 지 오래되어 지우지 않았습니다"}
    try:
        if p.is_dir():
            if any(p.iterdir()):
                return {"removed": False, "reason": "폴더 안에 파일이 있어 지우지 않았습니다"}
            p.rmdir()
            return {"removed": True}
        if abs(st.st_mtime - mtime) > 1e-3 or st.st_size != size:
            return {"removed": False, "reason": "만든 뒤 고친 파일이라 지우지 않았습니다"}
        p.unlink()
    except OSError:
        return {"removed": False, "reason": "다른 프로그램이 열고 있어 지우지 못했습니다 (닫은 뒤 직접 지우세요)"}
    return {"removed": True}
