"""DRM-free MOBI / AZW3 / PRC parser (PalmDB + PalmDOC LZ77 + HUFF/CDIC + EXTH + images)."""

from __future__ import annotations

import html
import re
import struct
from pathlib import Path
from typing import Any

from backend.parsers import ParsedBook
from backend.parsers.sanitize import count_words, html_to_plain_text, sanitize_html


def _decompress_palmdoc(data: bytes) -> bytes:
    out = bytearray()
    i = 0
    n = len(data)
    while i < n:
        b = data[i]
        i += 1
        if b == 0:
            out.append(0)
        elif 1 <= b <= 8:
            out.extend(data[i : i + b])
            i += b
        elif b <= 0x7F:
            out.append(b)
        elif b <= 0xBF:
            if i >= n:
                break
            pair = (b << 8) | data[i]
            i += 1
            dist = (pair >> 3) & 0x07FF
            length = (pair & 0x07) + 3
            if dist == 0 or dist > len(out):
                continue
            for _ in range(length):
                out.append(out[-dist])
        else:
            out.append(0x20)
            out.append(b ^ 0x80)
    return bytes(out)


class _HuffCDICDecoder:
    """Decompresses Mobipocket HUFF/CDIC compressed text records."""

    def __init__(self, huff_records: list[bytes]) -> None:
        if not huff_records or not huff_records[0].startswith(b"HUFF"):
            raise ValueError("無效的 HUFF 表頭。")
        huff = huff_records[0]
        off1, off2 = struct.unpack_from(">II", huff, 16)
        self.dict1 = [struct.unpack_from(">I", huff, off1 + i * 4)[0] for i in range(256)]
        self.dict2 = [struct.unpack_from(">I", huff, off2 + i * 4)[0] for i in range(64)]

        self.dictionary: list[tuple[bytes, int]] = []
        for cdic in huff_records[1:]:
            if not cdic.startswith(b"CDIC"):
                continue
            phrases, bits = struct.unpack_from(">II", cdic, 8)
            # Header size is 16 bytes
            count = min(phrases - len(self.dictionary), 1 << bits)
            for idx in range(count):
                entry_off = struct.unpack_from(">H", cdic, 16 + idx * 2)[0]
                abs_off = 16 + entry_off
                if abs_off + 2 > len(cdic):
                    continue
                blen = struct.unpack_from(">H", cdic, abs_off)[0]
                flag = blen & 0x8000
                slen = blen & 0x7FFF
                slice_bytes = cdic[abs_off + 2 : abs_off + 2 + slen]
                self.dictionary.append((slice_bytes, flag))

    def unpack(self, data: bytes) -> bytes:
        out = bytearray()
        bits_left = len(data) * 8
        padded = data + b"\x00" * 8
        bitpos = 0

        def _decode(pos: int, left: int, depth: int = 0) -> None:
            if depth > 32:
                return
            while left > 0:
                if pos > (len(padded) - 8) * 8:
                    break
                byte_idx = pos >> 3
                bit_shift = pos & 7
                val = struct.unpack_from(">Q", padded, byte_idx)[0]
                code = (val << bit_shift) & 0xFFFFFFFFFFFFFFFF
                # Extract top 32 bits
                top32 = code >> 32
                t1 = self.dict1[top32 >> 24]
                codelen = t1 & 0x1F
                term = t1 & 0x80
                maxcode = t1 >> 8
                if term == 0:
                    while top32 < self.dict2[(codelen - 1) * 2]:
                        codelen += 1
                        if codelen > 32:
                            return
                    maxcode = self.dict2[(codelen - 1) * 2 + 1]
                r = (maxcode - top32) >> (32 - codelen)
                if codelen <= 0 or left < codelen:
                    break
                pos += codelen
                left -= codelen
                if r >= len(self.dictionary):
                    continue
                s_bytes, flag = self.dictionary[r]
                if flag:
                    out.extend(s_bytes)
                else:
                    _decode(0, len(s_bytes) * 8, depth + 1)

        _decode(bitpos, bits_left)
        return bytes(out)


def _strip_trailing_entries(record: bytes, flags: int) -> bytes:
    num = len(record)
    for bit in range(15, 0, -1):
        if flags & (1 << bit):
            if num <= 0:
                break
            size = 0
            shift = 0
            pos = num - 1
            while pos >= 0:
                v = record[pos]
                size |= (v & 0x7F) << shift
                shift += 7
                pos -= 1
                if v & 0x80:
                    break
            if 0 < size <= num:
                num -= size
    if flags & 1 and num > 0:
        mb = (record[num - 1] & 0x03) + 1
        if mb <= num:
            num -= mb
    return record[:num]


def _detect_image_ext(data: bytes) -> str | None:
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


def parse_mobi(file_path: Path, book_id: str) -> ParsedBook:
    """Parse DRM-free MOBI, AZW3, or PRC e-book files."""
    raw = file_path.read_bytes()
    if len(raw) < 78:
        raise ValueError("檔案過小，非有效的 MOBI/AZW3 檔案。")

    palm_name = raw[:32].split(b"\x00", 1)[0].decode("utf-8", errors="ignore").strip()
    num_records = struct.unpack_from(">H", raw, 76)[0]
    if num_records < 2 or 78 + num_records * 8 > len(raw):
        raise ValueError("無效的 PalmDB 紀錄表。")

    offsets = [struct.unpack_from(">I", raw, 78 + i * 8)[0] for i in range(num_records)]
    records = [
        raw[offsets[i] : (offsets[i + 1] if i + 1 < num_records else len(raw))]
        for i in range(num_records)
    ]

    rec0 = records[0]
    if len(rec0) < 16:
        raise ValueError("無效的 PalmDOC 表頭。")

    compression, _unused, text_length, text_rec_count, _rec_size, encryption_type = struct.unpack_from(
        ">HHIIHH", rec0, 0
    )[:6] if len(rec0) >= 16 else (1, 0, 0, 0, 4096, 0)
    # Re-unpack exact PalmDOC 16-byte layout: >HHIHHH (2+2+4+2+2+2 + 2 = 16)
    compression = struct.unpack_from(">H", rec0, 0)[0]
    text_length = struct.unpack_from(">I", rec0, 4)[0]
    text_rec_count = struct.unpack_from(">H", rec0, 8)[0]
    encryption_type = struct.unpack_from(">H", rec0, 12)[0]

    if encryption_type != 0:
        raise ValueError("此 MOBI/AZW3 檔案受 DRM 版權保護加密，無法直接開啟。")

    encoding = "utf-8"
    title = palm_name or file_path.stem
    author = ""
    description = ""
    publisher = ""
    language = ""
    first_image_index = num_records
    huff_offset = 0
    huff_count = 0
    extra_flags = 0
    cover_rel_offset: int | None = None

    if len(rec0) >= 132 and rec0[16:20] == b"MOBI":
        mobi_header_len = struct.unpack_from(">I", rec0, 20)[0]
        text_enc_id = struct.unpack_from(">I", rec0, 28)[0]
        if text_enc_id == 1252:
            encoding = "cp1252"
        elif text_enc_id == 65001:
            encoding = "utf-8"

        if mobi_header_len >= 80:
            full_name_off, full_name_len = struct.unpack_from(">II", rec0, 84)
            if 0 < full_name_len < 1024 and full_name_off + full_name_len <= len(rec0):
                fn = rec0[full_name_off : full_name_off + full_name_len].decode(encoding, errors="replace").strip()
                if fn:
                    title = fn

        if mobi_header_len >= 100:
            first_image_index = struct.unpack_from(">I", rec0, 108)[0]
        if mobi_header_len >= 112:
            huff_offset, huff_count = struct.unpack_from(">II", rec0, 112)
        if mobi_header_len >= 228 and len(rec0) >= 244:
            extra_flags = struct.unpack_from(">H", rec0, 242)[0]

        exth_flags = struct.unpack_from(">I", rec0, 128)[0]
        exth_pos = 16 + mobi_header_len
        if (exth_flags & 0x40) and rec0[exth_pos : exth_pos + 4] == b"EXTH":
            exth_count = struct.unpack_from(">I", rec0, exth_pos + 8)[0]
            pos = exth_pos + 12
            for _ in range(exth_count):
                if pos + 8 > len(rec0):
                    break
                rtype, rlen = struct.unpack_from(">II", rec0, pos)
                if rlen < 8 or pos + rlen > len(rec0):
                    break
                payload = rec0[pos + 8 : pos + rlen]
                pos += rlen
                if rtype == 100 and not author:
                    author = payload.decode(encoding, errors="replace").strip()
                elif rtype == 101 and not publisher:
                    publisher = payload.decode(encoding, errors="replace").strip()
                elif rtype == 103 and not description:
                    description = payload.decode(encoding, errors="replace").strip()
                elif rtype == 503:
                    t503 = payload.decode(encoding, errors="replace").strip()
                    if t503:
                        title = t503
                elif rtype == 524 and not language:
                    language = payload.decode(encoding, errors="replace").strip()
                elif rtype == 201 and len(payload) == 4:
                    cover_rel_offset = struct.unpack_from(">I", payload, 0)[0]

    # Decompress text records
    huff_decoder = None
    if compression == 17480:
        if huff_offset and huff_offset + huff_count <= len(records):
            huff_decoder = _HuffCDICDecoder(records[huff_offset : huff_offset + huff_count])
        else:
            raise ValueError("HUFF/CDIC 壓縮表缺失，無法解壓此檔案。")

    raw_html_chunks: list[bytes] = []
    max_text_rec = min(text_rec_count, len(records) - 1)
    for idx in range(1, max_text_rec + 1):
        rec = _strip_trailing_entries(records[idx], extra_flags) if extra_flags else records[idx]
        if compression == 1:
            raw_html_chunks.append(rec)
        elif compression == 2:
            raw_html_chunks.append(_decompress_palmdoc(rec))
        elif compression == 17480 and huff_decoder is not None:
            raw_html_chunks.append(huff_decoder.unpack(rec))
        else:
            raise ValueError(f"不支援的 MOBI 壓縮格式 ({compression})。")

    html_bytes = b"".join(raw_html_chunks)
    if text_length and len(html_bytes) > text_length:
        html_bytes = html_bytes[:text_length]
    decoded_html = html_bytes.decode(encoding, errors="replace")

    # Extract embedded images
    extra_assets: dict[str, bytes] = {}
    recindex_map: dict[int, str] = {}
    cover_bytes: bytes | None = None
    cover_ext = "png"

    if 0 < first_image_index < len(records):
        for rel_i, rec_idx in enumerate(range(first_image_index, len(records)), start=1):
            blob = records[rec_idx]
            ext = _detect_image_ext(blob)
            if not ext:
                continue
            name = f"img_{rel_i}.{ext}"
            extra_assets[name] = blob
            recindex_map[rel_i] = name
            if cover_rel_offset is not None and (rel_i - 1) == cover_rel_offset:
                cover_bytes = blob
                cover_ext = ext
            elif cover_bytes is None:
                cover_bytes = blob
                cover_ext = ext

    # Rewrite <img recindex="00001"> or kindle:embed references
    def _rewrite_recindex(m: re.Match[str]) -> str:
        full_tag = m.group(0)
        rm = re.search(r'recindex=["\']?(\d+)["\']?', full_tag, flags=re.IGNORECASE)
        if rm:
            idx_num = int(rm.group(1))
            asset_name = recindex_map.get(idx_num)
            if asset_name:
                return re.sub(
                    r"<img\b",
                    f'<img src="/api/books/{book_id}/asset/{asset_name}"',
                    full_tag,
                    count=1,
                    flags=re.IGNORECASE,
                )
        return full_tag

    decoded_html = re.sub(r"<img\b[^>]*>", _rewrite_recindex, decoded_html, flags=re.IGNORECASE)

    # Split into chapters at <mbp:pagebreak/> or major headings
    raw_sections = re.split(r"<mbp:pagebreak\s*/?>", decoded_html, flags=re.IGNORECASE)
    if len(raw_sections) <= 1:
        raw_sections = re.split(r"(?=<h[12]\b)", decoded_html, flags=re.IGNORECASE)

    sections = [s.strip() for s in raw_sections if s and s.strip()]
    if not sections:
        sections = [decoded_html or "<p>（空白內容）</p>"]

    chapters: list[dict[str, Any]] = []
    toc: list[dict[str, Any]] = []
    total_words = 0

    for idx, sec_html in enumerate(sections):
        san = sanitize_html(sec_html, book_id)
        if not san["plain_text"] and "<img" not in san["html_content"].lower():
            continue
        hm = re.search(r"<h[1-3][^>]*>(.*?)</h[1-3]>", sec_html, flags=re.IGNORECASE | re.DOTALL)
        ch_title = html.unescape(re.sub(r"<[^>]+>", "", hm.group(1))).strip() if hm else f"第 {len(chapters) + 1} 節"
        ch_idx = len(chapters)
        total_words += san["word_count"]
        chapters.append(
            {
                "title": ch_title[:120] or f"第 {ch_idx + 1} 節",
                "href": f"mobi-{ch_idx}",
                "html_content": san["html_content"],
                "plain_text": san["plain_text"],
                "footnotes": san["footnotes"],
                "word_count": san["word_count"],
            }
        )
        toc.append({"title": ch_title[:120] or f"第 {ch_idx + 1} 節", "chapter_index": ch_idx, "anchor": "", "children": []})

    if not chapters:
        plain = html_to_plain_text(decoded_html)
        chapters = [
            {
                "title": title,
                "href": "mobi-0",
                "html_content": sanitize_html(decoded_html, book_id)["html_content"],
                "plain_text": plain,
                "footnotes": {},
                "word_count": count_words(plain),
            }
        ]
        toc = [{"title": title, "chapter_index": 0, "anchor": "", "children": []}]
        total_words = chapters[0]["word_count"]

    ext_fmt = file_path.suffix.lstrip(".").lower()
    if ext_fmt not in ("mobi", "azw3", "prc"):
        ext_fmt = "mobi"

    return ParsedBook(
        title=title,
        author=author,
        language=language,
        description=description,
        publisher=publisher,
        format=ext_fmt,
        cover_bytes=cover_bytes,
        cover_ext=cover_ext,
        chapters=chapters,
        toc=toc,
        word_count=total_words,
        extra_assets=extra_assets,
    )
