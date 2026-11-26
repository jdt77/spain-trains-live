// Stations drawn as buildings sized by how many trains call there today (from the GTFS timetable), and their
// name plates, placed by importance with collision avoidance.
import { roundRect } from "./render.js";

const SERIF = '"Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif';
const SANS = "ui-sans-serif, system-ui, -apple-system, sans-serif";

// Which stations are worth drawing at this zoom.
function minTier(s) {
  if (s < 0.2) return 3;
  if (s < 0.42) return 2;
  return 1;
}

export function stationSize(st, s) {
  const z = Math.pow(s / 0.15, 0.42);
  if (st.tier === 3) return Math.min(36, 11 * z);
  if (st.tier === 2) return Math.min(24, 6.5 * z);
  return Math.min(15, 3.2 * z);
}

export function drawStations(ctx, cam, dpr, N, opts) {
  const s = cam.scale;
  const tmin = minTier(s);
  const hits = [];
  const [x0, y0, x1, y1] = cam.viewRect(30 / s);
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const list = [];
  for (const st of N.stations) {
    const isSel = st === opts.selected;
    if (st.tier < tmin && !isSel && !(st.tier === 0 && s >= 1)) continue;
    if (st.x < x0 || st.x > x1 || st.y < y0 || st.y > y1) continue;
    if (!opts.visible(st) && !isSel) continue;
    list.push(st);
  }
  // small ones first so the big terminals end up on top
  list.sort((a, b) => a.tier - b.tier || a.busy - b.busy);
  for (const st of list) {
    const [x, y] = cam.toScreen(st.x, st.y);
    const w = stationSize(st, s);
    const hi = st === opts.selected || st === opts.hover;
    if (w < 5) drawDot(ctx, x, y, w, st, hi);
    else if (st.tier === 3) drawTerminal(ctx, x, y, w, hi);
    else if (st.tier === 2) drawHouse(ctx, x, y, w, st, hi);
    else drawHalt(ctx, x, y, w, st, hi);
    hits.push({ st, x, y, r: Math.max(6, w * 0.6) });
  }
  ctx.restore();
  return hits;
}

function drawDot(ctx, x, y, w, st, hi) {
  ctx.beginPath();
  ctx.arc(x, y, Math.max(1.8, w * 0.55), 0, Math.PI * 2);
  ctx.fillStyle = st.ld ? "#efe3c4" : "#e6d6d0";
  ctx.fill();
  ctx.lineWidth = hi ? 2 : 1;
  ctx.strokeStyle = hi ? "#f2d16b" : "rgba(10,8,6,0.9)";
  ctx.stroke();
}

// Grand terminal: stone frontage, arched glass train shed, clock.
function drawTerminal(ctx, x, y, w, hi) {
  const h = w * 0.66;
  const bx = x - w / 2, by = y - h / 2;
  ctx.fillStyle = "rgba(0,0,0,0.45)";
  roundRect(ctx, bx + 2, by + 3, w, h, 3);
  ctx.fill();
  // glass shed
  roundRect(ctx, bx, by, w, h * 0.72, Math.min(6, h * 0.3));
  ctx.fillStyle = "#7f97a8";
  ctx.fill();
  ctx.save();
  ctx.clip();
  const ribs = Math.max(3, Math.round(w / 5));
  for (let i = 0; i < ribs; i++) {
    ctx.fillStyle = i % 2 ? "#a9bfcd" : "#8aa3b4";
    ctx.fillRect(bx + (w / ribs) * i, by, w / ribs, h);
  }
  ctx.fillStyle = "rgba(255,255,255,0.22)";
  ctx.fillRect(bx, by, w, h * 0.16);
  ctx.restore();
  // frontage
  const fy = by + h * 0.58;
  ctx.fillStyle = "#e6d7b8";
  ctx.fillRect(bx - w * 0.04, fy, w * 1.08, h * 0.42);
  ctx.fillStyle = "#a8483a";
  ctx.fillRect(bx - w * 0.06, fy - h * 0.06, w * 1.12, h * 0.1);
  ctx.fillStyle = "#5b4636";
  const doors = Math.max(3, Math.round(w / 7));
  for (let i = 0; i < doors; i++) {
    const dx = bx + (w / doors) * (i + 0.3);
    ctx.fillRect(dx, fy + h * 0.16, (w / doors) * 0.4, h * 0.22);
  }
  // clock tower
  if (w >= 16) {
    ctx.fillStyle = "#e6d7b8";
    ctx.fillRect(x - w * 0.09, by - h * 0.18, w * 0.18, h * 0.3);
    ctx.fillStyle = "#a8483a";
    ctx.beginPath();
    ctx.moveTo(x - w * 0.12, by - h * 0.18);
    ctx.lineTo(x, by - h * 0.36);
    ctx.lineTo(x + w * 0.12, by - h * 0.18);
    ctx.fill();
    ctx.fillStyle = "#fff8e6";
    ctx.beginPath();
    ctx.arc(x, by - h * 0.04, w * 0.055, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.lineWidth = hi ? 2.2 : 1.1;
  ctx.strokeStyle = hi ? "#f2d16b" : "rgba(15,10,6,0.95)";
  roundRect(ctx, bx - w * 0.06, by - (w >= 16 ? h * 0.36 : 0), w * 1.12, h + (w >= 16 ? h * 0.36 : 0), 3);
  if (hi) ctx.stroke();
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(15,10,6,0.9)";
  roundRect(ctx, bx, by, w, h, Math.min(6, h * 0.3));
  ctx.stroke();
}

// Mid-size station: building with a tiled roof and a platform canopy.
function drawHouse(ctx, x, y, w, st, hi) {
  const h = w * 0.62;
  const bx = x - w / 2, by = y - h / 2;
  ctx.fillStyle = "rgba(0,0,0,0.4)";
  ctx.fillRect(bx + 1.5, by + 2, w, h);
  ctx.fillStyle = "#8c8f94"; // platform canopy
  ctx.fillRect(bx - w * 0.12, by + h * 0.62, w * 1.24, h * 0.3);
  ctx.fillStyle = "#e9dcc0";
  ctx.fillRect(bx, by + h * 0.25, w, h * 0.5);
  ctx.fillStyle = st.ld ? "#b5503c" : "#c0392b";
  ctx.beginPath();
  ctx.moveTo(bx - w * 0.06, by + h * 0.3);
  ctx.lineTo(bx + w * 0.18, by);
  ctx.lineTo(bx + w * 0.82, by);
  ctx.lineTo(bx + w * 1.06, by + h * 0.3);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = "rgba(0,0,0,0.18)";
  ctx.beginPath();
  ctx.moveTo(x, by);
  ctx.lineTo(bx + w * 0.82, by);
  ctx.lineTo(bx + w * 1.06, by + h * 0.3);
  ctx.lineTo(x, by + h * 0.3);
  ctx.fill();
  if (w >= 10) {
    ctx.fillStyle = "#5b4636";
    for (let i = 0; i < 3; i++) ctx.fillRect(bx + w * (0.16 + i * 0.28), by + h * 0.4, w * 0.12, h * 0.22);
  }
  ctx.lineWidth = hi ? 2 : 1;
  ctx.strokeStyle = hi ? "#f2d16b" : "rgba(15,10,6,0.9)";
  ctx.strokeRect(bx - w * 0.12, by, w * 1.24, h * 0.92);
}

// Small halt: a platform with a shelter.
function drawHalt(ctx, x, y, w, st, hi) {
  const h = w * 0.5;
  ctx.fillStyle = "rgba(0,0,0,0.4)";
  ctx.fillRect(x - w / 2 + 1, y - h / 2 + 1.5, w, h);
  ctx.fillStyle = "#b9b4aa";
  ctx.fillRect(x - w / 2, y - h / 2, w, h);
  ctx.fillStyle = st.cer && !st.ld ? "#c0392b" : "#b5503c";
  ctx.fillRect(x - w * 0.22, y - h * 0.5, w * 0.44, h * 0.55);
  ctx.lineWidth = hi ? 2 : 1;
  ctx.strokeStyle = hi ? "#f2d16b" : "rgba(15,10,6,0.85)";
  ctx.strokeRect(x - w / 2, y - h / 2, w, h);
}

// City labels for the national view: one plate per town, anchored on its busiest station, with the number of
// distinct trains calling at any of its stations today.
export function cityLabels(N, cities) {
  const out = [];
  const anchor = new Map();
  for (const st of N.stations) {
    if (!st.city) continue;
    const a = anchor.get(st.city);
    if (!a || st.ld * 3 + st.cer > a.ld * 3 + a.cer) anchor.set(st.city, st);
  }
  for (const [name, c] of Object.entries(cities || {})) {
    const st = anchor.get(name);
    if (!st || (c.ld < 10 && c.today < 300)) continue;
    out.push({ name, st, today: c.today, ld: c.ld, score: c.ld + c.today * 0.15 });
  }
  out.sort((a, b) => b.score - a.score);
  // a "satellite" is a smaller town within ~30 km of a bigger one (Leganés next to Madrid): national view skips it
  for (let i = 0; i < out.length; i++) {
    for (let j = 0; j < i; j++) {
      if (Math.hypot(out[i].st.x - out[j].st.x, out[i].st.y - out[j].st.y) < 150) {
        out[i].satellite = true;
        break;
      }
    }
  }
  return out;
}

function plate(ctx, bx, by, w, h, cw, fs, name, cnt, gold, hi) {
  roundRect(ctx, bx, by, w, h, 4);
  ctx.fillStyle = hi ? "rgba(38,32,24,0.97)" : "rgba(16,17,21,0.9)";
  ctx.fill();
  ctx.strokeStyle = hi ? "#f2d16b" : gold ? "rgba(201,164,92,0.9)" : "rgba(184,51,44,0.85)";
  ctx.lineWidth = hi ? 1.8 : 1;
  ctx.stroke();
  ctx.save();
  roundRect(ctx, bx, by, cw, h, 4);
  ctx.clip();
  ctx.fillStyle = gold ? "#c9a45c" : "#b8332c";
  ctx.fillRect(bx, by, cw, h);
  ctx.restore();
  ctx.font = `700 ${fs - 1.5}px ${SANS}`;
  ctx.textAlign = "center";
  ctx.fillStyle = gold ? "#1a1408" : "#fff";
  ctx.fillText(cnt, bx + cw / 2, by + h / 2 + 0.5);
  ctx.font = `600 ${fs}px ${SERIF}`;
  ctx.textAlign = "left";
  ctx.fillStyle = "#f5efe0";
  ctx.fillText(name, bx + cw + 6, by + h / 2 + 0.5);
}

const fmtCount = (n) => (n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, "") + "k" : String(n));

// Name plates and labels. Rectangles taken are pushed into opts.avoid; returns hit boxes.
export function drawStationLabels(ctx, cam, dpr, N, opts) {
  const s = cam.scale;
  const avoid = opts.avoid;
  const hits = [];
  const [x0, y0, x1, y1] = cam.viewRect(80 / s);
  const free = (b) => !avoid.some((q) => !(b[2] < q[0] || b[0] > q[2] || b[3] < q[1] || b[1] > q[3]));
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.textBaseline = "middle";
  const place = (x, y, w, h, icon, force) => {
    const cands = [[x - w / 2, y - icon * 0.55 - h - 3], [x - w / 2, y + icon * 0.55 + 3], [x + icon * 0.7 + 3, y - h / 2], [x - icon * 0.7 - 3 - w, y - h / 2]];
    for (const [bx, by] of cands) {
      const b = [bx - 1, by - 1, bx + w + 1, by + h + 1];
      if (force || free(b)) {
        avoid.push(b);
        return [bx, by];
      }
    }
    return null;
  };
  const sel = opts.selected;
  const drawStationLabel = (st, force) => {
    const [x, y] = cam.toScreen(st.x, st.y);
    const isPlate = force || st.tier === 3 || (st.tier === 2 && s < 1.2 && (st.busy >= 60 || (s >= 0.6 && st.ld >= 14)));
    const fs = st.tier === 3 ? 12.5 : st.tier === 2 ? 11.5 : 10.5;
    const hi = st === sel || st === opts.hover;
    const icon = Math.max(6, opts.size(st, s));
    ctx.font = `600 ${fs}px ${SERIF}`;
    const tw = ctx.measureText(st.name).width;
    if (isPlate) {
      const cnt = fmtCount(st.busy);
      ctx.font = `700 ${fs - 1.5}px ${SANS}`;
      const cw = ctx.measureText(cnt).width + 9;
      const w = tw + cw + 12, h = fs + 7;
      const at = place(x, y, w, h, icon, force);
      if (!at) return false;
      plate(ctx, at[0], at[1], w, h, cw, fs, st.name, cnt, st.ld * 3 >= st.cer, hi);
      hits.push({ st, x0: at[0], y0: at[1], x1: at[0] + w, y1: at[1] + h });
    } else {
      const w = tw + 6, h = fs + 4;
      const at = place(x, y, w, h, icon, false);
      if (!at) return false;
      ctx.font = `600 ${fs}px ${SERIF}`;
      ctx.textAlign = "left";
      ctx.lineJoin = "round";
      ctx.lineWidth = 3;
      ctx.strokeStyle = "rgba(10,10,12,0.88)";
      ctx.strokeText(st.name, at[0] + 3, at[1] + h / 2);
      ctx.fillStyle = hi ? "#f2d16b" : st.tier >= 2 ? "#f3ead6" : "#d9d0bd";
      ctx.fillText(st.name, at[0] + 3, at[1] + h / 2);
      hits.push({ st, x0: at[0], y0: at[1], x1: at[0] + w, y1: at[1] + h });
    }
    return true;
  };
  if (sel && opts.visible(sel)) drawStationLabel(sel, true);
  if (s < 0.32) {
    // national: towns
    const budget = s < 0.2 ? 34 : 60;
    let n = 0;
    for (const c of opts.cities) {
      if (n >= budget) break;
      const st = c.st;
      if (st === sel || st.x < x0 || st.x > x1 || st.y < y0 || st.y > y1 || !opts.visible(st)) continue;
      if (s < 0.2 && c.ld < 25 && c.today < 600) continue;
      if (c.satellite && c.ld < 80 && s < 0.26) continue;
      const [x, y] = cam.toScreen(st.x, st.y);
      const fs = c.ld >= 120 || c.today >= 1000 ? 13 : c.ld >= 45 ? 12 : 11;
      ctx.font = `600 ${fs}px ${SERIF}`;
      const tw = ctx.measureText(c.name).width;
      const cnt = fmtCount(c.today);
      ctx.font = `700 ${fs - 1.5}px ${SANS}`;
      const cw = ctx.measureText(cnt).width + 9;
      const w = tw + cw + 12, h = fs + 7;
      const at = place(x, y, w, h, Math.max(6, opts.size(st, s)), false);
      if (!at) continue;
      n++;
      plate(ctx, at[0], at[1], w, h, cw, fs, c.name, cnt, c.ld * 3 >= c.today - c.ld, st === opts.hover);
      hits.push({ st, x0: at[0], y0: at[1], x1: at[0] + w, y1: at[1] + h, city: c });
    }
  } else {
    const budget = s < 0.7 ? 120 : 400;
    const minT = s < 0.6 ? 2 : 1;
    let n = 0;
    for (const st of N.stations) {
      if (n >= budget) break;
      if (st === sel || st.tier < minT) continue;
      if (st.x < x0 || st.x > x1 || st.y < y0 || st.y > y1 || !opts.visible(st)) continue;
      if (drawStationLabel(st, false)) n++;
    }
  }
  ctx.restore();
  return hits;
}
