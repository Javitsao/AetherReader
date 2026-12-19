"""CBZ / ZIP comic archive parser with natural filename sorting."""

from __future__ import annotations

import json
import posixpath
import re
import zipfile
from pathlib import Path
from typing import Any

from backend.parsers import ParsedBook

_IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".bmp"})


def natural_sort_key(path: str) -> list[Any]:
    parts = re.split(r"(\d+)", path.lower())
    return [int(p) if p.isdigit() else p for p in parts]


def parse_cbz(file_path: Path, book_id: str) -> ParsedBook:
    """Parse CBZ/ZIP image archive into ordered page list and cover."""
    with zipfile.ZipFile(file_path, "r") as zf:
        pages: list[str] = []
        for name in zf.namelist():
            if name.endswith("/") or "__MACOSX" in name or posixpath.basename(name).startswith("._"):
                continue
            ext = posixpath.splitext(name)[1].lower()
            if ext in _IMAGE_EXTS:
                pages.append(name)

        if not pages:
            raise ValueError("此漫畫壓縮檔內沒有可識別的圖片檔案（PNG/JPG/WEBP/GIF）。")

        pages.sort(key=natural_sort_key)
        cover_name = pages[0]
        cover_bytes = zf.read(cover_name)
        cover_ext = posixpath.splitext(cover_name)[1].lstrip(".").lower()
        if cover_ext == "jpeg":
            cover_ext = "jpg"

    toc = [
        {"title": f"第 {i + 1} 頁", "chapter_index": 0, "page": i + 1, "anchor": "", "children": []}
        for i in range(0, len(pages), max(1, len(pages) // 20))
    ]
    manifest_json = json.dumps({"pages": pages}, ensure_ascii=False)
    chapters = [
        {
            "title": file_path.stem,
            "href": "comic-manifest",
            "html_content": manifest_json,
            "plain_text": f"{file_path.stem} ({len(pages)} pages)",
            "footnotes": {},
            "word_count": len(pages),
        }
    ]
    return ParsedBook(
        title=file_path.stem,
        format="cbz",
        default_rtl=True,
        cover_bytes=cover_bytes,
        cover_ext=cover_ext,
        chapters=chapters,
        toc=toc,
        word_count=len(pages),
        prefs={"comic_mode": "manga"},
    )
