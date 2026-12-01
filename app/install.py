"""설치 도우미: run.bat / run.sh 가 앱을 켜기 전에 실행한다 (표준 라이브러리만 사용).

처음 쓰는 사람이 'Python 만 깔려 있으면 더블클릭으로 끝' 나게 하는 것이 목표다.
- 컴파일하지 않는다: 미리 만든 설치 파일(wheel)만 받는다(--only-binary). pip 가 그 PC에 맞는 파일이 있는 버전을 고른다.
- 회사 패키지 서버(pip index-url)에서 실패하면 공식 PyPI 에서 한 번 더 받는다.
- 필수(requirements.txt)와 선택(requirements-optional.txt: Word 내보내기·엑셀 미리 보기)을 나눈다. 선택 부품이 실패해도 앱은 켜진다.
- 실패해도 .venv 를 지우지 않고 logs/install.log 에 이 PC 정보와 오류를 남기고, 원인과 할 일을 한국어로 보여 준다.
- 바뀐 것이 없으면(패키지 목록·Python 이 같으면) 아무것도 하지 않아 실행이 느려지지 않는다.

사용: python -m app.install [--force]
"""
from __future__ import annotations

import hashlib
import json
import os
import platform
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REQ = ROOT / "requirements.txt"
OPT = ROOT / "requirements-optional.txt"
STAMP = Path(sys.prefix) / "pkgs.stamp"          # .venv/pkgs.stamp
LOG = ROOT / "logs" / "install.log"
PYPI = "https://pypi.org/simple"
OPT_RETRY_SEC = 12 * 3600                        # 선택 부품이 실패했으면 12시간마다 다시 시도
PIP_TIMEOUT = 900

OPTIONAL_LABEL = "Word 내보내기·Word·엑셀 파일 미리 보기 부품(python-docx, openpyxl)"


def _say(msg: str = "") -> None:
    try:
        print(msg, flush=True)
    except UnicodeEncodeError:
        print(msg.encode("ascii", "replace").decode(), flush=True)


def _read(p: Path) -> bytes:
    try:
        return p.read_bytes()
    except OSError:
        return b""


def fingerprint() -> str:
    """패키지 목록과 이 Python 이 같으면 같은 값 → 다시 설치할 필요 없음."""
    h = hashlib.sha256()
    for part in (_read(REQ), b"\0", _read(OPT), b"\0", sys.version.encode(), platform.machine().encode()):
        h.update(part)
    return h.hexdigest()[:16]


def load_stamp() -> dict:
    try:
        d = json.loads(STAMP.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}  # 예전 형식(requirements.txt 사본)이거나 없음 → 한 번 확인·설치


def save_stamp(d: dict) -> None:
    try:
        STAMP.write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass


def _run(args: list[str], timeout: int = PIP_TIMEOUT) -> tuple[bool, str]:
    env = dict(os.environ, PIP_NO_INPUT="1", PIP_DISABLE_PIP_VERSION_CHECK="1", PYTHONIOENCODING="utf-8")
    try:
        r = subprocess.run([sys.executable, "-m", "pip", *args], capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=timeout, env=env)
    except subprocess.TimeoutExpired:
        return False, f"pip {' '.join(args[:2])}: 시간 초과 ({timeout}초) — timed out"
    except OSError as e:
        return False, f"pip 를 실행하지 못했습니다: {e}"
    return r.returncode == 0, (r.stdout or "") + (r.stderr or "")


def pip_install(req: Path, index: str | None = None) -> tuple[bool, str]:
    args = ["install", "--only-binary=:all:", "-r", str(req)]
    if index:
        args += ["--index-url", index]
    return _run(args)


def custom_index() -> str:
    """pip 가 PyPI 가 아닌 패키지 서버(회사 미러 등)를 쓰도록 설정돼 있으면 그 주소."""
    for k in ("PIP_INDEX_URL", "PIP_EXTRA_INDEX_URL"):
        if os.environ.get(k):
            return os.environ[k]
    ok, out = _run(["config", "list"], timeout=60)
    if ok:
        for ln in out.splitlines():
            key, _, val = ln.partition("=")
            if key.strip().endswith(("index-url", "extra-index-url")):
                return val.strip().strip("'\"")
    return ""


def install_with_fallback(req: Path, log: list[str]) -> tuple[bool, str]:
    """설정된 곳에서 받고, 실패했는데 회사 서버를 쓰고 있었다면 공식 PyPI 에서 다시."""
    ok, out = pip_install(req)
    log.append(f"$ pip install --only-binary=:all: -r {req.name}\n{out.strip()}\n")
    if ok:
        return True, out
    idx = custom_index()
    if idx and PYPI not in idx:
        _say(f"  패키지 서버({idx})에서 받지 못해 공식 PyPI 에서 다시 받습니다…")
        ok2, out2 = pip_install(req, PYPI)
        log.append(f"$ pip install --only-binary=:all: -r {req.name} --index-url {PYPI}\n{out2.strip()}\n")
        return ok2, out + "\n" + out2
    return False, out


def env_info() -> str:
    bits = "64비트" if sys.maxsize > 2**32 else "32비트"
    return (f"Python {platform.python_version()} ({bits}, {platform.machine()}, "
            f"{'free-threaded' if 'free-threading' in sys.version else '일반'}) · {platform.platform()}")


def diagnose(out: str, index: str = "") -> str:
    """pip 오류 → 원인과 할 일 (한국어)."""
    low = (out or "").lower()
    py = env_info()
    if any(k in low for k in ("certificate verify failed", "ssl:", "sslerror", "certificate")):
        return ("인증서 오류로 패키지를 받지 못했습니다. 회사 PC라면 보안 프로그램·인증서 문제일 수 있습니다.\n"
                "  할 일: IT 담당자에게 pypi.org 접속(인증서)을 문의하거나, 사외망에서 다시 실행하세요.")
    if any(k in low for k in ("proxyerror", "failed to establish a new connection", "max retries exceeded",
                              "getaddrinfo failed", "name or service not known", "timed out", "connection reset",
                              "temporary failure in name resolution")):
        return ("인터넷(또는 회사 프록시)에 연결하지 못해 패키지를 받지 못했습니다.\n"
                "  할 일: 인터넷 연결을 확인하고 다시 실행하세요. 회사망이면 프록시 설정이 필요할 수 있습니다"
                " (예: set HTTPS_PROXY=http://프록시주소:포트 후 실행).")
    if any(k in low for k in ("no matching distribution", "could not find a version that satisfies")):
        msg = f"이 PC의 {py}에 맞는 설치 파일을 찾지 못했습니다."
        if index:
            msg += f"\n  회사 패키지 서버({index})를 쓰도록 설정돼 있어 공식 PyPI 에서도 다시 시도했지만 실패했습니다."
        return (msg + "\n  할 일: python.org 에서 Python 3.13 (64비트)을 설치한 뒤 앱 폴더의 .venv 폴더를 지우고 다시 실행하세요."
                " 회사망에서 pypi.org 가 막혀 있다면 IT 담당자에게 문의하세요.")
    if any(k in low for k in ("permission denied", "access is denied", "winerror 5", "being used by another process")):
        return ("다른 프로그램이 파일을 쓰고 있어 설치하지 못했습니다 (앱이 이미 켜져 있을 수 있음).\n"
                "  할 일: 열린 앱 창(검은 창)을 모두 닫고 다시 실행하세요.")
    if "no space left" in low or "not enough space" in low:
        return "디스크 공간이 부족합니다.\n  할 일: 공간을 확보한 뒤 다시 실행하세요."
    return ("패키지 설치 중 오류가 났습니다.\n"
            f"  할 일: 앱 폴더의 {LOG.relative_to(ROOT)} 파일을 개발자에게 보내 주세요.")


def write_log(lines: list[str]) -> None:
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        LOG.write_text("\n".join(lines) + "\n", encoding="utf-8")
    except OSError:
        pass


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    force = "--force" in argv
    fp = fingerprint()
    st = load_stamp()
    same = st.get("fp") == fp and not force
    need_core = not (same and st.get("core_ok"))
    need_opt = OPT.exists() and (not same or (not st.get("opt_ok") and time.time() - float(st.get("opt_at") or 0) > OPT_RETRY_SEC))
    if not need_core and not need_opt:
        return 0

    _say("필요한 패키지를 확인·설치합니다… (처음에는 1~2분 걸릴 수 있습니다)")
    log = [f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] 설치 기록", env_info(), f"앱 폴더: {ROOT}", f"python: {sys.executable}"]
    ok_v, ver = _run(["--version"], timeout=60)
    log.append(f"pip: {ver.strip() if ok_v else '알 수 없음'}")
    idx = custom_index()
    log.append(f"패키지 서버: {idx or 'PyPI (기본)'}\n")

    # 오래된 pip 는 새 형식의 설치 파일을 못 알아보므로 먼저 올린다 (실패해도 계속)
    ok_p, out_p = _run(["install", "--only-binary=:all:", "--upgrade", "pip"])
    log.append(f"$ pip install --upgrade pip → {'성공' if ok_p else '실패(계속 진행)'}\n{out_p.strip()[-800:]}\n")

    new = {"fp": fp, "core_ok": st.get("core_ok") if same else False, "opt_ok": st.get("opt_ok") if same else False,
           "opt_at": st.get("opt_at", 0)}
    if need_core:
        ok, out = install_with_fallback(REQ, log)
        new["core_ok"] = ok
        if not ok:
            reason = diagnose(out, idx)
            log.append("결과: 필수 패키지 설치 실패\n" + reason)
            write_log(log)
            save_stamp(new)
            _say()
            _say("[설치 실패] " + reason)
            _say(f"  설치 기록: {LOG}")
            return 1

    if need_opt:
        ok, out = install_with_fallback(OPT, log)
        new["opt_ok"], new["opt_at"] = ok, time.time()
        if not ok:
            reason = diagnose(out, idx)
            log.append(f"결과: 선택 부품 설치 실패 — {OPTIONAL_LABEL}\n" + reason)
            _say()
            _say(f"[알림] {OPTIONAL_LABEL}을 설치하지 못했습니다. 앱은 그대로 쓸 수 있고, Word 내보내기와 Word·엑셀 미리 보기만 안 됩니다.")
            _say("  " + reason.replace("\n", "\n  "))
            _say(f"  설치 기록: {LOG} (12시간 뒤 실행할 때 다시 시도합니다)")
            _say()
    log.append(f"결과: 필수 {'성공' if new['core_ok'] else '실패'} · 선택 {'성공' if new['opt_ok'] else '실패'}")
    write_log(log)
    save_stamp(new)
    return 0


if __name__ == "__main__":
    sys.exit(main())
