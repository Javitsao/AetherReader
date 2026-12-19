/**
 * Aether Reader Frontend Entry Point — wires all modular components and native hooks.
 */

import { api } from "./api.js";
import { initAiAndSettingsUI, openAiDrawer, openSettingsModal } from "./ai_copilot.js";
import { initAnnotationsUI, registerAnnotationCallbacks } from "./annotations.js";
import { initCommandPalette, openPalette, registerPaletteCallbacks } from "./command_palette.js";
import { initHudAndShortcuts, registerHudCallbacks, revealHudTemporarily, syncHudAndTimeline, syncTunerUI } from "./hud.js";
import { importLocalPaths, initLibraryUI, refreshLibrary, registerOpenBookHandler } from "./library.js";
import { initMediaEvents, jumpToMediaPage, registerMediaCallbacks } from "./pdf_comic.js";
import {
  initReaderEvents,
  loadChapter,
  openBook,
  registerReaderCallbacks,
  scheduleProgressSave,
  scrollElementIntoReaderView,
} from "./reader.js";
import { applyHudOpacityVars, applyTheme, injectCustomFontFaces, state } from "./state.js";
import { initTtsUI, stopTts, toggleTtsHud } from "./tts.js";
import { initXrayAndTelemetryUI, openTelemetryModal, openXrayDrawer, refreshMiniTelemetry } from "./xray_telemetry.js";

// Wire cross-module callbacks cleanly (no circular dependencies)
registerOpenBookHandler((bookId) => openBook(bookId));

registerReaderCallbacks({
  syncHud: syncHudAndTimeline,
  syncTuner: syncTunerUI,
  stopTts,
  onReturnLibrary: () => {
    refreshLibrary();
    refreshMiniTelemetry();
  },
});

registerMediaCallbacks({
  syncHud: syncHudAndTimeline,
  scheduleSave: scheduleProgressSave,
  openAiText: (text) => openAiDrawer(text, "explain"),
  toggleHud: () => {
    const view = document.getElementById("reader-view");
    if (!view || state.isZenMode) return;
    if (state.isHudHidden) {
      revealHudTemporarily();
    } else {
      state.isHudHidden = true;
      view.classList.add("is-hud-hidden");
    }
  },
});

registerAnnotationCallbacks({
  jumpToChapter: (chIdx, anchor, offsetRatio, extra = {}) =>
    loadChapter(chIdx, { anchor: anchor || "", offsetRatio: offsetRatio ?? null, ...extra }),
  jumpToMediaPage: (p) => jumpToMediaPage(p),
  openAiWithSelection: (txt) => openAiDrawer(txt, "explain"),
  updateTimelineMarkers: syncHudAndTimeline,
  scrollToElement: (el) => scrollElementIntoReaderView(el),
});

registerHudCallbacks({
  openPalette: (q) => openPalette(q),
  openXray: () => {
    const drawer = document.getElementById("xray-drawer");
    if (drawer && !drawer.classList.contains("hidden")) drawer.classList.add("hidden");
    else openXrayDrawer();
  },
  toggleTts: () => toggleTtsHud(),
  toggleAi: () => {
    const drawer = document.getElementById("ai-drawer");
    if (drawer?.classList.contains("hidden")) openAiDrawer("");
    else drawer?.classList.add("hidden");
  },
  openSettings: () => openSettingsModal(),
});

registerPaletteCallbacks({
  openXray: () => openXrayDrawer(),
  toggleTts: () => toggleTtsHud(),
  openTelemetry: () => openTelemetryModal(),
  openSettings: () => openSettingsModal(),
});

// Native macOS Dock / Finder "Open With" bridge
window.__aetherOpenPaths = async (paths) => {
  await importLocalPaths(paths, true);
};

async function bootstrap() {
  initLibraryUI();
  initReaderEvents();
  initMediaEvents();
  initAnnotationsUI();
  initHudAndShortcuts();
  initCommandPalette();
  initXrayAndTelemetryUI();
  initTtsUI();
  initAiAndSettingsUI();

  const [setRes, fontsRes] = await Promise.all([api("/api/settings"), api("/api/fonts")]);
  state.settings = setRes.settings;
  if (state.settings?.word_count_mode === "read" || state.settings?.word_count_mode === "remaining") {
    state.wordCountMode = state.settings.word_count_mode;
  }
  applyTheme(state.settings.theme || "obsidian");
  applyHudOpacityVars(state.settings);
  await injectCustomFontFaces(fontsRes.fonts || []);

  await refreshLibrary();
  await refreshMiniTelemetry();
}

bootstrap().catch((err) => {
  console.error("Aether bootstrap error:", err);
});
