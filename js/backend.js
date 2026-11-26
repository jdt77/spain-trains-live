// Where live data comes from. Three modes:
//   server  the page is served by server.py: use its /api/* endpoints (the original behaviour)
//   client  a static host (GitHub Pages): fetch the raw feeds through the relay in config.js and build the same
//           JSON in the browser with livecore.js (?mode=client forces this, using server.py's /feed/ passthrough
//           when no relay is configured, which is how it is tested locally)
//   none    static host and no relay configured: the map works, live data does not
import { RELAY } from "./config.js";
import { FEED_NAMES, Timetable, decodeTimetable, buildLive, buildAlerts, buildBoard, buildTrain } from "./livecore.js";

// how long this tab reuses a feed before asking the relay again (the relay itself caches 25 s / 60 s)
const CLIENT_TTL = { fleet_ld: 20, vp_cer: 20, tu_cer: 30, tu_ld: 60, alerts: 120 };

async function getJSON(url) {
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

// server.py marks every response with X-Trenes-Server; a HEAD of the page itself answers 200 on any host, so
// telling the two apart costs no failed request (and no console error) on GitHub Pages.
async function serverAnswers() {
  try {
    const r = await fetch("./", { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(3000) });
    return r.ok && r.headers.get("X-Trenes-Server") === "1";
  } catch {
    return false;
  }
}

export async function createBackend() {
  const want = new URLSearchParams(location.search).get("mode");
  if (want !== "client" && (await serverAnswers())) return serverBackend();
  const relay = RELAY.trim().replace(/\/+$/, "");
  if (relay) return clientBackend(relay + "/feed/", `relay ${relay}`);
  if (want === "client") return clientBackend("feed/", "client mode via the local feed passthrough");
  const message = "Live data relay not configured. This static copy of the map needs a relay URL in js/config.js (see the README), or run python3 server.py and open http://localhost:8931.";
  const fail = () => Promise.reject(new Error(message));
  return { mode: "none", label: "no live data source", message, live: fail, alerts: fail, board: fail, train: fail };
}

function serverBackend() {
  return {
    mode: "server",
    label: "local server (server.py)",
    live: () => getJSON("api/live"),
    alerts: () => getJSON("api/alerts"),
    board: (id) => getJSON("api/board?station=" + encodeURIComponent(id)),
    train: (id) => getJSON("api/train?id=" + encodeURIComponent(id)),
  };
}

class FeedClient {
  constructor(base, name, ttl) {
    Object.assign(this, { base, name, ttl, data: null, version: 0, gotAt: 0, upAge: 0, error: null, fails: 0, nextTry: 0, requests: 0, stamp: null, inflight: null });
  }

  fresh() {
    return this.data !== null && Date.now() - this.gotAt < this.ttl * 1000;
  }

  get() {
    if (this.fresh() || Date.now() < this.nextTry) return Promise.resolve(this.data);
    if (!this.inflight) this.inflight = this.load().finally(() => (this.inflight = null));
    return this.inflight;
  }

  async load() {
    this.requests++;
    try {
      const r = await fetch(this.base + this.name, { cache: "no-store", signal: AbortSignal.timeout(15000) });
      if (!r.ok) {
        let msg = `HTTP ${r.status}`;
        try { msg += ": " + ((await r.json()).error || ""); } catch { /* not JSON */ }
        throw new Error(msg);
      }
      const data = JSON.parse(await r.text());
      const stamp = r.headers.get("X-Feed-Fetched");
      if (this.data === null || stamp === null || stamp !== this.stamp) this.version++;
      this.data = data;
      this.stamp = stamp;
      this.gotAt = Date.now();
      this.upAge = Number(r.headers.get("X-Feed-Age")) || 0;
      this.error = r.headers.get("X-Feed-Stale") === "1" ? `relay serving its last good copy (${r.headers.get("X-Feed-Error") || "upstream failed"})` : null;
      this.fails = 0;
    } catch (e) {
      this.fails++;
      this.error = e.name === "TimeoutError" ? "timeout" : e.message;
      this.nextTry = Date.now() + Math.min(120000, 5000 * 2 ** Math.min(this.fails, 5));
    }
    return this.data;
  }

  status() {
    const now = Date.now();
    return {
      ok: this.error === null && this.data !== null,
      age: this.data !== null ? Math.round(this.upAge + (now - this.gotAt) / 1000) : null,
      error: this.error, retry_in: this.error ? Math.max(0, Math.round((this.nextTry - now) / 1000)) : 0,
      requests: this.requests, ttl: this.ttl,
    };
  }
}

function clientBackend(base, label) {
  const clock = () => Date.now() / 1000;
  const feeds = Object.fromEntries(FEED_NAMES.map((n) => [n, new FeedClient(base, n, CLIENT_TTL[n])]));
  const ttPromise = fetch("data/timetable.json.gz")
    .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); })
    .then(decodeTimetable)
    .catch((e) => Timetable.unavailable(`timetable not available (${e.message})`));
  const data = () => Object.fromEntries(FEED_NAMES.map((n) => [n, feeds[n].data]));
  const status = () => Object.fromEntries(FEED_NAMES.map((n) => [n, feeds[n].status()]));
  const refresh = (names) => Promise.all(names.map((n) => feeds[n].get()));
  let key = null, out = null, index = new Map();
  async function live() {
    const tt = await ttPromise;
    await refresh(FEED_NAMES);
    const k = FEED_NAMES.map((n) => feeds[n].version).join(",");
    if (k !== key || !out) {
      ({ out, index } = buildLive(data(), tt, clock(), { alertsVersion: feeds.alerts.version }));
      key = k;
    }
    return { ...out, now: Math.round(clock() * 10) / 10, feeds: status() };
  }
  return {
    mode: "client",
    label,
    live,
    alerts: async () => {
      const tt = await ttPromise;
      await refresh(["alerts"]);
      return buildAlerts(data(), tt, { status: feeds.alerts.status(), version: feeds.alerts.version });
    },
    board: async (id) => {
      const tt = await ttPromise;
      await refresh(["fleet_ld", "vp_cer", "tu_cer", "tu_ld"]);
      return buildBoard(data(), tt, id, clock());
    },
    train: async (id) => {
      await live();
      return buildTrain(await ttPromise, index, id, clock());
    },
  };
}
