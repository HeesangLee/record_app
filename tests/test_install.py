"""설치 도우미(app/install.py) 테스트. 실제 pip 는 부르지 않고 _run 을 바꿔 끼운다."""
import json
import subprocess
import sys

import pytest

from app import install as I


@pytest.fixture
def fake(tmp_path, monkeypatch):
    """requirements·stamp·log 를 임시 폴더로, pip 호출은 기록만 하고 정해 둔 결과를 돌려준다."""
    req = tmp_path / "requirements.txt"
    opt = tmp_path / "requirements-optional.txt"
    req.write_text("fastapi\n", encoding="utf-8")
    opt.write_text("python-docx\n", encoding="utf-8")
    monkeypatch.setattr(I, "ROOT", tmp_path)
    monkeypatch.setattr(I, "REQ", req)
    monkeypatch.setattr(I, "OPT", opt)
    monkeypatch.setattr(I, "STAMP", tmp_path / "pkgs.stamp")
    monkeypatch.setattr(I, "LOG", tmp_path / "logs" / "install.log")
    for k in ("PIP_INDEX_URL", "PIP_EXTRA_INDEX_URL"):
        monkeypatch.delenv(k, raising=False)
    state = {"calls": [], "results": {}, "config": ""}

    def run(args, timeout=I.PIP_TIMEOUT):
        state["calls"].append(args)
        if args[:2] == ["config", "list"]:
            return True, state["config"]
        if args == ["--version"]:
            return True, "pip 25.0"
        if "pip" in args:  # pip 올리기
            return True, ""
        key = ("opt" if "requirements-optional.txt" in " ".join(args) else "req") + ("+pypi" if I.PYPI in args else "")
        return state["results"].get(key, (True, "Successfully installed"))

    monkeypatch.setattr(I, "_run", run)
    return state


def installs(state):
    return [c for c in state["calls"] if c[:1] == ["install"] and "pip" not in c]


def test_first_install_then_skip(fake):
    assert I.main([]) == 0
    st = json.loads(I.STAMP.read_text(encoding="utf-8"))
    assert st["core_ok"] and st["opt_ok"] and st["fp"] == I.fingerprint()
    assert all("--only-binary=:all:" in c for c in installs(fake))  # 컴파일하지 않는다
    assert "설치 기록" in I.LOG.read_text(encoding="utf-8")
    fake["calls"].clear()
    assert I.main([]) == 0 and fake["calls"] == []  # 바뀐 것 없으면 아무것도 안 함
    I.REQ.write_text("fastapi\nuvicorn\n", encoding="utf-8")  # 업데이트로 목록이 바뀌면 다시
    assert I.main([]) == 0 and len(installs(fake)) == 2


def test_old_stamp_format_reinstalls_once(fake):
    I.STAMP.write_text("fastapi\n", encoding="utf-8")  # 예전 run.bat 이 만든 requirements.txt 사본
    assert I.main([]) == 0 and len(installs(fake)) == 2


def test_company_index_falls_back_to_pypi(fake):
    fake["config"] = "global.index-url='https://nexus.example.com/simple'\n"
    fake["results"]["req"] = (False, "ERROR: No matching distribution found for lxml")
    assert I.main([]) == 0
    reqs = [c for c in installs(fake) if "requirements.txt" in " ".join(c)]
    assert len(reqs) == 2 and I.PYPI in reqs[1]


def test_core_failure_keeps_venv_and_explains(fake, capsys):
    fake["results"]["req"] = (False, "ERROR: Could not find a version that satisfies the requirement pydantic-core")
    assert I.main([]) == 1
    out = capsys.readouterr().out
    assert "설치 실패" in out and "Python 3.13" in out and "install.log" in out
    assert "설치 실패" in I.LOG.read_text(encoding="utf-8")
    assert json.loads(I.STAMP.read_text(encoding="utf-8"))["core_ok"] is False
    fake["calls"].clear()
    fake["results"].pop("req")
    assert I.main([]) == 0 and installs(fake)  # 고친 뒤 다시 실행하면 이어서 설치


def test_optional_failure_still_runs_and_retries_later(fake, capsys):
    fake["results"]["opt"] = (False, "Failed to establish a new connection")
    assert I.main([]) == 0  # 앱은 켜진다
    assert "Word 내보내기와 Word·엑셀 미리 보기만 안 됩니다" in capsys.readouterr().out
    st = json.loads(I.STAMP.read_text(encoding="utf-8"))
    assert st["core_ok"] and not st["opt_ok"]
    fake["calls"].clear()
    assert I.main([]) == 0 and fake["calls"] == []  # 바로 다시 켤 때는 기다리지 않음
    st["opt_at"] -= I.OPT_RETRY_SEC + 1
    I.STAMP.write_text(json.dumps(st), encoding="utf-8")
    fake["results"].pop("opt")
    assert I.main([]) == 0
    assert [c for c in installs(fake) if "requirements-optional.txt" in " ".join(c)]
    assert json.loads(I.STAMP.read_text(encoding="utf-8"))["opt_ok"]


def test_diagnose_messages():
    assert "인증서" in I.diagnose("SSLError(SSLCertVerificationError('certificate verify failed'))")
    assert "프록시" in I.diagnose("ProxyError('Cannot connect to proxy.')")
    assert "회사 패키지 서버" in I.diagnose("No matching distribution found for lxml", "https://nexus/simple")
    assert "창" in I.diagnose("[WinError 5] Access is denied")
    assert "install.log" in I.diagnose("뭔가 다른 오류")


def test_app_runs_without_python_docx(tmp_path):
    """Word 부품이 없어도 서버·PDF 쪽은 불러와지고, Word 내보내기는 이유를 알려 준다."""
    code = (
        "import sys; sys.modules['docx'] = None\n"
        "import app.server\n"
        "from app import export as X\n"
        "assert X.DOCX_ERROR\n"
        "try:\n"
        "    X.to_docx({'title': 't'}, '', None, None, None, False)\n"
        "except X.ExportError as e:\n"
        "    assert 'python-docx' in str(e)\n"
        "else:\n"
        "    raise SystemExit('no error')\n"
    )
    r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, encoding="utf-8", errors="replace")
    assert r.returncode == 0, r.stderr
