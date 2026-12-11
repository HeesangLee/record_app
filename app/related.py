"""문서 미리 보기(링크에 마우스를 올렸을 때)와 비슷한 문서 찾기.

비슷한 문서: 제목·본문 글자를 낱말 조각(한글은 두 글자씩, 영문·숫자는 낱말)으로 나눠 TF-IDF 코사인 유사도.
한국어 조사(견적서를·견적서는)가 붙어도 두 글자 조각은 겹치므로 형태소 분석 없이도 쓸 만하다.
이미 서로 링크한 문서와 일지·기간 정리(앱이 만드는 문서)는 뺀다. 문서 수가 수천 개여도 조각 표를 캐시해 빠르다.
"""
from __future__ import annotations

import json
import math
import re
import threading
from collections import Counter

from . import mdfile as M

WORD_RE = re.compile(r"[가-힣]+|[A-Za-z][A-Za-z0-9_\-]*|\d{3,}")
# 템플릿 칸 이름·흔한 말: 거의 모든 문서에 있어 비슷함을 흐린다 (IDF 로도 낮아지지만 짧은 문서에서 튐)
STOP = {"내용", "메모", "요약", "할일", "경과", "결정", "질문", "참고", "회의", "오늘", "다음", "관련", "the", "and", "for"}


def grams(text: str) -> Counter:
    c: Counter = Counter()
    for w in WORD_RE.findall(text or ""):
        if w[0] >= "가":
            if len(w) == 1:
                continue
            for i in range(len(w) - 1):
                g = w[i:i + 2]
                if g not in STOP:
                    c[g] += 1
        elif len(w) >= 2:
            w = w.lower()
            if w not in STOP:
                c[w] += 1
    return c


class Related:
    def __init__(self, store):
        self.store = store
        self.lock = threading.Lock()
        self.cache: dict[str, tuple[tuple, Counter]] = {}  # id → ((updated, mtime), 조각 수)

    # ---------- 미리 보기 ----------
    def peek(self, did: str, todos: int = 5) -> dict:
        s = self.store
        s.sync()
        with s.lock:
            r = s.db.execute("SELECT * FROM docs WHERE id=?", (did,)).fetchone()
        if not r:
            from .store import StoreError
            raise StoreError("문서를 찾을 수 없습니다", 404)
        body = r["body"] or ""
        tasks = [t for t in M.iter_tasks(body) if t["plain"]]
        open_ = [t for t in tasks if not t["checked"]]
        text = M.split_footnotes(body)[0]
        lines, fence = [], False
        for ln in text.splitlines():
            ln = ln.strip()
            if ln.startswith(("```", "~~~")):
                fence = not fence  # 코드·다이어그램 블록 안은 건너뛴다
                continue
            if fence or not ln or ln.startswith(("|", "<!--")) or re.match(r"^[-*+]\s+\[[ xX]\]", ln):
                continue
            ln = M.plain_inline(re.sub(r"^(#{1,6}\s+|>\s*(\[![^\]]*\]\s*)?|[-*+]\s+|\d+[.)]\s+)", "", ln)).strip()
            if ln:
                lines.append(ln)
            if sum(len(x) for x in lines) > 240:
                break
        excerpt = " · ".join(lines)
        return {
            "id": r["id"], "title": r["title"], "status": r["status"], "type": r["type"], "updated": r["updated"],
            "tags": json.loads(r["tags"] or "[]"), "summary": r["summary"] or "",
            "excerpt": excerpt[:260] + ("…" if len(excerpt) > 260 else ""),
            "todo_total": len(tasks), "todo_open": len(open_),
            "todos": [{"text": t["plain"], "due": t.get("due") or ""} for t in open_[:todos]],
        }

    def peek_href(self, href: str, did: str | None) -> dict | None:
        """링크 주소 → 그 노트의 미리 보기 (노트가 아니면 None)"""
        from pathlib import Path
        s = self.store
        try:
            p = s.resolve_target(href, did)
            rel = Path(p).resolve().relative_to(s.root.resolve()).as_posix()
        except Exception:  # noqa: BLE001 - 기록 폴더 밖·잘못된 주소
            return None
        with s.lock:
            r = s.db.execute("SELECT id FROM docs WHERE path=?", (rel,)).fetchone()
        return self.peek(r["id"]) if r else None

    # ---------- 비슷한 문서 ----------
    def _table(self) -> tuple[dict[str, dict], dict[str, Counter]]:
        from .store import is_special_doc
        s = self.store
        s.sync()
        with s.lock:
            rows = s.db.execute("SELECT id, title, path, status, type, tags, updated, summary, body, mtime FROM docs").fetchall()
        meta, vecs = {}, {}
        with self.lock:
            for r in rows:
                d = {k: r[k] for k in ("id", "title", "path", "status", "type", "updated", "summary")}
                d["tags"] = json.loads(r["tags"] or "[]")
                if is_special_doc(d):
                    continue
                meta[r["id"]] = d
                hit = self.cache.get(r["id"])
                key = (r["updated"], r["mtime"])  # 같은 초에 두 번 고쳐도 알아보게 파일 시각도
                if not hit or hit[0] != key:
                    g = grams(M.search_text(r["body"] or ""))
                    for k, v in grams(r["title"] or "").items():
                        g[k] += 3 * v  # 제목 낱말은 더 무겁게
                    hit = (key, g)
                    self.cache[r["id"]] = hit
                vecs[r["id"]] = hit[1]
            for gone in set(self.cache) - {r["id"] for r in rows}:
                del self.cache[gone]
        return meta, vecs

    def similar(self, did: str, limit: int = 5, min_score: float = 0.08) -> list[dict]:
        s = self.store
        meta, vecs = self._table()
        with s.lock:
            me = s.db.execute("SELECT id, path FROM docs WHERE id=?", (did,)).fetchone()
            if not me:
                return []
            outs = {x["target"] for x in s.db.execute("SELECT target FROM links WHERE src_id=?", (did,))}
            ins = {x["src_id"] for x in s.db.execute("SELECT src_id FROM links WHERE target=?", (me["path"],))}
        mine = vecs.get(did)
        if mine is None:  # 일지 등: 비교 대상에서 빠지지만 이 문서와 비슷한 것은 찾는다
            with s.lock:
                r = s.db.execute("SELECT title, body FROM docs WHERE id=?", (did,)).fetchone()
            mine = grams(M.search_text(r["body"] or ""))
            for k, v in grams(r["title"] or "").items():
                mine[k] += 3 * v
        if not mine:
            return []
        n = len(vecs) or 1
        df: Counter = Counter()
        for v in vecs.values():
            df.update(v.keys())
        idf = {g: math.log((n + 1) / (df.get(g, 0) + 1)) + 1 for g in mine}

        def weight(v: Counter, g: str) -> float:
            return (1 + math.log(v[g])) * idf.get(g, 0.0)

        a = {g: weight(mine, g) for g in mine}
        na = math.sqrt(sum(x * x for x in a.values())) or 1
        scored = []
        for oid, v in vecs.items():
            if oid == did or oid in ins or meta[oid]["path"] in outs:
                continue
            common = mine.keys() & v.keys()
            if not common:
                continue
            dot = sum(a[g] * weight(v, g) for g in common)
            # 상대 쪽 길이: 그 문서의 조각 전체 (idf 는 이 문서 조각만 구했으므로 근사로 df 를 씀)
            nb = math.sqrt(sum(((1 + math.log(c)) * (math.log((n + 1) / (df[g] + 1)) + 1)) ** 2 for g, c in v.items())) or 1
            score = dot / (na * nb)
            if score >= min_score:
                shared = sorted(set(meta[oid]["tags"]) & set(meta.get(did, {}).get("tags", [])))
                scored.append((score, oid, shared))
        scored.sort(reverse=True)
        return [{**{k: meta[oid][k] for k in ("id", "title", "status", "updated", "summary")}, "score": round(sc, 3), "shared_tags": sh}
                for sc, oid, sh in scored[:limit]]
