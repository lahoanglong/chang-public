// Road distance and route shape of each leg from the public OSRM demo server: one request at a time,
// at least 1.1 s apart, cached in localStorage by rounded coordinates (same key as tools/road_check.py).
const URL_BASE = 'https://router.project-osrm.org/route/v1/driving/';
const KEY = 'chang.plan.osrm';
const GAP_MS = 1100;
const MAX_ENTRIES = 400;

let cache = {};
try {
  cache = JSON.parse(localStorage.getItem(KEY) || '{}') || {};
} catch {
  cache = {};
}

const queue = [];
const waiting = new Map();
const failed = new Map();
let running = false;
let lastAt = 0;
let listener = () => {};

export const onUpdate = (fn) => { listener = fn; };

export function legKey(a, b) {
  return `${a.lng.toFixed(5)},${a.lat.toFixed(5)};${b.lng.toFixed(5)},${b.lat.toFixed(5)}`;
}

export function cached(a, b) {
  const e = cache[legKey(a, b)];
  return e ? { km: e[0], line: decode(e[1]) } : null;
}

export function cachedKm(a, b) {
  const e = cache[legKey(a, b)];
  return e ? e[0] : null;
}

export const isPending =(a, b) => waiting.has(legKey(a, b));
export const hasFailed = (a, b) => failed.has(legKey(a, b));
export const pendingCount = () => waiting.size;

export function measure(a, b, { retryFailed = false } = {}) {
  const key = legKey(a, b);
  if (cache[key]) return;
  if (waiting.has(key)) return;
  if (failed.has(key) && !retryFailed) return;
  failed.delete(key);
  waiting.set(key, true);
  queue.push(key);
  pump();
}

function save() {
  const keys = Object.keys(cache);
  if (keys.length > MAX_ENTRIES) {
    keys.sort((x, y) => (cache[x][2] || 0) - (cache[y][2] || 0));
    for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete cache[k];
  }
  try {
    localStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    /* storage full: keep in memory */
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pump() {
  if (running) return;
  running = true;
  while (queue.length) {
    const key = queue.shift();
    let tries = 0;
    for (;;) {
      const wait = lastAt + GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastAt = Date.now();
      let res = null;
      try {
        const r = await fetch(`${URL_BASE}${key}?overview=full&geometries=geojson`);
        if (r.status === 429 || r.status >= 500) throw new Error(`OSRM ${r.status}`);
        const j = await r.json();
        if (j.code !== 'Ok' || !j.routes?.length) {
          failed.set(key, j.code || 'NoRoute');
          break;
        }
        res = j.routes[0];
      } catch (e) {
        tries += 1;
        if (tries < 3) {
          await sleep(4000 * tries);
          continue;
        }
        failed.set(key, e.message || 'lỗi mạng');
        break;
      }
      const line = simplify(res.geometry.coordinates.map(([lng, lat]) => [lat, lng]), 0.00015);
      cache[key] = [Math.round(res.distance / 100) / 10, encode(line), Date.now()];
      save();
      break;
    }
    waiting.delete(key);
    listener();
  }
  running = false;
}

// Ramer-Douglas-Peucker on [lat, lng] pairs; tolerance in degrees.
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  const t2 = tol * tol;
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = pts[a];
    const [bx, by] = pts[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len = dx * dx + dy * dy;
    let far = -1;
    let best = t2;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = pts[i];
      let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = ax + t * dx - px;
      const ey = ay + t * dy - py;
      const d = ex * ex + ey * ey;
      if (d > best) { best = d; far = i; }
    }
    if (far > 0) {
      keep[far] = 1;
      stack.push([a, far], [far, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

// Google encoded polyline, precision 5.
function encode(pts) {
  let out = '';
  let pLat = 0;
  let pLng = 0;
  const one = (v) => {
    let x = v < 0 ? ~(v << 1) : v << 1;
    while (x >= 0x20) {
      out += String.fromCharCode((0x20 | (x & 0x1f)) + 63);
      x >>= 5;
    }
    out += String.fromCharCode(x + 63);
  };
  for (const [lat, lng] of pts) {
    const a = Math.round(lat * 1e5);
    const b = Math.round(lng * 1e5);
    one(a - pLat);
    one(b - pLng);
    pLat = a;
    pLng = b;
  }
  return out;
}

function decode(str) {
  const pts = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  const one = () => {
    let shift = 0;
    let res = 0;
    let b;
    do {
      b = str.charCodeAt(i++) - 63;
      res |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return res & 1 ? ~(res >> 1) : res >> 1;
  };
  while (i < str.length) {
    lat += one();
    lng += one();
    pts.push([lat / 1e5, lng / 1e5]);
  }
  return pts;
}
