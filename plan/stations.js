// VinFast charging stations, live from VinFast's public locator files, plus uptime history when published.
import { fold } from './ui.js';

const VF = 'https://static-cms-prod.vinfastauto.com/locators/';
const STATS_URL = 'https://raw.githubusercontent.com/lahoanglong/chang-public/main/data/stats.json';

export const STATUS = {
  A: { label: 'Đang hoạt động', short: 'Hoạt động', color: '#22c55e', ok: true },
  B: { label: 'Đang bận', short: 'Bận', color: '#f5a524', ok: true },
  I: { label: 'Không hoạt động', short: 'Không hoạt động', color: '#ef4444', ok: false },
  O: { label: 'Hỏng', short: 'Hỏng', color: '#ef4444', ok: false },
  U: { label: 'Chưa mở', short: 'Chưa mở', color: '#64748b', ok: false },
  '?': { label: 'Không rõ', short: 'Không rõ', color: '#64748b', ok: false },
};
const CODE = { ACTIVE: 'A', BUSY: 'B', INACTIVE: 'I', UNAVAILABLE: 'U', OUTOFSERVICE: 'O' };

export const db = {
  list: [],
  byId: new Map(),
  grid: new Map(),
  gen: null,
  lm: null,
  stats: null,
  state: 'idle', // idle | loading | ready | error
  error: '',
};

const CELL = 0.1;
const cellKey = (lat, lng) => `${Math.floor(lat / CELL)}|${Math.floor(lng / CELL)}`;

// "2027-01-15", "15/01/2027" or an ISO time; null when absent or unreadable.
export function parseOpenDate(v) {
  if (!v) return null;
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
}

function ingest(rows, gen, lm) {
  const list = [];
  const byId = new Map();
  const grid = new Map();
  for (const r of rows) {
    if (r.category_slug !== 'car_charging_station') continue;
    const lat = +r.lat;
    const lng = +r.lng;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const name = String(r.name || '').trim();
    const addr = String(r.address || '').trim();
    const s = {
      id: String(r.entity_id), name, addr, lat, lng,
      st: CODE[r.charging_status] || '?',
      open: parseOpenDate(r.charging_avaiable_date),
      openRaw: r.charging_avaiable_date || null,
      key: fold(`${name} ${addr} ${r.entity_id}`),
    };
    list.push(s);
    byId.set(s.id, s);
    const k = cellKey(lat, lng);
    let c = grid.get(k);
    if (!c) grid.set(k, (c = []));
    c.push(s);
  }
  Object.assign(db, { list, byId, grid, gen, lm });
}

export async function loadStations(onChange = () => {}) {
  db.state = 'loading';
  db.error = '';
  onChange();
  try {
    const mr = await fetch(`${VF}locators-meta.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!mr.ok) throw new Error(`meta ${mr.status}`);
    const meta = await mr.json();
    // each generation file is immutable, so the browser cache serves it again until VinFast publishes a new one
    const r = await fetch(`${VF}${meta.full}`);
    if (!r.ok) throw new Error(`${meta.full} ${r.status}`);
    const lm = Date.parse(r.headers.get('Last-Modified') || '');
    const json = await r.json();
    ingest(Array.isArray(json) ? json : json.data || [], meta.generation, Number.isFinite(lm) ? lm : Date.now());
    db.state = 'ready';
  } catch (e) {
    db.state = 'error';
    db.error = e.message || String(e);
  }
  onChange();
  if (!db.stats) {
    db.stats = await fetch(STATS_URL, { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => (j && j.s && typeof j.s === 'object' ? j : null))
      .catch(() => null);
    if (db.stats) onChange();
  }
}

export function health(id) {
  const s = db.stats && db.stats.s[id];
  if (!s) return null;
  const [up, busy, hourly] = s;
  return { up, busy, hourly, n: db.stats.n, from: db.stats.from, to: db.stats.to };
}

export function statsDays() {
  if (!db.stats) return 0;
  return Math.max(1, Math.round((Date.parse(db.stats.to) - Date.parse(db.stats.from)) / 86400000));
}

export function inBox(s, w, so, e, n) {
  return s.lat >= so && s.lat <= n && s.lng >= w && s.lng <= e;
}

export function inBounds(w, so, e, n, limit = 5000) {
  const out = [];
  for (let a = Math.floor(so / CELL); a <= Math.floor(n / CELL); a++) {
    for (let b = Math.floor(w / CELL); b <= Math.floor(e / CELL); b++) {
      const c = db.grid.get(`${a}|${b}`);
      if (!c) continue;
      for (const s of c) {
        if (inBox(s, w, so, e, n)) out.push(s);
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

// Stations within km of any of the points (route vertices and stops).
export function nearPoints(points, km = 3) {
  const out = new Map();
  const dLat = km / 111;
  for (const p of points) {
    const dLng = km / (111 * Math.cos((p.lat * Math.PI) / 180));
    for (const s of inBounds(p.lng - dLng, p.lat - dLat, p.lng + dLng, p.lat + dLat, 2000)) out.set(s.id, s);
  }
  return [...out.values()];
}

export function search(q, limit = 8) {
  const f = fold(q).trim();
  if (f.length < 2) return [];
  const words = f.split(/\s+/);
  const out = [];
  for (const s of db.list) {
    if (words.every((w) => s.key.includes(w))) out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}

export function openLabel(st) {
  if (!st.open) return '';
  return st.open.split('-').reverse().join('/');
}
