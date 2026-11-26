// spain-trains-relay: a byte-for-byte relay for Renfe's live open-data feeds (CC BY 4.0, data.renfe.com), so the
// static Trenes de España site can read them despite Renfe sending no CORS headers.
//
//   GET /feed/<name>   name in FEEDS below; nothing from the request (path, query, headers) reaches upstream
//   GET /status        age of each cached feed, without touching upstream
//
// It never parses or rewrites the JSON (the Workers free plan allows ~10 ms CPU per request): the body is passed
// through untouched with its content type. Caching, per Cloudflare data centre:
//   fresh copy   Cache API, 25 s for positions / trip updates, 60 s for alerts, so upstream sees about one request
//                per feed per TTL however many visitors there are;
//   last good    Cache API, 6 h, served (with X-Feed-Stale: 1) when upstream fails;
//   backoff      after a failure upstream is left alone for 2x TTL .. 15 min (Retry-After honoured);
//   memory       the same three layers kept in the isolate too, and concurrent misses share one upstream fetch,
//                which also covers hosts where Cache API writes are not available.
const FEEDS = {
  fleet_ld: { url: "https://tiempo-real.largorecorrido.renfe.com/renfe-visor/flotaLD.json", ttl: 25 },
  vp_cer: { url: "https://gtfsrt.renfe.com/vehicle_positions.json", ttl: 25 },
  tu_cer: { url: "https://gtfsrt.renfe.com/trip_updates.json", ttl: 25 },
  tu_ld: { url: "https://gtfsrt.renfe.com/trip_updates_LD.json", ttl: 25 },
  alerts: { url: "https://gtfsrt.renfe.com/alerts.json", ttl: 60 },
};
const UA = "spain-trains-relay/1.0 (Cloudflare Worker relaying Renfe open data, CC BY 4.0, for the Trenes de Espana live map; https://jdt77.github.io/spain-trains-live/)";
const LAST_GOOD_TTL = 6 * 3600;
const DEFAULT_ORIGINS = "https://jdt77.github.io,http://localhost:8933,http://127.0.0.1:8933,http://localhost:8931";
const EXPOSE = "X-Feed-Name, X-Feed-Fetched, X-Feed-Age, X-Feed-TTL, X-Feed-Stale, X-Feed-Error, X-Feed-Source";

const memory = new Map(); // name -> { body, type, fetched }
const failMem = new Map(); // name -> { until, fails, error }
const inflight = new Map(); // name -> Promise

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const allowed = (env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(",").map((s) => s.trim()).filter(Boolean);
    const okOrigin = !origin || allowed.includes(origin);
    const cors = {};
    if (origin && okOrigin) Object.assign(cors, { "Access-Control-Allow-Origin": origin, "Access-Control-Expose-Headers": EXPOSE, Vary: "Origin" });

    if (request.method === "OPTIONS") {
      if (!okOrigin) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: { ...cors, "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400" } });
    }
    if (request.method !== "GET" && request.method !== "HEAD") return text("method not allowed", 405, { ...cors, Allow: "GET, HEAD, OPTIONS" });
    if (!okOrigin) return text("origin not allowed", 403);

    const path = url.pathname.replace(/\/+$/, "");
    if (path === "/status") return status(url, cors);
    const m = /^\/feed\/([a-z_]+)$/.exec(path);
    if (m && Object.hasOwn(FEEDS, m[1])) return serveFeed(m[1], url, ctx, cors);
    if (path === "" || path === "/") return text(`spain-trains-relay: GET /feed/{${Object.keys(FEEDS).join("|")}} or /status. Renfe open data, CC BY 4.0.`, 200, cors);
    return text("not found", 404, cors);
  },
};

function text(body, status = 200, headers = {}) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers } });
}

const cacheKey = (url, kind, name) => new Request(`${url.origin}/__relay-cache/${kind}/${name}`);
const now = () => Math.floor(Date.now() / 1000);

async function cacheGet(key) {
  try {
    return await caches.default.match(key);
  } catch {
    return undefined;
  }
}

function cachePut(ctx, key, response) {
  ctx.waitUntil(caches.default.put(key, response).catch(() => {}));
}

function relayResponse(name, body, type, fetched, extra, cors) {
  const age = Math.max(0, now() - fetched);
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": type || "application/json",
      "Cache-Control": "no-store",
      "X-Feed-Name": name,
      "X-Feed-TTL": String(FEEDS[name].ttl),
      "X-Feed-Fetched": String(fetched),
      "X-Feed-Age": String(age),
      "X-Feed-Stale": extra.stale ? "1" : "0",
      ...(extra.error ? { "X-Feed-Error": String(extra.error).slice(0, 200) } : {}),
      "X-Feed-Source": extra.source,
      ...cors,
    },
  });
}

async function serveFeed(name, url, ctx, cors) {
  const { ttl } = FEEDS[name];
  // 1. fresh copy, memory then Cache API
  const mem = memory.get(name);
  if (mem && now() - mem.fetched < ttl) return relayResponse(name, mem.body, mem.type, mem.fetched, { source: "memory" }, cors);
  const hit = await cacheGet(cacheKey(url, "fresh", name));
  if (hit) return relayResponse(name, hit.body, hit.headers.get("Content-Type"), Number(hit.headers.get("X-Feed-Fetched")) || now(), { source: "cache" }, cors);
  // 2. upstream (one request per isolate at a time)
  let p = inflight.get(name);
  if (!p) {
    p = refresh(name, url, ctx).finally(() => inflight.delete(name));
    inflight.set(name, p);
  }
  const r = await p;
  if (r.body) return relayResponse(name, r.body, r.type, r.fetched, { source: "upstream" }, cors);
  // 3. upstream failed or backing off: last good copy
  const good = memory.get(name);
  if (good) return relayResponse(name, good.body, good.type, good.fetched, { stale: true, error: r.error, source: "memory-stale" }, cors);
  const cached = await cacheGet(cacheKey(url, "good", name));
  if (cached) return relayResponse(name, cached.body, cached.headers.get("Content-Type"), Number(cached.headers.get("X-Feed-Fetched")) || 0, { stale: true, error: r.error, source: "cache-stale" }, cors);
  return new Response(JSON.stringify({ error: `feed ${name} unavailable: ${r.error}` }), { status: 502, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors } });
}

async function refresh(name, url, ctx) {
  const { ttl } = FEEDS[name];
  const failKey = cacheKey(url, "fail", name);
  const fm = failMem.get(name);
  if (fm && Date.now() < fm.until) return { error: `backing off: ${fm.error}` };
  const fc = await cacheGet(failKey);
  if (fc) return { error: `backing off: ${fc.headers.get("X-Error") || "upstream failed"}` };
  let error, retryAfter = 0;
  try {
    const up = await fetch(FEEDS[name].url, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      cache: "no-store", // we do our own caching; don't let a shared cache add another 30 s on top
      signal: AbortSignal.timeout(12000),
    });
    if (up.ok) {
      const body = await up.arrayBuffer(); // bytes only: never parsed
      if (body.byteLength > 0) {
        const type = up.headers.get("Content-Type") || "application/json";
        const fetched = now();
        memory.set(name, { body, type, fetched });
        failMem.delete(name);
        const headers = { "Content-Type": type, "X-Feed-Fetched": String(fetched) };
        cachePut(ctx, cacheKey(url, "fresh", name), new Response(body, { headers: { ...headers, "Cache-Control": `max-age=${ttl}` } }));
        cachePut(ctx, cacheKey(url, "good", name), new Response(body, { headers: { ...headers, "Cache-Control": `max-age=${LAST_GOOD_TTL}` } }));
        return { body, type, fetched };
      }
      error = "empty body";
    } else {
      error = `HTTP ${up.status}`;
      retryAfter = Number(up.headers.get("Retry-After")) || 0;
      await up.body?.cancel();
    }
  } catch (e) {
    error = e.name === "TimeoutError" ? "upstream timeout" : `${e.name}: ${e.message}`.slice(0, 160);
  }
  const fails = (fm?.fails || 0) + 1;
  const backoff = Math.min(900, Math.max(retryAfter, ttl * 2 ** Math.min(fails, 5)));
  failMem.set(name, { until: Date.now() + backoff * 1000, fails, error });
  cachePut(ctx, failKey, new Response("backoff", { headers: { "Cache-Control": `max-age=${backoff}`, "X-Error": error } }));
  return { error };
}

async function status(url, cors) {
  const out = { relay: "spain-trains-relay", time: now(), feeds: {} };
  for (const [name, { ttl }] of Object.entries(FEEDS)) {
    const mem = memory.get(name);
    const good = mem ? null : await cacheGet(cacheKey(url, "good", name));
    const fetched = mem ? mem.fetched : good ? Number(good.headers.get("X-Feed-Fetched")) : null;
    const fm = failMem.get(name);
    const fc = await cacheGet(cacheKey(url, "fail", name));
    out.feeds[name] = {
      ttl, age: fetched ? now() - fetched : null, fresh: fetched ? now() - fetched < ttl : false,
      backing_off: !!(fc || (fm && Date.now() < fm.until)), error: fm?.error || fc?.headers.get("X-Error") || null,
    };
    good?.body?.cancel();
    fc?.body?.cancel();
  }
  return new Response(JSON.stringify(out, null, 1), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors } });
}
