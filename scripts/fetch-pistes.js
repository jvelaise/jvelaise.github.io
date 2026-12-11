// Builds ski/pistes/<resort id>.json — the downhill runs and lifts within 7 km of each
// resort in ski/data.js — from OpenSkiMap's free worldwide data downloads
// (https://openskidata.org, rebuilt daily from OpenStreetMap). The map page loads these files.
//
// Run from the repository root (Node 18+), e.g. once a season:
//   node scripts/fetch-pistes.js
//
// The worldwide files are large, so they are streamed and filtered line by line; nothing big
// is kept on disk. Data © OpenStreetMap contributors (ODbL), via OpenSkiMap / OpenSkiData.

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const readline = require("readline");
const { Readable } = require("stream");

const ROOT = path.join(__dirname, "..");
const OUT_DIR = path.join(ROOT, "ski", "pistes");
const BASE = "https://tiles.openskimap.org";
const RADIUS_KM = 7;
const SKIP_STATUS = new Set(["abandoned", "disused", "proposed", "planned", "construction"]);

const round = n => Math.round(n * 1e5) / 1e5; // ~1 m precision
const RAD = Math.PI / 180;

function distKm([la1, lo1], [la2, lo2]) {
  const a = Math.sin((la2 - la1) * RAD / 2) ** 2 +
    Math.cos(la1 * RAD) * Math.cos(la2 * RAD) * Math.sin((lo2 - lo1) * RAD / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}
const lengthKm = c => c.reduce((d, p, i) => i ? d + distKm(c[i - 1], p) : 0, 0);

function loadResorts() {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "ski", "data.js"), "utf8"), ctx);
  return ctx.window.RESORTS.map(r => {
    const dLat = RADIUS_KM / 111, dLng = RADIUS_KM / (111 * Math.cos(r.lat * RAD));
    return { ...r, box: [r.lat - dLat, r.lat + dLat, r.lng - dLng, r.lng + dLng], runs: [], lifts: [] };
  });
}

// GeoJSON geometry -> list of { coords: [[lat, lng], ...], area: bool }
function parts(g) {
  const line = c => c.map(([lng, lat]) => [round(lat), round(lng)]);
  switch (g?.type) {
    case "LineString": return [{ coords: line(g.coordinates), area: false }];
    case "MultiLineString": return g.coordinates.map(c => ({ coords: line(c), area: false }));
    case "Polygon": return [{ coords: line(g.coordinates[0]), area: true }];
    case "MultiPolygon": return g.coordinates.map(p => ({ coords: line(p[0]), area: true }));
    default: return [];
  }
}

// Resorts that have any point of this shape within RADIUS_KM
function nearbyResorts(resorts, coords) {
  return resorts.filter(r => coords.some(([la, lo]) =>
    la >= r.box[0] && la <= r.box[1] && lo >= r.box[2] && lo <= r.box[3] && distKm([la, lo], [r.lat, r.lng]) <= RADIUS_KM));
}

async function stream(file, onFeature) {
  const res = await fetch(`${BASE}/geojson/${file}`, { headers: { "User-Agent": "JLV-trips-ski-map/1.0" } });
  if (!res.ok) throw new Error(`${file}: ${res.status}`);
  const lines = readline.createInterface({ input: Readable.fromWeb(res.body), crlfDelay: Infinity });
  let n = 0;
  for await (let line of lines) {
    line = line.trim().replace(/,$/, "");
    if (!line.startsWith('{"type":"Feature"')) continue; // skip the collection header/footer
    onFeature(JSON.parse(line));
    if (++n % 50000 === 0) console.log(`  ${file}: ${n} features read`);
  }
  console.log(`  ${file}: ${n} features read`);
}

(async () => {
  const resorts = loadResorts();
  const meta = await (await fetch(`${BASE}/metadata.json`)).json();
  const osmDate = meta?.source?.openStreetMap?.dataTimestamp || null;
  console.log(`OpenSkiData built from OpenStreetMap data of ${osmDate}`);

  await stream("runs.geojson", f => {
    const p = f.properties || {};
    if (!(p.uses || []).includes("downhill") || SKIP_STATUS.has(p.status)) return;
    for (const { coords, area } of parts(f.geometry)) {
      if (coords.length < 2) continue;
      for (const r of nearbyResorts(resorts, coords)) {
        r.runs.push(area
          ? { d: p.difficulty || "unknown", n: p.name || "", area: true, c: coords }
          : { d: p.difficulty || "unknown", n: p.name || "", c: coords });
      }
    }
  });

  await stream("lifts.geojson", f => {
    const p = f.properties || {};
    if (SKIP_STATUS.has(p.status)) return;
    for (const { coords } of parts(f.geometry)) {
      if (coords.length < 2) continue;
      for (const r of nearbyResorts(resorts, coords)) r.lifts.push({ t: p.liftType || "", n: p.name || "", c: coords });
    }
  });

  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const r of resorts) {
    const lines = r.runs.filter(x => !x.area);
    const out = {
      resort: r.id, lat: r.lat, lng: r.lng, radius_m: RADIUS_KM * 1000, osm_date: osmDate,
      counts: { runs: lines.length, lifts: r.lifts.length, run_km: Math.round(lines.reduce((d, x) => d + lengthKm(x.c), 0)) },
      runs: r.runs, lifts: r.lifts
    };
    const file = path.join(OUT_DIR, `${r.id}.json`);
    fs.writeFileSync(file, JSON.stringify(out));
    console.log(`${r.id}: ${out.counts.run_km} km of runs, ${out.counts.lifts} lifts, ${Math.round(fs.statSync(file).size / 1024)} KB`);
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
