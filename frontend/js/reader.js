/**
 * Editorial Text Reading Engine — Single/Spread/Scroll/Vertical-RL, Footnotes, Split Reference Pane, Telemetry.
 */

import { api, escapeHtml, showToast } from "./api.js";
import { applyAuraFromPalette, extractAuraFromImageUrl } from "./aura.js";
import { applyHighlightsToDOM, flashTextInDOM, hideSelectionPill, renderInspector } from "./annotations.js";
import { fitMermaidDiagrams, renderMermaidDiagrams } from "./mermaid_renderer.js";
import { openMediaBook, renderMediaControls, renderMediaStage } from "./pdf_comic.js";
import { applyTheme, applyTypographyVars, effectiveBookPrefs, state } from "./state.js";

let _progressSaveTimer = null;
let _sessionTimer = null;
let _loadSeq = 0;
let _wheelLockUntil = 0;
let _programmaticScroll = false;
let _resizeAnchor = null;
let _chapterTargetMode = null;
let _outlineTargets = [];
let _outlineRaf = null;
let _lastOutlineSyncMs = 0;
let _activeTickTimer = null;
let _activeReadingMs = 0;
let _lastActivityMs = Date.now();
let _lastPageEnterMs = Date.now();
let _scrollBaselineWords = null;
let _lightboxZoom = 1.0;
let _lightboxNaturalW = 0;
let _lightboxNaturalH = 0;
let _syncHudFn = () => {};
let _syncTunerFn = () => {};
let _stopTtsFn = () => {};
let _onReturnLibraryFn = () => {};

export function registerReaderCallbacks({ syncHud, syncTuner, stopTts, onReturnLibrary }) {
  if (syncHud) _syncHudFn = syncHud;
  if (syncTuner) _syncTunerFn = syncTuner;
  if (stopTts) _stopTtsFn = stopTts;
  if (onReturnLibrary) _onReturnLibraryFn = onReturnLibrary;
}

const READABLE_BLOCK_SELECTOR =
  "p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, figure, table, .epub-img-block, .epub-cover-wrap";

function getReadableBlocks(flow) {
  if (!flow) return [];
  return Array.from(flow.querySelectorAll(READABLE_BLOCK_SELECTOR)).filter(
    (el) => !el.closest(".scroll-chapter-nav")
  );
}

function rectInClip(r, cRect) {
  return (
    r &&
    r.width > 0 &&
    r.height > 0 &&
    r.right > cRect.left + 2 &&
    r.left < cRect.right - 2 &&
    r.bottom > cRect.top + 2 &&
    r.top < cRect.bottom - 2
  );
}

function measureCharRect(textNode, offset) {
  const len = textNode.nodeValue ? textNode.nodeValue.length : 0;
  if (!len) return null;
  const idx = Math.max(0, Math.min(len - 1, offset));
  const rg = document.createRange();
  rg.setStart(textNode, idx);
  rg.setEnd(textNode, Math.min(len, idx + 1));
  return rg.getClientRects()[0] || rg.getBoundingClientRect();
}

export function captureReadingAnchor() {
  const book = state.activeBook;
  if (!book || book.format === "pdf" || book.format === "cbz") return null;
  if (state.isContinuousScroll) updateActiveOutlineItem();
  const clip = document.getElementById("reader-clip");
  const flow = document.getElementById("reader-flow");
  if (!clip || !flow) return null;

  if (flow.classList.contains("animate-turn")) {
    flow.classList.remove("animate-turn");
    void flow.offsetWidth;
  }

  const fallbackRatio = getChapterOffsetRatio();
  const cRect = clip.getBoundingClientRect();
  const blocks = getReadableBlocks(flow);

  for (let bi = 0; bi < blocks.length; bi++) {
    const el = blocks[bi];
    const er = el.getBoundingClientRect();
    if (!rectInClip(er, cRect)) continue;

    const sec = state.isContinuousScroll ? el.closest(".continuous-chapter[data-chapter-index]") : null;
    const chapterIndex = sec ? Number(sec.getAttribute("data-chapter-index")) : state.currentChapter;
    const secIdx = sec ? getReadableBlocks(sec).indexOf(el) : bi;
    const chapterBlockIndex = secIdx >= 0 ? secIdx : bi;

    const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let tn;
    while ((tn = tw.nextNode())) {
      const len = tn.nodeValue ? tn.nodeValue.length : 0;
      if (!len || !tn.nodeValue.trim()) continue;
      const fullRange = document.createRange();
      fullRange.selectNodeContents(tn);
      const rects = Array.from(fullRange.getClientRects());
      if (!rects.some((r) => rectInClip(r, cRect))) continue;

      let best = 0;
      if (!rectInClip(measureCharRect(tn, 0), cRect)) {
        let found = -1;
        for (let i = 0; i < len; i += 8) {
          if (rectInClip(measureCharRect(tn, i), cRect)) {
            let j = Math.max(0, i - 7);
            while (j < i && !rectInClip(measureCharRect(tn, j), cRect)) j++;
            found = j;
            break;
          }
        }
        if (found < 0) {
          for (let i = 0; i < len; i++) {
            if (rectInClip(measureCharRect(tn, i), cRect)) {
              found = i;
              break;
            }
          }
        }
        best = found >= 0 ? found : 0;
      }

      let elTotalChars = 0;
      let elCharOffset = 0;
      let reached = false;
      const countWalker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let cn;
      while ((cn = countWalker.nextNode())) {
        const l = cn.nodeValue ? cn.nodeValue.length : 0;
        if (!reached) {
          if (cn === tn) {
            elCharOffset += best;
            reached = true;
          } else {
            elCharOffset += l;
          }
        }
        elTotalChars += l;
      }

      return {
        kind: "text",
        node: tn,
        offset: best,
        el,
        blockIndex: bi,
        wasContinuous: state.isContinuousScroll,
        chapterIndex,
        chapterBlockIndex,
        charRatio: elTotalChars > 0 ? elCharOffset / elTotalChars : 0,
        fallbackRatio,
      };
    }

    return {
      kind: "element",
      el,
      blockIndex: bi,
      wasContinuous: state.isContinuousScroll,
      chapterIndex,
      chapterBlockIndex,
      charRatio: 0,
      fallbackRatio,
    };
  }

  return { kind: "ratio", fallbackRatio };
}

function measureAnchorRect(anchor) {
  if (!anchor) return null;
  if (anchor.kind === "text" && anchor.node && anchor.node.isConnected) {
    const r = measureCharRect(anchor.node, anchor.offset || 0);
    if (r && (r.width > 0 || r.height > 0)) return r;
  }
  if (anchor.el && anchor.el.isConnected) {
    const r = anchor.el.getBoundingClientRect();
    if (r && (r.width > 0 || r.height > 0)) return r;
  }
  return null;
}

function resolveBlockAnchor(flow, blockAnchor) {
  if (!blockAnchor) return null;
  if (blockAnchor.blockIndex === undefined) {
    return { kind: "ratio", fallbackRatio: blockAnchor.fallbackRatio ?? 0 };
  }
  const sec =
    state.isContinuousScroll && blockAnchor.chapterIndex !== undefined
      ? flow.querySelector(`.continuous-chapter[data-chapter-index="${blockAnchor.chapterIndex}"]`)
      : null;
  const blocks = sec ? getReadableBlocks(sec) : getReadableBlocks(flow);
  if (blocks.length === 0) {
    return { kind: "ratio", fallbackRatio: blockAnchor.fallbackRatio ?? 0 };
  }
  const rawIdx =
    sec || (blockAnchor.wasContinuous && blockAnchor.chapterBlockIndex !== undefined)
      ? (blockAnchor.chapterBlockIndex ?? blockAnchor.blockIndex)
      : blockAnchor.blockIndex;
  const bi = Math.min(Math.max(0, rawIdx), blocks.length - 1);
  const el = blocks[bi];
  if (blockAnchor.kind === "text") {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const textNodes = [];
    let total = 0;
    let tn;
    while ((tn = walker.nextNode())) {
      const len = tn.nodeValue ? tn.nodeValue.length : 0;
      if (len > 0) {
        textNodes.push({ node: tn, start: total, len });
        total += len;
      }
    }
    if (textNodes.length > 0) {
      const targetPos = Math.round((blockAnchor.charRatio || 0) * total);
      for (const item of textNodes) {
        if (targetPos <= item.start + item.len || item === textNodes[textNodes.length - 1]) {
          return {
            kind: "text",
            node: item.node,
            offset: Math.max(0, Math.min(item.len - 1, targetPos - item.start)),
            el,
            blockIndex: bi,
            charRatio: blockAnchor.charRatio || 0,
            fallbackRatio: blockAnchor.fallbackRatio ?? 0,
          };
        }
      }
    }
  }
  return {
    kind: "element",
    el,
    blockIndex: bi,
    charRatio: 0,
    fallbackRatio: blockAnchor.fallbackRatio ?? 0,
  };
}

function extractImageOnlyItems(el) {
  const txt = (el.textContent || "").replace(/[\s\u3000\u00a0]+/g, "");
  if (txt) return null;
  const items = [];
  for (const child of Array.from(el.children)) {
    if (child.tagName === "BR") continue;
    if (child.tagName === "IMG") {
      if (child.closest("a[data-aether-footnote]")) return null;
      items.push(child);
      continue;
    }
    if (child.tagName === "A" || child.tagName === "SPAN") {
      if (child.matches("a[data-aether-footnote]")) return null;
      const imgs = Array.from(child.querySelectorAll("img")).filter((im) => !im.closest("a[data-aether-footnote]"));
      const nonImg = Array.from(child.querySelectorAll("*")).some(
        (gc) => !["IMG", "BR", "SPAN", "A"].includes(gc.tagName) || gc.matches("a[data-aether-footnote]")
      );
      if (imgs.length > 0 && !nonImg) {
        if (imgs.length === 1 && child.tagName === "A") {
          child.querySelectorAll("br").forEach((b) => b.remove());
          items.push(child);
        } else {
          items.push(...imgs);
        }
        continue;
      }
    }
    return null;
  }
  return items.length > 0 ? items : null;
}

function normalizeImageBlocks(flow) {
  const containers = Array.from(flow.querySelectorAll("p, div, figure, section"));
  for (const el of containers) {
    if (
      !el.isConnected ||
      el.classList.contains("continuous-chapter") ||
      el.classList.contains("epub-img-block") ||
      el.classList.contains("epub-cover-wrap") ||
      el.closest(".epub-img-block, .epub-cover-wrap, a[data-aether-footnote]")
    ) {
      continue;
    }
    const items = extractImageOnlyItems(el);
    if (!items) continue;
    if (items.length === 1) {
      el.querySelectorAll("br").forEach((b) => b.remove());
      el.classList.add("epub-img-block", "no-auto-indent");
    } else {
      const frag = document.createDocumentFragment();
      for (const item of items) {
        const wrap = document.createElement("div");
        wrap.className = "epub-img-block no-auto-indent";
        wrap.appendChild(item);
        frag.appendChild(wrap);
      }
      el.replaceWith(frag);
    }
  }

  for (const a of Array.from(flow.querySelectorAll("a:not([data-aether-footnote])"))) {
    if (!a.isConnected || a.closest(".epub-img-block, .epub-cover-wrap")) continue;
    if ((a.textContent || "").trim()) continue;
    const imgs = a.querySelectorAll("img");
    if (imgs.length === 1 && a.parentElement?.matches(".reader-flow, .continuous-chapter, div, section")) {
      a.querySelectorAll("br").forEach((b) => b.remove());
      const wrap = document.createElement("div");
      wrap.className = "epub-img-block no-auto-indent";
      a.replaceWith(wrap);
      wrap.appendChild(a);
    }
  }

  for (const img of Array.from(flow.querySelectorAll("img"))) {
    if (!img.isConnected) continue;
    if (img.closest(".epub-img-block, .epub-cover-wrap, a[data-aether-footnote]")) continue;
    const parent = img.parentElement;
    if (!parent) continue;
    if (parent === flow || parent.matches(".continuous-chapter, div, section")) {
      const wrap = document.createElement("div");
      wrap.className = "epub-img-block no-auto-indent";
      img.replaceWith(wrap);
      wrap.appendChild(img);
    }
  }
}

function findBoundaryBlock(root, fromEnd = false) {
  const children = Array.from(root?.childNodes || []);
  if (fromEnd) children.reverse();
  for (const node of children) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (/\S/.test(node.nodeValue || "")) return node;
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    if (
      node.matches("script, style, .scroll-chapter-nav, .spacer-para")
    ) {
      continue;
    }
    if (node.matches(".epub-img-block, .epub-cover-wrap")) {
      return node;
    }
    if (/\S/.test(node.textContent || "") || node.querySelector("img, svg")) {
      if (node.matches("p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, table, img, svg")) {
        return node;
      }
      return findBoundaryBlock(node, fromEnd) || node;
    }
  }
  return null;
}

function classifyImageBlocks(flow) {
  const blocks = Array.from(flow.querySelectorAll(".epub-img-block, .epub-cover-wrap"));
  for (const block of blocks) {
    block.classList.remove("is-first-block", "is-last-block");
    const im = block.querySelector("img");
    const isFootnoteImg = Boolean(im?.closest("a[data-aether-footnote]"));
    const isFull =
      !isFootnoteImg &&
      (block.classList.contains("epub-cover-wrap") ||
        !im ||
        !im.complete ||
        Math.max(im.naturalWidth || 0, im.naturalHeight || 0) >= 150);
    block.classList.toggle("is-full-page", Boolean(isFull));
  }
  for (const im of flow.querySelectorAll("img")) {
    const inBlock = Boolean(im.closest(".epub-img-block, .epub-cover-wrap"));
    const inFootnote = Boolean(im.closest("a[data-aether-footnote]"));
    const isEditorial =
      !inBlock &&
      !inFootnote &&
      (!im.complete || Math.max(im.naturalWidth || 0, im.naturalHeight || 0) >= 150);
    im.classList.toggle("is-editorial-img", isEditorial);
  }
  const firstNode = findBoundaryBlock(flow, false);
  const lastNode = findBoundaryBlock(flow, true);
  if (firstNode?.nodeType === Node.ELEMENT_NODE && firstNode.matches(".epub-img-block, .epub-cover-wrap")) {
    firstNode.classList.add("is-first-block");
  }
  if (lastNode?.nodeType === Node.ELEMENT_NODE && lastNode.matches(".epub-img-block, .epub-cover-wrap")) {
    lastNode.classList.add("is-last-block");
  }
}

function clearFittedImageStyles(root) {
  if (!root) return;
  root.querySelectorAll("img").forEach((im) => {
    if (im.closest("a[data-aether-footnote]")) return;
    im.style.width = "";
    im.style.height = "";
    im.style.maxWidth = "";
    im.style.maxHeight = "";
  });
}

function fitImageProportional(img, maxW, maxH) {
  if (!img || img.closest("a[data-aether-footnote]")) return;
  const nw = img.naturalWidth || 0;
  const nh = img.naturalHeight || 0;
  if (!nw || !nh || maxW <= 0 || maxH <= 0) return;
  const scale = Math.min(maxW / nw, maxH / nh);
  const w = Math.max(1, Math.floor(nw * scale));
  const h = Math.max(1, Math.floor(nh * scale));
  img.style.width = `${w}px`;
  img.style.height = `${h}px`;
  img.style.maxWidth = `${Math.floor(maxW)}px`;
  img.style.maxHeight = `${Math.floor(maxH)}px`;
}

function fitReaderImages(flow, spec) {
  if (!flow || !spec) return;
  const { mode, colW = 0, colH = 0, scrollW = 0, scrollH = 0, textW = 0 } = spec;

  for (const block of flow.querySelectorAll(".epub-img-block.is-full-page, .epub-cover-wrap")) {
    const img = block.querySelector("img");
    if (!img || img.closest("a[data-aether-footnote]")) continue;
    const nested = Boolean(block.closest("blockquote, li, td"));
    if (mode === "scroll") {
      const ancestorW = nested && block.parentElement ? Math.max(180, block.parentElement.clientWidth) : scrollW;
      const maxW = nested ? Math.min(scrollW, ancestorW) : scrollW;
      fitImageProportional(img, maxW, scrollH);
    } else if (mode === "vscroll") {
      fitImageProportional(img, colW, colH);
    } else {
      const maxW = nested && block.parentElement ? Math.max(180, Math.min(colW, block.parentElement.clientWidth || colW)) : colW;
      fitImageProportional(img, maxW, colH);
    }
  }

  for (const img of flow.querySelectorAll("img.is-editorial-img")) {
    if (img.closest(".epub-img-block.is-full-page, .epub-cover-wrap, a[data-aether-footnote]")) continue;
    if (mode === "scroll") {
      const host = img.closest("figure, p, div, li, blockquote, td");
      const maxW = host ? Math.max(180, Math.min(textW || scrollW, host.clientWidth || textW || scrollW)) : Math.min(textW || scrollW, scrollW);
      fitImageProportional(img, maxW, scrollH);
    } else if (mode === "vscroll") {
      fitImageProportional(img, Math.max(200, colW - 16), Math.max(180, colH - 32));
    } else {
      fitImageProportional(img, Math.max(160, colW - 12), Math.max(160, colH - 48));
    }
  }

  fitMermaidDiagrams(flow, {
    mode,
    maxW: mode === "scroll" ? scrollW : colW,
    maxH: mode === "scroll" ? scrollH : colH,
  });
}

function isImageOnlyChapter(flow) {
  if (!flow) return false;
  const mediaBlocks = flow.querySelectorAll(".epub-img-block.is-full-page, .epub-cover-wrap");
  if (!mediaBlocks.length) return false;
  if ((flow.textContent || "").length > 1000) return false;
  let textLen = 0;
  const walker = document.createTreeWalker(flow, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      if (node.parentElement?.closest("script, style, .scroll-chapter-nav, .epub-img-block, .epub-cover-wrap")) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let tn;
  while ((tn = walker.nextNode())) {
    textLen += tn.nodeValue.replace(/[\s\u3000\u00a0]+/g, "").length;
    if (textLen >= 30) return false;
  }
  return true;
}

function syncLightboxZoom() {
  const box = document.getElementById("image-lightbox");
  const stage = document.getElementById("lightbox-stage");
  const img = document.getElementById("lightbox-img");
  const resetBtn = document.getElementById("lightbox-zoom-reset");
  if (!box || box.classList.contains("hidden") || !stage || !img) return;
  if (resetBtn) resetBtn.textContent = `${Math.round(_lightboxZoom * 100)}%`;
  const isZoomed = Math.abs(_lightboxZoom - 1.0) > 0.01;
  const nw = _lightboxNaturalW || img.naturalWidth || 0;
  const nh = _lightboxNaturalH || img.naturalHeight || 0;
  const cs = getComputedStyle(stage);
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const availW = Math.max(240, (stage.clientWidth || window.innerWidth) - padX);
  const availH = Math.max(220, (stage.clientHeight || window.innerHeight) - padY);
  if (nw > 0 && nh > 0) {
    const fitScale = Math.min(availW / nw, availH / nh);
    const targetW = Math.max(120, Math.round(nw * fitScale * _lightboxZoom));
    const targetH = Math.max(120, Math.round(nh * fitScale * _lightboxZoom));
    img.style.width = `${targetW}px`;
    img.style.height = `${targetH}px`;
    img.style.maxWidth = "none";
    img.style.maxHeight = "none";
  } else {
    img.style.width = "";
    img.style.height = "";
    img.style.maxWidth = "";
    img.style.maxHeight = "";
  }
  stage.classList.toggle("is-pannable", isZoomed);
}

export function openImageLightbox(src, alt = "插畫檢視") {
  const box = document.getElementById("image-lightbox");
  const stage = document.getElementById("lightbox-stage");
  const img = document.getElementById("lightbox-img");
  const cap = document.getElementById("lightbox-caption");
  if (!box || !img || !src) return;
  _lightboxZoom = 1.0;
  _lightboxNaturalW = 0;
  _lightboxNaturalH = 0;
  if (cap) cap.textContent = alt && alt !== "cover" ? alt : "插畫檢視";
  img.alt = alt || "插畫";
  img.onload = () => {
    _lightboxNaturalW = img.naturalWidth || 0;
    _lightboxNaturalH = img.naturalHeight || 0;
    syncLightboxZoom();
  };
  img.src = src;
  if (img.complete && img.naturalWidth) {
    _lightboxNaturalW = img.naturalWidth;
    _lightboxNaturalH = img.naturalHeight;
  }
  box.classList.remove("hidden");
  syncLightboxZoom();
  requestAnimationFrame(() => syncLightboxZoom());
  if (stage) {
    stage.scrollTop = 0;
    stage.scrollLeft = 0;
  }
}

export function closeImageLightbox() {
  const box = document.getElementById("image-lightbox");
  const img = document.getElementById("lightbox-img");
  if (!box) return;
  box.classList.add("hidden");
  _lightboxZoom = 1.0;
  if (img) img.removeAttribute("src");
}

function normalizeSvgImagesOnly(root) {
  if (!root) return;
  const svgs = Array.from(root.querySelectorAll("svg"));
  for (const svg of svgs) {
    const imgChild = svg.querySelector("image");
    const hasVectorShapes = Boolean(
      svg.querySelector("path, rect, circle, ellipse, polygon, polyline, line, text")
    );
    if (imgChild && !hasVectorShapes) {
      const src =
        imgChild.getAttribute("xlink:href") ||
        imgChild.getAttribute("href") ||
        imgChild.getAttributeNS("http://www.w3.org/1999/xlink", "href");
      if (src) {
        const wrap = document.createElement("div");
        wrap.className = "epub-cover-wrap";
        const img = document.createElement("img");
        img.className = "epub-cover-img";
        img.src = src;
        img.alt = "cover";
        wrap.appendChild(img);
        svg.replaceWith(wrap);
        continue;
      }
    }
    svg.querySelectorAll("image").forEach((im) => {
      const xh = im.getAttribute("xlink:href") || im.getAttributeNS("http://www.w3.org/1999/xlink", "href");
      if (xh && !im.getAttribute("href")) {
        im.setAttribute("href", xh);
      }
    });
  }
}

/**
 * Normalize EPUB <svg><image> covers/illustrations into responsive <img> elements.
 */
function normalizeEpubSvgsAndImages(flow, seq) {
  normalizeSvgImagesOnly(flow);
  normalizeImageBlocks(flow);
  classifyImageBlocks(flow);

  let reflowTimer = null;
  const scheduleImgReflow = () => {
    if (seq !== _loadSeq) return;
    classifyImageBlocks(flow);
    clearTimeout(reflowTimer);
    reflowTimer = setTimeout(() => {
      if (seq !== _loadSeq || state.view !== "reader") return;
      if (_chapterTargetMode === "end") {
        layoutAndPaginate({ targetPage: 999999, animate: false });
      } else {
        const anchor = state.tunerAnchor || captureReadingAnchor();
        layoutAndPaginate({ anchor, animate: false });
      }
    }, 16);
  };

  flow.querySelectorAll("img").forEach((img) => {
    img.loading = "eager";
    img.decoding = "async";
    if (!img.complete) {
      img.addEventListener("load", scheduleImgReflow, { once: true });
      img.addEventListener("error", scheduleImgReflow, { once: true });
    }
  });
}

function waitForChapterImages(flow, maxWaitMs = 800) {
  const imgs = Array.from(flow.querySelectorAll("img"));
  if (!imgs.length) return Promise.resolve();
  const waits = imgs.map(
    (img) =>
      new Promise((resolve) => {
        const finish = () => {
          if (img.decode) img.decode().catch(() => {}).finally(resolve);
          else resolve();
        };
        if (img.complete) {
          finish();
          return;
        }
        const done = () => finish();
        img.addEventListener("load", done, { once: true });
        img.addEventListener("error", done, { once: true });
      })
  );
  return Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, maxWaitMs))]);
}

/**
 * Mark pre-indented / image / spacer paragraphs cleanly and add vertical-rl upright digits.
 * Avoids mutating text content with extra spaces so highlights and clipboard copy stay exact.
 */
function enhanceEditorialNodes(flow, isVertical) {
  flow.querySelectorAll("table").forEach((tbl) => {
    if (!tbl.parentElement?.classList.contains("md-table-wrap")) {
      const wrap = document.createElement("div");
      wrap.className = "md-table-wrap";
      tbl.parentNode?.insertBefore(wrap, tbl);
      wrap.appendChild(tbl);
    }
  });

  if (state.activeBook?.format === "md") {
    const cellWalker = document.createTreeWalker(flow, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !/<br\s*\/?>/i.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
        if (node.parentElement?.closest("pre, code")) return NodeFilter.FILTER_REJECT;
        return node.parentElement?.closest("table td, table th") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    const brTargets = [];
    let cn;
    while ((cn = cellWalker.nextNode())) brTargets.push(cn);
    for (const tn of brTargets) {
      const frag = document.createDocumentFragment();
      const parts = tn.nodeValue.split(/<br\s*\/?>/i);
      parts.forEach((seg, idx) => {
        if (idx > 0) frag.appendChild(document.createElement("br"));
        if (seg) frag.appendChild(document.createTextNode(seg));
      });
      tn.parentNode?.replaceChild(frag, tn);
    }
  }

  flow.querySelectorAll("p").forEach((p) => {
    const txt = p.textContent || "";
    const trimmed = txt.replace(/[\s\u3000\u00a0]+/g, "");
    if (!trimmed && !p.querySelector("img, svg, canvas, video")) {
      p.classList.add("spacer-para");
      return;
    }
    if (txt.startsWith("\u3000") || p.querySelector("img, svg")) {
      p.classList.add("no-auto-indent");
    }
  });

  renderMermaidDiagrams(flow, {
    onOpenLightbox: openImageLightbox,
    onAfterLayout: () => {
      if (state.activeBook && !["pdf", "cbz"].includes(state.activeBook.format)) {
        layoutAndPaginate({ anchor: captureReadingAnchor(), animate: false });
      }
    },
  });

  if (!isVertical) return;

  const walker = document.createTreeWalker(flow, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      if (node.parentElement?.closest("pre, code, script, style, rt, .num-upright, svg, .mermaid-diagram-wrap")) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes = [];
  let n;
  while ((n = walker.nextNode())) nodes.push(n);

  for (const tn of nodes) {
    if (/\b\d{2}\b/.test(tn.nodeValue)) {
      const frag = document.createDocumentFragment();
      const parts = tn.nodeValue.split(/(\b\d{2}\b)/);
      for (const p of parts) {
        if (/^\d{2}$/.test(p)) {
          const sp = document.createElement("span");
          sp.className = "num-upright";
          sp.textContent = p;
          frag.appendChild(sp);
        } else if (p) {
          frag.appendChild(document.createTextNode(p));
        }
      }
      tn.parentNode?.replaceChild(frag, tn);
    }
  }
}

function syncScrollChapterNav(flow, book, prefs) {
  flow.querySelectorAll(".scroll-chapter-nav").forEach((n) => n.remove());
  if (state.isContinuousScroll || prefs.layout !== "scroll" || !book) return;
  const ch = state.currentChapter;
  const chTitle = state.currentChapterData?.title || "";
  const navFooter = document.createElement("div");
  navFooter.className = "scroll-chapter-nav";
  if (prefs.isVertical) {
    navFooter.innerHTML = `
      <span style="font-size:12px;color:var(--text-muted);text-align:center;">${escapeHtml(chTitle)}</span>
      <button class="pill-btn primary" id="scroll-next-ch" ${ch + 1 >= book.chapter_count ? "disabled" : ""}>← 下一章</button>
      <button class="pill-btn" id="scroll-prev-ch" ${ch <= 0 ? "disabled" : ""}>上一章 →</button>
    `;
  } else {
    navFooter.innerHTML = `
      <button class="pill-btn" id="scroll-prev-ch" ${ch <= 0 ? "disabled" : ""}>← 上一章</button>
      <span style="font-size:12px;color:var(--text-muted);">${escapeHtml(chTitle)}</span>
      <button class="pill-btn primary" id="scroll-next-ch" ${ch + 1 >= book.chapter_count ? "disabled" : ""}>下一章 →</button>
    `;
  }
  flow.appendChild(navFooter);
  navFooter.querySelector("#scroll-prev-ch")?.addEventListener("click", () => loadChapter(ch - 1));
  navFooter.querySelector("#scroll-next-ch")?.addEventListener("click", () => loadChapter(ch + 1));
}

export function shouldUseContinuousScroll(book, prefs) {
  if (!book || book.format === "pdf" || book.format === "cbz") return false;
  if (!prefs || prefs.layout !== "scroll" || prefs.isVertical) return false;
  if (["md", "html", "docx"].includes(book.format)) return true;
  return (book.chapter_count || 1) <= 30 && (book.word_count || 0) <= 220000;
}

function updateScrollOutlineVisibility() {
  const rail = document.getElementById("scroll-outline-rail");
  const reopenBtn = document.getElementById("btn-outline-reopen");
  if (!rail) return;
  const book = state.activeBook;
  const prefs = book ? effectiveBookPrefs(book, state.settings) : null;
  const eligible =
    state.view === "reader" &&
    !state.isZenMode &&
    Boolean(book) &&
    !["pdf", "cbz"].includes(book.format) &&
    prefs?.layout === "scroll" &&
    !prefs?.isVertical &&
    _outlineTargets.length > 0;
  if (!eligible) {
    rail.classList.add("hidden");
    rail.classList.remove("is-narrow-overlay");
    reopenBtn?.classList.add("hidden");
    return;
  }
  const narrow = window.innerWidth <= 900;
  rail.classList.toggle("hidden", state.outlineCollapsed);
  rail.classList.toggle("is-narrow-overlay", narrow && !state.outlineCollapsed);
  reopenBtn?.classList.toggle("hidden", !state.outlineCollapsed);
}

function buildScrollOutline(flow, book, prefs) {
  const listEl = document.getElementById("scroll-outline-list");
  _outlineTargets = [];
  if (!listEl || !flow || !book || prefs.layout !== "scroll" || prefs.isVertical) {
    updateScrollOutlineVisibility();
    return;
  }

  const clip = document.getElementById("reader-clip");
  const items = [];

  if (state.isContinuousScroll) {
    const sections = Array.from(flow.querySelectorAll(".continuous-chapter[data-chapter-index]"));
    for (const sec of sections) {
      const chIdx = Number(sec.getAttribute("data-chapter-index"));
      const headings = Array.from(sec.querySelectorAll("h1, h2, h3"));
      if (headings.length > 0) {
        headings.forEach((h, hi) => {
          const title = (h.textContent || "").trim();
          if (!title) return;
          if (!h.id) h.id = `aether-h-${chIdx}-${hi}`;
          const lvl = h.tagName === "H1" ? 1 : h.tagName === "H2" ? 2 : 3;
          items.push({ el: h, title, lvl, chIdx });
        });
      } else {
        const chMeta = state.chaptersSummary.find((c) => Number(c.chapter_index) === chIdx);
        items.push({ el: sec, title: chMeta?.title || `第 ${chIdx + 1} 節`, lvl: 1, chIdx });
      }
    }
  } else {
    for (const ch of state.chaptersSummary || []) {
      items.push({ el: null, title: ch.title || `第 ${ch.chapter_index + 1} 節`, lvl: 1, chIdx: ch.chapter_index });
    }
  }

  listEl.innerHTML = items
    .map(
      (it, idx) =>
        `<button type="button" class="outline-item lvl-${it.lvl}" data-outline-idx="${idx}" title="${escapeHtml(it.title)}">${escapeHtml(it.title)}</button>`
    )
    .join("");

  const btns = Array.from(listEl.querySelectorAll(".outline-item"));
  _outlineTargets = items.map((it, idx) => ({ ...it, btn: btns[idx] }));

  btns.forEach((btn, idx) => {
    btn.addEventListener("click", async () => {
      const target = _outlineTargets[idx];
      if (!target) return;
      if (state.isContinuousScroll && target.el && clip) {
        const absTop = target.el.getBoundingClientRect().top - clip.getBoundingClientRect().top + clip.scrollTop;
        clip.scrollTo({ top: Math.max(0, Math.round(absTop - 16)), behavior: "smooth" });
      } else {
        await loadChapter(target.chIdx);
      }
    });
  });

  updateScrollOutlineVisibility();
  updateActiveOutlineItem();
}

export function updateActiveOutlineItem() {
  if (!_outlineTargets.length) return;
  const clip = document.getElementById("reader-clip");
  const flow = document.getElementById("reader-flow");
  let activeIdx = 0;

  if (state.isContinuousScroll && clip && flow) {
    const probeTop = clip.getBoundingClientRect().top + 96;
    for (let i = 0; i < _outlineTargets.length; i++) {
      const el = _outlineTargets[i].el;
      if (el && el.getBoundingClientRect().top <= probeTop) {
        activeIdx = i;
      }
    }
    const sections = Array.from(flow.querySelectorAll(".continuous-chapter[data-chapter-index]"));
    let activeCh = state.currentChapter;
    for (const sec of sections) {
      if (sec.getBoundingClientRect().top <= probeTop) {
        activeCh = Number(sec.getAttribute("data-chapter-index"));
      }
    }
    const atBottom = clip.scrollTop + clip.clientHeight >= clip.scrollHeight - 16;
    if (atBottom) {
      activeIdx = _outlineTargets.length - 1;
      const lastSec = sections[sections.length - 1];
      if (lastSec) activeCh = Number(lastSec.getAttribute("data-chapter-index"));
    }
    state.currentChapter = activeCh;
    const chMeta = state.chaptersSummary.find((c) => Number(c.chapter_index) === activeCh);
    if (state.currentChapterData && chMeta?.title) {
      state.currentChapterData.title = chMeta.title;
    }
  } else {
    const found = _outlineTargets.findIndex((it) => Number(it.chIdx) === Number(state.currentChapter));
    if (found >= 0) activeIdx = found;
  }

  _outlineTargets.forEach((it, idx) => {
    const isAct = idx === activeIdx;
    if (it.btn && it.btn.classList.contains("is-active") !== isAct) {
      it.btn.classList.toggle("is-active", isAct);
      if (isAct && !document.getElementById("scroll-outline-rail")?.classList.contains("hidden")) {
        it.btn.scrollIntoView({ block: "nearest" });
      }
    }
  });
}

export function layoutAndPaginate({
  targetPage = null,
  targetRatio = null,
  anchor = null,
  prefsOverride = null,
  animate = false,
} = {}) {
  const book = state.activeBook;
  if (!book || book.format === "pdf" || book.format === "cbz") return;

  const prefs = prefsOverride || effectiveBookPrefs(book, state.settings);
  const stage = document.getElementById("reader-stage");
  const clip = document.getElementById("reader-clip");
  const flow = document.getElementById("reader-flow");
  const spine = document.getElementById("spread-spine-shadow");
  if (!stage || !clip || !flow) return;

  _programmaticScroll = true;
  state.isVertical = prefs.isVertical;
  stage.classList.remove("mode-paged", "mode-spread", "mode-scroll", "mode-vertical", "is-paged", "is-spread", "is-image-chapter");
  clip.style.width = "";
  clip.style.height = "";
  clip.style.maxWidth = "";
  clip.scrollLeft = 0;
  clip.scrollTop = 0;
  flow.style.columnWidth = "";
  flow.style.columnGap = "";
  flow.style.width = "";
  flow.style.height = "";
  flow.style.marginTop = "";
  flow.style.removeProperty("--aether-scroll-w");
  flow.style.removeProperty("--aether-scroll-h");
  flow.classList.toggle("animate-turn", Boolean(animate));
  flow.style.transform = "";
  clearFittedImageStyles(flow);

  syncScrollChapterNav(flow, book, prefs);
  classifyImageBlocks(flow);
  const imageOnly = !state.isContinuousScroll && prefs.layout !== "scroll" && isImageOnlyChapter(flow);
  stage.classList.toggle("is-image-chapter", imageOnly);

  if (!prefs.isVertical && prefs.layout === "scroll") {
    if (!state.isContinuousScroll && _outlineTargets.length === 0) {
      buildScrollOutline(flow, book, prefs);
    } else {
      updateScrollOutlineVisibility();
    }
  } else {
    updateScrollOutlineVisibility();
  }

  const stageCs = getComputedStyle(stage);
  const stagePadX = (parseFloat(stageCs.paddingLeft) || 0) + (parseFloat(stageCs.paddingRight) || 0);
  const stageInnerW = Math.max(320, Math.floor(stage.clientWidth - stagePadX));

  if (prefs.isVertical) {
    stage.classList.add("mode-vertical");
    spine?.classList.add("hidden");

    if (prefs.layout === "scroll") {
      stage.classList.add("mode-scroll");
      const clipW = Math.max(280, Math.floor(clip.clientWidth));
      const clipH = Math.max(260, Math.floor(clip.clientHeight));
      flow.style.setProperty("--aether-col-w", `${clipW}px`);
      flow.style.setProperty("--aether-col-h", `${clipH}px`);
      fitReaderImages(flow, {
        mode: "vscroll",
        colW: Math.max(240, clipW - 48),
        colH: Math.max(220, clipH - 16),
      });
      state.totalPages = 1;
      state.currentPage = 0;
      const maxX = Math.max(0, clip.scrollWidth - clip.clientWidth);
      const ar = anchor ? measureAnchorRect(anchor) : null;
      if (ar) {
        const distFromRight = flow.getBoundingClientRect().right - ar.right;
        clip.scrollLeft = -Math.min(maxX, Math.max(0, Math.round(distFromRight - 24)));
      } else if (anchor?.fallbackRatio !== undefined) {
        clip.scrollLeft = -Math.round(anchor.fallbackRatio * maxX);
      } else if (targetRatio !== null) {
        clip.scrollLeft = -Math.round(targetRatio * maxX);
      } else if (targetPage !== null && targetPage >= 999999) {
        clip.scrollLeft = -maxX;
      }
    } else {
      stage.classList.add("is-paged");
      if (prefs.layout === "spread" && !imageOnly) stage.classList.add("is-spread");
      const gap = 48;
      const pageW = imageOnly
        ? stageInnerW
        : prefs.layout === "spread"
        ? Math.max(560, Math.min(1440, stage.clientWidth - 96, Math.max(prefs.page_width * 1.85, 960)))
        : Math.max(280, Math.min(prefs.page_width, stage.clientWidth - 112));
      const availH = Math.max(260, Math.floor(clip.clientHeight));
      const colH = imageOnly ? availH : availH - 24;
      clip.style.width = `${pageW}px`;
      clip.style.height = `${availH}px`;
      clip.style.maxWidth = "none";
      flow.style.width = `${pageW}px`;
      flow.style.height = `${colH}px`;
      flow.style.marginTop = imageOnly ? "0px" : "8px";
      flow.style.columnWidth = `${colH}px`;
      flow.style.columnGap = `${gap}px`;
      flow.style.setProperty("--aether-col-w", `${pageW}px`);
      flow.style.setProperty("--aether-col-h", `${colH}px`);
      fitReaderImages(flow, { mode: "paged", colW: pageW, colH });

      const strideY = colH + gap;
      state.totalPages = Math.max(1, Math.round((flow.scrollHeight + gap - 4) / strideY));
      const ar = anchor ? measureAnchorRect(anchor) : null;
      if (ar) {
        const absTop = ar.top - flow.getBoundingClientRect().top;
        state.currentPage = Math.floor((absTop + 2) / strideY);
      } else if (anchor?.fallbackRatio !== undefined) {
        state.currentPage = Math.round(anchor.fallbackRatio * (state.totalPages - 1));
      } else if (targetRatio !== null) {
        state.currentPage = Math.round(targetRatio * (state.totalPages - 1));
      } else if (targetPage !== null) {
        state.currentPage = targetPage;
      }
      state.currentPage = Math.max(0, Math.min(state.totalPages - 1, state.currentPage));
      flow.classList.remove("animate-turn");
      flow.style.transform = `translate3d(0, ${-state.currentPage * strideY}px, 0)`;
      if (animate && prefs.theme !== "eink" && clip.animate) {
        clip.animate([{ opacity: 0.78 }, { opacity: 1 }], { duration: 140, easing: "ease-out" });
      }
    }
  } else if (prefs.layout === "scroll") {
    stage.classList.add("mode-scroll");
    spine?.classList.add("hidden");
    const clipCs = getComputedStyle(clip);
    const clipPadX = (parseFloat(clipCs.paddingLeft) || 0) + (parseFloat(clipCs.paddingRight) || 0);
    const clipInnerW = Math.max(260, Math.floor(clip.clientWidth - clipPadX));
    const clipH = Math.max(260, Math.floor(clip.clientHeight));
    const scrollW = Math.min(1360, clipInnerW);
    const scrollH = Math.max(240, clipH - 24);
    const textW = Math.min(prefs.page_width || 760, clipInnerW);
    flow.style.setProperty("--aether-scroll-w", `${scrollW}px`);
    flow.style.setProperty("--aether-scroll-h", `${scrollH}px`);
    flow.style.setProperty("--aether-col-w", `${scrollW}px`);
    flow.style.setProperty("--aether-col-h", `${clipH}px`);
    fitReaderImages(flow, { mode: "scroll", scrollW, scrollH, textW });
    state.totalPages = 1;
    state.currentPage = 0;
    const maxY = Math.max(0, clip.scrollHeight - clip.clientHeight);
    const ar = anchor ? measureAnchorRect(anchor) : null;
    if (ar) {
      const absTop = ar.top - flow.getBoundingClientRect().top;
      clip.scrollTop = Math.min(maxY, Math.max(0, Math.round(absTop - 24)));
    } else if (anchor?.fallbackRatio !== undefined) {
      clip.scrollTop = Math.round(anchor.fallbackRatio * maxY);
    } else if (targetRatio !== null) {
      clip.scrollTop = Math.round(targetRatio * maxY);
    } else if (targetPage !== null && targetPage >= 999999) {
      clip.scrollTop = maxY;
    }
  } else if (prefs.layout === "spread" && !imageOnly) {
    stage.classList.add("mode-spread");
    spine?.classList.remove("hidden");
    const gap = 64;
    const avail = Math.max(460, Math.min(1440, stage.clientWidth - 96, prefs.page_width * 2 + gap));
    const colW = Math.max(200, Math.floor((avail - gap) / 2));
    const clipW = colW * 2 + gap;
    const clipH = Math.max(240, Math.floor(clip.clientHeight));
    clip.style.width = `${clipW}px`;
    clip.style.height = `${clipH}px`;
    clip.style.maxWidth = "none";
    flow.style.width = `${clipW}px`;
    flow.style.height = `${clipH}px`;
    flow.style.columnWidth = `${colW}px`;
    flow.style.columnGap = `${gap}px`;
    flow.style.setProperty("--aether-col-w", `${colW}px`);
    flow.style.setProperty("--aether-col-h", `${clipH}px`);
    fitReaderImages(flow, { mode: "paged", colW, colH: clipH });

    const stride = 2 * (colW + gap);
    const totalCols = Math.max(1, Math.round((flow.scrollWidth + gap - 4) / (colW + gap)));
    state.totalPages = Math.max(1, Math.ceil(totalCols / 2));
    const ar = anchor ? measureAnchorRect(anchor) : null;
    if (ar) {
      const absLeft = ar.left - flow.getBoundingClientRect().left;
      state.currentPage = Math.floor((absLeft + 2) / stride);
    } else if (anchor?.fallbackRatio !== undefined) {
      state.currentPage = Math.round(anchor.fallbackRatio * (state.totalPages - 1));
    } else if (targetRatio !== null) {
      state.currentPage = Math.round(targetRatio * (state.totalPages - 1));
    } else if (targetPage !== null) {
      state.currentPage = targetPage;
    }
    state.currentPage = Math.max(0, Math.min(state.totalPages - 1, state.currentPage));
    flow.style.transform = `translate3d(${-state.currentPage * stride}px, 0, 0)`;
  } else {
    stage.classList.add("mode-paged");
    spine?.classList.add("hidden");
    const gap = 48;
    const colW = imageOnly
      ? stageInnerW
      : Math.max(280, Math.min(prefs.page_width, stage.clientWidth - 112));
    const clipH = Math.max(240, Math.floor(clip.clientHeight));
    clip.style.width = `${colW}px`;
    clip.style.height = `${clipH}px`;
    clip.style.maxWidth = "none";
    flow.style.width = `${colW}px`;
    flow.style.height = `${clipH}px`;
    flow.style.columnWidth = `${colW}px`;
    flow.style.columnGap = `${gap}px`;
    flow.style.setProperty("--aether-col-w", `${colW}px`);
    flow.style.setProperty("--aether-col-h", `${clipH}px`);
    fitReaderImages(flow, { mode: "paged", colW, colH: clipH });

    const stride = colW + gap;
    state.totalPages = Math.max(1, Math.round((flow.scrollWidth + gap - 4) / stride));
    const ar = anchor ? measureAnchorRect(anchor) : null;
    if (ar) {
      const absLeft = ar.left - flow.getBoundingClientRect().left;
      state.currentPage = Math.floor((absLeft + 2) / stride);
    } else if (anchor?.fallbackRatio !== undefined) {
      state.currentPage = Math.round(anchor.fallbackRatio * (state.totalPages - 1));
    } else if (targetRatio !== null) {
      state.currentPage = Math.round(targetRatio * (state.totalPages - 1));
    } else if (targetPage !== null) {
      state.currentPage = targetPage;
    }
    state.currentPage = Math.max(0, Math.min(state.totalPages - 1, state.currentPage));
    flow.style.transform = `translate3d(${-state.currentPage * stride}px, 0, 0)`;
  }

  setTimeout(() => {
    _programmaticScroll = false;
  }, 0);
  updateScrollOutlineVisibility();
  updateActiveOutlineItem();
  _syncHudFn();
}

function getContinuousDocRatio() {
  const clip = document.getElementById("reader-clip");
  if (!clip) return 0;
  const maxY = Math.max(1, clip.scrollHeight - clip.clientHeight);
  return Math.min(1, Math.max(0, clip.scrollTop / maxY));
}

export function getChapterOffsetRatio() {
  const book = state.activeBook;
  if (!book) return 0;
  const prefs = effectiveBookPrefs(book, state.settings);
  const clip = document.getElementById("reader-clip");
  if (!clip) return 0;
  if (state.isContinuousScroll) {
    return getContinuousDocRatio();
  }
  if (!prefs.isVertical && prefs.layout === "scroll") {
    const maxY = Math.max(1, clip.scrollHeight - clip.clientHeight);
    return Math.min(1, Math.max(0, clip.scrollTop / maxY));
  }
  if (prefs.isVertical && prefs.layout === "scroll") {
    const maxX = Math.max(1, clip.scrollWidth - clip.clientWidth);
    return Math.min(1, Math.max(0, Math.abs(clip.scrollLeft) / maxX));
  }
  if (state.totalPages <= 1) return 0;
  return state.currentPage / (state.totalPages - 1);
}

export function computeOverallPercent() {
  const book = state.activeBook;
  if (!book) return 0;
  if (book.format === "pdf" || book.format === "cbz") {
    return state.mediaTotalPages <= 1
      ? 100
      : Math.min(100, Math.max(0, ((state.mediaPage - 1) / (state.mediaTotalPages - 1)) * 100));
  }
  if (state.isContinuousScroll) {
    return Math.min(100, Math.max(0, getContinuousDocRatio() * 100));
  }
  const chCount = Math.max(1, book.chapter_count || 1);
  const inChapter = getChapterOffsetRatio();
  return Math.min(100, Math.max(0, ((state.currentChapter + inChapter) / chCount) * 100));
}

export function computeWordStats() {
  const book = state.activeBook;
  if (!book) {
    return { isMedia: false, totalWords: 0, wordsRead: 0, remainingWords: 0 };
  }
  const isMedia = book.format === "pdf" || book.format === "cbz";
  if (isMedia) {
    return {
      isMedia: true,
      totalWords: book.word_count || 0,
      wordsRead: 0,
      remainingWords: 0,
    };
  }
  const chapters = state.chaptersSummary || [];
  const sumChapters = chapters.reduce((acc, ch) => acc + Math.max(0, Number(ch.word_count || 0)), 0);
  const totalWords = sumChapters > 0 ? sumChapters : Math.max(0, Number(book.word_count || 0));

  if (state.isContinuousScroll) {
    const wordsRead = Math.min(totalWords, Math.max(0, Math.round(totalWords * getContinuousDocRatio())));
    return { isMedia: false, totalWords, wordsRead, remainingWords: Math.max(0, totalWords - wordsRead) };
  }

  let wordsBefore = 0;
  let curWords = 0;
  for (const ch of chapters) {
    const idx = Number(ch.chapter_index);
    const wc = Math.max(0, Number(ch.word_count || 0));
    if (idx < state.currentChapter) wordsBefore += wc;
    else if (idx === state.currentChapter) curWords = wc;
  }
  if (!curWords && state.currentChapterData?.word_count) {
    curWords = Math.max(0, Number(state.currentChapterData.word_count || 0));
  }

  const inCh = getChapterOffsetRatio();
  const estFromChapters = wordsBefore + Math.round(curWords * inCh);
  const wordsRead =
    chapters.length > 0 && sumChapters > 0
      ? Math.min(totalWords, Math.max(0, estFromChapters))
      : Math.min(totalWords, Math.max(0, Math.round((totalWords * computeOverallPercent()) / 100)));
  const remainingWords = Math.max(0, totalWords - wordsRead);
  return { isMedia: false, totalWords, wordsRead, remainingWords };
}

export async function flushProgressSave() {
  clearTimeout(_progressSaveTimer);
  _progressSaveTimer = null;
  const book = state.activeBook;
  if (!book) return;
  const pct = computeOverallPercent();
  const offset = getChapterOffsetRatio();
  try {
    const res = await api(`/api/books/${book.id}/progress`, {
      method: "PUT",
      body: {
        chapter: state.currentChapter,
        offset,
        percent: pct,
        page: state.mediaPage,
      },
    });
    if (state.activeBook && state.activeBook.id === res.book.id) {
      const latestPrefs = state.activeBook.prefs;
      state.activeBook = { ...res.book, prefs: latestPrefs || res.book.prefs };
    }
    const idx = state.books.findIndex((b) => b.id === res.book.id);
    if (idx >= 0) state.books[idx] = { ...res.book, prefs: state.activeBook?.id === res.book.id ? state.activeBook.prefs : res.book.prefs };
  } catch {
    // ignore transient save error
  }
}

export function scheduleProgressSave() {
  if (!state.activeBook) return;
  clearTimeout(_progressSaveTimer);
  _progressSaveTimer = setTimeout(() => {
    flushProgressSave();
  }, 420);
}

export async function flushTelemetrySession() {
  if (!state.activeBook) return;
  const elapsedSec = Math.round(_activeReadingMs / 1000);
  _activeReadingMs = 0;
  const book = state.activeBook;
  const prefs = effectiveBookPrefs(book, state.settings);
  const isMedia = book.format === "pdf" || book.format === "cbz";
  let words = state.sessionWordsDelta;
  const pages = state.sessionPagesDelta;
  state.sessionWordsDelta = 0;
  state.sessionPagesDelta = 0;
  if (!isMedia && prefs.layout === "scroll") {
    const curWordsRead = computeWordStats().wordsRead;
    if (_scrollBaselineWords !== null && curWordsRead > _scrollBaselineWords) {
      words += Math.min(curWordsRead - _scrollBaselineWords, Math.round(elapsedSec * 20));
    }
    _scrollBaselineWords = curWordsRead;
  }
  if (elapsedSec < 15) return;
  if (!isMedia && elapsedSec > 0 && (pages * 60) / elapsedSec > 20) {
    words = 0;
  }
  try {
    await api("/api/telemetry/session", {
      method: "POST",
      body: {
        book_id: book.id,
        duration_sec: elapsedSec,
        words_read: Math.max(0, Math.round(words)),
        pages_turned: Math.max(0, pages),
      },
    });
  } catch {
    // non-fatal
  }
}

export function scrollElementIntoReaderView(el) {
  if (!el) return;
  const book = state.activeBook;
  if (!book) return;
  const prefs = effectiveBookPrefs(book, state.settings);
  const clip = document.getElementById("reader-clip");
  const flow = document.getElementById("reader-flow");
  if (!clip || !flow) return;

  if (prefs.layout === "scroll" && !prefs.isVertical) {
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  if (prefs.isVertical && prefs.layout === "scroll") {
    const elRect = el.getBoundingClientRect();
    const clipRect = clip.getBoundingClientRect();
    const deltaRight = (clipRect.right - elRect.right) + Math.abs(clip.scrollLeft);
    clip.scrollTo({ left: -Math.max(0, deltaRight - clip.clientWidth / 2), behavior: "smooth" });
    return;
  }
  layoutAndPaginate({ anchor: { kind: "element", el }, animate: false });
}

export async function loadChapter(
  chapterIndex,
  { anchor = "", offsetRatio = null, endPage = false, highlightQuery = "", blockAnchor = null, fromDocRatio = false } = {}
) {
  const book = state.activeBook;
  if (!book) return;
  state.tunerAnchor = null;
  _chapterTargetMode = endPage ? "end" : null;
  const seq = ++_loadSeq;
  const clamped = Math.max(0, Math.min(book.chapter_count - 1, chapterIndex));
  const prefs = effectiveBookPrefs(book, state.settings);
  const flow = document.getElementById("reader-flow");
  const clip = document.getElementById("reader-clip");
  if (!flow) return;

  const useContinuous = shouldUseContinuousScroll(book, prefs);
  const convertMode = prefs.convert_mode || "off";

  if (
    useContinuous &&
    state.isContinuousScroll &&
    flow.dataset.continuousBookId === book.id &&
    flow.dataset.continuousConvert === convertMode &&
    !blockAnchor
  ) {
    state.currentChapter = clamped;
    const chMeta = state.chaptersSummary.find((c) => Number(c.chapter_index) === clamped);
    if (state.currentChapterData && chMeta?.title) state.currentChapterData.title = chMeta.title;
    const secScope = flow.querySelector(`.continuous-chapter[data-chapter-index="${clamped}"]`) || flow;
    let targetEl = null;
    if (anchor) {
      targetEl =
        secScope.querySelector(`[id="${CSS.escape(anchor)}"]`) ||
        secScope.querySelector(`[name="${CSS.escape(anchor)}"]`) ||
        document.getElementById(anchor) ||
        flow.querySelector(`[name="${CSS.escape(anchor)}"]`);
    }
    if (highlightQuery) {
      const flashEl = flashTextInDOM(secScope, highlightQuery) || flashTextInDOM(flow, highlightQuery);
      if (flashEl) targetEl = flashEl;
    }
    if (fromDocRatio && offsetRatio !== null && clip) {
      const maxScroll = Math.max(0, clip.scrollHeight - clip.clientHeight);
      clip.scrollTop = Math.round(Math.max(0, Math.min(1, offsetRatio)) * maxScroll);
    } else {
      if (!targetEl) {
        targetEl = secScope;
      }
      if (targetEl && clip) {
        const absTop = targetEl.getBoundingClientRect().top - clip.getBoundingClientRect().top + clip.scrollTop;
        clip.scrollTo({ top: Math.max(0, Math.round(absTop - 16)), behavior: "smooth" });
      }
    }
    updateActiveOutlineItem();
    _syncHudFn();
    _lastPageEnterMs = Date.now();
    _scrollBaselineWords = computeWordStats().wordsRead;
    scheduleProgressSave();
    return;
  }

  let chData = null;
  if (useContinuous) {
    const allRes = await api(`/api/books/${book.id}/all-chapters?convert=${encodeURIComponent(convertMode)}`);
    if (seq !== _loadSeq || state.activeBook?.id !== book.id) return;
    const chapters = allRes.chapters || [];
    const mergedFootnotes = {};
    let totalWc = 0;
    const sectionsHtml = chapters
      .map((ch) => {
        Object.assign(mergedFootnotes, ch.footnotes || {});
        totalWc += Number(ch.word_count || 0);
        const body = (ch.html_content || "<p>（本節無內容）</p>").replace(/\sloading=["']lazy["']/gi, "");
        return `<section class="continuous-chapter" id="aether-ch-${ch.chapter_index}" data-chapter-index="${ch.chapter_index}">${body}</section>`;
      })
      .join("");

    state.isContinuousScroll = true;
    state.currentChapter = clamped;
    const curMeta = chapters.find((c) => Number(c.chapter_index) === clamped) || chapters[0];
    state.currentChapterData = {
      chapter_index: clamped,
      title: curMeta?.title || book.title,
      footnotes: mergedFootnotes,
      word_count: curMeta?.word_count || totalWc,
    };
    flow.dataset.continuousBookId = book.id;
    flow.dataset.continuousConvert = convertMode;
    flow.innerHTML = sectionsHtml || "<p>（本書無內容）</p>";
  } else {
    state.isContinuousScroll = false;
    delete flow.dataset.continuousBookId;
    delete flow.dataset.continuousConvert;
    chData = await api(
      `/api/books/${book.id}/chapter/${clamped}?convert=${encodeURIComponent(convertMode)}`
    );
    if (seq !== _loadSeq || state.activeBook?.id !== book.id) return;
    state.currentChapter = clamped;
    state.currentChapterData = chData;
    flow.innerHTML = (chData.html_content || "<p>（本章無內容）</p>").replace(/\sloading=["']lazy["']/gi, "");
  }

  normalizeEpubSvgsAndImages(flow, seq);
  enhanceEditorialNodes(flow, prefs.isVertical);
  applyHighlightsToDOM(flow);

  // Wire footnote clicks & internal chapter links
  flow.querySelectorAll("a[data-aether-footnote='1']").forEach((a) => {
    a.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      showFootnotePopover(a);
    });
  });

  flow.querySelectorAll("a[data-aether-chapter]").forEach((a) => {
    a.addEventListener("click", async (e) => {
      e.preventDefault();
      const targetCh = Number(a.getAttribute("data-aether-chapter"));
      const targetAnchor = a.getAttribute("data-aether-anchor") || "";
      await loadChapter(targetCh, { anchor: targetAnchor });
    });
  });

  flow
    .querySelectorAll("a[href]:not([data-aether-footnote]):not([data-aether-chapter])")
    .forEach((a) => {
      a.addEventListener("click", async (e) => {
        const rawHref = (a.getAttribute("href") || "").trim();
        if (!rawHref || /^(https?:|mailto:|javascript:|\/api\/)/i.test(rawHref)) return;
        e.preventDefault();
        if (rawHref.startsWith("#")) {
          const id = decodeURIComponent(rawHref.slice(1));
          const targetEl =
            document.getElementById(id) ||
            (id ? flow.querySelector(`[name="${CSS.escape(id)}"]`) : null);
          if (targetEl) scrollElementIntoReaderView(targetEl);
          return;
        }
        const filePart = decodeURIComponent(rawHref.split("#")[0].split("?")[0]).split("/").pop()?.toLowerCase() || "";
        const stem = filePart.replace(/\.[^.]+$/, "");
        const match = (state.books || []).find((b) => {
          if (b.id === book.id) return false;
          const bName = (b.file_path || "").split("/").pop()?.toLowerCase() || "";
          return (filePart && bName === filePart) || (stem && (b.title || "").toLowerCase() === stem);
        });
        if (match) {
          await openBook(match.id);
        } else {
          showToast("找不到連結目標檔案，可按 ⌘K 搜尋書庫");
        }
      });
    });

  // Reset scroll & compute pagination
  if (clip) {
    clip.scrollTop = 0;
    clip.scrollLeft = 0;
  }

  await Promise.all([
    document.fonts?.ready ? document.fonts.ready.catch(() => {}) : Promise.resolve(),
    waitForChapterImages(flow, 800),
  ]);

  if (seq !== _loadSeq) return;
  classifyImageBlocks(flow);
  buildScrollOutline(flow, book, prefs);
  const resolvedAnchor = blockAnchor ? resolveBlockAnchor(flow, blockAnchor) : null;
  const scrollTargetEl =
    useContinuous && !resolvedAnchor && !fromDocRatio && clamped > 0 && !anchor && !highlightQuery
      ? flow.querySelector(`.continuous-chapter[data-chapter-index="${clamped}"]`)
      : null;

  layoutAndPaginate({
    targetPage: endPage ? 999999 : (offsetRatio === null && !resolvedAnchor ? 0 : null),
    targetRatio: resolvedAnchor ? null : useContinuous && !fromDocRatio ? null : offsetRatio,
    anchor: resolvedAnchor || (scrollTargetEl ? { kind: "element", el: scrollTargetEl } : null),
    animate: false,
  });

  const secScope = useContinuous ? flow.querySelector(`.continuous-chapter[data-chapter-index="${clamped}"]`) || flow : flow;
  if (anchor) {
    const targetEl =
      secScope.querySelector(`[id="${CSS.escape(anchor)}"]`) ||
      secScope.querySelector(`[name="${CSS.escape(anchor)}"]`) ||
      document.getElementById(anchor) ||
      flow.querySelector(`[name="${CSS.escape(anchor)}"]`);
    if (targetEl) scrollElementIntoReaderView(targetEl);
  }
  if (highlightQuery) {
    const flashEl = flashTextInDOM(secScope, highlightQuery) || flashTextInDOM(flow, highlightQuery);
    if (flashEl) scrollElementIntoReaderView(flashEl);
  }

  _lastPageEnterMs = Date.now();
  _scrollBaselineWords = !["pdf", "cbz"].includes(book.format) ? computeWordStats().wordsRead : null;
  scheduleProgressSave();

  if (!document.getElementById("inspector-drawer")?.classList.contains("hidden") && state.inspectorTab === "toc") {
    renderInspector();
  }
}

export async function resetActiveBookPrefs() {
  const book = state.activeBook;
  if (!book) return;
  const isMedia = book.format === "pdf" || book.format === "cbz";
  const wasContinuous = state.isContinuousScroll;
  const prevConvert = effectiveBookPrefs(book, state.settings).convert_mode || "off";
  const anchor = !isMedia ? (state.tunerAnchor || captureReadingAnchor()) : null;

  const res = await api(`/api/books/${book.id}`, {
    method: "PATCH",
    body: { reset_prefs: true },
  });
  state.activeBook = res.book;
  const idx = state.books.findIndex((b) => b.id === res.book.id);
  if (idx >= 0) state.books[idx] = res.book;
  state.tunerAnchor = null;

  const prefs = effectiveBookPrefs(state.activeBook, state.settings);
  applyTheme(prefs.theme);
  _syncTunerFn();

  if (isMedia) {
    state.mediaZoom = 1.0;
    renderMediaControls();
    renderMediaStage();
    return;
  }

  applyTypographyVars(prefs);
  const willBeContinuous = shouldUseContinuousScroll(state.activeBook, prefs);
  const nextConvert = prefs.convert_mode || "off";
  if (wasContinuous !== willBeContinuous || prevConvert !== nextConvert) {
    await loadChapter(anchor?.chapterIndex ?? state.currentChapter, {
      offsetRatio: anchor?.fallbackRatio ?? null,
      blockAnchor: anchor,
    });
  } else {
    buildScrollOutline(document.getElementById("reader-flow"), state.activeBook, prefs);
    layoutAndPaginate({ anchor, animate: false });
  }
}

function showFootnotePopover(anchorEl) {
  const pop = document.getElementById("footnote-popover");
  if (!pop || !state.currentChapterData) return;
  const refId = anchorEl.getAttribute("data-aether-ref-id") || anchorEl.getAttribute("href")?.replace(/^#/, "") || "";
  const map = state.currentChapterData.footnotes || {};
  let text = map[refId];
  if (!text && refId) {
    const target = document.getElementById(refId);
    if (target) text = target.textContent?.trim();
  }
  pop.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
      <span style="font-size:11px;font-weight:700;color:var(--accent);letter-spacing:0.06em;">註釋預覽</span>
      <button class="icon-btn" id="fn-close-btn" style="width:22px;height:22px;font-size:11px;">✕</button>
    </div>
    <div>${escapeHtml(text || "找不到對應註釋內容，或此註釋位於其他附錄位置。")}</div>
  `;
  const rect = anchorEl.getBoundingClientRect();
  pop.style.left = `${Math.max(16, Math.min(window.innerWidth - 396, rect.left - 40))}px`;
  pop.style.top = `${Math.min(window.innerHeight - 160, rect.bottom + 8)}px`;
  pop.classList.remove("hidden");
  document.getElementById("fn-close-btn")?.addEventListener("click", () => pop.classList.add("hidden"));
}

export async function nextPage() {
  const book = state.activeBook;
  if (!book || book.format === "pdf" || book.format === "cbz") return;
  state.tunerAnchor = null;
  _chapterTargetMode = null;
  const prefs = effectiveBookPrefs(book, state.settings);

  if (prefs.layout === "scroll") {
    const clip = document.getElementById("reader-clip");
    if (!prefs.isVertical && clip && clip.scrollTop + clip.clientHeight < clip.scrollHeight - 20) {
      clip.scrollBy({ top: clip.clientHeight * 0.85, behavior: "smooth" });
      return;
    }
    if (state.isContinuousScroll) {
      showToast("已到達全書最末頁");
      return;
    }
    if (prefs.isVertical && clip && Math.abs(clip.scrollLeft) + clip.clientWidth < clip.scrollWidth - 20) {
      clip.scrollBy({ left: -clip.clientWidth * 0.85, behavior: "smooth" });
      return;
    }
  }

  if (state.currentPage + 1 < state.totalPages) {
    const now = Date.now();
    const dwellMs = now - _lastPageEnterMs;
    _lastPageEnterMs = now;
    if (dwellMs >= 2500) {
      state.sessionPagesDelta += 1;
      const pageWords = Math.round((state.currentChapterData?.word_count || 300) / Math.max(1, state.totalPages));
      state.sessionWordsDelta += Math.min(pageWords, Math.round((dwellMs / 1000) * 20));
    }
    layoutAndPaginate({ targetPage: state.currentPage + 1, animate: true });
    scheduleProgressSave();
  } else if (state.currentChapter + 1 < book.chapter_count) {
    const now = Date.now();
    if (now - _lastPageEnterMs >= 2500) state.sessionPagesDelta += 1;
    await loadChapter(state.currentChapter + 1);
  } else {
    showToast("已到達全書最末頁");
  }
}

export async function prevPage() {
  const book = state.activeBook;
  if (!book || book.format === "pdf" || book.format === "cbz") return;
  state.tunerAnchor = null;
  _chapterTargetMode = null;
  const prefs = effectiveBookPrefs(book, state.settings);

  if (prefs.layout === "scroll") {
    const clip = document.getElementById("reader-clip");
    if (!prefs.isVertical && clip && clip.scrollTop > 20) {
      clip.scrollBy({ top: -clip.clientHeight * 0.85, behavior: "smooth" });
      return;
    }
    if (state.isContinuousScroll) {
      showToast("已位於第一頁");
      return;
    }
    if (prefs.isVertical && clip && Math.abs(clip.scrollLeft) > 20) {
      clip.scrollBy({ left: clip.clientWidth * 0.85, behavior: "smooth" });
      return;
    }
  }

  if (state.currentPage > 0) {
    const now = Date.now();
    if (now - _lastPageEnterMs >= 2500) state.sessionPagesDelta += 1;
    _lastPageEnterMs = now;
    layoutAndPaginate({ targetPage: state.currentPage - 1, animate: true });
    scheduleProgressSave();
  } else if (state.currentChapter > 0) {
    const now = Date.now();
    if (now - _lastPageEnterMs >= 2500) state.sessionPagesDelta += 1;
    await loadChapter(state.currentChapter - 1, { endPage: true });
  } else {
    showToast("已位於第一頁");
  }
}

export async function toggleSplitPane(forceState = null) {
  const pane = document.getElementById("split-pane");
  if (!pane || !state.activeBook) return;
  const anchor = !["pdf", "cbz"].includes(state.activeBook.format) ? captureReadingAnchor() : null;
  state.splitOpen = forceState !== null ? forceState : !state.splitOpen;
  pane.classList.toggle("hidden", !state.splitOpen);
  document.getElementById("reader-view")?.classList.toggle("is-split-open", state.splitOpen);
  document.getElementById("btn-split-toggle")?.classList.toggle("is-active", state.splitOpen);

  if (state.splitOpen) {
    const sel = document.getElementById("split-chapter-select");
    sel.innerHTML = state.chaptersSummary
      .map((ch) => `<option value="${ch.chapter_index}">${escapeHtml(ch.title)}</option>`)
      .join("");
    sel.value = String(state.currentChapter);
    await loadSplitChapter(Number(sel.value));
  }
  layoutAndPaginate({ anchor, animate: false });
}

async function loadSplitChapter(chIdx) {
  if (!state.activeBook) return;
  const prefs = effectiveBookPrefs(state.activeBook, state.settings);
  const data = await api(
    `/api/books/${state.activeBook.id}/chapter/${chIdx}?convert=${encodeURIComponent(prefs.convert_mode || "off")}`
  );
  const body = document.getElementById("split-pane-body");
  if (!body) return;
  body.innerHTML = (data.html_content || "").replace(/\sloading=["']lazy["']/gi, "");
  normalizeSvgImagesOnly(body);
  renderMermaidDiagrams(body, {
    onOpenLightbox: openImageLightbox,
  });
  const fitSplitImgs = () => {
    const cs = getComputedStyle(body);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const maxW = Math.max(180, Math.floor((body.clientWidth || 350) - padX));
    const maxH = Math.max(220, Math.floor(window.innerHeight * 0.72));
    body.querySelectorAll("img").forEach((im) => {
      if (im.closest("a[data-aether-footnote]")) return;
      const fitOne = () => {
        const host = im.closest("figure, blockquote, li, td, p, div");
        const imW = host && host !== body && host.clientWidth > 0 ? Math.min(maxW, host.clientWidth) : maxW;
        fitImageProportional(im, imW, maxH);
      };
      if (im.complete && im.naturalWidth) {
        fitOne();
      } else {
        im.addEventListener("load", fitOne, { once: true });
      }
    });
    fitMermaidDiagrams(body, { mode: "split", maxW: Math.max(180, maxW - 24), maxH });
  };
  fitSplitImgs();
}

function resetTransientReaderOverlays() {
  closeImageLightbox();
  hideSelectionPill();
  state.tunerAnchor = null;
  state.splitOpen = false;
  document.getElementById("reader-view")?.classList.remove("is-split-open");
  document.getElementById("btn-split-toggle")?.classList.remove("is-active");
  ["split-pane", "tuner-popover", "inspector-drawer", "xray-drawer", "ai-drawer", "tts-hud", "footnote-popover"].forEach((id) => {
    document.getElementById(id)?.classList.add("hidden");
  });
}

export async function openBook(bookId, { chapter = null, page = null, highlightQuery = "" } = {}) {
  if (state.activeBook) {
    await flushProgressSave();
  }
  await flushTelemetrySession();
  _stopTtsFn();
  resetTransientReaderOverlays();

  const [bookRes, hlRes, bmRes] = await Promise.all([
    api(`/api/books/${bookId}`),
    api(`/api/books/${bookId}/highlights`),
    api(`/api/books/${bookId}/bookmarks`),
  ]);

  const book = bookRes.book;
  state.activeBook = book;
  state.highlights = hlRes.highlights || [];
  state.bookmarks = bmRes.bookmarks || [];
  state.view = "reader";
  state.isZenMode = false;
  state.isHudHidden = false;
  state.isContinuousScroll = false;
  state.outlineCollapsed = window.innerWidth <= 900;
  state.readingSessionStartMs = Date.now();
  state.sessionWordsDelta = 0;
  state.sessionPagesDelta = 0;
  _activeReadingMs = 0;
  _lastActivityMs = Date.now();
  _lastPageEnterMs = Date.now();
  _scrollBaselineWords = null;

  const prefs = effectiveBookPrefs(book, state.settings);
  const tocRes = await api(`/api/books/${bookId}/toc?convert=${encodeURIComponent(prefs.convert_mode || "off")}`);
  state.toc = tocRes.toc || [];
  state.chaptersSummary = tocRes.chapters || [];

  applyTheme(prefs.theme);
  applyTypographyVars(prefs);
  extractAuraFromImageUrl(`/api/books/${bookId}/cover`, book.cover_palette);

  const readerView = document.getElementById("reader-view");
  document.getElementById("library-view")?.classList.add("hidden");
  readerView?.classList.remove("hidden", "is-zen-mode", "is-hud-hidden", "is-split-open");
  document.getElementById("hud-book-title").textContent = book.title;

  const isMedia = book.format === "pdf" || book.format === "cbz";
  readerView?.classList.toggle("is-media-mode", isMedia);
  document.getElementById("reader-stage")?.classList.toggle("hidden", isMedia);
  document.getElementById("media-stage")?.classList.toggle("hidden", !isMedia);
  document.getElementById("media-controls-row")?.classList.toggle("hidden", !isMedia);
  document.getElementById("btn-vertical-toggle")?.classList.toggle("hidden", isMedia);
  document.getElementById("btn-split-toggle")?.classList.toggle("hidden", isMedia);
  document.getElementById("btn-tts-toggle")?.classList.toggle("hidden", isMedia);
  if (isMedia) document.getElementById("tts-hud")?.classList.add("hidden");

  _syncTunerFn();

  if (isMedia) {
    const flow = document.getElementById("reader-flow");
    if (flow) {
      flow.innerHTML = "";
      delete flow.dataset.continuousBookId;
      delete flow.dataset.continuousConvert;
    }
    state.currentChapterData = null;
    document.getElementById("scroll-outline-rail")?.classList.add("hidden");
    document.getElementById("btn-outline-reopen")?.classList.add("hidden");
    await openMediaBook(book, page ?? book.progress_page ?? 1);
  } else {
    const startCh = chapter !== null ? chapter : (book.progress_chapter || 0);
    const useCont = shouldUseContinuousScroll(book, prefs);
    const useDocRatio = useCont && chapter === null && !highlightQuery && (book.progress_percent || 0) > 0;
    const ratio =
      chapter !== null
        ? (highlightQuery ? null : 0)
        : useDocRatio
        ? (book.progress_percent || 0) / 100
        : (book.progress_offset || 0);
    await loadChapter(startCh, { offsetRatio: ratio, highlightQuery, fromDocRatio: useDocRatio });
  }

  clearInterval(_activeTickTimer);
  _activeTickTimer = setInterval(() => {
    if (state.view === "reader" && !document.hidden && Date.now() - _lastActivityMs <= 90000) {
      _activeReadingMs += 1000;
    }
  }, 1000);
  clearInterval(_sessionTimer);
  _sessionTimer = setInterval(flushTelemetrySession, 30000);
}

export async function closeReaderToLibrary() {
  clearInterval(_activeTickTimer);
  _activeTickTimer = null;
  clearInterval(_sessionTimer);
  resetTransientReaderOverlays();
  await flushProgressSave();
  await flushTelemetrySession();
  _stopTtsFn();

  const readerView = document.getElementById("reader-view");
  readerView?.classList.add("hidden");
  readerView?.classList.remove("is-media-mode", "is-zen-mode", "is-hud-hidden", "is-split-open");
  document.getElementById("library-view")?.classList.remove("hidden");
  document.getElementById("focus-ruler")?.classList.add("hidden");
  document.getElementById("scroll-outline-rail")?.classList.add("hidden");
  document.getElementById("btn-outline-reopen")?.classList.add("hidden");
  document.getElementById("media-controls-row")?.classList.add("hidden");
  const flow = document.getElementById("reader-flow");
  if (flow) {
    flow.innerHTML = "";
    delete flow.dataset.continuousBookId;
    delete flow.dataset.continuousConvert;
  }
  state.currentChapterData = null;
  state.isZenMode = false;
  state.isHudHidden = false;
  state.isContinuousScroll = false;
  state.outlineCollapsed = false;
  _outlineTargets = [];
  state.view = "library";
  state.activeBook = null;
  applyTheme(state.settings?.theme || "obsidian");
  applyAuraFromPalette(null);
  _onReturnLibraryFn();
}

export function initReaderEvents() {
  document.getElementById("nav-prev-zone")?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (Date.now() < (state._dismissedPopoverUntil || 0)) {
      setTimeout(() => {
        state._dismissedPopoverUntil = 0;
      }, 0);
      return;
    }
    state.isVertical ? nextPage() : prevPage();
  });
  document.getElementById("nav-next-zone")?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (Date.now() < (state._dismissedPopoverUntil || 0)) {
      setTimeout(() => {
        state._dismissedPopoverUntil = 0;
      }, 0);
      return;
    }
    state.isVertical ? prevPage() : nextPage();
  });

  document.getElementById("btn-outline-collapse")?.addEventListener("click", () => {
    state.outlineCollapsed = true;
    updateScrollOutlineVisibility();
    layoutAndPaginate({ anchor: captureReadingAnchor(), animate: false });
  });
  document.getElementById("btn-outline-reopen")?.addEventListener("click", () => {
    state.outlineCollapsed = false;
    updateScrollOutlineVisibility();
    layoutAndPaginate({ anchor: captureReadingAnchor(), animate: false });
  });

  document.getElementById("reader-clip")?.addEventListener("scroll", () => {
    const prefs = state.activeBook ? effectiveBookPrefs(state.activeBook, state.settings) : null;
    if (prefs?.layout === "scroll") {
      if (!_programmaticScroll) {
        state.tunerAnchor = null;
        _chapterTargetMode = null;
      }
      if (state.isContinuousScroll) {
        updateActiveOutlineItem();
      }
      _syncHudFn();
      scheduleProgressSave();
    }
  });

  // Trackpad / mouse wheel page turning (paged / spread / vertical)
  document.getElementById("reader-stage")?.addEventListener(
    "wheel",
    (e) => {
      const book = state.activeBook;
      if (!book || state.view !== "reader") return;
      const prefs = effectiveBookPrefs(book, state.settings);
      if (!prefs.isVertical && prefs.layout === "scroll") return;

      if (prefs.isVertical && prefs.layout === "scroll") {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.preventDefault();
          const clip = document.getElementById("reader-clip");
          if (clip) clip.scrollLeft -= e.deltaY;
        }
        return;
      }

      const primary = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (Math.abs(primary) < 24) return;
      e.preventDefault();
      const now = Date.now();
      if (now < _wheelLockUntil) return;
      _wheelLockUntil = now + 260;
      if (prefs.isVertical && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        primary < 0 ? nextPage() : prevPage();
      } else {
        primary > 0 ? nextPage() : prevPage();
      }
    },
    { passive: false }
  );

  document.getElementById("split-chapter-select")?.addEventListener("change", (e) => {
    loadSplitChapter(Number(e.target.value));
  });
  document.getElementById("btn-split-close")?.addEventListener("click", () => toggleSplitPane(false));
  document.getElementById("btn-split-toggle")?.addEventListener("click", () => toggleSplitPane());

  // Illustration click-to-zoom Lightbox & active reading telemetry clock heartbeat
  const markActive = () => {
    if (state.view === "reader") _lastActivityMs = Date.now();
  };
  document.getElementById("reader-view")?.addEventListener("pointerdown", markActive);
  document.getElementById("reader-view")?.addEventListener("wheel", markActive, { passive: true });
  document.getElementById("reader-clip")?.addEventListener("scroll", markActive);
  document.getElementById("media-stage")?.addEventListener("scroll", markActive);
  window.addEventListener("keydown", markActive);

  document.getElementById("reader-flow")?.addEventListener("click", (e) => {
    if (window.getSelection()?.toString()) return;
    if (e.target.closest("a[data-aether-footnote], a[data-aether-chapter]")) return;
    const img = e.target.closest("img");
    if (!img) return;
    if (Math.max(img.naturalWidth || 0, img.naturalHeight || 0) >= 120) {
      e.preventDefault();
      e.stopPropagation();
      openImageLightbox(img.currentSrc || img.src, img.alt || "插畫檢視");
    }
  });

  document.getElementById("split-pane-body")?.addEventListener("click", (e) => {
    if (window.getSelection()?.toString()) return;
    if (e.target.closest("a[data-aether-footnote], a[data-aether-chapter]")) return;
    const img = e.target.closest("img");
    if (!img) return;
    if (Math.max(img.naturalWidth || 0, img.naturalHeight || 0) >= 120) {
      e.preventDefault();
      e.stopPropagation();
      openImageLightbox(img.currentSrc || img.src, img.alt || "插畫檢視");
    }
  });

  const lbStage = document.getElementById("lightbox-stage");
  const lbImg = document.getElementById("lightbox-img");
  let lbPanActive = false;
  let lbPanMoved = false;
  let lbStartX = 0;
  let lbStartY = 0;
  let lbScrollL = 0;
  let lbScrollT = 0;

  document.getElementById("btn-lightbox-close")?.addEventListener("click", closeImageLightbox);
  document.getElementById("lightbox-zoom-out")?.addEventListener("click", () => {
    _lightboxZoom = Math.max(0.5, +(_lightboxZoom - 0.25).toFixed(2));
    syncLightboxZoom();
  });
  document.getElementById("lightbox-zoom-in")?.addEventListener("click", () => {
    _lightboxZoom = Math.min(4.0, +(_lightboxZoom + 0.25).toFixed(2));
    syncLightboxZoom();
  });
  document.getElementById("lightbox-zoom-reset")?.addEventListener("click", () => {
    _lightboxZoom = 1.0;
    syncLightboxZoom();
  });
  lbImg?.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    _lightboxZoom = Math.abs(_lightboxZoom - 1.0) < 0.05 ? 2.0 : 1.0;
    syncLightboxZoom();
  });
  lbStage?.addEventListener(
    "wheel",
    (e) => {
      if (document.getElementById("image-lightbox")?.classList.contains("hidden")) return;
      if (e.ctrlKey || Math.abs(e.deltaY) >= 4) {
        e.preventDefault();
        const step = e.deltaY < 0 ? 0.15 : -0.15;
        _lightboxZoom = Math.max(0.5, Math.min(4.0, +(_lightboxZoom + step).toFixed(2)));
        syncLightboxZoom();
      }
    },
    { passive: false }
  );
  lbStage?.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || _lightboxZoom <= 1.01) return;
    if (lbStage.scrollWidth <= lbStage.clientWidth + 2 && lbStage.scrollHeight <= lbStage.clientHeight + 2) return;
    lbPanActive = true;
    lbPanMoved = false;
    lbStartX = e.clientX;
    lbStartY = e.clientY;
    lbScrollL = lbStage.scrollLeft;
    lbScrollT = lbStage.scrollTop;
  });
  window.addEventListener("pointermove", (e) => {
    if (!lbPanActive || !lbStage) return;
    const dx = e.clientX - lbStartX;
    const dy = e.clientY - lbStartY;
    if (!lbPanMoved && Math.hypot(dx, dy) > 4) {
      lbPanMoved = true;
      lbStage.classList.add("is-dragging");
    }
    if (lbPanMoved) {
      lbStage.scrollLeft = lbScrollL - dx;
      lbStage.scrollTop = lbScrollT - dy;
    }
  });
  const endLbPan = () => {
    if (!lbPanActive) return;
    lbPanActive = false;
    lbStage?.classList.remove("is-dragging");
    if (lbPanMoved) {
      setTimeout(() => {
        lbPanMoved = false;
      }, 200);
    }
  };
  window.addEventListener("pointerup", endLbPan);
  window.addEventListener("pointercancel", endLbPan);
  lbStage?.addEventListener("click", (e) => {
    if (lbPanMoved) return;
    if (e.target === lbStage) closeImageLightbox();
  });

  // Reflow cleanly on window resize while preserving reading position
  let resizeTimer = null;
  window.addEventListener("resize", () => {
    syncLightboxZoom();
    if (!_resizeAnchor && state.view === "reader" && state.activeBook && !["pdf", "cbz"].includes(state.activeBook.format)) {
      _resizeAnchor = captureReadingAnchor();
    }
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const anchor = _resizeAnchor;
      _resizeAnchor = null;
      syncLightboxZoom();
      if (window.innerWidth <= 900 && !document.getElementById("scroll-outline-rail")?.classList.contains("is-narrow-overlay")) {
        state.outlineCollapsed = true;
      }
      if (state.view === "reader" && state.activeBook && !["pdf", "cbz"].includes(state.activeBook.format)) {
        layoutAndPaginate({ anchor, animate: false });
        updateScrollOutlineVisibility();
      }
    }, 120);
  });
}
