#!/usr/bin/env python3
"""Spain's trains, live: local server (Python standard library only).

    python3 server.py            # then open http://localhost:8931
    python3 server.py --port 9000

Serves the static app and a small JSON API. Renfe's live feeds send no CORS headers, so the browser cannot read
them directly; this server fetches them on demand, keeps each one for a short time and shares it between all
open tabs (at most one upstream request per feed per TTL), backing off when a feed fails or asks us to slow down.

  /api/live                 trimmed positions + delays of every train (long distance and Cercanías)
  /api/alerts               Cercanías service notices (Renfe "avisos")
  /api/board?station=ID     departures / arrivals for today from the GTFS timetable, with live delays
  /api/train?id=ID          itinerary of one live train
  /api/status               feed health
  /feed/<name>              one raw Renfe feed, passed through from the same cache (fleet_ld, vp_cer, tu_cer,
                            tu_ld, alerts); the same contract as the Cloudflare relay in worker/, so the
                            static site's client mode can be tested locally (open /?mode=client)
"""
import argparse
import collections
import datetime
import gzip
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

ROOT = os.path.dirname(os.path.abspath(__file__))
UA = "spain-trains-live/1.0 (local viewer for Renfe open data, CC BY 4.0; Python urllib)"
FEEDS = {
    # name: (url, ttl seconds)
    "fleet_ld": ("https://tiempo-real.largorecorrido.renfe.com/renfe-visor/flotaLD.json", 25),
    "vp_cer": ("https://gtfsrt.renfe.com/vehicle_positions.json", 25),
    "tu_cer": ("https://gtfsrt.renfe.com/trip_updates.json", 25),
    "tu_ld": ("https://gtfsrt.renfe.com/trip_updates_LD.json", 25),
    "alerts": ("https://gtfsrt.renfe.com/alerts.json", 60),
}
STATIC_DIRS = ("css/", "js/", "data/")
STATIC_FILES = ("index.html",)


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, file=sys.stderr, flush=True)


# --- Europe/Madrid time without a tz database (EU rule: summer time from the last Sunday of March to the last
# Sunday of October, changing at 01:00 UTC). Mainland Spain only, which is where the trains are.
def _last_sunday(y, m):
    d = (datetime.date(y, m + 1, 1) if m < 12 else datetime.date(y + 1, 1, 1)) - datetime.timedelta(days=1)
    return d - datetime.timedelta(days=(d.weekday() + 1) % 7)


def madrid_offset(utc_ts):
    u = datetime.datetime.fromtimestamp(utc_ts, datetime.timezone.utc)
    a = datetime.datetime.combine(_last_sunday(u.year, 3), datetime.time(1), tzinfo=datetime.timezone.utc)
    b = datetime.datetime.combine(_last_sunday(u.year, 10), datetime.time(1), tzinfo=datetime.timezone.utc)
    return 7200 if a <= u < b else 3600


def local_to_epoch(dt):
    """Naive Madrid local datetime -> epoch seconds."""
    naive = dt.replace(tzinfo=datetime.timezone.utc).timestamp()
    for off in (3600, 7200):
        if madrid_offset(naive - off) == off:
            return naive - off
    return naive - 3600


def madrid_now():
    t = time.time()
    return datetime.datetime.fromtimestamp(t + madrid_offset(t), datetime.timezone.utc).replace(tzinfo=None)


def parse_local(s):
    try:
        return local_to_epoch(datetime.datetime.strptime(s[:19], "%Y-%m-%dT%H:%M:%S"))
    except (TypeError, ValueError):
        return None


# --- upstream feeds ----------------------------------------------------------------------------------------------
class Feed:
    def __init__(self, name, url, ttl):
        self.name, self.url, self.ttl = name, url, ttl
        self.lock = threading.Lock()
        self.data = None
        self.ok_at = 0.0  # last time we had a fresh answer (200 or 304)
        self.tried_at = 0.0
        self.error = None
        self.fails = 0
        self.next_try = 0.0
        self.etag = None
        self.last_modified = None
        self.version = 0
        self.requests = 0
        self.bytes = 0
        self.raw = None  # the upstream body as received (decompressed), for /feed/<name>
        self.fetched_at = 0.0  # when that body was fetched

    def fresh(self):
        return self.data is not None and time.time() - self.ok_at < self.ttl

    def get(self):
        if self.fresh():
            return self.data
        with self.lock:  # one upstream request at a time; concurrent callers wait and reuse its result
            if self.fresh() or time.time() < self.next_try:
                return self.data
            self._fetch()
        return self.data

    def _fetch(self):
        self.tried_at = time.time()
        self.requests += 1
        req = urllib.request.Request(self.url, headers={"User-Agent": UA, "Accept": "application/json",
                                                        "Accept-Encoding": "gzip"})
        if self.etag:
            req.add_header("If-None-Match", self.etag)
        if self.last_modified:
            req.add_header("If-Modified-Since", self.last_modified)
        t0 = time.time()
        try:
            with urllib.request.urlopen(req, timeout=12) as r:
                body = r.read()
                if r.headers.get("Content-Encoding") == "gzip":
                    body = gzip.decompress(body)
                data = json.loads(body.decode("utf-8"))
                self.etag = r.headers.get("ETag")
                self.last_modified = r.headers.get("Last-Modified")
            self.data = data
            self.raw = body
            self.fetched_at = time.time()
            self.version += 1
            self.bytes += len(body)
            self.ok_at = time.time()
            self.error = None
            self.fails = 0
            log(f"[feed] {self.name}: {len(body) // 1024} KB in {time.time() - t0:.2f}s")
        except urllib.error.HTTPError as e:
            if e.code == 304:
                self.ok_at = time.time()
                self.error = None
                self.fails = 0
                return
            self._fail(f"HTTP {e.code}", e.headers.get("Retry-After") if e.headers else None)
        except Exception as e:  # network errors, timeouts, bad JSON
            self._fail(f"{type(e).__name__}: {str(e)[:120]}")

    def _fail(self, msg, retry_after=None):
        self.fails += 1
        self.error = msg
        delay = min(600, self.ttl * 2 ** min(self.fails, 5))
        if retry_after:
            try:
                delay = max(delay, min(3600, float(retry_after)))
            except ValueError:
                pass
        self.next_try = time.time() + delay
        log(f"[feed] {self.name}: {msg}; next try in {delay:.0f}s")

    def status(self):
        now = time.time()
        return {"ok": self.error is None and self.data is not None, "age": round(now - self.ok_at) if self.ok_at else None,
                "error": self.error, "retry_in": max(0, round(self.next_try - now)) if self.error else 0,
                "requests": self.requests, "ttl": self.ttl}


feeds = {k: Feed(k, u, t) for k, (u, t) in FEEDS.items()}


def refresh(names):
    stale = [feeds[n] for n in names if not feeds[n].fresh()]
    threads = [threading.Thread(target=f.get, daemon=True) for f in stale]
    for t in threads:
        t.start()
    for t in threads:
        t.join(20)


# --- timetable ---------------------------------------------------------------------------------------------------
class Timetable:
    def __init__(self, path):
        self.ok = False
        self.error = None
        try:
            with gzip.open(path, "rb") as f:
                tt = json.loads(f.read().decode("utf-8"))
        except (OSError, ValueError) as e:
            self.error = f"timetable not available ({e}); run pipeline/build.py"
            log("[timetable]", self.error)
            return
        self.base = datetime.date.fromisoformat(tt["base"])
        self.ndays = tt["ndays"]
        self.names = tt["names"]
        self.generated = tt.get("generated")
        self.trips = []
        self.by_station = collections.defaultdict(list)
        self.ld_by_num = collections.defaultdict(list)
        self.ld_by_gtfs = {}
        self.cer_by_key = collections.defaultdict(list)
        self.svc_day = {}
        self.day_svc = collections.defaultdict(dict)
        for nuc, days in tt["cer_services"].items():
            for k, svc in days.items():
                self.svc_day[svc] = int(k)
                self.day_svc[nuc][int(k)] = svc
        for i, (kind, num, prod, nuc, line, stops, times, mask, ids) in enumerate(tt["trips"]):
            self.trips.append((kind, num, prod, nuc, line, stops, times, int(mask, 16), ids))
            for p, s in enumerate(stops):
                self.by_station[s].append((i, p))
            if kind == "L":
                self.ld_by_num[num].append(i)
                for g in ids:
                    self.ld_by_gtfs[g] = i
            else:
                self.cer_by_key[(nuc, num, line)].append(i)
        self.ok = True
        log(f"[timetable] {len(self.trips)} trips, window {self.base} + {self.ndays} days")

    def day_index(self, date):
        return (date - self.base).days

    def runs(self, ti, day):
        return 0 <= day < self.ndays and (self.trips[ti][7] >> day) & 1

    def midnight(self, day):
        d = self.base + datetime.timedelta(days=day)
        return local_to_epoch(datetime.datetime(d.year, d.month, d.day))

    def cer_trip(self, tid):
        """Realtime Cercanías tripId (service_id + train number + line) -> (trip index, day index)."""
        nuc = tid[:2]
        svc = tid[:5] if tid[:5] in self.svc_day else tid[:4] if tid[:4] in self.svc_day else None
        if not svc:
            return None, None
        m = re.match(r"(\d+)(.+)$", tid[len(svc):])
        if not m:
            return None, None
        day = self.svc_day[svc]
        for ti in self.cer_by_key.get((nuc, m.group(1), m.group(2)), ()):
            if self.runs(ti, day):
                return ti, day
        return None, day

    def cer_rt_id(self, ti, day):
        kind, num, prod, nuc, line = self.trips[ti][:5]
        svc = self.day_svc.get(nuc, {}).get(day)
        return svc + num + line if svc else None

    def ld_trip(self, num, stop_ids, today):
        """Today's (or yesterday's overnight) trip of train `num` calling at the given stops, best match first."""
        best = None
        for day in (today, today - 1):
            for ti in self.ld_by_num.get(num, ()):
                if not self.runs(ti, day):
                    continue
                stops = self.trips[ti][5]
                score = sum(1 for s in stop_ids if s in stops)
                if best is None or score > best[0]:
                    best = (score, ti, day)
            if best and best[0] > 0:
                break
        return (best[1], best[2]) if best else (None, None)


timetable = None


# --- live payload ------------------------------------------------------------------------------------------------
_live_cache = {"key": None, "out": None}
_live_lock = threading.Lock()


def _int(v, default=None):
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return default


def build_live():
    refresh(["fleet_ld", "vp_cer", "tu_cer", "tu_ld"])
    key = tuple(feeds[n].version for n in ("fleet_ld", "vp_cer", "tu_cer", "tu_ld", "alerts"))
    with _live_lock:
        if _live_cache["key"] == key and _live_cache.get("out") is not None:
            return _live_body(_live_cache["out"])
        now = time.time()
        today = timetable.day_index(madrid_now().date()) if timetable and timetable.ok else None
        trains = []
        # long distance / high speed / MD
        fl = feeds["fleet_ld"].data or {}
        seen = collections.Counter()
        for t in fl.get("trenes", []) or []:
            try:
                lat, lon = float(t["latitud"]), float(t["longitud"])
            except (KeyError, TypeError, ValueError):
                continue
            num = str(t.get("codComercial", "")).strip()
            seen[num] += 1
            tid = "L" + num + ("" if seen[num] == 1 else f"~{seen[num]}")
            trains.append({
                "id": tid, "k": "L", "p": _int(t.get("codProduct"), 0), "n": num, "lat": lat, "lon": lon,
                "t": _int(t.get("time"), int(now)), "prev": t.get("codEstAnt"), "next": t.get("codEstSig"),
                "eta": parse_local(t.get("horaLlegadaSigEst")), "delay": _int(t.get("ultRetraso")),
                "o": t.get("codOrigen"), "d": t.get("codDestino"), "acc": bool(t.get("accesible")),
                "mat": t.get("mat"),
            })
        fleet_time = parse_local(fl.get("fechaActualizacion")) if fl else None
        # Cercanías
        tu = {}
        cancelled_cer = 0
        for e in (feeds["tu_cer"].data or {}).get("entity", []) or []:
            u = e.get("tripUpdate") or {}
            trip = u.get("trip") or {}
            tid = trip.get("tripId")
            if not tid:
                continue
            if trip.get("scheduleRelationship") == "CANCELED":
                cancelled_cer += 1
            tu[tid] = u
        for e in (feeds["vp_cer"].data or {}).get("entity", []) or []:
            v = e.get("vehicle") or {}
            pos = v.get("position") or {}
            tid = (v.get("trip") or {}).get("tripId")
            if not tid or "latitude" not in pos:
                continue
            label = (v.get("vehicle") or {}).get("label") or ""
            m = re.match(r"^([^-]+)-(\d+)", label)
            plat = re.search(r"PLATF\.\((\w+)\)", label)
            status = v.get("currentStatus") or ""
            stop = v.get("stopId")
            rec = {"id": "C" + tid, "k": "C", "p": "C", "tid": tid, "nuc": tid[:2], "line": m.group(1) if m else None,
                   "n": m.group(2) if m else (v.get("vehicle") or {}).get("id"), "lat": pos["latitude"],
                   "lon": pos["longitude"], "t": _int(v.get("timestamp"), int(now)), "st": status,
                   "next": stop, "prev": None, "eta": None, "delay": None, "o": None, "d": None,
                   "plat": plat.group(1) if plat else None, "acc": None}
            u = tu.get(tid)
            dsec = None
            if u:
                dsec = _int(u.get("delay"))
                for s in u.get("stopTimeUpdate") or []:
                    if s.get("stopId") == stop and (s.get("arrival") or {}).get("time"):
                        rec["eta"] = _int(s["arrival"]["time"])
                        if dsec is None:
                            dsec = _int(s["arrival"].get("delay"))
                acc = (u.get("vehicle") or {}).get("wheelchairAccessible")
                rec["acc"] = True if acc == "WHEELCHAIR_ACCESSIBLE" else False if acc == "WHEELCHAIR_INACCESSIBLE" else None
            rec["delay"] = round(dsec / 60) if dsec is not None else None
            if timetable and timetable.ok:
                ti, day = timetable.cer_trip(tid)
                if ti is not None:
                    kind, num, prod, nuc, line, stops, times, mask, ids = timetable.trips[ti]
                    rec["o"], rec["d"] = stops[0], stops[-1]
                    rec["line"] = line
                    if stop in stops:
                        p = stops.index(stop)
                        mid = timetable.midnight(day)
                        d0 = dsec or 0
                        if rec["eta"] is None:
                            rec["eta"] = mid + times[2 * p] * 60 + d0
                        if status == "STOPPED_AT":
                            rec["prev"] = stop
                            rec["dep"] = mid + times[2 * p + 1] * 60 + d0
                        elif status == "IN_TRANSIT_TO" and p + 1 < len(stops) and rec["eta"] <= rec["t"] + 30:
                            # In Renfe's Cercanías feed IN_TRANSIT_TO names the stop the train has just left (its
                            # expected time there is already past for ~97% of such vehicles), so the train is on
                            # the way to the following stop.
                            rec["prev"], rec["next"] = stop, stops[p + 1]
                            rec["pdep"] = mid + times[2 * p + 1] * 60 + d0
                            rec["eta"] = mid + times[2 * p + 2] * 60 + d0
                        else:
                            rec["prev"] = stops[p - 1] if p > 0 else stop
                            if p > 0:
                                rec["pdep"] = mid + times[2 * p - 1] * 60 + d0
            trains.append(rec)
        cancelled_ld = sum(1 for e in (feeds["tu_ld"].data or {}).get("entity", []) or []
                           if ((e.get("tripUpdate") or {}).get("trip") or {}).get("scheduleRelationship") == "CANCELED")
        alerts = (feeds["alerts"].data or {}).get("entity", []) if feeds["alerts"].data else []
        out = {
            "now": round(now, 1),
            "fleet_time": fleet_time,
            "trains": trains,
            "cancelled": {"ld": cancelled_ld, "cer": cancelled_cer},
            "alerts": {"count": len(alerts), "version": feeds["alerts"].version},
            "feeds": {k: f.status() for k, f in feeds.items()},
            "timetable": {"ok": bool(timetable and timetable.ok), "day": today,
                          "error": timetable.error if timetable else "not loaded"},
        }
        _live_cache.update(key=key, out=out, index={t["id"]: t for t in trains})
        return _live_body(out)


def _live_body(out):
    """Serialise the (cached) live payload with the current server time and feed health: the browser derives
    its clock offset from `now`, so it must not be as old as the cache."""
    out = dict(out, now=round(time.time(), 1), feeds={k: f.status() for k, f in feeds.items()})
    return json.dumps(out, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


ALERT_KINDS = [
    ("lift", re.compile(r"ascensor|escalera|plataforma elevadora|rampa", re.I)),
    ("works", re.compile(r"obras|trabajos|mantenimiento|renovaci", re.I)),
    ("suspended", re.compile(r"suspend|interrump|sin servicio|no prestar|cortad", re.I)),
    ("bus", re.compile(r"autob[uú]s|carretera", re.I)),
    ("delay", re.compile(r"retras|demora|incidencia|aver[ií]a|causas operativas|meteorol", re.I)),
    ("timetable", re.compile(r"horario|frecuencia|servicio especial|refuerz", re.I)),
]


def build_alerts():
    refresh(["alerts"])
    data = feeds["alerts"].data or {}
    out = []
    for e in data.get("entity", []) or []:
        a = e.get("alert") or {}
        texts = (a.get("descriptionText") or {}).get("translation") or []
        text = next((t.get("text") for t in texts if t.get("language") == "es"), texts[0].get("text") if texts else "")
        head = ((a.get("headerText") or {}).get("translation") or [{}])[0].get("text")
        lines, nucs, stops = set(), set(), set()
        for ie in a.get("informedEntity") or []:
            rid = ie.get("routeId")
            if rid:
                nucs.add(rid[:2])
                m = re.match(r"^\d{2}T\d{4}(.+)$", rid)
                if m:
                    lines.add(rid[:2] + ":" + m.group(1))
            if ie.get("stopId"):
                stops.add(ie["stopId"])
        if timetable and timetable.ok and not nucs:
            for s in stops:
                for ti, _ in timetable.by_station.get(s, [])[:50]:
                    if timetable.trips[ti][3]:
                        nucs.add(timetable.trips[ti][3])
        kind = next((k for k, rx in ALERT_KINDS if rx.search(text or "")), "notice")
        per = (a.get("activePeriod") or [{}])[0]
        out.append({"id": e.get("id"), "text": (text or "").strip(), "head": head, "kind": kind,
                    "lines": sorted(lines), "nuc": sorted(nucs), "stops": sorted(stops),
                    "start": _int(per.get("start")), "end": _int(per.get("end")),
                    "url": ((a.get("url") or {}).get("translation") or [{}])[0].get("text")})
    out.sort(key=lambda x: -(x["start"] or 0))
    return {"alerts": out, "feed": feeds["alerts"].status(), "version": feeds["alerts"].version}


def _rt_index():
    """Live state indexed for boards: LD by train number, Cercanías by realtime trip id."""
    refresh(["fleet_ld", "vp_cer", "tu_cer", "tu_ld"])
    ld = {}
    for t in (feeds["fleet_ld"].data or {}).get("trenes", []) or []:
        ld.setdefault(str(t.get("codComercial")), t)
    ld_tu = {}
    for e in (feeds["tu_ld"].data or {}).get("entity", []) or []:
        u = e.get("tripUpdate") or {}
        tid = (u.get("trip") or {}).get("tripId")
        if tid:
            ld_tu[tid] = u
    cer_tu = {}
    for e in (feeds["tu_cer"].data or {}).get("entity", []) or []:
        u = e.get("tripUpdate") or {}
        tid = (u.get("trip") or {}).get("tripId")
        if tid:
            cer_tu[tid] = u
    cer_live = {}
    for e in (feeds["vp_cer"].data or {}).get("entity", []) or []:
        v = e.get("vehicle") or {}
        tid = (v.get("trip") or {}).get("tripId")
        if tid:
            cer_live[tid] = v
    return ld, ld_tu, cer_tu, cer_live


def _rt_for(ti, day, today, rt):
    """(delay minutes or None, cancelled, live train id or None) for one scheduled trip."""
    ld, ld_tu, cer_tu, cer_live = rt
    kind, num = timetable.trips[ti][0], timetable.trips[ti][1]
    if kind == "L":
        for g in timetable.trips[ti][8]:
            u = ld_tu.get(g)
            if u and day in (today, today - 1):
                if (u.get("trip") or {}).get("scheduleRelationship") == "CANCELED":
                    return None, True, None
                if u.get("delay") is not None:
                    live = ld.get(num)
                    return round(_int(u["delay"], 0) / 60), False, ("L" + num) if live else None
        live = ld.get(num)
        if live and day in (today, today - 1):
            return _int(live.get("ultRetraso")), False, "L" + num
        return None, False, None
    rid = timetable.cer_rt_id(ti, day)
    if not rid:
        return None, False, None
    u = cer_tu.get(rid)
    live = ("C" + rid) if rid in cer_live else None
    if u:
        if (u.get("trip") or {}).get("scheduleRelationship") == "CANCELED":
            return None, True, None
        d = _int(u.get("delay"))
        return (round(d / 60) if d is not None else None), False, live
    return None, False, live


def build_board(station, limit=24):
    if not (timetable and timetable.ok):
        return {"error": timetable.error if timetable else "timetable not loaded"}
    now = time.time()
    today = timetable.day_index(madrid_now().date())
    rt = _rt_index()
    dep, arr = [], []
    services = {"L": set(), "C": set()}
    for ti, p in timetable.by_station.get(station, []):
        kind, num, prod, nuc, line, stops, times, mask, ids = timetable.trips[ti]
        if timetable.runs(ti, today):
            services[kind].add(ti)
        for day in (today - 1, today, today + 1):
            if not timetable.runs(ti, day):
                continue
            mid = timetable.midnight(day)
            ta, td = mid + times[2 * p] * 60, mid + times[2 * p + 1] * 60
            if td < now - 3 * 3600 or ta > now + 8 * 3600:
                continue
            delay, cancelled, live = _rt_for(ti, day, today, rt)
            base = {"kind": kind, "prod": prod, "num": num, "nuc": nuc, "line": line, "delay": delay,
                    "cancelled": cancelled, "live": live}
            if p < len(stops) - 1:
                est = td + (delay or 0) * 60
                if est >= now - 60:
                    dep.append(dict(base, t=td, est=est, to=timetable.names.get(stops[-1], stops[-1]),
                                    via=[timetable.names.get(s, s) for s in stops[p + 1:-1]][:4]))
            if p > 0:
                est = ta + (delay or 0) * 60
                if est >= now - 60:
                    arr.append(dict(base, t=ta, est=est, frm=timetable.names.get(stops[0], stops[0])))
    dep.sort(key=lambda r: (r["est"], r["t"]))
    arr.sort(key=lambda r: (r["est"], r["t"]))
    return {"station": station, "name": timetable.names.get(station, station), "now": now,
            "departures": dep[:limit], "arrivals": arr[:limit],
            "today": {"ld": len(services["L"]), "cer": len(services["C"])},
            "timetable_generated": timetable.generated}


def build_train(tid):
    if not (timetable and timetable.ok):
        return {"error": timetable.error if timetable else "timetable not loaded"}
    today = timetable.day_index(madrid_now().date())
    now = time.time()
    ti = day = None
    delay = None
    cur_prev = cur_next = None
    build_live()  # makes sure the live index is current
    live = (_live_cache.get("index") or {}).get(tid)
    if live:
        delay = live.get("delay")
        cur_prev, cur_next = live.get("prev"), live.get("next")
    if tid.startswith("L"):
        num = tid[1:].split("~")[0]
        hint = [live.get(k) for k in ("prev", "next", "o", "d")] if live else []
        ti, day = timetable.ld_trip(num, [s for s in hint if s], today)
    elif tid.startswith("C"):
        ti, day = timetable.cer_trip(tid[1:])
    if ti is None:
        return {"id": tid, "stops": [], "error": "this train is not in today's timetable"}
    kind, num, prod, nuc, line, stops, times, mask, ids = timetable.trips[ti]
    mid = timetable.midnight(day)
    pos_next = stops.index(cur_next) if cur_next in stops else None
    out = []
    for p, s in enumerate(stops):
        ta, td = mid + times[2 * p] * 60, mid + times[2 * p + 1] * 60
        if pos_next is not None:
            passed = p < pos_next or (cur_prev == cur_next and p < pos_next)
        else:
            passed = td + (delay or 0) * 60 < now
        d = (delay or 0) * 60 if not passed else None
        out.append({"id": s, "name": timetable.names.get(s, s), "arr": ta if p > 0 else None,
                    "dep": td if p < len(stops) - 1 else None,
                    "est_arr": ta + d if (d is not None and p > 0) else None,
                    "est_dep": td + d if (d is not None and p < len(stops) - 1) else None,
                    "passed": passed, "current": s == cur_next})
    return {"id": tid, "kind": kind, "num": num, "prod": prod, "nuc": nuc, "line": line, "delay": delay,
            "stops": out, "gtfs": ids[:3] if kind == "L" else [timetable.cer_rt_id(ti, day)]}


# --- HTTP --------------------------------------------------------------------------------------------------------
class Handler(SimpleHTTPRequestHandler):
    server_version = "spain-trains-live/1.0"

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, fmt, *args):
        if args and isinstance(args[1] if len(args) > 1 else None, str) and str(args[1]).startswith(("4", "5")):
            log("[http]", fmt % args)

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Trenes-Server", "1")  # lets the page tell server.py apart from a static host
        if not self.path.startswith(("/api/", "/feed/")):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def send_json(self, obj_or_bytes, status=200):
        body = obj_or_bytes if isinstance(obj_or_bytes, bytes) else json.dumps(
            obj_or_bytes, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        gz = "gzip" in (self.headers.get("Accept-Encoding") or "") and len(body) > 2048
        if gz:
            body = gzip.compress(body, 5)
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        if gz:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_feed(self, name):
        """Raw feed passthrough with the relay's headers (X-Feed-*), from the shared cache."""
        f = feeds[name]
        f.get()
        if f.raw is None:
            return self.send_json({"error": f"feed {name} unavailable: {f.error or 'no data yet'}"}, 502)
        now = time.time()
        body = f.raw
        gz = "gzip" in (self.headers.get("Accept-Encoding") or "")
        if gz:
            body = gzip.compress(body, 5)
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        if gz:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("X-Feed-Name", name)
        self.send_header("X-Feed-TTL", str(f.ttl))
        self.send_header("X-Feed-Fetched", str(int(f.fetched_at)))
        self.send_header("X-Feed-Age", str(max(0, int(now - f.ok_at))))
        self.send_header("X-Feed-Stale", "1" if f.error else "0")
        if f.error:
            self.send_header("X-Feed-Error", f.error[:200])
        self.send_header("X-Feed-Source", "server.py")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_HEAD(self):
        self.do_GET(head=True)

    def do_GET(self, head=False):
        u = urlparse(self.path)
        path = u.path
        if path.startswith("/api/"):
            if head:
                self.send_response(405)
                self.end_headers()
                return
            q = {k: v[0] for k, v in parse_qs(u.query).items()}
            try:
                if path == "/api/live":
                    return self.send_json(build_live())
                if path == "/api/alerts":
                    return self.send_json(build_alerts())
                if path == "/api/board":
                    st = q.get("station", "")
                    if not re.fullmatch(r"\w{1,12}", st):
                        return self.send_json({"error": "bad station id"}, 400)
                    return self.send_json(build_board(st))
                if path == "/api/train":
                    tid = q.get("id", "")
                    if not re.fullmatch(r"[LC][\w~.-]{1,40}", tid):
                        return self.send_json({"error": "bad train id"}, 400)
                    return self.send_json(build_train(tid))
                if path == "/api/status":
                    return self.send_json({k: f.status() for k, f in feeds.items()})
                return self.send_json({"error": "unknown endpoint"}, 404)
            except Exception as e:  # never let one bad record take the API down
                log("[api] error", path, repr(e))
                return self.send_json({"error": "internal error: " + type(e).__name__}, 500)
        if path.startswith("/feed/"):
            name = path[len("/feed/"):]
            if head or name not in feeds:
                self.send_error(404)
                return
            try:
                return self.send_feed(name)
            except Exception as e:
                log("[feed] error", name, repr(e))
                return self.send_json({"error": "internal error: " + type(e).__name__}, 500)
        rel = path.lstrip("/") or "index.html"
        if ".." in rel or not (rel in STATIC_FILES or rel.startswith(STATIC_DIRS)):
            self.send_error(404)
            return
        self.path = "/" + rel + (("?" + u.query) if u.query else "")
        return super().do_HEAD() if head else super().do_GET()


def main():
    global timetable
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8931)))
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()
    timetable = Timetable(os.path.join(ROOT, "data", "timetable.json.gz"))
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    httpd.daemon_threads = True
    log(f"Spain's trains, live: http://localhost:{args.port}  (Ctrl-C to stop)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
