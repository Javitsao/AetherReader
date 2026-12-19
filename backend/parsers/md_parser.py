"""Pure-Python GFM Markdown parser with chapter splitting, syntax tokens, callouts, tables, and TOC."""

from __future__ import annotations

import html
import re
from pathlib import Path
from typing import Any

from backend.parsers import ParsedBook
from backend.parsers.sanitize import count_words, html_to_plain_text

_FENCE_RE = re.compile(r"^(?:```|~~~)\s*([A-Za-z0-9_+-]*).*$")
_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
_HR_RE = re.compile(r"^(?:[-*_]\s*){3,}$")
_UL_RE = re.compile(r"^[-*+]\s+(.*)$")
_OL_RE = re.compile(r"^(\d+)\.\s+(.*)$")
_TASK_RE = re.compile(r"^\[( |x|X)\]\s+(.*)$")
_TABLE_SEP_RE = re.compile(r"^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?$")

_CALLOUT_TITLES = {
    "NOTE": ("筆記", "note"),
    "TIP": ("提示", "tip"),
    "IMPORTANT": ("重點", "important"),
    "WARNING": ("注意", "warning"),
    "CAUTION": ("警告", "caution"),
}


def _render_inline(text: str, *, allow_images: bool = True) -> str:
    # Protect inline code first
    code_spans: list[str] = []

    def _stash_code(m: re.Match[str]) -> str:
        idx = len(code_spans)
        code_spans.append(f"<code>{html.escape(m.group(1))}</code>")
        return f"\x00CODE{idx}\x00"

    s = re.sub(r"`([^`]+)`", _stash_code, text)
    s = html.escape(s, quote=False)
    s = re.sub(r"&lt;br\s*/?&gt;", "<br>", s, flags=re.IGNORECASE)

    if allow_images:
        s = re.sub(
            r"!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)",
            lambda m: f'<img src="{html.escape(m.group(2), quote=True)}" alt="{html.escape(m.group(1), quote=True)}" loading="lazy">',
            s,
        )

    s = re.sub(
        r"\[([^\]]+)\]\(([^)\s]+)\)",
        lambda m: (
            f'<a href="{html.escape(m.group(2), quote=True)}" '
            f'{"target=\"_blank\" rel=\"noopener noreferrer\"" if m.group(2).startswith(("http://", "https://")) else ""}>'
            f"{m.group(1)}</a>"
        ),
        s,
    )
    # Footnote reference [^1]
    s = re.sub(
        r"\[\^([^\]]+)\]",
        lambda m: f'<a href="#fn-{html.escape(m.group(1), quote=True)}" data-aether-footnote="1" data-aether-ref-id="fn-{html.escape(m.group(1), quote=True)}"><sup>[{html.escape(m.group(1))}]</sup></a>',
        s,
    )
    s = re.sub(r"\*\*\*([^*]+)\*\*\*", r"<strong><em>\1</em></strong>", s)
    s = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", s)
    s = re.sub(r"__([^_]+)__", r"<strong>\1</strong>", s)
    s = re.sub(r"(?<!\*)\*([^*]+)\*(?!\*)", r"<em>\1</em>", s)
    s = re.sub(r"~~([^~]+)~~", r"<del>\1</del>", s)

    for idx, code_html in enumerate(code_spans):
        s = s.replace(f"\x00CODE{idx}\x00", code_html)
    return s


def _split_table_row(line: str) -> list[str]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    return [cell.strip() for cell in stripped.split("|")]


def markdown_to_html(md_text: str) -> tuple[str, list[dict[str, Any]], dict[str, str]]:
    """Convert Markdown text into HTML, heading metadata list, and footnote map."""
    lines = md_text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    footnotes: dict[str, str] = {}
    body_lines: list[str] = []
    for ln in lines:
        fn_m = re.match(r"^\[\^([^\]]+)\]:\s*(.+)$", ln)
        if fn_m:
            footnotes[f"fn-{fn_m.group(1).strip()}"] = fn_m.group(2).strip()
        else:
            body_lines.append(ln)

    out: list[str] = []
    headings: list[dict[str, Any]] = []
    i = 0
    n = len(body_lines)
    slug_counts: dict[str, int] = {}

    while i < n:
        ln = body_lines[i]
        stripped = ln.strip()

        if not stripped:
            i += 1
            continue

        # Fenced code block
        fm = _FENCE_RE.match(stripped)
        if fm:
            fence_tok = "~~~" if stripped.startswith("~~~") else "```"
            lang = fm.group(1).lower()
            i += 1
            code_lines: list[str] = []
            while i < n and not body_lines[i].strip().startswith(fence_tok):
                code_lines.append(body_lines[i])
                i += 1
            i += 1
            cls = f' class="language-{html.escape(lang)}"' if lang else ""
            out.append(f"<pre><code{cls}>{html.escape(chr(10).join(code_lines))}</code></pre>")
            continue

        # Heading
        hm = _HEADING_RE.match(stripped)
        if hm:
            lvl = len(hm.group(1))
            raw_title = hm.group(2).strip()
            base_slug = re.sub(r"[^\w\u4e00-\u9fff-]+", "-", raw_title.lower()).strip("-") or f"sec-{len(headings)}"
            cnt = slug_counts.get(base_slug, 0)
            slug_counts[base_slug] = cnt + 1
            anchor = f"{base_slug}-{cnt}" if cnt else base_slug
            headings.append({"level": lvl, "title": raw_title, "anchor": anchor})
            out.append(f'<h{lvl} id="{html.escape(anchor, quote=True)}">{_render_inline(raw_title)}</h{lvl}>')
            i += 1
            continue

        # Horizontal rule
        if _HR_RE.match(stripped):
            out.append("<hr>")
            i += 1
            continue

        # Blockquote / Callout
        if stripped.startswith(">"):
            bq_lines: list[str] = []
            while i < n and body_lines[i].strip().startswith(">"):
                bq_lines.append(re.sub(r"^>\s?", "", body_lines[i].lstrip()))
                i += 1
            first = bq_lines[0].strip() if bq_lines else ""
            cm = re.match(r"^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$", first, re.IGNORECASE)
            if cm:
                ctype = cm.group(1).upper()
                label, css_mod = _CALLOUT_TITLES[ctype]
                rest = ([cm.group(2)] if cm.group(2) else []) + bq_lines[1:]
                inner = "<br>".join(_render_inline(x) for x in rest if x.strip())
                out.append(f'<div class="callout callout-{css_mod}"><div class="callout-title">{label}</div><div class="callout-body">{inner}</div></div>')
            else:
                inner = "<br>".join(_render_inline(x) for x in bq_lines)
                out.append(f"<blockquote><p>{inner}</p></blockquote>")
            continue

        # GFM Table
        if "|" in stripped and i + 1 < n and _TABLE_SEP_RE.match(body_lines[i + 1].strip()):
            headers = _split_table_row(stripped)
            i += 2
            rows: list[list[str]] = []
            while i < n and "|" in body_lines[i] and body_lines[i].strip():
                rows.append(_split_table_row(body_lines[i]))
                i += 1
            ths = "".join(f"<th>{_render_inline(h)}</th>" for h in headers)
            trs = "".join(
                "<tr>" + "".join(f"<td>{_render_inline(c)}</td>" for c in r[: len(headers)]) + "</tr>"
                for r in rows
            )
            out.append(f'<div class="md-table-wrap"><table><thead><tr>{ths}</tr></thead><tbody>{trs}</tbody></table></div>')
            continue

        # Unordered list
        if _UL_RE.match(stripped):
            lis: list[str] = []
            while i < n:
                um = _UL_RE.match(body_lines[i].strip())
                if not um:
                    break
                content = um.group(1)
                tm = _TASK_RE.match(content)
                if tm:
                    checked = " checked" if tm.group(1).lower() == "x" else ""
                    lis.append(f'<li class="task-item"><input type="checkbox" disabled{checked}> {_render_inline(tm.group(2))}</li>')
                else:
                    lis.append(f"<li>{_render_inline(content)}</li>")
                i += 1
            out.append(f"<ul>{''.join(lis)}</ul>")
            continue

        # Ordered list
        if _OL_RE.match(stripped):
            lis = []
            while i < n:
                om = _OL_RE.match(body_lines[i].strip())
                if not om:
                    break
                lis.append(f"<li>{_render_inline(om.group(2))}</li>")
                i += 1
            out.append(f"<ol>{''.join(lis)}</ol>")
            continue

        # Paragraph
        para_lines: list[str] = []
        while i < n:
            cur = body_lines[i].strip()
            if (
                not cur
                or _FENCE_RE.match(cur)
                or _HEADING_RE.match(cur)
                or _HR_RE.match(cur)
                or cur.startswith(">")
                or _UL_RE.match(cur)
                or _OL_RE.match(cur)
            ):
                break
            para_lines.append(cur)
            i += 1
        out.append(f"<p>{_render_inline(' '.join(para_lines))}</p>")

    return "\n".join(out), headings, footnotes


def parse_markdown(file_path: Path, book_id: str) -> ParsedBook:
    """Parse a Markdown file into sections by top-level headings."""
    raw = file_path.read_text(encoding="utf-8", errors="replace")

    # Strip optional YAML frontmatter and extract title/author if present
    title = file_path.stem
    author = ""
    fm = re.match(r"^---\s*\n(.*?)\n---\s*\n", raw, flags=re.DOTALL)
    if fm:
        for line in fm.group(1).splitlines():
            if line.lower().startswith("title:"):
                title = line.split(":", 1)[1].strip().strip('"\'') or title
            elif line.lower().startswith("author:"):
                author = line.split(":", 1)[1].strip().strip('"\'')
        raw = raw[fm.end() :]

    # Split into chapters at H1/H2 boundaries if multiple headings exist
    lines = raw.splitlines()
    chunks: list[tuple[str, str]] = []
    cur_title = ""
    cur_buf: list[str] = []
    in_code = False
    for ln in lines:
        if ln.strip().startswith(("```", "~~~")):
            in_code = not in_code
        if not in_code:
            hm = re.match(r"^(#{1,2})\s+(.+?)\s*$", ln)
            if hm:
                if cur_buf and "".join(cur_buf).strip():
                    chunks.append((cur_title or title, "\n".join(cur_buf)))
                cur_title = hm.group(2).strip()
                if title == file_path.stem and len(hm.group(1)) == 1 and not chunks:
                    title = cur_title
                cur_buf = [ln]
                continue
        cur_buf.append(ln)
    if cur_buf:
        chunks.append((cur_title or title, "\n".join(cur_buf)))

    if not chunks:
        chunks = [(title, raw)]

    chapters: list[dict[str, Any]] = []
    toc: list[dict[str, Any]] = []
    total_words = 0
    all_footnotes: dict[str, str] = {}

    rendered_chunks = [markdown_to_html(body) for _, body in chunks]
    for _, _, fns in rendered_chunks:
        all_footnotes.update(fns)

    for idx, ((ch_title, _), (ch_html, headings, _)) in enumerate(zip(chunks, rendered_chunks)):
        plain = html_to_plain_text(ch_html)
        wc = count_words(plain)
        total_words += wc
        chapters.append(
            {
                "title": ch_title,
                "href": f"md-{idx}",
                "html_content": ch_html,
                "plain_text": plain,
                "footnotes": dict(all_footnotes),
                "word_count": wc,
            }
        )
        sub_toc = [
            {"title": h["title"], "chapter_index": idx, "anchor": h["anchor"], "children": []}
            for h in headings[1:]
            if h["level"] <= 3
        ]
        toc.append({"title": ch_title, "chapter_index": idx, "anchor": "", "children": sub_toc})

    return ParsedBook(
        title=title,
        author=author,
        format="md",
        chapters=chapters,
        toc=toc,
        word_count=total_words,
        prefs={"layout": "scroll", "vertical_mode": "off"},
    )
