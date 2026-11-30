"""사람 카드 (주소록): records/people/<이름>.md

- 이름 = 문서의 `@이름` 과 같은 글자 (파일 이름도 같음). 이름 바꾸기는 문서의 @이름과 함께 바꿔야 해서 아직 하지 않는다.
- frontmatter: name · company(회사) · dept(부서) · position(직함) · phone · email · aliases(다른 이름) · google(구글 주소록 연락처 주소) · updated
- 본문: 그 사람에 대한 자유 설명
- 문서 목록·검색 인덱스에는 넣지 않는다 (store.DOC_FOLDERS 밖). 사람 수가 많지 않으므로 필요할 때 읽고 mtime 으로 캐시
- 가져오기: 구글 주소록·Outlook 에서 내보낸 vCard(.vcf)·CSV 를 읽어 카드 후보를 만든다 (로그인 불필요)
"""
from __future__ import annotations

import csv
import datetime as dt
import io
import re
import threading
import unicodedata
from pathlib import Path

from . import mdfile as M

NAME_RE = re.compile(r"^[0-9A-Za-z가-힣_][0-9A-Za-z가-힣_.\-]{0,29}$")  # mdfile.MENTION_RE 와 같은 글자
WIN_RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}
FIELDS = ["company", "dept", "position", "phone", "email", "google"]  # 글자 칸 (aliases 는 목록)
ORDER = ["name", *FIELDS[:5], "aliases", "google", "updated"]


class ContactError(Exception):
    def __init__(self, msg: str, status: int = 400):
        super().__init__(msg)
        self.status = status


def clean_name(name: str) -> str:
    n = unicodedata.normalize("NFC", (name or "").strip().lstrip("@"))
    if not NAME_RE.match(n) or n.endswith((".", "-")):
        raise ContactError("이름은 한글·영문·숫자·_ . - 30자까지입니다 (띄어쓰기 없이, 문서의 @이름과 같게)")
    if n.split(".")[0].lower() in WIN_RESERVED:
        raise ContactError("쓸 수 없는 이름입니다")
    return n


def suggest_name(full: str) -> str:
    """주소록 이름 → @이름 후보: 띄어쓰기·쓸 수 없는 글자를 뺀다 ('홍 길동' → '홍길동', 'John Smith' → 'John_Smith')"""
    full = unicodedata.normalize("NFC", (full or "").strip())
    if re.search(r"[가-힣]", full):
        full = re.sub(r"\s+", "", full)
    else:
        full = re.sub(r"\s+", "_", full)
    full = re.sub(r"[^0-9A-Za-z가-힣_.\-]", "", full).strip(".-")
    return full[:30]


def _aliases(v) -> list[str]:
    if isinstance(v, str):
        v = v.split(",")
    out = []
    for a in v or []:
        a = unicodedata.normalize("NFC", str(a).strip().lstrip("@"))
        if a and a not in out:
            out.append(a)
    return out


class Contacts:
    def __init__(self, root: Path):
        self.root = Path(root)
        self.dir = self.root / "people"
        self.lock = threading.RLock()
        self._cache: dict[str, tuple[tuple, dict]] = {}

    def _path(self, name: str) -> Path:
        return self.dir / f"{clean_name(name)}.md"

    def _read(self, p: Path) -> dict:
        st = p.stat()
        key = (st.st_mtime_ns, st.st_size)
        hit = self._cache.get(p.name)
        if hit and hit[0] == key:
            return hit[1]
        from .store import _read_text
        meta, body = M.split_frontmatter(_read_text(p))
        name = unicodedata.normalize("NFC", p.stem)
        card = {"name": name, "body": body.strip("\n")}
        for k in FIELDS:
            v = meta.get(k)
            card[k] = "" if v is None else str(v).strip()
        card["aliases"] = _aliases(meta.get("aliases"))
        card["updated"] = str(meta.get("updated") or "")
        self._cache[p.name] = (key, card)
        return card

    def all(self) -> dict[str, dict]:
        with self.lock:
            if not self.dir.is_dir():
                return {}
            out = {}
            for p in sorted(self.dir.glob("*.md")):
                if p.is_file() and not p.name.startswith("."):
                    try:
                        c = self._read(p)
                    except OSError:
                        continue
                    out[c["name"]] = c
            return out

    def get(self, name: str) -> dict | None:
        p = self._path(name)
        with self.lock:
            return self._read(p) if p.is_file() else None

    def save(self, name: str, data: dict, fill_only: bool = False) -> dict:
        """카드 만들기·고치기. fill_only 면 (가져오기) 비어 있는 칸만 채우고 본문은 비었을 때만 넣는다."""
        from .store import _read_text, _write_text
        p = self._path(name)
        with self.lock:
            meta, body = ({}, "")
            if p.is_file():
                meta, body = M.split_frontmatter(_read_text(p))
            meta["name"] = clean_name(name)
            for k in FIELDS:
                if k in data and data[k] is not None:
                    v = str(data[k]).strip()
                    if not fill_only or not str(meta.get(k) or "").strip():
                        if v or not fill_only:
                            meta[k] = v
            if data.get("aliases") is not None:
                new = _aliases(data["aliases"])
                meta["aliases"] = _aliases(meta.get("aliases")) + [a for a in new if a not in _aliases(meta.get("aliases"))] if fill_only else new
            if data.get("body") is not None and (not fill_only or not body.strip()):
                body = str(data["body"]).replace("\r\n", "\n").strip("\n")
            meta["updated"] = M.fmt_time(M.now())
            order = ORDER + [k for k in meta if k not in ORDER]
            _write_text(p, M.compose(meta, body + "\n" if body else "", order))
            self._cache.pop(p.name, None)
            return self._read(p)

    def delete(self, name: str) -> str:
        """카드를 .trash/people/ 로 옮긴다 (되살리려면 그 파일을 people/ 로 다시 옮기면 됨)"""
        p = self._path(name)
        with self.lock:
            if not p.is_file():
                raise ContactError("사람 카드가 없습니다", 404)
            dst = self.root / ".trash" / "people" / f"{p.stem}-{dt.datetime.now():%Y%m%d-%H%M%S}.md"
            dst.parent.mkdir(parents=True, exist_ok=True)
            p.replace(dst)
            self._cache.pop(p.name, None)
            return dst.relative_to(self.root).as_posix()


# ---------- 가져오기 (vCard · CSV) ----------
def _decode(data: bytes) -> str:
    for enc in ("utf-8-sig", "cp949"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def _vunescape(v: str) -> str:
    return re.sub(r"\\([\\,;nN])", lambda m: "\n" if m.group(1) in "nN" else m.group(1), v)


def _vsplit(v: str, sep: str = ";") -> list[str]:
    """이스케이프(\\;)는 빼고 나눈다"""
    parts, cur, esc = [], "", False
    for ch in v:
        if esc:
            cur += "\\" + ch
            esc = False
        elif ch == "\\":
            esc = True
        elif ch == sep:
            parts.append(cur)
            cur = ""
        else:
            cur += ch
    parts.append(cur)
    return [_vunescape(x).strip() for x in parts]


def parse_vcard(text: str) -> list[dict]:
    lines = []
    for ln in text.replace("\r\n", "\n").split("\n"):
        if ln[:1] in (" ", "\t") and lines:
            lines[-1] += ln[1:]  # 접힌 줄 펴기
        else:
            lines.append(ln)
    out, cur = [], None
    for ln in lines:
        if ":" not in ln:
            continue
        head, val = ln.split(":", 1)
        key = head.split(";")[0].split(".")[-1].upper()  # item1.EMAIL;TYPE=INTERNET → EMAIL
        if key == "BEGIN" and val.strip().upper() == "VCARD":
            cur = {}
        elif key == "END" and cur is not None:
            out.append(cur)
            cur = None
        elif cur is None:
            continue
        elif key == "FN":
            cur["full"] = _vunescape(val).strip()
        elif key == "N" and "full" not in cur:
            fam, given, *_ = _vsplit(val) + ["", ""]
            cur["n"] = (fam, given)
        elif key == "ORG":
            org = _vsplit(val)
            cur.setdefault("company", org[0] if org else "")
            if len(org) > 1 and org[1]:
                cur.setdefault("dept", org[1])
        elif key == "TITLE":
            cur.setdefault("position", _vunescape(val).strip())
        elif key == "TEL":
            cur.setdefault("phone", _vunescape(val).strip())
        elif key == "EMAIL":
            cur.setdefault("email", _vunescape(val).strip())
        elif key == "NOTE":
            cur.setdefault("note", _vunescape(val).strip())
        elif key == "NICKNAME":
            cur.setdefault("nick", _vunescape(val).strip())
    for c in out:
        if not c.get("full") and c.get("n"):
            fam, given = c["n"]
            c["full"] = (fam + given) if re.search(r"[가-힣]", fam + given) else f"{given} {fam}".strip()
        c.pop("n", None)
    return out


# 구글 주소록(새·옛 형식)·Outlook CSV 머리글 후보
CSV_COLS = {
    "full": ["Name", "이름", "Display Name", "File As"],
    "first": ["First Name", "Given Name", "이름(이름)"],
    "middle": ["Middle Name", "Additional Name"],
    "last": ["Last Name", "Family Name", "성"],
    "nick": ["Nickname"],
    "company": ["Organization Name", "Organization 1 - Name", "Company", "회사"],
    "dept": ["Organization Department", "Organization 1 - Department", "Department", "부서"],
    "position": ["Organization Title", "Organization 1 - Title", "Job Title", "직함", "직책"],
    "email": ["E-mail 1 - Value", "E-mail Address", "Email", "이메일"],
    "phone": ["Phone 1 - Value", "Mobile Phone", "Business Phone", "Primary Phone", "휴대전화", "전화"],
    "note": ["Notes", "메모"],
}


def parse_csv(text: str) -> list[dict]:
    rows = list(csv.DictReader(io.StringIO(text)))
    if not rows:
        return []
    heads = {h.strip(): h for h in rows[0].keys() if h}
    pick = {k: next((heads[c] for c in cands if c in heads), None) for k, cands in CSV_COLS.items()}
    out = []
    for r in rows:
        g = {k: (r.get(col) or "").strip() for k, col in pick.items() if col}
        full = g.get("full", "")
        if not full:
            first, last = g.get("first", ""), g.get("last", "")
            full = (last + first) if re.search(r"[가-힣]", last + first) else " ".join(x for x in (first, g.get("middle", ""), last) if x)
        e = {"full": full, **{k: g[k] for k in ("company", "dept", "position", "email", "phone", "note", "nick") if g.get(k)}}
        if e["full"] or e.get("email"):
            out.append(e)
    return out


def parse_file(filename: str, data: bytes) -> list[dict]:
    text = _decode(data)
    if filename.lower().endswith(".vcf") or text.lstrip().upper().startswith("BEGIN:VCARD"):
        entries = parse_vcard(text)
    else:
        entries = parse_csv(text)
    if not entries:
        raise ContactError("연락처를 찾지 못했습니다. 구글 주소록에서 내보낸 vCard(.vcf)나 CSV 파일인지 확인하세요")
    for e in entries:
        e["full"] = e.get("full") or e.get("email", "").split("@")[0]
        # 별명이 @이름에 쓸 수 있는 글자면 그것을 이름 후보로 (예: 김과장)
        nick = suggest_name(e.get("nick", ""))
        e["name"] = nick if nick and NAME_RE.match(nick) else suggest_name(e["full"])
    return entries
