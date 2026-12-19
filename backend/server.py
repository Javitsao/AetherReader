"""Local threaded HTTP server and REST API for Aether Reader."""

from __future__ import annotations

import argparse
import hmac
import json
import mimetypes
import os
import secrets
import socket
import sys
import tempfile
import urllib.parse
from email.parser import BytesParser
from email.policy import default as email_policy
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

# Ensure project root is on sys.path when invoked as `python3 backend/server.py`
_ROOT = Path(__file__).resolve().parent.parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from backend.config import FONT_EXTENSIONS, FRONTEND_DIR, RuntimePaths
from backend.parsers.pdf_parser import extract_pdf_page_text, render_pdf_page_png
from backend.services.ai_copilot import CopilotError, run_copilot, test_copilot_connection
from backend.services.converter import VALID_MODES, convert_html, convert_text
from backend.services.exporter import export_annotations
from backend.services.library_service import LibraryService
from backend.services.xray import analyze_book_xray
from backend.storage.db import Database


def _mask_settings(settings: dict[str, Any]) -> dict[str, Any]:
    out = json.loads(json.dumps(settings))
    ai = out.get("ai")
    if isinstance(ai, dict) and ai.get("api_key"):
        key = str(ai["api_key"])
        tail = key[-4:] if len(key) > 4 else ""
        ai["api_key"] = f"••••{tail}"
        ai["has_api_key"] = True
    elif isinstance(ai, dict):
        ai["has_api_key"] = False
    return out


def _convert_toc_tree(nodes: list[dict[str, Any]], mode: str) -> list[dict[str, Any]]:
    if mode not in VALID_MODES or mode == "off":
        return nodes
    converted: list[dict[str, Any]] = []
    for n in nodes:
        copy_n = dict(n)
        if copy_n.get("title"):
            copy_n["title"] = convert_text(str(copy_n["title"]), mode)
        if copy_n.get("children"):
            copy_n["children"] = _convert_toc_tree(copy_n["children"], mode)
        converted.append(copy_n)
    return converted


def _parse_multipart_files(content_type: str, body: bytes) -> list[tuple[str, bytes]]:
    header = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("latin-1")
    msg = BytesParser(policy=email_policy).parsebytes(header + body)
    files: list[tuple[str, bytes]] = []
    if msg.is_multipart():
        for part in msg.iter_parts():
            filename = part.get_filename()
            if filename:
                payload = part.get_payload(decode=True)
                if payload is not None:
                    files.append((Path(filename).name, payload))
    return files


class AetherHTTPServer(ThreadingHTTPServer):
    """HTTP server holding shared database, library service, and auth token."""

    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        *,
        db: Database,
        library: LibraryService,
        paths: RuntimePaths,
        token: str,
        frontend_dir: Path = FRONTEND_DIR,
    ) -> None:
        self.db = db
        self.library = library
        self.paths = paths
        self.token = token
        self.frontend_dir = frontend_dir.resolve()
        super().__init__(server_address, AetherRequestHandler)


class AetherRequestHandler(BaseHTTPRequestHandler):
    """REST API + static asset handler."""

    server: AetherHTTPServer  # type: ignore[assignment]
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        # Suppress noisy stdout access logs so READY handshake stays clean
        return

    # ------------------------------------------------------------------
    # Response helpers
    # ------------------------------------------------------------------

    def _send_bytes(
        self,
        status: int,
        data: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _send_json(self, status: int, payload: Any, extra_headers: dict[str, str] | None = None) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, raw, "application/json; charset=utf-8", extra_headers)

    def _send_error_json(self, status: int, message: str) -> None:
        self.close_connection = True
        self._send_json(status, {"error": message}, extra_headers={"Connection": "close"})

    def _read_body(self, max_bytes: int = 512 * 1024 * 1024) -> bytes:
        self._body_consumed = True
        length = int(self.headers.get("Content-Length") or "0")
        if length < 0 or length > max_bytes:
            raise ValueError("Payload size out of bounds")
        return self.rfile.read(length) if length > 0 else b""

    def _read_json(self) -> dict[str, Any]:
        raw = self._read_body(10 * 1024 * 1024)
        if not raw:
            return {}
        data = json.loads(raw.decode("utf-8"))
        return data if isinstance(data, dict) else {}

    # ------------------------------------------------------------------
    # Auth & routing helpers
    # ------------------------------------------------------------------

    def _extract_auth_token(self, query: dict[str, list[str]]) -> str:
        hdr = self.headers.get("X-Aether-Token")
        if hdr:
            return hdr.strip()
        if "token" in query and query["token"]:
            return query["token"][0].strip()
        cookie_hdr = self.headers.get("Cookie")
        if cookie_hdr:
            c = SimpleCookie()
            try:
                c.load(cookie_hdr)
                if "aether_session" in c:
                    return c["aether_session"].value.strip()
            except Exception:
                pass
        return ""

    def _is_authorized(self, query: dict[str, list[str]]) -> bool:
        candidate = self._extract_auth_token(query)
        return bool(candidate) and hmac.compare_digest(candidate, self.server.token)

    def _parsed_url(self) -> tuple[str, dict[str, list[str]]]:
        parsed = urllib.parse.urlsplit(self.path)
        return parsed.path, urllib.parse.parse_qs(parsed.query)

    # ------------------------------------------------------------------
    # HTTP verbs
    # ------------------------------------------------------------------

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_HEAD(self) -> None:
        self._dispatch("HEAD")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_PUT(self) -> None:
        self._dispatch("PUT")

    def do_PATCH(self) -> None:
        self._dispatch("PATCH")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")

    def _dispatch(self, method: str) -> None:
        self._body_consumed = False
        path, query = self._parsed_url()
        try:
            if not path.startswith("/api/"):
                if method in ("GET", "HEAD"):
                    self._handle_static(path, query)
                else:
                    self._send_error_json(405, "Method not allowed")
                return

            if not self._is_authorized(query):
                self._send_error_json(401, "未授權存取：缺少或無效的 Session Token。")
                return

            self._handle_api(method, path, query)
        except ValueError as e:
            self._send_error_json(400, str(e))
        except FileNotFoundError as e:
            self._send_error_json(404, str(e))
        except KeyError as e:
            self._send_error_json(404, str(e))
        except Exception as e:
            self._send_error_json(500, f"伺服器內部錯誤：{e}")
        finally:
            if not getattr(self, "_body_consumed", False) and not self.close_connection:
                try:
                    length = int(self.headers.get("Content-Length") or "0")
                except ValueError:
                    length = 0
                if length > 0:
                    if length <= 1024 * 1024:
                        try:
                            self.rfile.read(length)
                        except Exception:
                            self.close_connection = True
                    else:
                        self.close_connection = True

    # ------------------------------------------------------------------
    # Static frontend serving
    # ------------------------------------------------------------------

    def _handle_static(self, path: str, query: dict[str, list[str]]) -> None:
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        target = (self.server.frontend_dir / rel).resolve()
        if not str(target).startswith(str(self.server.frontend_dir)) or not target.is_file():
            self._send_bytes(404, b"Not Found", "text/plain; charset=utf-8")
            return

        mime, _ = mimetypes.guess_type(str(target))
        if target.suffix == ".js":
            mime = "application/javascript; charset=utf-8"
        elif target.suffix == ".css":
            mime = "text/css; charset=utf-8"
        elif target.suffix == ".html":
            mime = "text/html; charset=utf-8"
        elif target.suffix == ".svg":
            mime = "image/svg+xml"

        extra: dict[str, str] = {"Cache-Control": "no-cache"}
        if rel == "index.html":
            q_token = (query.get("token") or [""])[0]
            if q_token and hmac.compare_digest(q_token, self.server.token):
                extra["Set-Cookie"] = f"aether_session={self.server.token}; HttpOnly; SameSite=Strict; Path=/"

        self._send_bytes(200, target.read_bytes(), mime or "application/octet-stream", extra)

    # ------------------------------------------------------------------
    # REST API routing
    # ------------------------------------------------------------------

    def _handle_api(self, method: str, path: str, query: dict[str, list[str]]) -> None:
        db = self.server.db
        lib = self.server.library
        parts = [p for p in path.split("/") if p]
        # parts starts with ['api', ...]

        # Health
        if path == "/api/health" and method == "GET":
            self._send_json(200, {"ok": True})
            return

        # Books collection
        if path == "/api/books" and method == "GET":
            books = db.list_books(
                q=(query.get("q") or [""])[0],
                fmt=(query.get("format") or [""])[0],
                status=(query.get("status") or [""])[0],
                collection_id=(query.get("collection_id") or [""])[0],
                sort=(query.get("sort") or ["recent"])[0],
            )
            self._send_json(200, {"books": books})
            return

        # Library import & upload
        if path == "/api/library/upload" and method == "POST":
            ctype = self.headers.get("Content-Type", "")
            col_id = (query.get("collection_id") or [None])[0]
            body = self._read_body()
            uploaded_items: list[tuple[str, bytes]] = []
            if "multipart/form-data" in ctype.lower():
                uploaded_items = _parse_multipart_files(ctype, body)
            else:
                raw_name = self.headers.get("X-Filename") or "book.epub"
                fname = Path(urllib.parse.unquote(raw_name)).name
                if body:
                    uploaded_items = [(fname, body)]

            if not uploaded_items:
                self._send_error_json(400, "未收到任何檔案內容。")
                return

            imported: list[dict[str, Any]] = []
            skipped: list[str] = []
            errors: list[dict[str, str]] = []
            for fname, blob in uploaded_items:
                suffix = Path(fname).suffix.lower() or ".bin"
                with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tf:
                    tf.write(blob)
                    tmp_path = Path(tf.name)
                try:
                    book, created = lib.ingest_file(tmp_path, collection_id=col_id, original_filename=fname)
                    if created:
                        imported.append(book)
                    else:
                        skipped.append(fname)
                except Exception as exc:
                    errors.append({"file": fname, "error": str(exc)})
                finally:
                    tmp_path.unlink(missing_ok=True)

            self._send_json(200, {"imported": imported, "skipped": skipped, "errors": errors})
            return

        if path == "/api/library/import-paths" and method == "POST":
            body = self._read_json()
            raw_paths = body.get("paths") or []
            col_id = body.get("collection_id")
            if not isinstance(raw_paths, list):
                self._send_error_json(400, "paths 必須為陣列。")
                return
            res = lib.import_paths(
                [str(p) for p in raw_paths],
                collection_id=col_id,
                copy_file=bool(body.get("copy_file", False)),
            )
            self._send_json(200, res)
            return

        if path == "/api/library/import-jobs" and method == "POST":
            body = self._read_json()
            raw_paths = body.get("paths") or []
            col_id = body.get("collection_id")
            if not isinstance(raw_paths, list):
                self._send_error_json(400, "paths 必須為陣列。")
                return
            job = lib.jobs.start_paths_job(
                [str(p) for p in raw_paths],
                collection_id=col_id,
                copy_file=bool(body.get("copy_file", False)),
            )
            self._send_json(202, {"job": job})
            return

        if len(parts) == 4 and parts[1] == "library" and parts[2] == "import-jobs" and method == "GET":
            job = lib.jobs.get_job(parts[3])
            if not job:
                self._send_error_json(404, "找不到匯入工作。")
                return
            self._send_json(200, {"job": job})
            return

        if (
            len(parts) == 5
            and parts[1] == "library"
            and parts[2] == "import-jobs"
            and parts[4] == "cancel"
            and method == "POST"
        ):
            job = lib.jobs.cancel_job(parts[3])
            if not job:
                self._send_error_json(404, "找不到匯入工作。")
                return
            self._send_json(200, {"job": job})
            return

        # Collections
        if path == "/api/collections":
            if method == "GET":
                self._send_json(200, {"collections": db.list_collections()})
                return
            if method == "POST":
                body = self._read_json()
                name = str(body.get("name") or "").strip()
                if not name:
                    self._send_error_json(400, "分類名稱不可空白。")
                    return
                col = db.create_collection(
                    name,
                    icon=str(body.get("icon") or "folder"),
                    color=str(body.get("color") or "#64D2FF"),
                )
                self._send_json(201, {"collection": col})
                return

        if len(parts) == 3 and parts[1] == "collections":
            cid = parts[2]
            if method == "PATCH":
                body = self._read_json()
                name = str(body.get("name") or "").strip()
                if not name:
                    self._send_error_json(400, "分類名稱不可空白。")
                    return
                updated = db.rename_collection(cid, name)
                if not updated:
                    self._send_error_json(404, "找不到書架分類。")
                    return
                self._send_json(200, {"collection": updated})
                return
            if method == "DELETE":
                ok = db.delete_collection(cid)
                self._send_json(200 if ok else 404, {"deleted": ok})
                return

        # Watch folders
        if path == "/api/watch-folders":
            if method == "GET":
                self._send_json(200, {"folders": db.list_watch_folders()})
                return
            if method == "POST":
                body = self._read_json()
                folder_path = str(body.get("path") or "").strip()
                if not folder_path or not Path(folder_path).expanduser().is_dir():
                    self._send_error_json(400, "請提供有效的資料夾路徑。")
                    return
                wf = db.add_watch_folder(folder_path)
                sync_res = lib.sync_watch_folders()
                self._send_json(201, {"folder": wf, "sync": sync_res})
                return

        if path == "/api/watch-folders/sync" and method == "POST":
            res = lib.sync_watch_folders()
            self._send_json(200, res)
            return

        if len(parts) == 3 and parts[1] == "watch-folders" and method == "DELETE":
            ok = db.delete_watch_folder(parts[2])
            self._send_json(200 if ok else 404, {"deleted": ok})
            return

        # Book-specific routes: /api/books/{id}...
        if len(parts) >= 3 and parts[1] == "books":
            book_id = parts[2]
            book = db.get_book(book_id)
            if not book:
                self._send_error_json(404, "找不到書籍。")
                return

            if len(parts) == 3:
                if method == "GET":
                    self._send_json(200, {"book": book})
                    return
                if method == "PATCH":
                    updates = self._read_json()
                    updated = db.update_book(book_id, updates)
                    self._send_json(200, {"book": updated})
                    return
                if method == "DELETE":
                    ok = lib.delete_book_and_files(book_id)
                    self._send_json(200, {"deleted": ok})
                    return

            sub = parts[3] if len(parts) >= 4 else ""

            if sub == "cover":
                if method == "GET":
                    resolved = lib.resolve_cover(book_id)
                    if not resolved:
                        self._send_error_json(404, "找不到封面。")
                        return
                    data, mime = resolved
                    self._send_bytes(200, data, mime, {"Cache-Control": "public, max-age=3600"})
                    return
                if method == "POST":
                    ctype = self.headers.get("Content-Type", "")
                    body = self._read_body(20 * 1024 * 1024)
                    files = _parse_multipart_files(ctype, body) if "multipart/form-data" in ctype.lower() else []
                    if files:
                        fname, blob = files[0]
                    else:
                        fname = urllib.parse.unquote(self.headers.get("X-Filename") or "cover.png")
                        blob = body
                    if not blob:
                        self._send_error_json(400, "封面圖片內容為空。")
                        return
                    updated = lib.save_custom_cover(book_id, blob, fname)
                    self._send_json(200, {"book": updated})
                    return

            if sub == "toc" and method == "GET":
                mode = (query.get("convert") or ["off"])[0]
                toc = _convert_toc_tree(db.get_toc(book_id), mode)
                chapters = db.get_chapters_summary(book_id)
                if mode in VALID_MODES and mode != "off":
                    for ch in chapters:
                        ch["title"] = convert_text(ch["title"], mode)
                self._send_json(200, {"toc": toc, "chapters": chapters})
                return

            if sub == "chapter" and len(parts) == 5 and method == "GET":
                ch_idx = int(parts[4])
                ch = db.get_chapter(book_id, ch_idx)
                if not ch:
                    self._send_error_json(404, "找不到章節。")
                    return
                mode = (query.get("convert") or ["off"])[0]
                html_content = convert_html(ch["html_content"], mode)
                title = convert_text(ch["title"], mode)
                footnotes = {k: convert_text(v, mode) for k, v in (ch.get("footnotes") or {}).items()}
                self._send_json(
                    200,
                    {
                        "chapter_index": ch_idx,
                        "chapter_count": book["chapter_count"],
                        "title": title,
                        "href": ch["href"],
                        "html_content": html_content,
                        "footnotes": footnotes,
                        "word_count": ch["word_count"],
                        "has_prev": ch_idx > 0,
                        "has_next": ch_idx + 1 < book["chapter_count"],
                    },
                )
                return

            if sub == "all-chapters" and len(parts) == 4 and method == "GET":
                mode = (query.get("convert") or ["off"])[0]
                do_conv = mode in VALID_MODES and mode != "off"
                raw_chapters = db.get_all_chapters(book_id)
                chapters_out = []
                for ch in raw_chapters:
                    html_c = convert_html(ch["html_content"], mode) if do_conv else ch["html_content"]
                    title_c = convert_text(ch["title"], mode) if do_conv else ch["title"]
                    fns_c = (
                        {k: convert_text(v, mode) for k, v in (ch.get("footnotes") or {}).items()}
                        if do_conv
                        else (ch.get("footnotes") or {})
                    )
                    chapters_out.append(
                        {
                            "chapter_index": ch["chapter_index"],
                            "title": title_c,
                            "href": ch["href"],
                            "html_content": html_c,
                            "footnotes": fns_c,
                            "word_count": ch["word_count"],
                        }
                    )
                self._send_json(200, {"chapters": chapters_out, "chapter_count": len(chapters_out)})
                return

            if sub == "asset" and len(parts) >= 5 and method in ("GET", "HEAD"):
                relpath = "/".join(parts[4:])
                resolved = lib.resolve_asset(book_id, relpath)
                if not resolved:
                    if not Path(book["file_path"]).is_file():
                        self._send_error_json(404, "找不到原始檔案（可能已被移動或刪除）。")
                    else:
                        self._send_error_json(404, "找不到資源。")
                    return
                data, mime = resolved
                self._send_bytes(200, data, mime, {"Cache-Control": "public, max-age=86400"})
                return

            if sub == "comic" and len(parts) == 5 and parts[4] == "pages" and method == "GET":
                ch = db.get_chapter(book_id, 0)
                manifest = json.loads(ch["html_content"]) if ch else {"pages": []}
                pages = manifest.get("pages") or []
                urls = [
                    f"/api/books/{book_id}/asset/{urllib.parse.quote(p, safe='/')}"
                    for p in pages
                ]
                self._send_json(200, {"pages": urls, "page_count": len(urls)})
                return

            if sub == "pdf" and len(parts) >= 6 and method in ("GET", "HEAD"):
                action = parts[4]
                page_num = max(1, min(book["chapter_count"], int(parts[5])))
                if action == "page":
                    scale_raw = float((query.get("scale") or ["2.0"])[0])
                    scale = max(0.5, min(3.5, round(scale_raw, 2)))
                    cache_png = self.server.paths.cache_dir / book_id / f"pdf_p{page_num}_s{scale:.2f}.png"
                    if not cache_png.is_file():
                        pdf_file = Path(book["file_path"])
                        if not pdf_file.is_file():
                            self._send_error_json(404, "找不到原始檔案（可能已被移動或刪除）。")
                            return
                        render_pdf_page_png(pdf_file, page_num, cache_png, scale=scale)
                    self._send_bytes(200, cache_png.read_bytes(), "image/png", {"Cache-Control": "public, max-age=86400"})
                    return
                if action == "text" and method == "GET":
                    ch = db.get_chapter(book_id, page_num - 1)
                    txt = ch["plain_text"] if ch else ""
                    if not txt:
                        pdf_file = Path(book["file_path"])
                        if not pdf_file.is_file():
                            self._send_error_json(404, "找不到原始檔案（可能已被移動或刪除）。")
                            return
                        txt = extract_pdf_page_text(pdf_file, page_num)
                    self._send_json(200, {"page": page_num, "text": txt})
                    return

            if sub == "progress" and method == "PUT":
                body = self._read_json()
                updated = db.update_progress(
                    book_id,
                    chapter=int(body.get("chapter", book["progress_chapter"])),
                    offset=float(body.get("offset", book["progress_offset"])),
                    percent=float(body.get("percent", book["progress_percent"])),
                    page=int(body.get("page", book["progress_page"])),
                )
                self._send_json(200, {"book": updated})
                return

            if sub == "xray" and method == "GET":
                xray = analyze_book_xray(db, book_id)
                self._send_json(200, xray)
                return

            if sub == "highlights":
                if method == "GET":
                    ch_param = query.get("chapter")
                    ch_idx = int(ch_param[0]) if ch_param else None
                    self._send_json(200, {"highlights": db.list_highlights(book_id, ch_idx)})
                    return
                if method == "POST":
                    body = self._read_json()
                    exact = str(body.get("exact_text") or "").strip()
                    if not exact:
                        self._send_error_json(400, "劃線文字不可為空。")
                        return
                    hl = db.create_highlight(
                        {
                            "book_id": book_id,
                            "chapter_index": int(body.get("chapter_index", 0)),
                            "exact_text": exact,
                            "prefix": str(body.get("prefix") or ""),
                            "suffix": str(body.get("suffix") or ""),
                            "color": str(body.get("color") or "cyan"),
                            "note": str(body.get("note") or ""),
                        }
                    )
                    self._send_json(201, {"highlight": hl})
                    return

            if sub == "bookmarks":
                if method == "GET":
                    self._send_json(200, {"bookmarks": db.list_bookmarks(book_id)})
                    return
                if method == "POST":
                    body = self._read_json()
                    bm = db.create_bookmark(
                        {
                            "book_id": book_id,
                            "chapter_index": int(body.get("chapter_index", 0)),
                            "offset_ratio": float(body.get("offset_ratio", 0.0)),
                            "page_num": int(body.get("page_num", 1)),
                            "label": str(body.get("label") or ""),
                            "excerpt": str(body.get("excerpt") or ""),
                        }
                    )
                    self._send_json(201, {"bookmark": bm})
                    return

            if sub == "export" and method == "GET":
                fmt = (query.get("format") or ["markdown"])[0]
                content, mime, ext = export_annotations(db, book_id, fmt)
                safe_fn = urllib.parse.quote(f"{book['title']}_notes.{ext}")
                self._send_bytes(
                    200,
                    content.encode("utf-8"),
                    mime,
                    {"Content-Disposition": f"attachment; filename*=UTF-8''{safe_fn}"},
                )
                return

        # Highlight & Bookmark item routes
        if len(parts) == 3 and parts[1] == "highlights":
            hl_id = parts[2]
            if method == "PATCH":
                hl = db.update_highlight(hl_id, self._read_json())
                if not hl:
                    self._send_error_json(404, "找不到劃線。")
                    return
                self._send_json(200, {"highlight": hl})
                return
            if method == "DELETE":
                ok = db.delete_highlight(hl_id)
                self._send_json(200 if ok else 404, {"deleted": ok})
                return

        if len(parts) == 3 and parts[1] == "bookmarks" and method == "DELETE":
            ok = db.delete_bookmark(parts[2])
            self._send_json(200 if ok else 404, {"deleted": ok})
            return

        # Full-text search
        if path == "/api/search" and method == "GET":
            q = (query.get("q") or [""])[0]
            bid = (query.get("book_id") or [""])[0]
            results = db.search_text(q, book_id=bid)
            self._send_json(200, {"query": q, "results": results})
            return

        # Telemetry
        if path == "/api/telemetry/session" and method == "POST":
            body = self._read_json()
            book_id = str(body.get("book_id") or "")
            if not book_id or not db.get_book(book_id):
                self._send_error_json(404, "找不到書籍。")
                return
            rec = db.record_reading_session(
                book_id,
                duration_sec=int(body.get("duration_sec", 0)),
                words_read=int(body.get("words_read", 0)),
                pages_turned=int(body.get("pages_turned", 0)),
            )
            self._send_json(201, {"session": rec})
            return

        if path == "/api/telemetry/summary" and method == "GET":
            self._send_json(200, db.get_telemetry_summary())
            return

        if path == "/api/telemetry/reset" and method == "POST":
            cleared = db.reset_telemetry()
            self._send_json(200, {"reset": True, "cleared": cleared, "summary": db.get_telemetry_summary()})
            return

        # Custom fonts
        if path == "/api/fonts":
            if method == "GET":
                fonts = []
                for fp in sorted(self.server.paths.fonts_dir.iterdir()):
                    if fp.is_file() and fp.suffix.lower() in FONT_EXTENSIONS:
                        fonts.append(
                            {
                                "name": fp.stem,
                                "filename": fp.name,
                                "url": f"/api/fonts/file/{urllib.parse.quote(fp.name)}",
                            }
                        )
                self._send_json(200, {"fonts": fonts})
                return
            if method == "POST":
                ctype = self.headers.get("Content-Type", "")
                body = self._read_body(40 * 1024 * 1024)
                files = _parse_multipart_files(ctype, body) if "multipart/form-data" in ctype.lower() else []
                if not files and body:
                    fname = Path(urllib.parse.unquote(self.headers.get("X-Filename") or "font.ttf")).name
                    files = [(fname, body)]
                saved = []
                for fname, blob in files:
                    ext = Path(fname).suffix.lower()
                    if ext not in FONT_EXTENSIONS:
                        continue
                    clean_name = Path(fname).name
                    dest = self.server.paths.fonts_dir / clean_name
                    dest.write_bytes(blob)
                    saved.append(
                        {
                            "name": dest.stem,
                            "filename": dest.name,
                            "url": f"/api/fonts/file/{urllib.parse.quote(dest.name)}",
                        }
                    )
                self._send_json(201, {"fonts": saved})
                return

        if len(parts) == 4 and parts[1] == "fonts" and parts[2] == "file" and method in ("GET", "HEAD"):
            fname = urllib.parse.unquote(parts[3])
            target = (self.server.paths.fonts_dir / Path(fname).name).resolve()
            if not str(target).startswith(str(self.server.paths.fonts_dir.resolve())) or not target.is_file():
                self._send_error_json(404, "找不到字型檔。")
                return
            mime, _ = mimetypes.guess_type(str(target))
            self._send_bytes(200, target.read_bytes(), mime or "font/ttf", {"Cache-Control": "public, max-age=86400"})
            return

        # Settings
        if path == "/api/settings":
            if method == "GET":
                self._send_json(200, {"settings": _mask_settings(db.get_settings())})
                return
            if method == "PUT":
                updated = db.update_settings(self._read_json())
                self._send_json(200, {"settings": _mask_settings(updated)})
                return

        if path == "/api/settings/reset" and method == "POST":
            reset = db.reset_settings()
            self._send_json(200, {"settings": _mask_settings(reset)})
            return

        # AI Copilot
        if path == "/api/ai/ask" and method == "POST":
            body = self._read_json()
            settings = db.get_settings()
            try:
                res = run_copilot(
                    settings["ai"],
                    action=str(body.get("action") or "explain"),
                    selected_text=str(body.get("selected_text") or ""),
                    question=str(body.get("question") or ""),
                    book_title=str(body.get("book_title") or ""),
                    chapter_title=str(body.get("chapter_title") or ""),
                )
                self._send_json(200, res)
            except CopilotError as exc:
                self._send_error_json(400, str(exc))
            return

        if path == "/api/ai/test" and method == "POST":
            body = self._read_json()
            settings = db.get_settings()
            cfg = dict(settings["ai"])
            if body:
                for k, v in body.items():
                    if k == "api_key" and isinstance(v, str) and v.startswith("••••"):
                        continue
                    cfg[k] = v
            try:
                res = test_copilot_connection(cfg)
                self._send_json(200, res)
            except CopilotError as exc:
                self._send_error_json(400, str(exc))
            return

        self._send_error_json(404, f"找不到 API 端點：{path}")


def create_server(
    host: str = "127.0.0.1",
    port: int = 0,
    *,
    data_dir: Path | None = None,
    token: str | None = None,
    seed_welcome: bool = True,
) -> AetherHTTPServer:
    """Instantiate AetherHTTPServer with storage and library services."""
    paths = RuntimePaths(data_dir).ensure()
    db = Database(paths.db_path)
    library = LibraryService(db, paths)
    if seed_welcome:
        library.ensure_welcome_book()
    auth_token = token or secrets.token_hex(24)
    return AetherHTTPServer((host, port), db=db, library=library, paths=paths, token=auth_token)


def _detect_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def main() -> None:
    parser = argparse.ArgumentParser(description="Aether Reader local server")
    parser.add_argument("--port", type=int, default=0, help="Port to bind (0 for ephemeral)")
    parser.add_argument("--token", type=str, default="", help="Session auth token")
    parser.add_argument("--lan", action="store_true", help="Bind to 0.0.0.0 for LAN/iPad reading")
    parser.add_argument("--data-dir", type=str, default="", help="Custom data directory")
    args = parser.parse_args()

    host = "0.0.0.0" if args.lan else "127.0.0.1"
    data_dir = Path(args.data_dir) if args.data_dir else None
    token = args.token.strip() or secrets.token_hex(24)
    srv = create_server(host=host, port=args.port, data_dir=data_dir, token=token, seed_welcome=True)
    actual_port = srv.server_address[1]

    print(f"READY {actual_port}", flush=True)
    if args.lan:
        lan_ip = _detect_lan_ip()
        print(f"LOCAL_URL http://127.0.0.1:{actual_port}/?token={token}", flush=True)
        print(f"LAN_URL http://{lan_ip}:{actual_port}/?token={token}", flush=True)
    else:
        print(f"URL http://127.0.0.1:{actual_port}/?token={token}", flush=True)

    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.shutdown()
        srv.server_close()
        srv.db.close()


if __name__ == "__main__":
    main()
