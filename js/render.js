// Map rendering (adapted from the España strategy-map project): the hex terrain, rivers, borders and the
// railway network are drawn into cached tiles per zoom level; trains, stations and labels are drawn every frame
// in screen space on top (see trains.js, stations.js). The terrain is dimmed and desaturated so trains pop.
import { EDGE, hash01 } from "./hex.js";
import { hexToRgb, rgbStr, shade, mix } from "./format.js";

export const OCEAN_BG = "#0f2a43";
const TS = 512; // tile size in device px
const Z_MIN = 0;
const Z_MAX = 8;
const zScale = (z) => Math.pow(2, z) / 16; // device px per world unit at tile zoom z

const WATER_RGB = { 1: hexToRgb("#143553"), 2: hexToRgb("#1f4f74"), 3: hexToRgb("#2a6189") };
const FOREIGN = hexToRgb("#5d584c");
const RIVER = "#3f7fae";
// terrain dimming: mix towards the hex's own grey, then darken
const DESAT = 0.42;
const DARKEN = -0.26;

// --- precomputation --------------------------------------------------------------------------------------------
export function prepare(world, grid) {
  const n = grid.n;
  const water = Int8Array.from(world.water);
  const country = Int16Array.from(world.country);
  const ccaa = Int16Array.from(world.ccaa);
  const prov = Int16Array.from(world.prov);
  const elev = Float32Array.from(world.elev);
  const relief = Int8Array.from(world.relief);
  const cover = Int8Array.from(world.cover);
  const coverRgb = {};
  for (const c of world.tables.cover) coverRgb[c.id] = c.color ? hexToRgb(c.color) : [140, 140, 120];
  const isSpain = new Uint8Array(n);
  const isForeign = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (water[i] === 0 && country[i] === 0) isSpain[i] = 1;
    else if (water[i] === 0 && country[i] > 0) isForeign[i] = 1;
  }
  // terrain colour with hillshade and a little per-hex jitter
  const base = new Uint8ClampedArray(n * 3);
  for (let i = 0; i < n; i++) {
    let c;
    if (water[i] > 0) {
      c = WATER_RGB[water[i]];
      if (water[i] === 1) c = shade(c, Math.max(-0.25, Math.min(0.05, elev[i] / 12000)));
      c = shade(c, (hash01(i, 3) - 0.5) * 0.05);
    } else {
      c = isSpain[i] ? coverRgb[cover[i]] || [150, 150, 120] : FOREIGN;
      if (!isSpain[i]) c = mix(c, [120, 116, 104], Math.min(1, Math.max(0, elev[i] / 2500)));
      const nw = grid.nb[i * 6 + 2];
      const se = grid.nb[i * 6 + 5];
      const w = grid.nb[i * 6 + 3];
      const e = grid.nb[i * 6 + 0];
      const ev = (j) => (j >= 0 && water[j] === 0 ? elev[j] : elev[i]);
      const slope = (ev(nw) - ev(se)) * 0.7 + (ev(w) - ev(e)) * 0.3;
      let f = Math.max(-0.26, Math.min(0.2, -slope / 900));
      f += [0, -0.03, -0.07, -0.02][relief[i]] || 0;
      f += (hash01(i, 7) - 0.5) * 0.06;
      c = shade(c, f);
      if (relief[i] === 3) c = mix(c, [236, 240, 244], 0.35);
      const g = c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11;
      c = shade(mix(c, [g, g, g], isSpain[i] ? DESAT : 0.6), isSpain[i] ? DARKEN : -0.34);
    }
    base[i * 3] = c[0];
    base[i * 3 + 1] = c[1];
    base[i * 3 + 2] = c[2];
  }
  // borders: per cell, the edges that face another community / province / water / foreign land
  const ccaaEdges = []; // [cell, k, colorIndex]
  const provEdges = [];
  const coastEdges = [];
  for (let i = 0; i < n; i++) {
    const land = water[i] === 0;
    for (let k = 0; k < 6; k++) {
      const j = grid.nb[i * 6 + k];
      if (isSpain[i]) {
        const other = j < 0 ? -2 : isSpain[j] ? ccaa[j] : -1;
        if (other !== ccaa[i]) ccaaEdges.push(i, k);
        else if (j >= 0 && prov[j] !== prov[i] && k < 3) provEdges.push(i, k);
      }
      if (land && j >= 0 && water[j] > 0) coastEdges.push(i, k);
      if (isForeign[i] && j >= 0 && isForeign[j] && country[j] !== country[i] && k < 3) provEdges.push(i, k);
    }
  }
  // region label anchors: mean of cell centres, with the extent for sizing
  const regionStats = (arr, count) => {
    const sx = new Float64Array(count), sy = new Float64Array(count), sn = new Float64Array(count);
    const x0 = new Float64Array(count).fill(Infinity), x1 = new Float64Array(count).fill(-Infinity);
    for (let i = 0; i < n; i++) {
      const r = arr[i];
      if (r < 0 || !isSpain[i]) continue;
      sx[r] += grid.cx[i];
      sy[r] += grid.cy[i];
      sn[r]++;
      x0[r] = Math.min(x0[r], grid.cx[i]);
      x1[r] = Math.max(x1[r], grid.cx[i]);
    }
    return Array.from({ length: count }, (_, r) => (sn[r] ? { x: sx[r] / sn[r], y: sy[r] / sn[r], n: sn[r], w: x1[r] - x0[r] } : null));
  };
  const ccaaColors = world.communities.map((c) => hexToRgb(c.color));
  // which river (the most important one) runs through each hex, for tooltips
  const riverOf = new Map();
  for (const r of world.rivers) {
    if (!r.name) continue;
    const p = r.pts;
    for (let k = 0; k + 3 < p.length; k += 2) {
      const steps = Math.max(1, Math.ceil(Math.hypot(p[k + 2] - p[k], p[k + 3] - p[k + 1]) / 8));
      for (let t = 0; t <= steps; t++) {
        const c = grid.cellAt(p[k] + ((p[k + 2] - p[k]) * t) / steps, p[k + 1] + ((p[k + 3] - p[k + 1]) * t) / steps);
        if (c >= 0 && (!riverOf.has(c) || riverOf.get(c).rank > r.rank)) riverOf.set(c, r);
      }
    }
  }
  return {
    n, water, country, ccaa, prov, elev, relief, cover, isSpain, isForeign, base,
    ccaaEdges: Int32Array.from(ccaaEdges), provEdges: Int32Array.from(provEdges), coastEdges: Int32Array.from(coastEdges),
    ccaaLabel: regionStats(ccaa, world.communities.length), provLabel: regionStats(prov, world.provinces.length),
    ccaaColors, riverOf,
  };
}

// --- tiles -----------------------------------------------------------------------------------------------------
export class TileLayer {
  constructor(world, grid, P) {
    this.world = world;
    this.grid = grid;
    this.P = P;
    this.tiles = new Map();
    this.version = 0;
    this.dpr = 1;
    this.overlay = null; // fn(ctx, sz, x0, y0, x1, y1, dpr): extra static layer (the railways)
    this.stale = new Map(); // previous tiles, shown while their replacements render
    this.maxTiles = 60;
  }

  invalidate() {
    this.version++;
    for (const [k, t] of this.tiles) this.stale.set(k, t);
    this.tiles.clear();
  }

  zoomFor(scaleDev) {
    return Math.max(Z_MIN, Math.min(Z_MAX, Math.ceil(Math.log2(scaleDev * 16) - 0.4)));
  }

  // Draw the static map for the camera; returns true if some tiles are still missing.
  draw(ctx, cam, dpr, budgetMs = 14) {
    if (dpr !== this.dpr) { this.dpr = dpr; this.invalidate(); this.stale.clear(); }
    const sDev = cam.scale * dpr;
    const z = this.zoomFor(sDev);
    const sz = zScale(z);
    const span = TS / sz;
    const [x0, y0, x1, y1] = cam.viewRect(0);
    const tx0 = Math.floor(x0 / span), tx1 = Math.floor(x1 / span);
    const ty0 = Math.floor(y0 / span), ty1 = Math.floor(y1 / span);
    const t0 = performance.now();
    let missing = false;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = OCEAN_BG;
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    const order = [];
    const ccx = (x0 + x1) / 2 / span, ccy = (y0 + y1) / 2 / span;
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) order.push([tx, ty, (tx + 0.5 - ccx) ** 2 + (ty + 0.5 - ccy) ** 2]);
    order.sort((a, b) => a[2] - b[2]);
    for (const [tx, ty] of order) {
      let t = this.tiles.get(`${z}/${tx}/${ty}`);
      if (!t && performance.now() - t0 < budgetMs) t = this.render(z, tx, ty);
      const [sx, sy] = cam.toScreen(tx * span, ty * span);
      const size = span * cam.scale * dpr;
      if (t) {
        t.used = performance.now();
        ctx.drawImage(t.cv, Math.floor(sx * dpr), Math.floor(sy * dpr), Math.ceil(size) + 1, Math.ceil(size) + 1);
      } else {
        missing = true;
        const old = this.stale.get(`${z}/${tx}/${ty}`);
        if (old) ctx.drawImage(old.cv, Math.floor(sx * dpr), Math.floor(sy * dpr), Math.ceil(size) + 1, Math.ceil(size) + 1);
        else this.drawFallback(ctx, cam, dpr, z, tx, ty, span);
      }
    }
    ctx.restore();
    if (!missing) this.stale.clear();
    this.maxTiles = order.length + 36;
    this.evict();
    return missing;
  }

  drawFallback(ctx, cam, dpr, z, tx, ty, span) {
    for (let pz = z - 1; pz >= Z_MIN; pz--) {
      const f = Math.pow(2, z - pz);
      const ptx = Math.floor(tx / f), pty = Math.floor(ty / f);
      const p = this.tiles.get(`${pz}/${ptx}/${pty}`) || this.stale.get(`${pz}/${ptx}/${pty}`);
      if (!p) continue;
      const sub = TS / f;
      const sxp = (tx - ptx * f) * sub, syp = (ty - pty * f) * sub;
      const [sx, sy] = cam.toScreen(tx * span, ty * span);
      const size = span * cam.scale * dpr;
      ctx.drawImage(p.cv, sxp, syp, sub, sub, Math.floor(sx * dpr), Math.floor(sy * dpr), Math.ceil(size) + 1, Math.ceil(size) + 1);
      return;
    }
    for (let cz = z + 1; cz <= Math.min(Z_MAX, z + 2); cz++) {
      const f = Math.pow(2, cz - z);
      let any = false;
      for (let dy = 0; dy < f; dy++) {
        for (let dx = 0; dx < f; dx++) {
          const c = this.tiles.get(`${cz}/${tx * f + dx}/${ty * f + dy}`) || this.stale.get(`${cz}/${tx * f + dx}/${ty * f + dy}`);
          if (!c) continue;
          any = true;
          const cs = span / f;
          const [sx, sy] = cam.toScreen((tx * f + dx) * cs, (ty * f + dy) * cs);
          const size = cs * cam.scale * dpr;
          ctx.drawImage(c.cv, Math.floor(sx * dpr), Math.floor(sy * dpr), Math.ceil(size) + 1, Math.ceil(size) + 1);
        }
      }
      if (any) return;
    }
  }

  evict() {
    if (this.tiles.size <= this.maxTiles) return;
    const arr = [...this.tiles.entries()].sort((a, b) => a[1].used - b[1].used);
    for (let i = 0; i < arr.length - this.maxTiles; i++) this.tiles.delete(arr[i][0]);
  }

  render(z, tx, ty) {
    const sz = zScale(z);
    const span = TS / sz;
    const cv = document.createElement("canvas");
    cv.width = TS;
    cv.height = TS;
    const ctx = cv.getContext("2d");
    ctx.setTransform(sz, 0, 0, sz, -tx * span * sz, -ty * span * sz);
    drawStatic(ctx, this, sz, tx * span, ty * span, (tx + 1) * span, (ty + 1) * span);
    if (this.overlay) {
      ctx.save();
      this.overlay(ctx, sz, tx * span, ty * span, (tx + 1) * span, (ty + 1) * span, this.dpr);
      ctx.restore();
    }
    const t = { cv, used: performance.now() };
    this.tiles.set(`${z}/${tx}/${ty}`, t);
    return t;
  }
}

function drawStatic(ctx, layer, sz, x0, y0, x1, y1) {
  const { grid, P, world } = layer;
  const px = 1 / sz; // one device pixel in world units
  const css = sz / layer.dpr; // css px per world unit
  const pad = grid.R * 2;
  const cols = P.base;
  ctx.fillStyle = OCEAN_BG;
  ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
  const cells = [];
  grid.forEachInRect(x0 - pad, y0 - pad, x1 + pad, y1 + pad, (i) => cells.push(i));
  // 1. hex fills, grown a hair so neighbouring hexes leave no seams
  const grow = Math.min(1.5, px * 0.9);
  for (const i of cells) {
    ctx.fillStyle = `rgb(${cols[i * 3]},${cols[i * 3 + 1]},${cols[i * 3 + 2]})`;
    ctx.beginPath();
    grid.hexPath(ctx, i, grow);
    ctx.fill();
  }
  // 2. grid lines when hexes are big enough
  if (css >= 0.5) {
    ctx.strokeStyle = "rgba(10,12,10,0.22)";
    ctx.lineWidth = px;
    ctx.beginPath();
    for (const i of cells) if (P.water[i] === 0 || css >= 1) grid.hexPath(ctx, i);
    ctx.stroke();
  }
  // 3. terrain glyphs, faded into the dimmed land (and left out when hexes get huge)
  if (css >= 0.45 && css <= 3.2) {
    ctx.globalAlpha = 0.5;
    drawGlyphs(ctx, layer, cells, sz);
    ctx.globalAlpha = 1;
  }
  // 4. rivers
  drawRivers(ctx, world, sz, x0 - pad, y0 - pad, x1 + pad, y1 + pad);
  // 5. coast line
  ctx.strokeStyle = "rgba(4,12,22,0.6)";
  ctx.lineWidth = Math.max(px * 1.1, 0.9);
  strokeEdges(ctx, grid, P.coastEdges, x0 - pad, y0 - pad, x1 + pad, y1 + pad, 0);
  // 6. province borders (faint, dashed)
  if (css >= 0.09) {
    ctx.strokeStyle = "rgba(255,248,230,0.16)";
    ctx.lineWidth = Math.max(px * 1.1, 1.0);
    ctx.setLineDash([Math.max(4 * px, 3), Math.max(3 * px, 2)]);
    strokeEdges(ctx, grid, P.provEdges, x0 - pad, y0 - pad, x1 + pad, y1 + pad, 0);
    ctx.setLineDash([]);
  }
  // 7. community borders: a muted line plus a thin band of the community colour
  const band = Math.max(2.2 * px, 1.6);
  ctx.lineCap = "round";
  ctx.strokeStyle = "rgba(10,10,14,0.55)";
  ctx.lineWidth = Math.max(px * 1.4, 1.1);
  strokeEdges(ctx, grid, P.ccaaEdges, x0 - pad, y0 - pad, x1 + pad, y1 + pad, 0);
  const byColor = new Map();
  for (let e = 0; e < P.ccaaEdges.length; e += 2) {
    const i = P.ccaaEdges[e];
    const c = P.ccaa[i];
    if (c < 0) continue;
    if (!byColor.has(c)) byColor.set(c, []);
    byColor.get(c).push(i, P.ccaaEdges[e + 1]);
  }
  ctx.lineWidth = band;
  for (const [c, edges] of byColor) {
    ctx.strokeStyle = rgbStr(mix(P.ccaaColors[c], [90, 90, 90], 0.45), 0.45);
    strokeEdges(ctx, grid, edges, x0 - pad, y0 - pad, x1 + pad, y1 + pad, band / 2 + px * 0.6);
  }
  ctx.lineCap = "butt";
  // 8. inset frame
  if (world.inset) {
    const [a, b, c, d] = world.inset.box;
    if (c > x0 && a < x1 && d > y0 && b < y1) {
      ctx.strokeStyle = "rgba(230,210,160,0.6)";
      ctx.lineWidth = Math.max(px * 1.5, 1.5);
      ctx.setLineDash([Math.max(10 * px, 8), Math.max(6 * px, 5)]);
      ctx.strokeRect(a, b, c - a, d - b);
      ctx.setLineDash([]);
    }
  }
}

function strokeEdges(ctx, grid, edges, x0, y0, x1, y1, inset) {
  const { cx, cy, corners, R } = grid;
  const f = 1 - inset / (R * 0.866);
  ctx.beginPath();
  for (let e = 0; e < edges.length; e += 2) {
    const i = edges[e];
    const x = cx[i], y = cy[i];
    if (x < x0 || x > x1 || y < y0 || y > y1) continue;
    const [a, b] = EDGE[edges[e + 1]];
    ctx.moveTo(x + corners[a][0] * f, y + corners[a][1] * f);
    ctx.lineTo(x + corners[b][0] * f, y + corners[b][1] * f);
  }
  ctx.stroke();
}

function drawRivers(ctx, world, sz, x0, y0, x1, y1) {
  const px = 1 / sz;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  for (const r of world.rivers) {
    const rank = r.rank ?? 9;
    if (sz < 0.12 && rank > 6) continue;
    if (sz < 0.25 && rank > 8) continue;
    const w = rank <= 3 ? 4.2 : rank <= 5 ? 3.2 : rank <= 7 ? 2.4 : 1.7;
    const pts = r.pts;
    let inside = false;
    for (let k = 0; k < pts.length; k += 2) {
      if (pts[k] >= x0 && pts[k] <= x1 && pts[k + 1] >= y0 && pts[k + 1] <= y1) {
        inside = true;
        break;
      }
    }
    if (!inside) continue;
    ctx.strokeStyle = RIVER;
    ctx.lineWidth = Math.max(w, px * (rank <= 5 ? 1.6 : 1.1));
    ctx.beginPath();
    ctx.moveTo(pts[0], pts[1]);
    for (let k = 2; k < pts.length; k += 2) ctx.lineTo(pts[k], pts[k + 1]);
    ctx.stroke();
  }
}

// --- glyphs ----------------------------------------------------------------------------------------------------
function drawGlyphs(ctx, layer, cells, sz) {
  const { grid, P } = layer;
  const keyOf = {};
  for (const c of layer.world.tables.cover) keyOf[c.id] = c.key;
  const R = grid.R;
  for (const i of cells) {
    if (P.water[i] > 0) continue;
    const x = grid.cx[i], y = grid.cy[i];
    const rel = P.relief[i];
    const key = P.isSpain[i] ? keyOf[P.cover[i]] : "foreign";
    const h = hash01(i, 11);
    if (rel >= 2) {
      drawMountain(ctx, x, y, R, rel === 3, h, P.isSpain[i] ? 1 : 0.55, key);
      continue;
    }
    if (rel === 1) drawHills(ctx, x, y, R, h, P.isSpain[i] ? 1 : 0.5);
    if (!P.isSpain[i]) continue;
    switch (key) {
      case "forest_broadleaf": drawTrees(ctx, x, y, R, h, "broad", rel === 1 ? 3 : 5); break;
      case "forest_mixed": drawTrees(ctx, x, y, R, h, "mixed", rel === 1 ? 3 : 5); break;
      case "forest_conifer": drawTrees(ctx, x, y, R, h, "pine", rel === 1 ? 3 : 5); break;
      case "dehesa": drawTrees(ctx, x, y, R, h, "oak", 3); break;
      case "olive": drawDots(ctx, x, y, R, h, "#5f6a2a", 0.09, rel === 1 ? 6 : 9); break;
      case "orchard": drawDots(ctx, x, y, R, h, "#4f7f2a", 0.11, 7, "#e7942f"); break;
      case "vineyard": drawRows(ctx, x, y, R, "#6b3a3a", 4); break;
      case "irrigated": drawRows(ctx, x, y, R, "rgba(40,90,40,0.55)", 3, true); break;
      case "cropland": if (rel === 0 && h < 0.55) drawFurrows(ctx, x, y, R, h); break;
      case "scrub": drawDots(ctx, x, y, R, h, "rgba(70,80,40,0.7)", 0.07, rel === 1 ? 4 : 6); break;
      case "wetland": drawReeds(ctx, x, y, R); break;
      case "urban": drawTown(ctx, x, y, R, h); break;
      case "sparse": drawDots(ctx, x, y, R, h, "rgba(150,120,80,0.6)", 0.05, 5); break;
      case "rock": drawDots(ctx, x, y, R, h, "rgba(70,66,60,0.7)", 0.07, 5); break;
      default: break;
    }
  }
}

function drawMountain(ctx, x, y, R, snow, h, alpha, key) {
  const peaks = snow ? 2 : 2;
  const base = y + R * 0.42;
  const spec = h < 0.5 ? [[-0.38, 0.62, 0.5], [0.22, 0.85, 0.62]] : [[-0.3, 0.8, 0.6], [0.32, 0.6, 0.48]];
  ctx.globalAlpha = alpha;
  for (let k = 0; k < peaks; k++) {
    const [ox, hh, hw] = spec[k];
    const px = x + ox * R, top = base - hh * R, w = hw * R;
    ctx.fillStyle = key === "forest_conifer" || key === "forest_broadleaf" || key === "forest_mixed" ? "#56604a" : "#7d6f60";
    ctx.beginPath();
    ctx.moveTo(px - w, base);
    ctx.lineTo(px, top);
    ctx.lineTo(px + w, base);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "rgba(30,24,20,0.35)"; // shadowed east face
    ctx.beginPath();
    ctx.moveTo(px, top);
    ctx.lineTo(px + w, base);
    ctx.lineTo(px + w * 0.15, base);
    ctx.closePath();
    ctx.fill();
    if (snow || hh > 0.75) {
      ctx.fillStyle = snow ? "#f4f6f8" : "rgba(240,240,236,0.8)";
      const s = snow ? 0.42 : 0.25;
      ctx.beginPath();
      ctx.moveTo(px - w * s, top + hh * R * s);
      ctx.lineTo(px, top);
      ctx.lineTo(px + w * s, top + hh * R * s);
      ctx.lineTo(px + w * s * 0.3, top + hh * R * s * 0.8);
      ctx.lineTo(px - w * s * 0.2, top + hh * R * s * 1.05);
      ctx.closePath();
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

function drawHills(ctx, x, y, R, h, alpha) {
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = "rgba(60,48,30,0.45)";
  ctx.fillStyle = "rgba(255,255,230,0.10)";
  ctx.lineWidth = R * 0.07;
  const bumps = h < 0.5 ? [[-0.35, 0.18, 0.32], [0.3, 0.3, 0.28]] : [[-0.25, 0.32, 0.3], [0.35, 0.12, 0.26]];
  for (const [ox, oy, r] of bumps) {
    ctx.beginPath();
    ctx.arc(x + ox * R, y + oy * R, r * R, Math.PI * 1.05, Math.PI * 1.95);
    ctx.fill();
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

const TREE_SPOTS = [[-0.42, -0.18], [0.05, -0.42], [0.42, -0.1], [-0.15, 0.25], [0.3, 0.38], [-0.5, 0.42], [0.55, 0.15]];
function drawTrees(ctx, x, y, R, h, kind, count) {
  const off = Math.floor(h * 7);
  for (let k = 0; k < count; k++) {
    const [ox, oy] = TREE_SPOTS[(k + off) % TREE_SPOTS.length];
    const tx = x + ox * R, ty = y + oy * R;
    if (kind === "pine") {
      ctx.fillStyle = "#1f4a2a";
      ctx.beginPath();
      ctx.moveTo(tx, ty - R * 0.3);
      ctx.lineTo(tx + R * 0.15, ty + R * 0.08);
      ctx.lineTo(tx - R * 0.15, ty + R * 0.08);
      ctx.closePath();
      ctx.fill();
    } else {
      const r = kind === "oak" ? R * 0.14 : R * 0.15;
      ctx.fillStyle = "rgba(40,30,20,0.5)";
      ctx.fillRect(tx - R * 0.02, ty, R * 0.04, R * 0.12);
      ctx.fillStyle = kind === "oak" ? "#5c6a2c" : kind === "mixed" ? (k % 2 ? "#2c5a30" : "#3f7232") : "#3c7330";
      ctx.beginPath();
      ctx.arc(tx, ty - r * 0.3, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "rgba(255,255,220,0.13)";
      ctx.beginPath();
      ctx.arc(tx - r * 0.3, ty - r * 0.6, r * 0.45, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function drawDots(ctx, x, y, R, h, color, size, count, fruit) {
  ctx.fillStyle = color;
  for (let k = 0; k < count; k++) {
    const a = hash01(k, Math.floor(h * 1000)) * Math.PI * 2;
    const d = Math.sqrt(hash01(k + 17, Math.floor(h * 1000))) * R * 0.62;
    const px = x + Math.cos(a) * d, py = y + Math.sin(a) * d;
    ctx.beginPath();
    ctx.arc(px, py, size * R, 0, Math.PI * 2);
    ctx.fill();
    if (fruit && k % 2 === 0) {
      ctx.fillStyle = fruit;
      ctx.beginPath();
      ctx.arc(px + size * R * 0.5, py - size * R * 0.3, size * R * 0.35, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = color;
    }
  }
}

function drawRows(ctx, x, y, R, color, n, straight) {
  ctx.strokeStyle = color;
  ctx.lineWidth = R * 0.05;
  ctx.setLineDash(straight ? [] : [R * 0.09, R * 0.06]);
  ctx.beginPath();
  for (let k = 0; k < n; k++) {
    const oy = (k - (n - 1) / 2) * R * 0.26;
    const half = R * (0.62 - Math.abs(oy) / R * 0.5);
    ctx.moveTo(x - half, y + oy + half * 0.25);
    ctx.lineTo(x + half, y + oy - half * 0.25);
  }
  ctx.stroke();
  ctx.setLineDash([]);
}

function drawFurrows(ctx, x, y, R, h) {
  ctx.strokeStyle = "rgba(120,96,40,0.28)";
  ctx.lineWidth = R * 0.04;
  ctx.beginPath();
  const a = h * Math.PI;
  for (let k = -2; k <= 2; k++) {
    const ox = Math.cos(a + Math.PI / 2) * k * R * 0.2, oy = Math.sin(a + Math.PI / 2) * k * R * 0.2;
    const len = R * (0.55 - Math.abs(k) * 0.08);
    ctx.moveTo(x + ox - Math.cos(a) * len, y + oy - Math.sin(a) * len);
    ctx.lineTo(x + ox + Math.cos(a) * len, y + oy + Math.sin(a) * len);
  }
  ctx.stroke();
}

function drawReeds(ctx, x, y, R) {
  ctx.strokeStyle = "rgba(40,80,70,0.7)";
  ctx.lineWidth = R * 0.05;
  ctx.beginPath();
  for (const [ox, oy] of [[-0.35, 0.1], [0, -0.15], [0.35, 0.15], [-0.1, 0.4]]) {
    for (let k = -1; k <= 1; k++) {
      ctx.moveTo(x + (ox + k * 0.06) * R, y + (oy + 0.12) * R);
      ctx.lineTo(x + (ox + k * 0.1) * R, y + (oy - 0.12) * R);
    }
  }
  ctx.stroke();
  ctx.fillStyle = "rgba(90,150,190,0.35)";
  ctx.fillRect(x - R * 0.5, y + R * 0.25, R, R * 0.08);
}

function drawTown(ctx, x, y, R, h) {
  const blocks = [[-0.35, -0.1, 0.22, 0.2], [-0.05, -0.28, 0.2, 0.32], [0.22, -0.05, 0.22, 0.18], [-0.2, 0.2, 0.26, 0.16], [0.15, 0.22, 0.18, 0.14]];
  for (let k = 0; k < blocks.length; k++) {
    const [ox, oy, w, hh] = blocks[k];
    ctx.fillStyle = k % 2 ? "#d8cdbf" : "#e8dccb";
    ctx.fillRect(x + ox * R, y + oy * R, w * R, hh * R);
    ctx.fillStyle = "#a5493a";
    ctx.fillRect(x + ox * R, y + oy * R - R * 0.05, w * R, R * 0.06);
  }
}

// --- screen-space layers ---------------------------------------------------------------------------------------
// Sea and country names, and the Canary inset title. `avoid` collects screen rectangles already taken.
export function drawGeoLabels(ctx, cam, world, dpr, avoid) {
  const s = cam.scale;
  const overlap = (x, y, w, h) => avoid.some((q) => !(x + w / 2 < q[0] || x - w / 2 > q[2] || y + h / 2 < q[1] || y - h / 2 > q[3]));
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  for (const l of world.labels) {
    const [x, y] = cam.toScreen(l.x, l.y);
    if (x < -200 || y < -50 || x > cam.vw + 200 || y > cam.vh + 50) continue;
    if (l.kind === "country") {
      if (s > 1.2 || (l.text === "Andorra" && s < 0.2)) continue;
      ctx.font = `600 ${Math.round(Math.min(l.text === "Andorra" ? 12 : 18, Math.max(10, 14 * Math.sqrt(s / 0.15))))}px "Palatino Linotype", Palatino, Georgia, serif`;
      const t = l.text.toUpperCase();
      const w = ctx.measureText(t).width + t.length * 3;
      if (overlap(x, y, w, 16)) continue;
      avoid.push([x - w / 2, y - 8, x + w / 2, y + 8]);
      ctx.fillStyle = "rgba(235,225,200,0.38)";
      ctx.strokeStyle = "rgba(20,18,14,0.5)";
      ctx.lineWidth = 3;
      spaced(ctx, t, x, y, 3);
    } else {
      if (s > 0.9 || (l.text.startsWith("Gulf") && s < 0.25)) continue;
      ctx.font = `italic ${Math.round(Math.min(20, Math.max(11, (l.kind === "ocean" ? 17 : 14) * Math.sqrt(s / 0.15))))}px Georgia, serif`;
      const w = ctx.measureText(l.text).width + l.text.length * 2;
      if (overlap(x, y, w, 18)) continue;
      avoid.push([x - w / 2, y - 9, x + w / 2, y + 9]);
      ctx.fillStyle = "rgba(150,190,225,0.5)";
      spaced(ctx, l.text, x, y, 2, false);
    }
  }
  if (world.inset) {
    const [a, b] = world.inset.box;
    const [x, y] = cam.toScreen(a, b);
    const fs = Math.round(Math.min(16, Math.max(10, 12 * Math.sqrt(s / 0.15))));
    ctx.font = `600 ${fs}px "Palatino Linotype", Palatino, Georgia, serif`;
    ctx.textAlign = "left";
    ctx.fillStyle = "rgba(240,220,170,0.85)";
    ctx.strokeStyle = "rgba(10,10,10,0.6)";
    ctx.lineWidth = 3;
    ctx.strokeText("CANARIAS", x + 8, y + 14);
    ctx.fillText("CANARIAS", x + 8, y + 14);
    ctx.font = `italic ${Math.max(10, fs - 2)}px Georgia, serif`;
    ctx.fillStyle = "rgba(220,210,190,0.6)";
    ctx.fillText("no Renfe rail services", x + 8, y + 14 + fs + 2);
  }
  ctx.restore();
}

export function spaced(ctx, text, x, y, spacing, stroke = true) {
  const chars = [...text];
  const widths = chars.map((ch) => ctx.measureText(ch).width + spacing);
  const total = widths.reduce((a, b) => a + b, 0) - spacing;
  let cx = x - total / 2;
  const align = ctx.textAlign;
  ctx.textAlign = "left";
  for (let k = 0; k < chars.length; k++) {
    if (stroke) ctx.strokeText(chars[k], cx, y);
    ctx.fillText(chars[k], cx, y);
    cx += widths[k];
  }
  ctx.textAlign = align;
}

export function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

// A low-resolution image of the whole map for the minimap.
export function renderOverview(world, grid, P, width) {
  const s = width / world.width;
  const h = Math.round(world.height * s);
  const cv = document.createElement("canvas");
  cv.width = width;
  cv.height = h;
  const ctx = cv.getContext("2d");
  ctx.fillStyle = OCEAN_BG;
  ctx.fillRect(0, 0, width, h);
  const img = ctx.getImageData(0, 0, width, h);
  const d = img.data;
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < width; px++) {
      const i = grid.cellAt((px + 0.5) / s, (py + 0.5) / s);
      if (i < 0) continue;
      const o = (py * width + px) * 4;
      d[o] = P.base[i * 3];
      d[o + 1] = P.base[i * 3 + 1];
      d[o + 2] = P.base[i * 3 + 2];
      d[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return cv;
}
