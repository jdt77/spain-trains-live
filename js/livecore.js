// Browser (and Node) port of server.py's live logic: the timetable index, Madrid time handling and the
// build_live / build_alerts / build_board / build_train functions. It turns Renfe's raw feeds plus
// data/timetable.json.gz into exactly the JSON shapes that server.py's /api/* endpoints return, so the static site
// (fed by a relay that only passes bytes through) and the local server show the same thing.
//
// Pure module: no DOM, no fetching. tests/equivalence.py checks it against server.py on a saved feed snapshot.
// Python semantics kept on purpose: round() is round-half-to-even, int(float(x)) truncates, sorts are stable.

export const FEED_NAMES = ["fleet_ld", "vp_cer", "tu_cer", "tu_ld", "alerts"];

// --- Python-compatible helpers ------------------------------------------------------------------------------------
const NUM_RE = /^[+-]?(\d+(_\d+)*(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

function pyFloat(v) {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string") {
    const s = v.trim();
    if (NUM_RE.test(s)) return parseFloat(s.replace(/_/g, ""));
    if (/^[+-]?(inf|infinity|nan)$/i.test(s)) return /nan/i.test(s) ? NaN : s.startsWith("-") ? -Infinity : Infinity;
  }
  return null; // TypeError / ValueError in Python
}

// _int(v, default): int(float(v)), default on failure
export function pyInt(v, d = null) {
  const f = pyFloat(v);
  if (f === null || !Number.isFinite(f)) return d;
  return Math.trunc(f) + 0; // + 0 turns -0 into 0
}

// round(x) for a float: half to even
export function pyRound(x) {
  const f = Math.floor(x);
  const diff = x - f;
  let r;
  if (diff > 0.5) r = f + 1;
  else if (diff < 0.5) r = f;
  else r = f % 2 === 0 ? f : f + 1;
  return r + 0;
}

const pyRound1 = (x) => Math.round(x * 10) / 10; // round(x, 1) (half cases are float noise either way)

function sortedStrings(set) {
  return [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function stableSortBy(arr, keyFn) {
  return arr.map((v, i) => [keyFn(v), i, v]).sort((a, b) => {
    const ka = a[0], kb = b[0];
    for (let k = 0; k < ka.length; k++) {
      if (ka[k] < kb[k]) return -1;
      if (ka[k] > kb[k]) return 1;
    }
    return a[1] - b[1];
  }).map((x) => x[2]);
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const obj = (v) => (isObj(v) ? v : {});
const arr = (v) => (Array.isArray(v) ? v : []);
// Python `x or y` truthiness for the values that occur in the feeds
const truthy = (v) => !(v === null || v === undefined || v === false || v === 0 || v === "" || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length));

// --- Europe/Madrid time without a tz database (EU rule), as in server.py -------------------------------------------
function lastSundayUTC(y, m) {
  // m: 1..12 -> epoch seconds of that month's last Sunday, 00:00 UTC
  const d = new Date(Date.UTC(y, m, 0));
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d.getTime() / 1000;
}

export function madridOffset(ts) {
  const y = new Date(ts * 1000).getUTCFullYear();
  const a = lastSundayUTC(y, 3) + 3600;
  const b = lastSundayUTC(y, 10) + 3600;
  return a <= ts && ts < b ? 7200 : 3600;
}

// Naive Madrid local date-time -> epoch seconds
export function localToEpoch(y, mo, d, h = 0, mi = 0, s = 0) {
  const naive = Date.UTC(y, mo - 1, d, h, mi, s) / 1000;
  for (const off of [3600, 7200]) if (madridOffset(naive - off) === off) return naive - off;
  return naive - 3600;
}

export function madridDate(ts) {
  const d = new Date((ts + madridOffset(ts)) * 1000);
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
}

export function parseLocal(s) {
  if (typeof s !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(s.slice(0, 19));
  if (!m) return null;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
  if (dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || h > 23 || mi > 59 || se > 59) return null;
  return localToEpoch(y, mo, d, h, mi, se);
}

const dayNumber = (y, m, d) => Math.round(Date.UTC(y, m - 1, d) / 86400000);

// --- timetable ------------------------------------------------------------------------------------------------
export class Timetable {
  constructor(tt) {
    this.ok = true;
    this.error = null;
    const [by, bm, bd] = tt.base.split("-").map(Number);
    this.base = [by, bm, bd];
    this.baseDay = dayNumber(by, bm, bd);
    this.ndays = tt.ndays;
    this.names = tt.names;
    this.generated = tt.generated ?? null;
    this.trips = [];
    this.byStation = new Map();
    this.ldByNum = new Map();
    this.ldByGtfs = new Map();
    this.cerByKey = new Map();
    this.svcDay = new Map();
    this.daySvc = new Map();
    for (const [nuc, days] of Object.entries(tt.cer_services)) {
      for (const [k, svc] of Object.entries(days)) {
        this.svcDay.set(svc, parseInt(k, 10));
        if (!this.daySvc.has(nuc)) this.daySvc.set(nuc, new Map());
        this.daySvc.get(nuc).set(parseInt(k, 10), svc);
      }
    }
    const push = (m, k, v) => {
      const a = m.get(k);
      if (a) a.push(v);
      else m.set(k, [v]);
    };
    tt.trips.forEach((t, i) => {
      const [kind, num, prod, nuc, line, stops, times, mask, ids] = t;
      this.trips.push({ kind, num, prod, nuc, line, stops, times, mask: mask.toLowerCase(), ids });
      stops.forEach((s, p) => push(this.byStation, s, [i, p]));
      if (kind === "L") {
        push(this.ldByNum, num, i);
        for (const g of ids) this.ldByGtfs.set(g, i);
      } else push(this.cerByKey, `${nuc}|${num}|${line}`, i);
    });
  }

  static unavailable(error) {
    const t = Object.create(Timetable.prototype);
    t.ok = false;
    t.error = error;
    return t;
  }

  dayIndex([y, m, d]) {
    return dayNumber(y, m, d) - this.baseDay;
  }

  today(now) {
    return this.dayIndex(madridDate(now));
  }

  runs(ti, day) {
    if (!(day >= 0 && day < this.ndays)) return 0;
    const hex = this.trips[ti].mask;
    const idx = hex.length - 1 - (day >> 2);
    if (idx < 0) return 0;
    return (parseInt(hex[idx], 16) >> (day & 3)) & 1;
  }

  midnight(day) {
    const d = new Date(Date.UTC(this.base[0], this.base[1] - 1, this.base[2] + day));
    return localToEpoch(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }

  cerTrip(tid) {
    const nuc = tid.slice(0, 2);
    const svc = this.svcDay.has(tid.slice(0, 5)) ? tid.slice(0, 5) : this.svcDay.has(tid.slice(0, 4)) ? tid.slice(0, 4) : null;
    if (!svc) return [null, null];
    const m = /^(\d+)(.+)$/.exec(tid.slice(svc.length));
    if (!m) return [null, null];
    const day = this.svcDay.get(svc);
    for (const ti of this.cerByKey.get(`${nuc}|${m[1]}|${m[2]}`) || []) if (this.runs(ti, day)) return [ti, day];
    return [null, day];
  }

  cerRtId(ti, day) {
    const t = this.trips[ti];
    const svc = this.daySvc.get(t.nuc)?.get(day);
    return svc ? svc + t.num + t.line : null;
  }

  ldTrip(num, stopIds, today) {
    let best = null;
    for (const day of [today, today - 1]) {
      for (const ti of this.ldByNum.get(num) || []) {
        if (!this.runs(ti, day)) continue;
        const stops = this.trips[ti].stops;
        const score = stopIds.filter((s) => stops.includes(s)).length;
        if (best === null || score > best[0]) best = [score, ti, day];
      }
      if (best && best[0] > 0) break;
    }
    return best ? [best[1], best[2]] : [null, null];
  }
}

// Parse data/timetable.json.gz (or plain JSON if a server already decompressed it) from an ArrayBuffer.
export async function decodeTimetable(buf) {
  const u8 = new Uint8Array(buf);
  let text;
  if (u8[0] === 0x1f && u8[1] === 0x8b) {
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream("gzip"));
    text = await new Response(stream).text();
  } else text = new TextDecoder().decode(u8);
  return new Timetable(JSON.parse(text));
}

// --- live --------------------------------------------------------------------------------------------------------
// feeds: {name: parsed JSON or null}; meta: {status: {name: status object}, alertsVersion}
// Returns {out, index}: `out` is what /api/live returns, `index` maps train id -> record (for buildTrain).
export function buildLive(feeds, tt, now, meta = {}) {
  const ok = !!(tt && tt.ok);
  const today = ok ? tt.today(now) : null;
  const trains = [];
  const fl = truthy(feeds.fleet_ld) ? feeds.fleet_ld : {};
  const seen = new Map();
  for (const t of arr(fl.trenes)) {
    if (!isObj(t) || !("latitud" in t) || !("longitud" in t)) continue;
    const lat = pyFloat(t.latitud), lon = pyFloat(t.longitud);
    if (lat === null || lon === null) continue;
    const num = pyStrip("codComercial" in t ? pyStr(t.codComercial) : "");
    seen.set(num, (seen.get(num) || 0) + 1);
    const n = seen.get(num);
    trains.push({
      id: "L" + num + (n === 1 ? "" : `~${n}`), k: "L", p: pyInt(t.codProduct, 0), n: num, lat, lon,
      t: pyInt(t.time, Math.trunc(now)), prev: t.codEstAnt ?? null, next: t.codEstSig ?? null,
      eta: parseLocal(t.horaLlegadaSigEst), delay: pyInt(t.ultRetraso),
      o: t.codOrigen ?? null, d: t.codDestino ?? null, acc: truthy(t.accesible), mat: t.mat ?? null,
    });
  }
  const fleetTime = truthy(fl) ? parseLocal(fl.fechaActualizacion) : null;
  // Cercanías
  const tu = new Map();
  let cancelledCer = 0;
  for (const e of arr(obj(feeds.tu_cer).entity)) {
    const u = obj(obj(e).tripUpdate);
    const trip = obj(u.trip);
    const tid = trip.tripId;
    if (!truthy(tid)) continue;
    if (trip.scheduleRelationship === "CANCELED") cancelledCer++;
    tu.set(tid, u);
  }
  for (const e of arr(obj(feeds.vp_cer).entity)) {
    const v = obj(obj(e).vehicle);
    const pos = obj(v.position);
    const tid = obj(v.trip).tripId;
    if (!truthy(tid) || !("latitude" in pos)) continue;
    const label = truthy(obj(v.vehicle).label) ? obj(v.vehicle).label : "";
    const m = /^([^-]+)-(\d+)/.exec(label);
    const plat = /PLATF\.\(([\p{L}\p{N}_]+)\)/u.exec(label);
    const status = truthy(v.currentStatus) ? v.currentStatus : "";
    const stop = v.stopId ?? null;
    const rec = {
      id: "C" + tid, k: "C", p: "C", tid, nuc: tid.slice(0, 2), line: m ? m[1] : null,
      n: m ? m[2] : obj(v.vehicle).id ?? null, lat: pos.latitude, lon: pos.longitude ?? null,
      t: pyInt(v.timestamp, Math.trunc(now)), st: status, next: stop, prev: null, eta: null, delay: null,
      o: null, d: null, plat: plat ? plat[1] : null, acc: null,
    };
    const u = tu.get(tid);
    let dsec = null;
    if (u && truthy(u)) {
      dsec = pyInt(u.delay);
      for (const s of arr(u.stopTimeUpdate)) {
        if (obj(s).stopId === stop && truthy(obj(s.arrival).time)) {
          rec.eta = pyInt(s.arrival.time);
          if (dsec === null) dsec = pyInt(s.arrival.delay);
        }
      }
      const acc = obj(u.vehicle).wheelchairAccessible;
      rec.acc = acc === "WHEELCHAIR_ACCESSIBLE" ? true : acc === "WHEELCHAIR_INACCESSIBLE" ? false : null;
    }
    rec.delay = dsec !== null ? pyRound(dsec / 60) : null;
    if (ok) {
      const [ti, day] = tt.cerTrip(tid);
      if (ti !== null) {
        const { stops, times, line } = tt.trips[ti];
        rec.o = stops[0];
        rec.d = stops[stops.length - 1];
        rec.line = line;
        const p = stops.indexOf(stop);
        if (p >= 0) {
          const mid = tt.midnight(day);
          const d0 = dsec || 0;
          if (rec.eta === null) rec.eta = mid + times[2 * p] * 60 + d0;
          if (status === "STOPPED_AT") {
            rec.prev = stop;
            rec.dep = mid + times[2 * p + 1] * 60 + d0;
          } else if (status === "IN_TRANSIT_TO" && p + 1 < stops.length && rec.eta <= rec.t + 30) {
            // Renfe's Cercanías IN_TRANSIT_TO names the stop just left (see server.py)
            rec.prev = stop;
            rec.next = stops[p + 1];
            rec.pdep = mid + times[2 * p + 1] * 60 + d0;
            rec.eta = mid + times[2 * p + 2] * 60 + d0;
          } else {
            rec.prev = p > 0 ? stops[p - 1] : stop;
            if (p > 0) rec.pdep = mid + times[2 * p - 1] * 60 + d0;
          }
        }
      }
    }
    trains.push(rec);
  }
  let cancelledLd = 0;
  for (const e of arr(obj(feeds.tu_ld).entity)) if (obj(obj(obj(e).tripUpdate).trip).scheduleRelationship === "CANCELED") cancelledLd++;
  const alerts = truthy(feeds.alerts) ? arr(obj(feeds.alerts).entity) : [];
  const out = {
    now: pyRound1(now),
    fleet_time: fleetTime,
    trains,
    cancelled: { ld: cancelledLd, cer: cancelledCer },
    alerts: { count: alerts.length, version: meta.alertsVersion ?? 0 },
    feeds: meta.status || {},
    timetable: { ok, day: today, error: tt ? (tt.ok ? null : tt.error) : "not loaded" },
  };
  const index = new Map(trains.map((t) => [t.id, t]));
  return { out, index };
}

// --- alerts --------------------------------------------------------------------------------------------------
const ALERT_KINDS = [
  ["lift", /ascensor|escalera|plataforma elevadora|rampa/i],
  ["works", /obras|trabajos|mantenimiento|renovaci/i],
  ["suspended", /suspend|interrump|sin servicio|no prestar|cortad/i],
  ["bus", /autob[uú]s|carretera/i],
  ["delay", /retras|demora|incidencia|aver[ií]a|causas operativas|meteorol/i],
  ["timetable", /horario|frecuencia|servicio especial|refuerz/i],
];
const firstText = (x) => {
  const a = arr(obj(x).translation);
  const tr = a.length ? a : [{}];
  return obj(tr[0]).text ?? null;
};

export function buildAlerts(feeds, tt, meta = {}) {
  const data = truthy(feeds.alerts) ? feeds.alerts : {};
  const out = [];
  for (const e of arr(data.entity)) {
    const a = obj(obj(e).alert);
    const texts = arr(obj(a.descriptionText).translation);
    let text = texts.length ? obj(texts[0]).text ?? null : "";
    const es = texts.find((t) => obj(t).language === "es");
    if (es) text = es.text ?? null;
    const head = firstText(a.headerText);
    const lines = new Set(), nucs = new Set(), stops = new Set();
    for (const ie of arr(a.informedEntity)) {
      const rid = obj(ie).routeId;
      if (truthy(rid)) {
        nucs.add(rid.slice(0, 2));
        const m = /^\d{2}T\d{4}(.+)$/.exec(rid);
        if (m) lines.add(rid.slice(0, 2) + ":" + m[1]);
      }
      if (truthy(obj(ie).stopId)) stops.add(ie.stopId);
    }
    if (tt && tt.ok && !nucs.size) {
      for (const s of stops) {
        for (const [ti] of (tt.byStation.get(s) || []).slice(0, 50)) {
          if (truthy(tt.trips[ti].nuc)) nucs.add(tt.trips[ti].nuc);
        }
      }
    }
    const tx = truthy(text) ? text : "";
    const kind = (ALERT_KINDS.find(([, rx]) => rx.test(tx)) || ["notice"])[0];
    const per = obj((arr(a.activePeriod).length ? arr(a.activePeriod) : [{}])[0]);
    out.push({
      id: obj(e).id ?? null, text: pyStrip(tx), head, kind, lines: sortedStrings(lines), nuc: sortedStrings(nucs),
      stops: sortedStrings(stops), start: pyInt(per.start), end: pyInt(per.end), url: firstText(a.url),
    });
  }
  const sorted = stableSortBy(out, (x) => [-(x.start || 0)]);
  return { alerts: sorted, feed: meta.status || {}, version: meta.version ?? 0 };
}

// str.strip(): whitespace as Python's str.isspace() sees it (differs from JS \s on U+001C-001F, U+0085, U+FEFF)
const PY_WS = "[\\t\\n\\v\\f\\r\\u001c-\\u001f \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const PY_STRIP = new RegExp(`^${PY_WS}+|${PY_WS}+$`, "g");
function pyStrip(s) {
  return s.replace(PY_STRIP, "");
}

// str(x) for the scalar values that occur in the feeds
const pyStr = (v) => (v === null || v === undefined ? "None" : v === true ? "True" : v === false ? "False" : String(v));

// --- boards ----------------------------------------------------------------------------------------------------
function rtIndex(feeds) {
  const ld = new Map();
  for (const t of arr(obj(feeds.fleet_ld).trenes)) {
    const k = pyStr(obj(t).codComercial);
    if (!ld.has(k)) ld.set(k, t);
  }
  const ldTu = new Map(), cerTu = new Map(), cerLive = new Map();
  for (const e of arr(obj(feeds.tu_ld).entity)) {
    const u = obj(obj(e).tripUpdate);
    const tid = obj(u.trip).tripId;
    if (truthy(tid)) ldTu.set(tid, u);
  }
  for (const e of arr(obj(feeds.tu_cer).entity)) {
    const u = obj(obj(e).tripUpdate);
    const tid = obj(u.trip).tripId;
    if (truthy(tid)) cerTu.set(tid, u);
  }
  for (const e of arr(obj(feeds.vp_cer).entity)) {
    const v = obj(obj(e).vehicle);
    const tid = obj(v.trip).tripId;
    if (truthy(tid)) cerLive.set(tid, v);
  }
  return { ld, ldTu, cerTu, cerLive };
}

function rtFor(tt, ti, day, today, rt) {
  const trip = tt.trips[ti];
  const { kind, num } = trip;
  if (kind === "L") {
    for (const g of trip.ids) {
      const u = rt.ldTu.get(g);
      if (u && truthy(u) && (day === today || day === today - 1)) {
        if (obj(u.trip).scheduleRelationship === "CANCELED") return [null, true, null];
        if (u.delay !== null && u.delay !== undefined) {
          const live = rt.ld.get(num);
          return [pyRound(pyInt(u.delay, 0) / 60), false, truthy(live) ? "L" + num : null];
        }
      }
    }
    const live = rt.ld.get(num);
    if (truthy(live) && (day === today || day === today - 1)) return [pyInt(live.ultRetraso), false, "L" + num];
    return [null, false, null];
  }
  const rid = tt.cerRtId(ti, day);
  if (!rid) return [null, false, null];
  const u = rt.cerTu.get(rid);
  const live = rt.cerLive.has(rid) ? "C" + rid : null;
  if (u && truthy(u)) {
    if (obj(u.trip).scheduleRelationship === "CANCELED") return [null, true, null];
    const d = pyInt(u.delay);
    return [d !== null ? pyRound(d / 60) : null, false, live];
  }
  return [null, false, live];
}

export function buildBoard(feeds, tt, station, now, limit = 24) {
  if (!(tt && tt.ok)) return { error: tt ? tt.error : "timetable not loaded" };
  const today = tt.today(now);
  const rt = rtIndex(feeds);
  const dep = [], arrv = [];
  const services = { L: new Set(), C: new Set() };
  const name = (s) => tt.names[s] ?? s;
  for (const [ti, p] of tt.byStation.get(station) || []) {
    const { kind, num, prod, nuc, line, stops, times } = tt.trips[ti];
    if (tt.runs(ti, today)) services[kind].add(ti);
    for (const day of [today - 1, today, today + 1]) {
      if (!tt.runs(ti, day)) continue;
      const mid = tt.midnight(day);
      const ta = mid + times[2 * p] * 60, td = mid + times[2 * p + 1] * 60;
      if (td < now - 3 * 3600 || ta > now + 8 * 3600) continue;
      const [delay, cancelled, live] = rtFor(tt, ti, day, today, rt);
      const base = { kind, prod, num, nuc, line, delay, cancelled, live };
      if (p < stops.length - 1) {
        const est = td + (delay || 0) * 60;
        if (est >= now - 60) dep.push({ ...base, t: td, est, to: name(stops[stops.length - 1]), via: stops.slice(p + 1, -1).map(name).slice(0, 4) });
      }
      if (p > 0) {
        const est = ta + (delay || 0) * 60;
        if (est >= now - 60) arrv.push({ ...base, t: ta, est, frm: name(stops[0]) });
      }
    }
  }
  const byTime = (r) => [r.est, r.t];
  return {
    station, name: name(station), now,
    departures: stableSortBy(dep, byTime).slice(0, limit), arrivals: stableSortBy(arrv, byTime).slice(0, limit),
    today: { ld: services.L.size, cer: services.C.size }, timetable_generated: tt.generated,
  };
}

// --- one train ---------------------------------------------------------------------------------------------------
export function buildTrain(tt, liveIndex, tid, now) {
  if (!(tt && tt.ok)) return { error: tt ? tt.error : "timetable not loaded" };
  const today = tt.today(now);
  let ti = null, day = null, delay = null, curPrev = null, curNext = null;
  const live = liveIndex ? liveIndex.get(tid) : null;
  if (live) {
    delay = live.delay ?? null;
    curPrev = live.prev ?? null;
    curNext = live.next ?? null;
  }
  if (tid.startsWith("L")) {
    const num = tid.slice(1).split("~")[0];
    const hint = live ? ["prev", "next", "o", "d"].map((k) => live[k]).filter(truthy) : [];
    [ti, day] = tt.ldTrip(num, hint, today);
  } else if (tid.startsWith("C")) [ti, day] = tt.cerTrip(tid.slice(1));
  if (ti === null) return { id: tid, stops: [], error: "this train is not in today's timetable" };
  const { kind, num, prod, nuc, line, stops, times, ids } = tt.trips[ti];
  const mid = tt.midnight(day);
  const pn = stops.indexOf(curNext);
  const posNext = curNext !== null && pn >= 0 ? pn : null;
  const out = stops.map((s, p) => {
    const ta = mid + times[2 * p] * 60, td = mid + times[2 * p + 1] * 60;
    const passed = posNext !== null ? p < posNext : td + (delay || 0) * 60 < now;
    const d = !passed ? (delay || 0) * 60 : null;
    return {
      id: s, name: tt.names[s] ?? s, arr: p > 0 ? ta : null, dep: p < stops.length - 1 ? td : null,
      est_arr: d !== null && p > 0 ? ta + d : null, est_dep: d !== null && p < stops.length - 1 ? td + d : null,
      passed, current: s === curNext,
    };
  });
  return { id: tid, kind, num, prod, nuc, line, delay, stops: out, gtfs: kind === "L" ? ids.slice(0, 3) : [tt.cerRtId(ti, day)] };
}
