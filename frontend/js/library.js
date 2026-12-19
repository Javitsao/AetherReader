/**
 * Spatial Bookshelf — Grid / Spine / List views, Drag & Drop import, Collections, Watch Folders, Metadata Editor.
 */

import { IS_NATIVE, api, authHeaders, escapeHtml, nativeCall, showConfirmDialog, showInputDialog, showToast } from "./api.js";
import { applyAuraFromPalette, extractAuraFromImageUrl } from "./aura.js";
import { state } from "./state.js";

let _openBookFn = async () => {};
let _editingBookId = null;
let _activeImportJobId = null;
let _uploadCancelRequested = false;

const SHELF_CHUNK_SIZE = 72;
const SPINE_GROUPS_CHUNK = 10;
const SPINE_PER_SHELF_INIT = 48;
let _shelfFilteredBooks = [];
let _shelfRenderedCount = 0;
let _spineShelfGroups = [];
let _spineGroupsRendered = 0;
const _expandedSpineShelves = new Set();
let _shelfObserver = null;
let _lastHoverBookId = null;
let _folderTree = { root: null, nodes: new Map() };
const _titleCollator = new Intl.Collator("zh-Hant", { numeric: true, sensitivity: "base" });

export function registerOpenBookHandler(fn) {
  _openBookFn = fn;
}

export async function refreshLibrary() {
  const [booksRes, colRes, wfRes] = await Promise.all([
    api(`/api/books?sort=${encodeURIComponent(state.filters.sort)}`),
    api("/api/collections"),
    api("/api/watch-folders"),
  ]);
  state.books = booksRes.books || [];
  state.collections = colRes.collections || [];
  state.watchFolders = wfRes.folders || [];
  buildFolderTree(state.books);
  renderSidebarCounts();
  renderFolderTree();
  renderCollections();
  renderWatchCount();
  renderShelf();
}

function buildFolderTree(books) {
  const root = {
    key: "",
    name: "全部資料夾",
    parentKey: null,
    children: new Map(),
    directBooks: [],
    allBooks: [],
    previewBookIds: [],
  };
  const nodes = new Map([["", root]]);

  const extByRoot = new Map();
  for (const b of books || []) {
    const norm = (b.file_path || "").replace(/\\/g, "/");
    if (!norm || norm.includes("/data/books/")) {
      b._folderKey = "__internal__";
    } else {
      const idx = norm.lastIndexOf("/");
      const dirParts = (idx > 0 ? norm.slice(0, idx) : "").split("/").filter(Boolean);
      const rootGroup =
        (dirParts[0] === "Volumes" || dirParts[0] === "Users") && dirParts.length >= 2
          ? `${dirParts[0]}/${dirParts[1]}`
          : (dirParts[0] || "__root__");
      if (!extByRoot.has(rootGroup)) extByRoot.set(rootGroup, []);
      extByRoot.get(rootGroup).push({ book: b, dirParts });
    }
  }

  for (const entries of extByRoot.values()) {
    let commonPrefix = entries[0].dirParts.slice();
    for (let i = 1; i < entries.length; i++) {
      const parts = entries[i].dirParts;
      let j = 0;
      while (j < commonPrefix.length && j < parts.length && commonPrefix[j] === parts[j]) j++;
      commonPrefix.length = j;
    }
    // Keep at least the leaf folder name when all books in this root sit in one directory
    if (entries.every((e) => e.dirParts.length === commonPrefix.length) && commonPrefix.length > 0) {
      commonPrefix.pop();
    }
    for (const { book, dirParts } of entries) {
      const rel = dirParts.slice(commonPrefix.length);
      book._folderKey = rel.join("/");
    }
  }

  const ensureNode = (key, name, parentKey) => {
    let node = nodes.get(key);
    if (!node) {
      node = {
        key,
        name,
        parentKey,
        children: new Map(),
        directBooks: [],
        allBooks: [],
        previewBookIds: [],
      };
      nodes.set(key, node);
      const parent = nodes.get(parentKey) || root;
      parent.children.set(name, node);
    }
    return node;
  };

  for (const b of books || []) {
    const fk = b._folderKey || "";
    if (!fk) {
      root.directBooks.push(b);
    } else if (fk === "__internal__") {
      const node = ensureNode("__internal__", "匯入與內建檔案", "");
      node.directBooks.push(b);
    } else {
      const parts = fk.split("/");
      let curKey = "";
      for (const seg of parts) {
        const nextKey = curKey ? `${curKey}/${seg}` : seg;
        ensureNode(nextKey, seg, curKey);
        curKey = nextKey;
      }
      nodes.get(curKey).directBooks.push(b);
    }
  }

  const finalize = (node) => {
    const all = [...node.directBooks];
    const sortedChildren = Array.from(node.children.values()).sort((a, b) =>
      _titleCollator.compare(a.name, b.name)
    );
    node.children = new Map(sortedChildren.map((ch) => [ch.name, ch]));
    for (const child of node.children.values()) {
      finalize(child);
      all.push(...child.allBooks);
    }
    node.allBooks = all;
    if (all.length === 1) {
      node.previewBookIds = [all[0].id];
    } else if (all.length === 2) {
      node.previewBookIds = [all[0].id, all[1].id];
    } else if (all.length >= 3) {
      node.previewBookIds = [all[0].id, all[Math.floor(all.length / 2)].id, all[all.length - 1].id];
    }
  };
  finalize(root);

  if (state.filters.folderPath && !nodes.has(state.filters.folderPath)) {
    state.filters.folderPath = "";
  }
  _folderTree = { root, nodes };
}

function expandFolderAncestors(folderKey) {
  if (!folderKey) return;
  const parts = folderKey.split("/");
  let cur = "";
  for (let i = 0; i < parts.length - 1; i++) {
    cur = cur ? `${cur}/${parts[i]}` : parts[i];
    state.expandedFolders.add(cur);
  }
}

function renderFolderTree() {
  const container = document.getElementById("folders-tree-list");
  const clearBtn = document.getElementById("btn-clear-folder");
  const section = document.getElementById("folders-sidebar-section");
  if (!container) return;

  const root = _folderTree.root;
  if (!root || root.children.size === 0) {
    section?.classList.add("hidden");
    return;
  }
  section?.classList.remove("hidden");
  clearBtn?.classList.toggle("hidden", !state.filters.folderPath);

  expandFolderAncestors(state.filters.folderPath);

  const lines = [];
  const walk = (node, depth) => {
    for (const child of node.children.values()) {
      const hasChildren = child.children.size > 0;
      const expanded = state.expandedFolders.has(child.key);
      const isActive = state.filters.folderPath === child.key;
      const pad = depth * 12;
      lines.push(`
        <div class="folder-tree-row" style="padding-left:${pad}px;">
          <button type="button" class="folder-chevron ${hasChildren ? "" : "is-leaf"}" data-toggle-folder="${escapeHtml(child.key)}" title="${expanded ? "收合" : "展開"}">
            ${expanded ? "▾" : "▸"}
          </button>
          <button type="button" class="folder-name-btn ${isActive ? "is-active" : ""}" data-select-folder="${escapeHtml(child.key)}" title="${escapeHtml(child.name)}">
            <span class="folder-name-label">${escapeHtml(child.name)}</span>
            <span class="nav-badge">${child.allBooks.length}</span>
          </button>
        </div>
      `);
      if (hasChildren && expanded) {
        walk(child, depth + 1);
      }
    }
  };
  walk(root, 0);
  container.innerHTML = lines.join("");
}

function renderSidebarCounts() {
  const all = state.books.length;
  const reading = state.books.filter((b) => b.status === "reading").length;
  const unread = state.books.filter((b) => b.status === "unread").length;
  const finished = state.books.filter((b) => b.status === "finished").length;
  const setTxt = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(v);
  };
  setTxt("count-all", all);
  setTxt("count-reading", reading);
  setTxt("count-unread", unread);
  setTxt("count-finished", finished);
}

function renderCollections() {
  const list = document.getElementById("collections-list");
  if (!list) return;
  if (!state.collections.length) {
    list.innerHTML = `<div style="padding:6px 10px;font-size:12px;color:var(--text-muted);">尚未建立分類</div>`;
    return;
  }
  list.innerHTML = state.collections
    .map((c) => {
      const active = state.filters.collectionId === c.id ? "is-active" : "";
      return `
        <div class="nav-row">
          <button class="nav-item ${active}" data-collection="${escapeHtml(c.id)}">
            <span class="nav-item-left">
              <span style="width:8px;height:8px;border-radius:50%;background:${escapeHtml(c.color || "#64D2FF")};flex-shrink:0;"></span>
              <span>${escapeHtml(c.name)}</span>
            </span>
            <span class="nav-badge">${c.book_count || 0}</span>
          </button>
          <div class="col-row-actions">
            <button type="button" class="col-action-btn" data-rename-collection="${escapeHtml(c.id)}" title="重新命名書架">✎</button>
            <button type="button" class="col-action-btn danger" data-del-collection="${escapeHtml(c.id)}" title="刪除書架">✕</button>
          </div>
        </div>
      `;
    })
    .join("");

  list.querySelectorAll("[data-collection]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cid = btn.getAttribute("data-collection");
      state.filters.collectionId = state.filters.collectionId === cid ? "all" : cid;
      state.filters.folderPath = "";
      document.querySelectorAll("#status-nav-list .nav-item").forEach((b) => b.classList.remove("is-active"));
      if (state.filters.collectionId === "all") {
        document.querySelector('#status-nav-list [data-status="all"]')?.classList.add("is-active");
      }
      renderCollections();
      renderFolderTree();
      renderShelf();
    });
  });

  list.querySelectorAll("[data-rename-collection]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const cid = btn.getAttribute("data-rename-collection");
      const col = state.collections.find((x) => x.id === cid);
      const nextName = await showInputDialog({
        title: "重新命名書架",
        defaultValue: col?.name || "",
        placeholder: "輸入書架名稱…",
        confirmLabel: "儲存名稱",
      });
      if (!nextName || !nextName.trim() || nextName.trim() === col?.name) return;
      await api(`/api/collections/${cid}`, { method: "PATCH", body: { name: nextName.trim() } });
      await refreshLibrary();
      showToast(`已更名為「${nextName.trim()}」`);
    });
  });

  list.querySelectorAll("[data-del-collection]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const cid = btn.getAttribute("data-del-collection");
      const col = state.collections.find((x) => x.id === cid);
      const ok = await showConfirmDialog({
        title: "刪除自訂書架？",
        message: `確定要刪除「${col?.name || ""}」嗎？（僅移除分類標籤，書架內的書籍不會被刪除）`,
        confirmLabel: "確認刪除",
        doubleStep: false,
      });
      if (!ok) return;
      await api(`/api/collections/${cid}`, { method: "DELETE" });
      if (state.filters.collectionId === cid) state.filters.collectionId = "all";
      await refreshLibrary();
      showToast("已刪除書架分類");
    });
  });
}

function renderWatchCount() {
  const el = document.getElementById("watch-count");
  if (el) el.textContent = String(state.watchFolders.length);
}

function formatMatchesBook(b, fmt) {
  if (!fmt || fmt === "all") return true;
  if (fmt === "mobi") return ["mobi", "azw3", "prc"].includes(b.format);
  if (fmt === "docx") return ["docx", "html", "fb2"].includes(b.format);
  return b.format === fmt;
}

function sortBooksClientSide(list) {
  if (state.filters.sort === "title") {
    return [...list].sort((a, b) => _titleCollator.compare(a.title || "", b.title || ""));
  }
  if (state.filters.sort === "author") {
    return [...list].sort((a, b) => {
      const aa = (a.author || "").trim();
      const ba = (b.author || "").trim();
      if (!aa && ba) return 1;
      if (aa && !ba) return -1;
      const cmp = _titleCollator.compare(aa, ba);
      return cmp !== 0 ? cmp : _titleCollator.compare(a.title || "", b.title || "");
    });
  }
  return list;
}

function sortFolderNodes(nodes, fmt) {
  const sortMode = state.filters.sort;
  const score = (node) => {
    const books = node.allBooks.filter((b) => formatMatchesBook(b, fmt));
    if (sortMode === "recent") {
      let best = "";
      for (const b of books) {
        const ts = b.last_opened_at || b.added_at || "";
        if (ts > best) best = ts;
      }
      return best;
    }
    if (sortMode === "added") {
      let best = "";
      for (const b of books) {
        const ts = b.added_at || "";
        if (ts > best) best = ts;
      }
      return best;
    }
    if (sortMode === "progress") {
      let best = 0;
      for (const b of books) best = Math.max(best, Number(b.progress_percent || 0));
      return best;
    }
    if (sortMode === "author") {
      let first = "";
      for (const b of books) {
        const au = (b.author || "").trim();
        if (au && (!first || _titleCollator.compare(au, first) < 0)) first = au;
      }
      return first;
    }
    return node.name;
  };

  return [...nodes].sort((a, b) => {
    if (sortMode === "recent" || sortMode === "added") {
      const sa = score(a);
      const sb = score(b);
      if (sa !== sb) return sa > sb ? -1 : 1;
    } else if (sortMode === "progress") {
      const sa = score(a);
      const sb = score(b);
      if (sa !== sb) return sb - sa;
    } else if (sortMode === "author") {
      const aa = score(a);
      const ab = score(b);
      if (!aa && ab) return 1;
      if (aa && !ab) return -1;
      const cmp = _titleCollator.compare(aa, ab);
      if (cmp !== 0) return cmp;
    }
    return _titleCollator.compare(a.name, b.name);
  });
}

function getFilteredBooks() {
  const q = state.filters.q.trim().toLowerCase();
  const fmt = state.filters.format;
  const status = state.filters.status;
  const cid = state.filters.collectionId;
  const fp = state.filters.folderPath;

  const filtered = state.books.filter((b) => {
    if (status !== "all" && b.status !== status) return false;
    if (cid !== "all" && b.collection_id !== cid) return false;
    if (fp) {
      const bk = b._folderKey || "";
      if (bk !== fp && !bk.startsWith(`${fp}/`)) return false;
    }
    if (!formatMatchesBook(b, fmt)) return false;
    if (q) {
      const hay = `${b.title} ${b.author} ${(b.tags || []).join(" ")} ${b.format} ${b._folderKey || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return sortBooksClientSide(filtered);
}

function renderShelfItemHtml(b, mode, index = 999) {
  if (mode === "grid" || mode === "folders") return renderGridCard(b, index);
  if (mode === "spine") return renderSpineItem(b);
  return renderListRow(b, index);
}

function renderBreadcrumbHtml(node, count) {
  if (!node || (!node.key && !state.filters.folderPath)) return "";
  const crumbs = [{ key: "", name: "全部資料夾" }];
  if (node.key === "__internal__") {
    crumbs.push({ key: "__internal__", name: node.name });
  } else if (node.key) {
    const parts = node.key.split("/");
    let cur = "";
    for (const seg of parts) {
      cur = cur ? `${cur}/${seg}` : seg;
      crumbs.push({ key: cur, name: seg });
    }
  }
  const backBtn =
    node.parentKey !== null
      ? `<button type="button" class="chip" data-open-folder="${escapeHtml(node.parentKey)}" style="height:24px;font-size:11.5px;">← 上一層</button>`
      : "";
  const trail = crumbs
    .map((c, idx) => {
      const isLast = idx === crumbs.length - 1;
      const sep = idx > 0 ? `<span class="crumb-sep">›</span>` : "";
      return `${sep}<button type="button" class="crumb-btn ${isLast ? "is-current" : ""}" data-open-folder="${escapeHtml(c.key)}">${escapeHtml(c.name)}</button>`;
    })
    .join("");
  return `
    <div class="folder-breadcrumb">
      ${backBtn}
      <div style="display:flex;align-items:center;flex-wrap:wrap;gap:2px;flex:1;min-width:0;">${trail}</div>
      <span style="font-family:var(--font-mono);font-size:11.5px;color:var(--text-muted);">共 ${count} 本</span>
      <button type="button" class="chip" data-open-folder="" style="height:24px;font-size:11px;">顯示全部</button>
    </div>
  `;
}

function renderFolderCardHtml(node, fmt) {
  const matching = node.allBooks.filter((b) => formatMatchesBook(b, fmt));
  const thumbs = [];
  for (const id of node.previewBookIds) {
    const matchBook = matching.find((b) => b.id === id);
    if (matchBook) thumbs.push(matchBook.id);
  }
  if (thumbs.length === 0) {
    for (const b of matching.slice(0, 3)) thumbs.push(b.id);
  }
  while (thumbs.length < 3 && matching.length > thumbs.length) {
    const next = matching[thumbs.length];
    if (next && !thumbs.includes(next.id)) thumbs.push(next.id);
    else break;
  }
  const collageImgs =
    thumbs.length === 1
      ? `<img class="folder-collage-img pos-1" src="/api/books/${escapeHtml(thumbs[0])}/cover" alt="" decoding="async">`
      : thumbs.length === 2
      ? `
        <img class="folder-collage-img pos-0" src="/api/books/${escapeHtml(thumbs[0])}/cover" alt="" decoding="async">
        <img class="folder-collage-img pos-1" src="/api/books/${escapeHtml(thumbs[1])}/cover" alt="" decoding="async">
      `
      : `
        <img class="folder-collage-img pos-0" src="/api/books/${escapeHtml(thumbs[0])}/cover" alt="" decoding="async">
        <img class="folder-collage-img pos-1" src="/api/books/${escapeHtml(thumbs[1])}/cover" alt="" decoding="async">
        <img class="folder-collage-img pos-2" src="/api/books/${escapeHtml(thumbs[2])}/cover" alt="" decoding="async">
      `;
  const subCount = node.children.size;
  const subLabel = subCount > 0 ? `${matching.length} 本 · ${subCount} 個子資料夾` : `${matching.length} 本書籍`;
  return `
    <article class="folder-card" data-open-folder="${escapeHtml(node.key)}">
      <div class="folder-collage">
        ${collageImgs}
        <span class="folder-count-badge">${matching.length} 本</span>
      </div>
      <div class="folder-card-title" title="${escapeHtml(node.name)}">${escapeHtml(node.name)}</div>
      <div class="folder-card-sub">${subLabel}</div>
    </article>
  `;
}

function buildSpineShelfGroups(books) {
  const fp = state.filters.folderPath || "";
  const map = new Map();
  for (const b of books || []) {
    const fk = b._folderKey || "";
    let grp = map.get(fk);
    if (!grp) {
      let parent = "";
      let leaf = "未分類資料夾";
      let sortKey = `\ufffe__root__`;
      if (fk === "__internal__") {
        leaf = "匯入與內建檔案";
        sortKey = `\uffff__internal__`;
      } else if (fk) {
        let disp = fk;
        if (fp && disp.startsWith(`${fp}/`)) {
          disp = disp.slice(fp.length + 1);
        } else if (fp && disp === fp) {
          const lastSlash = fk.lastIndexOf("/");
          disp = lastSlash >= 0 ? fk.slice(lastSlash + 1) : fk;
        }
        const parts = disp.split("/").filter(Boolean);
        leaf = parts.pop() || fk;
        parent = parts.join(" / ");
        sortKey = fk;
      }
      grp = { key: fk || "__root__", folderKey: fk, parent, leaf, sortKey, books: [] };
      map.set(fk, grp);
    }
    grp.books.push(b);
  }

  const keepIncomingOrder = ["author", "progress", "added"].includes(state.filters.sort);
  const groups = Array.from(map.values());
  groups.sort((a, b) => _titleCollator.compare(a.sortKey, b.sortKey));
  if (!keepIncomingOrder) {
    for (const g of groups) {
      g.books.sort((a, b) => _titleCollator.compare(a.title || "", b.title || ""));
    }
  }
  return groups;
}

function renderSpineGroupHtml(grp, singleShelf) {
  const isWrapped = singleShelf || _expandedSpineShelves.has(grp.key);
  const initItems = grp.books.slice(0, SPINE_PER_SHELF_INIT).map(renderSpineItem).join("");
  const remain = grp.books.length - SPINE_PER_SHELF_INIT;
  const moreHtml =
    remain > 0
      ? `<button type="button" class="spine-load-more" data-spine-more="${escapeHtml(grp.key)}" data-loaded="${SPINE_PER_SHELF_INIT}">載入其餘 ${remain} 本 ›</button>`
      : "";
  const wrapToggleHtml =
    !singleShelf && grp.books.length > 16
      ? `<button type="button" class="chip spine-wrap-toggle" data-toggle-spine-wrap="${escapeHtml(grp.key)}">${isWrapped ? "收合單列" : "展開多列"}</button>`
      : "";
  const folderAttr = grp.folderKey ? `data-open-folder="${escapeHtml(grp.folderKey)}"` : "";
  const parentHtml = grp.parent ? `<span class="spine-shelf-parent">${escapeHtml(grp.parent)} /</span>` : "";

  return `
    <section class="spine-shelf-section" data-spine-section="${escapeHtml(grp.key)}">
      <div class="spine-shelf-header">
        <button type="button" class="spine-shelf-title-btn" ${folderAttr} title="開啟資料夾：${escapeHtml(grp.leaf)}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="color:var(--accent);flex-shrink:0;">
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
          </svg>
          ${parentHtml}
          <span class="spine-shelf-name">${escapeHtml(grp.leaf)}</span>
          <span class="spine-shelf-count">${grp.books.length} 本</span>
        </button>
        ${wrapToggleHtml}
      </div>
      <div class="spine-shelf-plank ${isWrapped ? "is-wrapped" : ""}" data-spine-plank="${escapeHtml(grp.key)}">
        ${initItems}${moreHtml}
      </div>
    </section>
  `;
}

function appendNextShelfChunk() {
  const host = document.getElementById("shelf-items-host");
  const sentinel = document.getElementById("shelf-sentinel");
  if (!host) return;

  if (state.filters.shelfView === "spine" && _spineShelfGroups.length > 0) {
    if (_spineGroupsRendered >= _spineShelfGroups.length) {
      sentinel?.classList.add("hidden");
      return;
    }
    const singleShelf = _spineShelfGroups.length === 1;
    const end = Math.min(_spineShelfGroups.length, _spineGroupsRendered + SPINE_GROUPS_CHUNK);
    const chunkHtml = _spineShelfGroups
      .slice(_spineGroupsRendered, end)
      .map((grp) => renderSpineGroupHtml(grp, singleShelf))
      .join("");
    host.insertAdjacentHTML("beforeend", chunkHtml);
    _spineGroupsRendered = end;
    if (_spineGroupsRendered >= _spineShelfGroups.length) {
      sentinel?.classList.add("hidden");
    } else {
      sentinel?.classList.remove("hidden");
    }
    return;
  }

  if (_shelfRenderedCount >= _shelfFilteredBooks.length) {
    sentinel?.classList.add("hidden");
    return;
  }
  const mode = state.filters.shelfView;
  const end = Math.min(_shelfFilteredBooks.length, _shelfRenderedCount + SHELF_CHUNK_SIZE);
  const chunkHtml = _shelfFilteredBooks
    .slice(_shelfRenderedCount, end)
    .map((b, i) => renderShelfItemHtml(b, mode, _shelfRenderedCount + i))
    .join("");
  host.insertAdjacentHTML("beforeend", chunkHtml);
  _shelfRenderedCount = end;
  if (_shelfRenderedCount >= _shelfFilteredBooks.length) {
    sentinel?.classList.add("hidden");
  } else {
    sentinel?.classList.remove("hidden");
  }
}

export function renderShelf() {
  const container = document.getElementById("shelf-container");
  if (!container) return;

  if (_shelfObserver) {
    _shelfObserver.disconnect();
    _shelfObserver = null;
  }

  const fp = state.filters.folderPath;
  const curNode = _folderTree.nodes.get(fp) || _folderTree.root;
  const canFolderView =
    state.filters.shelfView === "folders" &&
    !state.filters.q.trim() &&
    state.filters.status === "all" &&
    state.filters.collectionId === "all" &&
    _folderTree.root &&
    _folderTree.root.children.size > 0;

  if (canFolderView && curNode) {
    const fmt = state.filters.format;
    const childFolders = sortFolderNodes(
      Array.from(curNode.children.values()).filter((ch) =>
        ch.allBooks.some((b) => formatMatchesBook(b, fmt))
      ),
      fmt
    );
    const directBooks = sortBooksClientSide(curNode.directBooks.filter((b) => formatMatchesBook(b, fmt)));
    const totalInNode = curNode.allBooks.filter((b) => formatMatchesBook(b, fmt)).length;
    const breadcrumbHtml = renderBreadcrumbHtml(curNode, totalInNode);

    if (!childFolders.length && !directBooks.length) {
      container.innerHTML = `${breadcrumbHtml}
        <div class="empty-shelf">
          <div style="font-size:18px;font-weight:600;color:var(--text-primary);margin-bottom:8px;">此資料夾下沒有符合篩選條件的書籍</div>
          <div style="font-size:13.5px;margin-bottom:16px;">嘗試切換上方格式篩選或返回上一層資料夾</div>
          <button type="button" class="pill-btn primary" id="btn-reset-filters">重設篩選條件</button>
        </div>
      `;
      return;
    }

    const foldersSectionHtml = childFolders.length
      ? `
        ${directBooks.length ? `<div class="folder-section-heading">子資料夾 (${childFolders.length})</div>` : ""}
        <div class="folder-grid">${childFolders.map((ch) => renderFolderCardHtml(ch, fmt)).join("")}</div>
      `
      : "";
    const booksHeaderHtml =
      directBooks.length && childFolders.length
        ? `<div class="folder-section-heading">此資料夾中的書籍 (${directBooks.length})</div>`
        : "";

    _shelfFilteredBooks = directBooks;
    _shelfRenderedCount = 0;
    _spineShelfGroups = [];
    _spineGroupsRendered = 0;

    container.innerHTML = `
      ${breadcrumbHtml}
      ${foldersSectionHtml}
      ${booksHeaderHtml}
      <div class="book-grid" id="shelf-items-host"></div>
      <div id="shelf-sentinel" style="height:24px;"></div>
    `;

    appendNextShelfChunk();
    setupShelfObserver();
    return;
  }

  const books = getFilteredBooks();
  _shelfFilteredBooks = books;
  _shelfRenderedCount = 0;
  const searchQuery = state.filters.q.trim();
  const hasFilters =
    Boolean(searchQuery) ||
    state.filters.format !== "all" ||
    state.filters.status !== "all" ||
    state.filters.collectionId !== "all" ||
    Boolean(fp);

  let headerBannerHtml = fp && curNode ? renderBreadcrumbHtml(curNode, books.length) : "";
  if (searchQuery) {
    headerBannerHtml += `
      <div class="folder-breadcrumb" style="margin-bottom:14px;">
        <span style="color:var(--text-secondary);">搜尋「<strong style="color:var(--text-primary);">${escapeHtml(searchQuery)}</strong>」· 找到 ${books.length} 本書籍</span>
        <button type="button" class="chip" id="btn-clear-search" style="height:24px;font-size:11px;margin-left:auto;">清除搜尋</button>
      </div>
    `;
  }

  if (!books.length) {
    container.innerHTML = `${headerBannerHtml}
      <div class="empty-shelf">
        <div style="font-size:18px;font-weight:600;color:var(--text-primary);margin-bottom:8px;">${
          hasFilters ? "找不到符合條件的書籍" : "書架上還沒有書籍"
        }</div>
        <div style="font-size:13.5px;margin-bottom:16px;">${
          hasFilters
            ? "可清除搜尋或重設目前格式與資料夾篩選條件。"
            : "直接將 EPUB、PDF、TXT、Markdown、CBZ、MOBI 或 DOCX 拖曳至此視窗即可匯入"
        }</div>
        ${
          hasFilters
            ? `<button type="button" class="pill-btn primary" id="btn-reset-filters">重設篩選條件</button>`
            : ""
        }
      </div>
    `;
    return;
  }

  const mode = state.filters.shelfView;
  if (mode === "spine") {
    _spineShelfGroups = buildSpineShelfGroups(books);
    _spineGroupsRendered = 0;
    _shelfFilteredBooks = [];
    _shelfRenderedCount = 0;
    container.innerHTML = `${headerBannerHtml}<div class="spine-bookcase" id="shelf-items-host"></div><div id="shelf-sentinel" style="height:24px;"></div>`;
    appendNextShelfChunk();
    setupShelfObserver();
    return;
  }

  _spineShelfGroups = [];
  _spineGroupsRendered = 0;
  const cls = mode === "list" ? "book-list" : "book-grid";
  container.innerHTML = `${headerBannerHtml}<div class="${cls}" id="shelf-items-host"></div><div id="shelf-sentinel" style="height:24px;"></div>`;

  appendNextShelfChunk();
  setupShelfObserver();
}

function setupShelfObserver() {
  const sentinel = document.getElementById("shelf-sentinel");
  const scrollRoot = document.querySelector(".shelf-scroll");
  const hasMore =
    state.filters.shelfView === "spine" && _spineShelfGroups.length > 0
      ? _spineGroupsRendered < _spineShelfGroups.length
      : _shelfRenderedCount < _shelfFilteredBooks.length;
  if (sentinel && hasMore) {
    _shelfObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((ent) => ent.isIntersecting)) {
          appendNextShelfChunk();
        }
      },
      { root: scrollRoot || null, rootMargin: "600px" }
    );
    _shelfObserver.observe(sentinel);
  }
}

function renderGridCard(b, index = 999) {
  const pct = Math.round(b.progress_percent || 0);
  const aura = b.cover_palette?.primary || "#64d2ff";
  const loadAttr = index < 24 ? `loading="eager"` : `loading="lazy"`;
  return `
    <article class="book-card" data-open-book="${escapeHtml(b.id)}" style="--card-aura:${escapeHtml(aura)};">
      <div class="book-cover-stage">
        <img src="/api/books/${escapeHtml(b.id)}/cover" alt="${escapeHtml(b.title)}" ${loadAttr} decoding="async">
        <span class="book-format-pill">${escapeHtml(b.format.toUpperCase())}</span>
        <div class="book-card-actions">
          <button class="mini-action-btn" data-edit-book="${escapeHtml(b.id)}" title="編輯資訊與封面">✎</button>
        </div>
        ${pct > 0 ? `<div class="book-progress-track"><div class="book-progress-fill" style="width:${pct}%;"></div></div>` : ""}
      </div>
      <div class="book-meta-title">${escapeHtml(b.title)}</div>
      <div class="book-meta-sub">
        <span class="book-meta-author">${escapeHtml(b.author || "未知作者")}</span>
        <span style="font-family:var(--font-mono);font-size:11px;">${pct > 0 ? `${pct}%` : "新書"}</span>
      </div>
    </article>
  `;
}

function renderSpineItem(b) {
  const c1 = b.cover_palette?.primary || "#38bdf8";
  const c2 = b.cover_palette?.secondary || "#818cf8";
  const width = Math.max(38, Math.min(64, 38 + Math.round((b.word_count || 1000) / 15000)));
  const pct = Math.round(b.progress_percent || 0);
  const readingCls = pct > 0 && pct < 99 ? " is-reading" : "";
  const fullTip = `${b.title}${b.author ? ` — ${b.author}` : ""} (${pct}%)`;
  return `
    <div class="spine-item${readingCls}" data-open-book="${escapeHtml(b.id)}" title="${escapeHtml(fullTip)}"
      style="width:${width}px;background:linear-gradient(165deg, color-mix(in srgb, ${escapeHtml(c1)} 28%, #101624), color-mix(in srgb, ${escapeHtml(c2)} 22%, #0b0f1a));">
      <button type="button" class="mini-action-btn spine-edit-btn" data-edit-book="${escapeHtml(b.id)}" title="編輯資訊與封面">✎</button>
      <span class="spine-fmt">${escapeHtml(b.format.toUpperCase())}</span>
      <span class="spine-title" title="${escapeHtml(fullTip)}">${escapeHtml(b.title)}</span>
      <span class="spine-pct">${pct}%</span>
    </div>
  `;
}

function renderListRow(b, index = 999) {
  const pct = Math.round(b.progress_percent || 0);
  const wordsLabel = b.format === "pdf" || b.format === "cbz" ? `${b.chapter_count} 頁` : `${(b.word_count || 0).toLocaleString()} 字`;
  const loadAttr = index < 24 ? `loading="eager"` : `loading="lazy"`;
  return `
    <div class="book-list-row" data-open-book="${escapeHtml(b.id)}">
      <img class="book-list-thumb" src="/api/books/${escapeHtml(b.id)}/cover" alt="" ${loadAttr} decoding="async">
      <div style="min-width:0;">
        <div style="font-weight:600;font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(b.title)}</div>
        <div style="font-size:12px;color:var(--text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(b.author || "未知作者")}</div>
      </div>
      <span style="font-size:12px;color:var(--text-secondary);">${wordsLabel}</span>
      <span style="font-family:var(--font-mono);font-size:11.5px;color:var(--accent);">${escapeHtml(b.format.toUpperCase())}</span>
      <span style="font-family:var(--font-mono);font-size:12px;">${pct}%</span>
      <button class="chip" data-edit-book="${escapeHtml(b.id)}">編輯</button>
    </div>
  `;
}

function updateImportHud({
  title,
  statusKind = "running", // running | done | warn | cancelled
  phase = "importing",
  total = 0,
  processed = 0,
  importedCount = 0,
  skippedCount = 0,
  errorCount = 0,
  currentFile = "",
  errors = [],
  cancellable = false,
}) {
  const hud = document.getElementById("import-progress-hud");
  if (!hud) return;
  hud.classList.remove("hidden");

  const dot = document.getElementById("import-hud-icon");
  if (dot) {
    dot.className = "import-dot";
    dot.classList.add(
      statusKind === "done"
        ? "is-done"
        : statusKind === "warn"
        ? "is-warn"
        : statusKind === "cancelled"
        ? "is-cancelled"
        : "is-running"
    );
  }
  const titleEl = document.getElementById("import-hud-title");
  if (titleEl) titleEl.textContent = title;

  const cancelBtn = document.getElementById("import-hud-cancel");
  if (cancelBtn) {
    cancelBtn.classList.toggle("hidden", !cancellable);
    cancelBtn.disabled = false;
  }

  const bar = document.getElementById("import-bar-fill");
  const counter = document.getElementById("import-progress-counter");
  const isScan = statusKind === "running" && phase === "scanning";
  if (bar) {
    bar.classList.toggle("is-indeterminate", isScan);
    if (!isScan) {
      const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 100;
      bar.style.width = `${pct}%`;
    }
  }
  if (counter) {
    if (isScan) {
      counter.textContent = "掃描中…";
    } else {
      const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 100;
      counter.textContent = `${processed} / ${total} · ${pct}%`;
    }
  }

  const curEl = document.getElementById("import-current-file");
  if (curEl) curEl.textContent = currentFile;

  const okEl = document.getElementById("import-stat-ok");
  const skipEl = document.getElementById("import-stat-skip");
  const errEl = document.getElementById("import-stat-err");
  if (okEl) okEl.textContent = `成功 ${importedCount}`;
  if (skipEl) skipEl.textContent = `已存在略過 ${skippedCount}`;
  if (errEl) errEl.textContent = `失敗 ${errorCount}`;

  const errWrap = document.getElementById("import-error-wrap");
  const errList = document.getElementById("import-error-list");
  if (errWrap && errList) {
    if (errors.length > 0) {
      errWrap.classList.remove("hidden");
      errList.innerHTML = errors
        .map(
          (e) =>
            `<div style="color:var(--danger-text);"><strong>${escapeHtml(e.file)}</strong>：${escapeHtml(e.error)}</div>`
        )
        .join("");
      if (statusKind !== "running") errList.classList.remove("hidden");
    } else {
      errWrap.classList.add("hidden");
      errList.classList.add("hidden");
      errList.innerHTML = "";
    }
  }
}

export async function uploadFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  _activeImportJobId = null;
  _uploadCancelRequested = false;

  let importedCount = 0;
  let skippedCount = 0;
  let processed = 0;
  const errors = [];

  updateImportHud({
    title: "正在匯入拖曳檔案…",
    statusKind: "running",
    total: files.length,
    processed: 0,
    currentFile: files[0]?.name || "",
    cancellable: true,
  });

  for (const file of files) {
    if (_uploadCancelRequested) break;
    updateImportHud({
      title: "正在匯入拖曳檔案…",
      statusKind: "running",
      total: files.length,
      processed,
      importedCount,
      skippedCount,
      errorCount: errors.length,
      currentFile: file.name,
      errors,
      cancellable: true,
    });
    try {
      const resp = await fetch("/api/library/upload" + (state.filters.collectionId !== "all" ? `?collection_id=${encodeURIComponent(state.filters.collectionId)}` : ""), {
        method: "POST",
        credentials: "same-origin",
        headers: authHeaders({
          "X-Filename": encodeURIComponent(file.name),
          "Content-Type": "application/octet-stream",
        }),
        body: file,
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || "匯入失敗");
      importedCount += (data.imported || []).length;
      skippedCount += (data.skipped || []).length;
      if (data.errors?.length) errors.push(...data.errors);
    } catch (err) {
      errors.push({ file: file.name, error: err.message });
    }
    processed += 1;
  }

  await refreshLibrary();
  const statusKind = _uploadCancelRequested ? "cancelled" : errors.length ? "warn" : "done";
  const title = _uploadCancelRequested
    ? "已停止匯入"
    : errors.length && importedCount === 0 && skippedCount === 0
    ? "匯入失敗"
    : errors.length
    ? "匯入完成（部分檔案失敗）"
    : importedCount > 0
    ? "匯入成功"
    : "檔案皆已存在書庫中";

  updateImportHud({
    title,
    statusKind,
    total: files.length,
    processed,
    importedCount,
    skippedCount,
    errorCount: errors.length,
    currentFile: `共處理 ${processed} 個檔案`,
    errors,
    cancellable: false,
  });
}

export async function importLocalPaths(paths, openFirst = false) {
  if (!paths?.length) return;
  _uploadCancelRequested = false;
  updateImportHud({
    title: "正在掃描本機檔案…",
    statusKind: "running",
    phase: "scanning",
    currentFile: "準備掃描資料夾並原地連結書庫（不複製重複檔案）…",
    cancellable: true,
  });

  try {
    const colId = state.filters.collectionId !== "all" ? state.filters.collectionId : null;
    const startRes = await api("/api/library/import-jobs", {
      method: "POST",
      body: { paths, collection_id: colId, copy_file: false },
    });
    const jobId = startRes.job.id;
    _activeImportJobId = jobId;
    let lastShelfCount = 0;
    let lastShelfRefreshMs = 0;

    while (_activeImportJobId === jobId) {
      const pollRes = await api(`/api/library/import-jobs/${jobId}`);
      const job = pollRes.job;

      const nowMs = Date.now();
      const firstBatch = lastShelfCount === 0 && job.imported_count >= 12;
      const scrollEl = document.querySelector(".shelf-scroll");
      const nearTop = !scrollEl || scrollEl.scrollTop < 180;
      const periodicRefresh =
        job.imported_count > lastShelfCount &&
        nowMs - lastShelfRefreshMs >= 5000 &&
        (nearTop || state.books.length < 120);

      if (firstBatch || periodicRefresh) {
        lastShelfCount = job.imported_count;
        lastShelfRefreshMs = nowMs;
        refreshLibrary().catch(() => {});
      }

      if (job.status === "running") {
        updateImportHud({
          title: job.phase === "scanning" ? "正在掃描資料夾…" : "正在匯入書庫（原地連結不佔空間）",
          statusKind: "running",
          phase: job.phase,
          total: job.total,
          processed: job.processed,
          importedCount: job.imported_count,
          skippedCount: job.skipped_count,
          errorCount: job.error_count,
          currentFile: job.current_file || "掃描中…",
          errors: job.errors || [],
          cancellable: true,
        });
        await new Promise((r) => setTimeout(r, 320));
        continue;
      }

      _activeImportJobId = null;
      await refreshLibrary();

      const statusKind =
        job.status === "cancelled" ? "cancelled" : job.error_count > 0 ? "warn" : "done";
      const title =
        job.status === "cancelled"
          ? "已停止匯入"
          : job.total === 0
          ? "找不到支援的書籍檔案"
          : job.error_count > 0 && job.imported_count === 0 && job.skipped_count === 0
          ? "匯入失敗"
          : job.error_count > 0
          ? "匯入完成（部分檔案失敗）"
          : job.imported_count > 0
          ? "匯入完成！"
          : "所有書籍皆已在書庫中";

      updateImportHud({
        title,
        statusKind,
        phase: "finished",
        total: job.total,
        processed: job.processed,
        importedCount: job.imported_count,
        skippedCount: job.skipped_count,
        errorCount: job.error_count,
        currentFile:
          job.total > 0
            ? `已連結原檔入庫（不複製原檔）· 共掃描 ${job.total} 個檔案`
            : "請確認選擇的檔案格式是否受支援",
        errors: job.errors || [],
        cancellable: false,
      });

      if (openFirst && job.imported_ids?.length) {
        _openBookFn(job.imported_ids[0]);
      }
      return;
    }
  } catch (err) {
    _activeImportJobId = null;
    updateImportHud({
      title: "匯入失敗",
      statusKind: "warn",
      total: 1,
      processed: 1,
      errorCount: 1,
      currentFile: err.message,
      errors: [{ file: "匯入作業", error: err.message }],
      cancellable: false,
    });
  }
}

export function openBookEditor(bookId) {
  const book = state.books.find((b) => b.id === bookId);
  if (!book) return;
  _editingBookId = bookId;

  document.getElementById("edit-cover-preview").src = `/api/books/${bookId}/cover?t=${Date.now()}`;
  document.getElementById("edit-format-info").textContent = `${book.format.toUpperCase()} · ${book.chapter_count} 節/頁 · ${(book.word_count || 0).toLocaleString()} 字`;
  document.getElementById("edit-title").value = book.title || "";
  document.getElementById("edit-author").value = book.author || "";
  document.getElementById("edit-status").value = book.status || "unread";
  document.getElementById("edit-tags").value = (book.tags || []).join(", ");
  document.getElementById("edit-description").value = book.description || "";

  const colSel = document.getElementById("edit-collection");
  colSel.innerHTML = `<option value="">未分類</option>` +
    state.collections.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join("");
  colSel.value = book.collection_id || "";

  document.getElementById("book-editor-backdrop").classList.remove("hidden");
}

function renderWatchFoldersModal() {
  const list = document.getElementById("watch-folders-list");
  if (!list) return;
  if (!state.watchFolders.length) {
    list.innerHTML = `<div style="font-size:12.5px;color:var(--text-muted);padding:10px 0;">尚未設定監控資料夾。新增後，放入資料夾的書籍會自動同步入庫。</div>`;
    return;
  }
  list.innerHTML = state.watchFolders
    .map(
      (wf) => `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-radius:10px;border:1px solid var(--border-subtle);background:rgba(255,255,255,0.03);">
        <div style="min-width:0;">
          <div style="font-size:12.5px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(wf.path)}</div>
          <div style="font-size:11px;color:var(--text-muted);">上次同步：${wf.last_synced_at ? escapeHtml(wf.last_synced_at.slice(0, 16).replace("T", " ")) : "尚未"}</div>
        </div>
        <button class="chip" data-del-watch="${escapeHtml(wf.id)}">移除</button>
      </div>
    `
    )
    .join("");

  list.querySelectorAll("[data-del-watch]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api(`/api/watch-folders/${btn.getAttribute("data-del-watch")}`, { method: "DELETE" });
      await refreshLibrary();
      renderWatchFoldersModal();
    });
  });
}

function selectFolderPath(folderKey) {
  state.filters.folderPath = folderKey || "";
  if (state.filters.folderPath) {
    state.filters.status = "all";
    state.filters.collectionId = "all";
    expandFolderAncestors(state.filters.folderPath);
  }
  const highlightAll = !state.filters.folderPath && state.filters.collectionId === "all" && state.filters.status === "all";
  document.querySelectorAll("#status-nav-list .nav-item").forEach((b) => {
    const isAll = b.getAttribute("data-status") === "all";
    b.classList.toggle("is-active", isAll ? highlightAll : state.filters.status === b.getAttribute("data-status"));
  });
  renderCollections();
  renderFolderTree();
  renderShelf();
  const scrollRoot = document.querySelector(".shelf-scroll");
  if (scrollRoot) scrollRoot.scrollTop = 0;
}

export function initLibraryUI() {
  // Delegated bookshelf & folder card click + hover aura events (zero per-card listener overhead)
  const shelfContainer = document.getElementById("shelf-container");
  shelfContainer?.addEventListener("click", (e) => {
    if (e.target.closest("#btn-clear-search")) {
      state.filters.q = "";
      const inp = document.getElementById("lib-search-input");
      if (inp) inp.value = "";
      renderShelf();
      return;
    }
    if (e.target.closest("#btn-reset-filters")) {
      state.filters.q = "";
      state.filters.format = "all";
      state.filters.status = "all";
      state.filters.collectionId = "all";
      state.filters.folderPath = "";
      const inp = document.getElementById("lib-search-input");
      if (inp) inp.value = "";
      document.querySelectorAll("#format-chips .chip").forEach((c) => {
        c.classList.toggle("is-active", c.getAttribute("data-format") === "all");
      });
      document.querySelectorAll("#status-nav-list .nav-item").forEach((b) => {
        b.classList.toggle("is-active", b.getAttribute("data-status") === "all");
      });
      renderCollections();
      renderFolderTree();
      renderShelf();
      return;
    }
    const wrapBtn = e.target.closest("[data-toggle-spine-wrap]");
    if (wrapBtn) {
      e.stopPropagation();
      const key = wrapBtn.getAttribute("data-toggle-spine-wrap");
      if (_expandedSpineShelves.has(key)) _expandedSpineShelves.delete(key);
      else _expandedSpineShelves.add(key);
      const isWrapped = _expandedSpineShelves.has(key);
      const section = wrapBtn.closest(".spine-shelf-section");
      section?.querySelector(".spine-shelf-plank")?.classList.toggle("is-wrapped", isWrapped);
      wrapBtn.textContent = isWrapped ? "收合單列" : "展開多列";
      return;
    }
    const moreBtn = e.target.closest("[data-spine-more]");
    if (moreBtn) {
      e.stopPropagation();
      const key = moreBtn.getAttribute("data-spine-more");
      const loaded = Number(moreBtn.getAttribute("data-loaded") || SPINE_PER_SHELF_INIT);
      const grp = _spineShelfGroups.find((g) => g.key === key);
      if (grp) {
        moreBtn.insertAdjacentHTML("beforebegin", grp.books.slice(loaded).map(renderSpineItem).join(""));
      }
      moreBtn.remove();
      return;
    }
    const folderTarget = e.target.closest("[data-open-folder]");
    if (folderTarget) {
      e.stopPropagation();
      selectFolderPath(folderTarget.getAttribute("data-open-folder"));
      return;
    }
    const editBtn = e.target.closest("[data-edit-book]");
    if (editBtn) {
      e.stopPropagation();
      openBookEditor(editBtn.getAttribute("data-edit-book"));
      return;
    }
    const card = e.target.closest("[data-open-book]");
    if (card) {
      _openBookFn(card.getAttribute("data-open-book"));
    }
  });
  shelfContainer?.addEventListener("mouseover", (e) => {
    const card = e.target.closest("[data-open-book]");
    if (!card) return;
    const id = card.getAttribute("data-open-book");
    if (id === _lastHoverBookId) return;
    _lastHoverBookId = id;
    const book = state.books.find((b) => b.id === id);
    if (book?.cover_palette) applyAuraFromPalette(book.cover_palette);
  });

  // Sidebar folder tree delegation
  document.getElementById("folders-tree-list")?.addEventListener("click", (e) => {
    const tog = e.target.closest("[data-toggle-folder]");
    if (tog) {
      e.stopPropagation();
      const key = tog.getAttribute("data-toggle-folder");
      if (state.expandedFolders.has(key)) state.expandedFolders.delete(key);
      else state.expandedFolders.add(key);
      renderFolderTree();
      return;
    }
    const sel = e.target.closest("[data-select-folder]");
    if (sel) {
      const key = sel.getAttribute("data-select-folder");
      selectFolderPath(state.filters.folderPath === key ? "" : key);
    }
  });
  document.getElementById("btn-clear-folder")?.addEventListener("click", () => selectFolderPath(""));

  // Status sidebar filters
  document.querySelectorAll("#status-nav-list [data-status]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.filters.status = btn.getAttribute("data-status");
      state.filters.collectionId = "all";
      if (state.filters.status === "all") state.filters.folderPath = "";
      document.querySelectorAll("#status-nav-list .nav-item").forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      renderCollections();
      renderFolderTree();
      renderShelf();
    });
  });

  // Add collection (glass modal prompt)
  document.getElementById("btn-add-collection")?.addEventListener("click", async () => {
    const name = await showInputDialog({
      title: "新增書架分類",
      message: "建立自訂主題書架，整理跨資料夾收藏的書籍。",
      placeholder: "輸入新書架名稱…",
      confirmLabel: "建立書架",
    });
    if (!name || !name.trim()) return;
    await api("/api/collections", { method: "POST", body: { name: name.trim() } });
    await refreshLibrary();
    showToast(`已建立書架「${name.trim()}」`);
  });

  // Format filter chips
  document.querySelectorAll("#format-chips [data-format]").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.filters.format = chip.getAttribute("data-format");
      document.querySelectorAll("#format-chips .chip").forEach((c) => c.classList.remove("is-active"));
      chip.classList.add("is-active");
      renderShelf();
    });
  });

  // Search box & sort
  document.getElementById("lib-search-input")?.addEventListener("input", (e) => {
    state.filters.q = e.target.value;
    renderShelf();
  });

  document.getElementById("lib-sort")?.addEventListener("change", async (e) => {
    state.filters.sort = e.target.value;
    await refreshLibrary();
  });

  // Shelf view toggle
  document.querySelectorAll("#lib-view-toggle [data-view]").forEach((btn) => {
    btn.classList.toggle("is-active", btn.getAttribute("data-view") === state.filters.shelfView);
    btn.addEventListener("click", () => {
      state.filters.shelfView = btn.getAttribute("data-view");
      try {
        localStorage.setItem("aether_shelf_view", state.filters.shelfView);
      } catch {
        // ignore storage failure
      }
      document.querySelectorAll("#lib-view-toggle button").forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      renderShelf();
    });
  });

  // Import buttons
  const fileInput = document.getElementById("file-upload-input");
  document.getElementById("btn-import-files")?.addEventListener("click", async () => {
    if (IS_NATIVE) {
      const paths = await nativeCall("openFileDialog");
      if (paths?.length) await importLocalPaths(paths, false);
    } else {
      fileInput.click();
    }
  });

  document.getElementById("btn-import-folder")?.addEventListener("click", async () => {
    if (IS_NATIVE) {
      const paths = await nativeCall("openFolderDialog");
      if (paths?.length) await importLocalPaths(paths, false);
    } else {
      const folder = await showInputDialog({
        title: "匯入本機資料夾",
        message: "請輸入要掃描匯入的資料夾絕對路徑（原地連結入庫，不複製原檔）。",
        placeholder: "/Users/.../Books",
        confirmLabel: "開始掃描",
      });
      if (folder?.trim()) await importLocalPaths([folder.trim()], false);
    }
  });

  fileInput?.addEventListener("change", async () => {
    if (fileInput.files?.length) {
      await uploadFiles(fileInput.files);
      fileInput.value = "";
    }
  });

  // Global drag & drop import
  let dragDepth = 0;
  const dropOverlay = document.getElementById("drop-overlay");
  window.addEventListener("dragenter", (e) => {
    if (e.dataTransfer?.types?.includes("Files")) {
      dragDepth += 1;
      dropOverlay?.classList.remove("hidden");
    }
  });
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay?.classList.add("hidden");
  });
  window.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
  });
  window.addEventListener("drop", async (e) => {
    dragDepth = 0;
    dropOverlay?.classList.add("hidden");
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      await uploadFiles(e.dataTransfer.files);
    }
  });

  // Book Editor Modal
  const closeEditor = () => document.getElementById("book-editor-backdrop").classList.add("hidden");
  document.getElementById("btn-editor-close")?.addEventListener("click", closeEditor);
  document.getElementById("book-editor-backdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "book-editor-backdrop") closeEditor();
  });

  const coverInput = document.getElementById("cover-upload-input");
  document.getElementById("btn-change-cover")?.addEventListener("click", () => coverInput.click());
  coverInput?.addEventListener("change", async () => {
    const file = coverInput.files?.[0];
    if (!file || !_editingBookId) return;
    const resp = await fetch(`/api/books/${_editingBookId}/cover`, {
      method: "POST",
      credentials: "same-origin",
      headers: authHeaders({ "X-Filename": encodeURIComponent(file.name) }),
      body: file,
    });
    if (resp.ok) {
      const url = `/api/books/${_editingBookId}/cover?t=${Date.now()}`;
      document.getElementById("edit-cover-preview").src = url;
      const palette = await extractAuraFromImageUrl(url);
      await api(`/api/books/${_editingBookId}`, { method: "PATCH", body: { cover_palette: palette } });
      await refreshLibrary();
      showToast("已更新書籍封面");
    }
    coverInput.value = "";
  });

  document.getElementById("btn-save-book")?.addEventListener("click", async () => {
    if (!_editingBookId) return;
    const tags = document
      .getElementById("edit-tags")
      .value.split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean);
    const colVal = document.getElementById("edit-collection").value || null;
    await api(`/api/books/${_editingBookId}`, {
      method: "PATCH",
      body: {
        title: document.getElementById("edit-title").value.trim(),
        author: document.getElementById("edit-author").value.trim(),
        collection_id: colVal,
        status: document.getElementById("edit-status").value,
        tags,
        description: document.getElementById("edit-description").value.trim(),
      },
    });
    closeEditor();
    await refreshLibrary();
    showToast("書籍資訊已儲存");
  });

  const delBtn = document.getElementById("btn-delete-book");
  delBtn?.addEventListener("click", async () => {
    if (!_editingBookId || delBtn.disabled) return;
    const ok = await showConfirmDialog({
      title: "從書庫移除書籍？",
      message: "確定要從書庫永久移除這本書與其劃線筆記嗎？（不會刪除硬碟上的原始檔案）",
      confirmLabel: "確認移除",
      doubleStep: true,
      step2Note: "⚠ 請再次點擊下方紅色按鈕以從書庫移除（硬碟原始檔案不會被刪除，書籤與筆記無法復原）。",
    });
    if (!ok) return;
    const origText = delBtn.textContent;
    delBtn.disabled = true;
    delBtn.textContent = "移除中…";
    try {
      await api(`/api/books/${_editingBookId}`, { method: "DELETE" });
      closeEditor();
      await refreshLibrary();
      showToast("已從書庫移除書籍");
    } finally {
      delBtn.disabled = false;
      delBtn.textContent = origText;
    }
  });

  document.getElementById("import-hud-close")?.addEventListener("click", () => {
    document.getElementById("import-progress-hud")?.classList.add("hidden");
  });
  document.getElementById("import-hud-cancel")?.addEventListener("click", async () => {
    const btn = document.getElementById("import-hud-cancel");
    if (btn) btn.disabled = true;
    _uploadCancelRequested = true;
    if (_activeImportJobId) {
      await api(`/api/library/import-jobs/${_activeImportJobId}/cancel`, { method: "POST" }).catch(() => {});
    }
  });
  document.getElementById("import-error-toggle")?.addEventListener("click", () => {
    const list = document.getElementById("import-error-list");
    const chev = document.getElementById("import-error-chevron");
    const hidden = list?.classList.toggle("hidden");
    if (chev) chev.textContent = hidden ? "▾" : "▴";
  });

  // Watch Folders Modal
  const watchBackdrop = document.getElementById("watch-backdrop");
  document.getElementById("btn-watch-folders")?.addEventListener("click", () => {
    renderWatchFoldersModal();
    watchBackdrop.classList.remove("hidden");
  });
  document.getElementById("btn-watch-close")?.addEventListener("click", () => watchBackdrop.classList.add("hidden"));
  watchBackdrop?.addEventListener("click", (e) => {
    if (e.target === watchBackdrop) watchBackdrop.classList.add("hidden");
  });
  document.getElementById("btn-watch-browse")?.addEventListener("click", async () => {
    if (IS_NATIVE) {
      const paths = await nativeCall("openFolderDialog");
      if (paths?.[0]) document.getElementById("watch-path-input").value = paths[0];
    } else {
      showToast("請直接貼上資料夾路徑");
    }
  });
  document.getElementById("btn-watch-add")?.addEventListener("click", async () => {
    const p = document.getElementById("watch-path-input").value.trim();
    if (!p) return;
    try {
      const res = await api("/api/watch-folders", { method: "POST", body: { path: p } });
      document.getElementById("watch-path-input").value = "";
      await refreshLibrary();
      renderWatchFoldersModal();
      const s = res.sync || {};
      const okN = s.imported?.length || 0;
      const skipN = s.skipped?.length || 0;
      const errN = s.errors?.length || 0;
      updateImportHud({
        title: errN ? "資料夾同步完成（部分失敗）" : "資料夾同步完成",
        statusKind: errN ? "warn" : "done",
        total: okN + skipN + errN,
        processed: okN + skipN + errN,
        importedCount: okN,
        skippedCount: skipN,
        errorCount: errN,
        currentFile: `已新增監控資料夾：${p}`,
        errors: s.errors || [],
        cancellable: false,
      });
    } catch (err) {
      showToast(err.message, 3400);
    }
  });
  document.getElementById("btn-watch-sync-now")?.addEventListener("click", async () => {
    const res = await api("/api/watch-folders/sync", { method: "POST" });
    await refreshLibrary();
    renderWatchFoldersModal();
    const okN = res.imported?.length || 0;
    const skipN = res.skipped?.length || 0;
    const errN = res.errors?.length || 0;
    updateImportHud({
      title: errN ? "同步完成（部分失敗）" : "監控資料夾同步完成",
      statusKind: errN ? "warn" : "done",
      total: okN + skipN + errN,
      processed: okN + skipN + errN,
      importedCount: okN,
      skippedCount: skipN,
      errorCount: errN,
      currentFile: "所有啟用中的監控資料夾已掃描完畢",
      errors: res.errors || [],
      cancellable: false,
    });
  });
}
