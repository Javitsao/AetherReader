"""Local Book X-Ray entity and chapter density analyzer."""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from typing import Any

from backend.storage.db import Database

# Common CJK function words / frequent filler bigrams/trigrams to exclude from entity extraction.
_CJK_STOPWORDS = frozenset({
    "我們", "你們", "他們", "她們", "它們", "自己", "這個", "那個", "這些", "那些",
    "什麼", "什麽", "怎麼", "怎麽", "為什麼", "為什麽", "因為", "所以", "但是", "然而", "不過", "雖然", "如果",
    "就是", "不是", "沒有", "已經", "可以", "可能", "應該", "需要", "現在", "時候",
    "知道", "覺得", "認為", "看到", "聽到", "出來", "進去", "起來", "下去", "回來",
    "一個", "一種", "一樣", "一直", "一起", "一下", "一點", "一切", "所有", "這樣",
    "那樣", "這裏", "這裡", "那裡", "那裏", "這時", "那時", "之後", "以前", "以後", "這麽", "這麼", "那麽", "那麼",
    "之間", "其中", "成為", "開始", "結束", "繼續", "進行", "使用", "通過", "關於",
    "對於", "因此", "而且", "並且", "或者", "還是", "只要", "只有", "即使", "無論",
    "非常", "十分", "真正", "其實", "當然", "幾乎", "完全", "突然", "忽然", "慢慢",
    "仿佛", "似乎", "好像", "還是", "只是", "甚至", "尤其", "不僅", "並且", "於是",
    "这里", "那里", "什么", "怎么", "为什么", "因为", "但是", "虽然", "没有", "已经",
    "现在", "时候", "知道", "觉得", "认为", "出来", "起来", "这样", "那样", "成为",
    "开始", "结束", "继续", "进行", "关于", "对于", "而且", "并且", "或者", "只要",
    "虽然", "其实", "当然", "突然", "似乎", "只是", "于是", "他们", "她们", "我们",
})

_LATIN_STOPWORDS = frozenset({
    "The", "This", "That", "These", "Those", "There", "Here", "When", "Where",
    "What", "Which", "Who", "Whom", "Whose", "Why", "How", "While", "After",
    "Before", "During", "Until", "Since", "Because", "Although", "Though",
    "However", "Therefore", "Chapter", "Section", "Part", "Book", "Page",
    "Note", "Notes", "Introduction", "Preface", "Contents", "Index", "Table",
    "Figure", "Example", "And", "But", "For", "Nor", "Yet", "With", "From",
})

_LATIN_ENTITY_RE = re.compile(r"\b([A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,}){0,2})\b")
_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]{2,}")


def _extract_snippet(text: str, term: str, radius: int = 34) -> str:
    idx = text.find(term)
    if idx < 0:
        return ""
    start = max(0, idx - radius)
    end = min(len(text), idx + len(term) + radius)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(text) else ""
    return f"{prefix}{text[start:end].replace(chr(10), ' ').strip()}{suffix}"


_LEADING_STOP_CHARS = frozenset("第次的了是在有和與就都而把被讓給從向對及或為各每某該此其別")
_TRAILING_STOP_CHARS = frozenset("的了嗎呢吧啊嘛第次和與及或無中內外前後邊旁裏裡在於將把被讓給向從對")


def _cjk_ngrams(text: str) -> Counter[str]:
    counts: Counter[str] = Counter()
    for run in _CJK_RUN_RE.findall(text):
        length = len(run)
        # Extract 2..5-char substrings so full 5-char names can subsume 4-char prefixes
        for n in (2, 3, 4, 5):
            if length < n:
                continue
            for i in range(length - n + 1):
                gram = run[i : i + n]
                if gram in _CJK_STOPWORDS:
                    continue
                if gram[0] in _LEADING_STOP_CHARS or gram[-1] in _TRAILING_STOP_CHARS:
                    continue
                # Skip obvious repeated single char like 的的
                if len(set(gram)) == 1:
                    continue
                counts[gram] += 1
    return counts


def _cjk_6grams(text: str) -> Counter[str]:
    """Count 6-char CJK substrings to identify 5-char slices of repeated boilerplate."""
    counts: Counter[str] = Counter()
    for run in _CJK_RUN_RE.findall(text):
        length = len(run)
        if length < 6:
            continue
        for i in range(length - 5):
            counts[run[i : i + 6]] += 1
    return counts


def _prune_cjk_fragments(
    cjk_candidates: list[tuple[str, int]],
    ext5_max: dict[str, int] | None = None,
) -> list[tuple[str, int]]:
    """Prefer intact terms over substring/shifted-window fragments."""
    # Pass 1: substring containment (longer terms first) so intact compound/5-char names subsume slices
    pass1: list[tuple[str, int]] = []
    for term, cnt in sorted(cjk_candidates, key=lambda x: (-len(x[0]), -x[1])):
        if any(term in k_term and k_cnt >= cnt * 0.85 for k_term, k_cnt in pass1):
            continue
        pass1.append((term, cnt))

    # Drop 5-char terms that are almost always slices of a repeated >=6-char phrase
    if ext5_max:
        pass1 = [
            (term, cnt)
            for term, cnt in pass1
            if not (len(term) == 5 and ext5_max.get(term, 0) >= cnt * 0.85)
        ]

    # Pass 2: high-count-first head-to-tail sliding-window overlap pruning (ov >= 2)
    kept: list[tuple[str, int]] = []
    for term, cnt in sorted(pass1, key=lambda x: (-x[1], -len(x[0]))):
        dominated = False
        for k_term, k_cnt in kept:
            if len(term) >= 3 and len(k_term) >= 3 and k_cnt >= cnt:
                max_ov = min(len(term), len(k_term)) - 1
                if any(
                    k_term[-ov:] == term[:ov] or term[-ov:] == k_term[:ov]
                    for ov in range(max_ov, 1, -1)
                ):
                    dominated = True
                    break
        if not dominated:
            kept.append((term, cnt))

    # Retain longer-entity priority before final frequency slice in analyze_book_xray
    return sorted(kept, key=lambda x: (-len(x[0]), -x[1]))


def analyze_book_xray(db: Database, book_id: str) -> dict[str, Any]:
    """Generate chapter density sparkline and top recurring terms/entities locally."""
    chapters = db.get_chapters_texts(book_id)
    sparkline = [
        {
            "chapter_index": int(ch["chapter_index"]),
            "title": ch["title"],
            "word_count": int(ch["word_count"]),
        }
        for ch in chapters
    ]

    latin_total: Counter[str] = Counter()
    cjk_total: Counter[str] = Counter()
    ext6_total: Counter[str] = Counter()
    per_chapter_hits: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for ch in chapters:
        txt = ch["plain_text"] or ""
        if not txt:
            continue
        ch_idx = int(ch["chapter_index"])
        ch_title = ch["title"]

        for m in _LATIN_ENTITY_RE.finditer(txt):
            term = m.group(1).strip()
            if term in _LATIN_STOPWORDS or len(term) < 3:
                continue
            latin_total[term] += 1

        cjk_total.update(_cjk_ngrams(txt))
        ext6_total.update(_cjk_6grams(txt))

    # Filter CJK candidates: keep meaningful terms appearing >= 3 times (or >=2 for short books)
    min_freq = 3 if sum(c["word_count"] for c in chapters) > 1200 else 2
    ext5_max: dict[str, int] = {}
    for g6, c6 in ext6_total.items():
        if c6 >= min_freq:
            for sub in (g6[:5], g6[1:]):
                if c6 > ext5_max.get(sub, 0):
                    ext5_max[sub] = c6
    cjk_candidates = [(term, cnt) for term, cnt in cjk_total.most_common(320) if cnt >= min_freq]
    kept_cjk = _prune_cjk_fragments(cjk_candidates, ext5_max)

    combined: list[tuple[str, int, str]] = []
    for term, cnt in kept_cjk[:20]:
        combined.append((term, cnt, "cjk"))
    for term, cnt in latin_total.most_common(20):
        if cnt >= min_freq:
            combined.append((term, cnt, "latin"))

    combined.sort(key=lambda x: x[1], reverse=True)
    top_terms = combined[:24]

    # Collect distribution across chapters and sample snippets for top terms
    entities: list[dict[str, Any]] = []
    for term, total_count, kind in top_terms:
        chapter_counts: list[int] = []
        mentions: list[dict[str, Any]] = []
        for ch in chapters:
            txt = ch["plain_text"] or ""
            c = txt.count(term)
            chapter_counts.append(c)
            if c > 0 and len(mentions) < 10:
                mentions.append(
                    {
                        "chapter_index": int(ch["chapter_index"]),
                        "chapter_title": ch["title"],
                        "count": c,
                        "snippet": _extract_snippet(txt, term),
                    }
                )
        entities.append(
            {
                "term": term,
                "count": int(total_count),
                "kind": kind,
                "distribution": chapter_counts,
                "mentions": mentions,
            }
        )

    return {
        "book_id": book_id,
        "chapter_count": len(chapters),
        "total_words": sum(int(c["word_count"]) for c in chapters),
        "sparkline": sparkline,
        "entities": entities,
    }
