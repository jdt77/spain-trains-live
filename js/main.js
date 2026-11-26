// Spain's trains, live: bootstrap, polling, render loop, input, selection and URL state.
import { makeGrid } from "./hex.js";
import { Camera } from "./camera.js";
import { prepare, TileLayer, drawGeoLabels, renderOverview } from "./render.js";
import { makeProjection } from "./proj.js";
import { prepareNetwork, makeRailOverlay, drawDelayOverlay, projectOnPath, makePath } from "./network.js";
import { TrainLayer, trainTag, reliableDelay } from "./trains.js";
import { drawStations, drawStationLabels, stationSize, cityLabels } from "./stations.js";
import {
  renderReport, renderFeedState, startClock, showTooltip, hideTooltip, trainTooltip, stationTooltip, sectionTooltip,
  trainPanel, stationPanel, renderDock, renderNetworks, renderLegend, renderTicker, renderGazette, headline, initSearch,
  initModal, renderHelp, renderAbout, Minimap, toast, ago, hm, updateTickerReport,
} from "./ui.js";
import { esc } from "./format.js";
import { createBackend } from "./backend.js";

const $ = (id) => document.getElementById(id);
const isMobile = () => matchMedia("(max-width: 700px)").matches;
const POLL_MS = 10000;
const GROUP_COLOR = { hs: "#f4f6f9", ld: "#ffd447", md: "#5ea9ff", cer: "#e8353f" };
const CITY_VIEWS = { M: ["18000", "Madrid", 2.4], B: ["71802", "Barcelona", 2.2], V: ["65000", "València", 3.0], S: ["51003", "Sevilla", 3.0], I: ["13200", "Bilbao", 3.2] };

async function loadJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

async function main() {
  const backendP = createBackend(); // server.py, relay (static site) or none
  const [world, net] = await Promise.all([loadJSON("data/world.json"), loadJSON("data/network.json")]);
  const backend = await backendP;
  const grid = makeGrid(world);
  const P = prepare(world, grid);
  const toWorld = makeProjection(world.projection);
  const N = prepareNetwork(net);
  const towns = cityLabels(N, net.cities);
  N.nucleiIds = Object.keys(N.nuclei).sort((a, b) => N.nuclei[a].name.localeCompare(N.nuclei[b].name));
  let clockOffset = 0;
  const clock = () => (Date.now() + clockOffset) / 1000;
  const D = { world, grid, P, N, clock, groupColor: GROUP_COLOR, groupName: Object.fromEntries(N.groups.map((g) => [g.id, g.name])) };

  const state = {
    hidden: new Set(), hiddenNuc: new Set(), hiddenProd: new Set(), lens: null, legend: false, sel: null, follow: false,
    hoverTrain: null, hoverStation: null, hoverSection: null, boardTab: "dep", pendingTrain: null,
  };
  const trainVisible = (t) => !state.hidden.has(t.group) && !(t.group === "cer" && state.hiddenNuc.has(t.rec.nuc)) &&
    !(t.rec.k === "L" && state.hiddenProd.has(String(N.products[String(t.rec.p)] ? t.rec.p : 0)));
  const stationVisible = (st) => {
    const groups = st.groups.filter((g) => !state.hidden.has(g));
    if (!groups.length) return false;
    if (groups.length === 1 && groups[0] === "cer" && st.nuc.length && st.nuc.every((n) => state.hiddenNuc.has(n))) return false;
    return true;
  };
  const filter = {
    edgeVisible: (e) => {
      const groups = e.groups.filter((g) => !state.hidden.has(g));
      if (!groups.length) return false;
      if (e.cerOnly && e.nucs.length && e.nucs.every((n) => state.hiddenNuc.has(n))) return false;
      return true;
    },
  };

  const canvas = $("map");
  const ctx = canvas.getContext("2d");
  const cam = new Camera(world.width, world.height);
  cam.maxScale = 10;
  const layer = new TileLayer(world, grid, P);
  layer.overlay = makeRailOverlay(N, filter);
  const trains = new TrainLayer(N, toWorld, clock);
  let dpr = 1;
  let hits = { trains: [], stations: [], labels: [] };
  let live = null;
  let alerts = [];
  let alertsVersion = -1;
  let lastOk = 0;
  let failures = 0;
  let stats = emptyStats();
  let secStats = new Map();

  // Spain's extent for framing
  let sx0 = Infinity, sy0 = Infinity, sx1 = -Infinity, sy1 = -Infinity;
  for (let i = 0; i < grid.n; i++) {
    if (!P.isSpain[i]) continue;
    sx0 = Math.min(sx0, grid.cx[i]); sx1 = Math.max(sx1, grid.cx[i]);
    sy0 = Math.min(sy0, grid.cy[i]); sy1 = Math.max(sy1, grid.cy[i]);
  }
  const panelInset = () => (!$("panel").hidden && !isMobile() ? { right: 400 } : {});
  const frameSpain = (animate) => cam.frame(sx0, sy0, sx1, sy1, { pad: 24, insets: { top: 72, bottom: 70, ...panelInset() }, animate });

  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(canvas.clientWidth * dpr);
    canvas.height = Math.round(canvas.clientHeight * dpr);
    cam.resize(canvas.clientWidth, canvas.clientHeight);
  }
  new ResizeObserver(resize).observe(canvas);
  resize();

  // ---- UI wiring
  startClock(clock);
  renderHelp();
  const help = initModal("help");
  const about = initModal("about");
  const gazette = initModal("gazette");
  $("btn-help").addEventListener("click", () => help.open());
  $("btn-about").addEventListener("click", () => { renderAbout(D, { generated: net.generated, ref: net.ref_date, feeds: live?.feeds, source: backend.label }); about.open(); });
  const openGazette = (id) => {
    renderGazette(D, alerts, gazetteLead());
    gazette.open();
    if (id) {
      const el = document.getElementById("gz-" + id);
      if (el) { el.scrollIntoView({ block: "center" }); el.classList.add("flash"); }
    }
  };
  $("ticker").addEventListener("click", (e) => {
    const it = e.target.closest("[data-alert]");
    openGazette(it ? it.dataset.alert : null);
  });
  const overview = renderOverview(world, grid, P, 220);
  const minimap = new Minimap($("minimap"), overview, world, N, (x, y) => { cam.flyTo(x, y, cam.scale, 250); state.follow = false; });
  const mmWrap = $("minimap-wrap"), mmBtn = $("btn-minimap");
  const setMinimap = (on) => { mmWrap.hidden = !on; mmBtn.setAttribute("aria-pressed", String(on)); mmBtn.textContent = on ? "▾" : "🗺"; mmBtn.title = on ? "Hide the minimap (M)" : "Show the minimap (M)"; };
  setMinimap(!isMobile());
  mmBtn.addEventListener("click", () => setMinimap(mmWrap.hidden));
  const search = initSearch(D, () => [...trains.trains.values()].filter((t) => !t.gone), (it) => {
    if (it.kind === "station") selectStation(it.id, true);
    else if (it.kind === "train") selectTrain(it.id, true);
    else if (it.kind === "nuc") flyToNucleus(it.id);
  });

  function refreshDock() {
    renderDock(D, state, stats.byGroup);
    if (!$("net-picker").hidden) renderNetworks(D, state, stats.byNuc);
    renderLegend(D, state, stats);
  }
  $("lens-dock").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.group) toggleGroup(b.dataset.group);
    else if (b.dataset.lens) setLens(state.lens === b.dataset.lens ? null : b.dataset.lens);
    else if (b.dataset.act === "networks") toggleNetworks();
    else if (b.dataset.act === "legend") { state.legend = !state.legend; refreshDock(); scheduleHash(); }
  });
  $("legend").addEventListener("click", (e) => {
    if (e.target.closest("[data-act=legend]")) { state.legend = false; refreshDock(); scheduleHash(); return; }
    const b = e.target.closest("[data-prod]");
    if (b) {
      const k = b.dataset.prod;
      if (state.hiddenProd.has(k)) state.hiddenProd.delete(k);
      else state.hiddenProd.add(k);
      recomputeSections();
      refreshDock();
      scheduleHash();
    }
  });
  $("net-picker").addEventListener("change", (e) => {
    const c = e.target.closest("[data-nuc]");
    if (!c) return;
    if (c.checked) state.hiddenNuc.delete(c.dataset.nuc);
    else state.hiddenNuc.add(c.dataset.nuc);
    filtersChanged();
  });
  $("net-picker").addEventListener("click", (e) => {
    const all = e.target.closest("[data-nuc-all]");
    if (all) {
      state.hiddenNuc = all.dataset.nucAll === "1" ? new Set() : new Set(N.nucleiIds);
      filtersChanged();
    }
    const fly = e.target.closest("[data-fly-nuc]");
    if (fly) flyToNucleus(fly.dataset.flyNuc);
  });
  function toggleNetworks(force) {
    const el = $("net-picker");
    el.hidden = force != null ? !force : !el.hidden;
    if (!el.hidden) renderNetworks(D, state, stats.byNuc);
  }
  function toggleGroup(g) {
    if (state.hidden.has(g)) state.hidden.delete(g);
    else state.hidden.add(g);
    filtersChanged();
  }
  function filtersChanged() {
    layer.invalidate();
    recomputeSections();
    refreshDock();
    scheduleHash();
  }
  function setLens(l) {
    state.lens = l;
    if (l && !state.legend) state.legend = true;
    recomputeSections();
    refreshDock();
    scheduleHash();
  }
  function flyToNucleus(id) {
    const n = N.nuclei[id];
    if (!n?.bbox) return;
    state.hiddenNuc.delete(id);
    filtersChanged();
    const [x0, y0, x1, y1] = n.bbox;
    cam.frame(x0, y0, x1, y1, { pad: 30, insets: { top: 80, bottom: 80, ...panelInset() }, animate: true, duration: 900 });
    state.follow = false;
  }
  $("report").addEventListener("click", (e) => {
    const b = e.target.closest("[data-kpi]");
    if (!b) return;
    if (b.dataset.train) selectTrain(b.dataset.train, true);
    else if (b.dataset.kpi === "alerts") openGazette();
    else if (b.dataset.kpi === "running") { state.legend = true; refreshDock(); }
    else if (b.dataset.kpi === "punctuality" || b.dataset.kpi === "avg") setLens("delays");
  });

  // ---- live data
  async function poll() {
    if (backend.mode === "none") return updateFeedState();
    if (document.hidden) return void setTimeout(poll, 4000); // no polling in background tabs
    let ok = false;
    try {
      const d = await backend.live();
      const off = d.now * 1000 - Date.now();
      clockOffset = lastOk ? clockOffset * 0.7 + off * 0.3 : off;
      live = d;
      const feedOk = { L: !!d.feeds.fleet_ld?.ok, C: !!d.feeds.vp_cer?.ok };
      trains.update(d.trains, feedOk);
      lastOk = Date.now();
      failures = 0;
      ok = true;
      stats = computeStats();
      recomputeSections();
      renderReport(stats, { groups: N.groups, groupColor: GROUP_COLOR, cancelled: d.cancelled, alerts: d.alerts.count || alerts.length });
      refreshDock();
      if (d.alerts.version !== alertsVersion) loadAlerts(d.alerts.version);
      else if (!updateTickerReport(tickerExtras())) renderTicker(D, alerts, tickerExtras());
      if (state.pendingTrain && trains.trains.has(state.pendingTrain)) {
        const id = state.pendingTrain;
        state.pendingTrain = null;
        selectTrain(id, false);
      }
      if (state.sel?.kind === "train") {
        if (!trains.trains.has(state.sel.id)) toast("That train has left the live feed");
        else refreshTrainPanel(true);
      }
    } catch (e) {
      failures++;
      console.warn("live poll failed:", e.message);
    }
    updateFeedState();
    setTimeout(poll, ok ? POLL_MS : Math.min(60000, POLL_MS * 2 ** Math.min(failures, 3)));
  }
  async function loadAlerts(version) {
    try {
      const d = await backend.alerts();
      alerts = d.alerts || [];
      alertsVersion = version ?? d.version;
      renderTicker(D, alerts, tickerExtras());
      if (live) renderReport(stats, { groups: N.groups, groupColor: GROUP_COLOR, cancelled: live.cancelled, alerts: alerts.length });
    } catch (e) {
      console.warn("alerts failed:", e.message);
    }
  }
  function tickerExtras() {
    if (!stats.total) return [];
    const out = [`<span class="tk-item tk-report"><b class="tk-kick k-report">Company report</b>${stats.total} trains on the network · ${stats.punct == null ? "—" : Math.round(stats.punct * 100) + "%"} on time · average delay ${stats.avg == null ? "—" : stats.avg.toFixed(1) + " min"}</span>`];
    if (stats.worst) out.push(`<span class="tk-item tk-report"><b class="tk-kick k-delay">Most delayed</b>${esc(trainTag(stats.worst))} ${esc(routeName(stats.worst))}, ${stats.worst.rec.delay} minutes late</span>`);
    return out;
  }
  function routeName(t) {
    const r = t.rec;
    const nm = (id) => (id && N.byId.has(id) ? N.stations[N.byId.get(id)].city || N.stations[N.byId.get(id)].short : null);
    const o = nm(r.o), d = nm(r.d);
    return o && d ? `${o} → ${d}` : "";
  }
  function gazetteLead() {
    if (!stats.total) return { title: "Waiting for the first dispatch", html: "The live feeds have not answered yet." };
    const p = stats.punct == null ? null : Math.round(stats.punct * 100);
    const title = `${stats.total} trains on the network; ${p == null ? "punctuality unknown" : p + "% running to time"}`;
    const g = stats.byGroup;
    let html = `At ${esc(hm(clock()))} Renfe's live feeds placed ${stats.total} trains on the map: ${g.hs || 0} high-speed, ${g.ld || 0} long-distance, ${g.md || 0} regional and ${g.cer || 0} Cercanías. `;
    if (stats.known) html += `Of the ${stats.known} with a reported delay, ${stats.late15} were more than a quarter of an hour late and the average delay stood at ${stats.avg.toFixed(1)} minutes. `;
    if (stats.worst) html += `The worst-hit service was ${esc(trainTag(stats.worst))} ${esc(routeName(stats.worst))}, running ${stats.worst.rec.delay} minutes behind. `;
    const c = live?.cancelled;
    if (c) html += `The trip-update feeds list ${c.ld} long-distance and ${c.cer} Cercanías trips as cancelled. `;
    const worstNet = Object.entries(stats.nucDelay).filter(([, v]) => v.n >= 4).sort((a, b) => b[1].sum / b[1].n - a[1].sum / a[1].n)[0];
    if (worstNet) html += `Among the commuter networks, ${esc(N.nuclei[worstNet[0]]?.name || worstNet[0])} had the highest average delay (${(worstNet[1].sum / worstNet[1].n).toFixed(1)} min over ${worstNet[1].n} trains). `;
    html += `${alerts.length} service notices are in force; they follow, network by network.`;
    return { title, html };
  }
  function emptyStats() {
    return { total: 0, byGroup: {}, byProduct: {}, byNuc: {}, nucDelay: {}, punct: null, avg: null, worst: null, known: 0, late15: 0 };
  }
  function computeStats() {
    const s = emptyStats();
    let sum = 0, ontime = 0;
    for (const t of trains.trains.values()) {
      if (t.gone) continue;
      s.total++;
      s.byGroup[t.group] = (s.byGroup[t.group] || 0) + 1;
      if (t.rec.k === "L") s.byProduct[String(t.rec.p)] = (s.byProduct[String(t.rec.p)] || 0) + 1;
      else s.byNuc[t.rec.nuc] = (s.byNuc[t.rec.nuc] || 0) + 1;
      const d = reliableDelay(t.rec.delay);
      if (d == null) continue;
      s.known++;
      const dd = Math.max(0, d);
      sum += dd;
      if (dd <= 5) ontime++;
      if (dd > 15) s.late15++;
      if (!s.worst || d > s.worst.rec.delay) s.worst = t;
      if (t.rec.k === "C") {
        const nd = (s.nucDelay[t.rec.nuc] ||= { sum: 0, n: 0 });
        nd.sum += dd;
        nd.n++;
      }
    }
    if (s.known) {
      s.punct = ontime / s.known;
      s.avg = sum / s.known;
    }
    return s;
  }
  function recomputeSections() {
    secStats = new Map();
    if (state.lens !== "delays") return;
    for (const t of trains.trains.values()) {
      if (t.gone || !trainVisible(t)) continue;
      const d = reliableDelay(t.rec.delay);
      if (d == null) continue;
      const secs = new Set();
      if (t.mode === "path" && t.path) for (const k of t.path.edges) secs.add(N.edges[k].sec);
      else if (t.mode === "station") for (const k of N.stations[t.station].edges) secs.add(N.edges[k].sec);
      for (const si of secs) {
        const st = secStats.get(si) || { sum: 0, n: 0, max: 0 };
        st.sum += Math.max(0, d);
        st.n++;
        st.max = Math.max(st.max, d);
        secStats.set(si, st);
      }
    }
  }
  function updateFeedState() {
    const nowMs = Date.now();
    if (backend.mode === "none") return renderFeedState({ cls: "stale", text: "No live data source", title: backend.message });
    if (!lastOk) return renderFeedState({ cls: failures ? "stale" : "", text: failures ? "Data source unreachable" : "Connecting…", title: `Waiting for live data from the ${backend.label}` });
    const since = (nowMs - lastOk) / 1000;
    const f = live.feeds;
    const age = Math.max(f.fleet_ld?.age ?? 0, f.vp_cer?.age ?? 0);
    const bad = Object.entries(f).filter(([k, v]) => k !== "alerts" && !v.ok);
    const FEED_NAME = { fleet_ld: "long-distance positions", vp_cer: "Cercanías positions", tu_cer: "Cercanías delays", tu_ld: "long-distance delays" };
    const title = Object.entries(f).map(([k, v]) => `${k}: ${v.ok ? "ok" : v.error || "no data"}${v.age != null ? `, ${v.age}s old` : ""}`).join("\n");
    if (since > 45) renderFeedState({ cls: "stale", text: `Data stale · ${ago(since + age)}`, title: `The ${backend.label} is not answering; trains are frozen at their last known positions.\n` + title });
    else if (bad.length) renderFeedState({ cls: age > 120 ? "stale" : "warn", text: `Feed trouble: ${bad.map(([k]) => FEED_NAME[k] || k).join(", ")}`, title: "Some Renfe feeds are failing; their trains keep their last positions.\n" + title });
    else renderFeedState({ cls: "live", text: `Live · ${ago(since + age)} ago`, title: `Last update ${hm(lastOk / 1000)} · data from the ${backend.label}\n` + title });
  }
  setInterval(updateFeedState, 1000);

  // ---- selection & panels
  const panel = $("panel");
  let itinerary = null;
  let board = null;
  let boardTimer = 0;
  let routePath = null;

  function selectTrain(id, fly) {
    const t = trains.trains.get(id);
    if (!t) { state.pendingTrain = id; return; }
    clearInterval(boardTimer);
    state.sel = { kind: "train", id };
    itinerary = null;
    routePath = null;
    panel.hidden = false;
    refreshTrainPanel(false);
    panel.scrollTop = 0;
    loadItinerary(id);
    if (fly) {
      cam.flyTo(t.x + (isMobile() ? 0 : 200 / Math.max(cam.scale, 1.4)), t.y, Math.max(cam.scale, 1.4), 800);
    }
    scheduleHash();
  }
  async function loadItinerary(id) {
    try {
      const d = await backend.train(id);
      if (state.sel?.kind !== "train" || state.sel.id !== id) return;
      itinerary = d;
      routePath = buildRoute(d);
      refreshTrainPanel(true);
    } catch (e) {
      itinerary = { stops: [], error: "Could not load the itinerary" };
      refreshTrainPanel(true);
    }
  }
  function buildRoute(it) {
    if (!it?.stops?.length) return null;
    const up = [];
    const stops = it.stops;
    const cur = stops.findIndex((s) => s.current);
    const from = cur >= 0 ? cur : stops.findIndex((s) => !s.passed);
    const segs = { done: [], todo: [] };
    for (let i = 0; i + 1 < stops.length; i++) {
      const p = N.path(stops[i].id, stops[i + 1].id);
      if (!p) continue;
      (from >= 0 && i + 1 < from ? segs.done : segs.todo).push(p);
    }
    const mk = (list) => {
      const path = new Path2D();
      for (const p of list) {
        path.moveTo(p.p[0], p.p[1]);
        for (let i = 2; i < p.p.length; i += 2) path.lineTo(p.p[i], p.p[i + 1]);
      }
      return path;
    };
    return { done: mk(segs.done), todo: mk(segs.todo), stops: stops.map((s) => N.byId.get(s.id)).filter((v) => v != null) };
  }
  function refreshTrainPanel(keepScroll) {
    if (state.sel?.kind !== "train") return;
    const t = trains.trains.get(state.sel.id);
    if (!t) return;
    const top = panel.scrollTop;
    panel.innerHTML = trainPanel(D, t, itinerary, { now: clock(), following: state.follow });
    if (keepScroll) panel.scrollTop = top;
  }
  setInterval(() => { if (state.sel?.kind === "train" && !panel.hidden) refreshTrainPanel(true); }, 2000);

  function selectStation(id, fly) {
    const i = N.byId.get(id);
    if (i == null) return;
    const st = N.stations[i];
    state.sel = { kind: "station", id };
    state.follow = false;
    board = null;
    routePath = null;
    panel.hidden = false;
    refreshStationPanel(false);
    panel.scrollTop = 0;
    loadBoard(id);
    clearInterval(boardTimer);
    boardTimer = setInterval(() => loadBoard(id), 30000);
    if (fly) cam.flyTo(st.x + (isMobile() ? 0 : 200 / Math.max(cam.scale, 1.2)), st.y, Math.max(cam.scale, 1.2), 800);
    scheduleHash();
  }
  async function loadBoard(id) {
    try {
      const d = await backend.board(id);
      if (state.sel?.kind !== "station" || state.sel.id !== id) return;
      board = d;
    } catch (e) {
      board = { error: backend.mode === "none" ? backend.message : `Could not load the board (${e.message})` };
    }
    refreshStationPanel(true);
  }
  function trainsAt(si) {
    const out = [];
    for (const t of trains.trains.values()) {
      if (t.gone) continue;
      const nx = N.byId.get(t.rec.next);
      if ((t.mode === "station" && t.station === si) || (nx === si && t.remaining < 25 && t.mode !== "station")) out.push(t);
    }
    return out.slice(0, 24);
  }
  function refreshStationPanel(keepScroll) {
    if (state.sel?.kind !== "station") return;
    const st = N.stations[N.byId.get(state.sel.id)];
    const top = panel.scrollTop;
    panel.innerHTML = stationPanel(D, st, board, state.boardTab, trainsAt(st.idx));
    if (keepScroll) panel.scrollTop = top;
  }
  function deselect() {
    state.sel = null;
    state.follow = false;
    itinerary = null;
    routePath = null;
    clearInterval(boardTimer);
    panel.hidden = true;
    scheduleHash();
  }
  panel.addEventListener("click", (e) => {
    const el = e.target.closest("[data-close],[data-station],[data-train],[data-tab],[data-follow],[data-zoom]");
    if (!el) return;
    e.preventDefault();
    if (el.dataset.close !== undefined) deselect();
    else if (el.dataset.station) selectStation(el.dataset.station, true);
    else if (el.dataset.train) selectTrain(el.dataset.train, true);
    else if (el.dataset.tab) { state.boardTab = el.dataset.tab; refreshStationPanel(true); }
    else if (el.dataset.follow !== undefined) { state.follow = !state.follow; refreshTrainPanel(true); scheduleHash(); }
    else if (el.dataset.zoom !== undefined) {
      const t = trains.trains.get(state.sel?.id);
      if (t) cam.flyTo(t.x + (isMobile() ? 0 : 200 / 3.5), t.y, 3.5, 700);
    }
  });

  // ---- drawing
  let lastFrame = performance.now();
  let lastMini = 0;
  let frameMs = 0;
  function frame(nowMs) {
    requestAnimationFrame(frame);
    const w0 = performance.now();
    const dt = Math.min(0.25, (nowMs - lastFrame) / 1000);
    lastFrame = nowMs;
    cam.step(nowMs);
    const now = clock();
    trains.step(now, dt);
    const selT = state.sel?.kind === "train" ? trains.trains.get(state.sel.id) : null;
    if (state.follow && selT && !cam.anim) {
      const k = 1 - Math.exp(-dt / 0.35);
      const ox = isMobile() ? 0 : 200 / cam.scale;
      cam.x += (selT.x + ox - cam.x) * k;
      cam.y += (selT.y - cam.y) * k;
      cam.clamp();
    }
    layer.draw(ctx, cam, dpr);
    if (state.lens === "delays") drawDelayOverlay(ctx, cam, dpr, N, secStats);
    if (routePath) drawRoute(routePath, selT);
    const selSt = state.sel?.kind === "station" ? N.stations[N.byId.get(state.sel.id)] : null;
    hits.stations = drawStations(ctx, cam, dpr, N, { visible: stationVisible, selected: selSt, hover: state.hoverStation });
    const avoid = [];
    if (world.inset) {
      const a = cam.toScreen(world.inset.box[0], world.inset.box[1]);
      avoid.push([a[0], a[1], a[0] + 160, a[1] + 40]);
    }
    hits.trains = trains.draw(ctx, cam, dpr, { visible: trainVisible, selected: selT, hover: state.hoverTrain, avoid: [] });
    hits.labels = drawStationLabels(ctx, cam, dpr, N, { visible: stationVisible, selected: selSt, hover: state.hoverStation, avoid, size: stationSize, cities: towns });
    trains.drawTags(ctx, cam, dpr, { avoid, selected: selT, hover: state.hoverTrain });
    drawGeoLabels(ctx, cam, world, dpr, avoid);
    if (!mmWrap.hidden && nowMs - lastMini > 250) {
      lastMini = nowMs;
      minimap.draw(cam, [...trains.trains.values()].filter(trainVisible));
    }
    if (cam.anim || state.follow) scheduleHash();
    frameMs = frameMs * 0.95 + (performance.now() - w0) * 0.05;
  }

  function drawRoute(r, selT) {
    ctx.save();
    ctx.setTransform(cam.scale * dpr, 0, 0, cam.scale * dpr, (cam.vw / 2 - cam.x * cam.scale) * dpr, (cam.vh / 2 - cam.y * cam.scale) * dpr);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    const px = 1 / cam.scale;
    ctx.strokeStyle = "rgba(242,209,107,0.22)";
    ctx.lineWidth = 14 * px;
    ctx.stroke(r.todo);
    ctx.strokeStyle = "rgba(0,0,0,0.7)";
    ctx.lineWidth = 7 * px;
    ctx.stroke(r.todo);
    ctx.strokeStyle = "rgba(255,222,120,0.98)";
    ctx.lineWidth = 3.8 * px;
    ctx.setLineDash([9 * px, 6 * px]);
    ctx.lineDashOffset = -((clock() * 14) % 15) * px;
    ctx.stroke(r.todo);
    ctx.setLineDash([]);
    ctx.strokeStyle = "rgba(200,190,170,0.45)";
    ctx.lineWidth = 2.4 * px;
    ctx.stroke(r.done);
    ctx.restore();
    // stop markers
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (const si of r.stops) {
      const st = N.stations[si];
      const [x, y] = cam.toScreen(st.x, st.y);
      if (x < -10 || y < -10 || x > cam.vw + 10 || y > cam.vh + 10) continue;
      ctx.beginPath();
      ctx.arc(x, y, 3.2, 0, Math.PI * 2);
      ctx.fillStyle = "#f2d16b";
      ctx.fill();
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = "#1a1408";
      ctx.stroke();
    }
    ctx.restore();
  }
  requestAnimationFrame(frame);

  // ---- input
  const pointers = new Map();
  let drag = null, pinch = null, lastClick = 0;

  function hitTest(x, y) {
    let best = null, bd = Infinity;
    for (const h of hits.trains) {
      const d = (x - h.x) ** 2 + (y - h.y) ** 2;
      if (d <= h.r * h.r && d < bd) { best = { kind: "train", t: h.t }; bd = d; }
    }
    if (best) return best;
    for (const h of hits.labels) if (x >= h.x0 && x <= h.x1 && y >= h.y0 && y <= h.y1) return { kind: "station", st: h.st };
    for (let k = hits.stations.length - 1; k >= 0; k--) {
      const h = hits.stations[k];
      if ((x - h.x) ** 2 + (y - h.y) ** 2 <= h.r * h.r) return { kind: "station", st: h.st };
    }
    if (state.lens === "delays") {
      const [wx, wy] = cam.toWorld(x, y);
      const tol = 8 / cam.scale;
      let bs = null, bdist = tol;
      const key = Math.floor(wx / 256) + "," + Math.floor(wy / 256);
      for (const k of N.buckets.get(key) || []) {
        const e = N.edges[k];
        if (!secStats.has(e.sec)) continue;
        const pr = projectOnPath(e, wx, wy);
        if (pr.d < bdist) { bdist = pr.d; bs = e.sec; }
      }
      if (bs != null) return { kind: "section", si: bs };
    }
    return null;
  }
  function hover(x, y, cx, cy) {
    const h = hitTest(x, y);
    state.hoverTrain = h?.kind === "train" ? h.t : null;
    state.hoverStation = h?.kind === "station" ? h.st : null;
    if (h?.kind === "train") showTooltip(trainTooltip(D, h.t), cx, cy);
    else if (h?.kind === "station") showTooltip(stationTooltip(D, h.st), cx, cy);
    else if (h?.kind === "section") showTooltip(sectionTooltip(D, N.sections[h.si], secStats.get(h.si)), cx, cy);
    else hideTooltip();
    canvas.style.cursor = h && h.kind !== "section" ? "pointer" : drag ? "grabbing" : "default";
  }
  function click(x, y) {
    const h = hitTest(x, y);
    if (h?.kind === "train") return selectTrain(h.t.id, false);
    if (h?.kind === "station") return selectStation(h.st.id, false);
    deselect();
  }
  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, [e.offsetX, e.offsetY]);
    toggleNetworks(false);
    if (pointers.size === 1) drag = { x: e.offsetX, y: e.offsetY, x0: e.offsetX, y0: e.offsetY, moved: false };
    else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), cx: (a[0] + b[0]) / 2, cy: (a[1] + b[1]) / 2 };
      drag = null;
    }
  });
  canvas.addEventListener("pointermove", (e) => {
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, [e.offsetX, e.offsetY]);
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2;
      cam.pan(cx - pinch.cx, cy - pinch.cy);
      cam.zoomAt(cx, cy, d / pinch.d);
      pinch = { d, cx, cy };
      state.follow = false;
      return;
    }
    if (drag) {
      if (!drag.moved && Math.hypot(e.offsetX - drag.x0, e.offsetY - drag.y0) > 4) drag.moved = true;
      if (drag.moved) {
        cam.pan(e.offsetX - drag.x, e.offsetY - drag.y);
        drag.x = e.offsetX;
        drag.y = e.offsetY;
        state.follow = false;
        hideTooltip();
        canvas.style.cursor = "grabbing";
      }
      return;
    }
    if (e.pointerType === "mouse") hover(e.offsetX, e.offsetY, e.clientX, e.clientY);
  });
  const end = (e) => {
    pointers.delete(e.pointerId);
    if (pinch && pointers.size < 2) { pinch = null; scheduleHash(); return; }
    if (drag && !drag.moved && e.type === "pointerup") {
      const now = performance.now();
      if (now - lastClick < 300) {
        const [wx, wy] = cam.toWorld(e.offsetX, e.offsetY);
        const s2 = Math.min(cam.maxScale, cam.scale * 2);
        cam.flyTo(wx - (e.offsetX - cam.vw / 2) / s2, wy - (e.offsetY - cam.vh / 2) / s2, s2, 260);
      } else click(e.offsetX, e.offsetY);
      lastClick = now;
    }
    drag = null;
    canvas.style.cursor = "default";
    scheduleHash();
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("pointerleave", () => { if (!drag) { hideTooltip(); state.hoverTrain = null; state.hoverStation = null; } });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    cam.zoomAt(e.offsetX, e.offsetY, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018)));
    hideTooltip();
    scheduleHash();
  }, { passive: false });

  window.addEventListener("keydown", (e) => {
    const typing = e.target.matches("input, textarea");
    if ((e.key === "k" && (e.ctrlKey || e.metaKey)) || (e.key === "/" && !typing)) { e.preventDefault(); search.focus(); return; }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Escape") {
      if (gazette.isOpen()) gazette.close();
      else if (about.isOpen()) about.close();
      else if (help.isOpen()) help.close();
      else if (!$("net-picker").hidden) toggleNetworks(false);
      else deselect();
      return;
    }
    if (gazette.isOpen() || about.isOpen() || help.isOpen()) return;
    const step = 120;
    if (e.shiftKey && CITY_VIEWS[e.key.toUpperCase()]) {
      const [sid, , sc] = CITY_VIEWS[e.key.toUpperCase()];
      const st = N.stations[N.byId.get(sid)];
      if (st) cam.flyTo(st.x, st.y, sc, 1000);
      state.follow = false;
      scheduleHash();
      return;
    }
    switch (e.key) {
      case "ArrowLeft": cam.pan(step, 0); break;
      case "ArrowRight": cam.pan(-step, 0); break;
      case "ArrowUp": cam.pan(0, step); break;
      case "ArrowDown": cam.pan(0, -step); break;
      case "+": case "=": cam.flyTo(cam.x, cam.y, cam.scale * 1.6, 200); break;
      case "-": case "_": cam.flyTo(cam.x, cam.y, cam.scale / 1.6, 200); break;
      case "0": state.follow = false; frameSpain(true); break;
      case "d": case "D": setLens(state.lens === "delays" ? null : "delays"); break;
      case "n": case "N": toggleNetworks(); break;
      case "g": case "G": openGazette(); break;
      case "k": case "K": state.legend = !state.legend; refreshDock(); break;
      case "m": case "M": setMinimap(mmWrap.hidden); break;
      case "f": case "F": if (state.sel?.kind === "train") { state.follow = !state.follow; refreshTrainPanel(true); } break;
      case "?": help.open(); break;
      default:
        if (/^[1-4]$/.test(e.key)) toggleGroup(N.groups[+e.key - 1].id);
        return;
    }
    scheduleHash();
  });

  // ---- URL hash: #@x,y,scale&train=ID&station=ID&lens=delays&hide=hs,ld&nets=-10,-51&legend=1&follow=1
  let hashTimer = 0;
  function scheduleHash() { clearTimeout(hashTimer); hashTimer = setTimeout(writeHash, 400); }
  function writeHash() {
    const parts = [`@${Math.round(cam.x)},${Math.round(cam.y)},${cam.scale.toFixed(3)}`];
    if (state.sel?.kind === "train") parts.push("train=" + encodeURIComponent(state.sel.id));
    else if (state.sel?.kind === "station") parts.push("station=" + state.sel.id);
    else if (state.pendingTrain) parts.push("train=" + encodeURIComponent(state.pendingTrain));
    if (state.lens) parts.push("lens=" + state.lens);
    if (state.hidden.size) parts.push("hide=" + [...state.hidden].join(","));
    if (state.hiddenNuc.size) parts.push("nets=" + [...state.hiddenNuc].map((n) => "-" + n).join(","));
    if (state.hiddenProd.size) parts.push("prod=" + [...state.hiddenProd].map((n) => "-" + n).join(","));
    if (state.legend) parts.push("legend=1");
    if (state.follow) parts.push("follow=1");
    history.replaceState(null, "", "#" + parts.join("&"));
  }
  function readHash() {
    const h = decodeURIComponent(location.hash.slice(1));
    if (!h) return false;
    let framed = false;
    for (const part of h.split("&")) {
      if (part.startsWith("@")) {
        const [x, y, s] = part.slice(1).split(",").map(Number);
        if ([x, y, s].every(Number.isFinite)) { cam.x = x; cam.y = y; cam.scale = s; cam.clamp(); framed = true; }
        continue;
      }
      const [k, v] = part.split("=");
      if (k === "train" && v) state.pendingTrain = v;
      else if (k === "station" && N.byId.has(v)) selectStation(v, false);
      else if (k === "lens" && v === "delays") state.lens = "delays";
      else if (k === "hide") for (const g of v.split(",")) { if (N.groups.some((x) => x.id === g)) state.hidden.add(g); }
      else if (k === "nets") for (const n of v.split(",")) { if (N.nuclei[n.replace("-", "")]) state.hiddenNuc.add(n.replace("-", "")); }
      else if (k === "prod") for (const n of v.split(",")) { if (N.products[n.replace("-", "")]) state.hiddenProd.add(n.replace("-", "")); }
      else if (k === "legend") state.legend = v === "1";
      else if (k === "follow") state.follow = v === "1";
    }
    return framed;
  }

  if (!readHash()) frameSpain(false);
  layer.invalidate();
  refreshDock();
  renderReport(stats, { groups: N.groups, groupColor: GROUP_COLOR, cancelled: null, alerts: 0 });
  updateFeedState();
  $("loading").hidden = true;
  if (backend.mode === "none") {
    const b = $("mode-banner");
    b.textContent = backend.message;
    b.hidden = false;
  }
  poll();
  // small hooks for automated checks (tests run expressions against these)
  const moving = (group) => [...trains.trains.values()].filter((t) => t.mode === "path" && t.v > 0.03 && !t.gone && (!group || t.group === group));
  window.stl = {
    D, cam, trains, state, selectTrain, selectStation, setLens, layer, headline, backend: { mode: backend.mode, label: backend.label },
    stats: () => stats, live: () => live, frameMs: () => +frameMs.toFixed(2),
    sample: (n = 8, group) => moving(group).slice(0, n).map((t) => t.id),
    where: (ids) => JSON.stringify(ids.map((id) => { const t = trains.trains.get(id); return t ? [id, t.group, +t.x.toFixed(1), +t.y.toFixed(1), Math.round(t.v * 720), t.rec.t] : [id, "gone"]; })),
    offTrack: () => JSON.stringify([...trains.trains.values()].filter((t) => t.mode === "free").map((t) => {
      const p = t.rec.prev && t.rec.next && t.rec.prev !== t.rec.next ? N.path(t.rec.prev, t.rec.next) : null;
      const pr = p ? projectOnPath(p, t.fx, t.fy) : null;
      return [t.id, t.rec.prev, t.rec.next, t.rec.st, p ? Math.round(p.len) : null, p ? p.straight : null, pr ? Math.round(pr.d) : null, pr ? Math.round(pr.s) : null];
    })),
    focusTrain: (id, scale = 2.2) => { const t = trains.trains.get(id); if (t) { cam.x = t.x; cam.y = t.y; cam.scale = scale; cam.clamp(); } return !!t; },
  };
}

main().catch((err) => {
  console.error(err);
  const el = $("loading");
  el.hidden = false;
  el.textContent = "Could not start: " + err.message + ". Run python3 server.py and open http://localhost:8931";
});
