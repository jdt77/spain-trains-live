#!/usr/bin/env python3
"""Download Renfe's static GTFS timetables into ./raw (standard library only).

    python3 -I pipeline/fetch.py            # downloads only when the server says the file changed
    python3 -I pipeline/fetch.py --force

The downloads are treated as untrusted data: they are written into their own folders under raw/ and are only
ever opened as zip archives by pipeline/build.py (never extracted, never executed).
"""
import email.utils
import os
import sys
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "raw")
UA = "spain-trains-live/1.0 (local open-data viewer; Python urllib; one request per file)"

FILES = [
    ("https://ssl.renfe.com/gtransit/Fichero_AV_LD/google_transit.zip", "av_ld/google_transit.zip"),
    ("https://ssl.renfe.com/ftransit/Fichero_CER_FOMENTO/fomento_transit.zip", "cer/fomento_transit.zip"),
]


def fetch(url, dest, force=False):
    path = os.path.join(RAW, dest)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    if os.path.exists(path) and not force:
        req.add_header("If-Modified-Since", email.utils.formatdate(os.path.getmtime(path), usegmt=True))
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            data = r.read()
            lm = r.headers.get("Last-Modified")
    except urllib.error.HTTPError as e:
        if e.code == 304:
            print(f"  {dest}: not modified")
            return
        raise
    if data[:2] != b"PK":
        raise RuntimeError(f"{url} did not return a zip file")
    tmp = path + ".part"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)
    if lm:
        ts = email.utils.parsedate_to_datetime(lm).timestamp()
        os.utime(path, (ts, ts))
    print(f"  {dest}: {len(data) / 1e6:.1f} MB in {time.time() - t0:.1f}s")


def main():
    force = "--force" in sys.argv
    for url, dest in FILES:
        print("GET", url)
        fetch(url, dest, force)
        time.sleep(1)


if __name__ == "__main__":
    main()
