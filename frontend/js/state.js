/**
 * Central application state and typography/theme CSS synchronizer.
 */

import { FONT_PRESETS, IS_NATIVE, api, nativeCall } from "./api.js";

export const state = {
  view: "library", // library | reader
  settings: null,
  books: [],
  collections: [],
  watchFolders: [],
  customFonts: [],
  filters: {
    q: "",
    status: "all",
    format: "all",
    collectionId: "all",
    folderPath: "",
    sort: "recent",
    shelfView:
      typeof localStorage !== "undefined" && localStorage.getItem("aether_shelf_view")
        ? localStorage.getItem("aether_shelf_view")
        : "folders", // folders | grid | spine | list
  },
  expandedFolders: new Set(),
  // Active book reading context
  activeBook: null,
  toc: [],
  chaptersSummary: [],
  highlights: [],
  bookmarks: [],
  currentChapter: 0,
  currentChapterData: null,
  currentPage: 0,
  totalPages: 1,
  mediaPage: 1,
  mediaTotalPages: 1,
  mediaZoom: 1.0,
  comicPages: [],
  isZenMode: false,
  isHudHidden: false,
  isVertical: false,
  isContinuousScroll: false,
  outlineCollapsed: false,
  splitOpen: false,
  inspectorTab: "toc",
  tunerAnchor: null,
  _dismissedPopoverUntil: 0,
  wordCountMode:
    typeof localStorage !== "undefined" && localStorage.getItem("aether_word_count_mode") === "read"
      ? "read"
      : "remaining",
  readingSessionStartMs: 0,
  sessionWordsDelta: 0,
  sessionPagesDelta: 0,
};

export function effectiveBookPrefs(book, settings) {
  const s = settings || state.settings || {};
  const p = book?.prefs || {};
  const isDocFormat = ["md", "html", "docx"].includes(book?.format);
  const verticalSetting = p.vertical_mode ?? (isDocFormat ? "off" : s.vertical_mode ?? "auto");
  const isVertical =
    verticalSetting === "on" || (verticalSetting === "auto" && Boolean(book?.default_vertical));
  return {
    theme: p.theme || s.theme || "obsidian",
    layout: p.layout || (isDocFormat ? "scroll" : s.layout || "paged"),
    vertical_mode: verticalSetting,
    isVertical,
    convert_mode: p.convert_mode || s.convert_mode || "off",
    font_family: p.font_family || s.font_family || "serif-tc",
    font_size: Number(p.font_size ?? s.font_size ?? 19),
    line_height: Number(p.line_height ?? s.line_height ?? 1.82),
    letter_spacing: Number(p.letter_spacing ?? s.letter_spacing ?? 0.02),
    paragraph_spacing: Number(p.paragraph_spacing ?? s.paragraph_spacing ?? 1.05),
    page_width: Number(p.page_width ?? s.page_width ?? 740),
    text_indent: p.text_indent ?? s.text_indent ?? true,
    focus_ruler: p.focus_ruler ?? s.focus_ruler ?? false,
    focus_spotlight: p.focus_spotlight ?? s.focus_spotlight ?? false,
    pdf_tone: p.pdf_tone || s.pdf_tone || "auto",
    pdf_layout: p.pdf_layout || s.pdf_layout || "single",
    comic_mode: p.comic_mode || s.comic_mode || "manga",
  };
}

const VALID_THEMES = new Set(["obsidian", "lunar", "cyber", "eink", "amber"]);

export function applyTheme(themeName) {
  const theme = VALID_THEMES.has(themeName) ? themeName : "obsidian";
  const root = document.documentElement;
  root.classList.add("is-theme-switching");
  root.setAttribute("data-theme", theme);
  void root.offsetWidth;
  setTimeout(() => root.classList.remove("is-theme-switching"), 0);
  if (IS_NATIVE) {
    const isDark = theme === "obsidian" || theme === "cyber" || theme === "amber";
    nativeCall("setAppearance", { dark: isDark });
  }
}

export function resolveFontCss(fontId) {
  const preset = FONT_PRESETS.find((f) => f.id === fontId);
  if (preset) return preset.css;
  const custom = state.customFonts.find((f) => f.name === fontId);
  if (custom) return `"${custom.name}", "PingFang TC", serif`;
  return FONT_PRESETS[0].css;
}

export function applyTypographyVars(prefs) {
  const root = document.documentElement.style;
  root.setProperty("--reader-font", resolveFontCss(prefs.font_family));
  root.setProperty("--reader-size", `${prefs.font_size}px`);
  root.setProperty("--reader-lh", String(prefs.line_height));
  root.setProperty("--reader-ls", `${prefs.letter_spacing}em`);
  root.setProperty("--reader-para-gap", `${prefs.paragraph_spacing}em`);
  root.setProperty("--reader-width", `${prefs.page_width}px`);

  const flow = document.getElementById("reader-flow");
  if (flow) {
    flow.classList.toggle("has-indent", Boolean(prefs.text_indent));
  }
  const stage = document.getElementById("reader-stage");
  if (stage) {
    stage.classList.toggle("focus-spotlight", Boolean(prefs.focus_spotlight));
  }
  const ruler = document.getElementById("focus-ruler");
  if (ruler) {
    ruler.classList.toggle("hidden", !prefs.focus_ruler || state.view !== "reader");
  }
}

export function applyHudOpacityVars(settings = state.settings) {
  const s = settings || {};
  const topOp = Math.max(0.1, Math.min(1, Number(s.hud_top_opacity ?? 0.88)));
  const botOp = Math.max(0.1, Math.min(1, Number(s.hud_bottom_opacity ?? 0.88)));
  const root = document.documentElement.style;
  root.setProperty("--hud-top-opacity", topOp.toFixed(2));
  root.setProperty("--hud-bottom-opacity", botOp.toFixed(2));
}

export async function injectCustomFontFaces(fonts) {
  state.customFonts = fonts || [];
  let styleEl = document.getElementById("aether-custom-fonts-css");
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = "aether-custom-fonts-css";
    document.head.appendChild(styleEl);
  }
  styleEl.textContent = state.customFonts
    .map(
      (f) =>
        `@font-face { font-family: "${f.name.replace(/"/g, "")}"; src: url("${f.url}"); font-display: swap; }`
    )
    .join("\n");
}

export async function saveBookOrGlobalPref(updates) {
  if (state.activeBook) {
    const res = await api(`/api/books/${state.activeBook.id}`, {
      method: "PATCH",
      body: { prefs: updates },
    });
    state.activeBook = res.book;
    const idx = state.books.findIndex((b) => b.id === res.book.id);
    if (idx >= 0) state.books[idx] = res.book;
  } else {
    const res = await api("/api/settings", {
      method: "PUT",
      body: updates,
    });
    state.settings = res.settings;
  }
}
