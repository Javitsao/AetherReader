"""Export book highlights, notes, and bookmarks to Obsidian Markdown or JSON."""

from __future__ import annotations

import json
from collections import defaultdict
from datetime import datetime
from typing import Any

from backend.storage.db import Database

_COLOR_LABELS = {
    "cyan": "光學藍",
    "amber": "琥珀金",
    "rose": "緋櫻粉",
    "emerald": "翡翠綠",
    "violet": "星雲紫",
}


def export_annotations(db: Database, book_id: str, fmt: str = "markdown") -> tuple[str, str, str]:
    """Return (content, mime_type, filename_ext)."""
    book = db.get_book(book_id)
    if not book:
        raise KeyError(f"Book not found: {book_id}")

    highlights = db.list_highlights(book_id)
    bookmarks = db.list_bookmarks(book_id)
    chapters = {int(c["chapter_index"]): c["title"] for c in db.get_chapters_summary(book_id)}

    if fmt.lower() == "json":
        payload = {
            "exported_at": datetime.now().astimezone().isoformat(timespec="seconds"),
            "book": {
                "id": book["id"],
                "title": book["title"],
                "author": book["author"],
                "format": book["format"],
                "progress_percent": book["progress_percent"],
                "tags": book["tags"],
            },
            "highlights": highlights,
            "bookmarks": bookmarks,
        }
        return json.dumps(payload, ensure_ascii=False, indent=2), "application/json; charset=utf-8", "json"

    # Obsidian-friendly Markdown
    exported_at = datetime.now().astimezone().strftime("%Y-%m-%d %H:%M")
    tags = book.get("tags") or []
    safe_title = book["title"].replace('"', '\\"')
    safe_author = (book.get("author") or "未知作者").replace('"', '\\"')

    lines: list[str] = [
        "---",
        f'title: "{safe_title}"',
        f'author: "{safe_author}"',
        f'format: "{book["format"].upper()}"',
        f"progress: {book['progress_percent']}%",
        f'exported_at: "{exported_at}"',
        f"tags: {json.dumps(['reading-notes', *tags], ensure_ascii=False)}",
        "---",
        "",
        f"# {book['title']}",
        "",
        f"- **作者**：{book.get('author') or '未知作者'}",
        f"- **格式**：{book['format'].upper()} · 進度 {book['progress_percent']}%",
        f"- **匯出時間**：{exported_at}",
        "",
    ]

    if highlights:
        lines.append("## 劃線與筆記")
        lines.append("")
        grouped: dict[int, list[dict[str, Any]]] = defaultdict(list)
        for hl in highlights:
            grouped[int(hl["chapter_index"])].append(hl)

        for ch_idx in sorted(grouped.keys()):
            ch_title = chapters.get(ch_idx) or f"第 {ch_idx + 1} 節"
            lines.append(f"### {ch_title}")
            lines.append("")
            for hl in grouped[ch_idx]:
                badge = _COLOR_LABELS.get(hl.get("color", "cyan"), hl.get("color", "cyan"))
                quote_lines = (hl["exact_text"] or "").strip().splitlines()
                for ql in quote_lines:
                    lines.append(f"> {ql}")
                lines.append(f"> — *[{badge}] {hl['created_at'][:10]}*")
                lines.append("")
                if hl.get("note"):
                    lines.append(f"**想法**：{hl['note'].strip()}")
                    lines.append("")
    else:
        lines.append("## 劃線與筆記")
        lines.append("")
        lines.append("_尚無劃線紀錄。_")
        lines.append("")

    if bookmarks:
        lines.append("## 書籤索引")
        lines.append("")
        for bm in bookmarks:
            ch_title = chapters.get(int(bm["chapter_index"])) or f"第 {int(bm['chapter_index']) + 1} 節"
            label = bm.get("label") or ch_title
            pct = round(float(bm.get("offset_ratio", 0.0)) * 100)
            excerpt = f" — 「{bm['excerpt']}」" if bm.get("excerpt") else ""
            lines.append(f"- **{label}**（{ch_title} · {pct}%）{excerpt}")
        lines.append("")

    return "\n".join(lines), "text/markdown; charset=utf-8", "md"
