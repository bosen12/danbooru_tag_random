// 牌系：一張牌放中間，四周是它在規則、引擎、Danbooru 上的關係。只讀，不打任何 API。
// 規則（附帶、互斥）直接用 engine.js 算，跟抽牌時一模一樣；Danbooru 的數字來自 tag_links.json
// （scripts/build_tag_map.py 從全站資料算）。永遠不抽的字和禁用角色一律不顯示。
import { indexLexicon, mutexSiblings, applyPin, drawOne, defaultSettings, sanitizeSettings, mulberry32, HEATS } from "./engine.js";
import { HARD_BANNED, artFile, cardSuit } from "./card-art.js";
import { AUDIT_KINDS, REVIEW_DECISIONS, auditRules, auditLine } from "./audit.js";

const $ = (s) => document.querySelector(s);
const stage = $("#stage");
const nodesEl = $("#nodes");
const edgeLayer = $("#edge-layer");
const labelsEl = $("#sector-labels");
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

const SECTORS = {
  up: { label: "上位 · 它帶出的、它是一種的", from: -135, to: -45, cap: 10 },
  down: { label: "下位 · 帶出它的、是它的一種的", from: 45, to: 135, cap: 12 },
  mutex: { label: "同格互斥", side: -1, cap: 24 },
  cos: { label: "Danbooru 常一起標", side: 1, cap: 24 },
};

let data, lex, links, tagIndex, banned, center = null;
let ruleIndex;
const trail = [];

function visible(tag) {
  return !!tag && !banned.has(tag) && lex.byTag.has(tag);
}

function zhOf(tag) {
  return lex.byTag.get(tag)?.zh || data.zh?.[tag] || tag;
}

/** 兩張牌的 Danbooru 數字：{cos, ab: P(b|a), ba: P(a|b)}；兩邊清單都沒有就 null（多半是 < 2% 或不在前幾名）。 */
function pair(a, b) {
  const ia = tagIndex.get(a), ib = tagIndex.get(b);
  if (ia == null || ib == null) return null;
  const la = links.get(ia);
  if (la && la.has(ib)) return la.get(ib);
  const lb = links.get(ib);
  if (lb && lb.has(ia)) {
    const r = lb.get(ia);
    return { cos: r.cos, ab: r.ba, ba: r.ab };
  }
  return null;
}

function posts(tag) {
  const i = tagIndex.get(tag);
  return i == null ? -1 : data._links.posts[i];
}

// 兩端共用同一條規則；同一對牌可以同時有 bind 和 implies。
function indexRules(items) {
  const up = new Map(), down = new Map();
  function append(index, tag, edge) {
    if (!index.has(tag)) index.set(tag, []);
    index.get(tag).push(edge);
  }
  for (const item of items) {
    if (!visible(item.tag)) continue;
    const targets = new Map();
    for (const rel of ["implies", "bind", "kin"]) {
      for (const target of item[rel] || []) {
        if (target === item.tag || !visible(target)) continue;
        if (!targets.has(target)) {
          const edge = { source: item.tag, target, types: [] };
          targets.set(target, edge);
          append(up, item.tag, edge);
          append(down, target, edge);
        }
        const types = targets.get(target).types;
        if (!types.includes(rel)) types.push(rel);
      }
    }
  }
  for (const list of down.values()) {
    list.sort((a, b) => Number(a.types[0] === "kin") - Number(b.types[0] === "kin")
      || posts(b.source) - posts(a.source) || zhOf(a.source).localeCompare(zhOf(b.source)));
  }
  return { up, down };
}

/** 中間這張的四個方位。 */
function relations(tag) {
  const seen = new Set([tag]);
  const take = (list, rel) => list.filter((t) => visible(t) && !seen.has(t)).map((t) => (seen.add(t), { tag: t, rel }));
  function neighbors(edges, endpoint) {
    return (edges || []).map((rule) => {
      const other = rule[endpoint];
      seen.add(other);
      return { tag: other, rel: rule.types[0], rule };
    });
  }
  const up = neighbors(ruleIndex.up.get(tag), "target");
  const down = neighbors(ruleIndex.down.get(tag), "source");
  // 同格互斥：隔代的（同一條附帶鏈）固定在最前；其餘照 cos —— 兩邊都常一起標才高，
  // 「規則說互斥、Danbooru 卻常一起出現」的浮上來。單邊比例會讓細款式（必標父牌）永遠排第一。
  const mx = mutexSiblings(lex, tag).filter(visible);
  const gen = new Set(mx.filter((t) => lineage(tag, t)));
  const cosOf = (t) => pair(tag, t)?.cos ?? -1;
  mx.sort((a, b) => gen.has(b) - gen.has(a) || cosOf(b) - cosOf(a) || posts(b) - posts(a));
  const mutex = take(mx, "mutex");
  const ti = tagIndex.get(tag);
  const rel = [...(links.get(ti) || new Map()).entries()]
    .map(([j, r]) => ({ t: data._links.tags[j], r }))
    .filter(({ t }) => visible(t) && !seen.has(t))
    .sort((a, b) => b.r.cos - a.r.cos);
  const cos = take(rel.map((x) => x.t), "cos");
  return { up, down, mutex, cos };
}

/* ---------- 版面：每個方位沿著橢圓一圈一圈往外排 ---------- */

const NODE_W = 92, NODE_H = 132, GAP = 14;

function layout(groups, W, H) {
  const cx = W / 2, cy = H / 2;
  const rx0 = Math.min(W * 0.27, 360), ry0 = Math.min(H * 0.3, 250);
  const out = [];
  const overflow = {};
  // 已經佔用的地方：中間那張（牌＋字），之後每放一張就加進來，任何兩張都不重疊。
  const taken = [{ x: cx, y: cy, w: 196 + GAP * 2, h: 300 + GAP * 2 }];
  for (const [key, list] of Object.entries(groups)) {
    const sec = SECTORS[key];
    let rest = list.slice(0, sec.cap);
    overflow[key] = list.length - rest.length;
    if (sec.side) {
      // 左右兩邊空間是長方形：一欄一欄往外排，單雙欄錯開半格，看起來不像表格
      const pts = sideSlots(cx, cy, sec.side, W, H, taken);
      const n = Math.min(rest.length, pts.length);
      for (let i = 0; i < n; i++) {
        const p = pts[i];
        out.push({ ...rest[i], key, x: p.x, y: p.y, ring: p.col });
        taken.push({ x: p.x, y: p.y, w: NODE_W + GAP, h: NODE_H + GAP });
      }
      overflow[key] += rest.length - n;
      continue;
    }
    let ring = 0;
    while (rest.length && ring < 5) {
      const k = 1 + ring * 0.36;
      const pts = arcSlots(cx, cy, rx0 * k, ry0 * k, sec.from, sec.to, W, H, taken);
      const n = Math.min(rest.length, pts.length);
      if (n) {
        // 這一圈放 n 張，平均分在可用的位置上（從中間往兩邊）
        // 從正中間往兩邊發：排第一的貼在中間那張正上方／正下方，張數少就聚在中間
        const spots = [...pts].sort((a, b) => Math.abs(a.x - cx) - Math.abs(b.x - cx) || a.x - b.x).slice(0, n);
        for (let i = 0; i < n; i++) {
          const p = spots[i];
          out.push({ ...rest[i], key, x: p.x, y: p.y, ring });
          taken.push({ x: p.x, y: p.y, w: NODE_W + GAP, h: NODE_H + GAP });
        }
        rest = rest.slice(n);
      }
      ring++;
    }
    overflow[key] += rest.length;
  }
  return { cx, cy, nodes: out, overflow };
}

/** 左（side=-1）或右（side=1）邊：從中間那張旁邊開始，一欄一欄往外，每欄從中線往上下長。 */
function sideSlots(cx, cy, side, W, H, taken) {
  const pts = [];
  const pad = 10, band = 34;
  const hit = (x, y, r) => Math.abs(x - r.x) * 2 < NODE_W + r.w && Math.abs(y - r.y) * 2 < NODE_H + r.h;
  const stepX = NODE_W + GAP + 6, stepY = NODE_H + GAP;
  for (let col = 0; col < 12; col++) {
    const x = cx + side * (98 + GAP * 3 + NODE_W / 2 + col * stepX);
    if (x - NODE_W / 2 < pad || x + NODE_W / 2 > W - pad) break;
    const shift = col % 2 ? stepY / 2 : 0;
    const ys = [];
    for (let k = 0; k < 12; k++) {
      ys.push(cy + shift + k * stepY);
      if (k) ys.push(cy + shift - k * stepY);
    }
    for (const y of ys.sort((a, b) => Math.abs(a - cy) - Math.abs(b - cy))) {
      if (y - NODE_H / 2 < band || y + NODE_H / 2 > H - band) continue;
      if (taken.some((r) => hit(x, y, r))) continue;
      pts.push({ x, y, col });
    }
  }
  return pts;
}

/** 一段橢圓弧上，彼此間距夠、整張牌放得進畫面的位置。 */
function arcSlots(cx, cy, rx, ry, from, to, W, H, taken) {
  const pts = [];
  const samples = 480;
  const pad = 10, band = 34; // 上下留一條給方位標題
  const hit = (x, y, r) => Math.abs(x - r.x) * 2 < NODE_W + r.w && Math.abs(y - r.y) * 2 < NODE_H + r.h;
  // 從弧的正中間開始，往兩邊交替取點：第一個位置一定在正中間，兩邊對稱
  const order = [samples / 2];
  for (let k = 1; k <= samples / 2; k++) order.push(samples / 2 - k, samples / 2 + k);
  for (const s of order) {
    const a = ((from + (to - from) * (s / samples)) * Math.PI) / 180;
    const x = cx + rx * Math.cos(a), y = cy + ry * Math.sin(a);
    if (x - NODE_W / 2 < pad || x + NODE_W / 2 > W - pad || y - NODE_H / 2 < band || y + NODE_H / 2 > H - band) continue;
    if (taken.some((r) => hit(x, y, r))) continue;
    if (pts.some((p) => hit(x, y, { x: p.x, y: p.y, w: NODE_W + GAP, h: NODE_H + GAP }))) continue;
    pts.push({ x, y });
  }
  return pts;
}

/* ---------- 畫 ---------- */

function art(tag, cls) {
  const img = new Image();
  img.className = cls;
  img.alt = "";
  img.decoding = "async";
  img.loading = "lazy";
  img.src = "cards/thumb/" + artFile(tag);
  img.onerror = () => {
    const f = document.createElement("span");
    f.className = cls + " art-none";
    f.textContent = zhOf(tag).slice(0, 2);
    img.replaceWith(f);
  };
  return img;
}

function suitVar(tag) {
  const s = cardSuit(lex.byTag.get(tag));
  return s ? `var(--suit-${s})` : "var(--color-muted)";
}

function pct(x) {
  if (x == null || x < 0) return "—";
  const v = x / 10;
  return v >= 10 ? Math.round(v) + "%" : v.toFixed(1).replace(/\.0$/, "") + "%";
}

function nodeEl(n) {
  const el = document.createElement("button");
  el.type = "button";
  el.className = `node rel-${n.rel} sec-${n.key}`;
  el.style.setProperty("--suit", suitVar(n.tag));
  el.dataset.tag = n.tag;
  el.appendChild(art(n.tag, "art"));
  if (n.rule) {
    const label = document.createElement("span");
    label.className = "rule-label";
    label.textContent = ruleLabel(n.rule);
    el.appendChild(label);
    el.title = ruleDescription(n.rule);
  }
  const p = pair(center, n.tag);
  if (p) {
    const b = document.createElement("b");
    b.className = "share";
    b.textContent = pct(p.ab);
    if (n.rel === "mutex" && Math.max(p.ab, p.ba) >= 100) b.classList.add("hot");
    el.appendChild(b);
  }
  if (n.rel === "mutex" && lineage(center, n.tag)) {
    // 隔代父子：規則上是同一條附帶鏈，引擎卻當同格互斥（只認直接父子）
    const g = document.createElement("i");
    g.className = "gen";
    g.textContent = "隔代";
    el.appendChild(g);
  }
  const zh = document.createElement("span");
  zh.className = "zh";
  zh.textContent = zhOf(n.tag);
  const en = document.createElement("span");
  en.className = "en";
  en.textContent = n.tag;
  el.append(zh, en);
  el.addEventListener("mouseenter", () => { if (!hoverHeld) showDetail(n); });
  el.addEventListener("focus", () => showDetail(n));
  el.addEventListener("click", () => go(n.tag, el));
  return el;
}

function centerEl(tag) {
  const el = document.createElement("div");
  el.className = "center-card";
  el.style.setProperty("--suit", suitVar(tag));
  el.appendChild(art(tag, "art"));
  const it = lex.byTag.get(tag);
  const zh = document.createElement("strong");
  zh.textContent = zhOf(tag);
  const en = document.createElement("span");
  en.className = "en";
  en.textContent = tag;
  el.append(zh, en);
  if (it.blocks && it.blocks.length) {
    const r = document.createElement("span");
    r.className = "blocks";
    r.textContent = "保留格 " + it.blocks.join("、");
    el.appendChild(r);
  }
  return el;
}

function edgePath(cx, cy, x, y, key) {
  // 從中間那張的邊緣出發，微微彎向外側
  const dx = x - cx, dy = y - cy;
  const len = Math.hypot(dx, dy) || 1;
  const sx = cx + (dx / len) * 96, sy = cy + (dy / len) * 126;
  const ex = x - (dx / len) * 50, ey = y - (dy / len) * 70;
  const bend = key === "cos" || key === "mutex" ? 0.12 : 0.08;
  const mx = (sx + ex) / 2 - dy * bend, my = (sy + ey) / 2 + dx * bend;
  return { d: `M${sx.toFixed(1)} ${sy.toFixed(1)} Q${mx.toFixed(1)} ${my.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`, sx, sy, ex, ey };
}

function drawEdges(L, delay) {
  edgeLayer.replaceChildren();
  const NS = "http://www.w3.org/2000/svg";
  L.nodes.forEach((n, i) => {
    const { d } = edgePath(L.cx, L.cy, n.x, n.y, n.key);
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", d);
    p.setAttribute("class", `edge rel-${n.rel} sec-${n.key}`);
    p.dataset.tag = n.tag;
    if (n.rel === "implies" || n.rel === "bind") {
      // 上位：中間 → 它；下位：它 → 中間（箭頭都指向「被帶出來的」）
      if (n.key === "up") p.setAttribute("marker-end", "url(#arrow-out)");
      else p.setAttribute("marker-start", "url(#arrow-in)");
    }
    if (n.key === "cos") {
      const c = pair(center, n.tag)?.cos || 0;
      p.style.strokeWidth = (0.8 + Math.sqrt(c / 1000) * 7).toFixed(2);
    }
    edgeLayer.appendChild(p);
    if (!reduced) {
      const len = p.getTotalLength();
      p.style.strokeDasharray = n.rel === "kin" ? "" : `${len}`;
      if (n.rel !== "kin") {
        p.animate([{ strokeDashoffset: len }, { strokeDashoffset: 0 }], {
          duration: 620, delay: delay + i * 14, easing: "cubic-bezier(.2,.7,.2,1)", fill: "backwards",
        }).finished.then(() => { p.style.strokeDasharray = ""; }, () => {});
      } else {
        p.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: delay + i * 14, fill: "backwards" });
      }
    }
  });
}

function drawLabels(L, W, H) {
  labelsEl.replaceChildren();
  for (const [key, sec] of Object.entries(SECTORS)) {
    const count = L.nodes.filter((n) => n.key === key).length + (L.overflow[key] || 0);
    if (!count) continue;
    const el = document.createElement("div");
    el.className = `sector-label sec-${key}`;
    // 固定在四個邊：上位在上、下位在下、互斥在左上、Danbooru 在右上
    const pos = { up: [W / 2, 17], down: [W / 2, H - 17], mutex: [16, 17], cos: [W - 16, 17] }[key];
    el.style.left = pos[0] + "px";
    el.style.top = pos[1] + "px";
    const t = document.createElement("span");
    t.textContent = sec.label;
    const c = document.createElement("em");
    c.textContent = count;
    el.append(t, c);
    if (L.overflow[key]) {
      const more = document.createElement("button");
      more.type = "button";
      more.textContent = `+${L.overflow[key]} 張`;
      more.addEventListener("click", () => showMore(key));
      el.appendChild(more);
    }
    labelsEl.appendChild(el);
  }
}

let current = null; // { L, groups }

function render(tag, fromEl) {
  const W = stage.clientWidth, H = stage.clientHeight;
  const groups = relations(tag);
  const L = layout(groups, W, H);
  current = { L, groups, tag };
  const old = [...nodesEl.children];
  const fromRect = fromEl ? fromEl.getBoundingClientRect() : null;
  const stageRect = stage.getBoundingClientRect();

  // 舊的散開淡出
  for (const el of old) {
    if (reduced || el === fromEl) { el.remove(); continue; }
    el.style.pointerEvents = "none";
    el.style.zIndex = "1";
    el.animate([{ opacity: 1 }, { opacity: 0, scale: 0.84, filter: "blur(6px)" }],
      { duration: 360, easing: "cubic-bezier(.4,0,.6,1)", fill: "forwards" })
      .finished.then(() => el.remove(), () => el.remove());
  }

  const wrap = document.createElement("div");
  wrap.className = "center-wrap";
  wrap.style.left = L.cx + "px";
  wrap.style.top = L.cy + "px";
  wrap.appendChild(centerEl(tag));
  nodesEl.appendChild(wrap);
  const base = old.length && !reduced ? 260 : 0;
  if (!reduced) {
    if (fromRect) {
      // 點的那張飛到中間、放大
      const fx = fromRect.left + fromRect.width / 2 - stageRect.left - L.cx;
      const fy = fromRect.top + fromRect.height / 2 - stageRect.top - L.cy;
      wrap.animate([{ transform: `translate(${fx}px, ${fy}px) scale(.42)`, opacity: 0.6 }, { transform: "translate(0,0) scale(1)", opacity: 1 }],
        { duration: 640, easing: "cubic-bezier(.16,.84,.24,1)", fill: "backwards" });
    } else {
      wrap.animate([{ transform: "scale(.9)", opacity: 0, filter: "blur(8px)" }, { transform: "scale(1)", opacity: 1, filter: "blur(0)" }],
        { duration: 700, easing: "cubic-bezier(.16,.84,.24,1)", fill: "backwards" });
    }
  }

  L.nodes.forEach((n, i) => {
    const el = nodeEl(n);
    el.style.left = n.x + "px";
    el.style.top = n.y + "px";
    nodesEl.appendChild(el);
    if (!reduced) {
      const dx = L.cx - n.x, dy = L.cy - n.y;
      el.animate([{ transform: `translate(calc(-50% + ${dx * 0.55}px), calc(-50% + ${dy * 0.55}px)) scale(.6)`, opacity: 0 },
        { transform: "translate(-50%, -50%) scale(1)", opacity: 1 }],
      { duration: 640, delay: base + 60 + i * 16, easing: "cubic-bezier(.16,.84,.24,1)", fill: "backwards" });
    }
  });
  drawEdges(L, base + 140);
  drawLabels(L, W, H);
  showInfo(tag);
  hideDetail();
  $("#more").hidden = true;
}

/* ---------- 側欄 ---------- */

function row(dl, k, v) {
  if (v == null || v === "" || (Array.isArray(v) && !v.length)) return;
  const d = document.createElement("div");
  const dt = document.createElement("dt");
  dt.textContent = k;
  const dd = document.createElement("dd");
  dd.textContent = Array.isArray(v) ? v.join("、") : String(v);
  d.append(dt, dd);
  dl.appendChild(d);
}

function showInfo(tag) {
  const it = lex.byTag.get(tag);
  const box = $("#info");
  box.replaceChildren();
  const h = document.createElement("h2");
  h.textContent = zhOf(tag);
  const en = document.createElement("p");
  en.className = "en";
  en.textContent = tag;
  const dl = document.createElement("dl");
  dl.className = "facts";
  row(dl, "區塊", `${it.section} · ${data.groupZh?.[it.group] || it.group}`);
  row(dl, "互斥格", it._mx || [it.mutex].filter(Boolean));
  row(dl, "保留格", it.blocks);
  row(dl, "時代", it.era);
  row(dl, "尺度", it.heat);
  row(dl, "限定", it.gate !== "any" ? it.gate : null);
  row(dl, "層", it.layer !== "normal" ? it.layer : null);
  const n = posts(tag);
  row(dl, "Danbooru", n >= 0 ? n.toLocaleString() + " 張圖" : "資料集對不上");
  box.append(h, en, dl);
}

const chains = new Map();
/** 這張一路帶出的牌（implies、bind 照著走到底，不含親戚）。 */
function chainOf(tag) {
  if (chains.has(tag)) return chains.get(tag);
  const out = new Set();
  const q = [tag];
  while (q.length) {
    const it = lex.byTag.get(q.pop());
    for (const d of [...(it?.implies || []), ...(it?.bind || [])]) if (!out.has(d)) { out.add(d); q.push(d); }
  }
  chains.set(tag, out);
  return out;
}

/** a、b 在同一條附帶鏈上（隔幾代都算）就回那條路，例如 ["pom pom beanie", "beanie", "hat"]。 */
function lineage(a, b) {
  const path = (from, to) => {
    const prev = new Map([[from, null]]);
    const q = [from];
    while (q.length) {
      const t = q.shift();
      if (t === to) {
        const out = [];
        for (let x = to; x != null; x = prev.get(x)) out.unshift(x);
        return out;
      }
      const it = lex.byTag.get(t);
      for (const d of [...(it?.implies || []), ...(it?.bind || [])]) if (!prev.has(d)) { prev.set(d, t); q.push(d); }
    }
    return null;
  };
  return path(a, b) || path(b, a);
}

let drawSettings = null;
/** 用這組釘選真的抽兩次（固定 seed、全尺度、限制級），回提示詞裡出現過的字。只算、不打 API。 */
function written(pins) {
  if (!drawSettings) drawSettings = sanitizeSettings({ ...defaultSettings(data), rating: "explicit", heats: [...HEATS] }, data);
  const out = new Set();
  for (const seed of [4101]) {
    try {
      for (const w of drawOne(lex, drawSettings, new Set(pins), new Set(), mulberry32(seed), seed).positive.split(", ")) out.add(w);
    } catch (err) {
      console.warn("draw failed", err);
    }
  }
  return out;
}

function pinResult(a, b) {
  let p = new Set();
  p = applyPin(lex, p, new Set(), a).pinned;
  p = applyPin(lex, p, new Set(), b).pinned;
  return p;
}

const REL_TEXT = {
  implies: "附帶",
  bind: "綁定",
  kin: "親戚",
  mutex: "同格互斥",
  cos: "Danbooru 常一起標（規則沒寫）",
};

function ruleLabel(rule) {
  return rule.types.map((rel) => REL_TEXT[rel]).join("・");
}

function ruleDescription(rule) {
  return `${ruleLabel(rule)}　${zhOf(rule.source)} → ${zhOf(rule.target)}`;
}

function showDetail(n) {
  const box = $("#detail");
  box.hidden = false;
  box.replaceChildren();
  for (const p of edgeLayer.children) p.classList.toggle("lit", p.dataset.tag === n.tag);
  for (const el of nodesEl.querySelectorAll(".node")) el.classList.toggle("lit", el.dataset.tag === n.tag);
  const h = document.createElement("h3");
  h.textContent = n.rule ? ruleDescription(n.rule) : `${REL_TEXT[n.rel]}　${zhOf(center)} ↔ ${zhOf(n.tag)}`;
  box.appendChild(h);
  const line = n.rel === "mutex" && lineage(center, n.tag);
  if (line) {
    const s = document.createElement("p");
    s.className = "hint gen-hint";
    s.textContent = `隔代附帶：${line.map(zhOf).join(" → ")}。引擎只把直接父子當同一件事，隔代的仍算同格互斥，釘子孫也不會寫出同格的祖先。`;
    box.appendChild(s);
  }
  const p = pair(center, n.tag);
  const nums = document.createElement("div");
  nums.className = "nums";
  const cell = (k, v, hint) => {
    const d = document.createElement("div");
    const b = document.createElement("b");
    b.textContent = v;
    const s = document.createElement("span");
    s.textContent = k;
    d.title = hint;
    d.append(b, s);
    nums.appendChild(d);
  };
  cell("cos", p ? (p.cos / 1000).toFixed(3) : "—", "同時標兩張的圖 ÷ √(兩張各自的圖數相乘)");
  cell(`有「${zhOf(center)}」的圖也有「${zhOf(n.tag)}」`, p ? pct(p.ab) : "—", "P(那張 | 這張)");
  cell(`有「${zhOf(n.tag)}」的圖也有「${zhOf(center)}」`, p ? pct(p.ba) : "—", "P(這張 | 那張)");
  box.appendChild(nums);
  if (!p) {
    const s = document.createElement("p");
    s.className = "hint";
    s.textContent = "兩邊同標不到 2%，或資料集對不上。";
    box.appendChild(s);
  }
  // 引擎實測：兩種順序一起釘
  const test = document.createElement("div");
  test.className = "pin-test";
  const cap = document.createElement("h4");
  cap.textContent = "一起釘（引擎實測）";
  test.appendChild(cap);
  box.appendChild(test);
  const token = (detailToken = {});
  // 抽一次要一兩百毫秒：先把框畫出來，下一輪再算，滑鼠快速掃過也不卡
  const fill = () => {
    if (token !== detailToken) return;
    for (const [a, b] of [[center, n.tag], [n.tag, center]]) test.appendChild(pinLine(a, b));
  };
  if (reduced) fill();
  else setTimeout(fill, 40);
}

let detailToken = null;
const pinLines = new Map();

function pinLine(a, b) {
  const key = a + "\u0000" + b;
  if (pinLines.has(key)) return pinLines.get(key).cloneNode(true);
  {
    const got = pinResult(a, b);
    const line = document.createElement("p");
    // 不在釘選裡的那張，真的抽一次看提示詞裡有沒有（被留下的牌帶出來就照樣寫出）。
    // 不能只看附帶鏈：同一格的隔代祖先引擎不寫（絨球毛帽 → 毛帽 → 帽子，帽子不會出現）。
    const words = got.has(a) && got.has(b) ? new Set() : written(got);
    const carriedBy = (t) => (words.has(t) ? [...got].find((g) => g !== t && chainOf(g).has(t)) || [...got][0] : null);
    const lost = [a, b].filter((t) => !got.has(t) && !words.has(t));
    const folded = [a, b].filter((t) => !got.has(t) && words.has(t));
    line.className = lost.length ? "bad" : folded.length ? "fold" : "good";
    const order = document.createElement("span");
    order.className = "order";
    order.textContent = `先 ${zhOf(a)}，再 ${zhOf(b)}`;
    const res = document.createElement("span");
    res.className = "res";
    const extra = [...got].filter((t) => t !== a && t !== b && visible(t));
    res.textContent = lost.length
      ? `${lost.map(zhOf).join("、")} 被擠掉，提示詞裡不會有`
      : folded.length
        ? folded.map((t) => `${zhOf(t)} 不算釘選，但由 ${zhOf(carriedBy(t))} 帶出，照樣寫出`).join("；")
        : "兩張都留著" + (extra.length ? `，另外帶出 ${extra.map(zhOf).join("、")}` : "");
    line.append(order, res);
    pinLines.set(key, line);
    return line.cloneNode(true);
  }
}

function hideDetail() {
  $("#detail").hidden = true;
}

function showMore(key) {
  const box = $("#more");
  box.hidden = false;
  box.replaceChildren();
  const h = document.createElement("h3");
  h.textContent = SECTORS[key].label + "（全部）";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "close";
  close.textContent = "收起";
  close.addEventListener("click", () => (box.hidden = true));
  h.appendChild(close);
  box.appendChild(h);
  const ul = document.createElement("ul");
  for (const n of current.groups[key]) {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    const p = pair(center, n.tag);
    b.innerHTML = "";
    const z = document.createElement("span");
    // 方向看區塊標題就知道（上位／下位），每列只寫規則種類和對方，不重複中間那張
    z.textContent = n.rule ? `${ruleLabel(n.rule)}　${zhOf(n.tag)}` : zhOf(n.tag);
    const e = document.createElement("span");
    e.className = "en";
    e.textContent = n.tag;
    const s = document.createElement("b");
    s.textContent = p ? pct(p.ab) : "";
    b.append(z, e, s);
    b.addEventListener("mouseenter", () => showDetail(n));
    b.addEventListener("focus", () => showDetail(n));
    b.addEventListener("click", () => go(n.tag));
    li.appendChild(b);
    ul.appendChild(li);
  }
  box.appendChild(ul);
  box.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
}

function drawTrail() {
  const el = $("#trail");
  el.replaceChildren();
  trail.slice(-14).forEach((t, i, arr) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = zhOf(t);
    b.style.setProperty("--suit", suitVar(t));
    if (i === arr.length - 1) b.setAttribute("aria-current", "true");
    b.addEventListener("click", () => go(t));
    el.appendChild(b);
  });
}

/* ---------- 導航、搜尋 ---------- */

function go(tag, fromEl, push = true) {
  if (!visible(tag) || tag === center) return;
  center = tag;
  if (push) history.pushState({ tag }, "", "#" + encodeURIComponent(tag));
  document.title = `${zhOf(tag)} · 牌系`;
  if (trail[trail.length - 1] !== tag) trail.push(tag);
  drawTrail();
  render(tag, fromEl);
}

let searchList = [];
function setupSearch() {
  searchList = data.tags.filter((t) => visible(t.tag)).map((t) => ({ tag: t.tag, zh: t.zh || "", key: (t.tag + " " + (t.zh || "")).toLowerCase() }));
  const q = $("#q"), ul = $("#suggest");
  let sel = 0, hits = [];
  const paint = () => {
    ul.replaceChildren();
    hits.forEach((h, i) => {
      const li = document.createElement("li");
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", i === sel ? "true" : "false");
      const z = document.createElement("span");
      z.textContent = h.zh || h.tag;
      const e = document.createElement("span");
      e.className = "en";
      e.textContent = h.tag;
      li.append(z, e);
      li.addEventListener("mousedown", (ev) => { ev.preventDefault(); pick(h.tag); });
      ul.appendChild(li);
    });
    ul.hidden = !hits.length;
  };
  const pick = (tag) => { q.value = ""; hits = []; paint(); q.blur(); go(tag); };
  q.addEventListener("input", () => {
    const s = q.value.trim().toLowerCase();
    sel = 0;
    if (!s) { hits = []; return paint(); }
    const score = (h) => (h.tag === s || h.zh === s ? 0 : h.tag.startsWith(s) || h.zh.startsWith(s) ? 1 : 2);
    hits = searchList.filter((h) => h.key.includes(s)).sort((a, b) => score(a) - score(b) || posts(b.tag) - posts(a.tag)).slice(0, 12);
    paint();
  });
  q.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { sel = Math.min(hits.length - 1, sel + 1); paint(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { sel = Math.max(0, sel - 1); paint(); e.preventDefault(); }
    else if (e.key === "Enter" && hits[sel]) pick(hits[sel].tag);
    else if (e.key === "Escape") { q.value = ""; hits = []; paint(); q.blur(); }
  });
  q.addEventListener("blur", () => setTimeout(() => { ul.hidden = true; }, 120));
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && document.activeElement !== q) { e.preventDefault(); q.focus(); }
  });
}

/* ---------- 規則體檢 ---------- */

const AUDIT_SEEN_KEY = "tagmap.audit.seen.v1";
const AUDIT_TAB_KEY = "tagmap.audit.tab.v1";
let audit = null; // auditRules 的結果，第一次打開才算
let auditKind = "mutex";
let auditSeen = new Set();
let auditCloseTimer = 0;

function storeGet(k) {
  try { return localStorage.getItem(k); } catch { return null; }
}
function storeSet(k, v) {
  try { localStorage.setItem(k, v); } catch { /* 私密視窗：只是不記 */ }
}

const auditKey = (kind, r) => `${kind}:${(r.tags || [r.a, r.b]).join("|")}`;

function auditSuggest(kind, r) {
  if (kind === "mutex") return r.suggest === "kin" ? "建議：改成親戚" : "建議：拿掉互斥";
  if (kind === "missing") return "建議：連成親戚";
  if (kind === "weak") return "建議：看要不要留";
  return r.sameZh ? "詞庫重複了" : "這幾張的比例不能信";
}

function miniCard(tag) {
  const c = document.createElement("span");
  c.className = "ar-card";
  c.style.setProperty("--suit", suitVar(tag));
  c.appendChild(art(tag, "art"));
  const t = document.createElement("span");
  t.className = "ar-name";
  const z = document.createElement("span");
  z.textContent = zhOf(tag);
  const e = document.createElement("span");
  e.className = "en";
  e.textContent = tag;
  t.append(z, e);
  c.appendChild(t);
  return c;
}

function bar(v, label) {
  const s = document.createElement("span");
  s.className = "bar";
  s.title = label;
  const track = document.createElement("i");
  track.style.setProperty("--v", v < 0 ? 0 : Math.min(1, v / 1000));
  const b = document.createElement("b");
  b.textContent = v < 0 ? "<2%" : pct(v);
  const small = document.createElement("small");
  small.textContent = label;
  s.append(b, track, small);
  return s;
}

function auditRow(kind, r, i) {
  const li = document.createElement("li");
  li.className = `audit-item k-${kind}`;
  li.dataset.key = auditKey(kind, r);
  if (i < 18) li.style.setProperty("--i", i);
  else li.classList.add("late");
  const row = document.createElement("button");
  row.type = "button";
  row.className = "audit-row";
  const cards = document.createElement("span");
  const tags = r.tags || [r.a, r.b];
  // 兩張：左 ⟷ 右；三張以上（同一個 tag 的一組）：排成格子，不畫連接符號
  cards.className = tags.length === 2 ? "ar-cards pair" : "ar-cards group";
  tags.forEach((t, k) => {
    if (k && tags.length === 2) {
      const link = document.createElement("i");
      link.className = "ar-link";
      link.textContent = kind === "same" ? "=" : kind === "weak" ? "→" : "⟷";
      cards.appendChild(link);
    }
    cards.appendChild(miniCard(t));
  });
  const nums = document.createElement("span");
  nums.className = "ar-nums";
  if (kind === "same") {
    const s = document.createElement("span");
    s.className = "ar-posts";
    s.textContent = `${tags.length} 張牌，同一份 ${r.pa.toLocaleString()} 張圖`;
    nums.appendChild(s);
  } else {
    nums.appendChild(bar(r.ab, `有「${zhOf(r.a)}」的圖也標了「${zhOf(r.b)}」`));
    if (kind !== "weak") nums.appendChild(bar(r.ba, `有「${zhOf(r.b)}」的圖也標了「${zhOf(r.a)}」`));
    else {
      const s = document.createElement("span");
      s.className = "ar-posts";
      s.textContent = `${r.rels.map((x) => REL_TEXT[x]).join("・")}・「${zhOf(r.a)}」${r.pa.toLocaleString()} 張圖`;
      nums.appendChild(s);
    }
  }
  const sug = document.createElement("span");
  sug.className = "ar-suggest";
  sug.textContent = auditSuggest(kind, r);
  if (r.review) {
    // 審過了：換成審查的決定，滑過看理由
    li.classList.add("reviewed", "d-" + r.review.decision);
    sug.textContent = `已審：${REVIEW_DECISIONS[kind]?.[r.review.decision] || r.review.decision}`;
  }
  row.append(cards, nums, sug);
  row.title = auditLine(kind, r, zhOf) + (r.review ? `\n審查（${r.review.by}）：${r.review.reason}` : "");
  row.addEventListener("click", () => openPair(r.a, r.b));
  const seen = document.createElement("button");
  seen.type = "button";
  seen.className = "audit-seen";
  seen.textContent = "看過";
  seen.setAttribute("aria-pressed", String(auditSeen.has(li.dataset.key)));
  li.classList.toggle("seen", auditSeen.has(li.dataset.key));
  seen.addEventListener("click", () => {
    // 看過的變淡、留在原位，再按一次就回來（不補位）
    const on = !auditSeen.has(li.dataset.key);
    if (on) auditSeen.add(li.dataset.key);
    else auditSeen.delete(li.dataset.key);
    storeSet(AUDIT_SEEN_KEY, JSON.stringify([...auditSeen]));
    seen.setAttribute("aria-pressed", String(on));
    li.classList.toggle("seen", on);
    paintAuditTabs();
  });
  li.append(row, seen);
  return li;
}

function paintAuditTabs() {
  const nav = $("#audit-tabs");
  nav.replaceChildren();
  let open = 0;
  for (const [kind, info] of Object.entries(AUDIT_KINDS)) {
    const list = audit[kind];
    // 審過的（rule_audit_review.json）算看過
    const seen = list.filter((r) => r.review || auditSeen.has(auditKey(kind, r))).length;
    open += list.length - seen;
    const b = document.createElement("button");
    b.type = "button";
    b.className = `audit-tab k-${kind}`;
    b.setAttribute("aria-pressed", String(kind === auditKind));
    const name = document.createElement("span");
    name.textContent = info.label;
    const n = document.createElement("em");
    n.textContent = list.length;
    const prog = document.createElement("small");
    const reviewed = list.filter((r) => r.review).length;
    prog.textContent = [reviewed && `已審 ${reviewed}`, seen - reviewed > 0 && `看過 ${seen - reviewed}`].filter(Boolean).join("・");
    const meter = document.createElement("i");
    meter.style.setProperty("--v", list.length ? seen / list.length : 0);
    b.append(name, n, prog, meter);
    b.addEventListener("click", () => {
      if (kind === auditKind) return;
      auditKind = kind;
      storeSet(AUDIT_TAB_KEY, kind);
      paintAuditTabs();
      paintAuditList();
    });
    nav.appendChild(b);
  }
  const c = $("#audit-count");
  c.hidden = false;
  c.textContent = open;
}

function paintAuditList() {
  $("#audit-blurb").textContent = AUDIT_KINDS[auditKind].blurb;
  const ol = $("#audit-list");
  ol.replaceChildren(...audit[auditKind].map((r, i) => auditRow(auditKind, r, i)));
  ol.scrollTop = 0;
  ol.classList.toggle("anim", !reduced);
}

// 從體檢點一列過來時，滑鼠停在原地、底下剛好長出一張牌，會蓋掉要看的那對。滑鼠真的動了才恢復。
let hoverHeld = false;
function holdHover() {
  hoverHeld = true;
  const release = (e) => {
    if (!e.movementX && !e.movementY) return;
    hoverHeld = false;
    removeEventListener("pointermove", release);
  };
  addEventListener("pointermove", release);
}

/** 關掉體檢、攤開 a，再把 b 點亮（b 在四周的話）。 */
function openPair(a, b) {
  closeAudit();
  holdHover();
  if (!visible(a)) return;
  if (a !== center) go(a);
  const groups = current?.groups;
  if (!groups) return;
  for (const [key, list] of Object.entries(groups)) {
    const n = list.find((x) => x.tag === b);
    if (n) {
      showDetail({ ...n, key });
      nodesEl.querySelector(`.node[data-tag="${CSS.escape(b)}"]`)?.scrollIntoView({ block: "nearest" });
      return;
    }
  }
}

function openAudit() {
  const box = $("#audit");
  clearTimeout(auditCloseTimer);
  box.hidden = false;
  box.classList.remove("closing");
  $("#audit-open").setAttribute("aria-expanded", "true");
  if (!audit) {
    $("#audit-blurb").textContent = "體檢中…";
    $("#audit-list").replaceChildren();
    // 先把框畫出來，下一輪再算（整份要幾百毫秒）
    // 審查檔沒有也照算（只是全部顯示待審）
    const review = fetch("rule_audit_review.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
    setTimeout(async () => {
      audit = auditRules({ lex, links: data._links, visible, mutexSiblings, zhOf, review: await review });
      paintAuditTabs();
      paintAuditList();
    }, 30);
  } else {
    paintAuditTabs();
    paintAuditList();
  }
  $("#audit-close").focus({ preventScroll: true });
}

function closeAudit() {
  const box = $("#audit");
  if (box.hidden) return;
  $("#audit-open").setAttribute("aria-expanded", "false");
  if (reduced) { box.hidden = true; return; }
  box.classList.add("closing");
  // 用計時器收尾：背景分頁不跑動畫，等 animationend 會卡住
  auditCloseTimer = setTimeout(() => { box.hidden = true; box.classList.remove("closing"); }, 220);
}

function setupAudit() {
  try { auditSeen = new Set(JSON.parse(storeGet(AUDIT_SEEN_KEY) || "[]")); } catch { auditSeen = new Set(); }
  const tab = storeGet(AUDIT_TAB_KEY);
  if (tab && AUDIT_KINDS[tab]) auditKind = tab;
  $("#audit-open").addEventListener("click", () => ($("#audit").hidden || $("#audit").classList.contains("closing") ? openAudit() : closeAudit()));
  $("#audit-close").addEventListener("click", closeAudit);
  $("#audit-hide").addEventListener("change", (e) => $("#audit").classList.toggle("hide-seen", e.target.checked));
  $("#audit-copy").addEventListener("click", async (e) => {
    if (!audit) return;
    const hide = $("#audit-hide").checked;
    const rows = audit[auditKind].filter((r) => !hide || !auditSeen.has(auditKey(auditKind, r)));
    const text = [`規則體檢・${AUDIT_KINDS[auditKind].label}（${rows.length} 條）`, AUDIT_KINDS[auditKind].blurb, "",
      ...rows.map((r) => "- " + auditLine(auditKind, r, zhOf) + (r.review ? `　→ 已審：${REVIEW_DECISIONS[auditKind]?.[r.review.decision] || r.review.decision}（${r.review.reason}）` : ""))].join("\n");
    const btn = e.currentTarget;
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = `已複製 ${rows.length} 條`;
    } catch {
      btn.textContent = "複製失敗";
    }
    setTimeout(() => (btn.textContent = "複製這一類"), 1600);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#audit").hidden && document.activeElement !== $("#q")) closeAudit();
  });
}

/** 網址沒指定牌：每次隨機一張。只挑 Danbooru 上至少 12 張相關牌的（不會一開場四周空空的）。 */
function randomStart() {
  const pool = data._links.tags.filter((t, i) => visible(t) && (data._links.links[i]?.length || 0) >= 12 * 4);
  const list = pool.length ? pool : searchList.map((h) => h.tag);
  return list[Math.floor(Math.random() * list.length)];
}

async function boot() {
  const [lexData, linkData] = await Promise.all([
    fetch("lexicon.json").then((r) => r.json()),
    fetch("tag_links.json").then((r) => (r.ok ? r.json() : { tags: [], posts: [], links: [] })),
  ]);
  data = lexData;
  data._links = linkData;
  banned = new Set([...HARD_BANNED, ...(data.characterBan || []).map((x) => String(x).toLowerCase())]);
  lex = indexLexicon(data);
  tagIndex = new Map(linkData.tags.map((t, i) => [t, i]));
  ruleIndex = indexRules(lex.byTag.values());
  links = new Map();
  linkData.links.forEach((flat, i) => {
    const m = new Map();
    for (let k = 0; k < flat.length; k += 4) m.set(flat[k], { cos: flat[k + 1], ab: flat[k + 2], ba: flat[k + 3] });
    links.set(i, m);
  });
  $("#loading").remove();
  setupSearch();
  setupAudit();
  // 重新整理＝回首頁，隨機換一張；貼網址、上一頁進來的才照網址上的牌
  const reload = performance.getEntriesByType("navigation")[0]?.type === "reload";
  const asked = reload ? "" : decodeURIComponent(location.hash.slice(1));
  go(visible(asked) ? asked : randomStart(), null, false);
  $("#home").addEventListener("click", (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return; // 新分頁開照瀏覽器原本的
    e.preventDefault();
    let t = randomStart();
    for (let i = 0; i < 5 && t === center; i++) t = randomStart();
    go(t);
  });
  history.replaceState({ tag: center }, "", "#" + encodeURIComponent(center));
  addEventListener("popstate", (e) => { const t = e.state?.tag || decodeURIComponent(location.hash.slice(1)); if (t) go(t, null, false); });
  let rt;
  addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => { const t = center; center = null; go(t, null, false); }, 160); });
}

boot().catch((err) => {
  $("#loading").textContent = "載入失敗：" + err.message;
  console.error(err);
});
