// Live trains: where to draw each one between two polls, and the locomotive sprites.
//
// Motion model. Every poll gives each train a GPS fix (time t0), the station it last left and the one it is heading
// to, and an estimated arrival there. We put the fix on the track between those two stations (the shortest path in
// the network graph), estimate a speed from the remaining distance and time (blended with the speed observed
// between the last two fixes), and advance the train along the track from the fix at that speed, never past the
// next station and never more than four minutes beyond the fix. A new fix does not teleport the train: the drawn
// position eases towards the new estimate, and changes of track segment are cross-faded over ~1.5 s.
import { makePath, pointAt, projectOnPath } from "./network.js";
import { hexToRgb, rgbStr, shade } from "./format.js";
import { roundRect } from "./render.js";

const UNIT_M = 200; // metres per world unit
const kmh = (v) => v / 3.6 / UNIT_M; // km/h -> world units per second
const CRAWL = kmh(25);
const MAX_EXTRAPOLATE = 240; // s
const TAU = 1.3; // s, smoothing time constant
const BLEND = 1.5; // s

// Delays outside -30..+240 min are treated as unreliable (trains parked at their origin with an old schedule,
// added trips with a bogus delay); they get no halo and stay out of the statistics.
export function reliableDelay(d) {
  return d != null && Number.isFinite(d) && d >= -30 && d <= 240 ? d : null;
}

export function delayClass(d) {
  if (d == null || !Number.isFinite(d)) return "unknown";
  if (d <= 5) return "ontime";
  if (d <= 15) return "minor";
  return "late";
}
export const HALO = { ontime: "#5fe39a", minor: "#ffb13d", late: "#ff4338", unknown: null };

export class TrainLayer {
  constructor(N, toWorld, clock) {
    this.N = N;
    this.toWorld = toWorld;
    this.clock = clock;
    this.trains = new Map();
    this.version = 0;
    this.halos = {};
    for (const [k, c] of Object.entries(HALO)) if (c) this.halos[k] = haloSprite(c);
  }

  productOf(rec) {
    const p = this.N.products[String(rec.p)] || this.N.products["0"];
    return p;
  }

  update(list, feedOk) {
    this.version++;
    const now = this.clock();
    const seen = new Set();
    for (const rec of list) {
      seen.add(rec.id);
      let t = this.trains.get(rec.id);
      if (!t) {
        t = { id: rec.id, born: now, x: null, y: null, ang: 0, s: null, gone: 0 };
        this.trains.set(rec.id, t);
      }
      this.ingest(t, rec, now);
      t.missing = 0;
      t.gone = 0;
    }
    for (const [id, t] of this.trains) {
      if (seen.has(id)) continue;
      if (!feedOk[t.rec.k]) continue; // the feed itself failed: keep the last known state
      t.missing = (t.missing || 0) + 1;
      if (t.missing >= 3 && !t.gone) t.gone = now;
    }
  }

  ingest(t, rec, now) {
    const N = this.N;
    const prod = this.productOf(rec);
    t.rec = rec;
    t.prod = prod;
    t.group = rec.k === "C" ? "cer" : prod.group;
    let color = prod.color;
    if (rec.k === "C" && rec.nuc && rec.line) {
      const li = N.nuclei[rec.nuc]?.lines?.[rec.line];
      if (li) color = li.color;
    }
    t.color = color;
    t.rgb = hexToRgb(color);
    const [px, py] = this.toWorld(rec.lon, rec.lat);
    const vmax = kmh(prod.vmax || 160);
    const prevS0 = t.s0, prevT0 = t.t0, prevKey = t.pathKey;
    const nextIdx = N.byId.get(rec.next);
    const atStation = rec.st === "STOPPED_AT" || (rec.prev && rec.prev === rec.next);
    let mode = "free", path = null, s0 = 0, key = null;
    if (atStation && nextIdx != null) {
      const st = N.stations[nextIdx];
      if (Math.hypot(st.x - px, st.y - py) < 12) {
        mode = "station";
        key = "@" + nextIdx;
      }
    }
    if (mode !== "station" && rec.prev && rec.next && rec.prev !== rec.next) {
      path = N.path(rec.prev, rec.next);
      if (path) {
        const pr = projectOnPath(path, px, py);
        // Cercanías shapes are real track: a fix must be close. Long-distance lines are drawn station to station,
        // so the real (curving) track can be 10-20 km away from the drawn line: snap generously.
        const allReal = path.edges.length && !path.edges.some((k) => !N.edges[k].real);
        const thr = allReal ? 10 : Math.max(32, Math.min(110, path.len * 0.2));
        if (pr.d <= thr) {
          mode = "path";
          s0 = pr.s;
          key = rec.prev + ">" + rec.next;
        }
      }
    }
    // speed estimate
    let v = 0;
    const tLeft = rec.eta ? rec.eta - rec.t : null;
    let remaining = 0, dirx = 0, diry = 0;
    if (mode === "path") remaining = path.len - s0;
    else if (mode === "free" && nextIdx != null && rec.prev !== rec.next) {
      // only head for the next station if it is plausibly ahead (not hundreds of km away from the fix)
      const st = N.stations[nextIdx];
      const pi = N.byId.get(rec.prev);
      const leg = pi != null ? Math.hypot(st.x - N.stations[pi].x, st.y - N.stations[pi].y) : 0;
      remaining = Math.hypot(st.x - px, st.y - py);
      if (remaining > leg * 1.5 + 25) remaining = 0;
      if (remaining > 0.5) {
        dirx = (st.x - px) / remaining;
        diry = (st.y - py) / remaining;
      }
    }
    if (mode !== "station" && remaining > 0.5) {
      if (tLeft != null && tLeft > 20) v = remaining / tLeft;
      else v = CRAWL;
      if (mode === "path" && prevKey === key && prevT0 != null && rec.t - prevT0 >= 8) {
        const vObs = (s0 - prevS0) / (rec.t - prevT0);
        if (vObs >= 0 && vObs < vmax * 1.3) v = 0.55 * v + 0.45 * vObs;
      }
      v = Math.max(0, Math.min(vmax, v));
      if (rec.k === "C" && rec.st === "STOPPED_AT") v = 0;
    }
    // remember the previous drawn pose for a smooth hand-over
    const changed = key !== prevKey || t.mode !== mode;
    if (t.x != null && changed) t.blend = { x: t.x, y: t.y, ang: t.ang, t0: now, dur: BLEND };
    t.mode = mode;
    t.path = path;
    t.pathKey = key;
    t.s0 = s0;
    t.t0 = rec.t;
    t.v = v;
    t.fx = px;
    t.fy = py;
    t.dirx = dirx;
    t.diry = diry;
    t.remaining = remaining;
    t.station = mode === "station" ? nextIdx : null;
    if (changed || t.s == null) t.s = mode === "path" ? this.modelS(t, now) : null;
    t.stale = now - rec.t > 300;
    t.delay = rec.delay;
    t.dclass = delayClass(reliableDelay(rec.delay));
  }

  modelS(t, now) {
    const dt = Math.max(0, Math.min(MAX_EXTRAPOLATE, now - t.t0));
    return Math.min(t.path.len, t.s0 + t.v * dt);
  }

  // Advance every train to time `now` (seconds); dt = seconds since the last frame.
  step(now, dt) {
    const a = 1 - Math.exp(-Math.max(0, dt) / TAU);
    for (const [id, t] of this.trains) {
      if (t.gone && now - t.gone > 3) {
        this.trains.delete(id);
        continue;
      }
      let x, y, ang;
      if (t.mode === "path") {
        const target = this.modelS(t, now);
        const diff = target - t.s;
        if (diff >= 0) t.s += diff * a;
        else if (diff < -6) t.s += diff * a * 0.5; // the new fix is well behind: ease back
        [x, y, ang] = pointAt(t.path, t.s);
      } else if (t.mode === "station") {
        const st = this.N.stations[t.station];
        x = st.x;
        y = st.y;
        ang = t.ang ?? st.axis;
      } else {
        const d = Math.min(t.remaining, t.v * Math.max(0, Math.min(MAX_EXTRAPOLATE, now - t.t0)));
        const tx = t.fx + t.dirx * d, ty = t.fy + t.diry * d;
        if (t.x == null || t.blend) {
          x = tx;
          y = ty;
        } else {
          x = t.x + (tx - t.x) * a;
          y = t.y + (ty - t.y) * a;
        }
        ang = t.dirx || t.diry ? Math.atan2(t.diry, t.dirx) : t.ang;
      }
      if (t.blend) {
        const k = Math.min(1, (now - t.blend.t0) / t.blend.dur);
        const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
        x = t.blend.x + (x - t.blend.x) * e;
        y = t.blend.y + (y - t.blend.y) * e;
        let da = ang - t.blend.ang;
        while (da > Math.PI) da -= 2 * Math.PI;
        while (da < -Math.PI) da += 2 * Math.PI;
        ang = t.blend.ang + da * e;
        if (k >= 1) t.blend = null;
      }
      t.x = x;
      t.y = y;
      t.ang = ang;
    }
  }

  // Trains standing at the same station are spread across its platforms.
  platformSlots() {
    const by = new Map();
    for (const t of this.trains.values()) {
      if (t.mode !== "station" || t.blend) continue;
      if (!by.has(t.station)) by.set(t.station, []);
      by.get(t.station).push(t);
    }
    this.slotCount = new Map();
    for (const [si, arr] of by) {
      this.slotCount.set(si, arr.length);
      arr.sort((a, b) => (a.id < b.id ? -1 : 1));
      arr.forEach((t, k) => (t.slot = k - (arr.length - 1) / 2));
    }
  }

  draw(ctx, cam, dpr, opts) {
    const s = cam.scale;
    const hits = [];
    const L = Math.max(6.5, Math.min(26, 6.5 * Math.pow(s / 0.15, 0.36)));
    const cars = s >= 1.6 ? 1 : 0;
    this.platformSlots();
    const [vx0, vy0, vx1, vy1] = cam.viewRect(40 / s);
    const vis = [];
    for (const t of this.trains.values()) {
      if (t.x == null) continue;
      if (!opts.visible(t)) continue;
      if (t.x < vx0 || t.x > vx1 || t.y < vy0 || t.y > vy1) continue;
      vis.push(t);
    }
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const now = this.clock();
    const pos = new Map();
    for (const t of vis) {
      let [x, y] = cam.toScreen(t.x, t.y);
      let ang = t.ang;
      if (t.mode === "station" && t.slot) {
        const st = this.N.stations[t.station];
        const off = t.slot * Math.min(L * 0.5 + 1.5, 64 / Math.max(1, this.slotCount.get(t.station) || 1));
        x += -Math.sin(st.axis) * off;
        y += Math.cos(st.axis) * off;
        ang = st.axis;
      }
      pos.set(t, [x, y, ang]);
    }
    // halos first, so a halo never covers a neighbouring train
    for (const t of vis) {
      const img = this.halos[t.dclass];
      if (!img || t.stale) continue;
      const [x, y] = pos.get(t);
      let r = L * (t.dclass === "late" ? 1.25 : 1.05);
      if (t.dclass === "late" && t.delay >= 30) r *= 1 + 0.14 * Math.sin(now * 4 + (t.x % 7));
      ctx.globalAlpha = t.gone ? Math.max(0, 1 - (now - t.gone) / 3) * 0.9 : 0.9;
      ctx.drawImage(img, x - r, y - r, 2 * r, 2 * r);
    }
    ctx.globalAlpha = 1;
    const sel = opts.selected, hov = opts.hover;
    for (const t of vis) {
      const [x, y, ang] = pos.get(t);
      let alpha = t.stale ? 0.45 : 1;
      if (t.gone) alpha *= Math.max(0, 1 - (now - t.gone) / 3);
      ctx.globalAlpha = alpha;
      if (cars && t.mode === "path" && !t.blend) this.drawConsist(ctx, cam, t, L);
      drawLoco(ctx, x, y, ang, L, t, t === sel || t === hov);
      hits.push({ t, x, y, r: Math.max(7, L * 0.6) });
    }
    ctx.globalAlpha = 1;
    if (sel && pos.has(sel)) {
      const [x, y] = pos.get(sel);
      ctx.strokeStyle = "#f2d16b";
      ctx.lineWidth = 2.2;
      ctx.shadowColor = "rgba(242,209,107,0.9)";
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.arc(x, y, L * 0.9 + 4 + Math.sin(now * 3) * 1.2, 0, Math.PI * 2);
      ctx.stroke();
      ctx.shadowBlur = 0;
    }
    this.lastPos = pos;
    this.lastL = L;
    ctx.restore();
    return hits;
  }

  // Number tags: always for the selected / hovered train, for every train when zoomed right in.
  drawTags(ctx, cam, dpr, opts) {
    const pos = this.lastPos;
    if (!pos) return;
    const L = this.lastL;
    const all = cam.scale >= 2.4;
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = "600 10.5px ui-sans-serif, system-ui, sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const list = [opts.selected, opts.hover].filter((t) => t && pos.has(t));
    if (all) for (const t of pos.keys()) if (!list.includes(t)) list.push(t);
    for (const t of list) {
      const [x, y] = pos.get(t);
      const txt = trainTag(t);
      const w = ctx.measureText(txt).width + 12;
      const box = [x - w / 2, y - L * 0.6 - 17, x + w / 2, y - L * 0.6 - 4];
      const forced = t === opts.selected || t === opts.hover;
      if (!forced && opts.avoid.some((q) => !(box[2] < q[0] || box[0] > q[2] || box[3] < q[1] || box[1] > q[3]))) continue;
      opts.avoid.push(box);
      roundRect(ctx, box[0], box[1], w, 13, 3);
      ctx.fillStyle = forced ? "rgba(40,33,22,0.95)" : "rgba(12,14,18,0.82)";
      ctx.fill();
      if (forced) { ctx.strokeStyle = "#f2d16b"; ctx.lineWidth = 1; ctx.stroke(); }
      ctx.fillStyle = t.color;
      ctx.fillRect(box[0] + 2.5, box[1] + 3, 3, 7);
      ctx.fillStyle = "#efe8d8";
      ctx.fillText(txt, box[0] + 8, box[1] + 7);
    }
    ctx.restore();
  }

  // Carriages behind the locomotive, following the track.
  drawConsist(ctx, cam, t, L) {
    const n = t.group === "hs" ? 3 : t.group === "cer" ? 2 : t.group === "ld" ? 2 : 1;
    const gap = (L * 0.95) / cam.scale;
    for (let k = n; k >= 1; k--) {
      const s = t.s - k * gap;
      if (s < 0) continue;
      const [wx, wy, a] = pointAt(t.path, s);
      const [x, y] = cam.toScreen(wx, wy);
      drawCar(ctx, x, y, a, L * 0.9, t);
    }
  }
}

export function trainTag(t) {
  const r = t.rec;
  return r.k === "C" ? `${r.line || "C"} ${r.n || ""}` : `${t.prod.short} ${r.n}`;
}

function haloSprite(color) {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  const rgb = hexToRgb(color);
  const grd = g.createRadialGradient(32, 32, 4, 32, 32, 32);
  grd.addColorStop(0, rgbStr(rgb, 0.85));
  grd.addColorStop(0.45, rgbStr(rgb, 0.45));
  grd.addColorStop(1, rgbStr(rgb, 0));
  g.fillStyle = grd;
  g.fillRect(0, 0, 64, 64);
  return c;
}

// Top-down locomotive pointing along `ang`. High-speed sets get a long pointed nose, Cercanías a boxy cab.
function drawLoco(ctx, x, y, ang, L, t, hi) {
  const W = t.group === "cer" ? L * 0.42 : L * 0.4;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(ang);
  const body = t.color;
  const dark = rgbStr(shade(t.rgb, -0.55));
  ctx.lineWidth = hi ? 1.6 : 1;
  ctx.strokeStyle = hi ? "#fff6d8" : "rgba(8,8,10,0.9)";
  ctx.fillStyle = body;
  ctx.beginPath();
  if (t.group === "cer") {
    roundRectPath(ctx, -L / 2, -W / 2, L, W, W * 0.28);
  } else {
    const nose = t.group === "hs" ? L * 0.42 : L * 0.28;
    ctx.moveTo(-L / 2 + W * 0.2, -W / 2);
    ctx.lineTo(L / 2 - nose, -W / 2);
    ctx.quadraticCurveTo(L / 2 - nose * 0.25, -W / 2, L / 2, 0);
    ctx.quadraticCurveTo(L / 2 - nose * 0.25, W / 2, L / 2 - nose, W / 2);
    ctx.lineTo(-L / 2 + W * 0.2, W / 2);
    ctx.quadraticCurveTo(-L / 2, W / 2, -L / 2, W * 0.3);
    ctx.lineTo(-L / 2, -W * 0.3);
    ctx.quadraticCurveTo(-L / 2, -W / 2, -L / 2 + W * 0.2, -W / 2);
  }
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  if (L >= 9) {
    // roof stripe / livery accent
    ctx.fillStyle = t.group === "cer" ? "rgba(255,255,255,0.85)" : t.prod.accent;
    if (t.group === "cer") ctx.fillRect(-L * 0.36, -W * 0.12, L * 0.62, W * 0.24);
    else ctx.fillRect(-L * 0.42, -W * 0.1, L * (t.group === "hs" ? 0.5 : 0.56), W * 0.2);
    // windscreen
    ctx.fillStyle = "rgba(20,30,44,0.92)";
    ctx.beginPath();
    if (t.group === "cer") {
      ctx.rect(L / 2 - W * 0.42, -W * 0.36, W * 0.28, W * 0.72);
    } else {
      const nose = t.group === "hs" ? L * 0.42 : L * 0.28;
      ctx.moveTo(L / 2 - nose * 0.85, -W * 0.36);
      ctx.quadraticCurveTo(L / 2 - nose * 0.3, -W * 0.3, L / 2 - nose * 0.22, 0);
      ctx.quadraticCurveTo(L / 2 - nose * 0.3, W * 0.3, L / 2 - nose * 0.85, W * 0.36);
      ctx.closePath();
    }
    ctx.fill();
  } else {
    ctx.fillStyle = dark;
    ctx.fillRect(L * 0.18, -W * 0.18, L * 0.18, W * 0.36);
  }
  ctx.restore();
}

function drawCar(ctx, x, y, ang, L, t) {
  const W = L * 0.38;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(ang);
  ctx.fillStyle = t.group === "cer" ? t.color : rgbStr(shade(t.rgb, -0.08));
  ctx.strokeStyle = "rgba(8,8,10,0.85)";
  ctx.lineWidth = 1;
  roundRectPath(ctx, -L / 2, -W / 2, L, W, W * 0.25);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "rgba(20,30,44,0.55)";
  const nw = 4;
  for (let i = 0; i < nw; i++) ctx.fillRect(-L / 2 + (L / nw) * (i + 0.22), -W * 0.5, (L / nw) * 0.55, W * 0.18);
  for (let i = 0; i < nw; i++) ctx.fillRect(-L / 2 + (L / nw) * (i + 0.22), W * 0.32, (L / nw) * 0.55, W * 0.18);
  ctx.restore();
}

function roundRectPath(ctx, x, y, w, h, r) {
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
}

export { makePath };
