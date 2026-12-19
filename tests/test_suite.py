"""End-to-end automated verification suite for Aether Reader."""

from __future__ import annotations

import http.client
import json
import re
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from unittest import TestCase, mock

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.config import FRONTEND_DIR, RuntimePaths
from backend.parsers.md_parser import markdown_to_html
from backend.parsers.sanitize import sanitize_html
from backend.server import create_server
from backend.services.converter import convert_html, convert_text
from backend.services.exporter import export_annotations
from backend.services.library_service import LibraryService
from backend.services.xray import analyze_book_xray
from backend.storage.db import Database
from tests.generate_fixtures import (
    create_sample_cbz,
    create_sample_docx,
    create_sample_epub,
    create_sample_html_and_fb2,
    create_sample_md,
    create_sample_mobi,
    create_sample_pdf,
    create_sample_txt_files,
)


class AetherTestSuite(TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self.tmp.name)
        self.fixtures_dir = self.tmp_path / "fixtures"
        self.fixtures_dir.mkdir()
        self.data_dir = self.tmp_path / "data"
        self.paths = RuntimePaths(self.data_dir).ensure()
        self.db = Database(self.paths.db_path)
        self.lib = LibraryService(self.db, self.paths)

    def tearDown(self) -> None:
        self.db.close()
        self.tmp.cleanup()

    def test_01_cjk_converter_preserves_html(self) -> None:
        s2twp = convert_text("简体中文软件内存硬盘服务器优化", "s2twp")
        self.assertIn("繁體", convert_text("繁体", "s2t"))
        self.assertEqual(s2twp, "簡體中文軟體記憶體硬碟伺服器最佳化")

        t2s = convert_text("繁體中文電子書閱讀器", "t2s")
        self.assertEqual(t2s, "繁体中文电子书阅读器")

        html_in = '<p class="软件">软件优化&nbsp;<code>内存在code不变</code></p>'
        html_out = convert_html(html_in, "s2twp")
        self.assertIn('class="软件"', html_out)
        self.assertIn("軟體最佳化&nbsp;", html_out)
        self.assertIn("<code>内存在code不变</code>", html_out)

    def test_02_all_format_parsers_and_fts_search(self) -> None:
        epub_p = create_sample_epub(self.fixtures_dir)
        utf8_p, big5_p = create_sample_txt_files(self.fixtures_dir)
        md_p = create_sample_md(self.fixtures_dir)
        cbz_p = create_sample_cbz(self.fixtures_dir)
        docx_p = create_sample_docx(self.fixtures_dir)
        html_p, fb2_p = create_sample_html_and_fb2(self.fixtures_dir)
        mobi_p = create_sample_mobi(self.fixtures_dir)
        pdf_p = create_sample_pdf(self.fixtures_dir)

        b_epub, created = self.lib.ingest_file(epub_p)
        self.assertTrue(created)
        self.assertEqual(b_epub["title"], "星際光學手冊")
        self.assertTrue(b_epub["default_vertical"])
        self.assertTrue(b_epub["default_rtl"])
        self.assertEqual(b_epub["chapter_count"], 2)

        # Deduplication check
        b_epub_dup, created2 = self.lib.ingest_file(epub_p)
        self.assertFalse(created2)
        self.assertEqual(b_epub_dup["id"], b_epub["id"])

        # EPUB footnote + script stripping + asset resolution
        ch0 = self.db.get_chapter(b_epub["id"], 0)
        self.assertIsNotNone(ch0)
        self.assertNotIn("<script>", ch0["html_content"])
        self.assertIn('data-aether-footnote="1"', ch0["html_content"])
        self.assertIn("碳化矽主動光學主鏡", ch0["footnotes"].get("fn1", ""))
        asset = self.lib.resolve_asset(b_epub["id"], "OEBPS/images/cover.png")
        self.assertIsNotNone(asset)
        self.assertTrue(asset[0].startswith(b"\x89PNG"))

        # TXT UTF-8 + Big5
        b_txt, _ = self.lib.ingest_file(utf8_p)
        self.assertEqual(b_txt["chapter_count"], 3)
        b_big5, _ = self.lib.ingest_file(big5_p)
        self.assertEqual(b_big5["chapter_count"], 2)
        self.assertIn("台北雨夜", self.db.get_chapter(b_big5["id"], 0)["plain_text"])
        self.assertIn("終於恢復正常", self.db.get_chapter(b_big5["id"], 1)["plain_text"])

        # Markdown
        b_md, _ = self.lib.ingest_file(md_p)
        self.assertEqual(b_md["title"], "Markdown 排版測試集")
        ch_md = self.db.get_chapter(b_md["id"], 0)
        self.assertIn("<table>", ch_md["html_content"])
        self.assertIn("callout-tip", ch_md["html_content"])
        self.assertIn("Markdown 腳註說明", ch_md["footnotes"].get("fn-note1", ""))

        # CBZ natural sort
        b_cbz, _ = self.lib.ingest_file(cbz_p)
        manifest = json.loads(self.db.get_chapter(b_cbz["id"], 0)["html_content"])
        self.assertEqual(manifest["pages"], ["page_1.png", "page_2.png", "page_10.png", "page_20.png"])

        # DOCX
        b_docx, _ = self.lib.ingest_file(docx_p)
        self.assertEqual(b_docx["title"], "DOCX 光學規格書")
        ch_docx = self.db.get_chapter(b_docx["id"], 0)
        self.assertIn("<table>", ch_docx["html_content"])
        docx_img = self.lib.resolve_asset(b_docx["id"], "media/img1.png")
        self.assertIsNotNone(docx_img)

        # HTML + FB2
        b_html, _ = self.lib.ingest_file(html_p)
        self.assertEqual(b_html["chapter_count"], 2)
        self.assertNotIn("evil()", self.db.get_chapter(b_html["id"], 0)["html_content"])

        b_fb2, _ = self.lib.ingest_file(fb2_p)
        self.assertEqual(b_fb2["title"], "星辰日誌")
        self.assertIsNotNone(self.lib.resolve_asset(b_fb2["id"], "cover.png"))

        # MOBI
        b_mobi, _ = self.lib.ingest_file(mobi_p)
        self.assertEqual(b_mobi["title"], "MOBI 測試專書")
        self.assertEqual(b_mobi["author"], "張測試")
        self.assertEqual(b_mobi["chapter_count"], 2)
        self.assertIn("繁體中文 MOBI", self.db.get_chapter(b_mobi["id"], 0)["plain_text"])
        self.assertIsNotNone(self.lib.resolve_asset(b_mobi["id"], "img_1.png"))

        # PDF via native aether-pdf
        b_pdf, _ = self.lib.ingest_file(pdf_p)
        self.assertEqual(b_pdf["format"], "pdf")
        self.assertEqual(b_pdf["chapter_count"], 2)
        self.assertIn("Page One", self.db.get_chapter(b_pdf["id"], 0)["plain_text"])
        cover_res = self.lib.resolve_cover(b_pdf["id"])
        self.assertIsNotNone(cover_res)
        self.assertTrue(cover_res[0].startswith((b"\xff\xd8\xff", b"\x89PNG")))

        # FTS5 trigram search (3+ CJK chars, 2 CJK chars fallback, English)
        hits_3 = self.db.search_text("光年號")
        self.assertTrue(any(h["book_id"] == b_epub["id"] for h in hits_3))
        hits_2 = self.db.search_text("陳墨")
        self.assertTrue(any(h["book_id"] == b_epub["id"] for h in hits_2))
        hits_en = self.db.search_text("Telemetry")
        self.assertTrue(any(h["book_id"] == b_epub["id"] for h in hits_en))

        # X-Ray analysis
        xray = analyze_book_xray(self.db, b_epub["id"])
        terms = [e["term"] for e in xray["entities"]]
        self.assertTrue(any("光年號" in t or "陳墨" in t for t in terms))

        # Highlights, bookmarks, Obsidian export, telemetry
        self.db.create_highlight({
            "book_id": b_epub["id"],
            "chapter_index": 0,
            "exact_text": "星艦「光年號」在軌道上緩緩展開主鏡",
            "color": "cyan",
            "note": "非常棒的開場",
        })
        self.db.create_bookmark({
            "book_id": b_epub["id"],
            "chapter_index": 1,
            "offset_ratio": 0.4,
            "label": "望遠鏡段落",
        })
        md_out, mime, ext = export_annotations(self.db, b_epub["id"], "markdown")
        self.assertEqual(ext, "md")
        self.assertIn("星際光學手冊", md_out)
        self.assertIn("非常棒的開場", md_out)
        self.assertIn("望遠鏡段落", md_out)

        self.db.record_reading_session(b_epub["id"], duration_sec=120, words_read=600, pages_turned=4)
        tel = self.db.get_telemetry_summary()
        self.assertEqual(tel["total_minutes"], 2.0)
        self.assertEqual(tel["speed_cpm"], 300)

        # Zero-copy local import_paths & safe deletion (original file must stay untouched!)
        zero_copy_dir = self.tmp_path / "local_books"
        zero_copy_dir.mkdir()
        local_txt = zero_copy_dir / "reference_only.txt"
        local_txt.write_text("第1章 原地連結測試\n\n不會被複製到 data/books。", encoding="utf-8")
        zc_res = self.lib.import_paths([str(zero_copy_dir)], copy_file=False)
        self.assertEqual(len(zc_res["imported"]), 1)
        zc_book = zc_res["imported"][0]
        self.assertEqual(Path(zc_book["file_path"]).resolve(), local_txt.resolve())
        self.assertEqual(list(self.paths.books_dir.glob(f"{zc_book['id']}*")), [])
        self.assertTrue(self.lib.delete_book_and_files(zc_book["id"]))
        self.assertTrue(local_txt.is_file())

    def test_03_http_server_auth_api_and_static_assets(self) -> None:
        token = "test-secret-token-123"
        srv = create_server("127.0.0.1", 0, data_dir=self.data_dir, token=token, seed_welcome=True)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        base = f"http://127.0.0.1:{port}"

        try:
            # 1. Unauthorized API call must fail 401
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(f"{base}/api/books")
            self.assertEqual(ctx.exception.code, 401)
            ctx.exception.close()

            # 2. Fetch index.html with token -> receives 200 and Set-Cookie
            with urllib.request.urlopen(f"{base}/?token={token}") as resp:
                self.assertEqual(resp.status, 200)
                cookie = resp.headers.get("Set-Cookie", "")
                self.assertIn(f"aether_session={token}", cookie)
                index_html = resp.read().decode("utf-8")

            # 3. Verify every CSS/JS/icon asset referenced by index.html AND all frontend/js/*.js load 200
            refs = re.findall(r'(?:href|src)="(/[^"]+)"', index_html)
            self.assertGreaterEqual(len(refs), 5)
            for ref in refs:
                with urllib.request.urlopen(f"{base}{ref}") as r:
                    self.assertEqual(r.status, 200, f"Static asset failed: {ref}")

            js_files = sorted((FRONTEND_DIR / "js").glob("*.js"))
            self.assertEqual(len(js_files), 14)
            for js_f in js_files:
                with urllib.request.urlopen(f"{base}/js/{js_f.name}") as r:
                    self.assertEqual(r.status, 200, f"JS module failed: {js_f.name}")
                    self.assertIn("javascript", r.headers.get("Content-Type", ""))

            # 4. Verify cookie-only auth works (as used by <img> / browser fetch) and welcome book exists
            cookie_req = urllib.request.Request(
                f"{base}/api/books",
                headers={"Cookie": f"aether_session={token}"},
            )
            books = json.loads(urllib.request.urlopen(cookie_req).read().decode("utf-8"))["books"]
            self.assertEqual(len(books), 1)
            bid = books[0]["id"]

            cover_req = urllib.request.Request(
                f"{base}/api/books/{bid}/cover",
                headers={"Cookie": f"aether_session={token}"},
            )
            with urllib.request.urlopen(cover_req) as cov_r:
                self.assertEqual(cov_r.status, 200)
                self.assertGreater(len(cov_r.read()), 50)

            req_ch = urllib.request.Request(
                f"{base}/api/books/{bid}/chapter/0?convert=t2s",
                headers={"X-Aether-Token": token},
            )
            ch_res = json.loads(urllib.request.urlopen(req_ch).read().decode("utf-8"))
            self.assertIn("欢迎来到", ch_res["html_content"])

            # 5. Upload PDF and verify Retina page rendering endpoint
            pdf_p = create_sample_pdf(self.fixtures_dir)
            up_req = urllib.request.Request(
                f"{base}/api/library/upload",
                data=pdf_p.read_bytes(),
                headers={
                    "X-Aether-Token": token,
                    "X-Filename": "sample_guide.pdf",
                    "Content-Type": "application/octet-stream",
                },
                method="POST",
            )
            up_res = json.loads(urllib.request.urlopen(up_req).read().decode("utf-8"))
            self.assertEqual(len(up_res["imported"]), 1)
            pdf_id = up_res["imported"][0]["id"]

            png_req = urllib.request.Request(
                f"{base}/api/books/{pdf_id}/pdf/page/1?scale=1.5",
                headers={"X-Aether-Token": token},
            )
            png_bytes = urllib.request.urlopen(png_req).read()
            self.assertTrue(png_bytes.startswith(b"\x89PNG"))

            # 6. Test AI settings mask & mocked AI Copilot request + reset_prefs + all-chapters + settings/reset
            put_req = urllib.request.Request(
                f"{base}/api/settings",
                data=json.dumps({"hud_top_opacity": 0.4, "ai": {"enabled": True, "provider": "openai", "api_key": "sk-test-9999"}}).encode("utf-8"),
                headers={"X-Aether-Token": token, "Content-Type": "application/json"},
                method="PUT",
            )
            set_res = json.loads(urllib.request.urlopen(put_req).read().decode("utf-8"))
            self.assertEqual(set_res["settings"]["ai"]["api_key"], "••••9999")
            self.assertAlmostEqual(set_res["settings"]["hud_top_opacity"], 0.4)

            all_ch_req = urllib.request.Request(
                f"{base}/api/books/{bid}/all-chapters?convert=t2s",
                headers={"X-Aether-Token": token},
            )
            all_ch_res = json.loads(urllib.request.urlopen(all_ch_req).read().decode("utf-8"))
            self.assertGreaterEqual(all_ch_res["chapter_count"], 1)

            patch_pref_req = urllib.request.Request(
                f"{base}/api/books/{bid}",
                data=json.dumps({"prefs": {"font_size": 26}}).encode("utf-8"),
                headers={"X-Aether-Token": token, "Content-Type": "application/json"},
                method="PATCH",
            )
            p_res = json.loads(urllib.request.urlopen(patch_pref_req).read().decode("utf-8"))
            self.assertEqual(p_res["book"]["prefs"]["font_size"], 26)

            reset_book_req = urllib.request.Request(
                f"{base}/api/books/{bid}",
                data=json.dumps({"reset_prefs": True}).encode("utf-8"),
                headers={"X-Aether-Token": token, "Content-Type": "application/json"},
                method="PATCH",
            )
            r_res = json.loads(urllib.request.urlopen(reset_book_req).read().decode("utf-8"))
            self.assertEqual(r_res["book"]["prefs"], {})

            with mock.patch("backend.services.ai_copilot._http_post_json") as m_post:
                m_post.return_value = {"choices": [{"message": {"content": "這是一段解析示範。"}}]}
                ai_req = urllib.request.Request(
                    f"{base}/api/ai/ask",
                    data=json.dumps({"action": "explain", "selected_text": "測試文本"}).encode("utf-8"),
                    headers={"X-Aether-Token": token, "Content-Type": "application/json"},
                    method="POST",
                )
                ai_res = json.loads(urllib.request.urlopen(ai_req).read().decode("utf-8"))
                self.assertEqual(ai_res["answer"], "這是一段解析示範。")

            reset_set_req = urllib.request.Request(
                f"{base}/api/settings/reset",
                data=b"{}",
                headers={"X-Aether-Token": token, "Content-Type": "application/json"},
                method="POST",
            )
            reset_set_res = json.loads(urllib.request.urlopen(reset_set_req).read().decode("utf-8"))
            self.assertAlmostEqual(reset_set_res["settings"]["hud_top_opacity"], 0.88)
            self.assertFalse(reset_set_res["settings"]["ai"]["enabled"])

            # 7. Test async import-jobs endpoint (valid + duplicate + invalid epub)
            job_dir = self.tmp_path / "batch_import"
            job_dir.mkdir()
            (job_dir / "valid.txt").write_text("第一章 批次匯入\n\n測試進度列與非同步任務。", encoding="utf-8")
            (job_dir / "dup.pdf").write_bytes(pdf_p.read_bytes())
            (job_dir / "corrupt.epub").write_bytes(b"not-a-valid-zip")

            job_req = urllib.request.Request(
                f"{base}/api/library/import-jobs",
                data=json.dumps({"paths": [str(job_dir)], "copy_file": False}).encode("utf-8"),
                headers={"X-Aether-Token": token, "Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(job_req) as jr:
                self.assertEqual(jr.status, 202)
                job_id = json.loads(jr.read().decode("utf-8"))["job"]["id"]

            final_job = None
            for _ in range(50):
                poll_req = urllib.request.Request(
                    f"{base}/api/library/import-jobs/{job_id}",
                    headers={"X-Aether-Token": token},
                )
                snap = json.loads(urllib.request.urlopen(poll_req).read().decode("utf-8"))["job"]
                if snap["status"] != "running":
                    final_job = snap
                    break
                time.sleep(0.05)

            self.assertIsNotNone(final_job)
            self.assertEqual(final_job["status"], "done")
            self.assertEqual(final_job["total"], 3)
            self.assertEqual(final_job["processed"], 3)
            self.assertEqual(final_job["imported_count"], 1)
            self.assertEqual(final_job["skipped_count"], 1)
            self.assertEqual(final_job["error_count"], 1)
            self.assertEqual(final_job["errors"][0]["file"], "corrupt.epub")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_04_native_bundle_integrity(self) -> None:
        app_bin = ROOT / "Aether.app" / "Contents" / "MacOS" / "Aether"
        stale_pdf_bin = ROOT / "Aether.app" / "Contents" / "MacOS" / "aether-pdf"
        pdf_bin = ROOT / "Aether.app" / "Contents" / "Resources" / "Helpers" / "aether-pdf"
        icns = ROOT / "Aether.app" / "Contents" / "Resources" / "Aether.icns"
        plist = ROOT / "Aether.app" / "Contents" / "Info.plist"
        self.assertTrue(app_bin.is_file())
        self.assertTrue(pdf_bin.is_file())
        self.assertFalse(stale_pdf_bin.exists())
        self.assertTrue(icns.is_file())
        proc = subprocess.run(["plutil", "-lint", str(plist)], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        otool = subprocess.run(["otool", "-L", str(pdf_bin)], capture_output=True, text=True, check=True)
        self.assertNotIn("AppKit.framework", otool.stdout)

    def test_05_sanitize_svg_and_fast_zero_hit_search(self) -> None:
        raw = (
            '<div><svg viewBox="0 0 850 1260" preserveAspectRatio="xMidYMid meet">'
            '<image href="../Images/cover.jpg" width="850" height="1260"/></svg>'
            '<a href="../Text/Ch2.xhtml#sec1">Next</a>'
            '<img src="../Images/illu.png" alt="illu"/></div>'
        )
        res = sanitize_html(
            raw,
            "b123",
            base_dir="OEBPS/Text",
            href_to_chapter={"oebps/text/ch2.xhtml": 4},
        )
        html_out = res["html_content"]
        self.assertIn('viewBox="0 0 850 1260"', html_out)
        self.assertIn('preserveAspectRatio="xMidYMid meet"', html_out)
        self.assertIn('href="/api/books/b123/asset/OEBPS/Images/cover.jpg"', html_out)
        self.assertIn('data-aether-chapter="4"', html_out)
        self.assertIn('data-aether-anchor="sec1"', html_out)
        self.assertNotIn('loading="lazy"', html_out)

        # Ensure zero-hit >=3 char FTS5 query returns [] immediately without throwing
        self.assertEqual(self.db.search_text("不存在的關鍵字XYZ"), [])

    def test_06_qa_regressions(self) -> None:
        # 1. MOBI / asset URL should not be double-prefixed
        san = sanitize_html('<img src="/api/books/b99/asset/img0.jpg" alt="cover"/>', "b99")
        self.assertIn('src="/api/books/b99/asset/img0.jpg"', san["html_content"])
        self.assertNotIn("/api/books/b99/asset//api/books", san["html_content"])

        # 2. Markdown tables wrapped in .md-table-wrap & preserve <br> tags
        md_html, _, _ = markdown_to_html("| ColA | ColB |\n| --- | --- |\n| line1<br>line2 | val |")
        self.assertIn('<div class="md-table-wrap"><table>', md_html)
        self.assertIn("<br>", md_html)
        self.assertNotIn("&lt;br&gt;", md_html)

        # 3. X-Ray excludes variant stopwords such as "什麽"
        txt_p = self.fixtures_dir / "xray_sw.txt"
        txt_p.write_text(
            "第1章\n\n什麽事情都有什麽原因，這麽說主角主角主角也在找那麽多線索。\n\n什麽時候主角主角還會再出現？",
            encoding="utf-8",
        )
        book_sw, _ = self.lib.ingest_file(txt_p, copy_file=False)
        xray = analyze_book_xray(self.db, book_sw["id"])
        terms = {e["term"] for e in xray["entities"]}
        self.assertNotIn("什麽", terms)
        self.assertNotIn("這麽", terms)
        self.assertNotIn("那麽", terms)

        # 4. HTTP/1.1 keep-alive safety after unread POST error + PATCH /api/collections/<id>
        token = "qa-regress-token"
        srv = create_server("127.0.0.1", 0, data_dir=self.data_dir, token=token, seed_welcome=False)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            conn.request(
                "POST",
                "/api/nonexistent",
                body=b'{"bad":1,"pad":"' + b"x" * 512 + b'"}',
                headers={"X-Aether-Token": token, "Content-Type": "application/json"},
            )
            r1 = conn.getresponse()
            r1.read()
            self.assertEqual(r1.status, 404)
            self.assertEqual((r1.getheader("Connection") or "").lower(), "close")

            conn.request(
                "POST",
                "/api/collections",
                body=json.dumps({"name": "Initial Col"}).encode("utf-8"),
                headers={"X-Aether-Token": token, "Content-Type": "application/json"},
            )
            r2 = conn.getresponse()
            body2 = json.loads(r2.read().decode("utf-8"))
            self.assertIn(r2.status, (200, 201))
            cid = body2["collection"]["id"]

            conn.request(
                "PATCH",
                f"/api/collections/{cid}",
                body=json.dumps({"name": "Renamed Col"}).encode("utf-8"),
                headers={"X-Aether-Token": token, "Content-Type": "application/json"},
            )
            r3 = conn.getresponse()
            body3 = json.loads(r3.read().decode("utf-8"))
            self.assertEqual(r3.status, 200)
            self.assertEqual(body3["collection"]["name"], "Renamed Col")

            conn.request("GET", "/api/collections", headers={"X-Aether-Token": token})
            r4 = conn.getresponse()
            cols = json.loads(r4.read().decode("utf-8"))["collections"]
            self.assertTrue(any(c["id"] == cid and c["name"] == "Renamed Col" for c in cols))

            # 5. Telemetry anti-skim filtering + POST /api/telemetry/reset
            self.db.record_reading_session(book_sw["id"], duration_sec=8, words_read=500, pages_turned=5)      # <15s ignored
            self.db.record_reading_session(book_sw["id"], duration_sec=30, words_read=35959, pages_turned=90) # test spike excluded from speed
            self.db.record_reading_session(book_sw["id"], duration_sec=60, words_read=0, pages_turned=12)     # 0-word media excluded from speed
            self.db.record_reading_session(book_sw["id"], duration_sec=120, words_read=600, pages_turned=4)   # valid 300 cpm
            conn.request("GET", "/api/telemetry/summary", headers={"X-Aether-Token": token})
            r5 = conn.getresponse()
            summary = json.loads(r5.read().decode("utf-8"))
            self.assertEqual(summary["speed_cpm"], 300)
            self.assertEqual(summary["total_minutes"], 3.5)
            self.assertEqual(summary["streak_days"], 1)

            conn.request(
                "POST",
                "/api/telemetry/reset",
                body=b"{}",
                headers={"X-Aether-Token": token, "Content-Type": "application/json"},
            )
            r6 = conn.getresponse()
            reset_res = json.loads(r6.read().decode("utf-8"))
            self.assertEqual(r6.status, 200)
            self.assertTrue(reset_res["reset"])
            self.assertEqual(reset_res["summary"]["total_minutes"], 0.0)
            self.assertEqual(reset_res["summary"]["speed_cpm"], 0)

            # Immediately reuse same HTTP/1.1 keep-alive connection for POST /api/settings/reset
            conn.request(
                "POST",
                "/api/settings/reset",
                body=b"{}",
                headers={"X-Aether-Token": token, "Content-Type": "application/json"},
            )
            r7 = conn.getresponse()
            settings_res = json.loads(r7.read().decode("utf-8"))
            self.assertEqual(r7.status, 200)
            self.assertIsInstance(settings_res, dict)

            # 6. Markdown Mermaid fence preservation (including trailing attributes & <br/>)
            md_fc_html, _, _ = markdown_to_html(
                '```mermaid title="demo"\nflowchart LR\n  A["一年級<br/>D班"] --> B["二年級"]\n```'
            )
            self.assertIn('<code class="language-mermaid">', md_fc_html)
            self.assertIn("flowchart LR", md_fc_html)
            self.assertIn("&lt;br/&gt;", md_fc_html)

            # 7. Procedural SVG cover wraps long title inside clipPath
            long_p = self.fixtures_dir / "這是一本標題非常非常長而且包含英文字母LongBookTitle的測試書籍.txt"
            long_p.write_text("第1章\n\n長期測試內容。", encoding="utf-8")
            book_long, _ = self.lib.ingest_file(long_p, copy_file=False)
            cov = self.lib.resolve_cover(book_long["id"])
            self.assertIsNotNone(cov)
            svg_text = cov[0].decode("utf-8")
            self.assertIn('<clipPath id="titleClip">', svg_text)
            self.assertGreaterEqual(svg_text.count("<text "), 2)

            # 8. X-Ray table cell boundary spacing & CJK n-gram fragment pruning
            tbl_res = sanitize_html(
                "<table><tr><td><a href='#c1'>4月1日</a></td><td>無人島生存測驗</td></tr></table>",
                "b_xray_tbl",
            )
            self.assertIn("4月1日 無人島生存測驗", tbl_res["plain_text"])
            self.assertNotIn("4月1日無人島", tbl_res["plain_text"])

            frag_p = self.fixtures_dir / "xray_frag.txt"
            frag_p.write_text(
                "第1章\n\n"
                + ("第一次無人島生存考驗，\n" * 6)
                + ("第二次無人島生存考驗。\n" * 5)
                + ("學園無人島生存規則。\n" * 4)
                + "綾小路清隆觀察規則。\n"
                + "詢問綾小路清隆意見。\n"
                + "跟隨綾小路清隆行動。\n"
                + "信任綾小路清隆判斷。\n"
                + ("一句話喚醒記憶的筆記。\n" * 4),
                encoding="utf-8",
            )
            book_frag, _ = self.lib.ingest_file(frag_p, copy_file=False)
            xray_frag = analyze_book_xray(self.db, book_frag["id"])
            frag_terms = {e["term"] for e in xray_frag["entities"]}
            self.assertIn("綾小路清隆", frag_terms)
            for bad in ("綾小路清", "次無人島", "第二次無", "二次無人", "一句話喚", "話喚醒記"):
                self.assertNotIn(bad, frag_terms)
        finally:
            conn.close()
            srv.shutdown()
            srv.server_close()
