"""설정 파일 (record_app/config.json). RECORD_APP_CONFIG 환경변수로 다른 파일 지정 가능 (테스트용)."""
from __future__ import annotations

import json
import os
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent.parent


def default_records_dir() -> str:
    """처음 실행한 PC의 기본 기록 폴더: 문서(Documents)/records. 설정 화면에서 바꿀 수 있다."""
    docs = Path.home() / "Documents"
    return str((docs if docs.is_dir() else Path.home()) / "records")


DEFAULTS = {
    "records_dir": default_records_dir(),
    "host": "127.0.0.1",
    "port": 8770,
    "open_browser": True,
    "show_summary": True,
    "autosave_ms": 1500,
    "code_theme": "github-dark",
    "ui_theme": "system",  # 화면 테마: system(운영체제 설정 따름) · light · dark
    # GitHub 업데이트: 저장소(owner/name)와 브랜치. 비우면 업데이트 확인 안 함
    "update_repo": "HeesangLee/record_app",
    "update_branch": "main",
    "update_check": True,
    # 업데이트 방식: confirm(확인 후 업데이트: 새 버전이 있으면 알리고 [업데이트]를 눌러 받음, 기본) ·
    # auto(자동 업데이트: 켤 때 새 버전이 있으면 바로 받아 다시 시작) · off(확인 안 함)
    "update_mode": "confirm",
    # 노트 백업(git): 기록 폴더를 별도 git 저장소로 커밋·push. PC마다 다르게 설정
    "backup_remote": "",
    "backup_branch": "",
    "backup_auto": "off",
    # 달력 보기에 함께 보여 줄 구글 캘린더(iCal 비공개 주소) 목록: [{id, name, url, color, show}]. PC마다 다르게
    "gcal": [],
    # 문서 스타일 (편집기·보기·PDF/Word 모양): {"preset": 미리 만든 스타일, "custom": 바꾼 값}. md 에는 저장 안 함
    "doc_style": {"preset": "default", "custom": {}},
    # 다른 노트 저장소(읽기 전용 보기): [{key, name, url, branch}]. 받은 내용은 records/.index/sources/ 에. PC마다 다르게
    "sources": [],
    # 링크 날짜 표시(화면에만): 본문 칩 off·updated·both, 표시 date·relative, 노트보다 나중에 바뀐 링크 ● (PC마다)
    "link_dates": {"inline": "off", "format": "date", "newer_mark": True},
    # 본문 링크 앞 종류 아이콘(화면에만): 파일·폴더는 늘, 노트 📝·웹 🌐 은 끌 수 있음 (PC마다)
    "link_icons": {"notes": True, "web": True},
    # 본문 링크 모양(화면에만): 파란 글자색, 밑줄 solid(보통)·soft(연하게, 마우스를 올리면 진하게)·none (PC마다)
    "link_style": {"color": True, "underline": "solid"},
    # 글을 칠 때 --> 를 → 로 바꾸기 (PC마다)
    "auto_symbols": True,
    # 기간 정리(주간·월간 …)에서 늘 뺄 태그 (만들 때 이번에만 풀 수 있음). PC마다
    "period_exclude": [],
}


UPDATE_MODES = ("confirm", "auto", "off")


def update_mode(cfg: dict) -> str:
    m = cfg.get("update_mode")
    if m in UPDATE_MODES:
        return m
    return "off" if cfg.get("update_check") is False else "confirm"


def config_path() -> Path:
    env = os.environ.get("RECORD_APP_CONFIG")
    return Path(env) if env else APP_DIR / "config.json"


def load() -> dict:
    p = config_path()
    cfg = dict(DEFAULTS)
    if p.exists():
        try:
            raw = json.loads(p.read_text(encoding="utf-8-sig"))
            cfg.update(raw)
            if "update_mode" not in raw and raw.get("update_check") is False:
                cfg["update_mode"] = "off"  # update_mode 가 없던 예전 설정: '확인 안 함'이었던 것은 그대로
        except (OSError, ValueError) as e:
            # 기본값으로 넘어가면 엉뚱한 records 폴더를 열 수 있으므로 멈춘다
            raise SystemExit(f"[config] 설정 파일을 읽을 수 없습니다: {p}\n  {e}\n  (경로의 \\ 는 \\\\ 로 쓰거나 / 를 쓰세요)")
    elif os.environ.get("RECORD_APP_CONFIG"):
        raise SystemExit(f"[config] 지정한 설정 파일이 없습니다: {p}")
    else:
        save(cfg)
    return cfg


def save(cfg: dict) -> None:
    p = config_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
