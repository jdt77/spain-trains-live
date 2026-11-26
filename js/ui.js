// DOM user interface: the company report in the top bar, tooltips, train and station panels, the departures
// board, the Rail Gazette (service notices), search, lens dock, legend, help, about and the minimap.
import { esc, norm, fmtInt, hexToRgb, rgbStr } from "./format.js";
import { HALO, delayClass, trainTag, reliableDelay } from "./trains.js";
import { DELAY_RAMP, DELAY_STOPS } from "./network.js";

const $ = (id) => document.getElementById(id);
const TZ = "Europe/Madrid";
const fHM = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
const fHMS = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", second: "2-digit" });
const fDay = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, weekday: "short", day: "numeric", month: "short" });
const fLong = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, weekday: "long", day: "numeric", month: "long", year: "numeric" });
export const hm = (sec) => (sec ? fHM.format(new Date(sec * 1000)) : "—");
export const hms = (sec) => (sec ? fHMS.format(new Date(sec * 1000)) : "—");

export function ago(sec) {
  if (sec == null || !Number.isFinite(sec)) return "—";
  if (sec < 60) return `${Math.max(0, Math.round(sec))} s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  return `${(sec / 3600).toFixed(1)} h`;
}

export function delayText(d, short = false) {
  if (d == null || !Number.isFinite(d)) return short ? "—" : "no delay data";
  if (d < -30) return short ? "?" : "delay not reliable";
  if (d > 240) return short ? `+${d}′?` : `+${d} min (doubtful)`;
  if (d <= 0) return short ? "on time" : d < 0 ? `on time (${-d} min early)` : "on time";
  return short ? `+${d}′` : `+${d} min late`;
}

export function delayColor(d) {
  const c = HALO[delayClass(reliableDelay(d))];
  return c || "#9a9488";
}

// --- the company report --------------------------------------------------------------------------------------
export function renderReport(st, ctx) {
  const el = $("report");
  const g = st.byGroup;
  const groups = ctx.groups.map((gr) => `<span class="rg" title="${esc(gr.name)}: ${esc(gr.desc)}"><i style="background:${ctx.groupColor[gr.id]}"></i>${fmtInt(g[gr.id] || 0)}</span>`).join("");
  const worst = st.worst;
  el.innerHTML = `
    <button class="kpi kpi-run" data-kpi="running" title="Trains in Renfe's live feeds right now, by kind (click for the breakdown)">
      <span class="k-ic">🚆</span><span class="k-val">${fmtInt(st.total)}</span><span class="k-lbl">running</span><span class="rgs">${groups}</span></button>
    <button class="kpi" data-kpi="punctuality" title="Share of trains with a known delay that are at most 5 minutes late"><span class="k-ic">⏱</span>
      <span class="k-val ${st.punct >= 0.85 ? "pos" : st.punct >= 0.7 ? "warn" : "neg"}">${st.punct == null ? "—" : Math.round(st.punct * 100) + "%"}</span><span class="k-lbl">on time</span></button>
    <button class="kpi" data-kpi="avg" title="Mean delay of trains with a known delay (early trains count as zero)"><span class="k-ic">⌛</span>
      <span class="k-val">${st.avg == null ? "—" : st.avg.toFixed(1)}<small> min</small></span><span class="k-lbl">avg delay</span></button>
    <button class="kpi" data-kpi="worst" ${worst ? `data-train="${esc(worst.id)}"` : ""} title="${worst ? "Most delayed train right now: " + esc(trainTag(worst)) + " (click to select it)" : "No delay data"}"><span class="k-ic">⚠</span>
      <span class="k-val neg">${worst ? "+" + worst.rec.delay : "—"}<small> min</small></span><span class="k-lbl">${worst ? esc(trainTag(worst)) : "worst"}</span></button>
    <span class="kpi kpi-static" title="Trips Renfe has marked as cancelled today in the trip-update feeds (long distance + Cercanías)"><span class="k-ic">✖</span>
      <span class="k-val">${fmtInt((ctx.cancelled?.ld || 0) + (ctx.cancelled?.cer || 0))}</span><span class="k-lbl">cancelled</span></span>
    <button class="kpi" data-kpi="alerts" title="Active Cercanías service notices (click to read the Rail Gazette)"><span class="k-ic">📰</span>
      <span class="k-val">${fmtInt(ctx.alerts)}</span><span class="k-lbl">notices</span></button>`;
}

export function renderFeedState(state) {
  const el = $("feed-state");
  el.className = "feed-state " + state.cls;
  el.innerHTML = `<span class="fs-dot"></span><span class="fs-txt">${esc(state.text)}</span>`;
  el.title = state.title;
}

export function startClock(clock) {
  const el = $("turn");
  const tick = () => {
    const d = new Date(clock() * 1000);
    el.innerHTML = `<span class="turn-lbl">Turn</span> <b>${fHMS.format(d)}</b> <span class="turn-ad">${esc(fDay.format(d))}</span>`;
  };
  tick();
  setInterval(tick, 1000);
}

// --- tooltip ---------------------------------------------------------------------------------------------------
const tip = () => $("tooltip");
export function showTooltip(html, x, y) {
  const t = tip();
  t.innerHTML = html;
  t.hidden = false;
  const r = t.getBoundingClientRect();
  let tx = x + 16, ty = y + 16;
  if (tx + r.width > innerWidth - 8) tx = x - r.width - 16;
  if (ty + r.height > innerHeight - 8) ty = y - r.height - 12;
  t.style.transform = `translate(${Math.max(6, tx)}px, ${Math.max(70, ty)}px)`;
}
export const hideTooltip = () => { tip().hidden = true; };

function badge(t) {
  const r = t.rec;
  if (r.k === "C") return `<span class="pbadge" style="background:${t.color};color:${lineText(t)}">${esc(r.line || "C")}</span>`;
  return `<span class="pbadge" style="background:${t.color};color:${lightOn(t.color) ? "#15120c" : "#fff"}">${esc(t.prod.short)}</span>`;
}
function lineText(t) {
  return lightOn(t.color) ? "#15120c" : "#fff";
}
function lightOn(hex) {
  const c = hexToRgb(hex);
  return c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114 > 150;
}

export function trainTooltip(D, t) {
  const r = t.rec;
  const N = D.N;
  const name = (id) => (id && N.byId.has(id) ? N.stations[N.byId.get(id)].name : id || "?");
  const route = r.o && r.d ? `${esc(name(r.o))} → ${esc(name(r.d))}` : "";
  const nxt = t.mode === "station" ? `At ${esc(name(r.next))}` : r.next ? `Next: ${esc(name(r.next))}${r.eta ? " · " + hm(r.eta) : ""}` : "";
  return `<div class="tt-title">${badge(t)} ${esc(r.k === "C" ? `${r.n || ""} · Cercanías ${N.nuclei[r.nuc]?.name || ""}` : t.prod.name + " " + r.n)}</div>
    ${route ? `<div class="tt-row">${route}</div>` : ""}
    <div class="tt-row muted">${nxt}</div>
    <div class="tt-row"><span class="dot" style="background:${delayColor(r.delay)}"></span>${esc(delayText(r.delay))}</div>`;
}

export function stationTooltip(D, st) {
  const lines = st.lines.slice(0, 10).map((l) => lineChip(D, l)).join("");
  return `<div class="tt-title">${esc(st.name)}</div>
    <div class="tt-row">${fmtInt(st.busy)} trains call today${st.ld && st.cer ? ` <span class="muted">(${fmtInt(st.ld)} long-distance/regional, ${fmtInt(st.cer)} Cercanías)</span>` : ""}</div>
    ${lines ? `<div class="tt-lines">${lines}</div>` : ""}<div class="tt-row muted">Click for the departures board</div>`;
}

export function sectionTooltip(D, sec, st) {
  return `<div class="tt-title">${esc(sec.name)}</div><div class="tt-row">${st.n} train${st.n > 1 ? "s" : ""} on this stretch now · average delay <b>${(st.sum / st.n).toFixed(1)} min</b>, worst +${st.max}</div>`;
}

export function lineChip(D, key) {
  const [nuc, line] = key.split(":");
  const li = D.N.nuclei[nuc]?.lines?.[line];
  if (!li) return "";
  return `<span class="lchip" style="background:${li.color};color:${lightOn(li.color) ? "#15120c" : "#fff"}" title="${esc(D.N.nuclei[nuc].name)} ${esc(line)}: ${esc(li.name)}">${esc(line)}</span>`;
}

// --- panels ----------------------------------------------------------------------------------------------------
function head(title, sub, color, crest, badgeHtml) {
  return `<header class="p-head" style="--cc:${color}"><div class="p-crest">${crest}</div><div class="p-titles"><h2>${title}</h2><div class="p-sub">${sub}</div>${badgeHtml ? `<div class="p-badges">${badgeHtml}</div>` : ""}</div><button class="icon-btn p-close" data-close aria-label="Close">✕</button></header>`;
}

function seriesOf(mat) {
  if (!mat || !/^\d{6}$/.test(mat)) return null;
  return { series: mat.slice(0, 3), unit: mat.slice(3) };
}

export function trainPanel(D, t, itin, opts) {
  const r = t.rec;
  const N = D.N;
  const name = (id) => (id && N.byId.has(id) ? N.stations[N.byId.get(id)].name : id || "—");
  const isC = r.k === "C";
  const nuc = isC ? N.nuclei[r.nuc] : null;
  const title = isC ? `${esc(r.line || "")} <span class="t-num">${esc(r.n || "")}</span>` : `${esc(t.prod.name)} <span class="t-num">${esc(r.n)}</span>`;
  const sub = r.o && r.d ? `<a data-station="${esc(r.o)}">${esc(name(r.o))}</a> → <a data-station="${esc(r.d)}">${esc(name(r.d))}</a>` : isC ? esc(nuc?.name || "Cercanías") : "";
  const dcol = delayColor(r.delay);
  const badges = `<span class="p-badge" style="border-color:${dcol};color:${dcol}">${esc(delayText(r.delay))}</span>` +
    (isC ? `<span class="p-badge">${esc(nuc?.name || "Cercanías")}</span>` : `<span class="p-badge">${esc(D.groupName[t.group] || "")}</span>`) +
    (r.acc === true ? `<span class="p-badge" title="Accessible train (wheelchair) according to Renfe">♿ accessible</span>` : "");
  const crest = `<span class="crest-txt" style="color:${lightOn(t.color) ? "#15120c" : "#fff"}">${esc(isC ? r.line || "C" : t.prod.short)}</span>`;
  let html = head(title, sub, t.color, crest, badges);
  // progress between the previous and the next station
  const prevName = t.mode === "station" ? name(r.next) : name(r.prev);
  const frac = t.mode === "path" && t.path ? Math.max(0, Math.min(1, t.s / t.path.len)) : t.mode === "station" ? 0 : null;
  const nextStop = itin?.stops?.find((s) => s.id === r.next);
  const schedNext = nextStop ? nextStop.arr ?? nextStop.dep : null;
  html += `<section><h4>${t.mode === "station" ? "Standing at" : "Between stations"}</h4>`;
  if (t.mode === "station") {
    const st = itin?.stops?.find((s) => s.id === r.next);
    html += `<div class="leg"><div class="leg-st"><a data-station="${esc(r.next)}">${esc(prevName)}</a></div>
      <div class="muted small">${st?.dep ? `Scheduled departure ${hm(st.dep)}${r.delay > 0 ? `, expected ${hm(st.dep + r.delay * 60)}` : ""}` : r.next === r.d ? "Terminus" : ""}${r.plat ? ` · platform ${esc(r.plat)}` : ""}</div></div>`;
  } else {
    html += `<div class="leg"><div class="leg-row"><a data-station="${esc(r.prev)}">${esc(prevName)}</a><span class="leg-arrow">→</span><a data-station="${esc(r.next)}">${esc(name(r.next))}</a></div>
      <div class="leg-bar"><div class="leg-fill" style="width:${((frac ?? 0) * 100).toFixed(1)}%;background:${t.color}"></div><div class="leg-train" style="left:${((frac ?? 0) * 100).toFixed(1)}%;${frac == null ? "display:none" : ""}"></div></div>
      <div class="leg-times"><span>${schedNext ? `Scheduled ${hm(schedNext)}` : "Schedule —"}</span><span>Expected <b>${hm(r.eta)}</b>${r.eta ? ` (in ${ago(Math.max(0, r.eta - opts.now))})` : ""}</span></div></div>`;
  }
  html += `</section>`;
  const ser = seriesOf(r.mat);
  const speed = t.mode === "path" || t.mode === "free" ? Math.round(t.v * 200 * 3.6) : 0;
  html += `<section><dl class="stats">
    <div class="stat"><dt>Delay</dt><dd style="color:${dcol}">${esc(delayText(r.delay))}</dd></div>
    <div class="stat" title="Estimated from the distance left to the next station and Renfe's expected arrival, blended with the movement between the last two GPS fixes"><dt>Speed (estimated)</dt><dd>${t.mode === "station" ? "stopped" : speed + " km/h"}</dd></div>
    <div class="stat"><dt>Accessible</dt><dd>${r.acc === true ? "♿ yes" : r.acc === false ? "no" : "unknown"}</dd></div>
    ${ser ? `<div class="stat" title="Renfe's 'mat' field: rolling-stock series and unit"><dt>Rolling stock</dt><dd>Series ${esc(ser.series)} · unit ${esc(ser.unit)}</dd></div>` : isC && r.plat ? `<div class="stat"><dt>Platform</dt><dd>${esc(r.plat)}</dd></div>` : `<div class="stat"><dt>Status</dt><dd>${esc((r.st || "").replace(/_/g, " ").toLowerCase() || "—")}</dd></div>`}
    <div class="stat"><dt>GPS fix</dt><dd>${ago(opts.now - r.t)} ago${t.stale ? " <span class='neg'>(stale)</span>" : ""}</dd></div>
    <div class="stat"><dt>Position</dt><dd>${r.lat.toFixed(4)}, ${r.lon.toFixed(4)}</dd></div>
  </dl></section>`;
  html += `<section class="p-actions"><button class="btn" data-follow>${opts.following ? "◉ Following" : "◎ Follow"} <kbd>F</kbd></button><button class="btn" data-zoom>⌖ Zoom to train</button></section>`;
  // itinerary
  html += `<section><h4>Itinerary <span class="muted">· timetable with the current delay carried forward</span></h4>`;
  if (!itin) html += `<div class="muted small">Loading…</div>`;
  else if (!itin.stops?.length) html += `<div class="muted small">${esc(itin.error || "No timetable for this train today.")}</div>`;
  else {
    html += `<ol class="itin">${itin.stops.map((s) => {
      const t0 = s.arr ?? s.dep;
      const est = s.est_arr ?? s.est_dep;
      const late = est && t0 && est - t0 >= 60;
      return `<li class="${s.passed ? "passed" : ""} ${s.current ? "current" : ""}"><span class="it-dot"></span><a data-station="${esc(s.id)}">${esc(s.name)}</a>
        <span class="it-t">${s.arr && s.dep && s.dep - s.arr >= 60 ? `${hm(s.arr)}–${hm(s.dep)}` : hm(t0)}${late && !s.passed ? ` <b class="neg">${hm(est)}</b>` : ""}</span></li>`;
    }).join("")}</ol>`;
  }
  html += `</section>`;
  html += `<footer class="p-foot">${isC ? "Renfe Cercanías GTFS-RT vehicle positions + trip updates" : "Renfe long-distance live fleet (flotaLD)"} · timetable: Renfe GTFS · train id ${esc(t.id)}</footer>`;
  return html;
}

export function stationPanel(D, st, board, tab, here) {
  const lines = st.lines.map((l) => lineChip(D, l)).join("");
  const nucs = st.nuc.map((n) => D.N.nuclei[n]?.name).filter(Boolean);
  const crest = `<span class="crest-ic">${st.tier === 3 ? "🏛" : st.tier === 2 ? "🏠" : "⛺"}</span>`;
  let html = head(esc(st.name), `ADIF code ${esc(st.id)}${nucs.length ? " · Cercanías " + esc(nucs.join(", ")) : ""}`, st.ld * 3 >= st.cer ? "#c9a45c" : "#b8332c", crest, "");
  html += `<section class="p-hero"><div><div class="big">${fmtInt(st.busy)}</div><div class="lbl">trains call here today</div></div>
    <div class="hero-split"><div><b>${fmtInt(st.ld)}</b> <span class="muted">long distance, high speed, regional</span></div><div><b>${fmtInt(st.cer)}</b> <span class="muted">Cercanías / Rodalies</span></div></div></section>`;
  if (lines) html += `<section><h4>Cercanías lines</h4><div class="lines-row">${lines}</div></section>`;
  if (here.length) {
    html += `<section><h4>Trains here or arriving now</h4><div class="chips">${here.map((t) => `<button class="chip" data-train="${esc(t.id)}">${badge(t)} ${esc(t.rec.n || "")} <span style="color:${delayColor(t.rec.delay)}">${esc(delayText(t.rec.delay, true))}</span></button>`).join("")}</div></section>`;
  }
  html += `<section class="board-sec"><div class="board-tabs"><button class="tab ${tab === "dep" ? "on" : ""}" data-tab="dep">Departures</button><button class="tab ${tab === "arr" ? "on" : ""}" data-tab="arr">Arrivals</button><span class="muted small board-note">${board ? "timetable + live delays" : ""}</span></div>`;
  if (!board) html += `<div class="board"><div class="board-empty">Loading the board…</div></div>`;
  else if (board.error) html += `<div class="board"><div class="board-empty">${esc(board.error)}</div></div>`;
  else {
    const rows = tab === "dep" ? board.departures : board.arrivals;
    if (!rows.length) html += `<div class="board"><div class="board-empty">No more ${tab === "dep" ? "departures" : "arrivals"} in the next hours.</div></div>`;
    else {
      html += `<div class="board"><div class="b-row b-head"><span>Time</span><span>Exp.</span><span>Train</span><span>${tab === "dep" ? "To" : "From"}</span></div>${rows.map((r) => {
        const prod = r.kind === "C" ? null : D.N.products[String(r.prod)] || D.N.products["0"];
        const li = r.kind === "C" ? D.N.nuclei[r.nuc]?.lines?.[r.line] : null;
        const col = li ? li.color : prod.color;
        const tag = r.kind === "C" ? esc(r.line) : esc(prod.short);
        const exp = r.cancelled ? `<span class="b-cxl">CANCELLED</span>` : r.delay == null ? `<span class="muted">—</span>` : r.delay <= 0 ? `<span class="pos">on time</span>` : `<span style="color:${delayColor(r.delay)}">${hm(r.est)}</span>`;
        return `<div class="b-row ${r.cancelled ? "cxl" : ""}"><span class="b-time">${hm(r.t)}</span><span class="b-exp">${exp}</span>
          <span class="b-train"><span class="pbadge" style="background:${col};color:${lightOn(col) ? "#15120c" : "#fff"}">${tag}</span> ${r.live ? `<a data-train="${esc(r.live)}" title="Live now: show this train">${esc(r.num)} ●</a>` : esc(r.num)}</span>
          <span class="b-dest" title="${esc(tab === "dep" ? (r.via || []).join(", ") : "")}">${esc(tab === "dep" ? r.to : r.frm)}</span></div>`;
      }).join("")}</div>`;
    }
  }
  html += `</section><footer class="p-foot">Scheduled times from Renfe's GTFS for today; delays from the live feeds where Renfe publishes one for that train. ● = the train is on the map now.</footer>`;
  return html;
}

// --- lens dock and legend --------------------------------------------------------------------------------------
export function renderDock(D, state, counts) {
  const el = $("lens-dock");
  const groupBtns = D.N.groups.map((g, k) => `<button class="lens-btn" data-group="${g.id}" aria-pressed="${!state.hidden.has(g.id)}" title="${esc(g.name)}: ${esc(g.desc)} (key ${k + 1})">
    <span class="lb-sw" style="background:${D.groupColor[g.id]}"></span><span class="lb-name">${esc(g.name)}</span><span class="lb-n">${fmtInt(counts[g.id] || 0)}</span></button>`).join("");
  el.innerHTML = `${groupBtns}<span class="dock-sep"></span>
    <button class="lens-btn" data-lens="delays" aria-pressed="${state.lens === "delays"}" title="Delays lens: colour each stretch of line by the average delay of the trains on it now (D)"><span class="lb-emoji">⏱</span><span class="lb-name">Delays</span></button>
    <button class="lens-btn" data-act="networks" aria-haspopup="dialog" title="Cercanías networks: show or hide each one, or fly to it (N)"><span class="lb-emoji">🚉</span><span class="lb-name">Networks</span><span class="lb-n">${D.N.nucleiIds.length - state.hiddenNuc.size}/${D.N.nucleiIds.length}</span></button>
    <button class="lens-btn" data-act="legend" aria-pressed="${state.legend}" title="Legend (K)"><span class="lb-emoji">🗝</span><span class="lb-name">Legend</span></button>`;
}

export function renderNetworks(D, state, counts) {
  const el = $("net-picker");
  el.innerHTML = `<div class="np-head"><h4>Cercanías networks</h4><span><button class="linkbtn" data-nuc-all="1">all</button> · <button class="linkbtn" data-nuc-all="0">none</button></span></div>
    <div class="np-list">${D.N.nucleiIds.map((id) => {
      const n = D.N.nuclei[id];
      const on = !state.hiddenNuc.has(id);
      const lines = Object.entries(n.lines).slice(0, 12).map(([l, li]) => `<i style="background:${li.color}" title="${esc(l)}"></i>`).join("");
      return `<div class="np-item ${on ? "on" : ""}"><label><input type="checkbox" data-nuc="${id}" ${on ? "checked" : ""}> ${esc(n.name)}</label><span class="np-lines">${lines}</span><span class="np-n" title="trains running now">${fmtInt(counts[id] || 0)}</span><button class="linkbtn" data-fly-nuc="${id}" title="Fly there">⌖</button></div>`;
    }).join("")}</div>`;
}

export function renderLegend(D, state, stats) {
  const el = $("legend");
  el.hidden = !state.legend;
  if (!state.legend) return;
  const prodRows = PRODUCT_ORDER.map((k) => [k, D.N.products[k]]).filter(([, p]) => p).map(([k, p]) =>
    `<button class="lg-row lg-toggle ${state.hiddenProd.has(k) ? "off" : ""}" data-prod="${k}" title="Show / hide ${esc(p.name)} trains"><span class="lg-loco" style="background:${p.color}"></span>${esc(p.name)} <span class="muted">${fmtInt(stats.byProduct[k] || 0)}</span></button>`).join("");
  const halo = (c, txt) => `<div class="lg-row"><span class="lg-halo" style="background:radial-gradient(circle, ${c} 0%, ${c}88 45%, transparent 72%)"></span>${txt}</div>`;
  let html = `<div class="lg-title">Legend <button class="icon-btn" data-act="legend" aria-label="Close legend">✕</button></div>
    <div class="lg-cols"><div><div class="lg-h">Trains <span class="muted small">(click to show / hide)</span></div>${prodRows}
      <div class="lg-row"><span class="lg-loco cer"></span>Cercanías <span class="muted">(line colour) ${fmtInt(stats.byGroup.cer || 0)}</span></div></div>
    <div><div class="lg-h">Delay halo</div>${halo(HALO.ontime, "on time (≤ 5 min)")}${halo(HALO.minor, "6–15 min late")}${halo(HALO.late, "over 15 min (pulses at 30+)")}
      <div class="lg-row"><span class="lg-halo none"></span>no delay data</div>
      <div class="lg-h">Track</div>
      <div class="lg-row"><span class="lg-track hs"></span>high-speed line</div>
      <div class="lg-row"><span class="lg-track conv"></span>conventional line</div>
      <div class="lg-row"><span class="lg-track narrow"></span>metre gauge</div>
      <div class="lg-h">Stations</div><div class="lg-row small muted">Building size = trains calling today; the number on each plate is that count.</div></div></div>`;
  if (state.lens === "delays") {
    const grad = DELAY_RAMP.map((c, i) => `${rgbStr(c)} ${(i / (DELAY_RAMP.length - 1)) * 100}%`).join(",");
    html += `<div class="lg-h">Delays lens · average delay of the trains on each stretch now</div><div class="lg-bar" style="background:linear-gradient(90deg,${grad})"></div>
      <div class="lg-ticks">${DELAY_STOPS.map((v, i) => `<span>${i === DELAY_STOPS.length - 1 ? v + "+" : v}</span>`).join("")}</div><div class="small muted">minutes · grey: no train on that stretch right now</div>`;
  }
  el.innerHTML = html;
}

// --- the Rail Gazette (alerts) ---------------------------------------------------------------------------------
const KICKER = { lift: "Lifts & access", works: "Engineering works", suspended: "Service suspended", bus: "Bus replacement", delay: "Delays", timetable: "Timetable", notice: "Notice" };

export function headline(a) {
  let t = (a.text || "").replace(/#\S+/g, "").replace(/\s+/g, " ").trim();
  // Basque/Spanish bilingual notices are separated by "//" (not the one in "https://"): keep the Spanish half
  const halves = t.split(/(?<!:)\/\/(?=\s|$)/);
  if (halves.length > 1) t = halves[halves.length - 1].trim() || t;
  t = t.replace(/^(línea|linea)\s+/i, "Línea ");
  const noUrl = t.replace(/https?:\/\/\S+/g, "").trim();
  const m = noUrl.match(/^(.{20,140}?[.!?])(\s|$)/);
  let h = m ? m[1] : noUrl.slice(0, 140);
  if (!m && t.length > 140) h = h.replace(/\s+\S*$/, "") + "…";
  return { head: h, body: t.slice(t.indexOf(h) + h.length).trim(), full: t };
}

// Live company-report items at the head of the ticker are updated in place (no restart of the scroll).
export function updateTickerReport(extra) {
  const el = $("ticker-track");
  const items = el.querySelectorAll(".tk-report");
  if (items.length !== extra.length) return false;
  extra.forEach((html, k) => {
    const tmp = document.createElement("span");
    tmp.innerHTML = html;
    items[k].innerHTML = tmp.firstElementChild.innerHTML;
  });
  return true;
}

export function renderTicker(D, alerts, extra) {
  const el = $("ticker-track");
  const items = [...extra, ...alerts.slice(0, 40).map((a) => {
    const nuc = a.nuc.map((n) => D.N.nuclei[n]?.name).filter(Boolean).join(", ");
    return `<span class="tk-item" data-alert="${esc(a.id)}"><b class="tk-kick k-${a.kind}">${esc(KICKER[a.kind] || "Notice")}</b>${nuc ? `<span class="tk-net">${esc(nuc)}:</span> ` : ""}${esc(headline(a).head)}</span>`;
  })];
  el.innerHTML = items.join('<span class="tk-sep">◆</span>');
  el.style.animationDuration = Math.max(60, el.scrollWidth / 55) + "s";
}

export function renderGazette(D, alerts, report) {
  const card = $("gazette-card");
  const now = new Date(D.clock() * 1000);
  const groups = new Map();
  for (const a of alerts) {
    const key = a.nuc[0] || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }
  const keys = [...groups.keys()].sort((a, b) => groups.get(b).length - groups.get(a).length);
  const lead = report;
  const kinds = {};
  for (const a of alerts) kinds[a.kind] = (kinds[a.kind] || 0) + 1;
  card.innerHTML = `<button class="close icon-btn" data-close aria-label="Close the Gazette">✕</button>
    <div class="gz-mast"><div class="gz-ear">Live edition<br>${esc(hm(D.clock()))}</div><h1>The Rail Gazette</h1><div class="gz-ear r">${alerts.length} notices<br>CC BY 4.0 Renfe</div></div>
    <div class="gz-date">${esc(fLong.format(now))} · compiled from Renfe's live feeds, not written by Renfe</div>
    <article class="gz-lead"><h2>${esc(lead.title)}</h2><p>${lead.html}</p></article>
    <div class="gz-kinds">${Object.entries(kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => `<span class="gz-k k-${k}">${esc(KICKER[k] || k)} <b>${n}</b></span>`).join("")}</div>
    <div class="gz-cols">${keys.map((k) => {
      const list = groups.get(k);
      const nm = k ? D.N.nuclei[k]?.name || "Network " + k : "Other notices";
      return `<section class="gz-sec"><h3>${esc(nm)} <span>${list.length}</span></h3>${list.map((a) => {
        const h = headline(a);
        const lines = a.lines.map((l) => lineChip(D, l)).join("");
        return `<div class="gz-item" id="gz-${esc(a.id)}"><div class="gz-kick k-${a.kind}">${esc(KICKER[a.kind] || "Notice")}${a.start ? ` · since ${esc(fDay.format(new Date(a.start * 1000)))} ${esc(hm(a.start))}` : ""}</div>
          <h4>${esc(h.head)}</h4>${h.body ? `<p>${esc(h.body.length > 420 ? h.body.slice(0, 420) + "…" : h.body)}</p>` : ""}${lines ? `<div class="lines-row">${lines}</div>` : ""}</div>`;
      }).join("")}</section>`;
    }).join("")}</div>
    <p class="gz-foot">Notices are Renfe's own Spanish text (GTFS-RT alerts feed, Cercanías only). Headlines are the first sentence; the kicker is assigned from keywords.</p>`;
}

// --- search ----------------------------------------------------------------------------------------------------
export function initSearch(D, getTrains, onPick) {
  const input = $("search-input");
  const box = $("search-results");
  let items = [];
  let on = 0;
  const stIndex = D.N.stations.map((s) => [norm(s.name), s]);
  function run() {
    const q = norm(input.value.trim());
    if (!q) return close();
    const out = [];
    for (const [id, n] of Object.entries(D.N.nuclei)) if (norm(n.name).includes(q)) out.push({ kind: "nuc", id, label: n.name, sub: "Cercanías network" });
    const qn = q.replace(/\s+/g, "");
    for (const t of getTrains()) {
      const r = t.rec;
      const keys = [r.n, (r.line || "") + r.n, t.prod.short + r.n, (r.line || "") + " " + r.n].map((v) => norm(String(v || "")).replace(/\s+/g, ""));
      if (keys.some((k) => k && (k === qn || (qn.length >= 3 && k.startsWith(qn)) || (qn.length >= 3 && k.endsWith(qn))))) out.push({ kind: "train", id: t.id, label: trainTag(t), sub: "live train", t });
      if (out.length > 30) break;
    }
    const st = stIndex.filter(([n]) => n.includes(q)).sort((a, b) => (a[0].startsWith(q) ? 0 : 1) - (b[0].startsWith(q) ? 0 : 1) || b[1].busy - a[1].busy).slice(0, 10);
    for (const [, s] of st) out.push({ kind: "station", id: s.id, label: s.name, sub: `${fmtInt(s.busy)} trains today` });
    items = out.slice(0, 14);
    on = 0;
    if (!items.length) {
      box.innerHTML = `<div class="sr muted">No station, train or network matches</div>`;
    } else {
      box.innerHTML = items.map((it, k) => `<div class="sr ${k === on ? "on" : ""}" data-k="${k}" role="option">${it.kind === "train" ? badge(it.t) : it.kind === "nuc" ? "🚉" : "🏠"} <span class="sr-name">${esc(it.label)}</span><span class="sr-sub">${esc(it.sub)}</span></div>`).join("");
    }
    box.hidden = false;
    input.setAttribute("aria-expanded", "true");
  }
  function close() {
    box.hidden = true;
    input.setAttribute("aria-expanded", "false");
  }
  function pick(k) {
    const it = items[k];
    if (!it) return;
    close();
    input.value = "";
    input.blur();
    onPick(it);
  }
  input.addEventListener("input", run);
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      on = (on + (e.key === "ArrowDown" ? 1 : -1) + items.length) % Math.max(1, items.length);
      box.querySelectorAll(".sr").forEach((el, k) => el.classList.toggle("on", k === on));
    } else if (e.key === "Enter") pick(on);
    else if (e.key === "Escape") { close(); input.blur(); }
  });
  input.addEventListener("blur", () => setTimeout(close, 150));
  box.addEventListener("mousedown", (e) => {
    const el = e.target.closest("[data-k]");
    if (el) { e.preventDefault(); pick(+el.dataset.k); }
  });
  return { focus: () => { input.focus(); input.select(); } };
}

// --- modals ----------------------------------------------------------------------------------------------------
export function initModal(id) {
  const el = $(id);
  const open = () => { el.hidden = false; el.querySelector("[data-close]")?.focus(); };
  const close = () => { el.hidden = true; };
  el.addEventListener("click", (e) => { if (e.target === el || e.target.closest("[data-close]")) close(); });
  return { open, close, isOpen: () => !el.hidden, el };
}

export function renderHelp() {
  $("help-card").innerHTML = `<button class="close icon-btn" data-close aria-label="Close help">✕</button><h2>Controls</h2>
    <table class="tbl keys">
      <tr><td>Drag · scroll · pinch</td><td>pan and zoom (double-click zooms in)</td></tr>
      <tr><td>Click a train / station</td><td>train card / departures board</td></tr>
      <tr><td><kbd>/</kbd> or <kbd>Ctrl</kbd> <kbd>K</kbd></td><td>search stations, train numbers, networks</td></tr>
      <tr><td><kbd>1</kbd>–<kbd>4</kbd></td><td>show / hide high speed, long distance, regional, Cercanías</td></tr>
      <tr><td><kbd>D</kbd></td><td>delays lens</td></tr>
      <tr><td><kbd>N</kbd></td><td>Cercanías networks</td></tr>
      <tr><td><kbd>G</kbd></td><td>the Rail Gazette (service notices)</td></tr>
      <tr><td><kbd>F</kbd></td><td>follow the selected train</td></tr>
      <tr><td><kbd>K</kbd></td><td>legend</td></tr>
      <tr><td><kbd>M</kbd></td><td>minimap</td></tr>
      <tr><td><kbd>0</kbd></td><td>whole country</td></tr>
      <tr><td><kbd>Shift</kbd> + <kbd>M</kbd> <kbd>B</kbd> <kbd>V</kbd> <kbd>S</kbd> <kbd>I</kbd></td><td>fly to Madrid, Barcelona, València, Sevilla, Bilbao</td></tr>
      <tr><td><kbd>+</kbd> <kbd>−</kbd> · arrows</td><td>zoom · pan</td></tr>
      <tr><td><kbd>Esc</kbd></td><td>close / deselect</td></tr>
    </table><p class="muted small">The address bar keeps the view, the selection and the filters, so a link reopens the same screen.</p>`;
}

export function renderAbout(D, meta) {
  const p = D.N.products;
  const prodRows = [...PRODUCT_ORDER, "C"].map((k) => [k, p[k]]).filter(([, v]) => v).map(([k, v]) => `<tr><td><span class="sw" style="background:${v.color}"></span>${esc(v.name)}</td><td>${k === "C" ? "Cercanías feeds" : "codProduct " + esc(k)}</td><td>${esc(PRODUCT_NOTES[k] || "")}</td></tr>`).join("");
  $("about-body").innerHTML = `
    <h2>About &amp; sources</h2>
    <p>Every Renfe train that reports a position, moving on a hex map of Spain. Long-distance, high-speed and regional trains come from Renfe's live fleet feed; Cercanías / Rodalies trains from Renfe's GTFS-Realtime vehicle positions. Stations, lines and boards come from Renfe's published GTFS timetables. Nothing on the map is invented: when a number is missing it is shown as missing.</p>
    <p>This is an independent viewer, not a Renfe product. The game styling is original.</p>
    <h3>Data sources</h3>
    <table class="tbl">
      <tr><td>Long-distance live fleet</td><td><code>tiempo-real.largorecorrido.renfe.com/renfe-visor/flotaLD.json</code>: position, previous/next station, expected arrival, latest delay, product, rolling stock. Renfe Viajeros.</td></tr>
      <tr><td>Cercanías positions</td><td>GTFS-RT <code>vehicle_positions.json</code> (data.renfe.com “Ubicación de los vehículos”, CC BY 4.0)</td></tr>
      <tr><td>Delays &amp; cancellations</td><td>GTFS-RT <code>trip_updates.json</code> and <code>trip_updates_LD.json</code> (“Horarios de viaje”, CC BY 4.0)</td></tr>
      <tr><td>Service notices</td><td>GTFS-RT <code>alerts.json</code> (“Incidencias y avisos”, Cercanías, CC BY 4.0)</td></tr>
      <tr><td>Timetables</td><td>Renfe GTFS: AV/LD/MD <code>google_transit.zip</code> and Cercanías <code>fomento_transit.zip</code> (“Horarios”, CC BY 4.0). Built ${esc(meta.generated || "")}, timetable day ${esc(meta.ref || "")}.</td></tr>
      <tr><td>Basemap</td><td>Hex terrain from the España strategy-map project: IGN/CNIG boundaries via es-atlas (CC BY 4.0), CORINE Land Cover (Copernicus / IGN), Terrarium elevation tiles (AWS Open Data), Natural Earth (public domain).</td></tr>
    </table>
    <p class="small">Attribution: <b>Contains data from Renfe Viajeros (data.renfe.com), licensed under CC BY 4.0</b>. Positions and delays are as published by Renfe and may be late, missing or wrong; do not rely on this map for travel.</p>
    <h3>What the numbers mean</h3>
    <table class="tbl">
      <tr><td>Running</td><td>Trains present in the two live position feeds now (a train waiting at its first station is included).</td></tr>
      <tr><td>On time</td><td>Share of trains with a known delay that are at most 5 minutes late (early counts as on time). Delays below −30 min or above 4 hours are treated as unreliable and left out.</td></tr>
      <tr><td>Avg delay</td><td>Mean delay of those trains, counting early trains as 0.</td></tr>
      <tr><td>Worst</td><td>The most delayed train with a reliable delay.</td></tr>
      <tr><td>Cancelled</td><td>Trips flagged <code>CANCELED</code> in today's trip-update feeds.</td></tr>
      <tr><td>Notices</td><td>Active Cercanías alerts (lifts, works, suspensions, delays…).</td></tr>
      <tr><td>Station size / plate number</td><td>Number of distinct scheduled trains calling at the station today (GTFS calendar for today).</td></tr>
      <tr><td>Delays lens</td><td>The network is split into stretches between junctions; each stretch is coloured by the mean delay of the trains currently on it.</td></tr>
    </table>
    <h3>Products</h3>
    <p>The long-distance feed gives a numeric <code>codProduct</code>. It was decoded by joining live trains to GTFS trips by train number: the GTFS route name and route-id suffix tell the product.</p>
    <table class="tbl">${prodRows}</table>
    <h3>How the map is drawn</h3>
    <p>Renfe's AV/LD GTFS has no track shapes, so long-distance lines are drawn station to station in the order trains call (non-stop runs are folded onto the stations they pass; curves are smoothed through the stations). Where a Cercanías GTFS shape covers a stretch, the real track geometry is used. Trains are drawn on the track between the previous and next station reported by Renfe and move along it at the speed implied by the expected arrival (and the last two GPS fixes) until the next update, never past the next station and never more than four minutes beyond the last fix. Long-distance lines are schematic, so where the real track curves away a train's GPS fix can be 10–20 km from the drawn line; the train card shows the raw position. In Renfe's Cercanías feed <code>IN_TRANSIT_TO</code> names the stop the train has just left (its expected time there is already past for almost all such vehicles), so those trains are placed on the way to the following stop. The map uses a Lambert conformal conic projection with the Canary Islands in an inset (no Renfe trains run there, nor in Ceuta or Melilla).</p>
    <h3>Known gaps</h3>
    <ul class="small">
      <li>Only trains that report a position are shown; the long-distance feed lists roughly a hundred trains at a time, fewer than actually run.</li>
      <li>Renfe publishes a separate GTFS-RT long-distance positions feed (<code>vehicle_positions_LD.json</code>); it was about an hour old while this tool was built, so the fresher flotaLD feed is used instead.</li>
      <li>A few product codes (e.g. 21) do not appear in the GTFS and are shown as “Other service”.</li>
      <li>Some trains standing at their origin report a schedule that has already passed; they are shown parked at the station. A handful report a station far from their GPS fix (depots, stale records); they stay at the fix without moving.</li>
      <li>Many Cercanías positions are reported at the station the train is at or approaching, so commuter trains spend much of their time standing at stations and then run to the next one.</li>
      <li>Long-distance delays are Renfe's latest reported value (<code>ultRetraso</code>); Cercanías delays come from the trip-update feed and are missing for some trains.</li>
      <li>Station boards include only trains in the GTFS; added or replacement services (buses) are not listed.</li>
    </ul>
    <p class="muted small">Live data from the ${esc(meta.source || "?")}. Feeds: ${Object.entries(meta.feeds || {}).map(([k, f]) => `${esc(k)} ${f.ok ? "ok" : "✖ " + esc(f.error || "waiting")}${f.age != null ? ` (${ago(f.age)} old)` : ""}`).join(" · ")}</p>`;
}

const PRODUCT_ORDER = ["2", "28", "3", "10", "11", "13", "16", "18", "19", "0"];
const PRODUCT_NOTES = {
  2: "GTFS “AVE” (AV006, AV016)",
  28: "GTFS “AVLO” (LC112)",
  3: "GTFS “AVANT” / “AVANT EXP” (AV008, VRD)",
  10: "GTFS “AVE Euromed” (GL012)",
  11: "GTFS route type GL023, named “Intercity” in the file; the trains are the Alvia fleet (series 120/121/130/730 in the feed)",
  13: "GTFS “Intercity” (GL026)",
  16: "GTFS “Regional” VRX / VRFV / VRM; Renfe's Media Distancia",
  18: "GTFS “Regional” VRR / VRN",
  19: "GTFS “Regional” VRE (Regional Exprés)",
  0: "codes not found in the GTFS (e.g. 21)",
  C: "15 networks; colour = the line's colour in the GTFS",
};

// --- minimap ---------------------------------------------------------------------------------------------------
export class Minimap {
  constructor(canvas, overview, world, N, onJump) {
    this.cv = canvas;
    this.ov = overview;
    this.world = world;
    this.N = N;
    const w = overview.width;
    const h = overview.height;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = w + "px";
    canvas.style.height = h + "px";
    this.dpr = dpr;
    this.s = w / world.width;
    this.base = document.createElement("canvas");
    this.base.width = w * dpr;
    this.base.height = h * dpr;
    const g = this.base.getContext("2d");
    g.scale(dpr, dpr);
    g.drawImage(overview, 0, 0);
    g.strokeStyle = "rgba(240,225,190,0.75)";
    g.lineWidth = 0.7;
    g.beginPath();
    for (const e of N.edges) {
      const p = e.p;
      g.moveTo(p[0] * this.s, p[1] * this.s);
      for (let i = 2; i < p.length; i += 2) g.lineTo(p[i] * this.s, p[i + 1] * this.s);
    }
    g.stroke();
    document.documentElement.style.setProperty("--mmh", h + 18 + "px");
    const jump = (e) => {
      const r = canvas.getBoundingClientRect();
      onJump((e.clientX - r.left) / this.s, (e.clientY - r.top) / this.s);
    };
    let down = false;
    canvas.addEventListener("pointerdown", (e) => { down = true; canvas.setPointerCapture(e.pointerId); jump(e); });
    canvas.addEventListener("pointermove", (e) => { if (down) jump(e); });
    canvas.addEventListener("pointerup", () => { down = false; });
  }

  draw(cam, trains) {
    const g = this.cv.getContext("2d");
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(this.base, 0, 0);
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const s = this.s;
    for (const t of trains) {
      if (t.x == null) continue;
      g.fillStyle = t.color;
      g.fillRect(t.x * s - 0.8, t.y * s - 0.8, 1.6, 1.6);
    }
    const [x0, y0, x1, y1] = cam.viewRect(0);
    g.strokeStyle = "#f2d16b";
    g.lineWidth = 1.5;
    g.strokeRect(x0 * s, y0 * s, (x1 - x0) * s, (y1 - y0) * s);
  }
}

export function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (el.hidden = true), 2600);
}
