"""Parsers for DOCX, HTML/HTM, and FB2 (FictionBook) formats."""

from __future__ import annotations

import base64
import html
import posixpath
import re
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any

from backend.parsers import ParsedBook
from backend.parsers.sanitize import count_words, html_to_plain_text, sanitize_html

_W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"


def _local(tag: str) -> str:
    return tag.split("}", 1)[-1].lower() if "}" in tag else tag.lower()


def _detect_html_encoding(raw: bytes) -> str:
    head = raw[:2048].decode("ascii", errors="ignore")
    m = re.search(r"charset=[\"']?\s*([A-Za-z0-9_-]+)", head, flags=re.IGNORECASE)
    if m:
        return m.group(1)
    for enc in ("utf-8-sig", "utf-8", "cp950", "gb18030", "latin-1"):
        try:
            raw.decode(enc)
            return enc
        except UnicodeDecodeError:
            continue
    return "utf-8"


def parse_html_file(file_path: Path, book_id: str) -> ParsedBook:
    """Parse standalone HTML/HTM into structured sections by heading tags."""
    raw = file_path.read_bytes()
    enc = _detect_html_encoding(raw)
    text = raw.decode(enc, errors="replace")

    title = file_path.stem
    tm = re.search(r"<title[^>]*>(.*?)</title>", text, flags=re.IGNORECASE | re.DOTALL)
    if tm:
        t = html.unescape(" ".join(tm.group(1).split())).strip()
        if t:
            title = t

    san = sanitize_html(text, book_id)
    body_html = san["html_content"]

    # Split at major headings <h1> / <h2> if there are multiple sections
    parts = re.split(r"(?=<h[12]\b)", body_html, flags=re.IGNORECASE)
    parts = [p.strip() for p in parts if p.strip()]
    if not parts:
        parts = [body_html or "<p>（空白文件）</p>"]

    chapters: list[dict[str, Any]] = []
    toc: list[dict[str, Any]] = []
    total_words = 0
    for idx, part in enumerate(parts):
        hm = re.search(r"<h[12][^>]*>(.*?)</h[12]>", part, flags=re.IGNORECASE | re.DOTALL)
        ch_title = html.unescape(re.sub(r"<[^>]+>", "", hm.group(1))).strip() if hm else f"{title} ({idx + 1})"
        plain = html_to_plain_text(part)
        wc = count_words(plain)
        total_words += wc
        chapters.append(
            {
                "title": ch_title or f"第 {idx + 1} 節",
                "href": f"html-{idx}",
                "html_content": part,
                "plain_text": plain,
                "footnotes": dict(san["footnotes"]),
                "word_count": wc,
            }
        )
        toc.append({"title": ch_title or f"第 {idx + 1} 節", "chapter_index": idx, "anchor": "", "children": []})

    return ParsedBook(
        title=title,
        format="html",
        chapters=chapters,
        toc=toc,
        word_count=total_words,
    )


def parse_docx(file_path: Path, book_id: str) -> ParsedBook:
    """Parse DOCX Word documents preserving headings, formatting, tables, and embedded images."""
    extra_assets: dict[str, bytes] = {}
    cover_bytes: bytes | None = None
    cover_ext = "png"
    title = file_path.stem
    author = ""

    with zipfile.ZipFile(file_path, "r") as zf:
        # Optional core properties for title & author
        if "docProps/core.xml" in zf.namelist():
            try:
                core_root = ET.fromstring(zf.read("docProps/core.xml"))
                for elem in core_root.iter():
                    lt = _local(elem.tag)
                    txt = "".join(elem.itertext()).strip()
                    if lt == "title" and txt:
                        title = txt
                    elif lt == "creator" and txt:
                        author = txt
            except ET.ParseError:
                pass

        # Relationships for embedded images
        rel_map: dict[str, str] = {}
        if "word/_rels/document.xml.rels" in zf.namelist():
            try:
                rels_root = ET.fromstring(zf.read("word/_rels/document.xml.rels"))
                for rel in rels_root:
                    rid = rel.attrib.get("Id", "")
                    target = rel.attrib.get("Target", "").lstrip("/")
                    if rid and target:
                        full = target if target.startswith("word/") else posixpath.normpath(f"word/{target}")
                        rel_map[rid] = full
            except ET.ParseError:
                pass

        for name in zf.namelist():
            if name.startswith("word/media/") and not name.endswith("/"):
                rel_key = name[len("word/") :]
                data = zf.read(name)
                extra_assets[rel_key] = data
                if cover_bytes is None:
                    ext = posixpath.splitext(name)[1].lstrip(".").lower()
                    if ext in ("png", "jpg", "jpeg", "webp", "gif"):
                        cover_bytes = data
                        cover_ext = "jpg" if ext == "jpeg" else ext

        if "word/document.xml" not in zf.namelist():
            raise ValueError("無效的 DOCX 檔案：缺少 word/document.xml。")
        doc_root = ET.fromstring(zf.read("word/document.xml"))

    body = doc_root.find(f"{{{_W_NS}}}body")
    if body is None:
        raise ValueError("無效的 DOCX 檔案：找不到文件主體。")

    sections: list[tuple[str, list[str]]] = []
    cur_title = title
    cur_html: list[str] = []

    def render_run(r: ET.Element) -> str:
        rpr = r.find(f"{{{_W_NS}}}rPr")
        bold = rpr is not None and rpr.find(f"{{{_W_NS}}}b") is not None
        italic = rpr is not None and rpr.find(f"{{{_W_NS}}}i") is not None
        underline = rpr is not None and rpr.find(f"{{{_W_NS}}}u") is not None

        chunks: list[str] = []
        for child in r:
            lt = _local(child.tag)
            if lt == "t":
                chunks.append(html.escape(child.text or ""))
            elif lt == "tab":
                chunks.append("&emsp;")
            elif lt == "br":
                chunks.append("<br>")
            elif lt in ("drawing", "pict"):
                for blip in child.iter(f"{{{_A_NS}}}blip"):
                    embed_id = blip.attrib.get(f"{{{_R_NS}}}embed", "")
                    target = rel_map.get(embed_id, "")
                    if target.startswith("word/media/"):
                        asset_rel = target[len("word/") :]
                        chunks.append(
                            f'<img src="/api/books/{book_id}/asset/{asset_rel}" alt="image" loading="lazy">'
                        )
        inner = "".join(chunks)
        if not inner:
            return ""
        if bold:
            inner = f"<strong>{inner}</strong>"
        if italic:
            inner = f"<em>{inner}</em>"
        if underline:
            inner = f"<u>{inner}</u>"
        return inner

    def render_para(p: ET.Element) -> tuple[str, str | None]:
        ppr = p.find(f"{{{_W_NS}}}pPr")
        style_val = ""
        is_list = False
        if ppr is not None:
            ps = ppr.find(f"{{{_W_NS}}}pStyle")
            if ps is not None:
                style_val = (ps.attrib.get(f"{{{_W_NS}}}val") or "").lower()
            if ppr.find(f"{{{_W_NS}}}numPr") is not None:
                is_list = True

        runs_html: list[str] = []
        for child in p:
            lt = _local(child.tag)
            if lt == "r":
                runs_html.append(render_run(child))
            elif lt == "hyperlink":
                sub_runs = "".join(render_run(sr) for sr in child if _local(sr.tag) == "r")
                runs_html.append(sub_runs)
        content = "".join(runs_html).strip()
        if not content:
            return "", None

        heading_level = 0
        for lvl in (1, 2, 3, 4):
            if style_val in (f"heading{lvl}", f"heading {lvl}", f"h{lvl}") or style_val.endswith(str(lvl)) and "heading" in style_val:
                heading_level = lvl
                break
        if heading_level:
            plain_h = html_to_plain_text(content)
            return f"<h{heading_level}>{content}</h{heading_level}>", plain_h if heading_level <= 2 else None
        if is_list:
            return f"<p class=\"doc-list-item\">• {content}</p>", None
        return f"<p>{content}</p>", None

    for elem in body:
        lt = _local(elem.tag)
        if lt == "p":
            p_html, new_section_title = render_para(elem)
            if new_section_title:
                if cur_html:
                    sections.append((cur_title, cur_html))
                cur_title = new_section_title
                cur_html = [p_html]
            elif p_html:
                cur_html.append(p_html)
        elif lt == "tbl":
            rows_html: list[str] = []
            for tr in elem.findall(f"{{{_W_NS}}}tr"):
                cells_html: list[str] = []
                for tc in tr.findall(f"{{{_W_NS}}}tc"):
                    cell_parts = [render_para(p)[0] for p in tc.findall(f"{{{_W_NS}}}p")]
                    cells_html.append(f"<td>{''.join(cell_parts)}</td>")
                if cells_html:
                    rows_html.append(f"<tr>{''.join(cells_html)}</tr>")
            if rows_html:
                cur_html.append(f"<table><tbody>{''.join(rows_html)}</tbody></table>")

    if cur_html:
        sections.append((cur_title, cur_html))
    if not sections:
        sections = [(title, ["<p>（空白文件）</p>"])]

    chapters: list[dict[str, Any]] = []
    toc: list[dict[str, Any]] = []
    total_words = 0
    for idx, (sec_title, html_parts) in enumerate(sections):
        ch_html = "\n".join(html_parts)
        plain = html_to_plain_text(ch_html)
        wc = count_words(plain)
        total_words += wc
        chapters.append(
            {
                "title": sec_title,
                "href": f"docx-{idx}",
                "html_content": ch_html,
                "plain_text": plain,
                "footnotes": {},
                "word_count": wc,
            }
        )
        toc.append({"title": sec_title, "chapter_index": idx, "anchor": "", "children": []})

    return ParsedBook(
        title=title,
        author=author,
        format="docx",
        cover_bytes=cover_bytes,
        cover_ext=cover_ext,
        chapters=chapters,
        toc=toc,
        word_count=total_words,
        extra_assets=extra_assets,
    )


def parse_fb2(file_path: Path, book_id: str) -> ParsedBook:
    """Parse FictionBook (.fb2) XML files."""
    raw = file_path.read_bytes()
    root = ET.fromstring(raw)

    title = file_path.stem
    authors: list[str] = []
    language = ""
    description = ""
    cover_id = ""
    extra_assets: dict[str, bytes] = {}
    cover_bytes: bytes | None = None
    cover_ext = "png"

    for elem in root.iter():
        lt = _local(elem.tag)
        if lt == "binary":
            bid = elem.attrib.get("id", "")
            ctype = elem.attrib.get("content-type", "image/png").lower()
            ext = "jpg" if "jpeg" in ctype or "jpg" in ctype else ("png" if "png" in ctype else "bin")
            if bid and elem.text:
                try:
                    data = base64.b64decode(elem.text.strip())
                    extra_assets[bid] = data
                    if (cover_id and bid == cover_id) or (cover_bytes is None and "cover" in bid.lower()):
                        cover_bytes = data
                        cover_ext = ext
                except Exception:
                    pass
        elif lt == "title-info":
            for child in elem:
                clt = _local(child.tag)
                if clt == "book-title" and child.text:
                    title = child.text.strip()
                elif clt == "author":
                    parts = ["".join(sub.itertext()).strip() for sub in child]
                    au = " ".join(p for p in parts if p)
                    if au:
                        authors.append(au)
                elif clt == "lang" and child.text:
                    language = child.text.strip()
                elif clt == "annotation":
                    description = " ".join("".join(child.itertext()).split())
                elif clt == "coverpage":
                    for img in child.iter():
                        if _local(img.tag) == "image":
                            for k, v in img.attrib.items():
                                if k.endswith("href") or k == "href":
                                    cover_id = v.lstrip("#")

    if cover_bytes is None and cover_id and cover_id in extra_assets:
        cover_bytes = extra_assets[cover_id]

    def render_fb2_node(node: ET.Element) -> str:
        lt = _local(node.tag)
        if lt == "title":
            txt = " ".join("".join(node.itertext()).split())
            return f"<h2>{html.escape(txt)}</h2>"
        if lt == "subtitle":
            txt = " ".join("".join(node.itertext()).split())
            return f"<h3>{html.escape(txt)}</h3>"
        if lt == "p":
            txt = "".join(node.itertext())
            return f"<p>{html.escape(txt)}</p>"
        if lt == "epigraph":
            inner = "".join(render_fb2_node(c) for c in node)
            return f"<blockquote>{inner}</blockquote>"
        if lt == "image":
            href = ""
            for k, v in node.attrib.items():
                if k.endswith("href") or k == "href":
                    href = v.lstrip("#")
            if href and href in extra_assets:
                return f'<img src="/api/books/{book_id}/asset/{href}" alt="illustration" loading="lazy">'
            return ""
        if lt == "empty-line":
            return "<br>"
        return "".join(render_fb2_node(c) for c in node)

    sections: list[ET.Element] = []
    for elem in root:
        if _local(elem.tag) == "body":
            for child in elem:
                if _local(child.tag) == "section":
                    sections.append(child)

    chapters: list[dict[str, Any]] = []
    toc: list[dict[str, Any]] = []
    total_words = 0

    for idx, sec in enumerate(sections):
        sec_title = f"第 {idx + 1} 節"
        for child in sec:
            if _local(child.tag) == "title":
                t = " ".join("".join(child.itertext()).split()).strip()
                if t:
                    sec_title = t
                break
        ch_html = render_fb2_node(sec)
        plain = html_to_plain_text(ch_html)
        wc = count_words(plain)
        total_words += wc
        chapters.append(
            {
                "title": sec_title,
                "href": f"fb2-{idx}",
                "html_content": ch_html,
                "plain_text": plain,
                "footnotes": {},
                "word_count": wc,
            }
        )
        toc.append({"title": sec_title, "chapter_index": idx, "anchor": "", "children": []})

    if not chapters:
        chapters = [{"title": title, "href": "fb2-0", "html_content": "<p>（空白）</p>", "plain_text": "", "footnotes": {}, "word_count": 0}]
        toc = [{"title": title, "chapter_index": 0, "anchor": "", "children": []}]

    return ParsedBook(
        title=title,
        author="、".join(authors),
        language=language,
        description=description,
        format="fb2",
        cover_bytes=cover_bytes,
        cover_ext=cover_ext,
        chapters=chapters,
        toc=toc,
        word_count=total_words,
        extra_assets=extra_assets,
    )
