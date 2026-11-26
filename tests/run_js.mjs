// JS side of the equivalence test: runs js/livecore.js on a saved feed snapshot.
//   node tests/run_js.mjs <snapshot dir> <cases.json> <out.json>
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeTimetable, buildLive, buildAlerts, buildBoard, buildTrain, FEED_NAMES } from "../js/livecore.js";

const [snap, casesPath, outPath] = process.argv.slice(2);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const meta = JSON.parse(readFileSync(join(snap, "meta.json"), "utf8"));
const cases = JSON.parse(readFileSync(casesPath, "utf8"));
const feeds = {};
for (const n of FEED_NAMES) feeds[n] = JSON.parse(readFileSync(join(snap, n + ".json"), "utf8"));
const buf = readFileSync(join(root, "data", "timetable.json.gz"));
const tt = await decodeTimetable(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)); // the browser's DecompressionStream path
const now = meta.now;
const t0 = performance.now();
const { out: live, index } = buildLive(feeds, tt, now, {});
const tLive = performance.now() - t0;
const out = {
  live,
  alerts: buildAlerts(feeds, tt, {}),
  boards: Object.fromEntries(cases.stations.map((s) => [s, buildBoard(feeds, tt, s, now)])),
  trains: Object.fromEntries(cases.trains.map((id) => [id, buildTrain(tt, index, id, now)])),
  timing_ms: { live: +tLive.toFixed(1) },
};
writeFileSync(outPath, JSON.stringify(out));
