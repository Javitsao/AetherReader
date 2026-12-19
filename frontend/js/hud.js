/**
 * Ghost HUD, Optical Timeline Scrubber, Typography Tuner, Focus Tools & Global Keyboard Shortcuts.
 */

import { FONT_PRESETS, api, authHeaders, escapeHtml, showConfirmDialog, showToast } from "./api.js";
import { openInspectorTab, renderInspector } from "./annotations.js";
import { nextMediaPage, prevMediaPage, jumpToMediaPage, refitCurrentMediaImages, renderMediaStage } from "./pdf_comic.js";
import {
  captureReadingAnchor,
  closeReaderToLibrary,
  computeOverallPercent,
  computeWordStats,
  getChapterOffsetRatio,
  layoutAndPaginate,
  loadChapter,
  nextPage,
  prevPage,
  resetActiveBookPrefs,
  shouldUseContinuousScroll,
  toggleSplitPane,
  updateActiveOutlineItem,
} from "./reader.js";
import {
  applyHudOpacityVars,
  applyTheme,
  applyTypographyVars,
  effectiveBookPrefs,
  injectCustomFontFaces,
  saveBookOrGlobalPref,
  state,
} from "./state.js";
import { isTtsPlaying, stopTts } from "./tts.js";

let _hudIdleTimer = null;
let _openPaletteFn = () => {};
let _openXrayFn = () => {};
let _toggleTtsFn = () => {};
let _toggleAiFn = () => {};
let _openSettingsFn = () => {};

export function registerHudCallbacks({ openPalette, openXray, toggleTts, toggleAi, openSettings }) {
  if (openPalette) _openPaletteFn = openPalette;
  if (openXray) _openXrayFn = openXray;
  if (toggleTts) _toggleTtsFn = toggleTts;
  if (toggleAi) _toggleAiFn = toggleAi;
  if (openSettings) _openSettingsFn = openSettings;
}

export function revealHudTemporarily(ms = 3400) {
  if (state.view !== "reader" || state.isZenMode) return;
  const view = document.getElementById("reader-view");
  state.isHudHidden = false;
  view?.classList.remove("is-hud-hidden");
  clearTimeout(_hudIdleTimer);
  _hudIdleTimer = setTimeout(() => {
    const anyOpen =
      !document.getElementById("tuner-popover")?.classList.contains("hidden") ||
      !document.getElementById("inspector-drawer")?.classList.contains("hidden") ||
      !document.getElementById("xray-drawer")?.classList.contains("hidden") ||
      !document.getElementById("ai-drawer")?.classList.contains("hidden") ||
      !document.getElementById("tts-hud")?.classList.contains("hidden") ||
      !document.getElementById("footnote-popover")?.classList.contains("hidden") ||
      !document.getElementById("selection-pill")?.classList.contains("hidden");
    if (!anyOpen && state.view === "reader") {
      state.isHudHidden = true;
      view?.classList.add("is-hud-hidden");
    }
  }, ms);
}

export function toggleZenMode(force = null) {
  const isTextBook = state.activeBook && !["pdf", "cbz"].includes(state.activeBook.format);
  const anchor = isTextBook ? captureReadingAnchor() : null;
  state.isZenMode = force !== null ? force : !state.isZenMode;
  const view = document.getElementById("reader-view");
  view?.classList.toggle("is-zen-mode", state.isZenMode);
  if (state.isZenMode) {
    state.isHudHidden = true;
    view?.classList.add("is-hud-hidden");
    document.getElementById("tuner-popover")?.classList.add("hidden");
    document.getElementById("inspector-drawer")?.classList.add("hidden");
    document.getElementById("xray-drawer")?.classList.add("hidden");
    document.getElementById("ai-drawer")?.classList.add("hidden");
    document.getElementById("footnote-popover")?.classList.add("hidden");
    document.getElementById("selection-pill")?.classList.add("hidden");
    if (!isTtsPlaying()) {
      document.getElementById("tts-hud")?.classList.add("hidden");
    }
    state.tunerAnchor = null;
    showToast("已進入極簡禪模式（按 ⌘\\ 或 Esc 退出）", 2000);
  } else {
    revealHudTemporarily();
  }
  if (isTextBook) {
    layoutAndPaginate({ anchor, animate: false });
    setTimeout(() => layoutAndPaginate({ anchor, animate: false }), 280);
  } else {
    refitCurrentMediaImages();
    setTimeout(() => refitCurrentMediaImages(), 280);
  }
}

function isCurrentReadingRtl() {
  const book = state.activeBook;
  if (!book) return false;
  const prefs = effectiveBookPrefs(book, state.settings);
  if (book.format === "cbz") return prefs.comic_mode === "manga";
  if (book.format === "pdf") return prefs.pdf_layout === "manga";
  return Boolean(prefs.isVertical);
}

export function syncHudAndTimeline() {
  const book = state.activeBook;
  if (!book) return;
  const isMedia = book.format === "pdf" || book.format === "cbz";
  const prefs = effectiveBookPrefs(book, state.settings);
  const pct = computeOverallPercent();
  const rtl = isCurrentReadingRtl();

  let chLabel;
  let timelineLabel;
  if (isMedia) {
    chLabel = `第 ${state.mediaPage} / ${state.mediaTotalPages} 頁`;
    timelineLabel = chLabel;
  } else if (state.isContinuousScroll) {
    const chTitle = state.currentChapterData?.title || book.title;
    chLabel = `${chTitle} · ${Math.round(pct)}%`;
    timelineLabel = chTitle;
  } else if (prefs.layout === "scroll") {
    const inChPct = Math.round(getChapterOffsetRatio() * 100);
    const chTitle = state.currentChapterData?.title || `第 ${state.currentChapter + 1} 節`;
    chLabel = `${chTitle} · 捲動 ${inChPct}%`;
    timelineLabel = chLabel;
  } else {
    chLabel = `${state.currentChapterData?.title || `第 ${state.currentChapter + 1} 節`} · 第 ${state.currentPage + 1}/${state.totalPages} 頁`;
    timelineLabel = chLabel;
  }

  document.getElementById("hud-ch-title").textContent = chLabel;
  document.getElementById("timeline-chapter-label").textContent = timelineLabel;
  document.getElementById("timeline-pct").textContent = rtl ? `← ${pct.toFixed(1)}%` : `${pct.toFixed(1)}%`;
  const whisperPos = isMedia ? `p.${state.mediaPage}` : prefs.layout === "scroll" ? "捲動" : `${state.currentPage + 1}/${state.totalPages}`;
  document.getElementById("hud-whisper").textContent = `${pct.toFixed(0)}% · ${whisperPos}`;

  // Word counts (toggle remaining vs already read + total words) & estimated remaining minutes
  const ws = computeWordStats();
  const wordBtn = document.getElementById("timeline-word-toggle");
  const totalWordsEl = document.getElementById("timeline-total-words");
  if (!isMedia && ws.totalWords > 0) {
    wordBtn?.classList.remove("hidden");
    totalWordsEl?.classList.remove("hidden");
    if (wordBtn) {
      wordBtn.textContent =
        state.wordCountMode === "read"
          ? `已看 ${ws.wordsRead.toLocaleString("zh-TW")} 字`
          : `剩餘 ${ws.remainingWords.toLocaleString("zh-TW")} 字`;
    }
    if (totalWordsEl) {
      totalWordsEl.textContent = `總字數 ${ws.totalWords.toLocaleString("zh-TW")}`;
    }
  } else {
    wordBtn?.classList.add("hidden");
    totalWordsEl?.classList.add("hidden");
  }

  const etaEl = document.getElementById("timeline-eta");
  if (etaEl) {
    if (isMedia) {
      const remPages = Math.max(0, state.mediaTotalPages - state.mediaPage);
      etaEl.textContent = `剩餘 ${remPages} 頁`;
    } else {
      const remWords = ws.totalWords > 0 ? ws.remainingWords : Math.max(0, Math.round((book.word_count || 0) * (1 - pct / 100)));
      const mins = Math.max(1, Math.round(remWords / 380));
      etaEl.textContent = remWords > 0 ? `約 ${mins} 分鐘` : "即將讀完";
    }
  }

  const rail = document.getElementById("timeline-rail");
  const fill = document.getElementById("timeline-fill");
  const thumb = document.getElementById("timeline-thumb");
  rail?.classList.toggle("is-rtl", rtl);
  if (fill) fill.style.width = `${pct}%`;
  if (thumb) {
    if (rtl) {
      thumb.style.left = "";
      thumb.style.right = `${pct}%`;
    } else {
      thumb.style.right = "";
      thumb.style.left = `${pct}%`;
    }
  }
  renderTimelineMarkers();
}

export function renderTimelineMarkers() {
  const container = document.getElementById("timeline-markers");
  const book = state.activeBook;
  if (!container || !book) return;

  const edge = isCurrentReadingRtl() ? "right" : "left";
  const totalUnits = Math.max(1, book.chapter_count || 1);
  const ticks = [];
  if (totalUnits > 1 && totalUnits <= 60) {
    for (let i = 1; i < totalUnits; i++) {
      const pos = (i / totalUnits) * 100;
      ticks.push(`<div class="timeline-tick" style="${edge}:${pos.toFixed(2)}%;"></div>`);
    }
  }

  for (const bm of state.bookmarks || []) {
    const pos =
      book.format === "pdf" || book.format === "cbz"
        ? ((bm.page_num || 1) / Math.max(1, state.mediaTotalPages)) * 100
        : (((bm.chapter_index || 0) + (bm.offset_ratio || 0)) / totalUnits) * 100;
    ticks.push(`<div class="timeline-pip bookmark" style="${edge}:${Math.min(99, Math.max(1, pos)).toFixed(2)}%;"></div>`);
  }

  for (const hl of state.highlights || []) {
    const pos = (((hl.chapter_index || 0) + 0.5) / totalUnits) * 100;
    ticks.push(`<div class="timeline-pip highlight" style="${edge}:${Math.min(99, Math.max(1, pos)).toFixed(2)}%;"></div>`);
  }

  container.innerHTML = ticks.join("");
}

export function syncTunerUI() {
  const prefs = effectiveBookPrefs(state.activeBook, state.settings);
  const isMedia = ["pdf", "cbz"].includes(state.activeBook?.format);

  document.getElementById("tuner-text-only")?.classList.toggle("hidden", isMedia);
  document.getElementById("tuner-media-note")?.classList.toggle("hidden", !isMedia);

  document.querySelectorAll("#tuner-themes [data-theme]").forEach((btn) => {
    btn.classList.toggle("is-active", btn.getAttribute("data-theme") === prefs.theme);
  });
  document.querySelectorAll("#tuner-layout [data-layout]").forEach((btn) => {
    const mode = btn.getAttribute("data-layout");
    if (mode === "spread") {
      btn.textContent = prefs.isVertical ? "雙頁寬幅" : "雙頁展開";
    }
    btn.classList.toggle("is-active", mode === prefs.layout);
  });
  document.querySelectorAll("#tuner-vertical [data-v]").forEach((btn) => {
    const on = prefs.isVertical ? "on" : "off";
    btn.classList.toggle("is-active", btn.getAttribute("data-v") === on);
  });
  document.getElementById("btn-vertical-toggle")?.classList.toggle("is-active", prefs.isVertical);

  const convSel = document.getElementById("tuner-convert");
  if (convSel) convSel.value = prefs.convert_mode || "off";

  const fontSel = document.getElementById("tuner-font");
  if (fontSel) {
    const customOpts = (state.customFonts || []).map(
      (f) => `<option value="${escapeHtml(f.name)}">自訂字型：${escapeHtml(f.name)}</option>`
    );
    fontSel.innerHTML =
      FONT_PRESETS.map((f) => `<option value="${f.id}">${escapeHtml(f.label)}</option>`).join("") +
      customOpts.join("");
    fontSel.value = prefs.font_family;
  }

  const setSlider = (id, valId, v, suffix = "", decimals = null) => {
    const inp = document.getElementById(id);
    const lbl = document.getElementById(valId);
    if (inp) inp.value = String(v);
    if (lbl) lbl.textContent = `${decimals !== null ? Number(v).toFixed(decimals) : v}${suffix}`;
  };
  setSlider("tuner-size", "tuner-size-val", prefs.font_size, "px");
  setSlider("tuner-lh", "tuner-lh-val", prefs.line_height, "", 2);
  setSlider("tuner-ls", "tuner-ls-val", prefs.letter_spacing, "", 2);
  setSlider("tuner-width", "tuner-width-val", prefs.page_width);

  const ind = document.getElementById("tuner-indent");
  const spot = document.getElementById("tuner-spotlight");
  const ruler = document.getElementById("tuner-ruler");
  if (ind) ind.checked = Boolean(prefs.text_indent);
  if (spot) spot.checked = Boolean(prefs.focus_spotlight);
  if (ruler) ruler.checked = Boolean(prefs.focus_ruler);
}

function ensureTunerAnchor() {
  if (!state.activeBook || ["pdf", "cbz"].includes(state.activeBook.format)) return null;
  const a = state.tunerAnchor;
  if (a && (a.node?.isConnected || a.el?.isConnected)) return a;
  state.tunerAnchor = captureReadingAnchor();
  return state.tunerAnchor;
}

async function applyPrefUpdate(updates, { reloadChapter = false, reflow = true, useTunerAnchor = true } = {}) {
  const wasContinuous = state.isContinuousScroll;
  const anchor = useTunerAnchor ? ensureTunerAnchor() : captureReadingAnchor();
  await saveBookOrGlobalPref(updates);
  const prefs = effectiveBookPrefs(state.activeBook, state.settings);
  applyTheme(prefs.theme);
  applyTypographyVars(prefs);
  syncTunerUI();
  const willBeContinuous = shouldUseContinuousScroll(state.activeBook, prefs);
  const needReload = reloadChapter || wasContinuous !== willBeContinuous;
  if (needReload && state.activeBook && !["pdf", "cbz"].includes(state.activeBook.format)) {
    const tocRes = await api(`/api/books/${state.activeBook.id}/toc?convert=${encodeURIComponent(prefs.convert_mode || "off")}`);
    state.toc = tocRes.toc || [];
    state.chaptersSummary = tocRes.chapters || [];
    const targetCh = anchor?.chapterIndex ?? state.currentChapter;
    await loadChapter(targetCh, {
      offsetRatio: anchor?.fallbackRatio ?? null,
      blockAnchor: anchor,
    });
  } else if (state.activeBook?.format === "pdf" && "theme" in updates) {
    renderMediaStage();
  } else if (reflow) {
    layoutAndPaginate({ anchor, animate: false });
  }
}

export async function addQuickBookmark() {
  const book = state.activeBook;
  if (!book) return;
  const isMedia = book.format === "pdf" || book.format === "cbz";
  if (!isMedia && state.isContinuousScroll) updateActiveOutlineItem();
  const anchor = !isMedia ? captureReadingAnchor() : null;
  const excerpt = isMedia
    ? `第 ${state.mediaPage} 頁`
    : (anchor?.el?.textContent || document.getElementById("reader-flow")?.textContent || "").trim().slice(0, 64);
  const res = await api(`/api/books/${book.id}/bookmarks`, {
    method: "POST",
    body: {
      chapter_index: isMedia ? state.mediaPage - 1 : state.currentChapter,
      offset_ratio: isMedia ? 0 : getChapterOffsetRatio(),
      page_num: state.mediaPage,
      label: isMedia ? `第 ${state.mediaPage} 頁` : (state.currentChapterData?.title || `第 ${state.currentChapter + 1} 節`),
      excerpt,
    },
  });
  state.bookmarks.push(res.bookmark);
  renderTimelineMarkers();
  if (!document.getElementById("inspector-drawer")?.classList.contains("hidden")) {
    renderInspector();
  }
  showToast("已加入書籤");
}

export function initHudAndShortcuts() {
  // Ghost HUD auto-reveal on top/bottom hover or central tap
  window.addEventListener("mousemove", (e) => {
    if (state.view !== "reader") return;
    if (e.clientY < 80 || e.clientY > window.innerHeight - 105) {
      revealHudTemporarily();
    }
    const ruler = document.getElementById("focus-ruler");
    if (ruler && !ruler.classList.contains("hidden")) {
      ruler.style.top = `${e.clientY}px`;
    }
  });

  const dismissiblePanels = [
    {
      panelId: "tuner-popover",
      triggerSelector: "#tuner-popover, #btn-tuner-toggle",
      onClose: () => {
        state.tunerAnchor = null;
      },
    },
    { panelId: "inspector-drawer", triggerSelector: "#inspector-drawer, #btn-inspector-toggle" },
    { panelId: "xray-drawer", triggerSelector: "#xray-drawer, #btn-xray-toggle" },
    { panelId: "ai-drawer", triggerSelector: "#ai-drawer, #btn-ai-toggle" },
    { panelId: "footnote-popover", triggerSelector: "#footnote-popover, a[data-aether-footnote]" },
    {
      panelId: "tts-hud",
      triggerSelector: "#tts-hud, #btn-tts-toggle",
      onlyWhen: () => !isTtsPlaying(),
    },
  ];

  document.addEventListener(
    "pointerdown",
    (e) => {
      if (e.target.closest(".modal-backdrop")) return;
      let closedAny = false;
      for (const spec of dismissiblePanels) {
        const panel = document.getElementById(spec.panelId);
        if (!panel || panel.classList.contains("hidden")) continue;
        if (spec.onlyWhen && !spec.onlyWhen()) continue;
        if (e.target.closest(spec.triggerSelector)) continue;
        panel.classList.add("hidden");
        if (spec.onClose) spec.onClose();
        closedAny = true;
      }
      if (closedAny) {
        revealHudTemporarily();
        if (
          e.target.closest("#reader-stage, #media-stage, #nav-prev-zone, #nav-next-zone, #timeline-track-wrap, #timeline-rail") &&
          !e.target.closest("button, a, mark, input, select")
        ) {
          state._dismissedPopoverUntil = Date.now() + 450;
        }
      }
    },
    true
  );

  document.getElementById("reader-stage")?.addEventListener("click", (e) => {
    if (Date.now() < (state._dismissedPopoverUntil || 0)) {
      setTimeout(() => {
        state._dismissedPopoverUntil = 0;
      }, 0);
      return;
    }
    if (window.getSelection()?.toString()) return;
    if (
      e.target.closest(
        "a, mark, button, img, svg, pre, code, table, .mermaid-diagram-wrap, input, label, summary"
      )
    ) {
      return;
    }
    const prefs = state.activeBook ? effectiveBookPrefs(state.activeBook, state.settings) : null;
    if (prefs?.layout === "scroll") {
      if (e.target.closest("h1, h2, h3, h4, h5, h6")) return;
      if (state.isHudHidden) revealHudTemporarily();
      else {
        state.isHudHidden = true;
        document.getElementById("reader-view")?.classList.add("is-hud-hidden");
      }
      return;
    }

    const stageRect = e.currentTarget.getBoundingClientRect();
    const xRatio = (e.clientX - stageRect.left) / Math.max(1, stageRect.width);
    const onHeading = Boolean(e.target.closest("h1, h2, h3, h4, h5, h6"));
    if (!onHeading && xRatio <= 0.14) {
      state.isVertical ? nextPage() : prevPage();
    } else if (!onHeading && xRatio >= 0.86) {
      state.isVertical ? prevPage() : nextPage();
    } else if (!onHeading) {
      if (state.isHudHidden) revealHudTemporarily();
      else {
        state.isHudHidden = true;
        document.getElementById("reader-view")?.classList.add("is-hud-hidden");
      }
    }
  });

  // Topbar Buttons
  document.getElementById("btn-back-library")?.addEventListener("click", closeReaderToLibrary);
  document.getElementById("btn-cmd-palette")?.addEventListener("click", () => _openPaletteFn(""));
  document.getElementById("btn-cmd-palette-reader")?.addEventListener("click", () => _openPaletteFn(""));
  document.getElementById("btn-bookmark-toggle")?.addEventListener("click", addQuickBookmark);
  document.getElementById("btn-xray-toggle")?.addEventListener("click", () => _openXrayFn());
  document.getElementById("btn-tts-toggle")?.addEventListener("click", () => _toggleTtsFn());
  document.getElementById("btn-ai-toggle")?.addEventListener("click", () => _toggleAiFn());
  document.getElementById("btn-zen-toggle")?.addEventListener("click", () => toggleZenMode());

  document.getElementById("btn-vertical-toggle")?.addEventListener("click", () => {
    const prefs = effectiveBookPrefs(state.activeBook, state.settings);
    applyPrefUpdate({ vertical_mode: prefs.isVertical ? "off" : "on" });
  });

  document.getElementById("btn-tuner-toggle")?.addEventListener("click", () => {
    document.getElementById("inspector-drawer")?.classList.add("hidden");
    document.getElementById("xray-drawer")?.classList.add("hidden");
    document.getElementById("ai-drawer")?.classList.add("hidden");
    const pop = document.getElementById("tuner-popover");
    const willOpen = pop?.classList.contains("hidden");
    if (willOpen) {
      state.tunerAnchor = !["pdf", "cbz"].includes(state.activeBook?.format) ? captureReadingAnchor() : null;
    } else {
      state.tunerAnchor = null;
    }
    pop?.classList.toggle("hidden");
    syncTunerUI();
  });

  document.getElementById("btn-inspector-toggle")?.addEventListener("click", () => {
    const drawer = document.getElementById("inspector-drawer");
    if (drawer?.classList.contains("hidden")) openInspectorTab(state.inspectorTab || "toc");
    else drawer?.classList.add("hidden");
  });

  // Tuner Controls
  document.querySelectorAll("#tuner-themes [data-theme]").forEach((btn) => {
    btn.addEventListener("click", () => applyPrefUpdate({ theme: btn.getAttribute("data-theme") }, { reflow: false }));
  });
  document.querySelectorAll("#tuner-layout [data-layout]").forEach((btn) => {
    btn.addEventListener("click", () => applyPrefUpdate({ layout: btn.getAttribute("data-layout") }));
  });
  document.querySelectorAll("#tuner-vertical [data-v]").forEach((btn) => {
    btn.addEventListener("click", () => applyPrefUpdate({ vertical_mode: btn.getAttribute("data-v") }));
  });
  document.getElementById("tuner-convert")?.addEventListener("change", (e) => {
    applyPrefUpdate({ convert_mode: e.target.value }, { reloadChapter: true });
  });
  document.getElementById("tuner-font")?.addEventListener("change", (e) => {
    applyPrefUpdate({ font_family: e.target.value });
  });

  const bindSlider = (id, key, suffix = "", decimals = null) => {
    const el = document.getElementById(id);
    const lockAnchor = () => ensureTunerAnchor();
    el?.addEventListener("pointerdown", lockAnchor);
    el?.addEventListener("focus", lockAnchor);
    el?.addEventListener("input", () => {
      const val = Number(el.value);
      const valSpan = document.getElementById(`${id}-val`);
      if (valSpan) {
        valSpan.textContent = `${decimals !== null ? val.toFixed(decimals) : val}${suffix}`;
      }
      const anchor = ensureTunerAnchor();
      const basePrefs = effectiveBookPrefs(state.activeBook, state.settings);
      const livePrefs = { ...basePrefs, [key]: val };
      applyTypographyVars(livePrefs);
      if (state.activeBook && !["pdf", "cbz"].includes(state.activeBook.format)) {
        layoutAndPaginate({ anchor, prefsOverride: livePrefs, animate: false });
      }
    });
    el?.addEventListener("change", () => applyPrefUpdate({ [key]: Number(el.value) }, { useTunerAnchor: true }));
  };
  bindSlider("tuner-size", "font_size", "px");
  bindSlider("tuner-lh", "line_height", "", 2);
  bindSlider("tuner-ls", "letter_spacing", "", 2);
  bindSlider("tuner-width", "page_width");

  document.getElementById("tuner-indent")?.addEventListener("change", (e) => applyPrefUpdate({ text_indent: e.target.checked }));
  document.getElementById("tuner-spotlight")?.addEventListener("change", (e) => applyPrefUpdate({ focus_spotlight: e.target.checked }, { reflow: false }));
  document.getElementById("tuner-ruler")?.addEventListener("change", (e) => applyPrefUpdate({ focus_ruler: e.target.checked }, { reflow: false }));

  // Custom Font Upload
  const fontInput = document.getElementById("font-upload-input");
  document.getElementById("btn-upload-font")?.addEventListener("click", () => fontInput?.click());
  fontInput?.addEventListener("change", async () => {
    const file = fontInput.files?.[0];
    if (!file) return;
    const resp = await fetch("/api/fonts", {
      method: "POST",
      credentials: "same-origin",
      headers: authHeaders({ "X-Filename": encodeURIComponent(file.name) }),
      body: file,
    });
    if (resp.ok) {
      const listRes = await api("/api/fonts");
      await injectCustomFontFaces(listRes.fonts || []);
      const uploaded = (await resp.json()).fonts?.[0];
      if (uploaded) await applyPrefUpdate({ font_family: uploaded.name });
      showToast(`已載入自訂字型「${uploaded?.name || file.name}」`);
    }
    fontInput.value = "";
  });

  document.getElementById("btn-tuner-settings")?.addEventListener("click", () => {
    document.getElementById("tuner-popover")?.classList.add("hidden");
    state.tunerAnchor = null;
    _openSettingsFn();
  });

  document.getElementById("btn-tuner-reset")?.addEventListener("click", async () => {
    const ok = await showConfirmDialog({
      title: "恢復預設排版？",
      message: "將目前書籍的主題、版面模式、直橫排、字體、字號、行高、字距與版寬重設為預設值（閱讀進度與筆記會完整保留）。",
      confirmLabel: "確認恢復預設",
      doubleStep: true,
    });
    if (!ok) return;
    await resetActiveBookPrefs();
    showToast("已恢復預設排版");
  });

  document.getElementById("timeline-word-toggle")?.addEventListener("click", (e) => {
    e.stopPropagation();
    state.wordCountMode = state.wordCountMode === "read" ? "remaining" : "read";
    if (state.settings) state.settings.word_count_mode = state.wordCountMode;
    try {
      localStorage.setItem("aether_word_count_mode", state.wordCountMode);
    } catch {
      // ignore storage failure
    }
    api("/api/settings", { method: "PUT", body: { word_count_mode: state.wordCountMode } }).catch(() => {});
    syncHudAndTimeline();
  });

  // Optical Timeline Scrubber interaction
  const trackWrap = document.getElementById("timeline-track-wrap");
  const hoverTip = document.getElementById("timeline-hover-tip");
  const ratioFromPointer = (e) => {
    const rail = document.getElementById("timeline-rail");
    const rect = rail.getBoundingClientRect();
    const raw = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const ratio = isCurrentReadingRtl() ? 1 - raw : raw;
    return { ratio, raw };
  };

  trackWrap?.addEventListener("mousemove", (e) => {
    if (!state.activeBook || !hoverTip) return;
    const { ratio: r, raw } = ratioFromPointer(e);
    hoverTip.style.left = `${raw * 100}%`;
    if (state.activeBook.format === "pdf" || state.activeBook.format === "cbz") {
      const p =
        state.mediaTotalPages <= 1
          ? 1
          : Math.max(1, Math.min(state.mediaTotalPages, Math.round(r * (state.mediaTotalPages - 1)) + 1));
      hoverTip.textContent = `第 ${p} 頁 (${Math.round(r * 100)}%)`;
    } else if (state.isContinuousScroll) {
      const clip = document.getElementById("reader-clip");
      const flow = document.getElementById("reader-flow");
      let chIdx = 0;
      if (clip && flow) {
        const maxY = Math.max(0, clip.scrollHeight - clip.clientHeight);
        const targetFlowY = r * maxY;
        const flowTop = flow.getBoundingClientRect().top;
        for (const sec of flow.querySelectorAll(".continuous-chapter[data-chapter-index]")) {
          const secTop = sec.getBoundingClientRect().top - flowTop;
          if (secTop <= targetFlowY + 96) {
            chIdx = Number(sec.getAttribute("data-chapter-index")) || 0;
          }
        }
      }
      const chTitle = state.chaptersSummary.find((c) => Number(c.chapter_index) === chIdx)?.title || `第 ${chIdx + 1} 節`;
      hoverTip.textContent = `${chTitle} (${Math.round(r * 100)}%)`;
    } else {
      const chCount = Math.max(1, state.activeBook.chapter_count || 1);
      const chIdx = Math.min(chCount - 1, Math.floor(r * chCount));
      const chTitle = state.chaptersSummary[chIdx]?.title || `第 ${chIdx + 1} 節`;
      hoverTip.textContent = `${chTitle} (${Math.round(r * 100)}%)`;
    }
    hoverTip.classList.remove("hidden");
  });
  trackWrap?.addEventListener("mouseleave", () => hoverTip?.classList.add("hidden"));
  trackWrap?.addEventListener("click", async (e) => {
    if (Date.now() < (state._dismissedPopoverUntil || 0)) {
      setTimeout(() => {
        state._dismissedPopoverUntil = 0;
      }, 0);
      return;
    }
    if (!state.activeBook) return;
    state.tunerAnchor = null;
    const { ratio: r } = ratioFromPointer(e);
    if (state.activeBook.format === "pdf" || state.activeBook.format === "cbz") {
      const p =
        state.mediaTotalPages <= 1
          ? 1
          : Math.max(1, Math.min(state.mediaTotalPages, Math.round(r * (state.mediaTotalPages - 1)) + 1));
      await jumpToMediaPage(p);
    } else if (state.isContinuousScroll) {
      const clip = document.getElementById("reader-clip");
      if (clip) {
        const maxY = Math.max(0, clip.scrollHeight - clip.clientHeight);
        clip.scrollTo({ top: Math.round(r * maxY), behavior: "smooth" });
      }
    } else {
      const chCount = Math.max(1, state.activeBook.chapter_count || 1);
      const exact = r * chCount;
      const chIdx = Math.min(chCount - 1, Math.floor(exact));
      const inCh = exact - chIdx;
      await loadChapter(chIdx, { offsetRatio: inCh });
    }
  });

  // Global Keyboard Shortcuts
  window.addEventListener("keydown", (e) => {
    const isMeta = e.metaKey || e.ctrlKey;
    const inInput = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName || "");

    if (isMeta && e.key.toLowerCase() === "k") {
      e.preventDefault();
      _openPaletteFn("");
      return;
    }

    if (isMeta && e.key === ",") {
      e.preventDefault();
      _openSettingsFn();
      return;
    }

    if (state.view === "reader") {
      if (isMeta && e.key.toLowerCase() === "f") {
        e.preventDefault();
        _openPaletteFn("book:");
        return;
      }
      if (isMeta && e.key.toLowerCase() === "b") {
        e.preventDefault();
        const dr = document.getElementById("inspector-drawer");
        if (dr?.classList.contains("hidden")) openInspectorTab("toc");
        else dr?.classList.add("hidden");
        return;
      }
      if (isMeta && e.key.toLowerCase() === "t") {
        e.preventDefault();
        document.getElementById("btn-tuner-toggle")?.click();
        return;
      }
      if (isMeta && e.key === "\\") {
        e.preventDefault();
        toggleZenMode();
        return;
      }
    }

    if (e.key === "Escape") {
      const inputBackdrop = document.getElementById("input-modal-backdrop");
      if (inputBackdrop && !inputBackdrop.classList.contains("hidden")) {
        document.getElementById("btn-input-cancel")?.click();
        return;
      }
      const confirmBackdrop = document.getElementById("confirm-backdrop");
      if (confirmBackdrop && !confirmBackdrop.classList.contains("hidden")) {
        document.getElementById("btn-confirm-cancel")?.click();
        return;
      }
      if (!document.getElementById("palette-backdrop")?.classList.contains("hidden")) {
        document.getElementById("palette-backdrop")?.classList.add("hidden");
        return;
      }
      const modals = ["book-editor-backdrop", "telemetry-backdrop", "settings-backdrop", "watch-backdrop"];
      for (const m of modals) {
        const el = document.getElementById(m);
        if (el && !el.classList.contains("hidden")) {
          el.classList.add("hidden");
          if (m === "settings-backdrop") applyHudOpacityVars(state.settings);
          return;
        }
      }
      if (state.view === "reader") {
        const lb = document.getElementById("image-lightbox");
        if (lb && !lb.classList.contains("hidden")) {
          document.getElementById("btn-lightbox-close")?.click();
          return;
        }
        if (state.isZenMode) {
          toggleZenMode(false);
          return;
        }
        const popovers = ["tuner-popover", "inspector-drawer", "xray-drawer", "ai-drawer", "footnote-popover", "tts-hud"];
        for (const p of popovers) {
          const el = document.getElementById(p);
          if (el && !el.classList.contains("hidden")) {
            el.classList.add("hidden");
            if (p === "tuner-popover") state.tunerAnchor = null;
            if (p === "tts-hud") stopTts();
            return;
          }
        }
        closeReaderToLibrary();
      }
      return;
    }

    if (inInput || state.view !== "reader") return;
    if (document.querySelector(".modal-backdrop:not(.hidden), #image-lightbox:not(.hidden)")) return;

    const isMedia = state.activeBook?.format === "pdf" || state.activeBook?.format === "cbz";
    const prefs = state.activeBook ? effectiveBookPrefs(state.activeBook, state.settings) : {};
    const rtlMedia =
      (state.activeBook?.format === "cbz" && prefs.comic_mode === "manga") ||
      (state.activeBook?.format === "pdf" && prefs.pdf_layout === "manga");

    if ((e.key === "ArrowDown" || e.key === "PageDown") && !isMedia && !state.isVertical && prefs.layout === "scroll") {
      e.preventDefault();
      const clip = document.getElementById("reader-clip");
      const dy = e.key === "ArrowDown" ? 120 : (clip?.clientHeight || 600) * 0.85;
      clip?.scrollBy({ top: dy, behavior: "auto" });
      return;
    }
    if ((e.key === "ArrowUp" || e.key === "PageUp") && !isMedia && !state.isVertical && prefs.layout === "scroll") {
      e.preventDefault();
      const clip = document.getElementById("reader-clip");
      const dy = e.key === "ArrowUp" ? 120 : (clip?.clientHeight || 600) * 0.85;
      clip?.scrollBy({ top: -dy, behavior: "auto" });
      return;
    }

    if (e.key === "ArrowRight" || e.key.toLowerCase() === "j") {
      e.preventDefault();
      if (isMedia) (rtlMedia ? prevMediaPage() : nextMediaPage());
      else (state.isVertical ? prevPage() : nextPage());
    } else if (e.key === "ArrowLeft" || e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (isMedia) (rtlMedia ? nextMediaPage() : prevMediaPage());
      else (state.isVertical ? nextPage() : prevPage());
    } else if (e.key === " ") {
      e.preventDefault();
      isMedia ? nextMediaPage() : nextPage();
    } else if (e.key.toLowerCase() === "b") {
      e.preventDefault();
      addQuickBookmark();
    } else if (e.key.toLowerCase() === "s" && !isMedia) {
      e.preventDefault();
      toggleSplitPane();
    } else if (e.key.toLowerCase() === "v" && !isMedia) {
      e.preventDefault();
      applyPrefUpdate({ vertical_mode: prefs.isVertical ? "off" : "on" });
    }
  });
}
