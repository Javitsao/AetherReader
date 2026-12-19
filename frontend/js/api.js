/**
 * Shared HTTP API client, URL token helper, global state store, and toast notifications.
 */

const urlParams = new URLSearchParams(window.location.search);
export const SESSION_TOKEN = urlParams.get("token") || "";
export const IS_NATIVE = Boolean(window.webkit?.messageHandlers?.aether) || urlParams.get("native") === "1";

if (IS_NATIVE) {
  document.body.classList.add("is-native");
}

export function authHeaders(extra = {}) {
  const h = { ...extra };
  if (SESSION_TOKEN) {
    h["X-Aether-Token"] = SESSION_TOKEN;
  }
  return h;
}

export async function api(path, options = {}) {
  const opts = {
    credentials: "same-origin",
    ...options,
    headers: authHeaders(options.headers || {}),
  };
  if (opts.body && typeof opts.body === "object" && !(opts.body instanceof FormData) && !(opts.body instanceof Blob) && !(opts.body instanceof ArrayBuffer)) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(opts.body);
  }
  const resp = await fetch(path, opts);
  const ctype = resp.headers.get("Content-Type") || "";
  if (!resp.ok) {
    let msg = `HTTP ${resp.status}`;
    if (ctype.includes("application/json")) {
      const err = await resp.json().catch(() => ({}));
      if (err.error) msg = err.error;
    }
    throw new Error(msg);
  }
  if (ctype.includes("application/json")) {
    return resp.json();
  }
  return resp;
}

export function showToast(message, durationMs = 2600) {
  const stack = document.getElementById("toast-stack");
  if (!stack) return;
  const text = String(message ?? "");
  for (const prev of Array.from(stack.children)) {
    if (prev.textContent === text) {
      clearTimeout(Number(prev.dataset.timerId || 0));
      clearTimeout(Number(prev.dataset.removeTimerId || 0));
      prev.remove();
    }
  }
  while (stack.children.length >= 3) {
    const oldest = stack.firstElementChild;
    clearTimeout(Number(oldest?.dataset.timerId || 0));
    clearTimeout(Number(oldest?.dataset.removeTimerId || 0));
    oldest?.remove();
  }
  const el = document.createElement("div");
  el.className = "toast-item glass-panel";
  el.textContent = text;
  stack.appendChild(el);
  const tid = setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 220ms ease";
    const rid = setTimeout(() => el.remove(), 240);
    el.dataset.removeTimerId = String(rid);
  }, durationMs);
  el.dataset.timerId = String(tid);
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Custom glass confirmation dialog (supports optional two-click safety confirmation).
 */
export function showConfirmDialog({
  title = "確認操作",
  message = "",
  confirmLabel = "確認",
  doubleStep = true,
  step2Note = "⚠ 請再次點擊下方紅色按鈕以進行最終確認（重設後無法復原）。",
} = {}) {
  return new Promise((resolve) => {
    const backdrop = document.getElementById("confirm-backdrop");
    const titleEl = document.getElementById("confirm-title");
    const msgEl = document.getElementById("confirm-message");
    const step2El = document.getElementById("confirm-step2-note");
    const okBtn = document.getElementById("btn-confirm-ok");
    const cancelBtn = document.getElementById("btn-confirm-cancel");
    const closeBtn = document.getElementById("btn-confirm-close");
    if (!backdrop || !okBtn) {
      resolve(false);
      return;
    }

    let step = 1;
    let settled = false;
    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    if (step2El) step2El.textContent = step2Note;
    step2El?.classList.add("hidden");
    okBtn.textContent = confirmLabel;
    okBtn.classList.remove("is-armed");
    backdrop.classList.remove("hidden");

    const finish = (result) => {
      if (settled) return;
      settled = true;
      okBtn.removeEventListener("click", onOk);
      cancelBtn?.removeEventListener("click", onCancel);
      closeBtn?.removeEventListener("click", onCancel);
      backdrop.removeEventListener("click", onBackdrop);
      window.removeEventListener("keydown", onKey, true);
      backdrop.classList.add("hidden");
      okBtn.classList.remove("is-armed");
      step2El?.classList.add("hidden");
      resolve(result);
    };

    const onCancel = () => finish(false);
    const onBackdrop = (e) => {
      if (e.target === backdrop) finish(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        finish(false);
      }
    };
    const onOk = () => {
      if (doubleStep && step === 1) {
        step = 2;
        step2El?.classList.remove("hidden");
        okBtn.textContent = `再次點擊：${confirmLabel}`;
        okBtn.classList.add("is-armed");
        return;
      }
      finish(true);
    };

    okBtn.addEventListener("click", onOk);
    cancelBtn?.addEventListener("click", onCancel);
    closeBtn?.addEventListener("click", onCancel);
    backdrop.addEventListener("click", onBackdrop);
    window.addEventListener("keydown", onKey, true);
  });
}

/**
 * Custom glass single-line input prompt modal (avoids native window.prompt).
 */
export function showInputDialog({
  title = "輸入內容",
  message = "",
  placeholder = "",
  defaultValue = "",
  confirmLabel = "確認",
} = {}) {
  return new Promise((resolve) => {
    const backdrop = document.getElementById("input-modal-backdrop");
    const titleEl = document.getElementById("input-modal-title");
    const msgEl = document.getElementById("input-modal-message");
    const fieldEl = document.getElementById("input-modal-field");
    const okBtn = document.getElementById("btn-input-ok");
    const cancelBtn = document.getElementById("btn-input-cancel");
    const closeBtn = document.getElementById("btn-input-close");
    if (!backdrop || !fieldEl || !okBtn) {
      resolve(null);
      return;
    }

    let settled = false;
    if (titleEl) titleEl.textContent = title;
    if (msgEl) {
      msgEl.textContent = message;
      msgEl.classList.toggle("hidden", !message);
    }
    fieldEl.placeholder = placeholder;
    fieldEl.value = defaultValue;
    okBtn.textContent = confirmLabel;
    backdrop.classList.remove("hidden");
    setTimeout(() => {
      fieldEl.focus();
      fieldEl.select();
    }, 0);

    const finish = (val) => {
      if (settled) return;
      settled = true;
      okBtn.removeEventListener("click", onOk);
      cancelBtn?.removeEventListener("click", onCancel);
      closeBtn?.removeEventListener("click", onCancel);
      backdrop.removeEventListener("click", onBackdrop);
      fieldEl.removeEventListener("keydown", onFieldKey);
      window.removeEventListener("keydown", onKey, true);
      backdrop.classList.add("hidden");
      resolve(val);
    };

    const onCancel = () => finish(null);
    const onOk = () => finish(fieldEl.value);
    const onBackdrop = (e) => {
      if (e.target === backdrop) finish(null);
    };
    const onFieldKey = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        onOk();
      }
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        finish(null);
      }
    };

    okBtn.addEventListener("click", onOk);
    cancelBtn?.addEventListener("click", onCancel);
    closeBtn?.addEventListener("click", onCancel);
    backdrop.addEventListener("click", onBackdrop);
    fieldEl.addEventListener("keydown", onFieldKey);
    window.addEventListener("keydown", onKey, true);
  });
}

export function nativeCall(action, payload = {}) {
  return new Promise((resolve) => {
    const handler = window.webkit?.messageHandlers?.aether;
    if (!handler) {
      resolve(null);
      return;
    }
    const cbId = "cb_" + Math.random().toString(36).slice(2);
    window.__aetherCallbacks = window.__aetherCallbacks || {};
    window.__aetherCallbacks[cbId] = (result) => {
      delete window.__aetherCallbacks[cbId];
      resolve(result);
    };
    handler.postMessage({ action, callbackId: cbId, ...payload });
  });
}

window.__aetherResolveCallback = (cbId, result) => {
  const fn = window.__aetherCallbacks?.[cbId];
  if (fn) fn(result);
};

export const FONT_PRESETS = [
  { id: "serif-tc", label: "出版宋體（宋體 / Noto Serif TC）", css: '"Songti TC", "Noto Serif TC", "Hiragino Mincho ProN", "New York", Georgia, serif' },
  { id: "sans-tc", label: "現代黑體（蘋方 / SF Pro）", css: '"PingFang TC", -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif' },
  { id: "kai-tc", label: "手寫楷體（標楷 / Kaiti TC）", css: '"Kaiti TC", "DFKai-SB", "BiauKai", "Songti TC", serif' },
  { id: "newyork", label: "Apple New York / Georgia", css: '"New York", Georgia, "Songti TC", serif' },
  { id: "mono", label: "技術等寬（SF Mono / JetBrains）", css: '"SF Mono", "JetBrains Mono", ui-monospace, Menlo, "PingFang TC", monospace' },
];
