"""TXT parser with intelligent CJK encoding detection (UTF-8/UTF-16/Big5/GB18030/SJIS) and chapter splitting."""

from __future__ import annotations

import html
import re
from pathlib import Path
from typing import Any

from backend.parsers import ParsedBook
from backend.parsers.sanitize import count_words

_COMMON_CJK = set(
    "的一是不了在人有我他這個們中來上大為和國地到以說時要就出會可也你對生能而子那得於著下自之年過發後作裡用道行所然家種事成方多經麼去法學如都同現當沒動面起看定天分還進好小部其些主樣理心她本前開但因只從想實日軍者意無力它與長把機十民第公此已工使情明性知全三又關點正業外將兩高間由問很最重並物手應戰向頭文體政美相見被利什二等產或新己制身果加西斯月話合回特代內信表化老給世位次度門任常先海通教兒原東聲提立及比員首神章回節卷"
    "这们为国说到时要会可对你生能而子得着自年过发后作里道行然家种事成方多经么去法学如都同现当没动面起看定天分还进好小部其些主样理心她本前开但因只从想实日军者意无力它与长把机十民第公此已工使情明性知全三又关点正业外将两高间由问很最重并物手应战向头文体政美相见被利什二等产或新己制身果加西斯月话合回特代内信表化老给世位次度门任常先海通教儿原东声提立及比员首神章回节卷"
    "，。！？、「」『』；："
)

_CHAPTER_HEADING_RE = re.compile(
    r"^(?:"
    r"第\s*[零〇一二三四五六七八九十百千萬兩0-9]+\s*[章回節卷部篇集話]"
    r"|(?:序章|序幕|楔子|前言|導言|引子|尾聲|後記|番外(?:篇)?)"
    r"|(?:Chapter|CHAPTER|Part|PART|Book|BOOK|Prologue|Epilogue)\s+[0-9IVXLC]+(?:\s*[:.\-—].*)?"
    r")(?:\s+.{0,80})?$"
)


def _score_decoded_text(text: str) -> float:
    sample = text[:16000]
    if not sample:
        return -1e9
    common_hits = sum(1 for ch in sample if ch in _COMMON_CJK)
    ascii_hits = sum(1 for ch in sample if ("a" <= ch <= "z") or ("A" <= ch <= "Z") or ch in " \n\r\t.,!?")
    replacements = sample.count("\ufffd")
    # Penalize CJK Extension / rare private-use / weird control chars
    weird = sum(1 for ch in sample if (0xE000 <= ord(ch) <= 0xF8FF) or (ord(ch) < 32 and ch not in "\n\r\t"))
    return common_hits * 3.0 + ascii_hits * 0.25 - replacements * 20.0 - weird * 5.0


def decode_txt_bytes(raw: bytes) -> str:
    """Detect encoding accurately across UTF-8, UTF-16, Big5 (CP950), GB18030, and Shift-JIS."""
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw[3:].decode("utf-8", errors="replace")
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16", errors="replace")

    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        pass

    candidates: list[tuple[float, str]] = []
    for enc in ("cp950", "gb18030", "shift_jis", "latin-1"):
        try:
            decoded = raw.decode(enc)
            candidates.append((_score_decoded_text(decoded), decoded))
        except UnicodeDecodeError:
            try:
                decoded = raw.decode(enc, errors="replace")
                candidates.append((_score_decoded_text(decoded) - 50.0, decoded))
            except Exception:
                continue

    if candidates:
        candidates.sort(key=lambda x: x[0], reverse=True)
        return candidates[0][1]
    return raw.decode("utf-8", errors="replace")


def _lines_to_html(title: str, lines: list[str]) -> tuple[str, str]:
    html_parts: list[str] = [f"<h2>{html.escape(title)}</h2>"]
    plain_parts: list[str] = [title]
    for line in lines:
        s = line.strip()
        if not s:
            continue
        html_parts.append(f"<p>{html.escape(s)}</p>")
        plain_parts.append(s)
    return "\n".join(html_parts), "\n\n".join(plain_parts)


def parse_txt(file_path: Path, book_id: str) -> ParsedBook:
    """Parse a TXT book with encoding auto-detection and automatic chapter splitting."""
    raw = file_path.read_bytes()
    text = decode_txt_bytes(raw).replace("\r\n", "\n").replace("\r", "\n")
    lines = text.split("\n")

    sections: list[tuple[str, list[str]]] = []
    cur_title = ""
    cur_lines: list[str] = []

    for line in lines:
        stripped = line.strip()
        if stripped and len(stripped) <= 64 and _CHAPTER_HEADING_RE.match(stripped):
            if cur_lines or cur_title:
                sections.append((cur_title or "序文", cur_lines))
            cur_title = stripped
            cur_lines = []
        else:
            cur_lines.append(line)

    if cur_lines or cur_title:
        sections.append((cur_title or file_path.stem, cur_lines))

    # Drop empty leading preface if only whitespace
    if len(sections) > 1 and not "".join(sections[0][1]).strip() and sections[0][0] == "序文":
        sections.pop(0)

    # Chunk very long un-chaptered sections (~12k chars per section) at paragraph boundaries
    final_sections: list[tuple[str, list[str]]] = []
    chunk_limit = 12000
    for sec_title, sec_lines in sections:
        char_len = sum(len(x) + 1 for x in sec_lines)
        if char_len <= chunk_limit * 1.4:
            final_sections.append((sec_title, sec_lines))
            continue
        part_idx = 1
        buf: list[str] = []
        buf_len = 0
        for ln in sec_lines:
            buf.append(ln)
            buf_len += len(ln) + 1
            if buf_len >= chunk_limit and not ln.strip():
                suffix = f" ({part_idx})" if part_idx > 1 else ""
                final_sections.append((f"{sec_title}{suffix}", buf))
                buf = []
                buf_len = 0
                part_idx += 1
        if buf:
            suffix = f" ({part_idx})" if part_idx > 1 else ""
            final_sections.append((f"{sec_title}{suffix}", buf))

    if not final_sections:
        final_sections = [(file_path.stem, ["（空白文件）"])]

    chapters: list[dict[str, Any]] = []
    toc: list[dict[str, Any]] = []
    total_words = 0

    for idx, (ch_title, ch_lines) in enumerate(final_sections):
        ch_html, ch_plain = _lines_to_html(ch_title, ch_lines)
        wc = count_words(ch_plain)
        total_words += wc
        chapters.append(
            {
                "title": ch_title,
                "href": f"txt-{idx}",
                "html_content": ch_html,
                "plain_text": ch_plain,
                "footnotes": {},
                "word_count": wc,
            }
        )
        toc.append({"title": ch_title, "chapter_index": idx, "anchor": "", "children": []})

    return ParsedBook(
        title=file_path.stem,
        format="txt",
        chapters=chapters,
        toc=toc,
        word_count=total_words,
    )
