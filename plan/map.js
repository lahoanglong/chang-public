// Leaflet map of the selected day: route per leg (OSRM shape, dashed straight line until measured),
// stops, and VinFast stations coloured by live status.
import { db, STATUS, inBounds, nearPoints, health, statsDays, openLabel } from './stations.js';
import * as osrm from './osrm.js';
import { h } from './ui.js';
import { hasPos, legsOf } from './model.js';

const L = window.L;
let map = null;
let routeLayer;
let stopLayer;
let stationLayer;
let renderer;
let hooks = {};
let shown = { day: null, selId: null };
let routeStations = [];
let pickCb = null;
let pickHint = null;

export function initMap(el, h0) {
  hooks = h0;
  map = L.map(el, { preferCanvas: true, zoomSnap: 0.5 }).setView([16.2, 106.5], 6);
  // OpenFreeMap vector tiles (no key, no request limit), drawn by MapLibre GL inside Leaflet
  const base = L.maplibreGL({
    style: 'https://tiles.openfreemap.org/styles/liberty',
    attributionControl: {
      customAttribution: '&copy; <a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> &copy; <a href="https://www.openmaptiles.org/" target="_blank">OpenMapTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>',
    },
  }).addTo(map);
  map.attributionControl.addAttribution('đường: OSRM · trạm: VinFast');
  const gl = base.getMaplibreMap();
  gl.once('styledata', () => vietnameseLabels(gl));
  renderer = L.canvas({ padding: 0.4 });
  routeLayer = L.layerGroup().addTo(map);
  stationLayer = L.layerGroup().addTo(map);
  stopLayer = L.layerGroup().addTo(map);
  map.on('moveend', drawStations);
  map.on('click', (e) => {
    if (!pickCb) return;
    const cb = pickCb;
    endPick();
    cb({ lat: +e.latlng.lat.toFixed(6), lng: +e.latlng.lng.toFixed(6) });
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pickCb) endPick(); });
  return map;
}

// Place names in Vietnamese where the map data has them.
function vietnameseLabels(gl) {
  for (const layer of gl.getStyle().layers || []) {
    if (layer.type !== 'symbol') continue;
    const tf = gl.getLayoutProperty(layer.id, 'text-field');
    if (!tf || !JSON.stringify(tf).includes('name')) continue;
    gl.setLayoutProperty(layer.id, 'text-field', ['coalesce', ['get', 'name:vi'], ['get', 'name']]);
  }
}

export const invalidate = () => map && map.invalidateSize();

function pin(label, cls, title) {
  return L.divIcon({ className: `pin ${cls}`, html: `<span>${label}</span>`, iconSize: [26, 26], iconAnchor: [13, 13], tooltipAnchor: [12, 0] });
}

function stopColor(s) {
  if (s.kind !== 'charge') return '';
  const st = s.vfId ? db.byId.get(String(s.vfId)) : null;
  if (!st) return db.state === 'ready' ? 'st-unknown' : '';
  return `st-${st.st === '?' ? 'unknown' : st.st}`;
}

export function showDay(day, selId, { fit = false } = {}) {
  if (!map) return;
  shown = { day, selId };
  routeLayer.clearLayers();
  stopLayer.clearLayers();
  if (!day) {
    stationLayer.clearLayers();
    return;
  }
  const pts = [];
  const routePts = [];
  for (const leg of legsOf(day)) {
    if (!leg.ok) continue;
    const c = osrm.cached(leg.from, leg.stop);
    if (c) {
      L.polyline(c.line, { color: '#ffffff', weight: 8, opacity: 0.9, renderer }).addTo(routeLayer);
      L.polyline(c.line, { color: '#0f766e', weight: 4.5, opacity: 0.95, renderer }).addTo(routeLayer);
      for (let i = 0; i < c.line.length; i += 6) routePts.push({ lat: c.line[i][0], lng: c.line[i][1] });
    } else {
      L.polyline([[leg.from.lat, leg.from.lng], [leg.stop.lat, leg.stop.lng]], { color: '#475569', weight: 2.5, dashArray: '6 6', opacity: 0.9, renderer }).addTo(routeLayer);
    }
  }
  if (hasPos(day.start)) {
    pts.push([day.start.lat, day.start.lng]);
    routePts.push(day.start);
    L.marker([day.start.lat, day.start.lng], { icon: pin('XP', 'start'), keyboard: false })
      .bindTooltip(`Xuất phát: ${day.start.name || ''}`).addTo(stopLayer);
  }
  day.stops.forEach((s, i) => {
    if (!hasPos(s)) return;
    pts.push([s.lat, s.lng]);
    routePts.push(s);
    const label = s.kind === 'charge' ? `⚡${i + 1}` : String(i + 1);
    const m = L.marker([s.lat, s.lng], {
      icon: pin(label, `${s.kind || 'visit'} ${stopColor(s)} ${s.id === selId ? 'sel' : ''}`),
      zIndexOffset: s.id === selId ? 1000 : 0,
      keyboard: false,
    }).bindTooltip(`${i + 1}. ${s.name || '(chưa đặt tên)'}`);
    m.on('click', () => hooks.onStopClick?.(s.id));
    m.addTo(stopLayer);
  });
  if (day.sleep && hasPos(day.sleep)) {
    pts.push([day.sleep.lat, day.sleep.lng]);
    L.marker([day.sleep.lat, day.sleep.lng], { icon: pin('Ngủ', 'sleep-pin'), keyboard: false })
      .bindTooltip(`Ngủ: ${day.sleep.name || ''}`).addTo(stopLayer);
  }
  routeStations = db.state === 'ready' ? nearPoints(routePts, 4) : [];
  if (fit && pts.length) map.fitBounds(L.latLngBounds(pts).pad(0.12), { maxZoom: 12 });
  drawStations();
}

export function stationsChanged() {
  if (shown.day) showDay(shown.day, shown.selId);
}

function drawStations() {
  stationLayer.clearLayers();
  if (db.state !== 'ready') return;
  const z = map.getZoom();
  const b = map.getBounds();
  const planned = new Set((shown.day?.stops || []).map((s) => String(s.vfId || '')));
  const list = z >= 10
    ? inBounds(b.getWest(), b.getSouth(), b.getEast(), b.getNorth(), 4000)
    : routeStations.filter((s) => b.contains([s.lat, s.lng]));
  for (const s of list) {
    const isPlan = planned.has(s.id);
    const st = STATUS[s.st] || STATUS['?'];
    const c = L.circleMarker([s.lat, s.lng], {
      renderer,
      radius: isPlan ? 8 : z >= 12 ? 6 : 4.5,
      color: isPlan ? '#ffffff' : '#0b0f14',
      weight: isPlan ? 2.5 : 1,
      fillColor: st.color,
      fillOpacity: 0.95,
    });
    c.on('click', () => openStation(s));
    c.addTo(stationLayer);
  }
}

export function openStation(s, { center = false } = {}) {
  const st = STATUS[s.st] || STATUS['?'];
  const hl = health(s.id);
  const sel = hooks.selectedStop?.();
  const body = h('div', { class: 'st-pop' },
    h('div', { class: 'st-name' }, s.name),
    h('div', { class: 'st-status' }, h('span', { class: 'dot', style: { background: st.color } }), st.label,
      s.st === 'U' && s.open ? ` · dự kiến mở ${openLabel(s)}` : ''),
    hl ? h('div', { class: 'muted' }, `Hoạt động ${hl.up}% thời gian ${statsDays()} ngày qua${hl.busy ? ` · bận ${hl.busy}%` : ''}`) : null,
    h('div', { class: 'muted small' }, s.addr),
    h('div', { class: 'muted small' }, `Mã trạm ${s.id}`),
    h('div', { class: 'st-actions' },
      h('button', {
        class: 'btn sm primary',
        disabled: !sel,
        title: sel ? `Gắn vào: ${sel.name || 'điểm dừng đang chọn'}` : 'Chọn một điểm dừng trong danh sách trước',
        onclick: () => { map.closePopup(); hooks.onUseStation?.(s); },
      }, 'Dùng trạm này cho điểm dừng đang chọn'),
      h('button', { class: 'btn sm', onclick: () => { map.closePopup(); hooks.onAddStation?.(s); } }, 'Thêm điểm sạc ở đây')));
  if (center) map.setView([s.lat, s.lng], Math.max(map.getZoom(), 13));
  L.popup({ maxWidth: 340, minWidth: 260 }).setLatLng([s.lat, s.lng]).setContent(body).openOn(map);
}

export function focus(p, zoom = 13) {
  if (map && hasPos(p)) map.setView([p.lat, p.lng], Math.max(map.getZoom(), zoom));
}

export function startPick(text, cb) {
  endPick();
  pickCb = cb;
  map.getContainer().classList.add('picking');
  pickHint = h('div', { class: 'pick-hint' }, text, ' · ', h('button', { class: 'btn sm ghost', onclick: endPick }, 'Huỷ (Esc)'));
  map.getContainer().parentElement.append(pickHint);
}

export function endPick() {
  pickCb = null;
  if (map) map.getContainer().classList.remove('picking');
  if (pickHint) pickHint.remove();
  pickHint = null;
}
