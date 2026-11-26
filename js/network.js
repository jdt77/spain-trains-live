// The railway network: station/segment graph, paths that trains follow between stations, the tycoon-style
// track drawing that goes into the cached map tiles, and the per-frame "delays" lens overlay.
import { rampColor, hexToRgb, rgbStr } from "./format.js";

const BUCKET = 256; // world units per spatial-hash cell for segments

export function prepareNetwork(net) {
  const stations = net.stations;
  const byId = new Map();
  stations.forEach((s, i) => {
    s.idx = i;
    s.edges = [];
    byId.set(s.id, i);
  });
  const edges = net.edges;
  const buckets = new Map();
  edges.forEach((e, k) => {
    e.idx = k;
    const p = Float32Array.from(e.pts);
    e.p = p;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const cum = new Float32Array(p.length / 2);
    for (let i = 0; i < p.length; i += 2) {
      x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]);
      y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]);
      if (i) cum[i / 2] = cum[i / 2 - 1] + Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
    }
    e.cum = cum;
    e.len = cum[cum.length - 1];
    e.bbox = [x0, y0, x1, y1];
    e.cerOnly = e.cer && !e.ld;
    e.nucs = [...new Set(e.lines.map((l) => l.split(":")[0]))];
    stations[e.a].edges.push(k);
    stations[e.b].edges.push(k);
    for (let gx = Math.floor(x0 / BUCKET); gx <= Math.floor(x1 / BUCKET); gx++) {
      for (let gy = Math.floor(y0 / BUCKET); gy <= Math.floor(y1 / BUCKET); gy++) {
        const key = gx + "," + gy;
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(k);
      }
    }
  });
  // adjacency: [neighbour, edge index or -1 for a hidden transfer link, weight]
  const adj = stations.map(() => []);
  for (const e of edges) {
    adj[e.a].push([e.b, e.idx, e.len]);
    adj[e.b].push([e.a, e.idx, e.len]);
  }
  for (const [a, b] of net.links || []) {
    const d = Math.hypot(stations[a].x - stations[b].x, stations[a].y - stations[b].y);
    adj[a].push([b, -1, d]);
    adj[b].push([a, -1, d]);
  }
  // station axis (direction of its busiest segment) for laying out trains standing at its platforms
  for (const s of stations) {
    let best = null;
    for (const k of s.edges) if (!best || edges[k].today > best.today) best = edges[k];
    if (best) {
      const p = best.p;
      const fromA = best.a === s.idx;
      const i = fromA ? 0 : p.length - 2;
      const j = fromA ? Math.min(p.length - 2, 2) : Math.max(0, p.length - 4);
      s.axis = Math.atan2(p[j + 1] - p[i + 1], p[j] - p[i]);
    } else s.axis = 0;
    s.busy = s.ld + s.cer;
  }
  // sections (runs of track between junctions) with a readable name
  for (const sec of net.sections) sec.name = `${stations[sec.a].name} – ${stations[sec.b].name}`;

  const cache = new Map();
  function path(aId, bId) {
    const a = byId.get(aId), b = byId.get(bId);
    if (a == null || b == null) return null;
    if (a === b) return null;
    const key = a + ">" + b;
    if (cache.has(key)) return cache.get(key);
    const res = shortest(a, b);
    cache.set(key, res);
    return res;
  }

  function shortest(a, b) {
    const sa = stations[a], sb = stations[b];
    const direct = Math.hypot(sa.x - sb.x, sa.y - sb.y);
    const limit = direct * 2.2 + 60;
    const dist = new Map([[a, 0]]);
    const prev = new Map();
    const heap = [[0, a]];
    while (heap.length) {
      let bi = 0;
      for (let i = 1; i < heap.length; i++) if (heap[i][0] < heap[bi][0]) bi = i;
      const [d, u] = heap[bi];
      heap[bi] = heap[heap.length - 1];
      heap.pop();
      if (u === b) break;
      if (d > (dist.get(u) ?? Infinity) || d > limit) continue;
      for (const [v, k, w] of adj[u]) {
        const nd = d + w;
        if (nd < (dist.get(v) ?? Infinity) && nd <= limit) {
          dist.set(v, nd);
          prev.set(v, [u, k]);
          heap.push([nd, v]);
        }
      }
    }
    let pts;
    const used = [];
    if (!prev.has(b)) {
      pts = [sa.x, sa.y, sb.x, sb.y];
    } else {
      const chain = [];
      let v = b;
      while (v !== a) {
        const [u, k] = prev.get(v);
        chain.push([u, v, k]);
        v = u;
      }
      chain.reverse();
      pts = [sa.x, sa.y];
      for (const [u, v2, k] of chain) {
        if (k < 0) {
          pts.push(stations[v2].x, stations[v2].y);
          continue;
        }
        used.push(k);
        const e = edges[k];
        const p = e.p;
        const fwd = e.a === u;
        const n = p.length / 2;
        for (let i = 1; i < n; i++) {
          const j = fwd ? i : n - 1 - i;
          pts.push(p[2 * j], p[2 * j + 1]);
        }
      }
    }
    return makePath(pts, used, !prev.has(b));
  }

  return { stations, edges, byId, adj, sections: net.sections, buckets, path, products: net.products, nuclei: net.nuclei, groups: net.groups };
}

export function makePath(arr, edgeIdx = [], straight = true) {
  const p = Float32Array.from(arr);
  const cum = new Float32Array(p.length / 2);
  for (let i = 2; i < p.length; i += 2) cum[i / 2] = cum[i / 2 - 1] + Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
  return { p, cum, len: cum[cum.length - 1], edges: edgeIdx, straight };
}

// Point and heading at arc length s along a path.
export function pointAt(path, s) {
  const { p, cum } = path;
  const n = cum.length;
  if (s <= 0) return [p[0], p[1], Math.atan2(p[3] - p[1], p[2] - p[0])];
  if (s >= path.len) return [p[2 * n - 2], p[2 * n - 1], Math.atan2(p[2 * n - 1] - p[2 * n - 3], p[2 * n - 2] - p[2 * n - 4])];
  let lo = 0, hi = n - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= s) lo = mid;
    else hi = mid;
  }
  const seg = cum[hi] - cum[lo] || 1e-6;
  const t = (s - cum[lo]) / seg;
  const ax = p[2 * lo], ay = p[2 * lo + 1], bx = p[2 * hi], by = p[2 * hi + 1];
  return [ax + (bx - ax) * t, ay + (by - ay) * t, Math.atan2(by - ay, bx - ax)];
}

// Nearest point of a path to (x, y): arc length and distance.
export function projectOnPath(path, x, y) {
  const { p, cum } = path;
  let best = Infinity, bs = 0;
  for (let i = 0; i + 3 < p.length; i += 2) {
    const ax = p[i], ay = p[i + 1], dx = p[i + 2] - ax, dy = p[i + 3] - ay;
    const L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)) : 0;
    const d = Math.hypot(ax + dx * t - x, ay + dy * t - y);
    if (d < best) {
      best = d;
      bs = cum[i / 2] + t * Math.sqrt(L2);
    }
  }
  return { s: bs, d: best };
}

// --- tile overlay: the railway tracks ---------------------------------------------------------------------------
// Tracks change look with zoom: thin lines nationally, ballast + sleepers + two rails up close. High-speed lines
// are pale slab track with a dark casing; conventional lines are brown ballast with wooden sleepers.
export function makeRailOverlay(N, filter) {
  return function drawRails(ctx, sz, x0, y0, x1, y1, dpr) {
    const css = sz / dpr; // css px per world unit
    const k = 1 / css; // world units per css px
    const pad = 30;
    const seen = new Set();
    const list = [];
    for (let gx = Math.floor((x0 - pad) / BUCKET); gx <= Math.floor((x1 + pad) / BUCKET); gx++) {
      for (let gy = Math.floor((y0 - pad) / BUCKET); gy <= Math.floor((y1 + pad) / BUCKET); gy++) {
        for (const idx of N.buckets.get(gx + "," + gy) || []) {
          if (seen.has(idx)) continue;
          seen.add(idx);
          const e = N.edges[idx];
          const b = e.bbox;
          if (b[2] < x0 - pad || b[0] > x1 + pad || b[3] < y0 - pad || b[1] > y1 + pad) continue;
          list.push(e);
        }
      }
    }
    if (!list.length) return;
    const dim = (e) => !filter.edgeVisible(e);
    const kinds = [
      list.filter((e) => e.kind === "narrow"),
      list.filter((e) => e.kind === "conv"),
      list.filter((e) => e.kind === "hs"),
    ];
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    const stroke = (arr, width, color, dash, offset = 0) => {
      if (!arr.length) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(dash || []);
      for (const pass of [false, true]) {
        const sub = arr.filter((e) => dim(e) === pass);
        if (!sub.length) continue;
        ctx.globalAlpha = pass ? 0.22 : 1;
        ctx.beginPath();
        for (const e of sub) {
          const p = offset ? offsetLine(e.p, offset) : e.p;
          ctx.moveTo(p[0], p[1]);
          for (let i = 2; i < p.length; i += 2) ctx.lineTo(p[i], p[i + 1]);
        }
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);
    };
    if (css < 0.3) {
      // national: map-symbol lines
      const [narrow, conv, hs] = kinds;
      const busy = conv.filter((e) => e.today >= 40), quiet = conv.filter((e) => e.today < 40);
      stroke([...conv, ...narrow], 3.0 * k, "rgba(236,226,204,0.20)");
      stroke(narrow, 1.1 * k, "#2b2026");
      stroke(quiet, 1.35 * k, "#1b1510");
      stroke(busy, 1.9 * k, "#1b1510");
      stroke(hs, 3.8 * k, "#120e0b");
      stroke(hs, 2.1 * k, "#e8d6a2");
      return;
    }
    const f = css < 1.1 ? 1 : Math.min(2.6, Math.sqrt(css / 1.1));
    const specs = {
      narrow: { ballast: 3.2, bcol: "#3f342c", ties: 3.8, tcol: "#21170f", tdash: [0.8, 2.0], gauge: 0.65, rail: 0.7, rcol: "#a9a195" },
      conv: { ballast: 4.4, bcol: "#4d4033", ties: 5.0, tcol: "#2a1e14", tdash: [0.9, 2.1], gauge: 0.95, rail: 0.8, rcol: "#bdb6a8" },
      hs: { casing: 6.6, ccol: "#14110e", ballast: 5.0, bcol: "#b9b2a2", ties: 5.0, tcol: "#8a8476", tdash: [0.7, 1.7], gauge: 1.1, rail: 0.9, rcol: "#fbf7ee" },
    };
    for (const [arr, kind] of [[kinds[0], "narrow"], [kinds[1], "conv"], [kinds[2], "hs"]]) {
      const sp = specs[kind];
      if (sp.casing) stroke(arr, sp.casing * f * k, sp.ccol);
      stroke(arr, sp.ballast * f * k, sp.bcol);
      stroke(arr, sp.ties * f * k, sp.tcol, [sp.tdash[0] * f * k, sp.tdash[1] * f * k]);
      stroke(arr, sp.rail * f * k, sp.rcol, null, sp.gauge * f * k);
      stroke(arr, sp.rail * f * k, sp.rcol, null, -sp.gauge * f * k);
    }
  };
}

// Offset a polyline sideways by d world units (miter-limited).
function offsetLine(p, d) {
  const n = p.length / 2;
  const out = new Float32Array(p.length);
  for (let i = 0; i < n; i++) {
    const i0 = Math.max(0, i - 1), i1 = Math.min(n - 1, i + 1);
    let nx = 0, ny = 0;
    if (i > 0) {
      const dx = p[2 * i] - p[2 * i0], dy = p[2 * i + 1] - p[2 * i0 + 1];
      const L = Math.hypot(dx, dy) || 1;
      nx += -dy / L; ny += dx / L;
    }
    if (i < n - 1) {
      const dx = p[2 * i1] - p[2 * i], dy = p[2 * i1 + 1] - p[2 * i + 1];
      const L = Math.hypot(dx, dy) || 1;
      nx += -dy / L; ny += dx / L;
    }
    const L = Math.hypot(nx, ny) || 1;
    let m = 1;
    if (i > 0 && i < n - 1) {
      const c = (nx / L) * (-(p[2 * i1 + 1] - p[2 * i + 1])) / (Math.hypot(p[2 * i1] - p[2 * i], p[2 * i1 + 1] - p[2 * i + 1]) || 1) +
        (ny / L) * (p[2 * i1] - p[2 * i]) / (Math.hypot(p[2 * i1] - p[2 * i], p[2 * i1 + 1] - p[2 * i + 1]) || 1);
      m = 1 / Math.max(0.5, c);
    }
    out[2 * i] = p[2 * i] + (nx / L) * d * m;
    out[2 * i + 1] = p[2 * i + 1] + (ny / L) * d * m;
  }
  return out;
}

// --- delays lens ----------------------------------------------------------------------------------------------
export const DELAY_RAMP = ["#34d17c", "#a8dc4a", "#f5d33f", "#ff9a3c", "#ff4b3a", "#c8146e"].map(hexToRgb);
export const DELAY_STOPS = [0, 3, 6, 10, 20, 45]; // minutes at each ramp colour

export function delayRgb(min) {
  const m = Math.max(0, min);
  for (let i = 0; i < DELAY_STOPS.length - 1; i++) {
    if (m <= DELAY_STOPS[i + 1]) return rampColor([DELAY_RAMP[i], DELAY_RAMP[i + 1]], (m - DELAY_STOPS[i]) / (DELAY_STOPS[i + 1] - DELAY_STOPS[i]));
  }
  return DELAY_RAMP[DELAY_RAMP.length - 1];
}

const secPaths = new Map();
function sectionPath(N, si) {
  let p = secPaths.get(si);
  if (p) return p;
  p = new Path2D();
  for (const k of N.sections[si].edges) {
    const e = N.edges[k].p;
    p.moveTo(e[0], e[1]);
    for (let i = 2; i < e.length; i += 2) p.lineTo(e[i], e[i + 1]);
  }
  secPaths.set(si, p);
  return p;
}

// stats: Map(sectionIndex -> {sum, n, max}); draws coloured bands over sections with trains on them.
export function drawDelayOverlay(ctx, cam, dpr, N, stats) {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = "rgba(4,8,16,0.42)";
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.setTransform(cam.scale * dpr, 0, 0, cam.scale * dpr, (cam.vw / 2 - cam.x * cam.scale) * dpr, (cam.vh / 2 - cam.y * cam.scale) * dpr);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  const w = Math.max(3.2, Math.min(9, 4 * Math.sqrt(cam.scale / 0.15)));
  // sections with no train on them right now: thin grey
  ctx.strokeStyle = "rgba(160,160,170,0.35)";
  ctx.lineWidth = 1.4 / cam.scale;
  for (let si = 0; si < N.sections.length; si++) if (!stats.has(si)) ctx.stroke(sectionPath(N, si));
  for (const [si, st] of stats) {
    const c = delayRgb(st.sum / st.n);
    ctx.strokeStyle = "rgba(0,0,0,0.6)";
    ctx.lineWidth = (w + 2.4) / cam.scale;
    ctx.stroke(sectionPath(N, si));
    ctx.strokeStyle = rgbStr(c, 0.95);
    ctx.lineWidth = w / cam.scale;
    ctx.stroke(sectionPath(N, si));
  }
  ctx.restore();
}
