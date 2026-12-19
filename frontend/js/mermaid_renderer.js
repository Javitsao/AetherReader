/**
 * Zero-dependency Offline Mermaid Flowchart / Graph Vector SVG Renderer.
 * Supports flowchart/graph LR, RL, TD, TB, BT, multiline labels (<br/>),
 * standard shapes, subgraphs, classDef/style, back-edges/cycles, theme vars,
 * responsive container fitting, and vector serialization for Lightbox zoom.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

const SAFE_CSS_VAL_RE =
  /^(?:#[0-9a-fA-F]{3,8}|rgba?\([\d.,\s%]+\)|hsla?\([\d.,\s%]+\)|[a-zA-Z]{2,24}|\d+(?:\.\d+)?(?:px)?)$/;

let _measureCanvasCtx = null;

function getMeasureCtx() {
  if (!_measureCanvasCtx && typeof document !== "undefined") {
    const c = document.createElement("canvas");
    _measureCanvasCtx = c.getContext("2d");
  }
  return _measureCanvasCtx;
}

function measureTextWidth(text, { bold = false, fontSize = 13.5 } = {}) {
  const ctx = getMeasureCtx();
  if (ctx) {
    ctx.font = `${bold ? 600 : 500} ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang TC", "Noto Sans TC", sans-serif`;
    return ctx.measureText(text).width;
  }
  // Safe fallback for non-canvas environments
  let w = 0;
  for (const ch of text) {
    w += ch.charCodeAt(0) > 0xff ? fontSize * 1.02 : fontSize * 0.58;
  }
  return w;
}

function decodeHtmlEntities(str) {
  return String(str ?? "")
    .replace(/&quot;/gi, '"')
    .replace(/&#34;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&");
}

function cleanLabelLines(raw, fallback = "") {
  let s = decodeHtmlEntities(String(raw ?? "").trim());
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1);
  }
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/?(?:b|strong|i|em|code|span|small|sub|sup)[^>]*>/gi, "");
  const lines = s
    .split("\n")
    .map((ln) => ln.trim())
    .filter((ln, idx, arr) => ln.length > 0 || arr.length === 1);
  const nonEmpty = lines.filter((ln) => ln.length > 0);
  if (nonEmpty.length > 0) return nonEmpty;
  return [fallback || "Node"];
}

function sanitizeColorStyle(propsStr) {
  const out = {};
  for (const part of propsStr.split(",")) {
    const colonIdx = part.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = part.slice(0, colonIdx).trim().toLowerCase();
    const val = part.slice(colonIdx + 1).trim();
    if (!SAFE_CSS_VAL_RE.test(val)) continue;
    if (key === "fill" || key === "stroke" || key === "color" || key === "stroke-width") {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Determine whether a <code> element contains a Mermaid flowchart / graph block.
 */
export function isFlowchartCode(codeEl) {
  if (!codeEl || codeEl.closest(".mermaid-diagram-wrap")) return false;
  const src = (codeEl.textContent || "").trim();
  if (!src) return false;
  const lines = src
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("%%"));
  if (!lines.length) return false;
  const first = lines[0];
  const cls = codeEl.className || "";
  if (/(?:^|\s)language-(?:mermaid|flowchart)(?:\s|$)/i.test(cls)) {
    return /^(?:flowchart|graph)\b/i.test(first);
  }
  if (!/language-/i.test(cls)) {
    return /^(?:flowchart|graph)\s+(?:LR|RL|TD|TB|BT)(?:\s|;|$)/i.test(first);
  }
  return false;
}

function stripCommentsOutsideQuotes(raw) {
  const lines = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  return lines
    .map((ln) => {
      let q = null;
      let bDepth = 0;
      for (let i = 0; i < ln.length; i++) {
        const ch = ln[i];
        if (q) {
          if (ch === q && ln[i - 1] !== "\\") q = null;
          continue;
        }
        if (ch === '"' || ch === "'") {
          q = ch;
          continue;
        }
        if (ch === "[" || ch === "(" || ch === "{") bDepth++;
        else if ((ch === "]" || ch === ")" || ch === "}") && bDepth > 0) bDepth--;
        if (bDepth === 0 && ch === "%" && ln[i + 1] === "%") {
          return ln.slice(0, i);
        }
      }
      return ln;
    })
    .join("\n");
}

function splitStatements(cleanSrc) {
  const stmts = [];
  let cur = "";
  let q = null;
  let depth = 0;
  for (let i = 0; i < cleanSrc.length; i++) {
    const ch = cleanSrc[i];
    if (q) {
      cur += ch;
      if (ch === q && cleanSrc[i - 1] !== "\\") q = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") {
      depth++;
      cur += ch;
      continue;
    }
    if ((ch === "]" || ch === ")" || ch === "}") && depth > 0) {
      depth--;
      cur += ch;
      continue;
    }
    if ((ch === "\n" || ch === ";") && depth === 0) {
      const s = cur.trim();
      if (s) stmts.push(s);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail) stmts.push(tail);
  return stmts;
}

const SHAPE_MATCHERS = [
  { shape: "doublecircle", open: "(((", close: ")))" },
  { shape: "circle", open: "((", close: "))" },
  { shape: "stadium", open: "([", close: "])" },
  { shape: "subroutine", open: "[[", close: "]]" },
  { shape: "cylinder", open: "[(", close: ")]" },
  { shape: "hexagon", open: "{{", close: "}}" },
  { shape: "parallelogram", open: "[/", close: "/]" },
  { shape: "parallelogram", open: "[\\", close: "\\]" },
  { shape: "rect", open: "[", close: "]" },
  { shape: "round", open: "(", close: ")" },
  { shape: "diamond", open: "{", close: "}" },
  { shape: "asym", open: ">", close: "]" },
];

function ensureNode(id, nodesMap, orderList, subStack, { labelLines = null, shape = null, className = null } = {}) {
  let node = nodesMap.get(id);
  if (!node) {
    node = {
      id,
      lines: labelLines || [id],
      hasCustomLabel: Boolean(labelLines),
      shape: shape || "rect",
      className: className || "",
      style: null,
      w: 0,
      h: 0,
      x: 0,
      y: 0,
      rank: 0,
      order: orderList.length,
    };
    nodesMap.set(id, node);
    orderList.push(id);
  } else {
    if (labelLines) {
      node.lines = labelLines;
      node.hasCustomLabel = true;
    }
    if (shape && (!node.hasCustomLabel || shape !== "rect" || node.shape === "rect")) {
      node.shape = shape;
    }
    if (className) {
      node.className = className;
    }
  }
  for (const sg of subStack) {
    sg.nodeIds.add(id);
  }
  return node;
}

function parseSingleNodeExpr(rawToken, nodesMap, orderList, subStack) {
  let tok = rawToken.trim();
  if (!tok) return null;
  let className = "";
  const clsM = tok.match(/:::([A-Za-z0-9_-]+)\s*$/);
  if (clsM) {
    className = clsM[1];
    tok = tok.slice(0, clsM.index).trim();
  }
  const idM = tok.match(/^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*([\s\S]*)$/);
  if (!idM) return null;
  const id = idM[1];
  const rest = idM[2].trim();
  if (!rest) {
    return ensureNode(id, nodesMap, orderList, subStack, { className });
  }
  for (const sm of SHAPE_MATCHERS) {
    if (rest.startsWith(sm.open) && rest.endsWith(sm.close) && rest.length >= sm.open.length + sm.close.length) {
      const inner = rest.slice(sm.open.length, rest.length - sm.close.length);
      return ensureNode(id, nodesMap, orderList, subStack, {
        labelLines: cleanLabelLines(inner, id),
        shape: sm.shape,
        className,
      });
    }
  }
  return ensureNode(id, nodesMap, orderList, subStack, { className });
}

function parseNodeGroup(expr, nodesMap, orderList, subStack) {
  // Split '&' only outside quotes/brackets
  const parts = [];
  let cur = "";
  let q = null;
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (q) {
      cur += ch;
      if (ch === q && expr[i - 1] !== "\\") q = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") depth++;
    else if ((ch === "]" || ch === ")" || ch === "}") && depth > 0) depth--;
    if (ch === "&" && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  const out = [];
  for (const p of parts) {
    const node = parseSingleNodeExpr(p, nodesMap, orderList, subStack);
    if (node) out.push(node.id);
  }
  return out;
}

function matchEdgeAt(stmt, pos) {
  const slice = stmt.slice(pos);
  // Ordered longest/most-specific patterns first
  const patterns = [
    // Inline labeled arrows
    { re: /^(<)?--\s+([^-\n>]+?)\s+--([>ox]?)/, kind: "inline_normal" },
    { re: /^(<)?-\.\s*([^\n]+?)\s*\.->/, kind: "inline_dotted_arrow" },
    { re: /^-\.\s*([^\n]+?)\s*\.-/, kind: "inline_dotted_line" },
    { re: /^(<)?==\s*([^=\n>]+?)\s*==([>ox]?)/, kind: "inline_thick" },
    // Standard arrows
    { re: /^<={2,}>/, style: "thick", arrowStart: true, arrowEnd: true },
    { re: /^<-\.+->/, style: "dotted", arrowStart: true, arrowEnd: true },
    { re: /^<-{2,}>/, style: "normal", arrowStart: true, arrowEnd: true },
    { re: /^x-{2,}x/, style: "normal", arrowStart: false, arrowEnd: false },
    { re: /^o-{2,}o/, style: "normal", arrowStart: false, arrowEnd: false },
    { re: /^={2,}>/, style: "thick", arrowStart: false, arrowEnd: true },
    { re: /^-\.+->/, style: "dotted", arrowStart: false, arrowEnd: true },
    { re: /^-{2,}[>ox]/, style: "normal", arrowStart: false, arrowEnd: true },
    { re: /^={3,}/, style: "thick", arrowStart: false, arrowEnd: false },
    { re: /^-\.+-/, style: "dotted", arrowStart: false, arrowEnd: false },
    { re: /^-{3,}/, style: "normal", arrowStart: false, arrowEnd: false },
  ];

  for (const pat of patterns) {
    const m = slice.match(pat.re);
    if (!m) continue;
    let rawLen = m[0].length;
    let style = pat.style || "normal";
    let arrowStart = Boolean(pat.arrowStart);
    let arrowEnd = Boolean(pat.arrowEnd);
    let label = "";

    if (pat.kind === "inline_normal") {
      arrowStart = Boolean(m[1]);
      arrowEnd = Boolean(m[3]);
      label = m[2].trim();
      style = "normal";
    } else if (pat.kind === "inline_dotted_arrow") {
      arrowStart = Boolean(m[1]);
      arrowEnd = true;
      label = m[2].trim();
      style = "dotted";
    } else if (pat.kind === "inline_dotted_line") {
      label = m[1].trim();
      style = "dotted";
    } else if (pat.kind === "inline_thick") {
      arrowStart = Boolean(m[1]);
      arrowEnd = Boolean(m[3]);
      label = m[2].trim();
      style = "thick";
    } else {
      // Optional |label| immediately after arrow
      const after = slice.slice(rawLen);
      const lm = after.match(/^\s*\|\s*([^|]+?)\s*\|/);
      if (lm) {
        label = lm[1].trim();
        rawLen += lm[0].length;
      }
    }
    return {
      len: rawLen,
      style,
      arrowStart,
      arrowEnd,
      label: label ? cleanLabelLines(label, "").join(" ") : "",
    };
  }
  return null;
}

function splitEdgeChain(stmt) {
  const tokens = [];
  const edges = [];
  let buf = "";
  let q = null;
  let bDepth = 0;

  for (let i = 0; i < stmt.length; ) {
    const ch = stmt[i];
    if (q) {
      buf += ch;
      if (ch === q && stmt[i - 1] !== "\\") q = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      buf += ch;
      i++;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") {
      bDepth++;
      buf += ch;
      i++;
      continue;
    }
    if ((ch === "]" || ch === ")" || ch === "}") && bDepth > 0) {
      bDepth--;
      buf += ch;
      i++;
      continue;
    }
    if (bDepth === 0 && (ch === "-" || ch === "=" || ch === "<" || ch === "o" || ch === "x")) {
      // Avoid breaking asymmetric node syntax A>label]
      const candidate = matchEdgeAt(stmt, i);
      if (candidate && buf.trim()) {
        tokens.push(buf.trim());
        edges.push(candidate);
        buf = "";
        i += candidate.len;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  if (buf.trim()) tokens.push(buf.trim());
  return { tokens, edges };
}

/**
 * Parse Mermaid flowchart/graph text into { direction, nodes, edges, subgraphs }.
 */
export function parseFlowchart(src) {
  const clean = stripCommentsOutsideQuotes(src);
  const stmts = splitStatements(clean);
  if (!stmts.length) return null;

  const headerM = stmts[0].match(/^(?:flowchart|graph)(?:\s+(LR|RL|TD|TB|BT))?\b/i);
  if (!headerM) return null;
  const rawDir = (headerM[1] || "TD").toUpperCase();
  const direction = rawDir === "TB" ? "TD" : rawDir;

  const nodesMap = new Map();
  const orderList = [];
  const edges = [];
  const subgraphs = [];
  const subStack = [];
  const classDefs = new Map();
  const pendingClassAssign = [];
  const pendingStyles = [];

  for (let idx = 1; idx < stmts.length; idx++) {
    const st = stmts[idx].trim();
    if (!st) continue;

    if (/^end$/i.test(st)) {
      if (subStack.length) subStack.pop();
      continue;
    }
    if (/^(?:direction|click|linkStyle|accTitle|accDescr)\b/i.test(st)) {
      continue;
    }

    const sgM = st.match(/^subgraph\s+([\s\S]+)$/i);
    if (sgM) {
      const rest = sgM[1].trim();
      const bracketM = rest.match(/^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*\[([\s\S]+)\]$/);
      let sgId;
      let sgTitle;
      if (bracketM) {
        sgId = bracketM[1];
        sgTitle = cleanLabelLines(bracketM[2], sgId).join(" ");
      } else {
        sgTitle = cleanLabelLines(rest, "Group").join(" ");
        sgId = `sg_${subgraphs.length}_${sgTitle.slice(0, 16)}`;
      }
      const sg = { id: sgId, title: sgTitle, nodeIds: new Set() };
      subgraphs.push(sg);
      subStack.push(sg);
      continue;
    }

    const cdM = st.match(/^classDef\s+([A-Za-z0-9_-]+)\s+([\s\S]+)$/i);
    if (cdM) {
      classDefs.set(cdM[1], sanitizeColorStyle(cdM[2]));
      continue;
    }

    const caM = st.match(/^class\s+([^\s]+)\s+([A-Za-z0-9_-]+)$/i);
    if (caM) {
      pendingClassAssign.push({ ids: caM[1].split(","), cls: caM[2] });
      continue;
    }

    const stM = st.match(/^style\s+([A-Za-z0-9_.\u4e00-\u9fff-]+)\s+([\s\S]+)$/i);
    if (stM) {
      pendingStyles.push({ id: stM[1], style: sanitizeColorStyle(stM[2]) });
      continue;
    }

    const { tokens, edges: chainEdges } = splitEdgeChain(st);
    if (!tokens.length) continue;

    if (chainEdges.length === 0) {
      parseNodeGroup(tokens[0], nodesMap, orderList, subStack);
    } else {
      let prevIds = parseNodeGroup(tokens[0], nodesMap, orderList, subStack);
      for (let eIdx = 0; eIdx < chainEdges.length; eIdx++) {
        const nextTok = tokens[eIdx + 1] || "";
        const nextIds = parseNodeGroup(nextTok, nodesMap, orderList, subStack);
        const ed = chainEdges[eIdx];
        for (const u of prevIds) {
          for (const v of nextIds) {
            edges.push({
              from: u,
              to: v,
              style: ed.style,
              arrowStart: ed.arrowStart,
              arrowEnd: ed.arrowEnd,
              label: ed.label,
            });
          }
        }
        prevIds = nextIds;
      }
    }
  }

  for (const node of nodesMap.values()) {
    if (node.className && classDefs.has(node.className)) {
      node.style = { ...(node.style || {}), ...classDefs.get(node.className) };
    }
  }
  for (const ca of pendingClassAssign) {
    const styleDef = classDefs.get(ca.cls);
    if (!styleDef) continue;
    for (const id of ca.ids) {
      const node = nodesMap.get(id.trim());
      if (node) node.style = { ...(node.style || {}), ...styleDef };
    }
  }
  for (const ps of pendingStyles) {
    const node = nodesMap.get(ps.id);
    if (node) node.style = { ...(node.style || {}), ...ps.style };
  }

  if (!nodesMap.size) return null;
  return { direction, nodesMap, orderList, edges, subgraphs };
}

/**
 * Compute node sizes, cycle-safe topological layering, crossing reduction, and SVG coordinates.
 */
export function layoutFlowchart(graph, dirOverride = null) {
  const dir = dirOverride || graph.direction || "TD";
  const isHoriz = dir === "LR" || dir === "RL";
  const nodes = graph.orderList.map((id) => ({ ...graph.nodesMap.get(id) }));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  // 1. Compute intrinsic node dimensions from measured text
  for (const n of nodes) {
    const multi = n.lines.length > 1;
    let maxW = 0;
    n.lines.forEach((ln, idx) => {
      const w = measureTextWidth(ln, { bold: multi && idx === 0, fontSize: 13.5 });
      if (w > maxW) maxW = w;
    });
    const lineH = 20;
    const textH = n.lines.length * lineH;
    let padX = 28;
    let padY = multi ? 18 : 16;
    if (n.shape === "diamond") {
      n.w = Math.max(92, Math.ceil(maxW * 1.42 + 38));
      n.h = Math.max(68, Math.ceil(textH * 1.5 + 32));
    } else if (n.shape === "circle" || n.shape === "doublecircle") {
      const d = Math.max(64, Math.ceil(Math.max(maxW, textH) + 32));
      n.w = d;
      n.h = d;
    } else {
      if (["hexagon", "parallelogram", "stadium", "subroutine", "asym"].includes(n.shape)) {
        padX += 16;
      }
      if (n.shape === "cylinder") {
        padY += 18;
      }
      n.w = Math.max(78, Math.ceil(maxW + padX));
      n.h = Math.max(42, Math.ceil(textH + padY));
    }
  }

  // 2. Cycle removal via DFS back-edge detection
  const adj = new Map(nodes.map((n) => [n.id, []]));
  graph.edges.forEach((e, idx) => {
    if (e.from !== e.to && nodeById.has(e.from) && nodeById.has(e.to)) {
      adj.get(e.from).push({ to: e.to, idx });
    }
  });

  const color = new Map(); // 0/undef=white, 1=gray, 2=black
  const backEdgeSet = new Set();
  const dfs = (u) => {
    color.set(u, 1);
    for (const { to, idx } of adj.get(u) || []) {
      const c = color.get(to) || 0;
      if (c === 1) {
        backEdgeSet.add(idx);
      } else if (c === 0) {
        dfs(to);
      }
    }
    color.set(u, 2);
  };
  for (const n of nodes) {
    if ((color.get(n.id) || 0) === 0) dfs(n.id);
  }

  // 3. Kahn topological longest-path ranking on DAG edges
  const dagOut = new Map(nodes.map((n) => [n.id, []]));
  const indeg = new Map(nodes.map((n) => [n.id, 0]));
  const dagIn = new Map(nodes.map((n) => [n.id, []]));
  graph.edges.forEach((e, idx) => {
    if (e.from === e.to || backEdgeSet.has(idx)) return;
    if (!nodeById.has(e.from) || !nodeById.has(e.to)) return;
    dagOut.get(e.from).push(e.to);
    dagIn.get(e.to).push(e.from);
    indeg.set(e.to, indeg.get(e.to) + 1);
  });

  const queue = nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  const rank = new Map(nodes.map((n) => [n.id, 0]));
  let qHead = 0;
  while (qHead < queue.length) {
    const u = queue[qHead++];
    const rU = rank.get(u);
    for (const v of dagOut.get(u)) {
      if (rank.get(v) < rU + 1) rank.set(v, rU + 1);
      indeg.set(v, indeg.get(v) - 1);
      if (indeg.get(v) === 0) queue.push(v);
    }
  }
  // Balance pure source nodes one step closer to their earliest child if pushed down
  for (const n of nodes) {
    if (dagIn.get(n.id).length === 0 && dagOut.get(n.id).length > 0) {
      const minChildRank = Math.min(...dagOut.get(n.id).map((v) => rank.get(v)));
      if (minChildRank > 1) rank.set(n.id, minChildRank - 1);
    }
  }

  let maxRank = 0;
  const ranks = new Map();
  for (const n of nodes) {
    const r = rank.get(n.id) || 0;
    n.rank = r;
    if (r > maxRank) maxRank = r;
    if (!ranks.has(r)) ranks.set(r, []);
    ranks.get(r).push(n);
  }

  // 4. 2-pass barycenter crossing reduction
  const getRankIndexMap = () => {
    const m = new Map();
    for (let r = 0; r <= maxRank; r++) {
      (ranks.get(r) || []).forEach((n, i) => m.set(n.id, i));
    }
    return m;
  };
  for (let pass = 0; pass < 2; pass++) {
    let idxMap = getRankIndexMap();
    for (let r = 1; r <= maxRank; r++) {
      const list = ranks.get(r) || [];
      list.sort((a, b) => {
        const pa = dagIn.get(a.id);
        const pb = dagIn.get(b.id);
        const ba = pa.length ? pa.reduce((s, u) => s + (idxMap.get(u) ?? 0), 0) / pa.length : idxMap.get(a.id);
        const bb = pb.length ? pb.reduce((s, u) => s + (idxMap.get(u) ?? 0), 0) / pb.length : idxMap.get(b.id);
        return ba - bb || a.order - b.order;
      });
    }
    idxMap = getRankIndexMap();
    for (let r = maxRank - 1; r >= 0; r--) {
      const list = ranks.get(r) || [];
      list.sort((a, b) => {
        const ca = dagOut.get(a.id);
        const cb = dagOut.get(b.id);
        const ba = ca.length ? ca.reduce((s, v) => s + (idxMap.get(v) ?? 0), 0) / ca.length : idxMap.get(a.id);
        const bb = cb.length ? cb.reduce((s, v) => s + (idxMap.get(v) ?? 0), 0) / cb.length : idxMap.get(b.id);
        return ba - bb || a.order - b.order;
      });
    }
  }

  // 5. Assign coordinates per rank
  const rankPrimarySize = new Array(maxRank + 1).fill(0);
  const rankCrossTotal = new Array(maxRank + 1).fill(0);
  const crossGap = 28;
  const basePrimaryGap = isHoriz ? 56 : 52;

  for (let r = 0; r <= maxRank; r++) {
    const list = ranks.get(r) || [];
    let sumCross = 0;
    let maxPrim = 0;
    list.forEach((n, idx) => {
      const prim = isHoriz ? n.w : n.h;
      const cross = isHoriz ? n.h : n.w;
      if (prim > maxPrim) maxPrim = prim;
      sumCross += cross + (idx > 0 ? crossGap : 0);
    });
    rankPrimarySize[r] = maxPrim;
    rankCrossTotal[r] = sumCross;
  }

  const gapAfterRank = new Array(maxRank + 1).fill(basePrimaryGap);
  for (const e of graph.edges) {
    if (!e.label) continue;
    const u = nodeById.get(e.from);
    const v = nodeById.get(e.to);
    if (!u || !v) continue;
    const rMin = Math.min(u.rank, v.rank);
    const lblSize = isHoriz ? measureTextWidth(e.label, { fontSize: 12 }) + 26 : 36;
    if (gapAfterRank[rMin] < lblSize + 18) {
      gapAfterRank[rMin] = lblSize + 18;
    }
  }

  const rankStart = new Array(maxRank + 1).fill(0);
  const rankOrder = dir === "RL" || dir === "BT" ? Array.from({ length: maxRank + 1 }, (_, i) => maxRank - i) : Array.from({ length: maxRank + 1 }, (_, i) => i);
  let cursor = 0;
  for (const r of rankOrder) {
    rankStart[r] = cursor;
    cursor += rankPrimarySize[r] + (r !== rankOrder[rankOrder.length - 1] ? gapAfterRank[r] : 0);
  }

  const maxCrossSpan = Math.max(120, ...rankCrossTotal);
  for (let r = 0; r <= maxRank; r++) {
    const list = ranks.get(r) || [];
    let crossCursor = (maxCrossSpan - rankCrossTotal[r]) / 2;
    for (const n of list) {
      const prim = isHoriz ? n.w : n.h;
      const cross = isHoriz ? n.h : n.w;
      const primPos = rankStart[r] + (rankPrimarySize[r] - prim) / 2;
      if (isHoriz) {
        n.x = primPos;
        n.y = crossCursor;
      } else {
        n.x = crossCursor;
        n.y = primPos;
      }
      crossCursor += cross + crossGap;
    }
  }

  // 6. Subgraph boxes
  const subBoxes = [];
  for (const sg of graph.subgraphs) {
    const members = Array.from(sg.nodeIds)
      .map((id) => nodeById.get(id))
      .filter(Boolean);
    if (!members.length) continue;
    const x1 = Math.min(...members.map((m) => m.x)) - 18;
    const y1 = Math.min(...members.map((m) => m.y)) - 34;
    const titleW = measureTextWidth(sg.title, { bold: true, fontSize: 12 }) + 32;
    const x2 = Math.max(x1 + titleW, ...members.map((m) => m.x + m.w + 18));
    const y2 = Math.max(...members.map((m) => m.y + m.h + 18));
    subBoxes.push({ id: sg.id, title: sg.title, x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
  }

  // 7. Route edges cleanly and measure full bounding box
  const laidEdges = [];
  for (let idx = 0; idx < graph.edges.length; idx++) {
    const e = graph.edges[idx];
    const u = nodeById.get(e.from);
    const v = nodeById.get(e.to);
    if (!u || !v) continue;

    const uCx = u.x + u.w / 2;
    const uCy = u.y + u.h / 2;
    const vCx = v.x + v.w / 2;
    const vCy = v.y + v.h / 2;

    let sx, sy, ex, ey, c1x, c1y, c2x, c2y, lx, ly;
    const isBack = backEdgeSet.has(idx) || u.id === v.id || (u.rank === v.rank && u.id !== v.id);

    if (u.id === v.id) {
      sx = u.x + u.w;
      sy = uCy - 8;
      ex = u.x + u.w;
      ey = uCy + 8;
      c1x = sx + 54;
      c1y = sy - 34;
      c2x = ex + 54;
      c2y = ey + 34;
      lx = sx + 48;
      ly = uCy;
    } else if (isBack) {
      if (isHoriz) {
        const arcTop = Math.min(u.y, v.y) - 34;
        sx = uCx;
        sy = u.y;
        ex = vCx;
        ey = v.y;
        c1x = sx;
        c1y = arcTop;
        c2x = ex;
        c2y = arcTop;
        lx = (sx + ex) / 2;
        ly = arcTop + 8;
      } else {
        const arcRight = Math.max(u.x + u.w, v.x + v.w) + 40;
        sx = u.x + u.w;
        sy = uCy;
        ex = v.x + v.w;
        ey = vCy;
        c1x = arcRight;
        c1y = sy;
        c2x = arcRight;
        c2y = ey;
        lx = arcRight - 6;
        ly = (sy + ey) / 2;
      }
    } else if (isHoriz) {
      const goRight = dir !== "RL";
      sx = goRight ? u.x + u.w : u.x;
      sy = uCy;
      ex = goRight ? v.x : v.x + v.w;
      ey = vCy;
      const dx = Math.abs(ex - sx) * 0.48;
      c1x = goRight ? sx + dx : sx - dx;
      c1y = sy;
      c2x = goRight ? ex - dx : ex + dx;
      c2y = ey;
      lx = (sx + ex) / 2;
      ly = (sy + ey) / 2;
    } else {
      const goDown = dir !== "BT";
      sx = uCx;
      sy = goDown ? u.y + u.h : u.y;
      ex = vCx;
      ey = goDown ? v.y : v.y + v.h;
      const dy = Math.abs(ey - sy) * 0.48;
      c1x = sx;
      c1y = goDown ? sy + dy : sy - dy;
      c2x = ex;
      c2y = goDown ? ey - dy : ey + dy;
      lx = (sx + ex) / 2;
      ly = (sy + ey) / 2;
    }

    const labelW = e.label ? Math.ceil(measureTextWidth(e.label, { fontSize: 12 }) + 16) : 0;
    laidEdges.push({
      ...e,
      sx,
      sy,
      ex,
      ey,
      c1x,
      c1y,
      c2x,
      c2y,
      lx,
      ly,
      labelW,
      labelH: e.label ? 22 : 0,
    });
  }

  // 8. Compute tight overall bounds & normalize with padding
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expand = (x, y) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const n of nodes) {
    expand(n.x, n.y);
    expand(n.x + n.w, n.y + n.h);
  }
  for (const sg of subBoxes) {
    expand(sg.x, sg.y);
    expand(sg.x + sg.w, sg.y + sg.h);
  }
  for (const ed of laidEdges) {
    expand(ed.sx, ed.sy);
    expand(ed.ex, ed.ey);
    expand(ed.c1x, ed.c1y);
    expand(ed.c2x, ed.c2y);
    if (ed.label) {
      expand(ed.lx - ed.labelW / 2 - 4, ed.ly - ed.labelH / 2 - 4);
      expand(ed.lx + ed.labelW / 2 + 4, ed.ly + ed.labelH / 2 + 4);
    }
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 200;
    maxY = 100;
  }

  const pad = 24;
  const ox = pad - minX;
  const oy = pad - minY;
  for (const n of nodes) {
    n.x += ox;
    n.y += oy;
  }
  for (const sg of subBoxes) {
    sg.x += ox;
    sg.y += oy;
  }
  for (const ed of laidEdges) {
    ed.sx += ox;
    ed.sy += oy;
    ed.ex += ox;
    ed.ey += oy;
    ed.c1x += ox;
    ed.c1y += oy;
    ed.c2x += ox;
    ed.c2y += oy;
    ed.lx += ox;
    ed.ly += oy;
  }

  return {
    direction: dir,
    width: Math.ceil(maxX - minX + pad * 2),
    height: Math.ceil(maxY - minY + pad * 2),
    nodes,
    edges: laidEdges,
    subgraphs: subBoxes,
  };
}

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function buildNodeShapeEl(n, fill, stroke, strokeW) {
  const { x, y, w, h, shape } = n;
  const cx = x + w / 2;
  const cy = y + h / 2;
  if (shape === "diamond") {
    return svgEl("polygon", {
      points: `${cx},${y} ${x + w},${cy} ${cx},${y + h} ${x},${cy}`,
      fill,
      stroke,
      "stroke-width": strokeW,
      "stroke-linejoin": "round",
    });
  }
  if (shape === "hexagon") {
    const dx = Math.min(16, w * 0.16);
    return svgEl("polygon", {
      points: `${x + dx},${y} ${x + w - dx},${y} ${x + w},${cy} ${x + w - dx},${y + h} ${x + dx},${y + h} ${x},${cy}`,
      fill,
      stroke,
      "stroke-width": strokeW,
      "stroke-linejoin": "round",
    });
  }
  if (shape === "parallelogram") {
    const skew = Math.min(14, w * 0.14);
    return svgEl("polygon", {
      points: `${x + skew},${y} ${x + w},${y} ${x + w - skew},${y + h} ${x},${y + h}`,
      fill,
      stroke,
      "stroke-width": strokeW,
      "stroke-linejoin": "round",
    });
  }
  if (shape === "asym") {
    const notch = 12;
    return svgEl("polygon", {
      points: `${x},${y} ${x + w},${y} ${x + w},${y + h} ${x},${y + h} ${x + notch},${cy}`,
      fill,
      stroke,
      "stroke-width": strokeW,
      "stroke-linejoin": "round",
    });
  }
  if (shape === "circle" || shape === "doublecircle") {
    const g = svgEl("g");
    const r = Math.min(w, h) / 2;
    g.appendChild(svgEl("circle", { cx, cy, r, fill, stroke, "stroke-width": strokeW }));
    if (shape === "doublecircle") {
      g.appendChild(svgEl("circle", { cx, cy, r: Math.max(8, r - 5), fill: "none", stroke, "stroke-width": 1.25 }));
    }
    return g;
  }
  if (shape === "cylinder") {
    const ry = 8;
    const g = svgEl("g");
    const d = `M ${x} ${y + ry} A ${w / 2} ${ry} 0 0 1 ${x + w} ${y + ry} L ${x + w} ${y + h - ry} A ${w / 2} ${ry} 0 0 1 ${x} ${y + h - ry} Z`;
    g.appendChild(svgEl("path", { d, fill, stroke, "stroke-width": strokeW }));
    g.appendChild(svgEl("ellipse", { cx, cy: y + ry, rx: w / 2, ry, fill, stroke, "stroke-width": strokeW }));
    return g;
  }
  if (shape === "subroutine") {
    const g = svgEl("g");
    g.appendChild(svgEl("rect", { x, y, width: w, height: h, rx: 6, fill, stroke, "stroke-width": strokeW }));
    g.appendChild(svgEl("line", { x1: x + 8, y1: y, x2: x + 8, y2: y + h, stroke, "stroke-width": 1.25 }));
    g.appendChild(svgEl("line", { x1: x + w - 8, y1: y, x2: x + w - 8, y2: y + h, stroke, "stroke-width": 1.25 }));
    return g;
  }
  const rx = shape === "stadium" ? Math.round(h / 2) : shape === "round" ? 14 : 10;
  return svgEl("rect", {
    x,
    y,
    width: w,
    height: h,
    rx,
    fill,
    stroke,
    "stroke-width": strokeW,
  });
}

let _svgUid = 0;

/**
 * Render laid-out flowchart into a responsive, theme-reactive <svg>.
 */
export function renderFlowchartSvg(layout) {
  const uid = ++_svgUid;
  const arrowEndId = `aether-arrow-end-${uid}`;
  const arrowStartId = `aether-arrow-start-${uid}`;
  const gradId = `aether-node-grad-${uid}`;

  const svg = svgEl("svg", {
    xmlns: SVG_NS,
    viewBox: `0 0 ${layout.width} ${layout.height}`,
    width: layout.width,
    height: layout.height,
    class: "aether-mermaid-svg",
    role: "img",
    "aria-label": `Flowchart (${layout.direction})`,
  });
  svg.dataset.naturalWidth = String(layout.width);
  svg.dataset.naturalHeight = String(layout.height);

  const defs = svgEl("defs");
  const markerEnd = svgEl("marker", {
    id: arrowEndId,
    viewBox: "0 0 10 10",
    refX: "8.5",
    refY: "5",
    markerWidth: "7",
    markerHeight: "7",
    orient: "auto",
  });
  markerEnd.appendChild(svgEl("path", { d: "M 0 1.5 L 8.5 5 L 0 8.5 z", fill: "var(--accent)" }));
  defs.appendChild(markerEnd);

  const markerStart = svgEl("marker", {
    id: arrowStartId,
    viewBox: "0 0 10 10",
    refX: "1.5",
    refY: "5",
    markerWidth: "7",
    markerHeight: "7",
    orient: "auto",
  });
  markerStart.appendChild(svgEl("path", { d: "M 10 1.5 L 1.5 5 L 10 8.5 z", fill: "var(--accent)" }));
  defs.appendChild(markerStart);

  const grad = svgEl("linearGradient", { id: gradId, x1: "0%", y1: "0%", x2: "0%", y2: "100%" });
  grad.appendChild(svgEl("stop", { offset: "0%", "stop-color": "var(--bg-elevated)" }));
  grad.appendChild(svgEl("stop", { offset: "100%", "stop-color": "var(--bg-canvas)" }));
  defs.appendChild(grad);
  svg.appendChild(defs);

  // 1. Subgraphs background layer
  for (const sg of layout.subgraphs) {
    const g = svgEl("g", { class: "mermaid-subgraph" });
    g.appendChild(
      svgEl("rect", {
        x: sg.x,
        y: sg.y,
        width: sg.w,
        height: sg.h,
        rx: 12,
        fill: "var(--bg-elevated)",
        "fill-opacity": "0.38",
        stroke: "var(--accent)",
        "stroke-opacity": "0.45",
        "stroke-width": "1.25",
        "stroke-dasharray": "5 4",
      })
    );
    const titleEl = svgEl("text", {
      x: sg.x + 12,
      y: sg.y + 20,
      fill: "var(--accent)",
      "font-size": "12",
      "font-weight": "700",
      "font-family": "-apple-system, BlinkMacSystemFont, 'PingFang TC', 'Noto Sans TC', sans-serif",
    });
    titleEl.textContent = sg.title;
    g.appendChild(titleEl);
    svg.appendChild(g);
  }

  // 2. Edges layer
  for (const ed of layout.edges) {
    const g = svgEl("g", { class: "mermaid-edge" });
    const d = `M ${ed.sx.toFixed(1)} ${ed.sy.toFixed(1)} C ${ed.c1x.toFixed(1)} ${ed.c1y.toFixed(1)}, ${ed.c2x.toFixed(1)} ${ed.c2y.toFixed(1)}, ${ed.ex.toFixed(1)} ${ed.ey.toFixed(1)}`;
    const attrs = {
      d,
      fill: "none",
      stroke: "var(--accent)",
      "stroke-opacity": ed.style === "dotted" ? "0.78" : "0.86",
      "stroke-width": ed.style === "thick" ? "3" : "1.85",
      "stroke-linecap": "round",
    };
    if (ed.style === "dotted") attrs["stroke-dasharray"] = "5 4";
    if (ed.arrowEnd) attrs["marker-end"] = `url(#${arrowEndId})`;
    if (ed.arrowStart) attrs["marker-start"] = `url(#${arrowStartId})`;
    g.appendChild(svgEl("path", attrs));

    if (ed.label) {
      g.appendChild(
        svgEl("rect", {
          x: (ed.lx - ed.labelW / 2).toFixed(1),
          y: (ed.ly - ed.labelH / 2).toFixed(1),
          width: ed.labelW,
          height: ed.labelH,
          rx: 6,
          fill: "var(--bg-canvas)",
          stroke: "var(--border-glass)",
          "stroke-width": "1",
        })
      );
      const t = svgEl("text", {
        x: ed.lx.toFixed(1),
        y: (ed.ly + 4).toFixed(1),
        "text-anchor": "middle",
        fill: "var(--text-secondary)",
        "font-size": "12",
        "font-weight": "500",
        "font-family": "-apple-system, BlinkMacSystemFont, 'PingFang TC', 'Noto Sans TC', sans-serif",
      });
      t.textContent = ed.label;
      g.appendChild(t);
    }
    svg.appendChild(g);
  }

  // 3. Nodes layer
  for (const n of layout.nodes) {
    const g = svgEl("g", { class: "mermaid-node", "data-node-id": n.id });
    const fill = n.style?.fill || `url(#${gradId})`;
    const stroke = n.style?.stroke || "var(--accent)";
    const strokeW = n.style?.["stroke-width"] ? parseFloat(n.style["stroke-width"]) || 1.5 : 1.5;
    const textColor = n.style?.color || "var(--text-primary)";

    const shapeEl = buildNodeShapeEl(n, fill, stroke, strokeW);
    if (!n.style?.stroke) shapeEl.setAttribute("stroke-opacity", "0.68");
    g.appendChild(shapeEl);

    const lineH = 20;
    const totalTextH = n.lines.length * lineH;
    const startY = n.y + (n.h - totalTextH) / 2 + 14.5;
    const cx = n.x + n.w / 2;

    n.lines.forEach((ln, idx) => {
      const isHead = n.lines.length > 1 && idx === 0;
      const t = svgEl("text", {
        x: cx.toFixed(1),
        y: (startY + idx * lineH).toFixed(1),
        "text-anchor": "middle",
        fill: isHead && !n.style?.color ? "var(--accent)" : textColor,
        "font-size": "13.5",
        "font-weight": isHead ? "700" : "500",
        "font-family": "-apple-system, BlinkMacSystemFont, 'PingFang TC', 'Noto Sans TC', sans-serif",
      });
      t.textContent = ln;
      g.appendChild(t);
    });
    svg.appendChild(g);
  }

  return svg;
}

/**
 * Resolve CSS variables and embed numeric width/height so #image-lightbox decodes vector SVG sharply.
 */
export function serializeSvgForLightbox(svgElement) {
  if (!svgElement) return "";
  const clone = svgElement.cloneNode(true);
  const vb = svgElement.viewBox?.baseVal;
  const w = Math.max(100, Math.round(vb?.width || Number(svgElement.dataset.naturalWidth) || 800));
  const h = Math.max(80, Math.round(vb?.height || Number(svgElement.dataset.naturalHeight) || 400));
  clone.setAttribute("xmlns", SVG_NS);
  clone.setAttribute("width", String(w));
  clone.setAttribute("height", String(h));
  clone.setAttribute("viewBox", `0 0 ${w} ${h}`);
  clone.removeAttribute("style");

  const rootStyle = getComputedStyle(document.documentElement);
  const varCache = {
    "--bg-canvas": rootStyle.getPropertyValue("--bg-canvas").trim() || "#0b0e15",
    "--bg-elevated": rootStyle.getPropertyValue("--bg-elevated").trim() || "#151a24",
    "--border-glass": rootStyle.getPropertyValue("--border-glass").trim() || "rgba(255,255,255,0.16)",
    "--accent": rootStyle.getPropertyValue("--accent").trim() || "#64d2ff",
    "--accent-2": rootStyle.getPropertyValue("--accent-2").trim() || "#a78bfa",
    "--text-primary": rootStyle.getPropertyValue("--text-primary").trim() || "#e8edf5",
    "--text-secondary": rootStyle.getPropertyValue("--text-secondary").trim() || "#9aa6b8",
  };

  // Insert solid theme backdrop behind serialized diagram
  const bgRect = document.createElementNS(SVG_NS, "rect");
  bgRect.setAttribute("x", "0");
  bgRect.setAttribute("y", "0");
  bgRect.setAttribute("width", String(w));
  bgRect.setAttribute("height", String(h));
  bgRect.setAttribute("rx", "12");
  bgRect.setAttribute("fill", varCache["--bg-canvas"]);
  clone.insertBefore(bgRect, clone.firstChild);

  let xml = new XMLSerializer().serializeToString(clone);
  xml = xml.replace(/var\((--[a-zA-Z0-9_-]+)\)/g, (_, name) => varCache[name] || rootStyle.getPropertyValue(name).trim() || "#9aa6b8");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
}

/**
 * Scan container and replace Mermaid flowchart <pre><code> blocks with interactive vector wrappers.
 */
export function renderMermaidDiagrams(root, { onOpenLightbox = null, onAfterLayout = null } = {}) {
  if (!root) return;
  const codeNodes = Array.from(root.querySelectorAll("pre > code"));
  for (const codeEl of codeNodes) {
    if (!isFlowchartCode(codeEl)) continue;
    const pre = codeEl.parentElement;
    if (!pre || pre.closest(".mermaid-diagram-wrap")) continue;

    const src = codeEl.textContent || "";
    const graph = parseFlowchart(src);
    if (!graph) continue;

    let activeDir = graph.direction;
    let showingSource = false;

    const wrap = document.createElement("div");
    wrap.className = "mermaid-diagram-wrap no-auto-indent";

    const toolbar = document.createElement("div");
    toolbar.className = "mermaid-toolbar";

    const badge = document.createElement("span");
    badge.className = "mermaid-badge";

    const actions = document.createElement("div");
    actions.className = "mermaid-actions";

    const flipBtn = document.createElement("button");
    flipBtn.type = "button";
    flipBtn.className = "chip mermaid-action-btn";
    flipBtn.dataset.action = "flip-dir";

    const srcBtn = document.createElement("button");
    srcBtn.type = "button";
    srcBtn.className = "chip mermaid-action-btn";
    srcBtn.dataset.action = "toggle-source";
    srcBtn.textContent = "</> 原始碼";

    const zoomBtn = document.createElement("button");
    zoomBtn.type = "button";
    zoomBtn.className = "chip mermaid-action-btn";
    zoomBtn.dataset.action = "zoom";
    zoomBtn.textContent = "⤢ 放大";

    actions.append(flipBtn, srcBtn, zoomBtn);
    toolbar.append(badge, actions);

    const canvas = document.createElement("div");
    canvas.className = "mermaid-canvas";

    const sourcePre = pre.cloneNode(true);
    sourcePre.className = "mermaid-source hidden";

    let currentSvg = null;
    const draw = () => {
      const laid = layoutFlowchart(graph, activeDir);
      currentSvg = renderFlowchartSvg(laid);
      currentSvg.addEventListener("click", (e) => {
        if (!onOpenLightbox) return;
        e.preventDefault();
        e.stopPropagation();
        const dataUrl = serializeSvgForLightbox(currentSvg);
        if (dataUrl) onOpenLightbox(dataUrl, `流程圖 (${activeDir})`);
      });
      canvas.replaceChildren(currentSvg);
      badge.textContent = `FLOWCHART · ${activeDir}`;
      flipBtn.textContent = activeDir === "LR" || activeDir === "RL" ? "⇅ 切換縱向" : "⇄ 切換橫向";
    };

    draw();

    flipBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      activeDir = activeDir === "LR" || activeDir === "RL" ? "TD" : "LR";
      draw();
      if (onAfterLayout) onAfterLayout();
    });

    srcBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      showingSource = !showingSource;
      sourcePre.classList.toggle("hidden", !showingSource);
      canvas.classList.toggle("hidden", showingSource);
      srcBtn.classList.toggle("is-active", showingSource);
      if (onAfterLayout) onAfterLayout();
    });

    zoomBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (onOpenLightbox && currentSvg) {
        const dataUrl = serializeSvgForLightbox(currentSvg);
        if (dataUrl) onOpenLightbox(dataUrl, `流程圖 (${activeDir})`);
      }
    });

    wrap.append(toolbar, canvas, sourcePre);
    pre.replaceWith(wrap);
  }
}

/**
 * Proportionally fit rendered Mermaid SVGs to active container bounds without clipping.
 */
export function fitMermaidDiagrams(root, { mode = "scroll", maxW = 0, maxH = 0 } = {}) {
  if (!root) return;
  for (const wrap of root.querySelectorAll(".mermaid-diagram-wrap")) {
    const canvas = wrap.querySelector(".mermaid-canvas");
    const svg = canvas?.querySelector("svg.aether-mermaid-svg");
    if (!canvas || !svg) continue;

    svg.style.width = "";
    svg.style.height = "";
    svg.style.maxWidth = "";
    svg.style.maxHeight = "";
    canvas.style.overflowX = "";

    const nw = Number(svg.dataset.naturalWidth) || 800;
    const nh = Number(svg.dataset.naturalHeight) || 400;
    if (!nw || !nh) continue;

    if (mode === "scroll") {
      const availW = Math.max(240, Math.floor((canvas.clientWidth || maxW || 720) - 4));
      const viewH = Math.max(360, Math.floor((maxH || window.innerHeight - 180) - 56));
      const widthScale = availW / nw;
      if (widthScale >= 0.52) {
        // Avoid blowing narrow TD diagrams up 3-4x; keep readable 1.0x-1.25x & fit within viewport height when possible
        const heightCapScale = nh > 340 ? Math.max(0.92, viewH / nh) : 1.25;
        const fitScale = Math.min(widthScale, heightCapScale, 1.25);
        svg.style.width = `${Math.max(180, Math.round(nw * fitScale))}px`;
        svg.style.height = `${Math.max(80, Math.round(nh * fitScale))}px`;
        svg.style.maxWidth = "100%";
        canvas.style.overflowX = "hidden";
      } else {
        // Ultra-wide diagram: keep text legible with horizontal pan inside card
        const legibleW = Math.round(nw * 0.58);
        const legibleH = Math.round(nh * 0.58);
        svg.style.width = `${legibleW}px`;
        svg.style.height = `${legibleH}px`;
        svg.style.maxWidth = "none";
        canvas.style.overflowX = "auto";
      }
    } else if (mode === "split") {
      const availW = Math.max(180, Math.floor(maxW || canvas.clientWidth || 320));
      const s = availW / nw;
      if (s >= 0.45) {
        const fitScale = Math.min(s, 1.15);
        svg.style.width = `${Math.max(140, Math.round(nw * fitScale))}px`;
        svg.style.height = `${Math.max(60, Math.round(nh * fitScale))}px`;
        svg.style.maxWidth = "100%";
        canvas.style.overflowX = "hidden";
      } else {
        const lw = Math.max(availW, Math.round(nw * 0.45));
        svg.style.width = `${lw}px`;
        svg.style.height = `${Math.round(nh * (lw / nw))}px`;
        svg.style.maxWidth = "none";
        canvas.style.overflowX = "auto";
        canvas.scrollLeft = 0;
      }
    } else {
      // Paged, Spread, Vertical-Paged, Vertical-Scroll: fit inside colW x colH without clipping
      const boxW = Math.max(220, Math.floor((maxW || canvas.clientWidth || 680) - 24));
      const boxH = Math.max(180, Math.floor((maxH || 540) - 64));
      const scale = Math.min(boxW / nw, boxH / nh);
      svg.style.width = `${Math.max(120, Math.floor(nw * scale))}px`;
      svg.style.height = `${Math.max(80, Math.floor(nh * scale))}px`;
      svg.style.maxWidth = "100%";
      svg.style.maxHeight = `${boxH}px`;
      canvas.style.overflowX = "hidden";
    }
  }
}
