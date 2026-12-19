"""SQLite + FTS5 persistence layer for Aether Reader."""

from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

from backend.config import DEFAULT_SETTINGS


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _json_dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False)


def _json_loads(raw: str | None, default: Any) -> Any:
    if not raw:
        return default
    try:
        return json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return default


def _escape_fts_phrase(query: str) -> str:
    clean = query.replace('"', '""').strip()
    return f'"{clean}"'


class Database:
    """Thread-safe SQLite database with WAL mode and FTS5 trigram indexing."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._local = threading.local()
        self._write_lock = threading.RLock()
        self._conns: list[sqlite3.Connection] = []
        self._conns_lock = threading.Lock()
        self._init_schema()

    def conn(self) -> sqlite3.Connection:
        c = getattr(self._local, "conn", None)
        if c is None:
            c = sqlite3.connect(str(self.db_path), timeout=30.0, check_same_thread=False)
            c.row_factory = sqlite3.Row
            c.execute("PRAGMA journal_mode = WAL")
            c.execute("PRAGMA synchronous = NORMAL")
            c.execute("PRAGMA foreign_keys = ON")
            c.execute("PRAGMA temp_store = MEMORY")
            self._local.conn = c
            with self._conns_lock:
                self._conns.append(c)
        return c

    def close(self) -> None:
        with self._conns_lock:
            for c in self._conns:
                try:
                    c.close()
                except sqlite3.Error:
                    pass
            self._conns.clear()
        if hasattr(self._local, "conn"):
            delattr(self._local, "conn")

    def _init_schema(self) -> None:
        with self._write_lock:
            c = self.conn()
            c.executescript(
                """
                CREATE TABLE IF NOT EXISTS collections (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    icon TEXT NOT NULL DEFAULT 'folder',
                    color TEXT NOT NULL DEFAULT '#64D2FF',
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS books (
                    id TEXT PRIMARY KEY,
                    sha256 TEXT NOT NULL UNIQUE,
                    title TEXT NOT NULL,
                    author TEXT NOT NULL DEFAULT '',
                    language TEXT NOT NULL DEFAULT '',
                    description TEXT NOT NULL DEFAULT '',
                    publisher TEXT NOT NULL DEFAULT '',
                    format TEXT NOT NULL,
                    file_path TEXT NOT NULL,
                    cover_path TEXT NOT NULL DEFAULT '',
                    cover_palette TEXT NOT NULL DEFAULT '{}',
                    chapter_count INTEGER NOT NULL DEFAULT 0,
                    word_count INTEGER NOT NULL DEFAULT 0,
                    default_rtl INTEGER NOT NULL DEFAULT 0,
                    default_vertical INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'unread',
                    tags TEXT NOT NULL DEFAULT '[]',
                    collection_id TEXT REFERENCES collections(id) ON DELETE SET NULL,
                    added_at TEXT NOT NULL,
                    last_opened_at TEXT NOT NULL DEFAULT '',
                    progress_chapter INTEGER NOT NULL DEFAULT 0,
                    progress_offset REAL NOT NULL DEFAULT 0.0,
                    progress_percent REAL NOT NULL DEFAULT 0.0,
                    progress_page INTEGER NOT NULL DEFAULT 1,
                    prefs TEXT NOT NULL DEFAULT '{}'
                );

                CREATE INDEX IF NOT EXISTS idx_books_last_opened ON books(last_opened_at DESC, added_at DESC);
                CREATE INDEX IF NOT EXISTS idx_books_format ON books(format);
                CREATE INDEX IF NOT EXISTS idx_books_collection ON books(collection_id);

                CREATE TABLE IF NOT EXISTS chapters (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
                    chapter_index INTEGER NOT NULL,
                    title TEXT NOT NULL DEFAULT '',
                    href TEXT NOT NULL DEFAULT '',
                    html_content TEXT NOT NULL DEFAULT '',
                    plain_text TEXT NOT NULL DEFAULT '',
                    footnotes_json TEXT NOT NULL DEFAULT '{}',
                    word_count INTEGER NOT NULL DEFAULT 0,
                    UNIQUE(book_id, chapter_index)
                );

                CREATE INDEX IF NOT EXISTS idx_chapters_book ON chapters(book_id, chapter_index);

                CREATE VIRTUAL TABLE IF NOT EXISTS chapters_fts USING fts5(
                    book_id UNINDEXED,
                    chapter_index UNINDEXED,
                    title,
                    body,
                    tokenize='trigram'
                );

                CREATE TABLE IF NOT EXISTS toc_entries (
                    book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
                    toc_json TEXT NOT NULL DEFAULT '[]'
                );

                CREATE TABLE IF NOT EXISTS highlights (
                    id TEXT PRIMARY KEY,
                    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
                    chapter_index INTEGER NOT NULL,
                    exact_text TEXT NOT NULL,
                    prefix TEXT NOT NULL DEFAULT '',
                    suffix TEXT NOT NULL DEFAULT '',
                    color TEXT NOT NULL DEFAULT 'cyan',
                    note TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_highlights_book ON highlights(book_id, chapter_index);

                CREATE TABLE IF NOT EXISTS bookmarks (
                    id TEXT PRIMARY KEY,
                    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
                    chapter_index INTEGER NOT NULL DEFAULT 0,
                    offset_ratio REAL NOT NULL DEFAULT 0.0,
                    page_num INTEGER NOT NULL DEFAULT 1,
                    label TEXT NOT NULL DEFAULT '',
                    excerpt TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_bookmarks_book ON bookmarks(book_id, created_at DESC);

                CREATE TABLE IF NOT EXISTS reading_sessions (
                    id TEXT PRIMARY KEY,
                    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
                    started_at TEXT NOT NULL,
                    duration_sec INTEGER NOT NULL DEFAULT 0,
                    words_read INTEGER NOT NULL DEFAULT 0,
                    pages_turned INTEGER NOT NULL DEFAULT 0,
                    day_key TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_sessions_day ON reading_sessions(day_key);
                CREATE INDEX IF NOT EXISTS idx_sessions_book ON reading_sessions(book_id);

                CREATE TABLE IF NOT EXISTS watch_folders (
                    id TEXT PRIMARY KEY,
                    path TEXT NOT NULL UNIQUE,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    last_synced_at TEXT NOT NULL DEFAULT ''
                );

                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                """
            )
            c.commit()

    # ------------------------------------------------------------------
    # Books & Chapters
    # ------------------------------------------------------------------

    @staticmethod
    def _row_to_book(row: sqlite3.Row | None) -> dict[str, Any] | None:
        if row is None:
            return None
        d = dict(row)
        d["cover_palette"] = _json_loads(d.get("cover_palette"), {})
        d["tags"] = _json_loads(d.get("tags"), [])
        d["prefs"] = _json_loads(d.get("prefs"), {})
        d["default_rtl"] = bool(d.get("default_rtl"))
        d["default_vertical"] = bool(d.get("default_vertical"))
        return d

    def get_book_by_sha256(self, sha256: str) -> dict[str, Any] | None:
        row = self.conn().execute("SELECT * FROM books WHERE sha256 = ?", (sha256,)).fetchone()
        return self._row_to_book(row)

    def get_book(self, book_id: str) -> dict[str, Any] | None:
        row = self.conn().execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
        return self._row_to_book(row)

    def list_books(
        self,
        *,
        q: str = "",
        fmt: str = "",
        status: str = "",
        collection_id: str = "",
        sort: str = "recent",
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        if q.strip():
            like = f"%{q.strip()}%"
            clauses.append("(title LIKE ? OR author LIKE ? OR tags LIKE ?)")
            params.extend([like, like, like])
        if fmt and fmt != "all":
            clauses.append("format = ?")
            params.append(fmt.lower())
        if status and status != "all":
            clauses.append("status = ?")
            params.append(status)
        if collection_id:
            if collection_id == "__unassigned__":
                clauses.append("collection_id IS NULL")
            elif collection_id != "all":
                clauses.append("collection_id = ?")
                params.append(collection_id)

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        order_map = {
            "recent": "CASE WHEN last_opened_at = '' THEN 1 ELSE 0 END, last_opened_at DESC, added_at DESC",
            "added": "added_at DESC",
            "title": "title COLLATE NOCASE ASC",
            "author": "author COLLATE NOCASE ASC, title COLLATE NOCASE ASC",
            "progress": "progress_percent DESC, last_opened_at DESC",
        }
        order_sql = order_map.get(sort, order_map["recent"])
        rows = self.conn().execute(f"SELECT * FROM books {where_sql} ORDER BY {order_sql}", params).fetchall()
        return [self._row_to_book(r) for r in rows if r is not None]

    def count_books(self) -> int:
        row = self.conn().execute("SELECT COUNT(*) AS n FROM books").fetchone()
        return int(row["n"]) if row else 0

    def insert_book_with_chapters(
        self,
        book_data: dict[str, Any],
        chapters: list[dict[str, Any]],
        toc: list[dict[str, Any]],
    ) -> dict[str, Any]:
        book_id = book_data.get("id") or str(uuid.uuid4())
        now = _now_iso()
        with self._write_lock:
            c = self.conn()
            with c:
                c.execute(
                    """
                    INSERT INTO books (
                        id, sha256, title, author, language, description, publisher,
                        format, file_path, cover_path, cover_palette, chapter_count,
                        word_count, default_rtl, default_vertical, status, tags,
                        collection_id, added_at, last_opened_at, progress_chapter,
                        progress_offset, progress_percent, progress_page, prefs
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        book_id,
                        book_data["sha256"],
                        book_data["title"],
                        book_data.get("author", ""),
                        book_data.get("language", ""),
                        book_data.get("description", ""),
                        book_data.get("publisher", ""),
                        book_data["format"],
                        book_data["file_path"],
                        book_data.get("cover_path", ""),
                        _json_dumps(book_data.get("cover_palette", {})),
                        len(chapters),
                        book_data.get("word_count", 0),
                        1 if book_data.get("default_rtl") else 0,
                        1 if book_data.get("default_vertical") else 0,
                        book_data.get("status", "unread"),
                        _json_dumps(book_data.get("tags", [])),
                        book_data.get("collection_id"),
                        now,
                        "",
                        0,
                        0.0,
                        0.0,
                        1,
                        _json_dumps(book_data.get("prefs", {})),
                    ),
                )
                for idx, ch in enumerate(chapters):
                    c.execute(
                        """
                        INSERT INTO chapters (
                            book_id, chapter_index, title, href, html_content,
                            plain_text, footnotes_json, word_count
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            book_id,
                            idx,
                            ch.get("title", f"Section {idx + 1}"),
                            ch.get("href", ""),
                            ch.get("html_content", ""),
                            ch.get("plain_text", ""),
                            _json_dumps(ch.get("footnotes", {})),
                            int(ch.get("word_count", 0)),
                        ),
                    )
                    c.execute(
                        "INSERT INTO chapters_fts (book_id, chapter_index, title, body) VALUES (?, ?, ?, ?)",
                        (book_id, idx, ch.get("title", ""), ch.get("plain_text", "")),
                    )
                c.execute(
                    "INSERT INTO toc_entries (book_id, toc_json) VALUES (?, ?)",
                    (book_id, _json_dumps(toc)),
                )
        return self.get_book(book_id)  # type: ignore[return-value]

    def update_book(self, book_id: str, updates: dict[str, Any]) -> dict[str, Any] | None:
        allowed_scalar = {
            "title",
            "author",
            "language",
            "description",
            "publisher",
            "cover_path",
            "status",
            "collection_id",
            "last_opened_at",
            "progress_chapter",
            "progress_offset",
            "progress_percent",
            "progress_page",
        }
        allowed_bool = {"default_rtl", "default_vertical"}
        allowed_json = {"cover_palette", "tags", "prefs"}

        fields: list[str] = []
        values: list[Any] = []
        for k, v in updates.items():
            if k == "reset_prefs" and v:
                fields.append("prefs = ?")
                values.append("{}")
            elif k in allowed_scalar:
                fields.append(f"{k} = ?")
                values.append(v)
            elif k in allowed_bool:
                fields.append(f"{k} = ?")
                values.append(1 if v else 0)
            elif k in allowed_json:
                if k == "prefs" and isinstance(v, dict):
                    existing = self.get_book(book_id)
                    merged = dict(existing.get("prefs", {})) if existing else {}
                    merged.update(v)
                    v = merged
                fields.append(f"{k} = ?")
                values.append(_json_dumps(v))

        if not fields:
            return self.get_book(book_id)
        values.append(book_id)
        with self._write_lock:
            c = self.conn()
            with c:
                c.execute(f"UPDATE books SET {', '.join(fields)} WHERE id = ?", values)
        return self.get_book(book_id)

    def update_progress(
        self,
        book_id: str,
        *,
        chapter: int,
        offset: float,
        percent: float,
        page: int = 1,
    ) -> dict[str, Any] | None:
        book = self.get_book(book_id)
        if not book:
            return None
        percent_clamped = max(0.0, min(100.0, float(percent)))
        offset_clamped = max(0.0, min(1.0, float(offset)))
        status = book["status"]
        if percent_clamped >= 98.5:
            status = "finished"
        elif percent_clamped > 0.2 and status == "unread":
            status = "reading"
        return self.update_book(
            book_id,
            {
                "progress_chapter": max(0, int(chapter)),
                "progress_offset": offset_clamped,
                "progress_percent": round(percent_clamped, 2),
                "progress_page": max(1, int(page)),
                "status": status,
                "last_opened_at": _now_iso(),
            },
        )

    def delete_book(self, book_id: str) -> bool:
        with self._write_lock:
            c = self.conn()
            with c:
                c.execute("DELETE FROM chapters_fts WHERE book_id = ?", (book_id,))
                cur = c.execute("DELETE FROM books WHERE id = ?", (book_id,))
                return cur.rowcount > 0

    def get_toc(self, book_id: str) -> list[dict[str, Any]]:
        row = self.conn().execute("SELECT toc_json FROM toc_entries WHERE book_id = ?", (book_id,)).fetchone()
        return _json_loads(row["toc_json"], []) if row else []

    def get_chapter(self, book_id: str, chapter_index: int) -> dict[str, Any] | None:
        row = self.conn().execute(
            "SELECT * FROM chapters WHERE book_id = ? AND chapter_index = ?",
            (book_id, chapter_index),
        ).fetchone()
        if not row:
            return None
        d = dict(row)
        d["footnotes"] = _json_loads(d.pop("footnotes_json", "{}"), {})
        return d

    def get_all_chapters(self, book_id: str) -> list[dict[str, Any]]:
        rows = self.conn().execute(
            "SELECT * FROM chapters WHERE book_id = ? ORDER BY chapter_index ASC",
            (book_id,),
        ).fetchall()
        out: list[dict[str, Any]] = []
        for row in rows:
            d = dict(row)
            d["footnotes"] = _json_loads(d.pop("footnotes_json", "{}"), {})
            out.append(d)
        return out

    def get_chapters_summary(self, book_id: str) -> list[dict[str, Any]]:
        rows = self.conn().execute(
            "SELECT chapter_index, title, href, word_count FROM chapters WHERE book_id = ? ORDER BY chapter_index ASC",
            (book_id,),
        ).fetchall()
        return [dict(r) for r in rows]

    def get_chapters_texts(self, book_id: str) -> list[dict[str, Any]]:
        rows = self.conn().execute(
            "SELECT chapter_index, title, plain_text, word_count FROM chapters WHERE book_id = ? ORDER BY chapter_index ASC",
            (book_id,),
        ).fetchall()
        return [dict(r) for r in rows]

    # ------------------------------------------------------------------
    # Full-Text Search (FTS5 Trigram + Short-Query LIKE Fallback)
    # ------------------------------------------------------------------

    @staticmethod
    def _build_snippet(text: str, query: str, radius: int = 44) -> str:
        if not text:
            return ""
        idx = text.lower().find(query.lower())
        if idx < 0:
            return text[: radius * 2].replace("\n", " ").strip()
        start = max(0, idx - radius)
        end = min(len(text), idx + len(query) + radius)
        prefix = "…" if start > 0 else ""
        suffix = "…" if end < len(text) else ""
        excerpt = text[start:end].replace("\n", " ").strip()
        return f"{prefix}{excerpt}{suffix}"

    def search_text(self, query: str, *, book_id: str = "", limit: int = 40) -> list[dict[str, Any]]:
        q = query.strip()
        if not q:
            return []

        results: list[dict[str, Any]] = []
        seen: set[tuple[str, int]] = set()
        conn = self.conn()

        fts_error = False
        if len(q) >= 3:
            phrase = _escape_fts_phrase(q)
            sql = (
                "SELECT f.book_id, f.chapter_index, f.title, c.plain_text, b.title AS book_title, "
                "b.author AS book_author, b.format AS book_format "
                "FROM chapters_fts f "
                "JOIN chapters c ON c.book_id = f.book_id AND c.chapter_index = f.chapter_index "
                "JOIN books b ON b.id = f.book_id "
                "WHERE chapters_fts MATCH ? "
            )
            params: list[Any] = [phrase]
            if book_id:
                sql += "AND f.book_id = ? "
                params.append(book_id)
            sql += "ORDER BY bm25(chapters_fts) LIMIT ?"
            params.append(limit)
            try:
                rows = conn.execute(sql, params).fetchall()
            except sqlite3.OperationalError:
                rows = []
                fts_error = True
            for r in rows:
                key = (r["book_id"], int(r["chapter_index"]))
                seen.add(key)
                results.append(
                    {
                        "book_id": r["book_id"],
                        "book_title": r["book_title"],
                        "book_author": r["book_author"],
                        "book_format": r["book_format"],
                        "chapter_index": int(r["chapter_index"]),
                        "chapter_title": r["title"],
                        "snippet": self._build_snippet(r["plain_text"], q),
                    }
                )

        if len(results) < limit and (len(q) < 3 or fts_error):
            like = f"%{q}%"
            sql = (
                "SELECT c.book_id, c.chapter_index, c.title, c.plain_text, b.title AS book_title, "
                "b.author AS book_author, b.format AS book_format "
                "FROM chapters c "
                "JOIN books b ON b.id = c.book_id "
                "WHERE (c.plain_text LIKE ? OR c.title LIKE ?) "
            )
            params = [like, like]
            if book_id:
                sql += "AND c.book_id = ? "
                params.append(book_id)
            sql += "LIMIT ?"
            params.append(limit)
            rows = conn.execute(sql, params).fetchall()
            for r in rows:
                key = (r["book_id"], int(r["chapter_index"]))
                if key in seen:
                    continue
                seen.add(key)
                results.append(
                    {
                        "book_id": r["book_id"],
                        "book_title": r["book_title"],
                        "book_author": r["book_author"],
                        "book_format": r["book_format"],
                        "chapter_index": int(r["chapter_index"]),
                        "chapter_title": r["title"],
                        "snippet": self._build_snippet(r["plain_text"], q),
                    }
                )
                if len(results) >= limit:
                    break

        return results

    # ------------------------------------------------------------------
    # Highlights & Bookmarks
    # ------------------------------------------------------------------

    def list_highlights(self, book_id: str, chapter_index: int | None = None) -> list[dict[str, Any]]:
        if chapter_index is not None:
            rows = self.conn().execute(
                "SELECT * FROM highlights WHERE book_id = ? AND chapter_index = ? ORDER BY created_at ASC",
                (book_id, chapter_index),
            ).fetchall()
        else:
            rows = self.conn().execute(
                "SELECT * FROM highlights WHERE book_id = ? ORDER BY chapter_index ASC, created_at ASC",
                (book_id,),
            ).fetchall()
        return [dict(r) for r in rows]

    def create_highlight(self, data: dict[str, Any]) -> dict[str, Any]:
        hl_id = str(uuid.uuid4())
        now = _now_iso()
        with self._write_lock:
            c = self.conn()
            with c:
                c.execute(
                    """
                    INSERT INTO highlights (
                        id, book_id, chapter_index, exact_text, prefix, suffix,
                        color, note, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        hl_id,
                        data["book_id"],
                        int(data["chapter_index"]),
                        data["exact_text"],
                        data.get("prefix", ""),
                        data.get("suffix", ""),
                        data.get("color", "cyan"),
                        data.get("note", ""),
                        now,
                        now,
                    ),
                )
        row = self.conn().execute("SELECT * FROM highlights WHERE id = ?", (hl_id,)).fetchone()
        return dict(row)  # type: ignore[arg-type]

    def update_highlight(self, hl_id: str, updates: dict[str, Any]) -> dict[str, Any] | None:
        fields: list[str] = []
        values: list[Any] = []
        for k in ("color", "note"):
            if k in updates:
                fields.append(f"{k} = ?")
                values.append(updates[k])
        if not fields:
            row = self.conn().execute("SELECT * FROM highlights WHERE id = ?", (hl_id,)).fetchone()
            return dict(row) if row else None
        fields.append("updated_at = ?")
        values.append(_now_iso())
        values.append(hl_id)
        with self._write_lock:
            c = self.conn()
            with c:
                c.execute(f"UPDATE highlights SET {', '.join(fields)} WHERE id = ?", values)
        row = self.conn().execute("SELECT * FROM highlights WHERE id = ?", (hl_id,)).fetchone()
        return dict(row) if row else None

    def delete_highlight(self, hl_id: str) -> bool:
        with self._write_lock:
            c = self.conn()
            with c:
                cur = c.execute("DELETE FROM highlights WHERE id = ?", (hl_id,))
                return cur.rowcount > 0

    def list_bookmarks(self, book_id: str) -> list[dict[str, Any]]:
        rows = self.conn().execute(
            "SELECT * FROM bookmarks WHERE book_id = ? ORDER BY chapter_index ASC, offset_ratio ASC, created_at DESC",
            (book_id,),
        ).fetchall()
        return [dict(r) for r in rows]

    def create_bookmark(self, data: dict[str, Any]) -> dict[str, Any]:
        bm_id = str(uuid.uuid4())
        now = _now_iso()
        with self._write_lock:
            c = self.conn()
            with c:
                c.execute(
                    """
                    INSERT INTO bookmarks (
                        id, book_id, chapter_index, offset_ratio, page_num,
                        label, excerpt, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        bm_id,
                        data["book_id"],
                        int(data.get("chapter_index", 0)),
                        float(data.get("offset_ratio", 0.0)),
                        int(data.get("page_num", 1)),
                        data.get("label", ""),
                        data.get("excerpt", ""),
                        now,
                    ),
                )
        row = self.conn().execute("SELECT * FROM bookmarks WHERE id = ?", (bm_id,)).fetchone()
        return dict(row)  # type: ignore[arg-type]

    def delete_bookmark(self, bm_id: str) -> bool:
        with self._write_lock:
            c = self.conn()
            with c:
                cur = c.execute("DELETE FROM bookmarks WHERE id = ?", (bm_id,))
                return cur.rowcount > 0

    # ------------------------------------------------------------------
    # Collections & Watch Folders
    # ------------------------------------------------------------------

    def list_collections(self) -> list[dict[str, Any]]:
        rows = self.conn().execute(
            """
            SELECT col.*, COUNT(b.id) AS book_count
            FROM collections col
            LEFT JOIN books b ON b.collection_id = col.id
            GROUP BY col.id
            ORDER BY col.created_at ASC
            """
        ).fetchall()
        return [dict(r) for r in rows]

    def create_collection(self, name: str, icon: str = "folder", color: str = "#64D2FF") -> dict[str, Any]:
        cid = str(uuid.uuid4())
        now = _now_iso()
        with self._write_lock:
            c = self.conn()
            with c:
                c.execute(
                    "INSERT INTO collections (id, name, icon, color, created_at) VALUES (?, ?, ?, ?, ?)",
                    (cid, name.strip(), icon, color, now),
                )
        row = self.conn().execute("SELECT *, 0 AS book_count FROM collections WHERE id = ?", (cid,)).fetchone()
        return dict(row)  # type: ignore[arg-type]

    def rename_collection(self, cid: str, name: str) -> dict[str, Any] | None:
        clean = name.strip()
        if not clean:
            return None
        with self._write_lock:
            c = self.conn()
            with c:
                cur = c.execute("UPDATE collections SET name = ? WHERE id = ?", (clean, cid))
                if cur.rowcount == 0:
                    return None
        row = self.conn().execute(
            """
            SELECT col.*, COUNT(b.id) AS book_count
            FROM collections col
            LEFT JOIN books b ON b.collection_id = col.id
            WHERE col.id = ?
            GROUP BY col.id
            """,
            (cid,),
        ).fetchone()
        return dict(row) if row else None

    def delete_collection(self, cid: str) -> bool:
        with self._write_lock:
            c = self.conn()
            with c:
                cur = c.execute("DELETE FROM collections WHERE id = ?", (cid,))
                return cur.rowcount > 0

    def list_watch_folders(self) -> list[dict[str, Any]]:
        rows = self.conn().execute("SELECT * FROM watch_folders ORDER BY path ASC").fetchall()
        return [{**dict(r), "enabled": bool(r["enabled"])} for r in rows]

    def add_watch_folder(self, path: str) -> dict[str, Any]:
        fid = str(uuid.uuid4())
        resolved = str(Path(path).expanduser().resolve())
        with self._write_lock:
            c = self.conn()
            with c:
                c.execute(
                    "INSERT OR IGNORE INTO watch_folders (id, path, enabled, last_synced_at) VALUES (?, ?, 1, '')",
                    (fid, resolved),
                )
        row = self.conn().execute("SELECT * FROM watch_folders WHERE path = ?", (resolved,)).fetchone()
        return {**dict(row), "enabled": bool(row["enabled"])}  # type: ignore[index]

    def touch_watch_folder(self, fid: str) -> None:
        with self._write_lock:
            c = self.conn()
            with c:
                c.execute("UPDATE watch_folders SET last_synced_at = ? WHERE id = ?", (_now_iso(), fid))

    def delete_watch_folder(self, fid: str) -> bool:
        with self._write_lock:
            c = self.conn()
            with c:
                cur = c.execute("DELETE FROM watch_folders WHERE id = ?", (fid,))
                return cur.rowcount > 0

    # ------------------------------------------------------------------
    # Telemetry
    # ------------------------------------------------------------------

    def record_reading_session(
        self,
        book_id: str,
        *,
        duration_sec: int,
        words_read: int = 0,
        pages_turned: int = 0,
        day_key: str | None = None,
    ) -> dict[str, Any]:
        sid = str(uuid.uuid4())
        dk = day_key or date.today().isoformat()
        dur = max(1, min(86400, int(duration_sec)))
        words = max(0, int(words_read))
        pages = max(0, int(pages_turned))
        with self._write_lock:
            c = self.conn()
            with c:
                c.execute(
                    """
                    INSERT INTO reading_sessions (id, book_id, started_at, duration_sec, words_read, pages_turned, day_key)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (sid, book_id, _now_iso(), dur, words, pages, dk),
                )
        return {"id": sid, "day_key": dk, "duration_sec": dur, "words_read": words}

    def get_telemetry_summary(self, weeks: int = 16) -> dict[str, Any]:
        conn = self.conn()
        totals = conn.execute(
            """
            SELECT
                COALESCE(SUM(duration_sec), 0) AS total_sec,
                COALESCE(SUM(words_read), 0) AS total_words,
                COALESCE(SUM(pages_turned), 0) AS total_pages
            FROM reading_sessions
            WHERE duration_sec >= 15
            """
        ).fetchone()

        total_sec = int(totals["total_sec"]) if totals else 0
        total_words = int(totals["total_words"]) if totals else 0
        total_pages = int(totals["total_pages"]) if totals else 0

        today = date.today()
        start_day = today - timedelta(days=weeks * 7 - 1)
        day_rows = conn.execute(
            """
            SELECT day_key, SUM(duration_sec) AS sec, SUM(words_read) AS words
            FROM reading_sessions
            WHERE day_key >= ? AND duration_sec >= 15
            GROUP BY day_key
            ORDER BY day_key ASC
            """,
            (start_day.isoformat(),),
        ).fetchall()
        day_map = {r["day_key"]: {"sec": int(r["sec"]), "words": int(r["words"])} for r in day_rows}

        heatmap: list[dict[str, Any]] = []
        cur = start_day
        while cur <= today:
            k = cur.isoformat()
            info = day_map.get(k, {"sec": 0, "words": 0})
            heatmap.append({"day": k, "minutes": round(info["sec"] / 60.0, 1), "words": info["words"]})
            cur += timedelta(days=1)

        all_days_rows = conn.execute(
            "SELECT day_key FROM reading_sessions WHERE duration_sec >= 15 GROUP BY day_key HAVING SUM(duration_sec) >= 60 ORDER BY day_key DESC"
        ).fetchall()
        active_days = {r["day_key"] for r in all_days_rows}
        streak = 0
        probe = today if today.isoformat() in active_days else (today - timedelta(days=1))
        while probe.isoformat() in active_days:
            streak += 1
            probe -= timedelta(days=1)

        fmt_rows = conn.execute(
            "SELECT format, COUNT(*) AS count FROM books GROUP BY format ORDER BY count DESC"
        ).fetchall()
        formats = [{"format": r["format"], "count": int(r["count"])} for r in fmt_rows]

        status_rows = conn.execute(
            "SELECT status, COUNT(*) AS count FROM books GROUP BY status"
        ).fetchall()
        statuses = {r["status"]: int(r["count"]) for r in status_rows}

        hl_count = int(conn.execute("SELECT COUNT(*) AS n FROM highlights").fetchone()["n"])
        bm_count = int(conn.execute("SELECT COUNT(*) AS n FROM bookmarks").fetchone()["n"])

        # Compute realistic average reading speed from valid text sessions only (40–1500 字/分),
        # excluding 0-word manga/PDF sessions and abnormal rapid-flipping test spikes.
        speed_row = conn.execute(
            """
            SELECT COALESCE(SUM(duration_sec), 0) AS sec, COALESCE(SUM(words_read), 0) AS words
            FROM reading_sessions
            WHERE duration_sec >= 15
              AND words_read > 0
              AND (words_read * 60.0 / duration_sec) BETWEEN 40 AND 1500
            """
        ).fetchone()
        speed_sec = int(speed_row["sec"]) if speed_row else 0
        speed_words = int(speed_row["words"]) if speed_row else 0
        speed_minutes = speed_sec / 60.0
        speed_cpm = round(speed_words / speed_minutes) if speed_minutes >= 0.5 and speed_words > 0 else 0

        minutes_total = total_sec / 60.0

        return {
            "total_minutes": round(minutes_total, 1),
            "today_minutes": round(day_map.get(today.isoformat(), {}).get("sec", 0) / 60.0, 1),
            "total_words": total_words,
            "total_pages": total_pages,
            "speed_cpm": speed_cpm,
            "streak_days": streak,
            "total_books": self.count_books(),
            "finished_books": statuses.get("finished", 0),
            "reading_books": statuses.get("reading", 0),
            "highlight_count": hl_count,
            "bookmark_count": bm_count,
            "formats": formats,
            "heatmap": heatmap,
        }

    def reset_telemetry(self) -> int:
        with self._write_lock:
            c = self.conn()
            with c:
                cur = c.execute("DELETE FROM reading_sessions")
                return int(cur.rowcount or 0)

    # ------------------------------------------------------------------
    # Settings
    # ------------------------------------------------------------------

    def get_settings(self) -> dict[str, Any]:
        rows = self.conn().execute("SELECT key, value FROM settings").fetchall()
        merged = json.loads(json.dumps(DEFAULT_SETTINGS))
        for r in rows:
            val = _json_loads(r["value"], None)
            if val is not None:
                if r["key"] == "ai" and isinstance(val, dict):
                    merged["ai"].update(val)
                else:
                    merged[r["key"]] = val
        return merged

    def update_settings(self, updates: dict[str, Any]) -> dict[str, Any]:
        current = self.get_settings()
        with self._write_lock:
            c = self.conn()
            with c:
                for k, v in updates.items():
                    if k not in DEFAULT_SETTINGS:
                        continue
                    if k == "ai" and isinstance(v, dict):
                        ai_cfg = dict(current["ai"])
                        for ak, av in v.items():
                            if ak == "api_key" and isinstance(av, str) and av.startswith("••"):
                                continue
                            ai_cfg[ak] = av
                        v = ai_cfg
                    c.execute(
                        "INSERT INTO settings (key, value) VALUES (?, ?) "
                        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (k, _json_dumps(v)),
                    )
        return self.get_settings()

    def reset_settings(self) -> dict[str, Any]:
        with self._write_lock:
            c = self.conn()
            with c:
                c.execute("DELETE FROM settings")
        return self.get_settings()
