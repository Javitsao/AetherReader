/**
 * Annotations — TreeWalker Text-Quote Highlighter, Selection Pill, Margin Inspector & Export.
 */

import { IS_NATIVE, api, authHeaders, escapeHtml, nativeCall, showInputDialog, showToast } from "./api.js";
import { state } from "./state.js";

let _jumpToChapterFn = async () => {};
let _jumpToMediaPageFn = async () => {};
let _openAiWithSelectionFn = () => {};
let _updateTimelineMarkersFn = () => {};
let _scrollToElementFn = () => {};
let _pendingSelection = null;

export function registerAnnotationCallbacks({
  jumpToChapter,
  jumpToMediaPage,
  openAiWithSelection,
  updateTimelineMarkers,
  scrollToElement,
}) {
  if (jumpToChapter) _jumpToChapterFn = jumpToChapter;
  if (jumpToMediaPage) _jumpToMediaPageFn = jumpToMediaPage;
  if (openAiWithSelection) _openAiWithSelectionFn = openAiWithSelection;
  if (updateTimelineMarkers) _updateTimelineMarkersFn = updateTimelineMarkers;
  if (scrollToElement) _scrollToElementFn = scrollToElement;
}

/**
 * Build a flat character offset index of all text nodes inside container, skipping non-content tags.
 */
function buildTextIndex(container) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest("script, style, svg, .mermaid-diagram-wrap, .scroll-chapter-nav")) return NodeFilter.FILTER_REJECT;
      if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const segments = [];
  const parts = [];
  let cursor = 0;
  let n;
  while ((n = walker.nextNode())) {
    const len = n.nodeValue.length;
    segments.push({ node: n, start: cursor, end: cursor + len });
    parts.push(n.nodeValue);
    cursor += len;
  }
  return { fullText: parts.join(""), segments };
}

function findQuotePosition(fullText, exact, prefix, suffix) {
  if (!exact) return { index: -1, length: 0 };
  let idx = fullText.indexOf(exact);
  let matchLen = exact.length;
  if (idx < 0 && /[\r\n]/.test(exact)) {
    const compact = exact.replace(/[\r\n]+/g, "");
    idx = fullText.indexOf(compact);
    if (idx >= 0) matchLen = compact.length;
  }
  if (idx < 0) return { index: -1, length: 0 };
  if (!prefix && !suffix) return { index: idx, length: matchLen };

  const needle = fullText.slice(idx, idx + matchLen);
  let bestIdx = idx;
  let bestScore = -1;
  let probe = 0;
  while (probe < fullText.length) {
    const found = fullText.indexOf(needle, probe);
    if (found < 0) break;
    let score = 0;
    if (prefix) {
      const before = fullText.slice(Math.max(0, found - prefix.length), found);
      if (before === prefix) score += 10;
      else if (before.endsWith(prefix.slice(-8))) score += 4;
    }
    if (suffix) {
      const after = fullText.slice(found + matchLen, found + matchLen + suffix.length);
      if (after === suffix) score += 10;
      else if (after.startsWith(suffix.slice(0, 8))) score += 4;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = found;
    }
    probe = found + 1;
  }
  return { index: bestIdx, length: matchLen };
}

function wrapCharRange(segments, startChar, endChar, tagCreator) {
  const created = [];
  // Iterate backwards so splitting text nodes never invalidates earlier offsets
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    if (seg.end <= startChar || seg.start >= endChar) continue;
    const localStart = Math.max(0, startChar - seg.start);
    const localEnd = Math.min(seg.node.nodeValue.length, endChar - seg.start);
    if (localEnd <= localStart) continue;

    const targetNode = seg.node;
    const range = document.createRange();
    range.setStart(targetNode, localStart);
    range.setEnd(targetNode, localEnd);
    const mark = tagCreator();
    try {
      range.surroundContents(mark);
      created.push(mark);
    } catch {
      // Skip overlapping DOM boundary cleanly
    }
  }
  return created.reverse();
}

function applyHighlightsToScope(container, chapterIndex) {
  const chapterHls = (state.highlights || []).filter(
    (h) => Number(h.chapter_index) === Number(chapterIndex)
  );
  for (const hl of chapterHls) {
    const { fullText, segments } = buildTextIndex(container);
    const { index: start, length: matchLen } = findQuotePosition(fullText, hl.exact_text, hl.prefix, hl.suffix);
    if (start < 0 || matchLen <= 0) continue;
    const end = start + matchLen;
    const marks = wrapCharRange(segments, start, end, () => {
      const m = document.createElement("mark");
      m.className = "aether-hl";
      m.dataset.hlId = hl.id;
      m.dataset.color = hl.color || "cyan";
      if (hl.note) m.title = hl.note;
      m.addEventListener("click", (e) => {
        e.stopPropagation();
        openInspectorTab("notes");
      });
      return m;
    });
    if (marks.length) marks[0].id = `hl-${hl.id}`;
  }
}

export function applyHighlightsToDOM(container) {
  if (!container || !state.activeBook) return;
  if (state.isContinuousScroll) {
    const sections = container.querySelectorAll(".continuous-chapter[data-chapter-index]");
    if (sections.length) {
      sections.forEach((sec) => applyHighlightsToScope(sec, Number(sec.getAttribute("data-chapter-index"))));
      return;
    }
  }
  applyHighlightsToScope(container, state.currentChapter);
}

export function flashTextInDOM(container, query) {
  document.querySelectorAll("mark.aether-search-flash").forEach((m) => {
    const p = m.parentNode;
    m.replaceWith(document.createTextNode(m.textContent || ""));
    p?.normalize();
  });
  if (!container || !query) return null;
  const { fullText, segments } = buildTextIndex(container);
  const idx = fullText.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return null;
  const marks = wrapCharRange(segments, idx, idx + query.length, () => {
    const m = document.createElement("mark");
    m.className = "aether-search-flash";
    return m;
  });
  return marks[0] || null;
}

export function hideSelectionPill() {
  document.getElementById("selection-pill")?.classList.add("hidden");
  _pendingSelection = null;
}

function showSelectionPillForCurrentSelection() {
  const flow = document.getElementById("reader-flow");
  const pill = document.getElementById("selection-pill");
  if (!flow || !pill || state.view !== "reader") return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    hideSelectionPill();
    return;
  }
  const range = sel.getRangeAt(0);
  if (!flow.contains(range.commonAncestorContainer)) {
    hideSelectionPill();
    return;
  }
  const text = sel.toString().trim();
  if (!text) {
    hideSelectionPill();
    return;
  }

  // Compute exact prefix/suffix context from the active section or flow
  const secEl =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer.closest(".continuous-chapter[data-chapter-index]")
      : range.startContainer.parentElement?.closest(".continuous-chapter[data-chapter-index]");
  const scope = state.isContinuousScroll && secEl ? secEl : flow;
  const chapterIdx =
    state.isContinuousScroll && secEl ? Number(secEl.getAttribute("data-chapter-index")) : state.currentChapter;

  const { fullText, segments } = buildTextIndex(scope);
  let firstChar = -1;
  let lastChar = -1;
  for (const seg of segments) {
    const len = seg.node.nodeValue.length;
    if (!len) continue;
    let cmpStart;
    let cmpEnd;
    try {
      cmpStart = range.comparePoint(seg.node, 0);
      cmpEnd = range.comparePoint(seg.node, len);
    } catch {
      continue;
    }
    if (cmpEnd < 0 || cmpStart > 0) continue;
    const sOff = seg.node === range.startContainer ? range.startOffset : 0;
    const eOff = seg.node === range.endContainer ? range.endOffset : len;
    if (eOff <= sOff) continue;
    if (firstChar < 0) firstChar = seg.start + sOff;
    lastChar = seg.start + eOff;
  }

  let canonicalText = text;
  let exactStart = -1;
  let exactEnd = -1;
  if (firstChar >= 0 && lastChar > firstChar) {
    const rawSlice = fullText.slice(firstChar, lastChar);
    const leadWs = rawSlice.length - rawSlice.trimStart().length;
    const trailWs = rawSlice.length - rawSlice.trimEnd().length;
    if (firstChar + leadWs < lastChar - trailWs) {
      exactStart = firstChar + leadWs;
      exactEnd = lastChar - trailWs;
      canonicalText = fullText.slice(exactStart, exactEnd);
    }
  }
  if (exactStart < 0) {
    exactStart = fullText.indexOf(text);
    exactEnd = exactStart >= 0 ? exactStart + text.length : -1;
  }

  const prefix = exactStart >= 0 ? fullText.slice(Math.max(0, exactStart - 28), exactStart) : "";
  const suffix = exactEnd >= 0 ? fullText.slice(exactEnd, exactEnd + 28) : "";

  _pendingSelection = { exact_text: canonicalText, prefix, suffix, chapter_index: chapterIdx, scope };

  const rect = range.getBoundingClientRect();
  const x = Math.max(170, Math.min(window.innerWidth - 170, rect.left + rect.width / 2));
  const topbarBottom = document.getElementById("hud-topbar")?.getBoundingClientRect().bottom || 60;
  const placeBelow = rect.top - 48 < topbarBottom + 6;
  pill.classList.toggle("is-below", placeBelow);
  const y = placeBelow
    ? Math.min(window.innerHeight - 52, rect.bottom + 10)
    : Math.max(topbarBottom + 52, rect.top - 10);
  pill.style.left = `${x}px`;
  pill.style.top = `${y}px`;
  pill.classList.remove("hidden");
}

async function createHighlightFromSelection(color, note = "") {
  if (!_pendingSelection || !state.activeBook) return;
  const selData = _pendingSelection;
  const chIdx = selData.chapter_index ?? state.currentChapter;
  const res = await api(`/api/books/${state.activeBook.id}/highlights`, {
    method: "POST",
    body: {
      chapter_index: chIdx,
      exact_text: selData.exact_text,
      prefix: selData.prefix,
      suffix: selData.suffix,
      color,
      note,
    },
  });
  state.highlights.push(res.highlight);
  window.getSelection()?.removeAllRanges();
  hideSelectionPill();

  // Re-apply cleanly onto DOM
  const scope = selData.scope?.isConnected ? selData.scope : document.getElementById("reader-flow");
  if (scope) {
    const { fullText, segments } = buildTextIndex(scope);
    const { index: start, length: matchLen } = findQuotePosition(
      fullText,
      res.highlight.exact_text,
      res.highlight.prefix,
      res.highlight.suffix
    );
    if (start >= 0 && matchLen > 0) {
      const marks = wrapCharRange(segments, start, start + matchLen, () => {
        const m = document.createElement("mark");
        m.className = "aether-hl";
        m.dataset.hlId = res.highlight.id;
        m.dataset.color = res.highlight.color;
        if (res.highlight.note) m.title = res.highlight.note;
        m.addEventListener("click", (e) => {
          e.stopPropagation();
          openInspectorTab("notes");
        });
        return m;
      });
      if (marks.length) marks[0].id = `hl-${res.highlight.id}`;
    }
  }
  _updateTimelineMarkersFn();
  if (!document.getElementById("inspector-drawer")?.classList.contains("hidden")) {
    renderInspector();
  }
  showToast(note ? "已新增劃線與筆記" : "已加入劃線");
}

export function openInspectorTab(tab) {
  state.inspectorTab = tab;
  document.getElementById("xray-drawer")?.classList.add("hidden");
  document.getElementById("ai-drawer")?.classList.add("hidden");
  document.getElementById("tuner-popover")?.classList.add("hidden");
  document.getElementById("footnote-popover")?.classList.add("hidden");
  state.tunerAnchor = null;
  const drawer = document.getElementById("inspector-drawer");
  drawer?.classList.remove("hidden");
  document.querySelectorAll("#inspector-drawer .drawer-tabs .chip").forEach((c) => {
    c.classList.toggle("is-active", c.getAttribute("data-tab") === tab);
  });
  renderInspector();
}

export function renderInspector() {
  const body = document.getElementById("inspector-body");
  if (!body || !state.activeBook) return;
  const tab = state.inspectorTab;

  if (tab === "toc") {
    const nodes = state.toc || [];
    if (!nodes.length) {
      body.innerHTML = `<div style="color:var(--text-muted);font-size:13px;">本書無目錄索引。</div>`;
      return;
    }
    const renderNodes = (items, depth = 0) =>
      items
        .map((it) => {
          const isCur = Number(it.chapter_index) === Number(state.currentChapter);
          const pad = 10 + depth * 14;
          const badge = it.page ? `p.${it.page}` : "";
          const kids = it.children?.length ? renderNodes(it.children, depth + 1) : "";
          return `
            <button class="toc-node-btn ${isCur ? "is-current" : ""}" style="padding-left:${pad}px;"
              data-toc-ch="${it.chapter_index ?? 0}" data-toc-page="${it.page || ""}" data-toc-anchor="${escapeHtml(it.anchor || "")}">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(it.title)}</span>
              <span style="font-family:var(--font-mono);font-size:11px;color:var(--text-muted);">${badge}</span>
            </button>
            ${kids}
          `;
        })
        .join("");

    body.innerHTML = renderNodes(nodes);
    body.querySelectorAll("[data-toc-ch]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const page = btn.getAttribute("data-toc-page");
        if (state.activeBook.format === "pdf" || state.activeBook.format === "cbz") {
          const pNum = Number(page || Number(btn.getAttribute("data-toc-ch")) + 1);
          await _jumpToMediaPageFn(pNum);
        } else {
          await _jumpToChapterFn(Number(btn.getAttribute("data-toc-ch")), btn.getAttribute("data-toc-anchor"));
        }
      });
    });
    return;
  }

  if (tab === "notes") {
    if (!state.highlights.length) {
      body.innerHTML = `<div style="color:var(--text-muted);font-size:13px;line-height:1.6;">尚未建立劃線或筆記。反白選取書中文字即可立即劃線、註記或讓 AI 解析。</div>`;
      return;
    }
    body.innerHTML = state.highlights
      .map((hl) => {
        const chTitle = state.chaptersSummary[hl.chapter_index]?.title || `第 ${hl.chapter_index + 1} 節`;
        return `
          <div class="note-card" data-jump-hl="${escapeHtml(hl.id)}" data-hl-ch="${hl.chapter_index}">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11px;color:var(--text-muted);">
              <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(chTitle)}</span>
              <div style="display:flex;gap:6px;flex-shrink:0;">
                <button class="chip" data-edit-note="${escapeHtml(hl.id)}" style="height:22px;font-size:11px;">筆記</button>
                <button class="chip" data-del-hl="${escapeHtml(hl.id)}" style="height:22px;font-size:11px;">刪除</button>
              </div>
            </div>
            <div class="note-quote" style="border-color:var(--hl-${escapeHtml(hl.color)}-line);">${escapeHtml(hl.exact_text)}</div>
            ${hl.note ? `<div style="font-size:12.5px;color:var(--text-primary);background:var(--bg-hover);padding:8px 10px;border-radius:8px;">${escapeHtml(hl.note)}</div>` : ""}
          </div>
        `;
      })
      .join("");

    body.querySelectorAll("[data-jump-hl]").forEach((card) => {
      card.addEventListener("click", async (e) => {
        if (e.target.closest("button")) return;
        const ch = Number(card.getAttribute("data-hl-ch"));
        const id = card.getAttribute("data-jump-hl");
        const existingMark = document.getElementById(`hl-${id}`);
        if (state.isContinuousScroll && existingMark) {
          state.currentChapter = ch;
          _scrollToElementFn(existingMark);
          return;
        }
        if (ch !== state.currentChapter) {
          await _jumpToChapterFn(ch, "");
        }
        const mark = document.getElementById(`hl-${id}`);
        if (mark) _scrollToElementFn(mark);
      });
    });

    body.querySelectorAll("[data-edit-note]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-edit-note");
        const cur = state.highlights.find((h) => h.id === id);
        const nextNote = await showInputDialog({
          title: "編輯劃線筆記",
          message: cur?.exact_text ? `「${cur.exact_text.slice(0, 60)}${cur.exact_text.length > 60 ? "…" : ""}」` : "",
          defaultValue: cur?.note || "",
          placeholder: "輸入心得或註記…",
          confirmLabel: "儲存筆記",
        });
        if (nextNote === null) return;
        const res = await api(`/api/highlights/${id}`, { method: "PATCH", body: { note: nextNote } });
        if (cur) cur.note = res.highlight.note;
        document.querySelectorAll(`mark[data-hl-id="${id}"]`).forEach((m) => {
          if (res.highlight.note) m.title = res.highlight.note;
          else m.removeAttribute("title");
        });
        renderInspector();
        showToast("筆記已更新");
      });
    });

    body.querySelectorAll("[data-del-hl]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-del-hl");
        await api(`/api/highlights/${id}`, { method: "DELETE" });
        state.highlights = state.highlights.filter((h) => h.id !== id);
        document.querySelectorAll(`mark[data-hl-id="${id}"]`).forEach((m) => {
          m.replaceWith(document.createTextNode(m.textContent));
        });
        renderInspector();
        _updateTimelineMarkersFn();
        showToast("已移除劃線");
      });
    });
    return;
  }

  // Bookmarks tab
  if (!state.bookmarks.length) {
    body.innerHTML = `<div style="color:var(--text-muted);font-size:13px;">尚無書籤。按 <b>B</b> 或點擊頂部書籤圖示即可快速加入。</div>`;
    return;
  }
  body.innerHTML = state.bookmarks
    .map((bm) => {
      const pct = Math.round((bm.offset_ratio || 0) * 100);
      return `
        <div class="note-card" data-jump-bm="${escapeHtml(bm.id)}">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span style="font-size:13px;font-weight:600;">${escapeHtml(bm.label || `第 ${bm.chapter_index + 1} 節`)}</span>
            <button class="chip" data-del-bm="${escapeHtml(bm.id)}" style="height:22px;font-size:11px;">刪除</button>
          </div>
          <div style="font-size:11.5px;color:var(--text-muted);">${state.activeBook.format === "pdf" || state.activeBook.format === "cbz" ? `第 ${bm.page_num} 頁` : `進度 ${pct}%`} · ${escapeHtml(bm.created_at.slice(0, 10))}</div>
          ${bm.excerpt ? `<div style="font-size:12.5px;color:var(--text-secondary);">${escapeHtml(bm.excerpt)}</div>` : ""}
        </div>
      `;
    })
    .join("");

  body.querySelectorAll("[data-jump-bm]").forEach((card) => {
    card.addEventListener("click", async (e) => {
      if (e.target.closest("button")) return;
      const bm = state.bookmarks.find((x) => x.id === card.getAttribute("data-jump-bm"));
      if (!bm) return;
      if (state.activeBook.format === "pdf" || state.activeBook.format === "cbz") {
        await _jumpToMediaPageFn(bm.page_num || 1);
      } else if (state.isContinuousScroll) {
        await _jumpToChapterFn(bm.chapter_index, "", bm.offset_ratio, { fromDocRatio: true });
      } else {
        await _jumpToChapterFn(bm.chapter_index, "", bm.offset_ratio);
      }
    });
  });

  body.querySelectorAll("[data-del-bm]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-del-bm");
      await api(`/api/bookmarks/${id}`, { method: "DELETE" });
      state.bookmarks = state.bookmarks.filter((b) => b.id !== id);
      renderInspector();
      _updateTimelineMarkersFn();
      showToast("已移除書籤");
    });
  });
}

async function downloadExport(format) {
  if (!state.activeBook) return;
  const resp = await fetch(`/api/books/${state.activeBook.id}/export?format=${format}`, {
    credentials: "same-origin",
    headers: authHeaders(),
  });
  if (!resp.ok) {
    showToast("匯出失敗");
    return;
  }
  const ext = format === "json" ? "json" : "md";
  const filename = `${state.activeBook.title}_notes.${ext}`;
  const label = format === "json" ? "JSON" : "Obsidian Markdown";

  if (IS_NATIVE) {
    const content = await resp.text();
    const res = await nativeCall("saveTextFile", { filename, content });
    if (res && res.saved) {
      showToast(`已匯出 ${label} 筆記：${res.filename || filename}`);
    } else if (res && res.cancelled) {
      showToast("已取消匯出", 1800);
    } else if (res && res.error) {
      showToast(`匯出失敗：${res.error}`);
    } else {
      showToast("無法喚起存檔視窗，請於一般瀏覽器模式匯出");
    }
    return;
  }

  const blob = await resp.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast(`已匯出 ${label} 筆記`);
}

export function initAnnotationsUI() {
  document.addEventListener("mouseup", () => setTimeout(showSelectionPillForCurrentSelection, 20));
  document.addEventListener("mousedown", (e) => {
    if (!e.target.closest("#selection-pill")) {
      setTimeout(() => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) hideSelectionPill();
      }, 60);
    }
  });

  document.querySelectorAll("#selection-pill [data-color]").forEach((dot) => {
    dot.addEventListener("click", () => createHighlightFromSelection(dot.getAttribute("data-color")));
  });

  document.getElementById("sel-btn-note")?.addEventListener("click", async () => {
    if (!_pendingSelection) return;
    const savedPending = _pendingSelection;
    const note = await showInputDialog({
      title: "為選取段落加上筆記",
      message: `「${savedPending.exact_text.slice(0, 60)}${savedPending.exact_text.length > 60 ? "…" : ""}」`,
      placeholder: "輸入筆記內容…",
      confirmLabel: "加入劃線與筆記",
    });
    if (note === null) return;
    _pendingSelection = savedPending;
    await createHighlightFromSelection("amber", note);
  });

  document.getElementById("sel-btn-ai")?.addEventListener("click", () => {
    if (!_pendingSelection) return;
    const txt = _pendingSelection.exact_text;
    hideSelectionPill();
    _openAiWithSelectionFn(txt);
  });

  document.getElementById("sel-btn-copy")?.addEventListener("click", async () => {
    if (!_pendingSelection || !state.activeBook) return;
    const cite = `${_pendingSelection.exact_text}\n\n——《${state.activeBook.title}》${state.activeBook.author ? `（${state.activeBook.author}）` : ""}`;
    await navigator.clipboard?.writeText(cite).catch(() => {});
    hideSelectionPill();
    showToast("已複製段落與出處");
  });

  // Inspector Drawer Tabs & Controls
  document.querySelectorAll("#inspector-drawer .drawer-tabs [data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => openInspectorTab(btn.getAttribute("data-tab")));
  });
  document.getElementById("btn-inspector-close")?.addEventListener("click", () => {
    document.getElementById("inspector-drawer")?.classList.add("hidden");
  });
  document.getElementById("btn-export-md")?.addEventListener("click", () => downloadExport("markdown"));
  document.getElementById("btn-export-json")?.addEventListener("click", () => downloadExport("json"));
}
