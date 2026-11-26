#!/usr/bin/env python3
"""Equivalence test: js/livecore.js (browser port) vs server.py on the same raw feed snapshot.

    python3 -I tests/equivalence.py              # uses tests/snapshot/ (takes one if missing)
    python3 -I tests/equivalence.py --snapshot   # take a fresh snapshot first (5 requests to Renfe)

Both sides get identical inputs: the five raw feeds saved to files, data/timetable.json.gz and a frozen clock
(the snapshot time). Python output comes from server.build_live/build_alerts/build_board/build_train, JS output
from node tests/run_js.mjs. Fields that describe the transport rather than the data (feed health, version
counters) are left out of the comparison. Numbers must agree to 1e-6 (absolute), booleans and strings exactly,
lists in the same order.

    --full   also every live train and the 120 busiest stations
"""
import gzip
import json
import os
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SNAP = os.path.join(HERE, "snapshot")
OUT = os.path.join(HERE, "out")
sys.dont_write_bytecode = True
sys.path.insert(0, ROOT)
import server  # noqa: E402

STATIONS = ["18000", "60000", "71801", "17000", "65000", "13200", "51003", "99999"]


def take_snapshot():
    os.makedirs(SNAP, exist_ok=True)
    now = int(time.time())
    for name, (url, _) in server.FEEDS.items():
        req = urllib.request.Request(url, headers={"User-Agent": server.UA, "Accept-Encoding": "gzip"})
        with urllib.request.urlopen(req, timeout=20) as r:
            body = r.read()
            if r.headers.get("Content-Encoding") == "gzip":
                body = gzip.decompress(body)
        json.loads(body)
        with open(os.path.join(SNAP, name + ".json"), "wb") as f:
            f.write(body)
        print(f"  snapshot {name}: {len(body) // 1024} KB")
    with open(os.path.join(SNAP, "meta.json"), "w") as f:
        json.dump({"now": now, "taken": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))}, f)


def python_side(now):
    server.time.time = lambda: now  # freeze the clock for every server function
    server.timetable = server.Timetable(os.path.join(ROOT, "data", "timetable.json.gz"))
    for name, f in server.feeds.items():
        with open(os.path.join(SNAP, name + ".json"), "rb") as fh:
            raw = fh.read()
        f.raw, f.data = raw, json.loads(raw)
        f.ok_at = f.fetched_at = now
        f.version = 1
    live = json.loads(server.build_live())
    tr = live["trains"]
    pick = lambda pred, n: [t["id"] for t in tr if pred(t)][:n]
    trains = (pick(lambda t: t["k"] == "L" and "~" not in t["id"], 5) + pick(lambda t: "~" in t["id"], 2) +
              pick(lambda t: t.get("st") == "STOPPED_AT", 3) + pick(lambda t: t.get("st") == "INCOMING_AT", 3) +
              pick(lambda t: t.get("st") == "IN_TRANSIT_TO", 4) + ["L99999", "C1029J00000C1", "X1"])
    stations = list(STATIONS)
    if "--full" in sys.argv:
        trains = [t["id"] for t in tr] + ["L99999", "C1029J00000C1", "X1"]
        net = json.load(open(os.path.join(ROOT, "data", "network.json"), encoding="utf-8"))
        stations += [s["id"] for s in net["stations"][:120] if s["id"] not in stations]
    return {
        "live": live,
        "alerts": server.build_alerts(),
        "boards": {s: server.build_board(s) for s in stations},
        "trains": {t: server.build_train(t) for t in trains},
    }, {"stations": stations, "trains": trains}


IGNORE = {("live", "feeds"), ("live", "alerts", "version"), ("alerts", "feed"), ("alerts", "version")}


def compare(a, b, path, diffs):
    if tuple(path) in IGNORE or (len(path) >= 1 and path[-1] == "timing_ms"):
        return
    if isinstance(a, bool) or isinstance(b, bool):
        if a is not b:
            diffs.append((path, a, b))
    elif isinstance(a, (int, float)) and isinstance(b, (int, float)):
        if abs(a - b) > 1e-6:
            diffs.append((path, a, b))
    elif isinstance(a, dict) and isinstance(b, dict):
        for k in sorted(set(a) | set(b)):
            if k not in a or k not in b:
                if tuple(path + [k]) not in IGNORE:
                    diffs.append((path + [k], a.get(k, "<missing>"), b.get(k, "<missing>")))
            else:
                compare(a[k], b[k], path + [k], diffs)
    elif isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            diffs.append((path + ["<len>"], len(a), len(b)))
        for i, (x, y) in enumerate(zip(a, b)):
            compare(x, y, path + [i], diffs)
    elif a != b:
        diffs.append((path, a, b))


def main():
    if "--snapshot" in sys.argv or not os.path.exists(os.path.join(SNAP, "meta.json")):
        print("taking a feed snapshot")
        take_snapshot()
    meta = json.load(open(os.path.join(SNAP, "meta.json")))
    now = meta["now"]
    os.makedirs(OUT, exist_ok=True)
    py, cases = python_side(now)
    with open(os.path.join(OUT, "py.json"), "w") as f:
        json.dump(py, f, ensure_ascii=False)
    with open(os.path.join(OUT, "cases.json"), "w") as f:
        json.dump(cases, f)
    subprocess.run(["node", os.path.join(HERE, "run_js.mjs"), SNAP, os.path.join(OUT, "cases.json"),
                    os.path.join(OUT, "js.json")], check=True)
    js = json.load(open(os.path.join(OUT, "js.json")))
    print(f"snapshot {meta['taken']}: {len(py['live']['trains'])} trains, {len(py['alerts']['alerts'])} alerts, "
          f"{len(cases['stations'])} boards, {len(cases['trains'])} trains checked; JS buildLive took {js['timing_ms']['live']} ms")
    total = 0
    quiet = "--full" in sys.argv
    for section in ("live", "alerts", "boards", "trains"):
        if section in ("boards", "trains") and quiet:
            nd = 0
            rows = 0
            for k in py[section]:
                diffs = []
                compare(py[section][k], js[section].get(k), [section, k], diffs)
                nd += len(diffs)
                rows += len(py[section][k].get("departures", py[section][k].get("stops", [])) or []) + len(py[section][k].get("arrivals", []) or [])
                for d in diffs[:3]:
                    print("     ", d)
            total += nd
            print(f"  {section:<22} {len(py[section])} checked, {rows} rows: {'OK' if not nd else f'{nd} differences'}")
        elif section in ("boards", "trains"):
            for k in py[section]:
                diffs = []
                compare(py[section][k], js[section].get(k), [section, k], diffs)
                total += len(diffs)
                rows = len(py[section][k].get("departures", py[section][k].get("stops", [])) or [])
                print(f"  {section[:-1]} {k:<16} {'OK' if not diffs else f'{len(diffs)} differences'}  ({rows} rows)")
                for d in diffs[:5]:
                    print("     ", d)
        else:
            diffs = []
            compare(py[section], js[section], [section], diffs)
            total += len(diffs)
            print(f"  {section:<22} {'OK' if not diffs else f'{len(diffs)} differences'}")
            for d in diffs[:10]:
                print("     ", d)
    print("RESULT:", "identical" if total == 0 else f"{total} differences")
    sys.exit(1 if total else 0)


if __name__ == "__main__":
    main()
