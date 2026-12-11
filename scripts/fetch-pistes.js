// Downloads ski runs and lifts around each resort in ski/data.js from OpenStreetMap
// (Overpass API) and saves them as ski/pistes/<resort id>.json, which the map loads.
//
// Run from the repository root (Node 18+):
//   node scripts/fetch-pistes.js            # only resorts that have no file yet
//   node scripts/fetch-pistes.js --force    # re-download every resort
//   node scripts/fetch-pistes.js verbier    # just these resort ids
//
// Data © OpenStreetMap contributors (ODbL). The public Overpass servers are often busy,
// so this waits and retries; a full run can take several minutes.

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const OUT_DIR = path.join(ROOT, "ski", "pistes");
const SERVERS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter"
];
const RADIUS_M = 7000;
const USER_AGENT = "JLV-trips-ski-map/1.0 (+https://jvelaisegithubio.vercel.app/ski/)";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const round = n => Math.round(n * 1e5) / 1e5; // ~1 m precision

function loadResorts() {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "ski", "data.js"), "utf8"), ctx);
  return ctx.window.RESORTS;
}

function km(coords) {
  let d = 0;
  const r = Math.PI / 180;
  for (let i = 1; i < coords.length; i++) {
    const [la1, lo1] = coords[i - 1], [la2, lo2] = coords[i];
    const a = Math.sin((la2 - la1) * r / 2) ** 2 +
      Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin((lo2 - lo1) * r / 2) ** 2;
    d += 12742 * Math.asin(Math.sqrt(a));
  }
  return d;
}

async function overpass(query) {
  let wait = 5000, lastError = "no server answered";
  for (let attempt = 0; attempt < 8; attempt++) {
    const url = SERVERS[attempt % SERVERS.length];
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
        body: "data=" + encodeURIComponent(query),
        signal: AbortSignal.timeout(60000)
      });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch {}
      // Overpass can answer 200 with an error in `remark` and no data; never save that
      if (res.ok && body && body.osm3s && !body.remark) return body;
      lastError = `${new URL(url).host} ${res.status}: ${(body?.remark || text).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120)}`;
    } catch (err) {
      lastError = `${new URL(url).host}: ${err.name === "TimeoutError" ? "timed out" : err.message}`;
    }
    console.log(`    busy (${lastError}); retrying in ${wait / 1000}s`);
    await sleep(wait);
    wait = Math.min(wait * 2, 120000);
  }
  throw new Error(lastError);
}

async function fetchResort(r) {
  const around = `around:${RADIUS_M},${r.lat},${r.lng}`;
  const data = await overpass(`[out:json][timeout:60];
(
  way["piste:type"="downhill"](${around});
  way["aerialway"]["aerialway"!~"^(pylon|station|goods|zip_line)$"](${around});
);
out tags geom qt;`);

  const runs = [], lifts = [];
  let runKm = 0;
  for (const el of data.elements || []) {
    if (el.type !== "way" || !el.geometry || el.geometry.length < 2) continue;
    const t = el.tags || {};
    const c = el.geometry.map(p => [round(p.lat), round(p.lon)]);
    const n = t.name || t["piste:name"] || "";
    if (t["piste:type"] === "downhill") {
      const area = t.area === "yes"; // areas are drawn but not counted towards run length
      if (!area) runKm += km(c);
      runs.push(area ? { d: t["piste:difficulty"] || "unknown", n, area: true, c } : { d: t["piste:difficulty"] || "unknown", n, c });
    } else {
      lifts.push({ t: t.aerialway, n, c });
    }
  }
  return {
    resort: r.id, lat: r.lat, lng: r.lng, radius_m: RADIUS_M,
    osm_date: data.osm3s.timestamp_osm_base || null,
    counts: { runs: runs.filter(x => !x.area).length, lifts: lifts.length, run_km: Math.round(runKm) },
    runs, lifts
  };
}

(async () => {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const only = args.filter(a => !a.startsWith("--"));
  const resorts = loadResorts().filter(r => !only.length || only.includes(r.id));
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const failed = [];
  for (const r of resorts) {
    const file = path.join(OUT_DIR, `${r.id}.json`);
    if (!force && !only.length && fs.existsSync(file)) { console.log(`skip ${r.id} (already saved)`); continue; }
    console.log(`fetch ${r.id}…`);
    try {
      const out = await fetchResort(r);
      fs.writeFileSync(file, JSON.stringify(out));
      console.log(`  saved ${r.id}: ${out.counts.run_km} km of runs, ${out.counts.lifts} lifts, ${Math.round(fs.statSync(file).size / 1024)} KB`);
    } catch (err) {
      failed.push(r.id);
      console.log(`  FAILED ${r.id}: ${err.message}`);
    }
    await sleep(3000); // be gentle with the shared public server
  }
  if (failed.length) {
    console.log(`\nFailed: ${failed.join(", ")}. Run the script again to retry just the missing ones.`);
    process.exitCode = 1;
  } else {
    console.log("\nDone.");
  }
})();
