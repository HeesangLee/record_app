"""앱 안내 파일(records/CLAUDE.md 등)을 앱 기본 안내와 맞추기."""
import pytest

from app import guides as G
from app.guides import Guides, merge3


@pytest.fixture
def env(tmp_path, monkeypatch):
    default = tmp_path / "default"
    (default / ".claude" / "commands").mkdir(parents=True)
    (default / "CLAUDE.md").write_text("# 안내\n- 규칙 1\n- 규칙 2\n", encoding="utf-8")
    (default / ".claude" / "commands" / "a.md").write_text("명령 A\n", encoding="utf-8")
    monkeypatch.setattr(G, "DEFAULT_DIR", default)
    root = tmp_path / "records"
    root.mkdir()
    return default, root


def test_merge3():
    base = "a\nb\nc\nd\n"
    assert merge3(base, "a\nB\nc\nd\n", "a\nb\nc\nd\ne\n") == "a\nB\nc\nd\ne\n"  # 다른 곳을 고침 → 둘 다
    assert merge3(base, "a\nB\nc\nd\n", "a\nX\nc\nd\n") is None  # 같은 줄을 서로 다르게
    assert merge3(base, base + "내 줄\n", base + "새 줄\n") is None  # 같은 자리에 서로 다른 줄
    assert merge3(base, "a\nB\nc\nd\n", "a\nB\nc\nd\n") == "a\nB\nc\nd\n"  # 똑같이 고침


def test_merge3_user_section_at_end():
    base = "# 안내\n\n## 명령\n- 하나\n"
    mine = base + "\n## 내 칸\n- 내 규칙\n"
    # 앱도 맨 끝에 새 칸 → 앱 안내 먼저, 내 칸은 맨 끝
    new = base + "\n## 새 칸\n- 새 규칙\n"
    m = merge3(base, mine, new)
    assert m == new + "\n## 내 칸\n- 내 규칙\n"
    # 그다음에 앱이 또 맨 끝에 더해도 이어짐
    new2 = new + "\n## 또 새 칸\n- 셋\n"
    assert merge3(new, m, new2) == new2 + "\n## 내 칸\n- 내 규칙\n"
    # 다른 곳을 함께 고쳤어도 둘 다 남음
    assert merge3(base, mine.replace("# 안내\n", "# 안내\n내 줄\n", 1), new) == m.replace("# 안내\n", "# 안내\n내 줄\n", 1)
    # 같은 제목의 칸을 앱도 더함 · 같은 줄을 서로 다르게 고침 → 사람이 고른다
    assert merge3(base, mine, base + "\n## 내 칸\n- 앱 규칙\n") is None
    assert merge3(base, mine.replace("- 하나", "- 나"), new.replace("- 하나", "- 앱")) is None


def test_sync_new_unchanged_and_missing_lines(env):
    default, root = env
    g = Guides(root)
    assert g.sync() == {"updated": [], "merged": [], "conflicts": []}  # 없던 파일은 넣는다
    assert (root / "CLAUDE.md").read_text(encoding="utf-8") == "# 안내\n- 규칙 1\n- 규칙 2\n"
    # 앱이 안내를 더함 → 안 고친 파일은 새 안내로
    (default / "CLAUDE.md").write_text("# 안내\n- 규칙 1\n- 규칙 2\n- 규칙 3\n", encoding="utf-8")
    assert g.sync()["updated"] == ["CLAUDE.md"]
    assert "규칙 3" in (root / "CLAUDE.md").read_text(encoding="utf-8")


def test_first_run_without_base(env):
    default, root = env
    # 예전 앱이 복사해 둔 파일 (기준 파일 없음): 빠진 줄만 있으면 새 안내로
    (root / "CLAUDE.md").write_text("# 안내\n- 규칙 1\n", encoding="utf-8")
    (root / ".claude" / "commands").mkdir(parents=True)
    (root / ".claude" / "commands" / "a.md").write_text("내가 바꾼 명령\n", encoding="utf-8")
    r = Guides(root).sync()
    assert r["updated"] == ["CLAUDE.md"] and r["conflicts"] == [".claude/commands/a.md"]
    assert (root / ".claude" / "commands" / "a.md").read_text(encoding="utf-8") == "내가 바꾼 명령\n"  # 고친 건 건드리지 않음


def test_user_edit_merged_or_conflict(env):
    default, root = env
    g = Guides(root)
    g.sync()
    (root / "CLAUDE.md").write_text("# 안내\n- 규칙 1 (우리 팀은 이렇게)\n- 규칙 2\n", encoding="utf-8")
    # 앱 안내가 바뀌어도 사용자만 고친 상태면 그대로
    assert g.sync() == {"updated": [], "merged": [], "conflicts": []}
    # 앱이 다른 곳에 줄을 더함 → 합친다
    (default / "CLAUDE.md").write_text("# 안내\n- 규칙 1\n- 규칙 2\n- 규칙 3\n", encoding="utf-8")
    assert g.sync()["merged"] == ["CLAUDE.md"]
    assert (root / "CLAUDE.md").read_text(encoding="utf-8") == "# 안내\n- 규칙 1 (우리 팀은 이렇게)\n- 규칙 2\n- 규칙 3\n"
    # 앱이 사용자가 고친 같은 줄을 바꿈 → 그대로 두고 알림
    (default / "CLAUDE.md").write_text("# 안내\n- 규칙 1 개정\n- 규칙 2\n- 규칙 3\n", encoding="utf-8")
    assert g.sync()["conflicts"] == ["CLAUDE.md"]
    d = g.detail("CLAUDE.md")
    assert "-- 규칙 1 (우리 팀은 이렇게)" in d["diff"] and "+- 규칙 1 개정" in d["diff"]
    # 내 것 그대로 두기 → 다음에 다시 알리지 않음
    g.keep_mine("CLAUDE.md")
    assert g.sync()["conflicts"] == [] and "우리 팀" in (root / "CLAUDE.md").read_text(encoding="utf-8")
    # 앱 안내로 바꾸기 → 지금 파일은 휴지통 쪽에 보관
    r = g.apply_default("CLAUDE.md")
    assert (root / r["backup"]).read_text(encoding="utf-8").count("우리 팀") == 1
    assert (root / "CLAUDE.md").read_text(encoding="utf-8") == (default / "CLAUDE.md").read_text(encoding="utf-8")
    with pytest.raises(ValueError):
        g.apply_default("../x.md")


def test_api(tmp_path, monkeypatch):
    import json

    from fastapi.testclient import TestClient

    from app import config as C
    from app.server import create_app
    rec = tmp_path / "rec"
    rec.mkdir()
    (rec / "CLAUDE.md").write_text("내가 쓴 안내\n", encoding="utf-8")  # 기본 안내에 없는 줄 → 알림
    conf = tmp_path / "config.json"
    conf.write_text(json.dumps({"records_dir": str(rec), "open_browser": False}), encoding="utf-8")
    monkeypatch.setenv("RECORD_APP_CONFIG", str(conf))
    with TestClient(create_app(C.load())) as c:
        assert c.get("/api/meta").json()["guide_conflicts"] == ["CLAUDE.md"]
        g = c.get("/api/guides").json()
        assert g["conflicts"][0]["rel"] == "CLAUDE.md" and "CLAUDE.md" in g["files"]
        assert c.post("/api/guides/keep", json={"rel": "CLAUDE.md"}).status_code == 200
        assert c.get("/api/meta").json()["guide_conflicts"] == []
        r = c.post("/api/guides/apply", json={"rel": "CLAUDE.md"}).json()
        assert (rec / r["backup"]).read_text(encoding="utf-8") == "내가 쓴 안내\n"
        assert c.post("/api/guides/apply", json={"rel": "../x"}).status_code == 400
