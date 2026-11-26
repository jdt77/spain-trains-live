#!/usr/bin/env python3
"""Build the static data for Spain's trains, live.

Reads Renfe's GTFS timetables from ./raw (see fetch.py) and the hex basemap in ./data/world.json and writes

  data/network.json        stations, railway segments (with geometry), sections, products, Cercanías networks
  data/timetable.json.gz   every scheduled trip in a compact form, used by server.py for station boards,
                           train itineraries and to place Cercanías trains between their previous and next stop

Standard library only:  python3 -I pipeline/build.py   (a few seconds; most of it is reading stop_times.txt)

The zip files are opened read-only with zipfile and parsed as CSV; nothing is extracted or executed.
"""
import collections
import csv
import datetime
import gzip
import heapq
import io
import json
import math
import os
import re
import sys
import time
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "raw")
DATA = os.path.join(ROOT, "data")
LD_ZIP = os.path.join(RAW, "av_ld", "google_transit.zip")
CER_ZIP = os.path.join(RAW, "cer", "fomento_transit.zip")
WINDOW_DAYS = 120  # how far ahead the timetable is kept (Cercanías files only cover ~30 days anyway)

# --- products ----------------------------------------------------------------------------------------------------
# The live long-distance feed (flotaLD.json) gives a numeric `codProduct`; the GTFS gives route_short_name and a
# product suffix in route_id (chars 10+). Joining the live trains to GTFS trips by train number (codComercial =
# trip_short_name) gave, on 26 Nov 2026: 2 -> AVE (AV006/AV016), 3 -> AVANT (AV008/VRD), 10 -> AVE Euromed (GL012),
# 11 -> "Intercity" GL023, 13 -> Intercity GL026, 16 -> Regional VRX/VRFV/VRM, 18 -> Regional VRR/VRN,
# 19 -> Regional VRE, 28 -> AVLO (LC112). Code 11 runs Alvia rolling stock (series 120/121/130/730 in the `mat`
# field), so it is shown as Alvia even though the GTFS route name says Intercity.
SUFFIX_PRODUCT = {
    "AV006": 2, "AV016": 2, "AV008": 3, "VRD": 3, "GL012": 10, "GL023": 11, "GL026": 13, "LC112": 28,
    "VRX": 16, "VRFV": 16, "VRM": 16, "VRR": 18, "VRN": 18, "VRE": 19,
}
NAME_PRODUCT = {"AVE": 2, "AVLO": 28, "AVANT": 3, "AVANT EXP": 3, "AVE EUROMED": 10, "INTERCITY": 13, "REGIONAL": 18}
PRODUCTS = {
    2: {"name": "AVE", "short": "AVE", "group": "hs", "color": "#f4f6f9", "accent": "#d8232a", "vmax": 310},
    28: {"name": "Avlo", "short": "AVLO", "group": "hs", "color": "#a970ff", "accent": "#ffffff", "vmax": 310},
    3: {"name": "Avant", "short": "AVANT", "group": "hs", "color": "#ff9a3c", "accent": "#ffffff", "vmax": 260},
    10: {"name": "Euromed", "short": "EUROMED", "group": "hs", "color": "#38c6ff", "accent": "#0b3d66", "vmax": 260},
    11: {"name": "Alvia", "short": "ALVIA", "group": "ld", "color": "#ffd447", "accent": "#5a3d00", "vmax": 250},
    13: {"name": "Intercity", "short": "IC", "group": "ld", "color": "#ff6fae", "accent": "#ffffff", "vmax": 200},
    16: {"name": "Media Distancia", "short": "MD", "group": "md", "color": "#5ea9ff", "accent": "#ffffff", "vmax": 200},
    18: {"name": "Regional", "short": "REG", "group": "md", "color": "#44d6be", "accent": "#0c3b34", "vmax": 160},
    19: {"name": "Regional Exprés", "short": "R.EXP", "group": "md", "color": "#a4e05a", "accent": "#20380a", "vmax": 160},
    0: {"name": "Other service", "short": "OTHER", "group": "ld", "color": "#c8c2b4", "accent": "#333333", "vmax": 160},
    "C": {"name": "Cercanías / Rodalies", "short": "C", "group": "cer", "color": "#e8353f", "accent": "#ffffff", "vmax": 140},
}
GROUPS = [
    {"id": "hs", "name": "High speed", "desc": "AVE, Avlo, Avant, Euromed"},
    {"id": "ld", "name": "Long distance", "desc": "Alvia, Intercity and other long-distance codes"},
    {"id": "md", "name": "Regional & MD", "desc": "Media Distancia, Regional, Regional Exprés"},
    {"id": "cer", "name": "Cercanías", "desc": "Commuter networks (Cercanías, Rodalies)"},
]
HS_PRODUCTS = {2, 28}
MAYBE_HS = {3, 10, 11, 13}
# Cercanías networks, named after the termini in their routes.txt
NUCLEI = {
    "10": "Madrid", "20": "Asturias", "30": "Sevilla", "31": "Cádiz", "32": "Málaga", "40": "València",
    "41": "Murcia / Alacant", "45": "Cartagena", "46": "Ferrol", "47": "León", "51": "Rodalies de Catalunya",
    "60": "Bilbao", "61": "Donostia / San Sebastián", "62": "Santander", "70": "Zaragoza",
}
NARROW_NUCLEI = {"45", "46", "47"}


# --- projection (same as the España strategy-map pipeline: LCC + Canary shift + world transform) ------------------
class Proj:
    def __init__(self, p):
        lat1, lat2, lat0 = map(math.radians, (p["lat1"], p["lat2"], p["lat0"]))
        self.n = math.log(math.cos(lat1) / math.cos(lat2)) / math.log(
            math.tan(math.pi / 4 + lat2 / 2) / math.tan(math.pi / 4 + lat1 / 2))
        self.F = math.cos(lat1) * math.tan(math.pi / 4 + lat1 / 2) ** self.n / self.n
        self.R = p["R"]
        self.rho0 = self.R * self.F / math.tan(math.pi / 4 + lat0 / 2) ** self.n
        self.lon0 = math.radians(p["lon0"])
        self.xmin, self.ymax, self.S = p["xmin_km"], p["ymax_km"], p["units_per_km"]
        self.shift = p["canary_shift_km"]

    def world(self, lon, lat):
        rho = self.R * self.F / math.tan(math.pi / 4 + math.radians(lat) / 2) ** self.n
        th = self.n * (math.radians(lon) - self.lon0)
        x, y = rho * math.sin(th), self.rho0 - rho * math.cos(th)
        if lon < -12.5 and lat < 30.5:
            x, y = x + self.shift[0], y + self.shift[1]
        return (x - self.xmin) * self.S, (self.ymax - y) * self.S


# --- time (Europe/Madrid without tz databases: EU summer time rule) ----------------------------------------------
def _last_sunday(year, month):
    d = datetime.date(year, month + 1, 1) - datetime.timedelta(days=1) if month < 12 else datetime.date(year, 12, 31)
    return d - datetime.timedelta(days=(d.weekday() + 1) % 7)


def madrid_offset_hours(utc):
    y = utc.year
    start = datetime.datetime.combine(_last_sunday(y, 3), datetime.time(1), tzinfo=datetime.timezone.utc)
    end = datetime.datetime.combine(_last_sunday(y, 10), datetime.time(1), tzinfo=datetime.timezone.utc)
    return 2 if start <= utc < end else 1


def madrid_today():
    now = datetime.datetime.now(datetime.timezone.utc)
    return (now + datetime.timedelta(hours=madrid_offset_hours(now))).date()


# --- csv helpers -------------------------------------------------------------------------------------------------
def rows(z, name):
    with z.open(name) as fh:
        r = csv.reader(io.TextIOWrapper(fh, encoding="utf-8-sig", newline=""))
        head = [h.strip() for h in next(r)]
        for row in r:
            if row:
                yield dict(zip(head, (v.strip() for v in row)))


def parse_date(s):
    return datetime.date(int(s[:4]), int(s[4:6]), int(s[6:8]))


def hms_min(s):
    h, m, sec = (s.split(":") + ["0", "0"])[:3]
    return int(h) * 60 + int(m) + (1 if int(sec) >= 30 else 0)


def service_masks(z, base, ndays):
    """service_id -> bitmask of active days (bit k = base + k)."""
    masks = collections.defaultdict(int)
    names = set(z.namelist())
    if "calendar.txt" in names:
        for c in rows(z, "calendar.txt"):
            wd = [c[k] == "1" for k in ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")]
            a, b = parse_date(c["start_date"]), parse_date(c["end_date"])
            m = 0
            for k in range(ndays):
                d = base + datetime.timedelta(days=k)
                if a <= d <= b and wd[d.weekday()]:
                    m |= 1 << k
            masks[c["service_id"]] |= m
    if "calendar_dates.txt" in names:
        for c in rows(z, "calendar_dates.txt"):
            k = (parse_date(c["date"]) - base).days
            if 0 <= k < ndays:
                if c["exception_type"] == "1":
                    masks[c["service_id"]] |= 1 << k
                else:
                    masks[c["service_id"]] &= ~(1 << k)
    return masks


def read_stop_times(z):
    by = collections.defaultdict(list)
    with z.open("stop_times.txt") as fh:
        r = csv.reader(io.TextIOWrapper(fh, encoding="utf-8-sig", newline=""))
        head = [h.strip() for h in next(r)]
        ti, ai, di, si, qi = (head.index(k) for k in ("trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"))
        for row in r:
            if row:
                by[row[ti].strip()].append((int(row[qi]), row[si].strip(), row[ai].strip(), row[di].strip()))
    return by


def km(a, b):
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * 6371.0088 * math.asin(min(1, math.sqrt(h)))


# --- geometry helpers (world units) ------------------------------------------------------------------------------
def poly_len(p):
    return sum(math.hypot(p[i + 1][0] - p[i][0], p[i + 1][1] - p[i][1]) for i in range(len(p) - 1))


def simplify(pts, tol):
    if len(pts) < 3:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        ax, ay = pts[a]
        bx, by = pts[b]
        dx, dy = bx - ax, by - ay
        L = math.hypot(dx, dy) or 1e-9
        best, bi = -1, -1
        for i in range(a + 1, b):
            d = abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / L
            if d > best:
                best, bi = d, i
        if best > tol:
            keep[bi] = True
            stack += [(a, bi), (bi, b)]
    return [p for p, k in zip(pts, keep) if k]


class ShapeIndex:
    """Spatial hash over the segments of all Cercanías shapes, to project stations onto real track geometry."""

    def __init__(self, shapes, cell=40.0):
        self.shapes = shapes  # id -> list of (x, y)
        self.cum = {}
        self.cell = cell
        self.grid = collections.defaultdict(list)
        for sid, p in shapes.items():
            c = [0.0]
            for i in range(len(p) - 1):
                c.append(c[-1] + math.hypot(p[i + 1][0] - p[i][0], p[i + 1][1] - p[i][1]))
                x0, x1 = sorted((p[i][0], p[i + 1][0]))
                y0, y1 = sorted((p[i][1], p[i + 1][1]))
                for gx in range(int(x0 // cell), int(x1 // cell) + 1):
                    for gy in range(int(y0 // cell), int(y1 // cell) + 1):
                        self.grid[(gx, gy)].append((sid, i))
            self.cum[sid] = c

    def near(self, x, y, maxd):
        """Best projection of (x, y) on each shape within maxd: {sid: (dist, s)}."""
        out = {}
        seen = set()
        for gx in range(int((x - maxd) // self.cell), int((x + maxd) // self.cell) + 1):
            for gy in range(int((y - maxd) // self.cell), int((y + maxd) // self.cell) + 1):
                for sid, i in self.grid.get((gx, gy), ()):
                    if (sid, i) in seen:
                        continue
                    seen.add((sid, i))
                    p = self.shapes[sid]
                    ax, ay = p[i]
                    bx, by = p[i + 1]
                    dx, dy = bx - ax, by - ay
                    L2 = dx * dx + dy * dy
                    t = 0.0 if L2 == 0 else max(0.0, min(1.0, ((x - ax) * dx + (y - ay) * dy) / L2))
                    d = math.hypot(ax + dx * t - x, ay + dy * t - y)
                    if d <= maxd and (sid not in out or d < out[sid][0]):
                        out[sid] = (d, self.cum[sid][i] + t * math.sqrt(L2))
        return out

    def sub(self, sid, s0, s1):
        p, c = self.shapes[sid], self.cum[sid]
        rev = s1 < s0
        if rev:
            s0, s1 = s1, s0

        def at(s):
            lo, hi = 0, len(c) - 1
            while lo < hi - 1:
                mid = (lo + hi) // 2
                if c[mid] <= s:
                    lo = mid
                else:
                    hi = mid
            seg = c[hi] - c[lo] or 1e-9
            t = (s - c[lo]) / seg
            return lo, (p[lo][0] + (p[hi][0] - p[lo][0]) * t, p[lo][1] + (p[hi][1] - p[lo][1]) * t)

        i0, a = at(s0)
        i1, b = at(s1)
        out = [a] + [p[k] for k in range(i0 + 1, i1 + 1)] + [b]
        return out[::-1] if rev else out


def catmull(p0, p1, p2, p3, n):
    """Centripetal Catmull-Rom from p1 to p2 (n points incl. both ends)."""
    def tj(ti, a, b):
        return ti + max(1e-6, math.hypot(b[0] - a[0], b[1] - a[1])) ** 0.5
    t0 = 0.0
    t1 = tj(t0, p0, p1)
    t2 = tj(t1, p1, p2)
    t3 = tj(t2, p2, p3)
    out = []
    for k in range(n):
        t = t1 + (t2 - t1) * k / (n - 1)

        def lerp(a, b, ta, tb):
            w = (t - ta) / (tb - ta) if tb != ta else 0
            return (a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w)
        a1, a2, a3 = lerp(p0, p1, t0, t1), lerp(p1, p2, t1, t2), lerp(p2, p3, t2, t3)
        b1, b2 = lerp(a1, a2, t0, t2), lerp(a2, a3, t1, t3)
        out.append(lerp(b1, b2, t1, t2))
    out[0], out[-1] = p1, p2
    return out


def short_name(name):
    n = name.replace("  ", " ").strip()
    if "-" in n:
        head = n.split("-")[0].strip()
        if len(head) >= 3:
            return head
    return n


# --- main --------------------------------------------------------------------------------------------------------
def main():
    t_start = time.time()
    world = json.load(open(os.path.join(DATA, "world.json"), encoding="utf-8"))
    P = Proj(world["projection"])
    today = madrid_today()
    base = today - datetime.timedelta(days=1)
    ndays = WINDOW_DAYS
    ref = 1  # bit index of today
    print(f"timetable window {base} + {ndays} days; reference day {today}")

    stations = {}  # id -> dict

    def station(sid, name, lat, lon):
        s = stations.get(sid)
        if s is None:
            x, y = P.world(lon, lat)
            s = stations[sid] = {"id": sid, "name": name, "lat": lat, "lon": lon, "x": x, "y": y,
                                 "ld": 0, "cer": 0, "prods": set(), "nuc": set(), "lines": set()}
        return s

    trips_out = []  # compact trips for the server
    patterns = []  # (stops, times(min) list of (arr, dep), product, mask, nuc, line, ld?)

    # ---------- AV / LD / MD ----------
    z = zipfile.ZipFile(LD_ZIP)
    ld_routes = {r["route_id"]: r for r in rows(z, "routes.txt")}
    ld_stops = {s["stop_id"]: s for s in rows(z, "stops.txt")}
    masks = service_masks(z, base, ndays)
    ld_trips = {t["trip_id"]: t for t in rows(z, "trips.txt")}
    st = read_stop_times(z)
    unknown_suffix = collections.Counter()

    def ld_product(r):
        p = SUFFIX_PRODUCT.get(r["route_id"][10:])
        if p is None:
            unknown_suffix[(r["route_short_name"], r["route_id"][10:])] += 1
            p = NAME_PRODUCT.get(r["route_short_name"].upper(), 0)
        return p

    merged = {}
    for tid, t in ld_trips.items():
        seq = sorted(st.get(tid, []))
        if len(seq) < 2:
            continue
        m = masks.get(t["service_id"], 0)
        r = ld_routes[t["route_id"]]
        prod = ld_product(r)
        stops = tuple(s[1] for s in seq)
        times = tuple((hms_min(s[2]), hms_min(s[3])) for s in seq)
        key = (t["trip_short_name"], prod, stops, times)
        e = merged.get(key)
        if e is None:
            merged[key] = e = {"num": t["trip_short_name"], "prod": prod, "stops": stops, "times": times, "mask": 0,
                               "ids": [], "route": r["route_short_name"],
                               "narrow": r["route_id"][10:] == "VRFV"}
        e["mask"] |= m
        e["ids"].append(tid)
    print(f"LD: {len(ld_trips)} trips -> {len(merged)} distinct, {sum(1 for e in merged.values() if e['mask'] >> ref & 1)} run today")
    if unknown_suffix:
        print("  unknown product suffixes:", dict(unknown_suffix))
    for e in merged.values():
        if not e["mask"]:
            continue
        for sid in e["stops"]:
            s = ld_stops[sid]
            station(sid, s["stop_name"], float(s["stop_lat"]), float(s["stop_lon"]))
        patterns.append({"stops": e["stops"], "times": e["times"], "prod": e["prod"], "mask": e["mask"], "nuc": None,
                         "line": None, "ld": True, "narrow": e["narrow"]})
        trips_out.append(["L", e["num"], e["prod"], "", "", list(e["stops"]), [v for tt in e["times"] for v in tt],
                          format(e["mask"], "x"), e["ids"]])
    del st

    # ---------- Cercanías ----------
    z = zipfile.ZipFile(CER_ZIP)
    c_routes = {r["route_id"]: r for r in rows(z, "routes.txt")}
    c_stops = {s["stop_id"]: s for s in rows(z, "stops.txt")}
    c_masks = service_masks(z, base, ndays)
    c_trips = {t["trip_id"]: t for t in rows(z, "trips.txt")}
    st = read_stop_times(z)
    cer_svc = collections.defaultdict(dict)  # nuc -> day index -> service_id
    for sid, m in c_masks.items():
        nuc = sid[:2]
        k = 0
        while m:
            if m & 1:
                cer_svc[nuc][k] = sid
            m >>= 1
            k += 1
    merged = {}
    line_info = collections.defaultdict(dict)
    for tid, t in c_trips.items():
        r = c_routes[t["route_id"]]
        line = r["route_short_name"]
        nuc = t["route_id"][:2]
        svc = t["service_id"]
        if not tid.startswith(svc) or not tid.endswith(line):
            continue
        num = tid[len(svc):len(tid) - len(line)]
        seq = sorted(st.get(tid, []))
        if len(seq) < 2:
            continue
        m = c_masks.get(svc, 0)
        stops = tuple(s[1] for s in seq)
        times = tuple((hms_min(s[2]), hms_min(s[3])) for s in seq)
        key = (nuc, num, line, stops, times)
        e = merged.get(key)
        if e is None:
            merged[key] = e = {"nuc": nuc, "num": num, "line": line, "stops": stops, "times": times, "mask": 0,
                               "shape": t.get("shape_id", "")}
        e["mask"] |= m
        li = line_info[nuc].setdefault(line, {"color": "#" + (r.get("route_color") or "d7001e").lower(),
                                              "text": "#" + (r.get("route_text_color") or "ffffff").lower(),
                                              "names": collections.Counter(), "today": 0, "shapes": set()})
        if t.get("shape_id"):
            li["shapes"].add(t["shape_id"])
        li["names"][" ".join(r.get("route_long_name", "").split())] += 1
    del st
    print(f"Cercanías: {len(c_trips)} trips -> {len(merged)} distinct, {sum(1 for e in merged.values() if e['mask'] >> ref & 1)} run today")
    for e in merged.values():
        if not e["mask"]:
            continue
        for sid in e["stops"]:
            s = c_stops[sid]
            station(sid, s["stop_name"], float(s["stop_lat"]), float(s["stop_lon"]))
        if e["mask"] >> ref & 1:
            line_info[e["nuc"]][e["line"]]["today"] += 1
        patterns.append({"stops": e["stops"], "times": e["times"], "prod": "C", "mask": e["mask"], "nuc": e["nuc"],
                         "line": e["line"], "ld": False, "narrow": e["nuc"] in NARROW_NUCLEI})
        trips_out.append(["C", e["num"], "C", e["nuc"], e["line"], list(e["stops"]), [v for tt in e["times"] for v in tt],
                          format(e["mask"], "x"), []])

    # shapes in world units, simplified
    shapes = collections.defaultdict(list)
    for r in rows(z, "shapes.txt"):
        shapes[r["shape_id"]].append((int(r["shape_pt_sequence"]), float(r["shape_pt_lat"]), float(r["shape_pt_lon"])))
    wshapes = {}
    for sid, pts in shapes.items():
        if sid.endswith("_INV"):
            continue  # same geometry as the forward shape
        pts.sort()
        w = [P.world(lon, lat) for _, lat, lon in pts]
        dedup = [w[0]]
        for p in w[1:]:
            if math.hypot(p[0] - dedup[-1][0], p[1] - dedup[-1][1]) > 0.01:
                dedup.append(p)
        if len(dedup) >= 2:
            wshapes[sid] = dedup
    sindex = ShapeIndex(wshapes)

    # ---------- station statistics ----------
    for pt in patterns:
        today_runs = pt["mask"] >> ref & 1
        for sid in set(pt["stops"]):
            s = stations[sid]
            if today_runs:
                if pt["ld"]:
                    s["ld"] += 1
                else:
                    s["cer"] += 1
            s["prods"].add(PRODUCTS[pt["prod"]]["group"] if pt["prod"] in PRODUCTS else "ld")
            if pt["nuc"]:
                s["nuc"].add(pt["nuc"])
                s["lines"].add(pt["nuc"] + ":" + pt["line"])

    # ---------- segments from consecutive stops ----------
    hops = {}
    for pt in patterns:
        runs = bin(pt["mask"]).count("1")
        today_runs = pt["mask"] >> ref & 1
        for i in range(len(pt["stops"]) - 1):
            a, b = pt["stops"][i], pt["stops"][i + 1]
            if a == b:
                continue
            key = (a, b) if a < b else (b, a)
            h = hops.get(key)
            if h is None:
                sa, sb = stations[a], stations[b]
                h = hops[key] = {"a": key[0], "b": key[1], "d": km((sa["lat"], sa["lon"]), (sb["lat"], sb["lon"])),
                                 "today": 0, "runs": 0, "prods": set(), "lines": set(), "ld": False, "cer": False,
                                 "fast": False, "narrow": True}
            h["today"] += today_runs
            h["runs"] += runs
            dt = max(0.5, pt["times"][i + 1][0] - pt["times"][i][1])
            h["tmin"] = min(h.get("tmin", 1e9), dt)
            h["prods"].add(pt["prod"])
            if pt["line"]:
                h["lines"].add(pt["nuc"] + ":" + pt["line"])
            h["ld"] |= pt["ld"]
            h["cer"] |= not pt["ld"]
            h["narrow"] &= pt["narrow"]
            if pt["prod"] in MAYBE_HS:
                dt = pt["times"][i + 1][0] - pt["times"][i][1]
                if dt > 0 and h["d"] / (dt / 60) >= 140 and h["d"] > 15:
                    h["fast"] = True
    print(f"{len(stations)} stations, {len(hops)} distinct station-to-station hops")

    # Drop "shortcut" hops (non-stop runs) whose path through intermediate stations is barely longer; their
    # traffic is credited to the segments of that path instead.
    adj = collections.defaultdict(dict)
    kept, shortcuts = [], 0

    def groups_of(prods):
        return {PRODUCTS[p]["group"] if p in PRODUCTS else "ld" for p in prods}

    def path_between(a, b, limit, allowed=None):
        dist = {a: 0.0}
        prev = {}
        pq = [(0.0, a)]
        while pq:
            d, u = heapq.heappop(pq)
            if u == b:
                break
            if d > dist.get(u, 1e18) or d > limit:
                continue
            for v, w in adj[u].items():
                if allowed is not None and not allowed(u, v):
                    continue
                nd = d + w
                if nd < dist.get(v, 1e18) and nd <= limit:
                    dist[v] = nd
                    prev[v] = u
                    heapq.heappush(pq, (nd, v))
        if b not in dist:
            return None, None
        path = [b]
        while path[-1] != a:
            path.append(prev[path[-1]])
        return dist[b], path[::-1]

    # hidden transfer links between stations a few hundred metres apart (e.g. Madrid-Atocha Cercanías and
    # Puerta de Atocha) so non-stop runs from either can be folded onto the same track; they are not drawn
    links = []
    grid = collections.defaultdict(list)
    for sid, s in stations.items():
        grid[(int(s["lat"] * 100), int(s["lon"] * 100))].append(sid)
    for sid, s in stations.items():
        gy, gx = int(s["lat"] * 100), int(s["lon"] * 100)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for o in grid.get((gy + dy, gx + dx), ()):
                    if o > sid:
                        d = km((s["lat"], s["lon"]), (stations[o]["lat"], stations[o]["lon"]))
                        if d < 0.6 and (min(sid, o), max(sid, o)) not in hops:
                            adj[sid][o] = adj[o][sid] = d
                            links.append((sid, o))
    order = sorted(hops.values(), key=lambda h: h["d"])
    redirect = []
    edge_of = {}
    for h in order:
        a, b, d = h["a"], h["b"], h["d"]
        limit = d * 1.15 + 0.4 if d < 60 else d * 1.32
        hg = groups_of(h["prods"])
        dist, path = path_between(a, b, limit) if d > 0.3 else (None, None)
        if path and len(path) > 2:
            # a run far faster than any train has ever covered that path is on other track (e.g. the AVE through
            # the Pajares base tunnel versus the old mountain line): keep it as its own segment
            t_path = sum(edge_of[(u, v) if u < v else (v, u)]["tmin"] for u, v in zip(path, path[1:])
                         if ((u, v) if u < v else (v, u)) in edge_of)
            if h["tmin"] < 0.6 * t_path:
                path = None
        if path and len(path) > 2:
            shortcuts += 1
            redirect.append((h, path))
            for u, v in zip(path, path[1:]):  # later, longer runs see what already uses this track
                e = edge_of.get((u, v) if u < v else (v, u))
                if e is not None:
                    e["g0"] = e["g0"] | hg
            continue
        adj[a][b] = adj[b][a] = d
        h["g0"] = hg
        kept.append(h)
        edge_of[(a, b)] = h
    for h, path in redirect:
        for u, v in zip(path, path[1:]):
            e = edge_of.get((u, v) if u < v else (v, u))
            if e is None:
                continue  # a hidden transfer link
            e["today"] += h["today"]
            e["runs"] += h["runs"]
            e["prods"] |= h["prods"]
            e["lines"] |= h["lines"]
            e["ld"] |= h["ld"]
            e["cer"] |= h["cer"]
            e["fast"] |= h["fast"]
            e["narrow"] &= h["narrow"]
    print(f"{len(kept)} segments kept, {shortcuts} non-stop shortcuts folded into their paths")

    # ---------- geometry ----------
    on_shape = 0
    for e in kept:
        sa, sb = stations[e["a"]], stations[e["b"]]
        a, b = (sa["x"], sa["y"]), (sb["x"], sb["y"])
        d = math.hypot(b[0] - a[0], b[1] - a[1])
        e["pts"] = None
        if d < 0.5:
            e["pts"] = [a, b]
            continue
        na = sindex.near(a[0], a[1], 1.75)  # 350 m
        nb = sindex.near(b[0], b[1], 1.75)
        best = None
        for sid in set(na) & set(nb):
            s0, s1 = na[sid][1], nb[sid][1]
            L = abs(s1 - s0)
            if 0.9 * d <= L <= 1.7 * d + 3:
                if best is None or L < best[0]:
                    best = (L, sid, s0, s1)
        if best:
            pts = sindex.sub(best[1], best[2], best[3])
            pts[0], pts[-1] = a, b
            e["pts"] = simplify(pts, 0.12)
            e["real"] = True
            on_shape += 1
    # straight hops: smooth with Catmull-Rom through the neighbouring stations that continue the line
    nbrs = collections.defaultdict(list)
    for e in kept:
        nbrs[e["a"]].append(e["b"])
        nbrs[e["b"]].append(e["a"])

    def xy(sid):
        return (stations[sid]["x"], stations[sid]["y"])

    def continuation(node, came_from):
        """The neighbour of `node` that best continues the direction came_from -> node (or None)."""
        p, q = xy(came_from), xy(node)
        dx, dy = q[0] - p[0], q[1] - p[1]
        L = math.hypot(dx, dy) or 1
        best, bv = None, 0.55
        for v in nbrs[node]:
            if v == came_from:
                continue
            r = xy(v)
            ex, ey = r[0] - q[0], r[1] - q[1]
            M = math.hypot(ex, ey) or 1
            c = (dx * ex + dy * ey) / (L * M)
            if c > bv:
                best, bv = v, c
        return best

    for e in kept:
        if e["pts"] is not None:
            continue
        a, b = xy(e["a"]), xy(e["b"])
        d = math.hypot(b[0] - a[0], b[1] - a[1])
        if d < 12:  # under ~2.5 km: straight
            e["pts"] = [a, b]
            continue
        pa = continuation(e["a"], e["b"])
        pb = continuation(e["b"], e["a"])
        p0 = xy(pa) if pa else (2 * a[0] - b[0], 2 * a[1] - b[1])
        p3 = xy(pb) if pb else (2 * b[0] - a[0], 2 * b[1] - a[1])
        n = int(max(3, min(18, d / 25)))
        e["pts"] = catmull(p0, a, b, p3, n)
    print(f"{on_shape} segments follow real Cercanías track shapes, the rest are drawn station to station")

    # ---------- sections (chains between junctions / termini) ----------
    deg = {k: len(v) for k, v in nbrs.items()}
    eid = {(e["a"], e["b"]): i for i, e in enumerate(kept)}

    def ekey(u, v):
        return eid[(u, v) if u < v else (v, u)]

    sec_of = [-1] * len(kept)
    sections = []
    for i, e in enumerate(kept):
        if sec_of[i] >= 0:
            continue
        chain = [i]
        sec_of[i] = len(sections)
        ends = []
        for start, nxt in ((e["a"], e["b"]), (e["b"], e["a"])):
            prev, cur = nxt, start
            while deg.get(cur, 0) == 2:
                other = [v for v in nbrs[cur] if v != prev][0]
                k = ekey(cur, other)
                if sec_of[k] >= 0:
                    break
                sec_of[k] = len(sections)
                chain.append(k)
                prev, cur = cur, other
            ends.append(cur)
        sections.append({"a": ends[0], "b": ends[1], "edges": chain})

    # ---------- station ranking ----------
    for s in stations.values():
        s["score"] = s["ld"] * 3 + s["cer"]
    ranked = sorted(stations.values(), key=lambda s: -s["score"])
    for i, s in enumerate(ranked):
        s["rank"] = i + 1
        if s["ld"] >= 110 or i < 12:
            s["tier"] = 3
        elif s["ld"] >= 14 or s["cer"] >= 160 or s["score"] >= 160:
            s["tier"] = 2
        elif s["score"] >= 1:
            s["tier"] = 1
        else:
            s["tier"] = 0

    # ---------- the town each station serves (for national-zoom labels) ----------
    places_path = os.path.join(DATA, "places.json")
    places = json.load(open(places_path, encoding="utf-8"))["places"] if os.path.exists(places_path) else []
    for s in stations.values():
        best, bv = None, 1.0
        for pl in places:
            r_km = min(14.0, 3.0 + math.sqrt(pl["pop"]) / 120)
            d = math.hypot(pl["x"] - s["x"], pl["y"] - s["y"]) / P.S
            if d < r_km and d / r_km < bv:
                best, bv = pl, d / r_km
        s["city"] = best["name"] if best else None
    city_trips = collections.Counter()
    city_ld = collections.Counter()
    for pt in patterns:
        if pt["mask"] >> ref & 1:
            for c in {stations[sid]["city"] for sid in pt["stops"] if stations[sid]["city"]}:
                city_trips[c] += 1
                city_ld[c] += pt["ld"]

    # ---------- write network.json ----------
    def r1(v):
        return round(v, 1)

    st_list = sorted(stations.values(), key=lambda s: s["rank"])
    sidx = {s["id"]: i for i, s in enumerate(st_list)}
    nuclei_out = {}
    for nuc, lines in sorted(line_info.items()):
        nuclei_out[nuc] = {"name": NUCLEI.get(nuc, "Network " + nuc), "lines": {}}
        xs = [stations[k]["x"] for k in stations if nuc in stations[k]["nuc"]]
        ys = [stations[k]["y"] for k in stations if nuc in stations[k]["nuc"]]
        if xs:
            nuclei_out[nuc]["bbox"] = [r1(min(xs)), r1(min(ys)), r1(max(xs)), r1(max(ys))]
        for line, li in sorted(lines.items(), key=lambda kv: (len(kv[0]), kv[0])):
            name = li["names"].most_common(1)[0][0] if li["names"] else ""
            nuclei_out[nuc]["lines"][line] = {"color": li["color"], "text": li["text"], "name": name, "today": li["today"]}
    network = {
        "version": 1,
        "generated": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "ref_date": today.isoformat(),
        "products": {str(k): v for k, v in PRODUCTS.items()},
        "groups": GROUPS,
        "nuclei": nuclei_out,
        "stations": [{
            "id": s["id"], "name": s["name"], "short": short_name(s["name"]), "city": s["city"], "x": r1(s["x"]), "y": r1(s["y"]),
            "lat": round(s["lat"], 5), "lon": round(s["lon"], 5), "ld": s["ld"], "cer": s["cer"], "tier": s["tier"],
            "groups": sorted(s["prods"]), "nuc": sorted(s["nuc"]), "lines": sorted(s["lines"]),
        } for s in st_list],
        "edges": [{
            "a": sidx[e["a"]], "b": sidx[e["b"]], "km": round(e["d"], 2), "today": e["today"],
            "kind": "hs" if (e["prods"] & HS_PRODUCTS or e["fast"]) else ("narrow" if e["narrow"] else "conv"),
            "ld": e["ld"], "cer": e["cer"], "real": bool(e.get("real")),
            "groups": sorted({PRODUCTS[p]["group"] if p in PRODUCTS else "ld" for p in e["prods"]}),
            "lines": sorted(e["lines"]), "sec": sec_of[i],
            "pts": [v for p in e["pts"] for v in (r1(p[0]), r1(p[1]))],
        } for i, e in enumerate(kept)],
        "sections": [{"a": sidx[s["a"]], "b": sidx[s["b"]], "edges": s["edges"]} for s in sections],
        "links": [[sidx[a], sidx[b]] for a, b in links],
        "cities": {c: {"today": n, "ld": city_ld[c]} for c, n in city_trips.most_common()},
    }
    with open(os.path.join(DATA, "network.json"), "w", encoding="utf-8") as f:
        json.dump(network, f, ensure_ascii=False, separators=(",", ":"))

    timetable = {
        "version": 1, "base": base.isoformat(), "ndays": ndays, "ref_date": today.isoformat(),
        "generated": network["generated"],
        "names": {s["id"]: s["name"] for s in st_list},
        "cer_services": {nuc: {str(k): v for k, v in days.items()} for nuc, days in cer_svc.items()},
        "fields": ["kind", "number", "product", "nucleus", "line", "stops", "times(arr,dep min)", "days(hex bitmask)", "gtfs_trip_ids"],
        "trips": trips_out,
    }
    raw = json.dumps(timetable, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    with gzip.open(os.path.join(DATA, "timetable.json.gz"), "wb", compresslevel=9) as f:
        f.write(raw)
    sz = os.path.getsize(os.path.join(DATA, "network.json"))
    print(f"wrote data/network.json ({sz / 1e6:.2f} MB, {len(st_list)} stations, {len(kept)} segments, "
          f"{len(sections)} sections) and data/timetable.json.gz ({len(trips_out)} trips, {len(raw) / 1e6:.1f} MB raw)")
    print(f"done in {time.time() - t_start:.1f}s")


if __name__ == "__main__":
    main()
