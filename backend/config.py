"""Configuration and path resolution for Aether Reader."""

from __future__ import annotations

import os
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
FRONTEND_DIR = PROJECT_ROOT / "frontend"

SUPPORTED_EXTENSIONS: frozenset[str] = frozenset({
    ".epub",
    ".pdf",
    ".txt",
    ".md",
    ".markdown",
    ".cbz",
    ".zip",
    ".docx",
    ".html",
    ".htm",
    ".fb2",
    ".mobi",
    ".azw3",
    ".prc",
})

FONT_EXTENSIONS: frozenset[str] = frozenset({".ttf", ".otf", ".woff", ".woff2"})

DEFAULT_SETTINGS: dict = {
    "theme": "obsidian",
    "layout": "paged",  # paged | spread | scroll
    "vertical_mode": "auto",  # auto | on | off
    "convert_mode": "off",  # off | s2t | s2twp | t2s
    "font_family": "serif-tc",
    "font_size": 19,
    "line_height": 1.8,
    "letter_spacing": 0.02,
    "paragraph_spacing": 1.1,
    "page_width": 760,
    "text_indent": True,
    "cjk_latin_spacing": True,
    "focus_ruler": False,
    "focus_spotlight": False,
    "pdf_tone": "auto",  # auto | original | dark | sepia
    "comic_mode": "manga",  # manga | webtoon | single
    "hud_top_opacity": 0.88,
    "hud_bottom_opacity": 0.88,
    "word_count_mode": "remaining",  # remaining | read
    "ai": {
        "enabled": False,
        "provider": "ollama",
        "base_url": "http://127.0.0.1:11434",
        "model": "qwen2.5:7b",
        "api_key": "",
        "system_prompt": "你是一位博學且簡潔的閱讀副駕駛，請以繁體中文回答，條理清晰、準確不臆測。",
    },
}


class RuntimePaths:
    """Mutable runtime paths supporting AETHER_DATA_DIR override for testing."""

    def __init__(self, data_dir: Path | None = None) -> None:
        env_dir = os.environ.get("AETHER_DATA_DIR")
        self.data_dir = Path(data_dir) if data_dir else (Path(env_dir) if env_dir else PROJECT_ROOT / "data")
        self.books_dir = self.data_dir / "books"
        self.covers_dir = self.data_dir / "covers"
        self.cache_dir = self.data_dir / "cache"
        self.fonts_dir = self.data_dir / "fonts"
        self.db_path = self.data_dir / "aether.db"

    def ensure(self) -> "RuntimePaths":
        for d in (self.data_dir, self.books_dir, self.covers_dir, self.cache_dir, self.fonts_dir):
            d.mkdir(parents=True, exist_ok=True)
        return self


def resolve_pdf_helper() -> Path | None:
    """Return path to compiled Swift aether-pdf binary if present."""
    candidates = [
        PROJECT_ROOT / "Aether.app" / "Contents" / "Resources" / "Helpers" / "aether-pdf",
        PROJECT_ROOT / "native" / "bin" / "aether-pdf",
    ]
    for c in candidates:
        if c.is_file() and os.access(c, os.X_OK):
            return c
    return None
