"""문서 스타일: 편집기·문서 보기·PDF/Word 내보내기의 모양 (md 파일에는 저장하지 않음).

config.json 의 doc_style = {"preset": "notion", "custom": {바꾼 값만}}.
미리 만든 스타일은 많이 쓰는 앱들의 '느낌'을 참고했다 (글꼴 크기·줄 간격·제목·표 모양). 이름·로고·글꼴 파일은 쓰지 않는다.
화면(웹)은 resolve() 결과로 CSS 를 만들고(web/src/main.js applyDocStyle), PDF 는 print_css(), Word·ODT 는 docx_style() 을 쓴다.
"""
from __future__ import annotations

import re

FONTS = {
    "default": "'Noto Sans KR', 'Malgun Gothic', 'Apple SD Gothic Neo', system-ui, sans-serif",
    "system": "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Apple SD Gothic Neo', 'Malgun Gothic', sans-serif",
    "malgun": "'Malgun Gothic', '맑은 고딕', 'Apple SD Gothic Neo', sans-serif",
    "nanum": "'NanumGothic', '나눔고딕', 'Malgun Gothic', 'Apple SD Gothic Neo', sans-serif",
    "pretendard": "'Pretendard', 'Pretendard Variable', 'Apple SD Gothic Neo', 'Malgun Gothic', sans-serif",
    "avenir": "'Avenir Next', 'Avenir', 'Segoe UI', 'Apple SD Gothic Neo', 'Malgun Gothic', sans-serif",
    "serif": "'Noto Serif KR', 'AppleMyungjo', 'Batang', '바탕', serif",
    "mono": "'D2Coding', 'JetBrains Mono', 'SF Mono', Consolas, 'Apple SD Gothic Neo', monospace",
}
FONT_LABELS = {
    "default": "기본 (Noto Sans KR · 맑은 고딕)", "system": "시스템 글꼴", "malgun": "맑은 고딕", "nanum": "나눔고딕",
    "pretendard": "Pretendard (설치된 경우)", "avenir": "Avenir · Segoe 계열", "serif": "명조 (바탕 · AppleMyungjo)", "mono": "고정폭 (D2Coding 등)",
}
# Word 로 내보낼 때 쓸 글꼴 이름 (PC 에 있는 것)
DOCX_FONT = {"serif": "바탕", "mono": "D2Coding", "nanum": "나눔고딕"}

DEFAULT = {
    "font": "default", "size": 15, "line": 1.65, "para": 0.5, "width": 860,
    "h1": 24, "h2": 19, "h3": 16, "hColor": "", "h1Color": "", "h2Color": "", "h3Color": "",  # h1~h3Color 가 비면 hColor(공통)
    "hWeight": 700, "hRule": "none",
    "tableHead": "", "tableHeadText": "", "tableStripe": "", "tableBorder": "", "cellPad": "normal", "tableWidth": "fit",
    "quoteColor": "", "quoteBg": "", "doneStyle": "strike", "codeSize": 13,
}

# 미리 만든 스타일: (이름, 한 줄 설명, 기본값에서 바꿀 것)
PRESETS: dict[str, tuple[str, str, dict]] = {
    "default": ("기본", "기록앱 처음 모양", {}),
    "notion": ("노션 풍", "넓은 여백, 큰 제목, 옅은 회색 표 — 깔끔한 노트",
               {"font": "system", "size": 16, "line": 1.5, "para": 0.4, "width": 900, "h1": 30, "h2": 24, "h3": 20, "hWeight": 600,
                "tableHead": "#F7F6F3", "tableBorder": "#E9E9E7", "quoteColor": "#37352F", "doneStyle": "dim"}),
    "github": ("GitHub 풍", "제목 아래 선, 줄무늬 표 — README 같은 기술 문서",
               {"font": "system", "size": 16, "line": 1.5, "para": 0.6, "width": 980, "h1": 32, "h2": 24, "h3": 20, "hWeight": 600,
                "hRule": "h12", "tableHead": "#F6F8FA", "tableStripe": "#F6F8FA", "tableBorder": "#D0D7DE", "cellPad": "wide",
                "quoteColor": "#D0D7DE", "codeSize": 13.6}),
    "obsidian": ("Obsidian 풍", "보라색 제목·인용 — 개인 지식 노트",
                 {"font": "system", "size": 16, "line": 1.6, "h1": 28, "h2": 23, "h3": 19, "hColor": "#7C3AED",
                  "tableHead": "#F3F0FF", "tableBorder": "#DDD6FE", "quoteColor": "#8B5CF6", "quoteBg": "#F5F3FF"}),
    "bear": ("Bear 풍", "붉은 제목, 부드러운 글꼴 — 글쓰기 노트",
             {"font": "avenir", "size": 16, "line": 1.7, "para": 0.6, "width": 760, "h1": 26, "h2": 21, "h3": 18,
              "hColor": "#D9534F", "quoteColor": "#D9534F", "tableHead": "#FBEDEC", "tableBorder": "#EBCFCD", "doneStyle": "dim"}),
    "word": ("Word 보고서", "맑은 고딕, 파란 제목, 파란 머리 행 표 — 회사 보고서",
             {"font": "malgun", "size": 15, "line": 1.6, "h1": 22, "h2": 18, "h3": 16, "hColor": "#2F5496", "hWeight": 600,
              "tableHead": "#4472C4", "tableHeadText": "#FFFFFF", "tableStripe": "#D9E2F3", "tableBorder": "#8EAADB",
              "quoteColor": "#4472C4"}),
    "newsprint": ("명조 원고", "명조체, 넓은 줄 간격, 제목 아래 선 — 신문·원고 느낌 (Typora 테마 참고)",
                  {"font": "serif", "size": 17, "line": 1.85, "para": 0.7, "width": 760, "h1": 28, "h2": 22, "h3": 18,
                   "hRule": "h1", "tableHead": "#EEEEEE", "tableBorder": "#555555", "quoteColor": "#555555"}),
    "ia": ("집중 쓰기", "고정폭 글꼴, 좁은 폭, 큰 글자 — iA Writer 처럼 쓰기에 집중",
           {"font": "mono", "size": 17, "line": 1.8, "para": 0.7, "width": 720, "h1": 22, "h2": 19, "h3": 17,
            "tableBorder": "#D4D4D4", "quoteColor": "#1D9BF0", "codeSize": 15}),
    "compact": ("촘촘하게", "작은 글자, 좁은 간격 — 한 화면에 많이 (Logseq·아웃라이너 느낌)",
                {"size": 13, "line": 1.45, "para": 0.25, "width": 1040, "h1": 19, "h2": 16, "h3": 14, "cellPad": "tight", "codeSize": 12}),
    "large": ("크게 읽기", "큰 글자, 넓은 줄 간격 — 눈이 편하게",
              {"size": 18, "line": 1.85, "para": 0.7, "width": 820, "h1": 30, "h2": 24, "h3": 20, "codeSize": 15}),
}

_HEX = re.compile(r"^#[0-9A-Fa-f]{6}$")
_RANGES = {"size": (12, 22), "line": (1.2, 2.2), "para": (0, 1.5), "width": (600, 1400), "h1": (14, 44), "h2": (13, 36),
           "h3": (12, 30), "codeSize": (10, 18)}
_CHOICES = {"font": set(FONTS), "hWeight": {500, 600, 700, 800}, "hRule": {"none", "h1", "h12"},
            "cellPad": {"tight", "normal", "wide"},
            "tableWidth": {"fit", "full"},  # 화면에서만: 내용에 맞춤 / 문서 폭 (PDF 표는 늘 종이 폭)
            "doneStyle": {"strike", "dim", "none"}}
_COLORS = {"hColor", "h1Color", "h2Color", "h3Color", "tableHead", "tableHeadText", "tableStripe", "tableBorder", "quoteColor", "quoteBg"}


def clean(style) -> dict:
    """설정에서 온 값 검증: 모르는 키·잘못된 값은 버린다. → {"preset", "custom"(, "user": 내 스타일 id)}"""
    style = style if isinstance(style, dict) else {}
    preset = style.get("preset") if style.get("preset") in PRESETS else "default"
    out = {"preset": preset, "custom": _clean_custom(style.get("custom"))}
    if isinstance(style.get("user"), str) and _USER_ID.match(style["user"]):
        out["user"] = style["user"]
    return out


# 내 스타일 (이 PC의 config.json doc_styles_user): 미리 만든 스타일을 바탕으로 세부 조정한 값에 이름을 붙여 저장해 둔 것
_USER_ID = re.compile(r"^[a-z0-9]{1,20}$")
USER_MAX = 50
USER_NAME_MAX = 40


def clean_users(items) -> list[dict]:
    """내 스타일 목록 검증 → [{id, name, base(미리 만든 스타일 key), custom}]. 이름이 비거나 겹치면 뺌, 50개까지."""
    out, ids, names = [], set(), set()
    for it in items if isinstance(items, list) else []:
        if not isinstance(it, dict):
            continue
        uid, name = str(it.get("id") or ""), re.sub(r"\s+", " ", str(it.get("name") or "")).strip()[:USER_NAME_MAX]
        if not _USER_ID.match(uid) or uid in ids or not name or name.lower() in names:
            continue
        ids.add(uid)
        names.add(name.lower())
        out.append({"id": uid, "name": name, "base": it.get("base") if it.get("base") in PRESETS else "default",
                    "custom": _clean_custom(it.get("custom"))})
        if len(out) >= USER_MAX:
            break
    return out


def _clean_custom(raw) -> dict:
    custom = {}
    for k, v in (raw if isinstance(raw, dict) else {}).items():
        if k in _RANGES:
            try:
                lo, hi = _RANGES[k]
                custom[k] = round(min(hi, max(lo, float(v))), 2)
            except (TypeError, ValueError):
                continue
        elif k in _COLORS:
            if v == "" or (isinstance(v, str) and _HEX.match(v)):
                custom[k] = v
        elif k in _CHOICES:
            v2 = int(v) if k == "hWeight" and str(v).isdigit() else v
            if v2 in _CHOICES[k]:
                custom[k] = v2
    return custom


def resolve(style) -> dict:
    """기본값 ← 미리 만든 스타일 ← 사용자가 바꾼 값"""
    s = clean(style)
    out = dict(DEFAULT)
    out.update(PRESETS[s["preset"]][2])
    out.update(s["custom"])
    return out


def heading_color(v: dict, level: int) -> str:
    """제목 색: 그 단계에 따로 정한 색, 없으면 공통 색(hColor), 그것도 없으면 "" """
    return v.get(f"h{level}Color") or v.get("hColor") or ""


def presets_info() -> list[dict]:
    return [{"key": k, "name": n, "desc": d, "values": {**DEFAULT, **v}} for k, (n, d, v) in PRESETS.items()]


def print_css(v: dict) -> str:
    """PDF 내보내기용 CSS (기본 PRINT_CSS 뒤에 붙음). 화면 px → 인쇄 pt 는 0.75배"""
    pt = lambda px: f"{round(float(px) * 0.75, 2)}pt"  # noqa: E731
    pad = {"tight": "3px 6px", "normal": "5px 7px", "wide": "7px 12px"}[v["cellPad"]]
    rules = [
        f"body {{ font-family: {FONTS[v['font']]}; font-size: {pt(v['size'] * 0.93)}; line-height: {v['line']}; }}",
        f".tiptap > * + * {{ margin-top: {v['para']}em; }}",
        f"h1 {{ font-size: {pt(v['h1'] * 0.9)}; }} h2 {{ font-size: {pt(v['h2'] * 0.9)}; }} h3 {{ font-size: {pt(v['h3'] * 0.9)}; }}",
        f".tiptap h1, .tiptap h2, .tiptap h3 {{ font-weight: {v['hWeight']}; }}",
        *(f".tiptap h{n} {{ color: {heading_color(v, n)}; }}" for n in (1, 2, 3) if heading_color(v, n)),
        f"td, th {{ padding: {pad}; {'border-color: ' + v['tableBorder'] + ';' if v['tableBorder'] else ''} }}",
    ]
    if v["hRule"] in ("h1", "h12"):
        rules.append(".tiptap h1 { border-bottom: 1px solid #D0D0CC; padding-bottom: 4px; }")
    if v["hRule"] == "h12":
        rules.append(".tiptap h2 { border-bottom: 1px solid #D0D0CC; padding-bottom: 3px; }")
    if v["tableHead"]:
        rules.append(f"th {{ background: {v['tableHead']}; }}")
    if v["tableHeadText"]:
        rules.append(f"th {{ color: {v['tableHeadText']}; }}")
    if v["tableStripe"]:
        rules.append(f"tr:nth-child(even) td {{ background: {v['tableStripe']}; }}")
    if v["quoteColor"]:
        rules.append(f"blockquote {{ border-left-color: {v['quoteColor']}; }}")
    if v["quoteBg"]:
        rules.append(f"blockquote {{ background: {v['quoteBg']}; }}")
    return "\n".join(rules)


def docx_style(v: dict) -> dict:
    """Word·ODT 내보내기에 쓸 값: 글꼴 이름, 본문·제목 pt, 제목 색, 표 머리 행 음영·글자색, 줄무늬"""
    hx = lambda c: c[1:].upper() if c else ""  # noqa: E731
    return {
        "font": DOCX_FONT.get(v["font"], "맑은 고딕"),
        "size": round(v["size"] * 0.7, 1),  # 15px → 10.5pt
        "h": {1: round(v["h1"] * 0.75), 2: round(v["h2"] * 0.75), 3: round(v["h3"] * 0.8)},
        "hColor": hx(v["hColor"]), "hColors": {n: hx(heading_color(v, n)) for n in (1, 2, 3)}, "tableHead": hx(v["tableHead"]) or "F4F4F2",
        "tableHeadText": hx(v["tableHeadText"]), "tableStripe": hx(v["tableStripe"]),
    }
