"""노트 백업: GitHub 한도(100MB)를 넘는 파일은 백업에서 빼고, 이미 커밋된 올리지 못한 백업은 그 파일 없이 다시 묶는다.
시험에서는 한도를 1KB 로 낮춰 작은 파일로 확인한다."""
import shutil
import subprocess

import pytest

from app import backup as B

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="git 없음")


def git(cwd, *args):
    return subprocess.run(["git", "-c", "core.quotepath=false", "-C", str(cwd), *args], check=True, capture_output=True, text=True,
                          encoding="utf-8").stdout.strip()


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(B, "MAX_FILE_BYTES", 1024)
    bare = tmp_path / "remote.git"
    subprocess.run(["git", "init", "-q", "--bare", str(bare)], check=True)
    rec = tmp_path / "records"
    (rec / "notes").mkdir(parents=True)
    (rec / "notes" / "a.md").write_text("# a\n", encoding="utf-8")
    bk = B.Backup(rec, {"backup_remote": str(bare), "backup_branch": "backup-test"})
    return bk, rec, bare


def remote_files(bare):
    return git(bare, "ls-tree", "-r", "--name-only", "backup-test").splitlines()


def test_classify_names_large_file():
    err = ("remote: error: File inbox/0국책과제.zip is 133.84 MB; this exceeds GitHub's file size limit of 100.00 MB\n"
           "remote: error: GH001: Large files detected.\n ! [remote rejected] backup-pc -> backup-pc (pre-receive hook declined)\n"
           "error: failed to push some refs")
    c = B.classify(err)
    assert c["kind"] == "toolarge"  # 'rejected'(다른 PC와 브랜치 겹침)로 잘못 읽지 않는다
    assert c["title"].endswith(": inbox/0국책과제.zip")


def test_large_file_skipped_and_kept_on_disk(env):
    bk, rec, bare = env
    (rec / "inbox").mkdir()
    (rec / "inbox" / "큰 자료 [1].zip").write_bytes(b"x" * 2000)
    r = bk.run(reason="수동")
    assert r["pushed"] and [s["path"] for s in r["skipped"]] == ["inbox/큰 자료 [1].zip"]
    assert "inbox/큰 자료 [1].zip" not in remote_files(bare) and "notes/a.md" in remote_files(bare)
    assert (rec / "inbox" / "큰 자료 [1].zip").stat().st_size == 2000  # 파일은 그대로
    # 작아지면 다음 백업부터 다시 들어간다
    (rec / "inbox" / "큰 자료 [1].zip").write_bytes(b"small")
    r = bk.run(reason="수동")
    assert not r.get("skipped") and "inbox/큰 자료 [1].zip" in remote_files(bare)
    assert B.EXCLUDE_BEGIN not in (rec / ".git" / "info" / "exclude").read_text(encoding="utf-8")


def test_unpushed_commit_with_large_file_is_repacked(env):
    bk, rec, bare = env
    bk.run(reason="수동")  # 첫 백업은 올라감
    # 앱을 고치기 전처럼 큰 파일이 든 커밋이 이 PC에만 있는 상태
    (rec / "inbox").mkdir()
    (rec / "inbox" / "big.zip").write_bytes(b"x" * 2000)
    (rec / "notes" / "b.md").write_text("# b\n", encoding="utf-8")
    git(rec, "add", "-A")
    git(rec, "commit", "-q", "-m", "옛 백업 (큰 파일 포함)")
    r = bk.run(reason="수동")
    assert r["pushed"] and r["repacked"] == ["inbox/big.zip"]
    files = remote_files(bare)
    assert "notes/b.md" in files and "inbox/big.zip" not in files
    assert (rec / "inbox" / "big.zip").exists()
    assert "big.zip" not in git(bare, "log", "--all", "--name-only", "--format=")  # 원격 기록 어디에도 없음
