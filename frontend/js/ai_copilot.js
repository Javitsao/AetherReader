/**
 * AI Reading Copilot Drawer + Global System & AI Provider Settings Modal.
 */

import { api, escapeHtml, showConfirmDialog, showToast } from "./api.js";
import { applyHudOpacityVars, applyTheme, effectiveBookPrefs, state } from "./state.js";

function renderSimpleMarkdown(md) {
  const esc = escapeHtml(md);
  return esc
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\n\n+/g, "</p><p>")
    .replace(/\n/g, "<br>");
}

export function updateAiBadge() {
  const badge = document.getElementById("ai-provider-badge");
  if (!badge) return;
  const ai = state.settings?.ai;
  if (ai?.enabled) {
    badge.textContent = `${(ai.provider || "ollama").toUpperCase()} · ${ai.model || "預設模型"}`;
  } else {
    badge.textContent = "尚未啟用（點右側「設定」開啟）";
  }
}

export function openAiDrawer(selectedText = "", autoAction = null) {
  document.getElementById("tuner-popover")?.classList.add("hidden");
  document.getElementById("inspector-drawer")?.classList.add("hidden");
  document.getElementById("xray-drawer")?.classList.add("hidden");
  state.tunerAnchor = null;

  const drawer = document.getElementById("ai-drawer");
  const ctxInput = document.getElementById("ai-context-input");
  if (!drawer) return;
  drawer.classList.remove("hidden");
  updateAiBadge();

  if (selectedText && ctxInput) {
    ctxInput.value = selectedText;
  }
  if (autoAction && selectedText) {
    askAi(autoAction);
  }
}

async function askAi(action) {
  const area = document.getElementById("ai-response-area");
  const ctxText = document.getElementById("ai-context-input")?.value.trim() || "";
  const question = document.getElementById("ai-question-input")?.value.trim() || "";
  if (!area) return;

  area.innerHTML = `<div style="color:var(--accent);font-size:12.5px;">✦ 正在思考與分析中…</div>`;
  try {
    const res = await api("/api/ai/ask", {
      method: "POST",
      body: {
        action,
        selected_text: ctxText,
        question,
        book_title: state.activeBook?.title || "",
        chapter_title: state.currentChapterData?.title || "",
      },
    });
    area.innerHTML = `
      <div style="padding:12px 14px;border-radius:12px;border:1px solid var(--border-subtle);background:rgba(255,255,255,0.03);">
        <div style="font-size:11px;color:var(--text-muted);margin-bottom:6px;">${escapeHtml(res.provider.toUpperCase())} · ${escapeHtml(res.model)}</div>
        <p style="margin:0;">${renderSimpleMarkdown(res.answer)}</p>
      </div>
    `;
  } catch (err) {
    area.innerHTML = `<div style="padding:10px 12px;border-radius:10px;border:1px solid var(--danger-border);background:var(--danger-bg);color:var(--danger-text);font-size:12.5px;">${escapeHtml(err.message)}</div>`;
  }
}

function syncSettingsFormFromState() {
  const ai = state.settings?.ai || {};
  document.getElementById("set-theme").value = state.settings.theme || "obsidian";
  const topOp = Math.max(0.1, Math.min(1, Number(state.settings.hud_top_opacity ?? 0.88)));
  const botOp = Math.max(0.1, Math.min(1, Number(state.settings.hud_bottom_opacity ?? 0.88)));
  const topEl = document.getElementById("set-hud-top-opacity");
  const botEl = document.getElementById("set-hud-bottom-opacity");
  const topVal = document.getElementById("set-hud-top-opacity-val");
  const botVal = document.getElementById("set-hud-bottom-opacity-val");
  if (topEl) topEl.value = topOp.toFixed(2);
  if (botEl) botEl.value = botOp.toFixed(2);
  if (topVal) topVal.textContent = `${Math.round(topOp * 100)}%`;
  if (botVal) botVal.textContent = `${Math.round(botOp * 100)}%`;

  document.getElementById("set-ai-enabled").checked = Boolean(ai.enabled);
  document.getElementById("set-ai-provider").value = ai.provider || "ollama";
  document.getElementById("set-ai-model").value = ai.model || "";
  document.getElementById("set-ai-url").value = ai.base_url || "";
  document.getElementById("set-ai-key").value = ai.api_key || "";
  document.getElementById("set-ai-prompt").value = ai.system_prompt || "";
  document.getElementById("ai-test-status").textContent = "";
}

export async function openSettingsModal() {
  const res = await api("/api/settings");
  state.settings = res.settings;
  syncSettingsFormFromState();
  document.getElementById("settings-backdrop")?.classList.remove("hidden");
}

function collectSettingsForm() {
  return {
    theme: document.getElementById("set-theme").value,
    hud_top_opacity: Number(document.getElementById("set-hud-top-opacity")?.value ?? 0.88),
    hud_bottom_opacity: Number(document.getElementById("set-hud-bottom-opacity")?.value ?? 0.88),
    ai: {
      enabled: document.getElementById("set-ai-enabled").checked,
      provider: document.getElementById("set-ai-provider").value,
      model: document.getElementById("set-ai-model").value.trim(),
      base_url: document.getElementById("set-ai-url").value.trim(),
      api_key: document.getElementById("set-ai-key").value.trim(),
      system_prompt: document.getElementById("set-ai-prompt").value.trim(),
    },
  };
}

export function initAiAndSettingsUI() {
  document.getElementById("btn-ai-close")?.addEventListener("click", () => {
    document.getElementById("ai-drawer")?.classList.add("hidden");
  });
  document.getElementById("btn-ai-config")?.addEventListener("click", () => {
    document.getElementById("ai-drawer")?.classList.add("hidden");
    openSettingsModal();
  });

  document.querySelectorAll("#ai-drawer [data-ai-action]").forEach((btn) => {
    btn.addEventListener("click", () => askAi(btn.getAttribute("data-ai-action")));
  });
  document.getElementById("btn-ai-send")?.addEventListener("click", () => askAi("ask"));
  document.getElementById("ai-question-input")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") askAi("ask");
  });

  // Settings Modal
  document.getElementById("btn-settings")?.addEventListener("click", openSettingsModal);
  const closeSettings = (revert = true) => {
    document.getElementById("settings-backdrop")?.classList.add("hidden");
    if (revert) applyHudOpacityVars(state.settings);
  };
  document.getElementById("btn-settings-close")?.addEventListener("click", () => closeSettings(true));
  document.getElementById("settings-backdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "settings-backdrop") closeSettings(true);
  });

  const syncLiveOpacity = () => {
    const topOp = Number(document.getElementById("set-hud-top-opacity")?.value ?? 0.88);
    const botOp = Number(document.getElementById("set-hud-bottom-opacity")?.value ?? 0.88);
    const topVal = document.getElementById("set-hud-top-opacity-val");
    const botVal = document.getElementById("set-hud-bottom-opacity-val");
    if (topVal) topVal.textContent = `${Math.round(topOp * 100)}%`;
    if (botVal) botVal.textContent = `${Math.round(botOp * 100)}%`;
    applyHudOpacityVars({ hud_top_opacity: topOp, hud_bottom_opacity: botOp });
  };
  document.getElementById("set-hud-top-opacity")?.addEventListener("input", syncLiveOpacity);
  document.getElementById("set-hud-bottom-opacity")?.addEventListener("input", syncLiveOpacity);

  document.getElementById("set-ai-provider")?.addEventListener("change", (e) => {
    const p = e.target.value;
    const urlEl = document.getElementById("set-ai-url");
    const modEl = document.getElementById("set-ai-model");
    if (p === "ollama") {
      urlEl.value = "http://127.0.0.1:11434";
      modEl.value = "qwen2.5:7b";
    } else if (p === "openai") {
      urlEl.value = "https://api.openai.com/v1";
      modEl.value = "gpt-4o-mini";
    } else if (p === "gemini") {
      urlEl.value = "https://generativelanguage.googleapis.com";
      modEl.value = "gemini-2.5-flash";
    } else if (p === "anthropic") {
      urlEl.value = "https://api.anthropic.com";
      modEl.value = "claude-3-5-sonnet-latest";
    }
  });

  document.getElementById("btn-test-ai")?.addEventListener("click", async () => {
    const status = document.getElementById("ai-test-status");
    const form = collectSettingsForm();
    status.textContent = "測試連線中…";
    status.style.color = "var(--text-secondary)";
    try {
      const res = await api("/api/ai/test", { method: "POST", body: form.ai });
      status.textContent = `✓ ${res.reply.slice(0, 40)}`;
      status.style.color = "var(--success-text)";
    } catch (err) {
      status.textContent = `✕ ${err.message}`;
      status.style.color = "var(--danger-text)";
    }
  });

  document.getElementById("btn-reset-settings")?.addEventListener("click", async () => {
    const ok = await showConfirmDialog({
      title: "恢復系統預設設定？",
      message: "確定要將全局主題、上下工具列透明度與 AI 副駕駛設定重設為出廠預設值嗎？（不會影響您的書庫、進度與筆記）",
      confirmLabel: "恢復系統預設",
      doubleStep: true,
    });
    if (!ok) return;
    const res = await api("/api/settings/reset", { method: "POST" });
    state.settings = res.settings;
    const activeTheme =
      state.view === "reader" && state.activeBook
        ? effectiveBookPrefs(state.activeBook, state.settings).theme
        : state.settings.theme;
    applyTheme(activeTheme);
    applyHudOpacityVars(state.settings);
    syncSettingsFormFromState();
    updateAiBadge();
    showToast("已恢復系統預設設定");
  });

  document.getElementById("btn-save-settings")?.addEventListener("click", async () => {
    const payload = collectSettingsForm();
    const res = await api("/api/settings", { method: "PUT", body: payload });
    state.settings = res.settings;
    const activeTheme =
      state.view === "reader" && state.activeBook
        ? effectiveBookPrefs(state.activeBook, state.settings).theme
        : state.settings.theme;
    applyTheme(activeTheme);
    applyHudOpacityVars(state.settings);
    updateAiBadge();
    closeSettings(false);
    showToast("系統與 AI 設定已儲存");
  });
}
