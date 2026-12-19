"""Synthetic multi-format book fixture generator for automated verification."""

from __future__ import annotations

import base64
import struct
import zlib
import zipfile
from pathlib import Path


def make_png(width: int = 8, height: int = 8, rgba: tuple[int, int, int, int] = (60, 180, 240, 255)) -> bytes:
    """Create a valid minimal RGBA PNG without Pillow."""
    def chunk(ctype: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

    row = b"\x00" + bytes(rgba) * width
    raw = row * height
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


def create_sample_epub(out_dir: Path) -> Path:
    p = out_dir / "sample_showcase.epub"
    png = make_png(24, 32, (80, 200, 255, 255))
    with zipfile.ZipFile(p, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        zf.writestr(
            "META-INF/container.xml",
            '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
            '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/sparql-result+xml"/></rootfiles></container>',
        )
        zf.writestr(
            "OEBPS/content.opf",
            """<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:11111111-2222-3333-4444-555555555555</dc:identifier>
    <dc:title>星際光學手冊</dc:title>
    <dc:creator>林宇軒</dc:creator>
    <dc:language>zh-Hant</dc:language>
    <meta name="cover" content="cover-img"/>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cover-img" href="images/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="css" href="styles/main.css" media-type="text/css"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine page-progression-direction="rtl">
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>""",
        )
        zf.writestr("OEBPS/styles/main.css", "body { writing-mode: vertical-rl; }")
        zf.writestr("OEBPS/images/cover.png", png)
        zf.writestr(
            "OEBPS/nav.xhtml",
            """<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="text/ch1.xhtml">第一章 光學啟航</a></li>
      <li><a href="text/ch2.xhtml">第二章 深空望遠鏡</a></li>
    </ol>
  </nav>
</body>
</html>""",
        )
        zf.writestr(
            "OEBPS/text/ch1.xhtml",
            """<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <h1>第一章 光學啟航</h1>
  <p>星艦「光年號」在軌道上緩緩展開主鏡<a epub:type="noteref" href="#fn1">[1]</a>。觀測員陳墨記錄下第一道來自天鵝座的脈衝訊號。</p>
  <p>陳墨再次校準光年號的天線，確認訊號並非雜訊。</p>
  <img src="../images/cover.png" alt="Cover Graphic"/>
  <script>alert("xss")</script>
  <aside epub:type="footnote" id="fn1">光年號配備直徑十二公尺的碳化矽主動光學主鏡。</aside>
</body>
</html>""",
        )
        zf.writestr(
            "OEBPS/text/ch2.xhtml",
            """<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>第二章 深空望遠鏡</h1>
  <p>Deep Space Telemetry confirmed the Starlight Beacon arrived safely. 光年號繼續航行，陳墨看著光譜數據微笑。</p>
</body>
</html>""",
        )
    return p


def create_sample_txt_files(out_dir: Path) -> tuple[Path, Path]:
    utf8_p = out_dir / "novel_utf8.txt"
    utf8_p.write_text(
        "序章 霧起\n\n夜風吹過舊城區的鐘樓。\n\n第1章 初遇\n\n他在書店角落翻開那本藍色筆記。\n\n第2章 離別\n\n列車準時在清晨六點出發。\n",
        encoding="utf-8",
    )

    big5_p = out_dir / "novel_big5.txt"
    big5_text = (
        "第一章 台北雨夜\n\n"
        "這個城市在這個季節總是下著細雨，我們為了尋找那本遺失的舊書來到這裡。\n"
        "他們說那間書店裡藏著許多發黃的手稿，記錄著過去幾年發生過的事情。\n\n"
        "第二章 燈火闌珊\n\n"
        "打開電腦螢幕後，資料終於恢復正常，我們互相點了點頭。\n"
    )
    big5_p.write_bytes(big5_text.encode("cp950"))
    return utf8_p, big5_p


def create_sample_md(out_dir: Path) -> Path:
    p = out_dir / "sample_notes.md"
    p.write_text(
        """---
title: "Markdown 排版測試集"
author: "測試作者"
---

# 第一節 系統架構

這是一段包含 **粗體** 與 `inline code` 的說明文字[^note1]。

> [!TIP]
> 提示區塊測試內容。

| 欄位 | 數值 |
| :--- | :--- |
| Engine | Swift PDFKit |
| Index | SQLite FTS5 |

```python
print("Hello Aether")
```

[^note1]: 這是一筆 Markdown 腳註說明。
""",
        encoding="utf-8",
    )
    return p


def create_sample_cbz(out_dir: Path) -> Path:
    p = out_dir / "manga_vol1.cbz"
    with zipfile.ZipFile(p, "w") as zf:
        for name, col in [
            ("page_10.png", (200, 80, 80, 255)),
            ("page_2.png", (80, 200, 80, 255)),
            ("page_1.png", (80, 80, 220, 255)),
            ("page_20.png", (220, 200, 80, 255)),
        ]:
            zf.writestr(name, make_png(16, 22, col))
    return p


def create_sample_docx(out_dir: Path) -> Path:
    p = out_dir / "sample_report.docx"
    png = make_png(12, 12, (120, 220, 180, 255))
    with zipfile.ZipFile(p, "w") as zf:
        zf.writestr(
            "docProps/core.xml",
            '<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>DOCX 光學規格書</dc:title><dc:creator>陳工程師</dc:creator></cp:coreProperties>',
        )
        zf.writestr(
            "word/_rels/document.xml.rels",
            '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img1.png"/></Relationships>',
        )
        zf.writestr("word/media/img1.png", png)
        zf.writestr(
            "word/document.xml",
            """<?xml version="1.0" encoding="utf-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>總覽</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>重要規格：</w:t></w:r><w:r><w:t>高解析顯示支援。</w:t></w:r></w:p>
    <w:p><w:r><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>單元A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>通過</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  </w:body>
</w:document>""",
        )
    return p


def create_sample_html_and_fb2(out_dir: Path) -> tuple[Path, Path]:
    html_p = out_dir / "article.html"
    html_p.write_text(
        "<html><head><title>Web 文章範例</title></head><body>"
        "<h1>第一部分</h1><p>乾淨排版段落。</p><script>evil()</script>"
        "<h2>第二部分</h2><p>續章內容。</p></body></html>",
        encoding="utf-8",
    )

    fb2_p = out_dir / "story.fb2"
    b64_img = base64.b64encode(make_png(10, 14, (240, 140, 60, 255))).decode("ascii")
    fb2_p.write_text(
        f"""<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description><title-info><book-title>星辰日誌</book-title><author><first-name>艾倫</first-name></author><coverpage><image l:href="#cover.png"/></coverpage></title-info></description>
  <body>
    <section><title><p>序章</p></title><p>太空艙外的星雲緩緩旋轉。</p><image l:href="#cover.png"/></section>
  </body>
  <binary id="cover.png" content-type="image/png">{b64_img}</binary>
</FictionBook>""",
        encoding="utf-8",
    )
    return html_p, fb2_p


def _compress_palmdoc_literal(raw: bytes) -> bytes:
    # Valid PalmDOC compression encoding literals cleanly (escaped in 1..8 byte blocks for 0x00 or >=0x80)
    out = bytearray()
    i = 0
    while i < len(raw):
        b = raw[i]
        if 0x09 <= b <= 0x7F:
            out.append(b)
            i += 1
        else:
            chunk = raw[i : i + 8]
            out.append(len(chunk))
            out.extend(chunk)
            i += len(chunk)
    return bytes(out)


def create_sample_mobi(out_dir: Path) -> Path:
    """Create a valid synthetic DRM-free MOBI with PalmDOC compression, EXTH metadata, and embedded PNG."""
    p = out_dir / "sample_book.mobi"
    html_body = (
        '<html><body><h1>Chapter One</h1><p>繁體中文 MOBI 閱讀測試與內嵌插圖。</p>'
        '<img recindex="00001" alt="cover"/>'
        '<mbp:pagebreak/>'
        '<h1>Chapter Two</h1><p>第二章節內容流暢解壓完成。</p></body></html>'
    ).encode("utf-8")

    comp_rec = _compress_palmdoc_literal(html_body)
    img_rec = make_png(14, 18, (150, 120, 255, 255))

    title_bytes = "MOBI 測試專書".encode("utf-8")
    author_bytes = "張測試".encode("utf-8")

    # Build EXTH header
    exth_entries = bytearray()
    for rtype, payload in [(100, author_bytes), (503, title_bytes), (201, struct.pack(">I", 0))]:
        exth_entries.extend(struct.pack(">II", rtype, 8 + len(payload)))
        exth_entries.extend(payload)
    exth_pad = (4 - (12 + len(exth_entries)) % 4) % 4
    exth = b"EXTH" + struct.pack(">II", 12 + len(exth_entries) + exth_pad, 3) + exth_entries + (b"\x00" * exth_pad)

    mobi_header_len = 232
    full_name_offset = 16 + mobi_header_len + len(exth)

    palmdoc = struct.pack(">HHIIHHHH", 2, 0, len(html_body), 1, 4096, 0, 0, 0)[:16]
    # Exact 16-byte PalmDOC: comp(2), unused(2), text_len(4), text_rec_count(2), rec_size(2), enc(2), unknown(2)
    palmdoc = struct.pack(">HHIHHH", 2, 0, len(html_body), 1, 4096, 0) + b"\x00\x00"

    mobi_hdr = bytearray(mobi_header_len)
    mobi_hdr[0:4] = b"MOBI"
    struct.pack_into(">I", mobi_hdr, 4, mobi_header_len)
    struct.pack_into(">I", mobi_hdr, 8, 2)  # Mobipocket book
    struct.pack_into(">I", mobi_hdr, 12, 65001)  # UTF-8
    struct.pack_into(">II", mobi_hdr, 68, full_name_offset, len(title_bytes))  # offset 84 - 16 = 68
    struct.pack_into(">I", mobi_hdr, 92, 2)  # first_image_index at rec0[108] -> 108-16=92
    struct.pack_into(">I", mobi_hdr, 112, 0x40)  # exth_flags at rec0[128] -> 128-16=112

    rec0 = palmdoc + bytes(mobi_hdr) + exth + title_bytes
    records = [rec0, comp_rec, img_rec]

    num_recs = len(records)
    header = bytearray(78)
    header[0:10] = b"SampleMOBI"
    header[60:68] = b"BOOKMOBI"
    struct.pack_into(">H", header, 76, num_recs)

    offset = 78 + num_recs * 8 + 2
    rec_table = bytearray()
    for idx, r in enumerate(records):
        rec_table.extend(struct.pack(">II", offset, idx))
        offset += len(r)

    p.write_bytes(bytes(header) + bytes(rec_table) + b"\x00\x00" + b"".join(records))
    return p


def create_sample_pdf(out_dir: Path) -> Path:
    """Create a valid 2-page PDF 1.4 file with searchable Helvetica text."""
    p = out_dir / "sample_guide.pdf"
    objs = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n",
        b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n",
        b"4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>\nendobj\n",
        b"5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    ]
    s1 = b"BT /F1 18 Tf 50 760 Td (Aether Reader PDF Page One) Tj ET\n"
    s2 = b"BT /F1 18 Tf 50 760 Td (Aether Reader PDF Page Two) Tj ET\n"
    objs.append(f"6 0 obj\n<< /Length {len(s1)} >>\nstream\n".encode("ascii") + s1 + b"endstream\nendobj\n")
    objs.append(f"7 0 obj\n<< /Length {len(s2)} >>\nstream\n".encode("ascii") + s2 + b"endstream\nendobj\n")

    buf = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objs:
        offsets.append(len(buf))
        buf.extend(obj)
    xref_pos = len(buf)
    buf.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets[1:]:
        buf.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    buf.extend(
        f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii")
    )
    p.write_bytes(bytes(buf))
    return p
