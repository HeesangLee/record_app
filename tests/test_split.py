"""큰 파일 나눠서 백업 (app/split.py) — 시험에서는 조각 크기를 1KB 로 낮춘다"""
import json
import os
import zipfile

import pytest
from fastapi.testclient import TestClient

from app import split as SP


@pytest.fixture(autouse=True)
def small_parts(monkeypatch):
    monkeypatch.setattr(SP, "PART_BYTES", 1024)
    monkeypatch.setattr(SP, "CHUNK", 300)


def test_split_packed_file_cut_only_and_join(tmp_path):
    p = tmp_path / "자료 묶음.zip"
    data = os.urandom(2500)
    p.write_bytes(data)
    inf = SP.info(p)
    assert inf["compress"] is False and inf["parts_est"] == 3
    r = SP.split(p)
    d = r["dir"]
    assert d.name == "자료 묶음.zip.나눔" and r["parts"] == 3 and not r["compressed"]
    assert sorted(x.name for x in d.iterdir()) == ["나눔.json", "되살리기 안내.txt", "자료 묶음.zip.001", "자료 묶음.zip.002", "자료 묶음.zip.003"]
    assert b"".join((d / f"자료 묶음.zip.00{k}").read_bytes() for k in (1, 2, 3)) == data  # copy /b 로 합쳐도 같음
    assert p.read_bytes() == data  # 원본 그대로
    # 같은 원본이 옆에 있으면 그대로
    assert SP.join(d)["existed"] is True
    # 원본이 없는 다른 PC: 되살림
    p.unlink()
    j = SP.join(d)
    assert j["path"] == p and p.read_bytes() == data and j["verified"]


def test_split_text_is_zipped_and_restored(tmp_path):
    p = tmp_path / "log.txt"
    text = ("ProjA 측정 기록 " * 400).encode()
    p.write_bytes(text)
    r = SP.split(p)
    assert r["compressed"] and r["bytes"] < len(text)
    names = sorted(x.name for x in r["dir"].iterdir())
    assert names[0].startswith("log.txt.zip.001") or "log.txt.zip.001" in names
    joined = b"".join((r["dir"] / x["name"]).read_bytes() for x in json.loads((r["dir"] / "나눔.json").read_text(encoding="utf-8"))["parts"])
    with zipfile.ZipFile(__import__("io").BytesIO(joined)) as z:  # 7-Zip 처럼 합쳐서 풀면 원래 파일
        assert z.read("log.txt") == text
    p.write_bytes(b"different")  # 옆에 다른 내용 → 새 이름으로 되살림
    j = SP.join(r["dir"])
    assert j["path"].name == "log (되살림).txt" and j["path"].read_bytes() == text


def test_resplit_replaces_and_refuses_foreign_folder(tmp_path):
    p = tmp_path / "a.mp4"
    p.write_bytes(os.urandom(3000))
    SP.split(p)
    p.write_bytes(os.urandom(1500))
    r = SP.split(p)
    assert r["parts"] == 2 and not (r["dir"] / "a.mp4.003").exists()
    q = tmp_path / "b.mp4"
    q.write_bytes(b"x" * 2000)
    (tmp_path / "b.mp4.나눔").mkdir()
    (tmp_path / "b.mp4.나눔" / "내 메모.txt").write_text("손대면 안 됨", encoding="utf-8")
    with pytest.raises(SP.SplitError):
        SP.split(q)
    assert (tmp_path / "b.mp4.나눔" / "내 메모.txt").exists()


def test_join_missing_part_and_corrupt(tmp_path):
    p = tmp_path / "c.zip"
    p.write_bytes(os.urandom(2100))
    d = SP.split(p)["dir"]
    p.unlink()
    (d / "c.zip.002").unlink()
    with pytest.raises(SP.SplitError, match="빠졌거나"):
        SP.join(d)
    assert not p.exists()


def test_api_split_link_and_backup_status(tmp_path, monkeypatch):
    from app import backup as B
    from app import config as C
    from app import server as SV
    monkeypatch.setattr(B, "MAX_FILE_BYTES", 1024)
    monkeypatch.setattr(SV, "MAX_FILE_BYTES", 1024, raising=False)
    monkeypatch.setenv("RECORD_APP_CONFIG", str(tmp_path / "config.json"))
    rec = tmp_path / "records"
    cfg = dict(C.DEFAULTS, records_dir=str(rec), open_browser=False)
    with TestClient(SV.create_app(cfg)) as c:
        d = c.post("/api/docs", json={"template": "", "title": "큰 자료", "folder": "notes"}).json()
        (rec / "attachments").mkdir(exist_ok=True)
        big = rec / "attachments" / "측정 영상.mp4"
        big.write_bytes(os.urandom(2500))
        inf = c.post("/api/split/info", json={"target": "../attachments/측정%20영상.mp4", "doc_id": d["id"]}).json()
        assert inf["size"] == 2500 and inf["limit"] == 1024
        r = c.post("/api/split", json={"target": "../attachments/측정%20영상.mp4", "doc_id": d["id"]}).json()
        assert r["parts"] == 3 and r["rel"] == "attachments/측정 영상.mp4.나눔"
        assert r["link"] == "../attachments/측정%20영상.mp4.나눔"
        # 노트 백업: 원본은 빠지고 '나눠 둠' 표시
        skipped = [x for x in B.Backup(rec, {})._exclude_large() if x["path"].startswith("attachments/")]  # 앱이 만든 안내 파일 등은 빼고
        assert skipped == [{"path": "attachments/측정 영상.mp4", "size": 2500, "split": "ok"}]
        # 기록 폴더 밖은 거절
        out = tmp_path / "밖.zip"
        out.write_bytes(b"x")
        assert c.post("/api/split/info", json={"target": str(out)}).status_code == 400
        big.unlink()
        j = c.post("/api/split/join", json={"target": "../attachments/측정%20영상.mp4.나눔", "doc_id": d["id"]}).json()
        assert j["rel"] == "attachments/측정 영상.mp4" and big.stat().st_size == 2500


def test_resplit_when_rename_is_blocked(tmp_path, monkeypatch):
    """백신 등이 새 조각을 잡고 있을 때: 잠깐이면 다시 시도, 계속 막히면 옛 조각을 그대로 둔다"""
    from pathlib import Path
    monkeypatch.setattr(SP.time, "sleep", lambda _s: None)
    p = tmp_path / "a.mp4"
    p.write_bytes(b"1" * 3000)
    d = SP.split(p)["dir"]
    real, left = Path.rename, {"n": 3}

    def rename(self, target):
        if self.name.endswith(".나눔.tmp") and left["n"] > 0:
            left["n"] -= 1
            raise PermissionError(13, "막힘")
        return real(self, target)
    monkeypatch.setattr(Path, "rename", rename)
    p.write_bytes(b"2" * 1500)
    assert SP.split(p)["parts"] == 2
    left["n"] = 10 ** 6
    p.write_bytes(b"3" * 5000)
    with pytest.raises(SP.SplitError, match="잠시 뒤"):
        SP.split(p)
    assert (d / "a.mp4.001").read_bytes() == b"2" * 1024 and p.stat().st_size == 5000
    assert sorted(x.name for x in tmp_path.iterdir()) == ["a.mp4", "a.mp4.나눔"]  # 남은 임시 폴더 없음
