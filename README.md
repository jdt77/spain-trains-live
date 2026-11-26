# Trenes de España: Spain's trains, live

**Live: https://jdt77.github.io/spain-trains-live/** (data relayed by a Cloudflare Worker; see below)

Every Renfe train that reports a position, moving in real time on a hex strategy map of Spain, presented like the
management screen of a railway company: tracks and stations drawn tycoon-style, trains as little locomotives
coloured by product with a delay halo, a "company report" of punctuality in the top bar, departure boards, and
Renfe's service notices as a newspaper. It is a sibling of the España strategy-map project (same hex basemap,
projection and look) and uses only real, open data. Independent tool, not a Renfe product.

## Run it

```sh
python3 server.py
# open http://localhost:8931
```

Python 3.7+ standard library only, nothing to install. `--port` changes the port. The server serves the app and
fetches Renfe's live feeds for it (they send no CORS headers, so a browser cannot read them directly). Local mode is
unchanged by the static-site option below: when the page is served by `server.py` it uses the server's `/api/*`.

## Public static site (GitHub Pages + Cloudflare Worker relay)

The same folder also works as a static site (e.g. `https://jdt77.github.io/spain-trains-live/`). A static host
cannot run `server.py`, so:

- **`worker/`** is a tiny Cloudflare Worker, `spain-trains-relay`, that only relays the five raw Renfe feeds:
  `GET /feed/{fleet_ld|vp_cer|tu_cer|tu_ld|alerts}` (fixed allowlist, mapped to the same upstream URLs as
  `server.py`; nothing from the request reaches upstream) and `GET /status` (age of each cached feed). It never
  parses the JSON, it passes the bytes through (well within the free plan's ~10 ms CPU per request). It caches each
  feed for 25 s (alerts 60 s) with the Cache API and in memory, shares one upstream fetch between concurrent
  requests, keeps a 6-hour last-good copy that it serves with `X-Feed-Stale: 1` when Renfe fails, and backs off
  (2×TTL up to 15 min, honouring `Retry-After`). CORS is limited to the origins in `ALLOWED_ORIGINS`
  (`worker/wrangler.toml`).
- **`js/livecore.js`** is a line-by-line browser port of the server's logic (timetable index, Madrid time,
  `build_live`, `build_alerts`, `build_board`, `build_train`, the `IN_TRANSIT_TO` quirk). It reads the raw feeds
  and `data/timetable.json.gz` (decompressed with `DecompressionStream`) and produces exactly the JSON the server
  returns, so the UI is the same in both modes.
- **`js/backend.js`** picks the mode: served by `server.py` (detected by its `X-Trenes-Server` header) → the
  server's API; otherwise, if `RELAY` in **`js/config.js`** is set → client mode through the relay; otherwise the
  map shows "Live data relay not configured". `?mode=client` forces client mode; on `server.py` (with no relay set)
  it uses the server's own `/feed/<name>` passthrough, which follows the relay's contract, so client mode can be
  tested locally.

Deploy the relay and point the site at it:

```sh
cd worker
npx wrangler@4 deploy            # first time: npx wrangler@4 login
# -> https://spain-trains-relay.<your-subdomain>.workers.dev
```

then set `export const RELAY = "https://spain-trains-relay.<your-subdomain>.workers.dev";` in `js/config.js` and
publish the folder (GitHub Pages: branch root; `raw/`, `shots/`, test output are in `.gitignore`). If the site
moves to another origin, add it to `ALLOWED_ORIGINS` in `worker/wrangler.toml` and redeploy.

Budget: each open tab asks the relay for the position feeds every 20 s, trip updates every 30–60 s and alerts
every 2 min (about 570 requests an hour; background tabs pause), against the Workers free plan's 100,000 requests
a day. Renfe sees at most about one request per feed per 25 s per Cloudflare location.

Keep the timetable current: Renfe's Cercanías GTFS only covers about a month, so rebuild (`pipeline/`) and
republish `data/` every few weeks, or boards and Cercanías placement degrade.

Tests:

```sh
python3 -I tests/equivalence.py [--snapshot] [--full]   # JS port vs server.py on one saved feed snapshot
cd worker && npx wrangler@4 dev                         # relay locally on :8787 (no login needed)
npx wrangler@4 dev test/fault.js                        # same relay with injected upstream failures
python3 -m http.server 8933 --bind 127.0.0.1            # static site; set RELAY to http://127.0.0.1:8787 to try it
```

Controls: drag / scroll / pinch to move and zoom, click a train for its card, a station for its board.
`/` search (stations, train numbers, networks) · `1`–`4` show/hide high speed, long distance, regional, Cercanías ·
`D` delays lens · `N` Cercanías networks · `G` the Rail Gazette · `F` follow the selected train · `K` legend ·
`M` minimap · `0` whole country · `Shift`+`M`/`B`/`V`/`S`/`I` fly to Madrid, Barcelona, València, Sevilla, Bilbao ·
`?` help · `Esc` close. The address bar keeps the view, selection and filters.

## What is on screen

| Element | What it shows | Source |
|---|---|---|
| Trains | Long-distance, high-speed and regional trains (product colour) and Cercanías/Rodalies trains (line colour), heading-aligned, moving along the track between polls | `flotaLD.json`, GTFS-RT `vehicle_positions.json` |
| Halo | Delay: green ≤ 5 min, amber 6–15, red > 15 (pulsing at 30+), none = no delay data | `ultRetraso` (long distance), `trip_updates.json` (Cercanías) |
| Tracks | High-speed lines (pale slab track) and conventional / metre-gauge lines (ballast, sleepers, rails up close) | GTFS stop sequences + Cercanías GTFS shapes |
| Stations | Buildings sized by the trains calling today; plates show that count (towns nationally) | GTFS calendars for today |
| Top bar | Trains running by kind, % on time (≤ 5 min), average and worst delay, cancellations, notices, feed health, live clock | live feeds |
| Train card | Product and number, origin → destination, previous/next station, scheduled vs expected arrival, delay, speed estimate, accessibility, rolling stock, itinerary | live feeds + GTFS |
| Station board | Departures and arrivals for today with live delays and cancellations | GTFS + trip updates |
| Rail Gazette | Ticker and newspaper page of Cercanías service notices, plus a dispatch written from the live numbers | GTFS-RT `alerts.json` |
| Delays lens | Each stretch of line between junctions coloured by the mean delay of the trains on it now | live feeds |

The About box in the app documents every number and the known gaps.

## Data sources and licences

All Renfe data: **Renfe Viajeros, open data portal [data.renfe.com](https://data.renfe.com), CC BY 4.0**.

- Long-distance live fleet: `https://tiempo-real.largorecorrido.renfe.com/renfe-visor/flotaLD.json` (the feed behind
  Renfe's own live map). Renfe also publishes `vehicle_positions_LD.json` on data.renfe.com ("Posición vehículos
  AV/LD/MD"); it was about an hour old while this was built, so the fresher fleet feed is used.
- Cercanías positions: `https://gtfsrt.renfe.com/vehicle_positions.json` ("Ubicación de los vehículos").
- Trip updates: `trip_updates.json` and `trip_updates_LD.json` ("Horarios de viaje").
- Service notices: `alerts.json` ("Incidencias y avisos").
- Timetables: `https://ssl.renfe.com/gtransit/Fichero_AV_LD/google_transit.zip` and
  `https://ssl.renfe.com/ftransit/Fichero_CER_FOMENTO/fomento_transit.zip` ("Horarios").
- Basemap (`data/world.json`) and town names (`data/places.json`) come from the España strategy-map project:
  IGN/CNIG boundaries via es-atlas (CC BY 4.0), CORINE Land Cover (Copernicus/IGN), Terrarium elevation tiles
  (AWS Open Data), Natural Earth (public domain), INE Padrón municipalities and GeoNames positions (CC BY 4.0).

Product codes in the live feed (`codProduct`) were decoded by joining live trains to GTFS trips by train number:
2 AVE, 28 Avlo, 3 Avant, 10 Euromed, 11 Alvia (GTFS calls the route type "Intercity" but the rolling stock is the
Alvia fleet), 13 Intercity, 16 Media Distancia, 18 Regional, 19 Regional Exprés. Codes not in the GTFS (e.g. 21) are
shown as "Other service".

## How it works

```
server.py              stdlib HTTP server: static files + /api/live, /api/alerts, /api/board, /api/train, /api/status
                       and /feed/<name> (raw passthrough, same contract as the relay)
worker/                Cloudflare Worker relay for the static site (src/index.js, wrangler.toml, test/fault.js)
tests/                 equivalence test: js/livecore.js vs server.py on a saved snapshot
pipeline/fetch.py      downloads the two GTFS zips into raw/ (conditional GET, honest User-Agent)
pipeline/build.py      raw/*.zip + data/world.json -> data/network.json, data/timetable.json.gz (stdlib only)
index.html, css/, js/  the app: plain ES modules, no build step, no CDN
  js/render.js         tile-cached hex terrain (from the España project) with the railways drawn into the tiles
  js/network.js        network graph, train paths, track drawing, delays lens
  js/trains.js         motion model and locomotive sprites
  js/stations.js       station buildings and labels
  js/ui.js, main.js    panels, board, gazette, search, input, URL state
  js/backend.js        data source: server.py API, relay (client mode) or none; js/config.js holds RELAY
  js/livecore.js       browser port of server.py's live logic (used in client mode)
data/                  world.json (basemap), places.json (towns), network.json, timetable.json.gz
raw/                   GTFS download cache (not needed to run)
```

The server polls Renfe only when a browser asks and its copy is stale (25 s for positions and delays, 60 s for
notices): all tabs share one upstream request per feed per TTL. It sends conditional requests, accepts gzip, and
backs off exponentially on errors (honouring `Retry-After` on 429/503), serving the last good data meanwhile; the
app then shows "Feed trouble" or "Data stale" and keeps trains at their last known positions.

Long-distance lines have no shapes in Renfe's GTFS, so they are drawn station to station in calling order: non-stop
runs are folded onto the stations they pass (unless they are much faster than any train on that path, as through a
base tunnel), curves are smoothed through the stations, and Cercanías shapes are used wherever they cover a stretch.
Trains are placed on the track between the previous and next station Renfe reports and advanced at the speed
implied by the expected arrival, blended with the movement between the last two fixes.

## Rebuild the data

```sh
python3 -I pipeline/fetch.py     # ~17 MB of GTFS into raw/
python3 -I pipeline/build.py     # a few seconds; writes data/network.json and data/timetable.json.gz
```

The timetable covers 120 days from the build date (Renfe's Cercanías file itself only covers about a month), so
rebuild every few weeks for correct boards and station sizes. Restart `server.py` after a rebuild.
