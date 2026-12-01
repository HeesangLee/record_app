"""표 파일 미리 보기: 엑셀(.xlsx·.xlsm)과 CSV·TSV 를 시트별 칸 글자로 읽는다 (보기 전용, 원본은 건드리지 않음).

- 엑셀은 openpyxl(선택 부품, requirements-optional.txt). 없으면 이유를 알려 준다.
- 수식 칸은 엑셀이 마지막으로 저장한 계산 값(data_only)을 보여 준다. 글꼴·색·병합·그림은 빼고 값만.
- 시트마다 앞 300줄 · 60칸까지, 끝의 빈 줄·빈 칸은 뺀다.
"""
from __future__ import annotations

import datetime as dt
from pathlib import Path

MAX_ROWS = 300
MAX_COLS = 60
SHEET_EXT = {".xlsx", ".xlsm", ".csv", ".tsv"}
XLSX_MISSING = ("엑셀 미리 보기 부품(openpyxl)이 이 PC에 설치되지 않았습니다. 앱 폴더의 logs/install.log 에 이유가 있습니다. "
                "원인을 해결한 뒤 run.bat(맥은 run.command)을 다시 실행하면 설치를 다시 시도합니다. 원래 파일은 [기본 프로그램으로 열기]로 보세요.")


class SheetError(Exception):
    pass


def is_sheet(name: str) -> bool:
    return Path(name).suffix.lower() in SHEET_EXT


def _cell(v) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, dt.datetime):
        return v.strftime("%Y-%m-%d") if (v.hour, v.minute, v.second) == (0, 0, 0) else v.strftime("%Y-%m-%d %H:%M")
    if isinstance(v, (dt.date, dt.time)):
        return v.isoformat()
    if isinstance(v, float):
        if v.is_integer() and abs(v) < 1e15:
            return str(int(v))
        return f"{v:.10g}"
    return str(v)


def _trim(rows: list[list[str]]) -> list[list[str]]:
    while rows and not any(c.strip() for c in rows[-1]):
        rows.pop()
    width = max((max((i + 1 for i, c in enumerate(r) if c.strip()), default=0) for r in rows), default=0)
    return [r[:width] + [""] * (width - len(r[:width])) for r in rows]


def read_xlsx(p: Path, max_rows: int = MAX_ROWS, max_cols: int = MAX_COLS) -> list[dict]:
    try:
        import openpyxl
    except ImportError as e:  # 선택 부품
        raise SheetError(XLSX_MISSING) from e
    try:
        wb = openpyxl.load_workbook(str(p), read_only=True, data_only=True)
    except Exception as e:  # noqa: BLE001 — 암호 걸린 파일·깨진 파일 등
        raise SheetError(f"엑셀 파일을 읽지 못했습니다 (암호가 걸렸거나 다른 형식일 수 있음): {e}") from e
    out = []
    try:
        for ws in wb.worksheets:
            rows, more = [], False
            for i, row in enumerate(ws.iter_rows(values_only=True)):
                if i >= max_rows:
                    more = True
                    break
                rows.append([_cell(v) for v in row[:max_cols]])
            total = ws.max_row or len(rows)
            cols = ws.max_column or 0
            out.append({"name": ws.title, "rows": _trim(rows), "truncated": more or cols > max_cols,
                        "total_rows": total, "total_cols": cols, "hidden": ws.sheet_state != "visible"})
    finally:
        wb.close()
    return out


def read_sheets(p: Path) -> dict:
    """{'sheets': [{name, rows, truncated, total_rows, total_cols, hidden}]}"""
    ext = p.suffix.lower()
    if ext in (".xlsx", ".xlsm"):
        return {"sheets": read_xlsx(p)}
    if ext in (".csv", ".tsv"):
        from .inbox import csv_rows
        rows = csv_rows(p, MAX_ROWS + 1)
        return {"sheets": [{"name": p.name, "rows": _trim([r[:MAX_COLS] for r in rows[:MAX_ROWS]]), "truncated": len(rows) > MAX_ROWS,
                            "total_rows": len(rows), "total_cols": max((len(r) for r in rows), default=0), "hidden": False}]}
    raise SheetError("표 파일(xlsx·xlsm·csv·tsv)만 미리 볼 수 있습니다")
