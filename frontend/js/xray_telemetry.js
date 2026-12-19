/**
 * Book X-Ray (Chapter Density Sparkline & Local Entity Map) + Personal Reading Telemetry Dashboard.
 */

import { api, escapeHtml, showConfirmDialog, showToast } from "./api.js";
import { jumpToMediaPage } from "./pdf_comic.js";
import { loadChapter } from "./reader.js";
import { state } from "./state.js";

export async function openXrayDrawer() {
  const book = state.activeBook;
  if (!book) return;

  document.getElementById("tuner-popover")?.classList.add("hidden");
  document.getElementById("inspector-drawer")?.classList.add("hidden");
  document.getElementById("ai-drawer")?.classList.add("hidden");
  state.tunerAnchor = null;

  const drawer = document.getElementById("xray-drawer");
  const body = document.getElementById("xray-body");
  if (!drawer || !body) return;
  drawer.classList.remove("hidden");
  body.innerHTML = `<div style="color:var(--text-secondary);font-size:13px;">正在進行本地語料透視分析…</div>`;

  const xray = await api(`/api/books/${book.id}/xray`);
  const spark = xray.sparkline || [];
  const hasWords = (xray.total_words || 0) > 0;
  const maxWc = Math.max(1, ...spark.map((s) => s.word_count || 0));

  const barsSvg = hasWords
    ? spark
        .map((s, idx) => {
          const h = Math.max(6, Math.round(((s.word_count || 0) / maxWc) * 48));
          const x = idx * (340 / Math.max(1, spark.length));
          const w = Math.max(2, 340 / Math.max(1, spark.length) - 2);
          const isCur = idx === state.currentChapter;
          return `<rect x="${x.toFixed(1)}" y="${52 - h}" width="${w.toFixed(1)}" height="${h}" rx="2" fill="${isCur ? "var(--accent)" : "rgba(140,175,220,0.35)"}" data-xray-ch="${idx}" style="cursor:pointer;"><title>${escapeHtml(s.title)} (${s.word_count} 字)</title></rect>`;
        })
        .join("")
    : "";

  const entities = xray.entities || [];
  const topMax = Math.max(1, entities[0]?.count || 1);
  const emptyMsg = hasWords
    ? "本文較短，尚未偵測到高頻專有名詞。"
    : "此檔案無內嵌文字層（如掃描 PDF 或純圖漫畫），無法進行語料透視分析。";

  body.innerHTML = `
    <div style="padding:12px;border-radius:14px;border:1px solid var(--border-subtle);background:rgba(255,255,255,0.02);">
      <div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--text-secondary);margin-bottom:8px;">
        <span>章節篇幅光譜 (${xray.chapter_count} 節)</span>
        <span style="font-family:var(--font-mono);">${(xray.total_words || 0).toLocaleString()} 字</span>
      </div>
      ${
        barsSvg
          ? `<svg viewBox="0 0 340 54" style="width:100%;height:56px;display:block;">${barsSvg}</svg>`
          : `<div style="font-size:12px;color:var(--text-muted);padding:8px 0;">無可分析文字篇幅</div>`
      }
    </div>

    <div style="font-size:11.5px;font-weight:600;color:var(--text-muted);letter-spacing:0.06em;margin-top:4px;">高頻人物 / 核心概念（點擊展開脈絡）</div>
    ${
      entities.length
        ? entities
            .map(
              (ent, idx) => `
          <div class="note-card" data-ent-idx="${idx}">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span style="font-weight:600;font-size:13.5px;">${escapeHtml(ent.term)}</span>
              <span style="font-family:var(--font-mono);font-size:11.5px;color:var(--accent);">${ent.count} 次</span>
            </div>
            <div style="height:4px;border-radius:4px;background:rgba(140,160,190,0.14);overflow:hidden;">
              <div style="height:100%;width:${Math.round((ent.count / topMax) * 100)}%;background:linear-gradient(90deg,var(--accent),var(--accent-2));"></div>
            </div>
            <div class="hidden" id="xray-mentions-${idx}" style="display:flex;flex-direction:column;gap:6px;margin-top:4px;">
              ${(ent.mentions || [])
                .map(
                  (m) => `
                <button class="toc-node-btn" style="font-size:12px;background:rgba(255,255,255,0.03);padding:6px 8px;" data-jump-xch="${m.chapter_index}" data-jump-term="${escapeHtml(ent.term)}">
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(m.chapter_title)}：${escapeHtml(m.snippet)}</span>
                </button>
              `
                )
                .join("")}
            </div>
          </div>
        `
            )
            .join("")
        : `<div style="font-size:13px;color:var(--text-muted);">${emptyMsg}</div>`
    }
  `;

  body.querySelectorAll("[data-xray-ch]").forEach((rect) => {
    rect.addEventListener("click", async () => {
      const ch = Number(rect.getAttribute("data-xray-ch"));
      if (book.format === "pdf") await jumpToMediaPage(ch + 1);
      else await loadChapter(ch);
    });
  });

  body.querySelectorAll("[data-ent-idx]").forEach((card) => {
    card.addEventListener("click", (e) => {
      if (e.target.closest("[data-jump-xch]")) return;
      const box = document.getElementById(`xray-mentions-${card.getAttribute("data-ent-idx")}`);
      box?.classList.toggle("hidden");
    });
  });

  body.querySelectorAll("[data-jump-xch]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const ch = Number(btn.getAttribute("data-jump-xch"));
      const term = btn.getAttribute("data-jump-term");
      if (book.format === "pdf") await jumpToMediaPage(ch + 1);
      else await loadChapter(ch, { highlightQuery: term });
    });
  });
}

export async function refreshMiniTelemetry() {
  try {
    const data = await api("/api/telemetry/summary");
    const streakEl = document.getElementById("mini-streak");
    const todayEl = document.getElementById("mini-today-min");
    const speedEl = document.getElementById("mini-speed");
    if (streakEl) streakEl.textContent = `${data.streak_days || 0} 天連續`;
    if (todayEl) todayEl.textContent = `${Math.round(data.today_minutes || 0)}m`;
    if (speedEl) speedEl.textContent = data.speed_cpm ? `${data.speed_cpm} 字/分` : "今日專注";
  } catch {
    // ignore startup race
  }
}

function renderTelemetryContent(body, t) {
  const heat = t.heatmap || [];
  const cols = [];
  for (let i = 0; i < heat.length; i += 7) {
    const slice = heat.slice(i, i + 7);
    const cells = slice
      .map((d) => {
        const m = d.minutes || 0;
        const lvl = m === 0 ? 0 : m < 10 ? 1 : m < 25 ? 2 : m < 50 ? 3 : 4;
        return `<div class="heatmap-cell" data-level="${lvl}" title="${d.day}：${m} 分鐘 / ${d.words} 字"></div>`;
      })
      .join("");
    cols.push(`<div class="heatmap-col">${cells}</div>`);
  }

  const fmtRows = (t.formats || [])
    .map(
      (f) => `
      <div style="display:flex;align-items:center;justify-content:space-between;font-size:12.5px;padding:6px 10px;border-radius:8px;background:rgba(255,255,255,0.03);">
        <span style="font-family:var(--font-mono);color:var(--accent);">${escapeHtml(f.format.toUpperCase())}</span>
        <span>${f.count} 本</span>
      </div>
    `
    )
    .join("");

  body.innerHTML = `
    <div class="stats-kpi-grid">
      <div class="kpi-box"><div class="kpi-val">${Math.round(t.total_minutes || 0)}m</div><div class="kpi-lbl">累積深度閱讀</div></div>
      <div class="kpi-box"><div class="kpi-val">${t.streak_days || 0} 天</div><div class="kpi-lbl">目前連續閱讀</div></div>
      <div class="kpi-box"><div class="kpi-val">${t.speed_cpm || "—"}</div><div class="kpi-lbl">平均讀速 (字/分)</div></div>
      <div class="kpi-box"><div class="kpi-val">${t.highlight_count || 0}</div><div class="kpi-lbl">劃線靈感典藏</div></div>
    </div>

    <div style="padding:16px;border-radius:16px;border:1px solid var(--border-subtle);background:rgba(255,255,255,0.02);">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
        <span style="font-size:13px;font-weight:600;">16 週閱讀能量熱力圖</span>
        <span style="font-size:11.5px;color:var(--text-muted);">累計已讀 ${(t.total_words || 0).toLocaleString()} 字 · 已完讀 ${t.finished_books || 0}/${t.total_books || 0} 本</span>
      </div>
      <div class="heatmap-grid">${cols.join("")}</div>
    </div>

    <div>
      <div style="font-size:12.5px;font-weight:600;margin-bottom:8px;color:var(--text-secondary);">書庫格式分佈</div>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;">
        ${fmtRows || `<span style="color:var(--text-muted);font-size:12px;">尚無書籍</span>`}
      </div>
    </div>

    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap;padding:12px 14px;border-radius:12px;border:1px solid var(--border-subtle);background:rgba(255,255,255,0.02);font-size:12px;line-height:1.6;color:var(--text-secondary);">
      <div style="flex:1;min-width:240px;">
        <strong style="color:var(--text-primary);">統計計算方式：</strong>系統僅在視窗可見且 90 秒內有翻頁／捲動操作時累計閱讀時數，單次查閱短於 15 秒不會計入；單頁停留不足 2.5 秒的快速翻找不計入字數，平均讀速亦會自動排除極端快速翻頁與無字數漫畫，僅取正常文字閱讀區間（40–1,500 字/分）。
      </div>
      <button type="button" class="pill-btn danger" id="btn-reset-telemetry" style="flex-shrink:0;">↺ 重置統計數據</button>
    </div>
  `;

  document.getElementById("btn-reset-telemetry")?.addEventListener("click", async () => {
    const ok = await showConfirmDialog({
      title: "重置所有閱讀統計？",
      message: "確定要清除過往的累積閱讀時間、連續天數與讀速統計嗎？（不會影響書籍進度、書籤或劃線筆記）",
      confirmLabel: "確認重置統計",
      doubleStep: true,
    });
    if (!ok) return;
    const res = await api("/api/telemetry/reset", { method: "POST", body: {} });
    renderTelemetryContent(body, res.summary);
    await refreshMiniTelemetry();
    showToast("已重置閱讀遙測統計數據");
  });
}

export async function openTelemetryModal() {
  const backdrop = document.getElementById("telemetry-backdrop");
  const body = document.getElementById("telemetry-body");
  if (!backdrop || !body) return;
  backdrop.classList.remove("hidden");
  body.innerHTML = `<div style="color:var(--text-secondary);">載入閱讀統計數據中…</div>`;

  const t = await api("/api/telemetry/summary");
  renderTelemetryContent(body, t);
}

export function initXrayAndTelemetryUI() {
  document.getElementById("btn-xray-close")?.addEventListener("click", () => {
    document.getElementById("xray-drawer")?.classList.add("hidden");
  });
  document.getElementById("btn-telemetry")?.addEventListener("click", openTelemetryModal);
  document.getElementById("btn-telemetry-close")?.addEventListener("click", () => {
    document.getElementById("telemetry-backdrop")?.classList.add("hidden");
  });
  document.getElementById("telemetry-backdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "telemetry-backdrop") e.target.classList.add("hidden");
  });
}
