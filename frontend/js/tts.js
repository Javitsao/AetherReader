/**
 * Floating Acoustic Waveform TTS Reader — macOS AVSpeechSynthesizer native bridge + Web Speech fallback.
 */

import { IS_NATIVE, escapeHtml, nativeCall, showToast } from "./api.js";
import { scrollElementIntoReaderView } from "./reader.js";
import { state } from "./state.js";

let _isPlaying = false;
let _isPaused = false;

export function isTtsPlaying() {
  return _isPlaying;
}
let _sentences = [];
let _sentenceIdx = 0;
let _waveAnimId = null;
let _sleepTimer = null;
let _voices = [];

function clearSentenceHighlight() {
  document.querySelectorAll("mark.aether-tts-active").forEach((m) => {
    m.replaceWith(document.createTextNode(m.textContent));
  });
  document.getElementById("reader-flow")?.normalize();
}

function collectSentencesFromFlow() {
  if (!state.activeBook || ["pdf", "cbz"].includes(state.activeBook.format)) return [];
  const flow = document.getElementById("reader-flow");
  if (!flow) return [];
  const blocks = Array.from(flow.querySelectorAll("h1, h2, h3, h4, p, li, blockquote"));
  const items = [];
  for (const el of blocks) {
    const raw = (el.textContent || "").trim();
    if (!raw) continue;
    const parts = raw.split(/(?<=[。！？.!?\n])/).map((s) => s.trim()).filter(Boolean);
    for (const p of parts) {
      items.push({ el, text: p });
    }
  }
  return items;
}

function highlightActiveSentence(item) {
  clearSentenceHighlight();
  if (!item?.el) return;
  const walker = document.createTreeWalker(item.el, NodeFilter.SHOW_TEXT);
  let tn;
  while ((tn = walker.nextNode())) {
    const idx = tn.nodeValue.indexOf(item.text.slice(0, Math.min(18, item.text.length)));
    if (idx >= 0) {
      const len = Math.min(tn.nodeValue.length - idx, item.text.length);
      const range = document.createRange();
      range.setStart(tn, idx);
      range.setEnd(tn, idx + len);
      const mark = document.createElement("mark");
      mark.className = "aether-tts-active";
      try {
        range.surroundContents(mark);
        scrollElementIntoReaderView(mark);
      } catch {
        scrollElementIntoReaderView(item.el);
      }
      return;
    }
  }
  scrollElementIntoReaderView(item.el);
}

function drawWaveform() {
  const canvas = document.getElementById("tts-wave-canvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const barCount = 18;
  const gap = 3;
  const barW = (w - gap * (barCount - 1)) / barCount;
  const now = Date.now() / 180;
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#64d2ff";
  ctx.fillStyle = accent;

  for (let i = 0; i < barCount; i++) {
    const amp = _isPlaying && !_isPaused
      ? 0.25 + 0.75 * Math.abs(Math.sin(now + i * 0.55) * Math.cos(now * 0.4 + i * 0.2))
      : 0.14;
    const bh = Math.max(3, Math.round(amp * (h - 4)));
    const x = i * (barW + gap);
    const y = Math.round((h - bh) / 2);
    ctx.beginPath();
    ctx.roundRect(x, y, barW, bh, 2);
    ctx.fill();
  }

  if (_isPlaying) {
    _waveAnimId = requestAnimationFrame(drawWaveform);
  }
}

async function loadVoices() {
  const sel = document.getElementById("tts-voice");
  if (!sel) return;

  if (IS_NATIVE) {
    _voices = (await nativeCall("ttsVoices")) || [];
  } else if ("speechSynthesis" in window) {
    _voices = window.speechSynthesis.getVoices().map((v) => ({
      id: v.voiceURI,
      name: v.name,
      lang: v.lang,
    }));
  }

  const preferred = _voices.filter((v) => /^(zh|en|ja)/i.test(v.lang || ""));
  const list = preferred.length ? preferred : _voices;
  if (!list.length) {
    sel.innerHTML = `<option value="">系統預設語音</option>`;
    return;
  }
  sel.innerHTML = list
    .map((v) => {
      const hasLang = v.lang && v.name.toLowerCase().includes(v.lang.toLowerCase());
      const label = hasLang || !v.lang ? v.name : `${v.name} (${v.lang})`;
      return `<option value="${escapeHtml(v.id)}">${escapeHtml(label)}</option>`;
    })
    .join("");
  const zhTw = list.find((v) => /zh[-_]TW/i.test(v.lang || ""));
  if (zhTw) sel.value = zhTw.id;
}

async function speakNextSentence() {
  if (!_isPlaying || _isPaused) return;
  if (_sentenceIdx >= _sentences.length) {
    stopTts();
    showToast("本章語音朗讀完成");
    return;
  }

  const item = _sentences[_sentenceIdx];
  highlightActiveSentence(item);

  const rate = Number(document.getElementById("tts-rate")?.value || 1.05);
  const voiceId = document.getElementById("tts-voice")?.value || "";

  if (IS_NATIVE) {
    const res = await nativeCall("ttsSpeak", { text: item.text, rate, voiceId });
    if (_isPlaying && !_isPaused && res?.finished) {
      _sentenceIdx += 1;
      speakNextSentence();
    }
    return;
  }

  if (!("speechSynthesis" in window)) {
    showToast("此瀏覽器不支援 Web Speech 語音朗讀");
    stopTts();
    return;
  }

  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(item.text);
  utter.rate = rate;
  const v = window.speechSynthesis.getVoices().find((x) => x.voiceURI === voiceId);
  if (v) utter.voice = v;
  utter.onend = () => {
    if (_isPlaying && !_isPaused) {
      _sentenceIdx += 1;
      speakNextSentence();
    }
  };
  utter.onerror = () => {
    if (_isPlaying && !_isPaused) {
      _sentenceIdx += 1;
      speakNextSentence();
    }
  };
  window.speechSynthesis.speak(utter);
}

export function stopTts() {
  _isPlaying = false;
  _isPaused = false;
  cancelAnimationFrame(_waveAnimId);
  clearTimeout(_sleepTimer);
  clearSentenceHighlight();
  if (IS_NATIVE) {
    nativeCall("ttsStop");
  } else if ("speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
  const btn = document.getElementById("tts-play-pause");
  if (btn) btn.textContent = "▶";
  drawWaveform();
}

export async function toggleTtsHud() {
  const hud = document.getElementById("tts-hud");
  if (!hud) return;
  if (state.activeBook && ["pdf", "cbz"].includes(state.activeBook.format)) {
    stopTts();
    hud.classList.add("hidden");
    showToast("PDF 與漫畫模式不支援語音朗讀");
    return;
  }
  const wasHidden = hud.classList.contains("hidden");
  if (wasHidden) {
    document.getElementById("tuner-popover")?.classList.add("hidden");
    document.getElementById("inspector-drawer")?.classList.add("hidden");
    document.getElementById("xray-drawer")?.classList.add("hidden");
    document.getElementById("ai-drawer")?.classList.add("hidden");
    document.getElementById("footnote-popover")?.classList.add("hidden");
    state.tunerAnchor = null;
    hud.classList.remove("shifted-left");
  }
  hud.classList.toggle("hidden");
  if (wasHidden) {
    await loadVoices();
    drawWaveform();
  } else {
    stopTts();
  }
}

export function initTtsUI() {
  if ("speechSynthesis" in window) {
    window.speechSynthesis.onvoiceschanged = loadVoices;
  }

  document.getElementById("tts-play-pause")?.addEventListener("click", () => {
    const btn = document.getElementById("tts-play-pause");
    if (!_isPlaying) {
      _sentences = collectSentencesFromFlow();
      if (!_sentences.length) {
        showToast("目前頁面沒有可朗讀的文字");
        return;
      }
      _sentenceIdx = 0;
      _isPlaying = true;
      _isPaused = false;
      if (btn) btn.textContent = "❚❚";
      drawWaveform();
      speakNextSentence();
    } else if (_isPaused) {
      _isPaused = false;
      if (btn) btn.textContent = "❚❚";
      drawWaveform();
      if (IS_NATIVE) nativeCall("ttsResume");
      else if ("speechSynthesis" in window) window.speechSynthesis.resume();
    } else {
      _isPaused = true;
      if (btn) btn.textContent = "▶";
      if (IS_NATIVE) nativeCall("ttsPause");
      else if ("speechSynthesis" in window) window.speechSynthesis.pause();
    }
  });

  document.getElementById("tts-stop")?.addEventListener("click", stopTts);
  document.getElementById("tts-close")?.addEventListener("click", () => {
    stopTts();
    document.getElementById("tts-hud")?.classList.add("hidden");
  });

  document.getElementById("tts-rate")?.addEventListener("input", (e) => {
    document.getElementById("tts-rate-val").textContent = `${Number(e.target.value).toFixed(2)}x`;
  });

  document.getElementById("tts-sleep")?.addEventListener("change", (e) => {
    clearTimeout(_sleepTimer);
    const mins = Number(e.target.value);
    if (mins > 0) {
      _sleepTimer = setTimeout(() => {
        stopTts();
        showToast("睡眠定時已到，已停止語音朗讀");
      }, mins * 60000);
      showToast(`已設定 ${mins} 分鐘後自動停止朗讀`);
    }
  });

  const syncTtsPosition = () => {
    const hud = document.getElementById("tts-hud");
    if (!hud) return;
    const rightIds = ["tuner-popover", "inspector-drawer", "xray-drawer", "ai-drawer"];
    const rightPanelOpen = rightIds.some((id) => {
      const el = document.getElementById(id);
      return el && !el.classList.contains("hidden");
    });
    if (rightPanelOpen) {
      if (!_isPlaying) {
        hud.classList.add("hidden");
        hud.classList.remove("shifted-left");
      } else {
        hud.classList.add("shifted-left");
      }
    } else {
      hud.classList.remove("shifted-left");
    }
  };

  const panelObserver = new MutationObserver(syncTtsPosition);
  ["tuner-popover", "inspector-drawer", "xray-drawer", "ai-drawer"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) panelObserver.observe(el, { attributes: true, attributeFilter: ["class"] });
  });
  syncTtsPosition();
}
