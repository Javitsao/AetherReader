"""Unified book ingestion, asset extraction, procedural cover fallback, and watch-folder sync."""

from __future__ import annotations

import hashlib
import html
import mimetypes
import posixpath
import shutil
import threading
import urllib.parse
import uuid
import zipfile
from pathlib import Path
from typing import Any

from backend.config import RuntimePaths, SUPPORTED_EXTENSIONS
from backend.parsers import ParsedBook
from backend.parsers.cbz_parser import parse_cbz
from backend.parsers.doc_parser import parse_docx, parse_fb2, parse_html_file
from backend.parsers.epub_parser import parse_epub
from backend.parsers.md_parser import parse_markdown
from backend.parsers.mobi_parser import parse_mobi
from backend.parsers.pdf_parser import parse_pdf
from backend.parsers.txt_parser import parse_txt
from backend.storage.db import Database

_PALETTE_PRESETS = [
    ("#38BDF8", "#818CF8"),
    ("#5EEAD4", "#3B82F6"),
    ("#F472B6", "#A78BFA"),
    ("#FBBF24", "#F97316"),
    ("#34D399", "#06B6D4"),
    ("#60A5FA", "#C084FC"),
]


def _file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def _wrap_cover_lines(text: str, max_units: int = 24, max_lines: int = 3) -> list[str]:
    clean = " ".join((text or "Untitled").split())
    lines: list[str] = []
    cur: list[str] = []
    units = 0
    for ch in clean:
        w = 2 if ord(ch) > 0xFF else 1
        if units + w > max_units and cur:
            lines.append("".join(cur).strip())
            if len(lines) >= max_lines:
                lines[-1] = lines[-1].rstrip("…") + "…"
                return lines
            cur = [ch]
            units = w
        else:
            cur.append(ch)
            units += w
    if cur:
        lines.append("".join(cur).strip())
    return lines[:max_lines]


def _generate_procedural_cover(title: str, author: str, fmt: str, seed_hex: str) -> bytes:
    idx = int(seed_hex[:4], 16) % len(_PALETTE_PRESETS)
    c1, c2 = _PALETTE_PRESETS[idx]
    title_lines = _wrap_cover_lines(title or "Untitled", max_units=24, max_lines=3)
    font_size = 34 if len(title_lines) <= 2 and max((len(l) for l in title_lines), default=0) <= 13 else 29
    line_step = 42 if font_size == 34 else 38
    base_y = 636 - (len(title_lines) - 1) * line_step
    title_svg = "\n".join(
        f'    <text x="56" y="{base_y + i * line_step}" fill="#EDF2FA" font-family="PingFang TC, SF Pro Display, sans-serif" font-size="{font_size}" font-weight="600">{html.escape(ln)}</text>'
        for i, ln in enumerate(title_lines)
    )
    a_esc = html.escape((author or "Aether Library")[:28])
    f_esc = html.escape(fmt.upper())
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="600" height="860" viewBox="0 0 600 860">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0B101D"/>
      <stop offset="55%" stop-color="#131C30"/>
      <stop offset="100%" stop-color="#090D16"/>
    </linearGradient>
    <radialGradient id="glow" cx="50%" cy="38%" r="52%">
      <stop offset="0%" stop-color="{c1}" stop-opacity="0.35"/>
      <stop offset="55%" stop-color="{c2}" stop-opacity="0.14"/>
      <stop offset="100%" stop-color="#090D16" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="beam" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="{c1}"/>
      <stop offset="100%" stop-color="{c2}"/>
    </linearGradient>
    <clipPath id="titleClip">
      <rect x="48" y="470" width="504" height="270"/>
    </clipPath>
  </defs>
  <rect width="600" height="860" fill="url(#bg)"/>
  <rect width="600" height="860" fill="url(#glow)"/>
  <circle cx="300" cy="310" r="170" fill="none" stroke="{c1}" stroke-opacity="0.22" stroke-width="1.5"/>
  <circle cx="300" cy="310" r="118" fill="none" stroke="{c2}" stroke-opacity="0.18" stroke-width="1"/>
  <polygon points="300,190 410,360 300,430 190,360" fill="{c1}" fill-opacity="0.12" stroke="url(#beam)" stroke-width="2"/>
  <line x1="300" y1="190" x2="300" y2="430" stroke="url(#beam)" stroke-width="3" stroke-opacity="0.85"/>
  <rect x="44" y="44" width="76" height="28" rx="14" fill="rgba(255,255,255,0.06)" stroke="rgba(255,255,255,0.18)"/>
  <text x="82" y="63" text-anchor="middle" fill="{c1}" font-family="SF Pro Display, -apple-system, sans-serif" font-size="13" font-weight="600" letter-spacing="1.5">{f_esc}</text>
  <g clip-path="url(#titleClip)">
{title_svg}
    <text x="56" y="704" fill="#94A3B8" font-family="PingFang TC, SF Pro Text, sans-serif" font-size="20">{a_esc}</text>
  </g>
  <rect x="56" y="750" width="96" height="3" rx="1.5" fill="url(#beam)"/>
</svg>"""
    return svg.encode("utf-8")


def _parse_by_extension(file_path: Path, book_id: str) -> ParsedBook:
    ext = file_path.suffix.lower()
    if ext == ".epub":
        return parse_epub(file_path, book_id)
    if ext == ".pdf":
        return parse_pdf(file_path, book_id)
    if ext == ".txt":
        return parse_txt(file_path, book_id)
    if ext in (".md", ".markdown"):
        return parse_markdown(file_path, book_id)
    if ext in (".cbz", ".zip"):
        return parse_cbz(file_path, book_id)
    if ext == ".docx":
        return parse_docx(file_path, book_id)
    if ext in (".html", ".htm"):
        return parse_html_file(file_path, book_id)
    if ext == ".fb2":
        return parse_fb2(file_path, book_id)
    if ext in (".mobi", ".azw3", ".prc"):
        return parse_mobi(file_path, book_id)
    raise ValueError(f"不支援的檔案格式：{ext}")


def collect_candidate_files(paths: list[str]) -> list[Path]:
    """Expand file and directory paths into supported e-book file candidates."""
    candidates: list[Path] = []
    seen: set[Path] = set()
    for raw in paths:
        p = Path(raw).expanduser()
        if p.is_file():
            rp = p.resolve()
            if rp not in seen:
                seen.add(rp)
                candidates.append(rp)
        elif p.is_dir():
            for child in sorted(p.rglob("*")):
                if (
                    child.is_file()
                    and not child.name.startswith(".")
                    and child.suffix.lower() in SUPPORTED_EXTENSIONS
                ):
                    rp = child.resolve()
                    if rp not in seen:
                        seen.add(rp)
                        candidates.append(rp)
    return candidates


class ImportJobManager:
    """Thread-safe background job tracker for batch local imports."""

    def __init__(self, library: "LibraryService") -> None:
        self.library = library
        self._lock = threading.Lock()
        self._jobs: dict[str, dict[str, Any]] = {}

    def _snapshot(self, job: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": job["id"],
            "status": job["status"],
            "phase": job["phase"],
            "total": job["total"],
            "processed": job["processed"],
            "imported_count": job["imported_count"],
            "skipped_count": job["skipped_count"],
            "error_count": job["error_count"],
            "current_file": job["current_file"],
            "imported_ids": list(job["imported_ids"]),
            "errors": list(job["errors"]),
            "cancel_requested": job["cancel_requested"],
        }

    def start_paths_job(
        self,
        paths: list[str],
        *,
        collection_id: str | None = None,
        copy_file: bool = False,
    ) -> dict[str, Any]:
        job_id = str(uuid.uuid4())
        job: dict[str, Any] = {
            "id": job_id,
            "status": "running",
            "phase": "scanning",
            "total": 0,
            "processed": 0,
            "imported_count": 0,
            "skipped_count": 0,
            "error_count": 0,
            "current_file": "",
            "imported_ids": [],
            "errors": [],
            "cancel_requested": False,
        }
        with self._lock:
            self._jobs[job_id] = job
            snap = self._snapshot(job)

        def _worker() -> None:
            try:
                candidates = collect_candidate_files(paths)
                with self._lock:
                    job["total"] = len(candidates)
                    job["phase"] = "importing"

                for file_p in candidates:
                    with self._lock:
                        if job["cancel_requested"]:
                            job["status"] = "cancelled"
                            job["phase"] = "finished"
                            job["current_file"] = ""
                            return
                        job["current_file"] = file_p.name

                    try:
                        book, created = self.library.ingest_file(
                            file_p,
                            collection_id=collection_id,
                            copy_file=copy_file,
                        )
                        with self._lock:
                            job["processed"] += 1
                            if created:
                                job["imported_count"] += 1
                                job["imported_ids"].append(book["id"])
                            else:
                                job["skipped_count"] += 1
                    except Exception as exc:
                        with self._lock:
                            job["processed"] += 1
                            job["error_count"] += 1
                            if len(job["errors"]) < 200:
                                job["errors"].append({"file": file_p.name, "error": str(exc)})

                with self._lock:
                    job["status"] = "cancelled" if job["cancel_requested"] else "done"
                    job["phase"] = "finished"
                    job["current_file"] = ""
            except Exception as exc:
                with self._lock:
                    job["status"] = "failed"
                    job["phase"] = "finished"
                    job["current_file"] = ""
                    job["error_count"] += 1
                    job["errors"].append({"file": "掃描過程", "error": str(exc)})

        t = threading.Thread(target=_worker, name=f"aether-import-{job_id[:8]}", daemon=True)
        t.start()
        return snap

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            return self._snapshot(job) if job else None

    def cancel_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return None
            if job["status"] == "running":
                job["cancel_requested"] = True
            return self._snapshot(job)


class LibraryService:
    """High-level book library management, ingestion, and asset streaming."""

    def __init__(self, db: Database, paths: RuntimePaths) -> None:
        self.db = db
        self.paths = paths.ensure()
        self.jobs = ImportJobManager(self)

    def ingest_file(
        self,
        source_path: Path,
        *,
        collection_id: str | None = None,
        original_filename: str | None = None,
        copy_file: bool = True,
    ) -> tuple[dict[str, Any], bool]:
        """Import a file into the library. Returns (book_dict, created_new)."""
        src = Path(source_path)
        if not src.is_file():
            raise FileNotFoundError(f"找不到檔案：{src}")

        orig_name = original_filename or src.name
        ext = Path(orig_name).suffix.lower() or src.suffix.lower()
        if ext not in SUPPORTED_EXTENSIONS:
            raise ValueError(f"不支援的檔案格式：{ext}")

        sha = _file_sha256(src)
        existing = self.db.get_book_by_sha256(sha)
        if existing:
            return existing, False

        book_id = str(uuid.uuid4())
        if copy_file:
            target_file = self.paths.books_dir / f"{book_id}{ext}"
            shutil.copy2(src, target_file)
        else:
            target_file = src.resolve()

        try:
            parsed = _parse_by_extension(target_file, book_id)
        except Exception:
            if copy_file:
                target_file.unlink(missing_ok=True)
            raise

        # If upload used a temp name, fall back to clean original stem
        if parsed.title == target_file.stem and original_filename:
            parsed.title = Path(original_filename).stem

        # Save cover or procedural fallback
        if parsed.cover_bytes:
            cover_ext = parsed.cover_ext or "png"
            cover_file = self.paths.covers_dir / f"{book_id}.{cover_ext}"
            cover_file.write_bytes(parsed.cover_bytes)
        else:
            cover_file = self.paths.covers_dir / f"{book_id}.svg"
            cover_file.write_bytes(
                _generate_procedural_cover(parsed.title, parsed.author, parsed.format, sha)
            )

        # Save extra extracted assets (DOCX media / FB2 images / MOBI images)
        if parsed.extra_assets:
            assets_root = (self.paths.cache_dir / book_id / "assets").resolve()
            assets_root.mkdir(parents=True, exist_ok=True)
            for rel, data in parsed.extra_assets.items():
                norm_rel = posixpath.normpath(rel.replace("\\", "/")).lstrip("/")
                if norm_rel.startswith(".."):
                    continue
                target = (assets_root / norm_rel).resolve()
                if str(target).startswith(str(assets_root)):
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(data)

        idx = int(sha[:4], 16) % len(_PALETTE_PRESETS)
        palette = {"primary": _PALETTE_PRESETS[idx][0], "secondary": _PALETTE_PRESETS[idx][1]}

        book_row = self.db.insert_book_with_chapters(
            {
                "id": book_id,
                "sha256": sha,
                "title": parsed.title,
                "author": parsed.author,
                "language": parsed.language,
                "description": parsed.description,
                "publisher": parsed.publisher,
                "format": parsed.format,
                "file_path": str(target_file),
                "cover_path": str(cover_file),
                "cover_palette": palette,
                "word_count": parsed.word_count,
                "default_rtl": parsed.default_rtl,
                "default_vertical": parsed.default_vertical,
                "collection_id": collection_id,
                "prefs": parsed.prefs,
            },
            parsed.chapters,
            parsed.toc,
        )
        return book_row, True

    def import_paths(
        self,
        paths: list[str],
        collection_id: str | None = None,
        *,
        copy_file: bool = False,
    ) -> dict[str, Any]:
        """Import a list of local file or directory paths (zero-copy link by default)."""
        imported: list[dict[str, Any]] = []
        skipped: list[str] = []
        errors: list[dict[str, str]] = []

        candidates = collect_candidate_files(paths)
        for file_p in candidates:
            try:
                book, created = self.ingest_file(file_p, collection_id=collection_id, copy_file=copy_file)
                if created:
                    imported.append(book)
                else:
                    skipped.append(file_p.name)
            except Exception as exc:
                errors.append({"file": file_p.name, "error": str(exc)})

        return {"imported": imported, "skipped": skipped, "errors": errors}

    def sync_watch_folders(self) -> dict[str, Any]:
        """Scan all enabled watch folders and import newly discovered books in place."""
        folders = self.db.list_watch_folders()
        all_imported: list[dict[str, Any]] = []
        all_skipped: list[str] = []
        all_errors: list[dict[str, str]] = []
        for wf in folders:
            if not wf.get("enabled"):
                continue
            p = Path(wf["path"])
            if not p.is_dir():
                continue
            res = self.import_paths([str(p)], copy_file=False)
            all_imported.extend(res["imported"])
            all_skipped.extend(res["skipped"])
            all_errors.extend(res["errors"])
            self.db.touch_watch_folder(wf["id"])
        return {"imported": all_imported, "skipped": all_skipped, "errors": all_errors}

    def delete_book_and_files(self, book_id: str) -> bool:
        book = self.db.get_book(book_id)
        if not book:
            return False
        ok = self.db.delete_book(book_id)
        if ok:
            fp = Path(book["file_path"])
            cp = Path(book["cover_path"]) if book.get("cover_path") else None
            if fp.is_file() and str(fp.resolve()).startswith(str(self.paths.books_dir.resolve())):
                fp.unlink(missing_ok=True)
            if cp and cp.is_file() and str(cp.resolve()).startswith(str(self.paths.covers_dir.resolve())):
                cp.unlink(missing_ok=True)
            cache_sub = self.paths.cache_dir / book_id
            if cache_sub.is_dir():
                shutil.rmtree(cache_sub, ignore_errors=True)
        return ok

    def save_custom_cover(self, book_id: str, data: bytes, filename: str) -> dict[str, Any] | None:
        book = self.db.get_book(book_id)
        if not book:
            return None
        ext = Path(filename).suffix.lstrip(".").lower()
        if ext not in ("png", "jpg", "jpeg", "webp", "gif", "svg"):
            ext = "png"
        if ext == "jpeg":
            ext = "jpg"
        cover_file = self.paths.covers_dir / f"{book_id}.{ext}"
        cover_file.write_bytes(data)
        return self.db.update_book(book_id, {"cover_path": str(cover_file)})

    def resolve_cover(self, book_id: str) -> tuple[bytes, str] | None:
        book = self.db.get_book(book_id)
        if not book:
            return None
        cp = Path(book.get("cover_path") or "")
        if not cp.is_file():
            return None
        mime, _ = mimetypes.guess_type(str(cp))
        return cp.read_bytes(), (mime or "image/png")

    def resolve_asset(self, book_id: str, relpath: str) -> tuple[bytes, str] | None:
        """Safely read an embedded book asset (EPUB zip, CBZ image, DOCX/FB2/MOBI cache)."""
        book = self.db.get_book(book_id)
        if not book:
            return None
        decoded = urllib.parse.unquote(relpath).replace("\\", "/")
        norm = posixpath.normpath(decoded).lstrip("/")
        if not norm or norm.startswith(".."):
            return None

        # 1. Check extracted disk asset cache (DOCX, FB2, MOBI)
        assets_root = (self.paths.cache_dir / book_id / "assets").resolve()
        disk_target = (assets_root / norm).resolve()
        if str(disk_target).startswith(str(assets_root)) and disk_target.is_file():
            mime, _ = mimetypes.guess_type(str(disk_target))
            return disk_target.read_bytes(), (mime or "application/octet-stream")

        # 2. Check zip-backed formats (EPUB, CBZ)
        book_file = Path(book["file_path"])
        if book["format"] in ("epub", "cbz") and book_file.is_file():
            try:
                with zipfile.ZipFile(book_file, "r") as zf:
                    lookup = {n.lower(): n for n in zf.namelist()}
                    real = lookup.get(norm.lower())
                    if real:
                        mime, _ = mimetypes.guess_type(real)
                        return zf.read(real), (mime or "application/octet-stream")
            except zipfile.BadZipFile:
                return None
        return None

    def ensure_welcome_book(self) -> None:
        """Seed an interactive welcome & typography showcase book on first run."""
        if self.db.count_books() > 0:
            return
        welcome_md = self.paths.cache_dir / "_welcome_guide.md"
        welcome_md.write_text(
            """---
title: "Aether Reader 使用指南與排版美學展示"
author: "Aether Optical Press"
---

# 歡迎來到 Aether Reader

**Aether Reader** 是一套專為 macOS 打造的極簡光學閱讀器。它結合了通透的玻璃微光介面、出版級中西文混排引擎，以及完全本地運行的知識透視與筆記工作流。

> [!TIP]
> 試著按 **`⌘K`** 喚出全能指令面板，或按 **`V`** 體驗中文直排模式、按 **`⌘T`** 切換五大光學護眼主題！

## 核心快捷鍵一覽

| 快捷鍵 | 功能說明 |
| :--- | :--- |
| `←` / `→` 或 `J` / `K` | 上一頁 / 下一頁（直排模式自動反轉方向） |
| `⌘K` | 全能指令中心 & 跨書庫毫秒級全文搜尋 |
| `⌘B` | 開啟目錄、劃線筆記與書籤面板 |
| `⌘T` | 開啟字體排版、繁簡轉換與主題控制台 |
| `⌘\\` | 切換極簡純淨禪模式（隱藏所有介面元素） |
| `V` | 一鍵切換橫排 / 直排 (`vertical-rl`) |
| `S` | 開啟雙欄釘選對照視窗 |
| `B` | 快速新增目前位置書籤 |

## 註腳與學術排版演示

在閱讀電子書時，點擊任何註腳標記[^1]都不會粗暴跳離目前頁面，而是以通透玻璃氣泡即時預覽註釋內容；這能完整維持你的沉浸心流[^2]。

> 「設計不只是外觀與感覺，設計更是它如何運作。」
> — Steve Jobs

```swift
// Aether Native PDFKit & CoreFoundation 引擎
let clarity = Typography.opticalScale(for: .obsidianGlass)
ReaderEngine.render(mode: .verticalRL, aura: .adaptiveCover)
```

## 知識工作流：劃線、Book X-Ray 與語音朗讀

1. **五色光感劃線**：使用滑鼠反白選取這段文字，立刻會浮現玻璃工具列，可進行螢光劃線、撰寫筆記、呼叫 AI 閱讀副駕駛，或一鍵匯出為 **Obsidian Markdown**。
2. **Book X-Ray 知識透視**：點擊右上角的 X-Ray 透視鈕，系統會於本地分析本書章節密度分佈，並自動提取高頻關鍵名詞與出現脈絡。
3. **繁簡即時無損轉換**：透過上方排版面板，可隨時將簡體或繁體書籍即時轉換，並支援台灣常用詞彙最佳化。

[^1]: 註腳氣泡會在不打斷閱讀節奏的情況下展示完整註釋內容，點擊氣泡外部即可關閉。
[^2]: 所有書籍資料、全文索引、劃線筆記與閱讀熱力圖皆 100% 儲存在你的本機 SQLite 資料庫中。
""",
            encoding="utf-8",
        )
        try:
            self.ingest_file(welcome_md, original_filename="Aether_使用指南.md")
        finally:
            welcome_md.unlink(missing_ok=True)
