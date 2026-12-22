"""큰 파일 나눠서 백업: GitHub 은 파일 하나가 100MB 를 넘으면 받지 않으므로, 사용자가 고른 큰 파일을
같은 폴더의 `<이름>.나눔/` 에 90MB 조각으로 나눠 둔다. 원본은 그대로 두고(백업에서는 계속 빠짐) 조각이 백업된다.

- 이미 압축된 파일(zip·동영상·사진·Office 문서 등)은 자르기만, 그 밖은 zip 으로 압축한 뒤 자른다.
- 조각 이름은 `이름.001`, `이름.002` … (압축했으면 `이름.zip.001` …) → 7-Zip·반디집으로도 바로 풀린다.
- `나눔.json` 에 원래 이름·크기·SHA-256 을 적어, 앱의 [원래 파일로 합치기]가 되살린 뒤 같은지 확인한다.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import shutil
import time
import zipfile
from pathlib import Path

PART_BYTES = 90 * 1024 * 1024
DIR_SUFFIX = ".나눔"
MANIFEST = "나눔.json"
GUIDE = "되살리기 안내.txt"
CHUNK = 1024 * 1024
# 다시 압축해도 거의 줄지 않는 형식 → 자르기만
PACKED = {
    ".zip", ".7z", ".rar", ".gz", ".tgz", ".bz2", ".xz", ".zst", ".alz", ".egg", ".cab",
    ".mp4", ".mov", ".avi", ".mkv", ".wmv", ".webm", ".m4v", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".wav",
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".avif",
    ".docx", ".xlsx", ".pptx", ".hwpx", ".odt", ".ods", ".odp", ".pdf", ".iso", ".dmg", ".apk", ".jar",
}


class SplitError(Exception):
    pass


def parts_dir(p: Path) -> Path:
    return p.with_name(p.name + DIR_SUFFIX)


def is_parts_dir(p: Path) -> bool:
    return p.is_dir() and (p / MANIFEST).is_file()


def read_manifest(d: Path) -> dict:
    try:
        return json.loads((d / MANIFEST).read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise SplitError("나눔 정보(나눔.json)를 읽지 못했습니다 — 앱이 나눈 폴더가 아닙니다") from e


def _sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        while b := f.read(CHUNK):
            h.update(b)
    return h.hexdigest()


def info(p: Path) -> dict:
    """나누기 전 안내: 크기, 압축할지, 대략 조각 수, 이미 나눈 조각"""
    if not p.is_file():
        raise SplitError("파일이 없습니다")
    size = p.stat().st_size
    compress = p.suffix.lower() not in PACKED
    out = {"name": p.name, "size": size, "compress": compress, "parts_est": max(1, -(-size // PART_BYTES)),
           "part_mb": PART_BYTES // 1048576}
    d = parts_dir(p)
    if is_parts_dir(d):
        try:
            m = read_manifest(d)
            out["existing"] = {"made": m.get("made"), "parts": len(m.get("parts", [])),
                               "bytes": sum(x.get("size", 0) for x in m.get("parts", [])),
                               "stale": p.stat().st_mtime > (d / MANIFEST).stat().st_mtime}
        except SplitError:
            pass
    return out


def _rename(a: Path, b: Path):
    """Windows 는 백신·색인이 방금 쓴 파일을 잠깐 열고 있으면 폴더 이름 바꾸기를 막는다 → 잠시 뒤 다시"""
    for k in range(12):
        try:
            a.rename(b)
            return
        except PermissionError:
            if k == 11:
                raise SplitError("다른 프로그램(백신 등)이 조각 파일을 쓰고 있어 마치지 못했습니다. 잠시 뒤 다시 해 주세요") from None
            time.sleep(0.05 * 2 ** min(k, 5))


def _swap_in(tmp: Path, d: Path):
    """새 조각 폴더를 제자리에. 옛 조각은 새 조각이 자리 잡은 뒤에 지운다 (실패하면 옛 조각을 되돌림)"""
    old = d.with_name(d.name + ".old.tmp")
    if not d.exists():
        _rename(tmp, d)
        return
    shutil.rmtree(old, ignore_errors=True)
    _rename(d, old)
    try:
        _rename(tmp, d)
    except BaseException:
        _rename(old, d)
        raise
    shutil.rmtree(old, ignore_errors=True)


def split(p: Path) -> dict:
    """p 를 같은 폴더의 `<이름>.나눔/` 에 조각으로. 이미 있으면(앱이 만든 것만) 새로 바꾼다. 원본은 그대로."""
    if not p.is_file():
        raise SplitError("파일이 없습니다")
    d = parts_dir(p)
    if d.exists() and not is_parts_dir(d):
        raise SplitError(f"같은 이름의 폴더가 이미 있습니다: {d.name} (앱이 만든 조각 폴더가 아니라 건드리지 않음)")
    tmp = d.with_name(d.name + ".tmp")  # 만드는 동안은 *.tmp → 백업에 반쯤 들어가지 않음
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir()
    try:
        size = p.stat().st_size
        compress = p.suffix.lower() not in PACKED
        if compress:
            src = tmp / (p.name + ".zip")
            with zipfile.ZipFile(src, "w", zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as z:
                z.write(p, arcname=p.name)
            base = p.name + ".zip"
        else:
            src, base = p, p.name
        parts = []
        with src.open("rb") as f:
            k = 0
            while True:
                k += 1
                name = f"{base}.{k:03d}"
                written = 0
                with (tmp / name).open("wb") as out:
                    while written < PART_BYTES and (b := f.read(min(CHUNK, PART_BYTES - written))):
                        out.write(b)
                        written += len(b)
                if not written:
                    (tmp / name).unlink()
                    break
                parts.append({"name": name, "size": written})
                if written < PART_BYTES:
                    break
        if compress:
            src.unlink()
        made = dt.datetime.now().isoformat(timespec="seconds")
        manifest = {"name": p.name, "size": size, "sha256": _sha256(p), "compressed": compress,
                    "parts": parts, "made": made, "by": "record_app"}
        (tmp / MANIFEST).write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
        (tmp / GUIDE).write_text(_guide(manifest), encoding="utf-8")
        _swap_in(tmp, d)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    return {"dir": d, "parts": len(parts), "bytes": sum(x["size"] for x in parts), "compressed": compress, "name": p.name}


def _guide(m: dict) -> str:
    first = m["parts"][0]["name"]
    joined = first[:-4]
    lines = [
        f"이 폴더는 '{m['name']}' ({m['size'] / 1048576:.1f}MB)를 {len(m['parts'])}조각으로 나눈 것입니다 ({m['made']}).",
        "GitHub 노트 백업은 100MB 넘는 파일을 받지 않아 업무기록앱이 나눠 두었습니다.",
        "",
        "되살리는 방법 (하나만 하면 됩니다)",
        "1) 업무기록앱: 이 폴더를 링크한 곳의 말풍선에서 [원래 파일로 합치기]",
        f"2) 7-Zip·반디집: {first} 을 열거나 풀기" + (" (압축 파일이 풀리며 원래 파일이 나옵니다)" if m["compressed"] else ""),
        f"3) Windows 명령 창(이 폴더에서): copy /b \"{joined}.*\" \"{joined}\"",
        f"   맥 터미널(이 폴더에서): cat \"{joined}\".[0-9][0-9][0-9] > \"{joined}\"",
    ]
    if m["compressed"]:
        lines.append(f"   → 만들어진 {joined} 의 압축을 풀면 원래 파일입니다.")
    lines += ["", f"원래 파일 SHA-256: {m['sha256']}", ""]
    return "\r\n".join(lines)


def join(d: Path) -> dict:
    """조각 폴더 → 원래 파일을 폴더 옆에 되살림 (같은 이름이 있으면 내용이 같을 때는 그대로, 다르면 새 이름)."""
    if not d.is_dir():
        raise SplitError("조각 폴더가 없습니다")
    m = read_manifest(d)
    for x in m.get("parts", []):
        q = d / x["name"]
        if not q.is_file() or q.stat().st_size != x["size"]:
            raise SplitError(f"조각이 빠졌거나 크기가 다릅니다: {x['name']} (백업을 다 받았는지 확인하세요)")
    name = Path(m["name"]).name
    target = d.parent / name
    if target.exists():
        if target.is_file() and target.stat().st_size == m["size"] and _sha256(target) == m["sha256"]:
            return {"path": target, "existed": True, "verified": True}
        stem, suf = Path(name).stem, Path(name).suffix
        k = 1
        while target.exists():
            target = d.parent / f"{stem} (되살림{'' if k == 1 else ' ' + str(k)}){suf}"
            k += 1
    tmp = d.parent / (target.name + ".되살리는중.tmp")
    try:
        with tmp.open("wb") as out:
            for x in m["parts"]:
                with (d / x["name"]).open("rb") as f:
                    shutil.copyfileobj(f, out, CHUNK)
        if m.get("compressed"):
            with zipfile.ZipFile(tmp) as z:
                member = next((i for i in z.infolist() if not i.is_dir()), None)
                if member is None:
                    raise SplitError("조각 안의 압축 파일이 비어 있습니다")
                with z.open(member) as src, target.open("wb") as out:
                    shutil.copyfileobj(src, out, CHUNK)
            tmp.unlink()
        else:
            tmp.rename(target)
    except zipfile.BadZipFile as e:
        tmp.unlink(missing_ok=True)
        raise SplitError("조각을 합친 압축 파일이 깨졌습니다") from e
    except BaseException:
        tmp.unlink(missing_ok=True)
        target.unlink(missing_ok=True) if target.exists() and target.stat().st_size == 0 else None
        raise
    ok = _sha256(target) == m["sha256"]
    if not ok:
        raise SplitError(f"되살린 파일이 원래와 다릅니다 (SHA-256 불일치): {target.name}")
    return {"path": target, "existed": False, "verified": True}
