"""PDF parser delegating rendering, metadata, outline, and text extraction to native aether-pdf."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
import uuid
from pathlib import Path
from typing import Any

from backend.config import resolve_pdf_helper
from backend.parsers import ParsedBook
from backend.parsers.sanitize import count_words

_RENDER_LOCKS_GUARD = threading.Lock()
_RENDER_LOCKS: dict[str, threading.Lock] = {}


def _get_render_lock(key: str) -> threading.Lock:
    with _RENDER_LOCKS_GUARD:
        lock = _RENDER_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _RENDER_LOCKS[key] = lock
        return lock


def _run_helper(args: list[str]) -> bytes:
    helper = resolve_pdf_helper()
    if not helper:
        raise RuntimeError("找不到原生 PDF 引擎 aether-pdf，請執行建置腳本。")
    proc = subprocess.run([str(helper), *args], capture_output=True, check=False)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(err or f"aether-pdf 執行失敗 (exit {proc.returncode})")
    return proc.stdout


def _convert_outline(nodes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for n in nodes:
        page = max(1, int(n.get("page", 1)))
        out.append(
            {
                "title": n.get("title") or f"第 {page} 頁",
                "chapter_index": page - 1,
                "page": page,
                "anchor": "",
                "children": _convert_outline(n.get("children") or []),
            }
        )
    return out


def render_pdf_page_png(pdf_path: Path, page_num: int, out_png: Path, scale: float = 2.0) -> Path:
    """Render a PDF page atomically on demand to PNG using native PDFKit helper."""
    lock = _get_render_lock(str(out_png.resolve()))
    with lock:
        if out_png.is_file() and out_png.stat().st_size > 0:
            return out_png
        out_png.parent.mkdir(parents=True, exist_ok=True)
        tmp_png = out_png.with_name(f".{out_png.name}.{uuid.uuid4().hex[:8]}.tmp.png")
        try:
            _run_helper(["render", str(pdf_path), str(int(page_num)), str(tmp_png), f"{scale:.2f}"])
            os.replace(tmp_png, out_png)
        except Exception:
            tmp_png.unlink(missing_ok=True)
            raise
        return out_png


def extract_pdf_page_text(pdf_path: Path, page_num: int) -> str:
    """Extract plain text from one PDF page."""
    raw = _run_helper(["page-text", str(pdf_path), str(int(page_num))])
    return raw.decode("utf-8", errors="replace")


def parse_pdf(file_path: Path, book_id: str) -> ParsedBook:
    """Parse PDF metadata, outline, page sizes, cover thumbnail, and searchable per-page text in one helper pass."""
    cover_bytes: bytes | None = None
    with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as tf:
        tmp_cover = Path(tf.name)
    try:
        raw_json = _run_helper(["ingest", str(file_path), str(tmp_cover), "360"])
        info = json.loads(raw_json.decode("utf-8"))
        if tmp_cover.is_file() and tmp_cover.stat().st_size > 0:
            cover_bytes = tmp_cover.read_bytes()
    finally:
        tmp_cover.unlink(missing_ok=True)

    page_texts: list[str] = info.get("texts") or []
    page_count = max(1, int(info.get("page_count", len(page_texts) or 1)))
    pages_meta = info.get("pages") or []

    chapters: list[dict[str, Any]] = []
    total_words = 0
    for i in range(page_count):
        txt = page_texts[i] if i < len(page_texts) else ""
        wc = count_words(txt)
        total_words += wc
        pinfo = pages_meta[i] if i < len(pages_meta) else {"width": 595, "height": 842}
        chapters.append(
            {
                "title": f"第 {i + 1} 頁",
                "href": f"pdf-page-{i + 1}",
                "html_content": json.dumps(pinfo),
                "plain_text": txt,
                "footnotes": {},
                "word_count": wc,
            }
        )

    toc = _convert_outline(info.get("outline") or [])
    if not toc:
        step = max(1, page_count // 24)
        toc = [
            {"title": f"第 {p} 頁", "chapter_index": p - 1, "page": p, "anchor": "", "children": []}
            for p in range(1, page_count + 1, step)
        ]

    return ParsedBook(
        title=(info.get("title") or "").strip() or file_path.stem,
        author=(info.get("author") or "").strip(),
        description=(info.get("subject") or "").strip(),
        format="pdf",
        cover_bytes=cover_bytes,
        cover_ext="jpg",
        chapters=chapters,
        toc=toc,
        word_count=total_words,
        prefs={"pdf_tone": "auto"},
    )
