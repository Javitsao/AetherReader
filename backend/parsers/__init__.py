"""Book parsers package."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass
class ParsedBook:
    """Normalized book extraction result returned by all format parsers."""

    title: str
    author: str = ""
    language: str = ""
    description: str = ""
    publisher: str = ""
    format: str = "epub"
    default_rtl: bool = False
    default_vertical: bool = False
    cover_bytes: bytes | None = None
    cover_ext: str = "png"
    chapters: list[dict[str, Any]] = field(default_factory=list)
    toc: list[dict[str, Any]] = field(default_factory=list)
    word_count: int = 0
    prefs: dict[str, Any] = field(default_factory=dict)
    extra_assets: dict[str, bytes] = field(default_factory=dict)
