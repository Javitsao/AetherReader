"""HTML sanitization, relative asset rewriting, footnote extraction, and word counting."""

from __future__ import annotations

import html
import posixpath
import re
import urllib.parse
from html.parser import HTMLParser
from typing import Any

_WORD_TOKEN_RE = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]|[A-Za-z0-9_]+")
_WHITESPACE_RE = re.compile(r"[ \t\r\f\v]+")
_MULTI_NL_RE = re.compile(r"\n{3,}")

_VOID_TAGS = frozenset({
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
})

_DROP_SUBTREE_TAGS = frozenset({
    "script", "style", "iframe", "object", "embed", "applet", "form",
    "noscript", "head", "title", "meta", "link", "base",
})

_SAFE_ATTRS = frozenset({
    "id", "class", "src", "href", "alt", "title", "colspan", "rowspan",
    "width", "height", "dir", "lang", "role", "start", "type",
    "epub:type", "xlink:href", "viewbox", "d", "fill", "stroke",
    "stroke-width", "cx", "cy", "r", "x", "y", "x1", "y1", "x2", "y2",
    "points", "preserveaspectratio",
})


def count_words(text: str) -> int:
    """Count CJK characters individually plus Latin/numeric word tokens."""
    if not text:
        return 0
    return len(_WORD_TOKEN_RE.findall(text))


def normalize_zip_relpath(base_dir: str, rel_url: str) -> str:
    """Resolve a relative path inside an archive cleanly without traversal."""
    path_only = rel_url.split("#", 1)[0].split("?", 1)[0]
    path_only = urllib.parse.unquote(path_only).replace("\\", "/").strip()
    if not path_only:
        return ""
    if path_only.startswith("/"):
        joined = path_only.lstrip("/")
    elif base_dir:
        joined = posixpath.join(base_dir, path_only)
    else:
        joined = path_only
    norm = posixpath.normpath(joined)
    while norm.startswith("../"):
        norm = norm[3:]
    if norm == ".":
        return ""
    return norm


def _is_unsafe_url(url: str) -> bool:
    low = url.strip().lower()
    if not low:
        return False
    if low.startswith(("javascript:", "vbscript:", "data:text/html")):
        return True
    return False


_ATTR_CASE_MAP = {
    "viewbox": "viewBox",
    "preserveaspectratio": "preserveAspectRatio",
}


class _SanitizingExtractor(HTMLParser):
    def __init__(
        self,
        book_id: str,
        base_dir: str,
        href_to_chapter: dict[str, int],
        asset_prefix: str,
    ) -> None:
        super().__init__(convert_charrefs=False)
        self.book_id = book_id
        self.base_dir = base_dir
        self.href_to_chapter = href_to_chapter
        self.asset_prefix = asset_prefix
        self.out: list[str] = []
        self.plain_parts: list[str] = []
        self.drop_depth = 0
        self.has_body = False
        self.inside_body = False
        self.footnotes: dict[str, str] = {}
        self._fn_capture_id: str | None = None
        self._fn_depth = 0
        self._fn_buf: list[str] = []

    def _rewrite_attr(self, tag: str, name: str, val: str | None) -> tuple[str, str] | None:
        lname = name.lower()
        if lname.startswith("on"):
            return None
        if lname not in _SAFE_ATTRS and not lname.startswith("data-aether-"):
            return None
        if val is None:
            return (lname, "")

        clean_val = val.strip()
        if lname in ("src", "poster", "xlink:href") or (lname == "href" and tag == "image"):
            if _is_unsafe_url(clean_val):
                return None
            if clean_val.startswith(("http://", "https://", "data:image/", "/api/books/", self.asset_prefix)):
                return (lname, clean_val)
            rel = normalize_zip_relpath(self.base_dir, clean_val)
            if not rel:
                return None
            encoded = urllib.parse.quote(rel, safe="/")
            return (lname, f"{self.asset_prefix}{encoded}")

        if lname == "href" and tag == "a":
            if _is_unsafe_url(clean_val):
                return None
            if clean_val.startswith(("http://", "https://", "mailto:")):
                return ("href", clean_val)
            # Internal anchor or chapter link
            target_file, _, anchor = clean_val.partition("#")
            if not target_file:
                return ("href", f"#{anchor}")
            rel = normalize_zip_relpath(self.base_dir, target_file)
            ch_idx = self.href_to_chapter.get(rel)
            if ch_idx is None:
                ch_idx = self.href_to_chapter.get(rel.lower())
            if ch_idx is None:
                ch_idx = self.href_to_chapter.get(target_file)
            if ch_idx is None:
                ch_idx = self.href_to_chapter.get(target_file.lower())
            if ch_idx is not None:
                return ("href", f"#ch-{ch_idx}-{anchor}")
            return ("href", clean_val)

        return (_ATTR_CASE_MAP.get(lname, lname), clean_val)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        ltag = tag.lower()
        if ltag == "body":
            self.has_body = True
            self.inside_body = True
            return
        if ltag in ("html",):
            return
        if ltag in _DROP_SUBTREE_TAGS:
            if ltag not in _VOID_TAGS:
                self.drop_depth += 1
            return
        if self.drop_depth > 0:
            return

        attr_map = {k.lower(): (v or "") for k, v in attrs if k}
        # Detect footnote containers (<aside epub:type="footnote">, <div role="doc-footnote">, etc.)
        ep_type = attr_map.get("epub:type", "").lower()
        role = attr_map.get("role", "").lower()
        cls_low = attr_map.get("class", "").lower()
        elem_id = attr_map.get("id", "")
        if self._fn_capture_id is None and elem_id and (
            "footnote" in ep_type
            or "endnote" in ep_type
            or "footnote" in role
            or "footnote" in cls_low
            or elem_id.lower().startswith(("fn", "note", "endnote"))
        ) and ltag in ("aside", "div", "li", "section", "p"):
            self._fn_capture_id = elem_id
            self._fn_depth = 1
            self._fn_buf = []
        elif self._fn_capture_id is not None:
            self._fn_depth += 1

        rendered_attrs: list[str] = []
        extra_attrs: list[str] = []

        is_external_link = False
        for k, v in attrs:
            if not k:
                continue
            rewritten = self._rewrite_attr(ltag, k, v)
            if rewritten is None:
                continue
            rk, rv = rewritten
            if ltag == "a" and rk == "href":
                orig = (v or "").strip()
                if orig.startswith(("http://", "https://")):
                    is_external_link = True
                elif not orig.startswith("#") and not _is_unsafe_url(orig):
                    target_file, _, anchor = orig.partition("#")
                    rel = normalize_zip_relpath(self.base_dir, target_file)
                    ch_idx = self.href_to_chapter.get(rel)
                    if ch_idx is None:
                        ch_idx = self.href_to_chapter.get(rel.lower())
                    if ch_idx is None:
                        ch_idx = self.href_to_chapter.get(target_file)
                    if ch_idx is None:
                        ch_idx = self.href_to_chapter.get(target_file.lower())
                    if ch_idx is not None:
                        extra_attrs.append(f'data-aether-chapter="{ch_idx}"')
                        if anchor:
                            extra_attrs.append(f'data-aether-anchor="{html.escape(anchor, quote=True)}"')
                elif orig.startswith("#"):
                    anchor = orig[1:]
                    extra_attrs.append(f'data-aether-anchor="{html.escape(anchor, quote=True)}"')

            rendered_attrs.append(f'{rk}="{html.escape(rv, quote=True)}"')

        if ltag == "a":
            if is_external_link:
                extra_attrs.append('target="_blank" rel="noopener noreferrer"')
            href_orig = attr_map.get("href", "")
            _, _, anchor = href_orig.partition("#")
            if (
                "noteref" in ep_type
                or "noteref" in role
                or "noteref" in cls_low
                or "footnote" in cls_low
                or (anchor and anchor.lower().startswith(("fn", "note", "endnote", "ftn")))
            ):
                extra_attrs.append('data-aether-footnote="1"')
                if anchor:
                    extra_attrs.append(f'data-aether-ref-id="{html.escape(anchor, quote=True)}"')

        all_attrs = rendered_attrs + extra_attrs
        attr_str = (" " + " ".join(all_attrs)) if all_attrs else ""
        if ltag in _VOID_TAGS:
            self.out.append(f"<{ltag}{attr_str}>")
            if ltag == "br":
                self.plain_parts.append("\n")
        else:
            self.out.append(f"<{ltag}{attr_str}>")

    def handle_endtag(self, tag: str) -> None:
        ltag = tag.lower()
        if ltag == "body":
            self.inside_body = False
            return
        if ltag == "html":
            return
        if ltag in _DROP_SUBTREE_TAGS:
            if ltag not in _VOID_TAGS and self.drop_depth > 0:
                self.drop_depth -= 1
            return
        if self.drop_depth > 0 or ltag in _VOID_TAGS:
            return

        if self._fn_capture_id is not None:
            self._fn_depth -= 1
            if self._fn_depth <= 0:
                fn_text = _WHITESPACE_RE.sub(" ", "".join(self._fn_buf)).strip()
                if fn_text:
                    self.footnotes[self._fn_capture_id] = fn_text
                self._fn_capture_id = None
                self._fn_buf = []

        self.out.append(f"</{ltag}>")
        if ltag in ("p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "tr", "section"):
            self.plain_parts.append("\n")
        elif ltag in ("td", "th", "dt", "dd"):
            self.plain_parts.append(" ")

    def handle_data(self, data: str) -> None:
        if self.drop_depth > 0:
            return
        self.out.append(html.escape(data, quote=False))
        self.plain_parts.append(data)
        if self._fn_capture_id is not None:
            self._fn_buf.append(data)

    def handle_entityref(self, name: str) -> None:
        if self.drop_depth > 0:
            return
        ent = f"&{name};"
        self.out.append(ent)
        decoded = html.unescape(ent)
        self.plain_parts.append(decoded)
        if self._fn_capture_id is not None:
            self._fn_buf.append(decoded)

    def handle_charref(self, name: str) -> None:
        if self.drop_depth > 0:
            return
        ent = f"&#{name};"
        self.out.append(ent)
        decoded = html.unescape(ent)
        self.plain_parts.append(decoded)
        if self._fn_capture_id is not None:
            self._fn_buf.append(decoded)


def sanitize_html(
    raw_html: str,
    book_id: str,
    *,
    base_dir: str = "",
    href_to_chapter: dict[str, int] | None = None,
) -> dict[str, Any]:
    """Sanitize HTML fragment/document, rewrite assets, extract footnotes and plain text."""
    # Strip XML declaration / DOCTYPE before feeding parser
    cleaned = re.sub(r"<\?xml[^?]*\?>", "", raw_html, flags=re.IGNORECASE)
    cleaned = re.sub(r"<!DOCTYPE[^>]*>", "", cleaned, flags=re.IGNORECASE)

    # Extract <body> inner content if present so <head> junk doesn't leak before <body>
    body_match = re.search(r"<body[^>]*>(.*)</body>", cleaned, flags=re.IGNORECASE | re.DOTALL)
    if body_match:
        cleaned = body_match.group(1)

    parser = _SanitizingExtractor(
        book_id=book_id,
        base_dir=base_dir,
        href_to_chapter=href_to_chapter or {},
        asset_prefix=f"/api/books/{book_id}/asset/",
    )
    parser.feed(cleaned)
    parser.close()

    html_out = "".join(parser.out).strip()
    plain = "".join(parser.plain_parts)
    plain = _MULTI_NL_RE.sub("\n\n", plain).strip()
    return {
        "html_content": html_out,
        "plain_text": plain,
        "footnotes": parser.footnotes,
        "word_count": count_words(plain),
    }


def html_to_plain_text(raw_html: str) -> str:
    """Convert small HTML fragment to clean plain text."""
    res = sanitize_html(raw_html, "tmp")
    return res["plain_text"]
