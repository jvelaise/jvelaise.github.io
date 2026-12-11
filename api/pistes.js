// Vercel serverless function: downhill ski runs and lifts around a point, from OpenStreetMap.
// Data: Overpass API (https://overpass-api.de), © OpenStreetMap contributors (ODbL).
//
//   GET /api/pistes?lat=46.0961&lng=7.2286
//
// The public Overpass servers are often busy, so this tries a couple of servers with
// backoff, and Vercel's CDN caches each answer for 30 days, so Overpass is rarely called.

const SERVERS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter"
];
const RADIUS_M = 7000;
const USER_AGENT = "JLV-trips-ski-map/1.0 (+https://jvelaisegithubio.vercel.app/ski/)";
const DEADLINE_MS = 45000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const round = n => Math.round(n * 1e5) / 1e5;

function km(coords) {
  let d = 0;
  for (let i = 1; i < coords.length; i++) {
    const [la1, lo1] = coords[i - 1], [la2, lo2] = coords[i];
    const r = Math.PI / 180;
    const a = Math.sin((la2 - la1) * r / 2) ** 2 +
      Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin((lo2 - lo1) * r / 2) ** 2;
    d += 12742 * Math.asin(Math.sqrt(a));
  }
  return d;
}

async function overpass(query) {
  const started = Date.now();
  let wait = 1500, lastError = "no server answered";
  for (let attempt = 0; attempt < 6; attempt++) {
    const url = SERVERS[attempt % SERVERS.length];
    const left = DEADLINE_MS - (Date.now() - started);
    if (left < 3000) break;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
        body: "data=" + encodeURIComponent(query),
        signal: AbortSignal.timeout(Math.min(30000, left))
      });
      if (res.ok) {
        // Overpass can answer 200 with an error in `remark` and no elements (e.g. a timeout
        // partway through); treat that as busy, so an empty answer is never cached for a week.
        const text = await res.text();
        let body = null;
        try { body = JSON.parse(text); } catch {}
        if (body && body.osm3s && !body.remark) return body;
        // Keep a short, plain-text snippet of what came back, to show in the error
        const snippet = (body?.remark || text).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
        lastError = `${new URL(url).host}: ${snippet || "empty answer"}`;
        await sleep(wait);
        wait *= 2;
        continue;
      }
      lastError = `${new URL(url).host} answered ${res.status}`;
      // 429 / 502 / 503 / 504 mean "busy, try again"; anything else won't get better
      if (![429, 502, 503, 504].includes(res.status)) break;
    } catch (err) {
      lastError = `${new URL(url).host}: ${err.name === "TimeoutError" ? "timed out" : err.message}`;
    }
    await sleep(wait);
    wait *= 2;
  }
  throw new Error(lastError);
}

module.exports = async (req, res) => {
  const lat = Number(req.query.lat), lng = Number(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    res.status(400).json({ error: "lat and lng are required" });
    return;
  }
  // Round so nearby requests share one cached answer
  const la = lat.toFixed(3), lo = lng.toFixed(3);
  const around = `around:${RADIUS_M},${la},${lo}`;
  const query = `[out:json][timeout:25];
(
  way["piste:type"="downhill"](${around});
  way["aerialway"]["aerialway"!~"^(pylon|station|goods|zip_line)$"](${around});
);
out tags geom qt;`;

  let data;
  try {
    data = await overpass(query);
  } catch (err) {
    res.setHeader("Cache-Control", "no-store");
    res.status(503).json({ error: `OpenStreetMap data is busy right now (${err.message}). Try again in a minute.` });
    return;
  }

  const runs = [], lifts = [];
  let runKm = 0;
  for (const el of data.elements || []) {
    if (el.type !== "way" || !el.geometry || el.geometry.length < 2) continue;
    const t = el.tags || {};
    const coords = el.geometry.map(p => [round(p.lat), round(p.lon)]);
    const name = t.name || t["piste:name"] || "";
    if (t["piste:type"] === "downhill") {
      // Areas (closed ways) are drawn but not counted towards run length
      const isArea = t.area === "yes";
      if (!isArea) runKm += km(coords);
      runs.push({ d: t["piste:difficulty"] || "unknown", n: name, area: isArea || undefined, c: coords });
    } else {
      lifts.push({ t: t.aerialway, n: name, c: coords });
    }
  }

  // Ski runs change rarely: let Vercel's CDN serve the same answer for 30 days, and a stale one
  // for another 30 while it refreshes in the background
  res.setHeader("Cache-Control", "s-maxage=2592000, stale-while-revalidate=2592000");
  res.status(200).json({
    lat: Number(la), lng: Number(lo), radius_m: RADIUS_M,
    updated: data.osm3s?.timestamp_osm_base || null,
    counts: { runs: runs.filter(r => !r.area).length, lifts: lifts.length, run_km: Math.round(runKm) },
    runs, lifts
  });
};
