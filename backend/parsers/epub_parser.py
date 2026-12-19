"""EPUB 2 / EPUB 3 parser with nested TOC, vertical/RTL detection, and footnote resolution."""

from __future__ import annotations

import html
import posixpath
import re
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any

from backend.parsers import ParsedBook
from backend.parsers.sanitize import count_words, normalize_zip_relpath, sanitize_html


def _local(tag: str) -> str:
    return tag.split("}", 1)[-1].lower() if "}" in tag else tag.lower()


def _text_of(elem: ET.Element | None) -> str:
    if elem is None:
        return ""
    return " ".join("".join(elem.itertext()).split()).strip()


def _decode_bytes(raw: bytes) -> str:
    for enc in ("utf-8-sig", "utf-8", "utf-16"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def _find_zip_member(lookup: dict[str, str], target: str) -> str | None:
    clean = target.lstrip("/")
    if clean.lower() in lookup:
        return lookup[clean.lower()]
    return None


def _read_zip_member(zf: zipfile.ZipFile, lookup: dict[str, str], target: str) -> bytes | None:
    real = _find_zip_member(lookup, target)
    if not real:
        return None
    try:
        return zf.read(real)
    except KeyError:
        return None


def _parse_nav_ol(
    ol_elem: ET.Element,
    base_dir: str,
    href_to_chapter: dict[str, int],
) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for child in ol_elem:
        if _local(child.tag) != "li":
            continue
        title = ""
        chapter_index = 0
        anchor = ""
        children: list[dict[str, Any]] = []

        for sub in child:
            ltag = _local(sub.tag)
            if ltag == "a" and not title:
                title = _text_of(sub)
                href = sub.attrib.get("href", "")
                file_part, _, frag = href.partition("#")
                anchor = frag
                rel = normalize_zip_relpath(base_dir, file_part)
                if rel.lower() in href_to_chapter:
                    chapter_index = href_to_chapter[rel.lower()]
            elif ltag == "span" and not title:
                title = _text_of(sub)
            elif ltag == "ol":
                children = _parse_nav_ol(sub, base_dir, href_to_chapter)

        if title or children:
            items.append(
                {
                    "title": title or f"Section {chapter_index + 1}",
                    "chapter_index": chapter_index,
                    "anchor": anchor,
                    "children": children,
                }
            )
    return items


def _parse_xml_tolerant(raw_bytes: bytes) -> ET.Element:
    try:
        return ET.fromstring(raw_bytes)
    except ET.ParseError:
        text = _decode_bytes(raw_bytes)
        replacements = {
            "&nbsp;": "&#160;",
            "&mdash;": "&#8212;",
            "&ndash;": "&#8211;",
            "&hellip;": "&#8230;",
            "&ldquo;": "&#8220;",
            "&rdquo;": "&#8221;",
            "&lsquo;": "&#8216;",
            "&rsquo;": "&#8217;",
            "&copy;": "&#169;",
            "&reg;": "&#174;",
            "&trade;": "&#8482;",
        }
        for k, v in replacements.items():
            text = text.replace(k, v)
        return ET.fromstring(text.encode("utf-8"))


def _parse_ncx_points(
    parent: ET.Element,
    base_dir: str,
    href_to_chapter: dict[str, int],
) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for child in parent:
        if _local(child.tag) != "navpoint":
            continue
        title = ""
        chapter_index = 0
        anchor = ""
        has_nested = False

        for sub in child:
            ltag = _local(sub.tag)
            if ltag == "navlabel":
                for lbl in sub:
                    if _local(lbl.tag) == "text":
                        title = _text_of(lbl)
            elif ltag == "content":
                src = sub.attrib.get("src", "")
                file_part, _, frag = src.partition("#")
                anchor = frag
                rel = normalize_zip_relpath(base_dir, file_part)
                if rel.lower() in href_to_chapter:
                    chapter_index = href_to_chapter[rel.lower()]
            elif ltag == "navpoint":
                has_nested = True

        children = _parse_ncx_points(child, base_dir, href_to_chapter) if has_nested else []
        if title or children:
            items.append(
                {
                    "title": title or f"Section {chapter_index + 1}",
                    "chapter_index": chapter_index,
                    "anchor": anchor,
                    "children": children,
                }
            )
    return items


def _flatten_toc_titles(toc: list[dict[str, Any]], mapping: dict[int, str]) -> None:
    for item in toc:
        idx = int(item.get("chapter_index", 0))
        title = (item.get("title") or "").strip()
        if title and idx not in mapping:
            mapping[idx] = title
        if item.get("children"):
            _flatten_toc_titles(item["children"], mapping)


def _guess_heading_title(raw_html: str, fallback: str) -> str:
    m = re.search(r"<h[1-3][^>]*>(.*?)</h[1-3]>", raw_html, flags=re.IGNORECASE | re.DOTALL)
    if m:
        txt = re.sub(r"<[^>]+>", "", m.group(1))
        txt = html.unescape(" ".join(txt.split())).strip()
        if txt:
            return txt[:120]
    tm = re.search(r"<title[^>]*>(.*?)</title>", raw_html, flags=re.IGNORECASE | re.DOTALL)
    if tm:
        txt = html.unescape(" ".join(tm.group(1).split())).strip()
        if txt and txt.lower() not in ("unknown", "untitled", "chapter"):
            return txt[:120]
    return fallback


def parse_epub(file_path: Path, book_id: str) -> ParsedBook:
    """Parse an EPUB 2/3 archive into normalized chapters, TOC, metadata, and cover."""
    with zipfile.ZipFile(file_path, "r") as zf:
        lookup = {name.lower(): name for name in zf.namelist()}

        # 1. Locate OPF via META-INF/container.xml
        opf_rel = ""
        container_bytes = _read_zip_member(zf, lookup, "META-INF/container.xml")
        if container_bytes:
            try:
                croot = ET.fromstring(container_bytes)
                for elem in croot.iter():
                    if _local(elem.tag) == "rootfile" and elem.attrib.get("full-path"):
                        opf_rel = elem.attrib["full-path"]
                        break
            except ET.ParseError:
                pass

        if not opf_rel:
            for name in zf.namelist():
                if name.lower().endswith(".opf"):
                    opf_rel = name
                    break

        if not opf_rel:
            raise ValueError("無效的 EPUB 檔案：找不到 OPF 封裝定義檔。")

        opf_bytes = _read_zip_member(zf, lookup, opf_rel)
        if not opf_bytes:
            raise ValueError("無法讀取 EPUB OPF 內容。")
        opf_dir = posixpath.dirname(opf_rel)
        opf_root = ET.fromstring(opf_bytes)

        title = ""
        authors: list[str] = []
        language = ""
        description = ""
        publisher = ""
        cover_id = ""
        default_vertical = False
        default_rtl = False

        manifest: dict[str, dict[str, str]] = {}
        spine_ids: list[str] = []
        ncx_id = ""
        nav_href = ""

        for child in opf_root:
            ltag = _local(child.tag)
            if ltag == "metadata":
                for meta in child:
                    mtag = _local(meta.tag)
                    if mtag == "title" and not title:
                        title = _text_of(meta)
                    elif mtag == "creator":
                        au = _text_of(meta)
                        if au:
                            authors.append(au)
                    elif mtag == "language" and not language:
                        language = _text_of(meta)
                    elif mtag == "description" and not description:
                        description = _text_of(meta)
                    elif mtag == "publisher" and not publisher:
                        publisher = _text_of(meta)
                    elif mtag == "meta":
                        mname = (meta.attrib.get("name") or "").lower()
                        mprop = (meta.attrib.get("property") or "").lower()
                        mcontent = (meta.attrib.get("content") or _text_of(meta)).strip()
                        if mname == "cover" and mcontent:
                            cover_id = mcontent
                        elif mname in ("primary-writing-mode", "writing-mode") and "vertical" in mcontent.lower():
                            default_vertical = True
                            default_rtl = True
                        elif mprop == "rendition:orientation" and "vertical" in mcontent.lower():
                            default_vertical = True
            elif ltag == "manifest":
                for item in child:
                    if _local(item.tag) != "item":
                        continue
                    iid = item.attrib.get("id", "")
                    href = urllib.parse.unquote(item.attrib.get("href", ""))
                    mtype = item.attrib.get("media-type", "")
                    props = (item.attrib.get("properties") or "").lower().split()
                    rel = normalize_zip_relpath(opf_dir, href)
                    manifest[iid] = {"id": iid, "href": rel, "media_type": mtype, "props": " ".join(props)}
                    if "cover-image" in props and not cover_id:
                        cover_id = iid
                    if "nav" in props and not nav_href:
                        nav_href = rel
            elif ltag == "spine":
                if (child.attrib.get("page-progression-direction") or "").lower() == "rtl":
                    default_rtl = True
                if child.attrib.get("toc"):
                    ncx_id = child.attrib["toc"]
                for itemref in child:
                    if _local(itemref.tag) == "itemref":
                        idref = itemref.attrib.get("idref", "")
                        if idref:
                            spine_ids.append(idref)

        # Check CSS files for vertical-rl writing mode
        if not default_vertical:
            for item in manifest.values():
                if "css" in item["media_type"].lower() or item["href"].lower().endswith(".css"):
                    css_raw = _read_zip_member(zf, lookup, item["href"])
                    if css_raw:
                        css_txt = _decode_bytes(css_raw[:65536]).lower()
                        if "vertical-rl" in css_txt or "-epub-writing-mode: vertical-rl" in css_txt:
                            default_vertical = True
                            default_rtl = True
                            break

        # Extract cover
        cover_bytes: bytes | None = None
        cover_ext = "png"
        cover_candidates: list[dict[str, str]] = []
        if cover_id and cover_id in manifest:
            cover_candidates.append(manifest[cover_id])
        for item in manifest.values():
            mt = item["media_type"].lower()
            if mt.startswith("image/") and ("cover" in item["id"].lower() or "cover" in item["href"].lower()):
                cover_candidates.append(item)
        for cand in cover_candidates:
            data = _read_zip_member(zf, lookup, cand["href"])
            if data:
                cover_bytes = data
                ext = posixpath.splitext(cand["href"])[1].lstrip(".").lower()
                if ext in ("jpg", "jpeg", "png", "webp", "gif", "svg"):
                    cover_ext = "jpg" if ext == "jpeg" else ext
                break

        # Map spine items -> chapter index
        spine_items: list[dict[str, str]] = []
        href_to_chapter: dict[str, int] = {}
        for idref in spine_ids:
            item = manifest.get(idref)
            if not item:
                continue
            rel = item["href"]
            if not rel:
                continue
            idx = len(spine_items)
            spine_items.append(item)
            href_to_chapter[rel] = idx
            href_to_chapter[rel.lower()] = idx

        # Parse TOC (EPUB3 nav first, fallback to NCX)
        toc: list[dict[str, Any]] = []
        if nav_href:
            nav_bytes = _read_zip_member(zf, lookup, nav_href)
            if nav_bytes:
                try:
                    nav_root = _parse_xml_tolerant(nav_bytes)
                    nav_dir = posixpath.dirname(nav_href)
                    for elem in nav_root.iter():
                        if _local(elem.tag) == "nav":
                            epub_t = ""
                            for k, v in elem.attrib.items():
                                if _local(k) == "type":
                                    epub_t = v.lower()
                            if "toc" in epub_t or not toc:
                                for sub in elem:
                                    if _local(sub.tag) == "ol":
                                        parsed = _parse_nav_ol(sub, nav_dir, href_to_chapter)
                                        if parsed:
                                            toc = parsed
                                            break
                except ET.ParseError:
                    pass

        if not toc and (ncx_id in manifest or any(i["href"].lower().endswith(".ncx") for i in manifest.values())):
            ncx_item = manifest.get(ncx_id) or next(
                (i for i in manifest.values() if i["href"].lower().endswith(".ncx")), None
            )
            if ncx_item:
                ncx_bytes = _read_zip_member(zf, lookup, ncx_item["href"])
                if ncx_bytes:
                    try:
                        ncx_root = ET.fromstring(ncx_bytes)
                        ncx_dir = posixpath.dirname(ncx_item["href"])
                        for elem in ncx_root:
                            if _local(elem.tag) == "navmap":
                                toc = _parse_ncx_points(elem, ncx_dir, href_to_chapter)
                                break
                    except ET.ParseError:
                        pass

        toc_title_map: dict[int, str] = {}
        _flatten_toc_titles(toc, toc_title_map)

        # Parse chapters & aggregate cross-chapter footnotes
        chapters: list[dict[str, Any]] = []
        global_footnotes: dict[str, str] = {}
        total_words = 0

        for idx, item in enumerate(spine_items):
            rel = item["href"]
            raw_bytes = _read_zip_member(zf, lookup, rel) or b""
            raw_html = _decode_bytes(raw_bytes)
            ch_dir = posixpath.dirname(rel)
            san = sanitize_html(raw_html, book_id, base_dir=ch_dir, href_to_chapter=href_to_chapter)
            ch_title = toc_title_map.get(idx) or _guess_heading_title(raw_html, f"第 {idx + 1} 節")
            global_footnotes.update(san["footnotes"])
            total_words += san["word_count"]
            chapters.append(
                {
                    "title": ch_title,
                    "href": rel,
                    "html_content": san["html_content"],
                    "plain_text": san["plain_text"],
                    "footnotes": dict(san["footnotes"]),
                    "word_count": san["word_count"],
                }
            )

        # Backfill global footnotes so cross-file footnote links resolve smoothly
        if global_footnotes:
            for ch in chapters:
                merged = dict(global_footnotes)
                merged.update(ch["footnotes"])
                ch["footnotes"] = merged

        if not toc:
            toc = [
                {"title": ch["title"], "chapter_index": i, "anchor": "", "children": []}
                for i, ch in enumerate(chapters)
            ]

        return ParsedBook(
            title=title or file_path.stem,
            author="、".join(authors) if authors else "",
            language=language,
            description=description,
            publisher=publisher,
            format="epub",
            default_rtl=default_rtl,
            default_vertical=default_vertical,
            cover_bytes=cover_bytes,
            cover_ext=cover_ext,
            chapters=chapters,
            toc=toc,
            word_count=total_words,
        )
