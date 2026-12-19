/**
 * ⌘K Command Palette & Full-Text Search (FTS5 across library & inside active book).
 */

import { api, escapeHtml } from "./api.js";
import { openInspectorTab } from "./annotations.js";
import { toggleZenMode } from "./hud.js";
import { jumpToMediaPage, renderMediaStage } from "./pdf_comic.js";
import { closeReaderToLibrary, loadChapter, openBook, toggleSplitPane } from "./reader.js";
import { applyTheme, saveBookOrGlobalPref, state } from "./state.js";

let _debounceTimer = null;
let _searchSeq = 0;
let _selectedIndex = 0;
let _items = [];
let _openXrayFn = () => {};
let _toggleTtsFn = () => {};
let _openTelemetryFn = () => {};
let _openSettingsFn = () => {};

export function registerPaletteCallbacks({ openXray, toggleTts, openTelemetry, openSettings }) {
  if (openXray) _openXrayFn = openXray;
  if (toggleTts) _toggleTtsFn = toggleTts;
  if (openTelemetry) _openTelemetryFn = openTelemetry;
  if (openSettings) _openSettingsFn = openSettings;
}

function getBaseCommands() {
  const cmds = [
    { kind: "cmd", title: "切換主題：曜石微光 Obsidian Glass", sub: "深邃極簡科技夜景", run: () => switchTheme("obsidian") },
    { kind: "cmd", title: "切換主題：月光宣紙 Lunar Paper", sub: "溫潤典藏紙本書感", run: () => switchTheme("lunar") },
    { kind: "cmd", title: "切換主題：深空霧藍 Cyber Slate", sub: "低疲勞冷藍對比", run: () => switchTheme("cyber") },
    { kind: "cmd", title: "切換主題：電子墨水 E-Ink Matte", sub: "高對比無動畫霧面", run: () => switchTheme("eink") },
    { kind: "cmd", title: "切換主題：暖琥珀夜讀 Aurora Amber", sub: "低藍光深夜守護", run: () => switchTheme("amber") },
    { kind: "cmd", title: "開啟個人閱讀遙測儀表板", sub: "查看 16 週熱力圖與閱讀速度", run: () => _openTelemetryFn() },
    { kind: "cmd", title: "開啟系統外觀與上下條透明度設定", sub: "自訂上方/下方工具列透明度與 AI (⌘,)", run: () => _openSettingsFn() },
  ];

  if (state.view === "reader" && state.activeBook) {
    const isMedia = state.activeBook.format === "pdf" || state.activeBook.format === "cbz";
    cmds.unshift(
      { kind: "cmd", title: "返回書庫首頁", sub: "離開目前閱讀視窗", run: () => closeReaderToLibrary() },
      { kind: "cmd", title: "開啟 Book X-Ray 知識透視", sub: "分析本書篇幅光譜與關鍵名詞", run: () => _openXrayFn() },
      { kind: "cmd", title: "開啟目錄 / 劃線筆記面板", sub: "⌘B", run: () => openInspectorTab("toc") },
      { kind: "cmd", title: "極簡禪模式 (Zen Mode)", sub: "⌘\\", run: () => toggleZenMode() }
    );
    if (!isMedia) {
      cmds.unshift(
        { kind: "cmd", title: "切換直排 / 橫排模式", sub: "鍵盤快捷鍵 V", run: () => document.getElementById("btn-vertical-toggle")?.click() },
        { kind: "cmd", title: "切換雙欄對照視窗", sub: "鍵盤快捷鍵 S", run: () => toggleSplitPane() },
        { kind: "cmd", title: "啟動語音朗讀器 (TTS)", sub: "浮動聲波朗讀 HUD", run: () => _toggleTtsFn() },
        { kind: "cmd", title: "繁簡轉換：簡轉繁 (台灣慣用詞)", sub: "即時無損轉換全文", run: () => switchConvert("s2twp") },
        { kind: "cmd", title: "繁簡轉換：關閉 (恢復原文)", sub: "顯示書籍原始字元", run: () => switchConvert("off") }
      );
    }
  }
  return cmds;
}

async function switchTheme(t) {
  applyTheme(t);
  await saveBookOrGlobalPref({ theme: t });
  if (state.activeBook?.format === "pdf") {
    renderMediaStage();
  }
}

async function switchConvert(mode) {
  await saveBookOrGlobalPref({ convert_mode: mode });
  if (state.activeBook) await loadChapter(state.currentChapter);
}

export function openPalette(initialText = "") {
  const backdrop = document.getElementById("palette-backdrop");
  const input = document.getElementById("palette-input");
  if (!backdrop || !input) return;
  backdrop.classList.remove("hidden");
  input.value = initialText;
  input.focus();
  updatePaletteResults(initialText);
}

function closePalette() {
  document.getElementById("palette-backdrop")?.classList.add("hidden");
}

function renderPaletteItems(items) {
  _items = items;
  _selectedIndex = 0;
  const container = document.getElementById("palette-results");
  if (!container) return;

  if (!items.length) {
    container.innerHTML = `<div style="padding:18px;text-align:center;font-size:13px;color:var(--text-muted);">沒有符合的指令、書籍或內文結果</div>`;
    return;
  }

  container.innerHTML = items
    .map(
      (it, idx) => `
      <button class="palette-item ${idx === 0 ? "is-selected" : ""}" data-pidx="${idx}">
        <div class="palette-item-top">
          <span>${escapeHtml(it.title)}</span>
          <span style="font-family:var(--font-mono);font-size:11px;color:var(--accent);">${escapeHtml(it.badge || "")}</span>
        </div>
        ${it.sub ? `<div class="palette-item-sub">${escapeHtml(it.sub)}</div>` : ""}
      </button>
    `
    )
    .join("");

  container.querySelectorAll("[data-pidx]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const item = _items[Number(btn.getAttribute("data-pidx"))];
      closePalette();
      if (item?.run) await item.run();
    });
  });
}

function renderPaletteSearching(query) {
  _items = [];
  _selectedIndex = 0;
  const container = document.getElementById("palette-results");
  if (!container) return;
  container.innerHTML = `<div style="padding:18px;text-align:center;font-size:13px;color:var(--text-secondary);">正在檢索「${escapeHtml(query)}」…</div>`;
}

async function updatePaletteResults(rawQuery) {
  const q = rawQuery.trim();
  const bookOnly = q.toLowerCase().startsWith("book:");
  const query = bookOnly ? q.slice(5).trim() : q;
  const low = query.toLowerCase();
  const seq = ++_searchSeq;
  clearTimeout(_debounceTimer);

  const items = [];
  if (!bookOnly) {
    for (const cmd of getBaseCommands()) {
      if (!low || cmd.title.toLowerCase().includes(low) || cmd.sub.toLowerCase().includes(low)) {
        items.push({ ...cmd, badge: "指令" });
      }
    }
    for (const b of state.books) {
      if (!low || b.title.toLowerCase().includes(low) || (b.author || "").toLowerCase().includes(low)) {
        items.push({
          title: b.title,
          sub: `${b.author || "未知作者"} · 進度 ${Math.round(b.progress_percent || 0)}%`,
          badge: b.format.toUpperCase(),
          run: () => openBook(b.id),
        });
      }
    }
  }

  if (!query) {
    renderPaletteItems(items.slice(0, 14));
    return;
  }

  if (items.length > 0) {
    renderPaletteItems(items.slice(0, 10));
  } else {
    renderPaletteSearching(query);
  }

  _debounceTimer = setTimeout(async () => {
    try {
      const scopeBookId = bookOnly && state.activeBook ? state.activeBook.id : "";
      const res = await api(`/api/search?q=${encodeURIComponent(query)}&book_id=${encodeURIComponent(scopeBookId)}`);
      if (seq !== _searchSeq) return;
      const ftsItems = (res.results || []).map((r) => ({
        title: `${r.book_title} · ${r.chapter_title}`,
        sub: r.snippet,
        badge: "全文命中",
        run: async () => {
          if (r.book_format === "pdf") {
            const p = r.chapter_index + 1;
            if (state.activeBook?.id === r.book_id) await jumpToMediaPage(p);
            else await openBook(r.book_id, { page: p });
          } else if (state.activeBook?.id === r.book_id) {
            await loadChapter(r.chapter_index, { highlightQuery: query });
          } else {
            await openBook(r.book_id, { chapter: r.chapter_index, highlightQuery: query });
          }
        },
      }));
      renderPaletteItems([...items.slice(0, 6), ...ftsItems].slice(0, 24));
    } catch {
      if (seq === _searchSeq && !items.length) renderPaletteItems([]);
    }
  }, 160);
}

export function initCommandPalette() {
  const backdrop = document.getElementById("palette-backdrop");
  const input = document.getElementById("palette-input");
  backdrop?.addEventListener("click", (e) => {
    if (e.target === backdrop) closePalette();
  });

  input?.addEventListener("input", (e) => updatePaletteResults(e.target.value));
  input?.addEventListener("keydown", async (e) => {
    if (!_items.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      _selectedIndex = (_selectedIndex + 1) % _items.length;
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      _selectedIndex = (_selectedIndex - 1 + _items.length) % _items.length;
    } else if (e.key === "Enter") {
      e.preventDefault();
      const chosen = _items[_selectedIndex];
      closePalette();
      if (chosen?.run) await chosen.run();
      return;
    } else {
      return;
    }
    document.querySelectorAll("#palette-results .palette-item").forEach((el, idx) => {
      el.classList.toggle("is-selected", idx === _selectedIndex);
      if (idx === _selectedIndex) el.scrollIntoView({ block: "nearest" });
    });
  });
}
