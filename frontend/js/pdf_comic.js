/**
 * High-DPI Retina PDF Viewer (via native PDFKit) & CBZ Manga/Webtoon Comic Viewer.
 */

import { api, showToast } from "./api.js";
import { effectiveBookPrefs, saveBookOrGlobalPref, state } from "./state.js";

const MAX_MEDIA_CACHE = 28;
const _mediaCache = new Map();
const _mediaPageWideMap = new Map();
let _currentMediaRenderedCount = 1;

function isWideImage(img) {
  return Boolean(img && img.naturalWidth && img.naturalHeight && img.naturalWidth > img.naturalHeight * 1.15);
}

function recordMediaPageWide(bookId, pageNum, img) {
  if (!bookId || !pageNum || !img?.naturalWidth || !img?.naturalHeight) return;
  _mediaPageWideMap.set(`${bookId}:${pageNum}`, isWideImage(img));
}

function getPairCountAt(book, prefs, p) {
  if (!book || !prefs || p <= 1 || !isMediaSpreadStep(book, prefs) || p >= state.mediaTotalPages) return 1;
  if (_mediaPageWideMap.get(`${book.id}:${p}`) === true) return 1;
  if (_mediaPageWideMap.get(`${book.id}:${p + 1}`) === true) return 1;
  return 2;
}

let _syncHudFn = () => {};
let _scheduleSaveFn = () => {};
let _openAiTextFn = () => {};
let _toggleHudFn = () => {};
let _mediaWheelLockUntil = 0;
let _mediaRenderSeq = 0;
let _preloadTimer = null;
let _programmaticMediaScroll = false;
let _suppressMediaClickUntil = 0;

export function registerMediaCallbacks({ syncHud, scheduleSave, openAiText, toggleHud }) {
  if (syncHud) _syncHudFn = syncHud;
  if (scheduleSave) _scheduleSaveFn = scheduleSave;
  if (openAiText) _openAiTextFn = openAiText;
  if (toggleHud) _toggleHudFn = toggleHud;
}

function getMediaInnerBox(stage) {
  const cs = getComputedStyle(stage);
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const innerW = Math.max(240, (stage.clientWidth || window.innerWidth) - padX);
  const innerH = Math.max(220, (stage.clientHeight || window.innerHeight) - padY);
  return { innerW, innerH };
}

function applyMediaImageFit(stage, zoom = 1.0) {
  if (!stage) return;
  const imgs = Array.from(stage.querySelectorAll(".pdf-spread-row img, .comic-spread-wrap img"));
  if (!imgs.length) return;
  const { innerW, innerH } = getMediaInnerBox(stage);
  const z = Math.max(0.5, Math.min(2.5, Number(zoom) || 1.0));
  const gap = imgs.length > 1 ? 4 : 0;

  if (imgs.length === 1) {
    const img = imgs[0];
    const nw = img.naturalWidth || 0;
    const nh = img.naturalHeight || 0;
    if (!nw || !nh) return;
    const fitScale = Math.min(innerW / nw, innerH / nh);
    img.style.width = `${Math.max(120, Math.round(nw * fitScale * z))}px`;
    img.style.height = `${Math.max(120, Math.round(nh * fitScale * z))}px`;
    img.style.maxWidth = "none";
    img.style.maxHeight = "none";
    return;
  }

  const nw1 = imgs[0].naturalWidth || 0;
  const nh1 = imgs[0].naturalHeight || 0;
  const nw2 = imgs[1].naturalWidth || 0;
  const nh2 = imgs[1].naturalHeight || 0;
  if (!nw1 || !nh1 || !nw2 || !nh2) return;
  const ar1 = nw1 / nh1;
  const ar2 = nw2 / nh2;
  const fitH = Math.min(innerH, (innerW - gap) / Math.max(0.1, ar1 + ar2));
  imgs.forEach((im) => {
    const nw = im.naturalWidth || 1;
    const nh = im.naturalHeight || 1;
    const targetH = Math.max(100, Math.round(fitH * z));
    const targetW = Math.max(80, Math.round((nw / nh) * fitH * z));
    im.style.width = `${targetW}px`;
    im.style.height = `${targetH}px`;
    im.style.maxWidth = "none";
    im.style.maxHeight = "none";
  });
}

export function refitCurrentMediaImages() {
  const book = state.activeBook;
  const stage = document.getElementById("media-stage");
  if (!book || !stage || state.view !== "reader") return;
  if (book.format !== "pdf" && book.format !== "cbz") return;
  const prefs = effectiveBookPrefs(book, state.settings);
  if (isMediaWebtoon(book, prefs)) return;
  applyMediaImageFit(stage, state.mediaZoom);
}

function isMediaWebtoon(book, prefs) {
  if (!book || !prefs) return false;
  return (book.format === "cbz" && prefs.comic_mode === "webtoon") || (book.format === "pdf" && prefs.pdf_layout === "webtoon");
}

function resolvePdfToneClass(toneSetting, theme, book) {
  let tone = toneSetting || "auto";
  if (tone === "auto") {
    // Scanned / image-based manga PDFs have virtually zero text layer -> preserve original artwork colors
    const wc = book?.word_count || 0;
    const pages = book?.chapter_count || 1;
    const likelyScanned = wc === 0 || (pages >= 8 && wc < 20);
    if (likelyScanned) {
      tone = "original";
    } else if (theme === "obsidian" || theme === "cyber") {
      tone = "dark";
    } else if (theme === "amber") {
      tone = "sepia";
    } else {
      tone = "original";
    }
  }
  if (tone === "dark") return "pdf-tone-dark";
  if (tone === "sepia") return "pdf-tone-sepia";
  return "";
}

function loadDecodedImage(url) {
  if (!url) return Promise.resolve(null);
  const existing = _mediaCache.get(url);
  if (existing) {
    _mediaCache.delete(url);
    _mediaCache.set(url, existing);
    return existing.promise;
  }
  const img = new Image();
  img.decoding = "async";
  const promise = new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (img.decode) img.decode().catch(() => {}).finally(() => resolve(img));
      else resolve(img);
    };
    img.onload = finish;
    img.onerror = finish;
    img.src = url;
    if (img.complete) finish();
  });
  _mediaCache.set(url, { img, promise });
  if (_mediaCache.size > MAX_MEDIA_CACHE) {
    const oldest = _mediaCache.keys().next().value;
    if (oldest) _mediaCache.delete(oldest);
  }
  return promise;
}

async function createReadyImg(url, { className = "", alt = "", style = "" } = {}) {
  const cached = await loadDecodedImage(url);
  if (cached && !cached.isConnected) {
    cached.decoding = "sync";
    cached.className = className;
    cached.alt = alt;
    cached.style.cssText = style;
    if (cached.decode) {
      await cached.decode().catch(() => {});
    }
    return cached;
  }
  const img = new Image();
  img.decoding = "sync";
  if (className) img.className = className;
  if (alt) img.alt = alt;
  if (style) img.style.cssText = style;
  img.src = url;
  if (!img.complete) {
    await new Promise((resolve) => {
      img.onload = resolve;
      img.onerror = resolve;
    });
  }
  if (img.decode) {
    await img.decode().catch(() => {});
  }
  return img;
}

function preloadMediaNeighbors(urls) {
  clearTimeout(_preloadTimer);
  const immediate = urls.slice(0, 2);
  const deferred = urls.slice(2);
  for (const u of immediate) {
    if (u) loadDecodedImage(u);
  }
  if (deferred.length) {
    _preloadTimer = setTimeout(() => {
      for (const u of deferred) {
        if (u) loadDecodedImage(u);
      }
    }, 120);
  }
}

export async function openMediaBook(book, startPage = 1) {
  state.mediaZoom = 1.0;
  const stage = document.getElementById("media-stage");
  if (stage) {
    stage.innerHTML = "";
    delete stage.dataset.webtoonBookId;
  }
  if (book.format === "pdf") {
    state.mediaTotalPages = Math.max(1, book.chapter_count || 1);
    state.mediaPage = Math.max(1, Math.min(state.mediaTotalPages, Number(startPage) || 1));
    state.comicPages = [];
  } else {
    const res = await api(`/api/books/${book.id}/comic/pages`);
    state.comicPages = res.pages || [];
    state.mediaTotalPages = Math.max(1, state.comicPages.length);
    state.mediaPage = Math.max(1, Math.min(state.mediaTotalPages, Number(startPage) || 1));
  }
  renderMediaControls();
  await renderMediaStage();
  if (Number(startPage) !== Number(book.progress_page || 1)) {
    _scheduleSaveFn();
  }
}

export function renderMediaControls() {
  const row = document.getElementById("media-controls-row");
  const modeChips = document.getElementById("media-mode-chips");
  const zoomBox = document.getElementById("media-zoom-controls");
  const book = state.activeBook;
  if (!row || !modeChips || !zoomBox || !book) return;

  if (book.format !== "pdf" && book.format !== "cbz") {
    row.classList.add("hidden");
    return;
  }
  row.classList.remove("hidden");
  const prefs = effectiveBookPrefs(book, state.settings);

  if (book.format === "pdf") {
    const layouts = [
      { id: "single", label: "單頁" },
      { id: "manga", label: "日漫雙頁" },
      { id: "spread", label: "雙頁左翻" },
      { id: "webtoon", label: "條漫捲動" },
    ];
    const tones = [
      { id: "auto", label: "智慧色調" },
      { id: "original", label: "原色" },
      { id: "dark", label: "護眼反暗" },
      { id: "sepia", label: "暖紙" },
    ];
    modeChips.innerHTML =
      layouts
        .map(
          (l) =>
            `<button class="chip ${prefs.pdf_layout === l.id ? "is-active" : ""}" data-pdf-layout="${l.id}" style="height:24px;font-size:11px;">${l.label}</button>`
        )
        .join("") +
      `<span style="width:1px;height:16px;background:var(--border-subtle);margin:0 2px;"></span>` +
      tones
        .map(
          (t) =>
            `<button class="chip ${prefs.pdf_tone === t.id ? "is-active" : ""}" data-pdf-tone="${t.id}" style="height:24px;font-size:11px;">${t.label}</button>`
        )
        .join("");

    modeChips.querySelectorAll("[data-pdf-layout]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await saveBookOrGlobalPref({ pdf_layout: btn.getAttribute("data-pdf-layout") });
        renderMediaControls();
        renderMediaStage();
      });
    });
    modeChips.querySelectorAll("[data-pdf-tone]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await saveBookOrGlobalPref({ pdf_tone: btn.getAttribute("data-pdf-tone") });
        renderMediaControls();
        renderMediaStage();
      });
    });

    const isMangaRtl = prefs.pdf_layout === "manga";
    const leftId = isMangaRtl ? "media-next-btn" : "media-prev-btn";
    const rightId = isMangaRtl ? "media-prev-btn" : "media-next-btn";
    const leftTitle = isMangaRtl ? "下一頁 (日漫左翻)" : "上一頁";
    const rightTitle = isMangaRtl ? "上一頁 (日漫右回)" : "下一頁";

    zoomBox.style.flexWrap = "nowrap";
    zoomBox.innerHTML = `
      <button class="chip" id="pdf-extract-ai" title="擷取本頁文字送交 AI 解析" style="height:24px;font-size:11px;white-space:nowrap;">擷取文字</button>
      <button class="icon-btn" id="media-zoom-out" title="縮小" style="width:26px;height:26px;">−</button>
      <button class="chip" id="media-zoom-reset" title="重設為 100%" style="height:24px;min-width:48px;justify-content:center;font-family:var(--font-mono);font-size:11px;padding:0 6px;">${Math.round(state.mediaZoom * 100)}%</button>
      <button class="icon-btn" id="media-zoom-in" title="放大" style="width:26px;height:26px;">+</button>
      <button class="icon-btn" id="${leftId}" title="${leftTitle}" style="width:26px;height:26px;">‹</button>
      <button class="icon-btn" id="${rightId}" title="${rightTitle}" style="width:26px;height:26px;">›</button>
    `;
    document.getElementById("pdf-extract-ai")?.addEventListener("click", async () => {
      const res = await api(`/api/books/${book.id}/pdf/text/${state.mediaPage}`);
      if (!res.text?.trim()) {
        showToast("此 PDF 頁面為掃描影像，無內嵌文字層");
        return;
      }
      _openAiTextFn(res.text.trim());
    });
  } else {
    const modes = [
      { id: "manga", label: "日漫右翻雙頁" },
      { id: "single", label: "單頁檢視" },
      { id: "webtoon", label: "韓漫條漫捲動" },
    ];
    modeChips.innerHTML = modes
      .map(
        (m) =>
          `<button class="chip ${prefs.comic_mode === m.id ? "is-active" : ""}" data-comic-mode="${m.id}" style="height:24px;font-size:11px;">${m.label}</button>`
      )
      .join("");
    modeChips.querySelectorAll("[data-comic-mode]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await saveBookOrGlobalPref({ comic_mode: btn.getAttribute("data-comic-mode") });
        renderMediaControls();
        renderMediaStage();
      });
    });

    const isMangaRtl = prefs.comic_mode === "manga";
    const leftId = isMangaRtl ? "media-next-btn" : "media-prev-btn";
    const rightId = isMangaRtl ? "media-prev-btn" : "media-next-btn";
    const leftTitle = isMangaRtl ? "下一頁 (日漫左翻)" : "上一頁";
    const rightTitle = isMangaRtl ? "上一頁 (日漫右回)" : "下一頁";

    zoomBox.innerHTML = `
      <button class="icon-btn" id="media-zoom-out" title="縮小" style="width:26px;height:26px;">−</button>
      <button class="chip" id="media-zoom-reset" title="重設為 100%" style="height:24px;min-width:48px;justify-content:center;font-family:var(--font-mono);font-size:11px;padding:0 6px;">${Math.round(state.mediaZoom * 100)}%</button>
      <button class="icon-btn" id="media-zoom-in" title="放大" style="width:26px;height:26px;">+</button>
      <button class="icon-btn" id="${leftId}" title="${leftTitle}" style="width:26px;height:26px;">‹</button>
      <button class="icon-btn" id="${rightId}" title="${rightTitle}" style="width:26px;height:26px;">›</button>
    `;
  }

  document.getElementById("media-zoom-out")?.addEventListener("click", () => {
    state.mediaZoom = Math.max(0.5, +(state.mediaZoom - 0.15).toFixed(2));
    renderMediaControls();
    renderMediaStage();
  });
  document.getElementById("media-zoom-in")?.addEventListener("click", () => {
    state.mediaZoom = Math.min(2.5, +(state.mediaZoom + 0.15).toFixed(2));
    renderMediaControls();
    renderMediaStage();
  });
  document.getElementById("media-zoom-reset")?.addEventListener("click", () => {
    state.mediaZoom = 1.0;
    renderMediaControls();
    renderMediaStage();
  });
  document.getElementById("media-prev-btn")?.addEventListener("click", () => prevMediaPage());
  document.getElementById("media-next-btn")?.addEventListener("click", () => nextMediaPage());
}

export async function renderMediaStage({ preserveWebtoonScroll = false } = {}) {
  const stage = document.getElementById("media-stage");
  const book = state.activeBook;
  if (!stage || !book) return;
  const seq = ++_mediaRenderSeq;
  const prefs = effectiveBookPrefs(book, state.settings);
  const zoom = Math.max(0.5, Math.min(2.5, Number(state.mediaZoom) || 1.0));
  const isZoomed = zoom > 1.01;

  _syncHudFn();

  if (book.format === "pdf") {
    const toneCls = resolvePdfToneClass(prefs.pdf_tone, prefs.theme, book);
    const dprScale = Math.min(3.0, Math.max(1.5, (window.devicePixelRatio || 2) * zoom));
    const pageUrl = (p) => `/api/books/${book.id}/pdf/page/${p}?scale=${dprScale.toFixed(2)}`;

    if (prefs.pdf_layout === "webtoon") {
      stage.className = toneCls ? `media-scroll-stage ${toneCls}` : "media-scroll-stage";
      const wtKey = `pdf:${book.id}:${zoom.toFixed(2)}`;
      if (stage.dataset.webtoonBookId !== wtKey) {
        stage.dataset.webtoonBookId = wtKey;
        const list = document.createElement("div");
        list.className = "comic-webtoon-list";
        list.style.width =
          zoom === 1.0
            ? ""
            : zoom < 1.0
            ? `min(${Math.round(980 * zoom)}px, 100%)`
            : `${Math.round(980 * zoom)}px`;
        const imgs = [];
        for (let p = 1; p <= state.mediaTotalPages; p++) {
          imgs.push(
            `<img src="${pageUrl(p)}" class="pdf-page-img" data-media-page="${p}" alt="Page ${p}" loading="${p <= 3 ? "eager" : "lazy"}" style="width:100%;height:auto;aspect-ratio:0.71;margin-bottom:8px;">`
          );
        }
        list.innerHTML = imgs.join("");
        list.querySelectorAll("img").forEach((im) => {
          im.addEventListener("load", () => {
            if (im.naturalWidth && im.naturalHeight) {
              im.style.aspectRatio = `${im.naturalWidth} / ${im.naturalHeight}`;
            }
          });
        });
        stage.replaceChildren(list);
      }
      if (!preserveWebtoonScroll) {
        const target = stage.querySelector(`[data-media-page="${state.mediaPage}"]`);
        if (target) {
          _programmaticMediaScroll = true;
          target.scrollIntoView({ block: "start" });
          setTimeout(() => {
            _programmaticMediaScroll = false;
          }, 120);
        } else {
          stage.scrollTop = 0;
        }
      }
      return;
    }

    delete stage.dataset.webtoonBookId;
    const isSpread = prefs.pdf_layout === "manga" || prefs.pdf_layout === "spread";
    const showPair = isSpread && state.mediaPage > 1 && state.mediaPage < state.mediaTotalPages;

    const row = document.createElement("div");
    row.className = "pdf-spread-row";

    if (showPair) {
      const p1Num = state.mediaPage;
      const p2Num = state.mediaPage + 1;
      row.style.gap = "4px";
      row.style.alignItems = "center";
      const [firstImg, secondImg] = await Promise.all([
        createReadyImg(pageUrl(p1Num), {
          className: "pdf-page-img",
          alt: `Page ${p1Num}`,
        }),
        createReadyImg(pageUrl(p2Num), {
          className: "pdf-page-img",
          alt: `Page ${p2Num}`,
        }),
      ]);
      if (seq !== _mediaRenderSeq || state.activeBook?.id !== book.id || state.view !== "reader") return;
      recordMediaPageWide(book.id, p1Num, firstImg);
      recordMediaPageWide(book.id, p2Num, secondImg);
      if (isWideImage(firstImg) || isWideImage(secondImg)) {
        _currentMediaRenderedCount = 1;
        row.appendChild(firstImg);
      } else {
        _currentMediaRenderedCount = 2;
        if (prefs.pdf_layout === "manga") row.append(secondImg, firstImg);
        else row.append(firstImg, secondImg);
      }
    } else {
      const singleImg = await createReadyImg(pageUrl(state.mediaPage), {
        className: "pdf-page-img",
        alt: `Page ${state.mediaPage}`,
      });
      if (seq !== _mediaRenderSeq || state.activeBook?.id !== book.id || state.view !== "reader") return;
      recordMediaPageWide(book.id, state.mediaPage, singleImg);
      _currentMediaRenderedCount = 1;
      row.appendChild(singleImg);
    }

    stage.className = `${toneCls ? `media-scroll-stage ${toneCls}` : "media-scroll-stage"}${isZoomed ? " is-pannable" : ""}`;
    stage.replaceChildren(row);
    applyMediaImageFit(stage, zoom);
    stage.scrollTop = 0;
    stage.scrollLeft = 0;

    const neighborUrls = [];
    for (const delta of [1, -1, 2, -2, 3]) {
      const np = state.mediaPage + delta;
      if (np >= 1 && np <= state.mediaTotalPages) {
        const nu = pageUrl(np);
        neighborUrls.push(nu);
        loadDecodedImage(nu).then((im) => recordMediaPageWide(book.id, np, im));
      }
    }
    preloadMediaNeighbors(neighborUrls);
  } else if (book.format === "cbz") {
    const pages = state.comicPages;
    if (!pages.length) {
      delete stage.dataset.webtoonBookId;
      stage.className = "media-scroll-stage";
      stage.innerHTML = `<div style="color:var(--text-muted);">無漫畫頁面</div>`;
      return;
    }

    if (prefs.comic_mode === "webtoon") {
      stage.className = "media-scroll-stage";
      const wtKey = `cbz:${book.id}:${zoom.toFixed(2)}`;
      if (stage.dataset.webtoonBookId !== wtKey) {
        stage.dataset.webtoonBookId = wtKey;
        const list = document.createElement("div");
        list.className = "comic-webtoon-list";
        list.style.width =
          zoom === 1.0
            ? ""
            : zoom < 1.0
            ? `min(${Math.round(980 * zoom)}px, 100%)`
            : `${Math.round(980 * zoom)}px`;
        list.innerHTML = pages
          .map(
            (url, idx) =>
              `<img src="${url}" data-media-page="${idx + 1}" alt="Page ${idx + 1}" loading="${idx < 3 ? "eager" : "lazy"}">`
          )
          .join("");
        stage.replaceChildren(list);
      }
      if (!preserveWebtoonScroll) {
        const target = stage.querySelector(`[data-media-page="${state.mediaPage}"]`);
        if (target) {
          _programmaticMediaScroll = true;
          target.scrollIntoView({ block: "start" });
          setTimeout(() => {
            _programmaticMediaScroll = false;
          }, 120);
        } else {
          stage.scrollTop = 0;
        }
      }
      return;
    }

    delete stage.dataset.webtoonBookId;
    const wrap = document.createElement("div");
    wrap.className = "comic-spread-wrap";

    if (prefs.comic_mode === "manga") {
      const p1Url = pages[state.mediaPage - 1];
      const p2Url = state.mediaPage > 1 && state.mediaPage < pages.length ? pages[state.mediaPage] : null;
      const tasks = [createReadyImg(p1Url, { className: "comic-page-img", alt: `Page ${state.mediaPage}` })];
      if (p2Url) {
        tasks.push(createReadyImg(p2Url, { className: "comic-page-img", alt: `Page ${state.mediaPage + 1}` }));
      }
      const imgs = await Promise.all(tasks);
      if (seq !== _mediaRenderSeq || state.activeBook?.id !== book.id || state.view !== "reader") return;
      recordMediaPageWide(book.id, state.mediaPage, imgs[0]);
      if (imgs[1]) recordMediaPageWide(book.id, state.mediaPage + 1, imgs[1]);
      if (imgs.length === 2 && !isWideImage(imgs[0]) && !isWideImage(imgs[1])) {
        _currentMediaRenderedCount = 2;
        // RTL manga renders right page on right, next page on left
        wrap.append(imgs[1], imgs[0]);
      } else {
        _currentMediaRenderedCount = 1;
        wrap.appendChild(imgs[0]);
      }
    } else {
      const singleImg = await createReadyImg(pages[state.mediaPage - 1], {
        className: "comic-page-img",
        alt: `Page ${state.mediaPage}`,
      });
      if (seq !== _mediaRenderSeq || state.activeBook?.id !== book.id || state.view !== "reader") return;
      recordMediaPageWide(book.id, state.mediaPage, singleImg);
      _currentMediaRenderedCount = 1;
      wrap.appendChild(singleImg);
    }

    stage.className = isZoomed ? "media-scroll-stage is-pannable" : "media-scroll-stage";
    stage.replaceChildren(wrap);
    applyMediaImageFit(stage, zoom);
    stage.scrollTop = 0;
    stage.scrollLeft = 0;

    const neighborUrls = [];
    for (const delta of [1, -1, 2, -2, 3]) {
      const np = state.mediaPage + delta;
      if (np >= 1 && np <= pages.length && pages[np - 1]) {
        const nu = pages[np - 1];
        neighborUrls.push(nu);
        loadDecodedImage(nu).then((im) => recordMediaPageWide(book.id, np, im));
      }
    }
    preloadMediaNeighbors(neighborUrls);
  }
}

export async function jumpToMediaPage(pageNum) {
  state.mediaPage = Math.max(1, Math.min(state.mediaTotalPages, Number(pageNum) || 1));
  state.sessionPagesDelta += 1;
  const book = state.activeBook;
  const prefs = book ? effectiveBookPrefs(book, state.settings) : null;
  if (isMediaWebtoon(book, prefs)) {
    const stage = document.getElementById("media-stage");
    const target = stage?.querySelector(`[data-media-page="${state.mediaPage}"]`);
    if (target) {
      _programmaticMediaScroll = true;
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      setTimeout(() => {
        _programmaticMediaScroll = false;
      }, 360);
      _syncHudFn();
      _scheduleSaveFn();
      return;
    }
  }
  await renderMediaStage();
  _scheduleSaveFn();
}

function isMediaSpreadStep(book, prefs) {
  if (book.format === "cbz" && prefs.comic_mode === "manga") return true;
  if (book.format === "pdf" && (prefs.pdf_layout === "manga" || prefs.pdf_layout === "spread")) return true;
  return false;
}

export async function nextMediaPage() {
  const book = state.activeBook;
  if (!book) return;
  const prefs = effectiveBookPrefs(book, state.settings);
  const step = isMediaSpreadStep(book, prefs) && state.mediaPage > 1 ? _currentMediaRenderedCount : 1;
  if (state.mediaPage + step <= state.mediaTotalPages) {
    await jumpToMediaPage(state.mediaPage + step);
  } else if (state.mediaPage < state.mediaTotalPages) {
    await jumpToMediaPage(state.mediaTotalPages);
  } else {
    showToast("已到達最後一頁");
  }
}

export async function prevMediaPage() {
  const book = state.activeBook;
  if (!book) return;
  const prefs = effectiveBookPrefs(book, state.settings);
  if (state.mediaPage <= 1) {
    showToast("已位於第一頁");
    return;
  }
  const step =
    isMediaSpreadStep(book, prefs) && state.mediaPage > 2 && getPairCountAt(book, prefs, state.mediaPage - 2) === 2
      ? 2
      : 1;
  await jumpToMediaPage(Math.max(1, state.mediaPage - step));
}

export function initMediaEvents() {
  const stage = document.getElementById("media-stage");
  if (!stage) return;

  let panActive = false;
  let panMoved = false;
  let panStartX = 0;
  let panStartY = 0;
  let panScrollLeft = 0;
  let panScrollTop = 0;

  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || state.view !== "reader" || !state.activeBook) return;
    if (e.target.closest("button, a")) return;
    const canPan =
      state.mediaZoom > 1.01 &&
      (stage.scrollWidth > stage.clientWidth + 2 || stage.scrollHeight > stage.clientHeight + 2);
    if (!canPan) return;
    panActive = true;
    panMoved = false;
    panStartX = e.clientX;
    panStartY = e.clientY;
    panScrollLeft = stage.scrollLeft;
    panScrollTop = stage.scrollTop;
  });

  window.addEventListener("pointermove", (e) => {
    if (!panActive) return;
    const dx = e.clientX - panStartX;
    const dy = e.clientY - panStartY;
    if (!panMoved && Math.hypot(dx, dy) > 5) {
      panMoved = true;
      stage.classList.add("is-dragging");
    }
    if (panMoved) {
      stage.scrollLeft = panScrollLeft - dx;
      stage.scrollTop = panScrollTop - dy;
    }
  });

  const endPan = () => {
    if (!panActive) return;
    panActive = false;
    stage.classList.remove("is-dragging");
    if (panMoved) {
      _suppressMediaClickUntil = Date.now() + 260;
      panMoved = false;
    }
  };
  window.addEventListener("pointerup", endPan);
  window.addEventListener("pointercancel", endPan);

  stage.addEventListener("scroll", () => {
    const book = state.activeBook;
    if (!book || state.view !== "reader" || _programmaticMediaScroll) return;
    const prefs = effectiveBookPrefs(book, state.settings);
    if (!isMediaWebtoon(book, prefs)) return;

    const stageRect = stage.getBoundingClientRect();
    const probeY = stageRect.top + Math.min(180, stageRect.height * 0.25);
    const items = stage.querySelectorAll("[data-media-page]");
    let bestPage = state.mediaPage;
    for (const im of items) {
      const r = im.getBoundingClientRect();
      if (r.top <= probeY && r.bottom > stageRect.top + 40) {
        bestPage = Number(im.getAttribute("data-media-page")) || bestPage;
      }
    }
    if (stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 12 && items.length) {
      bestPage = state.mediaTotalPages;
    }
    if (bestPage !== state.mediaPage) {
      state.mediaPage = bestPage;
      _syncHudFn();
      _scheduleSaveFn();
    }
  });

  stage.addEventListener("click", (e) => {
    if (Date.now() < _suppressMediaClickUntil) return;
    if (Date.now() < (state._dismissedPopoverUntil || 0)) {
      setTimeout(() => {
        state._dismissedPopoverUntil = 0;
      }, 0);
      return;
    }
    const book = state.activeBook;
    if (!book || state.view !== "reader") return;
    if (e.target.closest("button, a")) return;
    const prefs = effectiveBookPrefs(book, state.settings);

    const xRatio = e.clientX / window.innerWidth;
    if (isMediaWebtoon(book, prefs)) {
      if (xRatio > 0.2 && xRatio < 0.8) _toggleHudFn();
      return;
    }

    const isMangaRtl =
      (book.format === "cbz" && prefs.comic_mode === "manga") ||
      (book.format === "pdf" && prefs.pdf_layout === "manga");

    if (xRatio <= 0.25) {
      isMangaRtl ? nextMediaPage() : prevMediaPage();
    } else if (xRatio >= 0.75) {
      isMangaRtl ? prevMediaPage() : nextMediaPage();
    } else {
      _toggleHudFn();
    }
  });

  stage.addEventListener(
    "wheel",
    (e) => {
      const book = state.activeBook;
      if (!book || state.view !== "reader") return;
      const prefs = effectiveBookPrefs(book, state.settings);
      if (isMediaWebtoon(book, prefs)) return;

      const horiz = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      const isMangaRtl =
        (book.format === "cbz" && prefs.comic_mode === "manga") ||
        (book.format === "pdf" && prefs.pdf_layout === "manga");

      if (horiz) {
        const dx = e.deltaX;
        if (Math.abs(dx) < 28) return;
        const atLeft = stage.scrollLeft <= 2;
        const atRight = stage.scrollLeft + stage.clientWidth >= stage.scrollWidth - 2;
        if ((dx > 0 && !atRight) || (dx < 0 && !atLeft)) return;
        e.preventDefault();
        const now = Date.now();
        if (now < _mediaWheelLockUntil) return;
        _mediaWheelLockUntil = now + 280;
        if (isMangaRtl) dx < 0 ? nextMediaPage() : prevMediaPage();
        else dx > 0 ? nextMediaPage() : prevMediaPage();
        return;
      }

      const atTop = stage.scrollTop <= 2;
      const atBottom = stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 2;
      const dy = e.deltaY;
      if (Math.abs(dy) < 28) return;
      if ((dy > 0 && !atBottom) || (dy < 0 && !atTop)) return;

      e.preventDefault();
      const now = Date.now();
      if (now < _mediaWheelLockUntil) return;
      _mediaWheelLockUntil = now + 280;
      dy > 0 ? nextMediaPage() : prevMediaPage();
    },
    { passive: false }
  );

  let mediaResizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(mediaResizeTimer);
    mediaResizeTimer = setTimeout(() => refitCurrentMediaImages(), 100);
  });
}
