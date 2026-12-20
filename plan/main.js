import { $, $$, h, toast, modal, fmtTime, fmtDate, fmtPct } from './ui.js';
import {
  checkTrip, normalize, renumber, tripStart, newId, legsOf, projectDay, deriveSoc, summary, blankTrip, endOfDay, hasPos, KINDS, isIsoDate,
} from './model.js';
import { db, loadStations, STATUS, health, statsDays, search, openLabel } from './stations.js';
import * as osrm from './osrm.js';
import * as mapv from './map.js';
import { initSync } from './sync.js';

const TRIP_KEY = 'chang.plan.trip';
const CAR_KEY = 'chang.plan.car';
const UNDO_MAX = 100;
const CAR_DEFAULT = { kmPerFull: 220, mountainFactor: 1.3, reservePct: 20 };

const S = {
  trip: null,
  day: 0,
  stopId: null,
  tab: 'day',
  dayOpen: false,
  car: { ...CAR_DEFAULT },
  undo: [],
  redo: [],
  savedAt: 0,
};

// ---------- persistence ----------
function readJson(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
}

function restore() {
  const car = readJson(CAR_KEY);
  if (car) S.car = { ...CAR_DEFAULT, ...car };
  const saved = readJson(TRIP_KEY);
  if (saved && saved.trip) {
    try {
      S.trip = normalize(saved.trip);
      S.day = Math.min(saved.day || 0, Math.max(0, S.trip.days.length - 1));
      S.stopId = saved.stopId || null;
      S.savedAt = saved.savedAt || 0;
    } catch {
      S.trip = null;
    }
  }
}

let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      S.savedAt = Date.now();
      if (S.trip) localStorage.setItem(TRIP_KEY, JSON.stringify({ trip: S.trip, day: S.day, stopId: S.stopId, savedAt: S.savedAt }));
      else localStorage.removeItem(TRIP_KEY);
    } catch {
      toast('Không tự lưu được (bộ nhớ trình duyệt đầy). Hãy tải file lịch về máy.');
    }
    paintTop();
  }, 250);
}

// ---------- editing with undo ----------
function snapshot() {
  return { trip: JSON.stringify(S.trip), day: S.day, stopId: S.stopId };
}

// fn mutates the trip; return false to cancel, or { start } to move the trip start date.
function edit(label, fn, { soft = false } = {}) {
  if (!S.trip) return;
  const before = snapshot();
  const start = tripStart(S.trip);
  const r = fn(S.trip);
  if (r === false) return;
  renumber(S.trip, (r && r.start) || start);
  if (JSON.stringify(S.trip) === before.trip) return;
  S.undo.push({ ...before, label });
  if (S.undo.length > UNDO_MAX) S.undo.shift();
  S.redo = [];
  clampSel();
  persist();
  if (soft) refresh();
  else renderAll();
}

function setTrip(trip, label) {
  if (S.trip) {
    S.undo.push({ ...snapshot(), label });
    if (S.undo.length > UNDO_MAX) S.undo.shift();
    S.redo = [];
  }
  S.trip = trip;
  S.day = 0;
  S.stopId = null;
  S.tab = 'day';
  persist();
  renderAll({ fit: true });
}

function travel(from, to) {
  const e = from.pop();
  if (!e) return;
  to.push(snapshot());
  S.trip = JSON.parse(e.trip);
  S.day = e.day;
  S.stopId = e.stopId;
  clampSel();
  persist();
  renderAll();
  if (e.label) toast(from === S.undo ? `Đã hoàn tác: ${e.label}` : 'Đã làm lại');
}
const undo = () => travel(S.undo, S.redo);
const redo = () => travel(S.redo, S.undo);

function clampSel() {
  if (!S.trip) return;
  S.day = Math.max(0, Math.min(S.day, S.trip.days.length - 1));
  if (S.stopId && !findStop(S.stopId)) S.stopId = null;
}

function findStop(id, trip = S.trip) {
  if (!trip || !id) return null;
  for (let di = 0; di < trip.days.length; di++) {
    const si = trip.days[di].stops.findIndex((s) => s.id === id);
    if (si >= 0) return { d: trip.days[di], di, s: trip.days[di].stops[si], si };
  }
  return null;
}

const curDay = () => (S.trip ? S.trip.days[S.day] || null : null);
const selStop = () => findStop(S.stopId)?.s || null;

// Writes derived data into the trip, since the phone reads both: measured road km (it projects with roadKm)
// and the planned arrival % per stop (socIn). Not an undo step.
function syncMeasured() {
  if (!S.trip) return false;
  let changed = false;
  for (const d of S.trip.days) {
    let total = 0;
    let all = d.stops.length > 0;
    for (const leg of legsOf(d)) {
      const km = leg.ok ? osrm.cachedKm(leg.from, leg.stop) : null;
      if (km == null) { all = false; continue; }
      total += km;
      if (leg.stop.roadKm !== km) { leg.stop.roadKm = km; changed = true; }
    }
    if (all && d.roadKm !== Math.round(total)) { d.roadKm = Math.round(total); changed = true; }
  }
  if (deriveSoc(S.trip, S.car)) changed = true;
  if (changed) persist();
  return changed;
}

function measureDay(d, retry = false) {
  for (const leg of legsOf(d)) if (leg.ok) osrm.measure(leg.from, leg.stop, { retryFailed: retry });
}

// ---------- loading / saving files ----------
async function loadFile(file) {
  if (!file) return;
  let trip;
  try {
    trip = normalize(JSON.parse(await file.text()));
  } catch (e) {
    modal('Không mở được file lịch', h('p', {}, `${file.name}: ${e.message}`));
    return;
  }
  setTrip(trip, 'Mở file lịch');
  toast(`Đã mở ${file.name} · ${summary(trip).days} ngày · ${summary(trip).stops} điểm dừng`);
}

function download() {
  if (!S.trip) return toast('Chưa có lịch để tải');
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const name = `chang-lich-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.json`;
  const blob = new Blob([JSON.stringify(S.trip, null, 1)], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  toast(`Đã tải ${name}`);
}

// ---------- top bar ----------
function paintTop() {
  $('#b-undo').disabled = !S.undo.length;
  $('#b-redo').disabled = !S.redo.length;
  $('#b-undo').title = S.undo.length ? `Hoàn tác: ${S.undo[S.undo.length - 1].label} (Ctrl+Z)` : 'Hoàn tác (Ctrl+Z)';
  $('#b-save').disabled = !S.trip;
  const sp = $('#save-pill');
  sp.textContent = S.trip ? (S.savedAt ? `Đã lưu ${fmtTime(S.savedAt)}` : 'Chưa lưu') : '';
  sp.className = `pill ${S.savedAt ? 'ok' : ''}`;
  const st = $('#st-pill');
  if (db.state === 'loading') { st.textContent = 'Đang tải trạm VinFast…'; st.className = 'pill'; }
  else if (db.state === 'error') { st.textContent = 'Không tải được trạm VinFast · thử lại'; st.className = 'pill bad'; st.title = db.error; }
  else if (db.state === 'ready') {
    st.textContent = `Trạm VinFast ${fmtTime(db.lm)}`;
    st.className = 'pill ok';
    st.title = `${db.list.length.toLocaleString('vi-VN')} trạm sạc ô tô, VinFast cập nhật lúc ${fmtTime(db.lm)}${db.stats ? `; lịch sử hoạt động ${statsDays()} ngày` : '; chưa có số liệu lịch sử'}. Bấm để tải lại.`;
  }
  const car = $('#b-car');
  if (car) car.textContent = `Xe: ${S.car.kmPerFull} km/100% · núi ×${String(S.car.mountainFactor).replace('.', ',')} · dự trữ ${S.car.reservePct}%`;
  const pend = osrm.pendingCount();
  const mb = $('#b-measure');
  if (mb) mb.textContent = pend ? `Đang đo đường… còn ${pend} chặng` : 'Đo đường cả chuyến';
}

async function carDialog() {
  const f = (label, key, step) => h('label', { class: 'field' }, label, h('input', { type: 'number', step, value: S.car[key], 'data-k': key }));
  const body = h('div', { class: 'grid', style: { gridTemplateColumns: '1fr' } },
    f('Quãng đường cho 100% pin trên đường bằng (km)', 'kmPerFull', 1),
    f('Hệ số tốn pin đường núi (×)', 'mountainFactor', 0.05),
    f('Mức pin dự trữ tối thiểu (%)', 'reservePct', 1),
    h('p', { class: 'muted small' }, 'Giống app trên xe: VF5 220 km/100%, đường núi ×1,3, dự trữ 20%. App trên xe còn tự học mức tiêu thụ thật sau vài lần đọc pin.'));
  const ok = await modal('Thông số xe', body, [
    { label: 'Mặc định', value: 'reset' }, { label: 'Huỷ', value: null }, { label: 'Lưu', value: 'save', primary: true }]);
  if (!ok) return;
  if (ok === 'reset') S.car = { ...CAR_DEFAULT };
  else {
    for (const i of $$('input', body)) {
      const v = Number(i.value);
      if (Number.isFinite(v) && v > 0) S.car[i.dataset.k] = v;
    }
  }
  localStorage.setItem(CAR_KEY, JSON.stringify(S.car));
  refresh();
}

// ---------- left: days ----------
const WD = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
const weekday = (iso) => WD[new Date(`${iso}T00:00:00`).getDay()];

let drag = null;

function dropPos(e, el) {
  const r = el.getBoundingClientRect();
  return e.clientY < r.top + r.height / 2 ? 'before' : 'after';
}

function dragHandlers(kind, id, el) {
  return {
    dragstart: (e) => {
      drag = { kind, id };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', `${kind}:${id}`);
    },
    dragend: () => { drag = null; $$('.drop-before, .drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after')); },
    dragover: (e) => {
      if (!drag || drag.kind !== kind) return;
      e.preventDefault();
      const pos = dropPos(e, el);
      el.classList.toggle('drop-before', pos === 'before');
      el.classList.toggle('drop-after', pos === 'after');
    },
    dragleave: () => el.classList.remove('drop-before', 'drop-after'),
    drop: (e) => {
      if (!drag || drag.kind !== kind) return;
      e.preventDefault();
      e.stopPropagation();
      const pos = dropPos(e, el);
      el.classList.remove('drop-before', 'drop-after');
      if (kind === 'day') moveDay(drag.id, id, pos);
      else moveStop(drag.id, id, pos);
      drag = null;
    },
  };
}

function bindDrag(el, handle, kind, id) {
  const hs = dragHandlers(kind, id, el);
  handle.draggable = true;
  handle.addEventListener('dragstart', hs.dragstart);
  handle.addEventListener('dragend', hs.dragend);
  for (const k of ['dragover', 'dragleave', 'drop']) el.addEventListener(k, hs[k]);
}

function renderLeft() {
  const left = $('#left');
  left.innerHTML = '';
  if (!S.trip) {
    left.append(h('p', { class: 'muted' }, 'Chưa có lịch.'));
    return;
  }
  left.append(h('div', { class: 'trip-meta' },
    h('label', { class: 'field' }, 'Tên chuyến',
      h('input', { value: S.trip.name || '', onchange: (e) => edit('Đổi tên chuyến', (t) => { t.name = e.target.value.trim(); }, { soft: true }) })),
    h('label', { class: 'field' }, 'Ngày đi (ngày 1)',
      h('input', { type: 'date', value: tripStart(S.trip), onchange: (e) => { if (isIsoDate(e.target.value)) edit('Đổi ngày đi', () => ({ start: e.target.value })); } })),
    h('div', { class: 'muted small', 'data-role': 'trip-sum' }),
    h('button', { class: 'pill', id: 'b-car', type: 'button', title: 'Thông số xe dùng để tính pin', onclick: carDialog })));
  const list = h('ol', { class: 'days' });
  S.trip.days.forEach((d, i) => {
    const grip = h('span', { class: 'grip', title: 'Kéo để đổi thứ tự ngày' }, '⋮⋮');
    const li = h('li', { class: `day-item ${i === S.day ? 'sel' : ''}`, 'data-day': i, onclick: () => selectDay(i) },
      grip,
      h('span', { class: 'dn' }, `N${d.n}`),
      h('div', { class: 'grow' },
        h('div', { class: 'dt', 'data-role': 'dtitle' }, d.title || '(chưa đặt tên)'),
        h('div', { class: 'dd' }, `${weekday(d.date)} ${fmtDate(d.date)} · `, h('span', { 'data-role': 'dsum' }))));
    bindDrag(li, grip, 'day', i);
    list.append(li);
  });
  left.append(list, h('div', { class: 'mid-actions' },
    h('button', { class: 'btn sm', onclick: addDay }, '+ Thêm ngày sau ngày đang chọn')));
}

function selectDay(i) {
  if (i === S.day && S.tab === 'day') return;
  S.day = i;
  S.tab = 'day';
  S.stopId = null;
  persist();
  renderAll({ fit: true });
}

function addDay() {
  const at = S.day + 1;
  edit('Thêm ngày', (t) => {
    const prev = t.days[at - 1];
    const from = endOfDay(prev);
    t.days.splice(at, 0, {
      n: at + 1, date: '', title: 'Ngày mới',
      start: { name: from?.name || '', time: prev?.start?.time || '06:00', soc: 100, ...(from ? { lat: from.lat, lng: from.lng } : {}) },
      stops: [],
    });
  });
  selectDay(at);
}

async function removeDay(i) {
  const d = S.trip.days[i];
  const ok = await modal('Xoá ngày?', h('p', {}, `Xoá ngày ${d.n} · ${d.title || ''} cùng ${d.stops.length} điểm dừng. Có thể hoàn tác.`),
    [{ label: 'Huỷ', value: false }, { label: 'Xoá ngày', value: true, danger: true }]);
  if (!ok) return;
  edit(`Xoá ngày ${d.n}`, (t) => {
    if (t.days.length <= 1) { toast('Lịch cần ít nhất một ngày'); return false; }
    t.days.splice(i, 1);
  });
  S.day = Math.min(i, S.trip.days.length - 1);
  renderAll({ fit: true });
}

function moveDay(from, to, pos) {
  let at = pos === 'before' ? to : to + 1;
  if (from === at || from + 1 === at) return;
  edit('Đổi thứ tự ngày', (t) => {
    const [d] = t.days.splice(from, 1);
    if (from < at) at -= 1;
    t.days.splice(at, 0, d);
  });
  S.day = at;
  renderAll({ fit: true });
}

// ---------- middle ----------
function renderMid() {
  const mid = $('#mid');
  mid.innerHTML = '';
  if (!S.trip) {
    mid.append(h('div', { class: 'empty' },
      h('h2', {}, 'Lập kế hoạch chuyến đi'),
      h('p', { class: 'muted' }, 'Lịch chỉ nằm trong trình duyệt này và trong file bạn tải về. Gửi lên điện thoại được mã hoá đầu cuối.'),
      h('div', { class: 'mid-actions' },
        h('button', { class: 'btn primary', onclick: () => $('#file').click() }, 'Mở file lịch'),
        h('button', { class: 'btn', onclick: () => $('#sync-pull')?.click() }, 'Lấy lịch từ điện thoại'),
        h('button', { class: 'btn ghost', onclick: () => setTrip(normalize(blankTrip()), 'Lịch trống') }, 'Bắt đầu lịch trống')),
      h('p', { class: 'muted small' }, 'Hoặc kéo thả file lịch (JSON) vào trang.')));
    return;
  }
  const d = curDay();
  mid.append(h('div', { class: 'tabs', role: 'tablist' },
    h('button', { class: `tab ${S.tab === 'day' ? 'on' : ''}`, role: 'tab', onclick: () => { S.tab = 'day'; renderMid(); refresh(); } }, `Ngày ${d.n} · ${fmtDate(d.date)}`),
    h('button', { class: `tab ${S.tab === 'review' ? 'on' : ''}`, role: 'tab', onclick: () => { S.tab = 'review'; renderMid(); refresh(); } }, 'Rà soát cả chuyến ', h('b', { 'data-role': 'rv-count' }))));
  const body = h('div', { class: 'mid-body' });
  mid.append(body);
  if (S.tab === 'review') {
    body.append(h('ul', { class: 'review', id: 'review' }));
    reviewSig = '';
    return;
  }
  body.append(dayHeader(d), h('div', { class: 'totals', 'data-role': 'totals' }));
  const list = h('ol', { class: 'stops', id: 'stops' }, startRow(d));
  d.stops.forEach((s, i) => list.append(stopCard(d, s, i)));
  body.append(list, h('div', { class: 'mid-actions' },
    h('button', { class: 'btn sm primary', onclick: () => addStop() }, '+ Thêm điểm dừng'),
    h('button', { class: 'btn sm', id: 'b-measure', onclick: measureAll, title: 'Đo quãng đường đường bộ mọi chặng (OSRM, mỗi chặng ~1 giây)' }, 'Đo đường cả chuyến'),
    h('button', { class: 'btn sm ghost', onclick: () => { measureDay(d, true); refresh(); } }, 'Đo lại ngày này')));
}

function measureAll() {
  for (const d of S.trip.days) measureDay(d);
  paintTop();
}

function input(label, value, onChange, attrs = {}) {
  return h('label', { class: `field ${attrs.wide || ''}` }, label,
    h(attrs.tag || 'input', { spellcheck: 'false', ...attrs.input, value: value ?? '', onchange: (e) => onChange(e.target.value, e.target) }));
}

function numOrNull(v) {
  const s = String(v).trim().replace(',', '.');
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

// "10.77, 106.70", or a Google Maps link containing @lat,lng / q=lat,lng.
function parseLatLng(text) {
  const m = String(text).match(/(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/);
  if (!m) return null;
  const lat = +m[1];
  const lng = +m[2];
  return lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 ? { lat, lng } : null;
}

const posText = (p) => (hasPos(p) ? `${p.lat}, ${p.lng}` : '');

function setDay(label, fn, soft = true) {
  const i = S.day;
  edit(label, (t) => fn(t.days[i]), { soft });
}

function dayHeader(d) {
  const sleep = d.sleep || {};
  const det = h('details', { class: 'dayhead', open: S.dayOpen || undefined, ontoggle: (e) => { S.dayOpen = e.target.open; } },
    h('summary', {},
      h('span', { class: 'ttl' }, d.title || '(chưa đặt tên)'),
      h('span', { class: 'muted small' }, `· xuất phát ${d.start.name || '?'} ${d.start.time || ''} · pin ${d.start.soc ?? '?'}%${sleep.name ? ` · ngủ: ${sleep.name}` : ''}`)),
    h('div', { class: 'grid' },
      input('Tiêu đề ngày', d.title, (v) => setDay('Sửa tiêu đề ngày', (x) => { x.title = v.trim(); }, false), { wide: 'w6' }),
      input('Xuất phát từ', d.start.name, (v) => setDay('Sửa điểm xuất phát', (x) => { x.start.name = v.trim(); }), { wide: 'w3' }),
      input('Giờ đi', d.start.time, (v) => setDay('Sửa giờ đi', (x) => { if (v) x.start.time = v; else delete x.start.time; }), { wide: 'w1', input: { type: 'time' } }),
      input('Pin lúc đi (%)', d.start.soc, (v) => {
        const n = numOrNull(v);
        if (n === undefined || (n != null && (n < 0 || n > 100))) return toast('Pin từ 0 đến 100');
        setDay('Sửa pin lúc đi', (x) => { if (n == null) delete x.start.soc; else x.start.soc = n; });
      }, { wide: 'w2', input: { type: 'number', min: 0, max: 100 } }),
      h('div', { class: 'w6 row' },
        input('Toạ độ xuất phát (vĩ độ, kinh độ)', posText(d.start), (v, el) => {
          const p = parseLatLng(v);
          if (!p && v.trim()) { el.value = posText(d.start); return toast('Toạ độ dạng "10.77, 106.70"'); }
          setDay('Sửa toạ độ xuất phát', (x) => { if (p) Object.assign(x.start, p); else { delete x.start.lat; delete x.start.lng; } });
        }),
        h('button', { class: 'btn sm', onclick: () => mapv.startPick('Bấm lên bản đồ để đặt điểm xuất phát', (p) => setDay('Đặt điểm xuất phát trên bản đồ', (x) => Object.assign(x.start, p), false)) }, 'Chọn trên bản đồ'),
        S.day > 0 ? h('button', {
          class: 'btn sm ghost',
          title: 'Chỗ ngủ hoặc điểm cuối của ngày trước',
          onclick: () => {
            const e = endOfDay(S.trip.days[S.day - 1]);
            if (!e) return toast('Ngày trước chưa có điểm nào có toạ độ');
            setDay('Lấy điểm cuối ngày trước', (x) => { x.start.name = e.name || x.start.name; x.start.lat = e.lat; x.start.lng = e.lng; }, false);
          },
        }, 'Lấy điểm cuối ngày trước') : null),
      input('Ghi chú ngày', d.note, (v) => setDay('Sửa ghi chú ngày', (x) => { if (v.trim()) x.note = v.trim(); else delete x.note; }), { wide: 'w6', tag: 'textarea' }),
      input('Ngủ đêm ở', sleep.name, (v) => setDay('Sửa chỗ ngủ', (x) => {
        if (v.trim()) x.sleep = { ...(x.sleep || {}), name: v.trim() };
        else if (x.sleep) delete x.sleep.name;
      }), { wide: 'w3' }),
      input('Ghi chú chỗ ngủ', sleep.note, (v) => setDay('Sửa ghi chú chỗ ngủ', (x) => {
        if (v.trim()) x.sleep = { ...(x.sleep || {}), note: v.trim() };
        else if (x.sleep) delete x.sleep.note;
      }), { wide: 'w3' }),
      h('div', { class: 'w6 row', style: { justifyContent: 'flex-end' } },
        h('button', { class: 'btn sm danger', onclick: () => removeDay(S.day) }, 'Xoá ngày này'))));
  return det;
}

function startRow(d) {
  return h('li', { class: 'stop start-row' },
    h('div', { class: 'stop-head' },
      h('span', { class: 'badge start' }, 'XP'),
      h('div', { class: 'grow' },
        h('div', { class: 'sname' }, d.start.name || '(chưa có điểm xuất phát)'),
        h('div', { class: 'sline' }, h('span', {}, `đi ${d.start.time || '?'}`), h('span', {}, `pin ${d.start.soc ?? 100}%`),
          hasPos(d.start) ? null : h('span', { class: 'lowish' }, 'thiếu toạ độ')))));
}

function stopCard(d, s, i) {
  const sel = s.id === S.stopId;
  const grip = h('span', { class: 'grip', title: 'Kéo để đổi thứ tự' }, '⋮⋮');
  const stop = (e) => e.stopPropagation();
  const head = h('div', { class: 'stop-head', onclick: () => selectStop(sel ? null : s.id) },
    grip,
    h('span', { class: `badge ${s.kind || 'visit'}`, 'data-role': 'badge' }, `${s.kind === 'charge' ? '⚡' : ''}${i + 1}`),
    h('div', { class: 'grow' },
      h('div', { class: 'sname', 'data-role': 'name' }),
      h('div', { class: 'sline' },
        h('span', { 'data-role': 'leg' }), h('span', { 'data-role': 'arr' }), h('span', { 'data-role': 'leave' }), h('span', { 'data-role': 'eta' }), h('span', { 'data-role': 'st' }))),
    h('div', { class: 'acts', onclick: stop },
      h('button', { class: 'btn sm icon', title: 'Lên trên', disabled: i === 0, onclick: () => moveStopBy(s.id, -1) }, '↑'),
      h('button', { class: 'btn sm icon', title: 'Xuống dưới', disabled: i === d.stops.length - 1, onclick: () => moveStopBy(s.id, 1) }, '↓'),
      h('button', { class: 'btn sm icon', title: 'Nhân đôi', onclick: () => duplicateStop(s.id) }, '⧉'),
      h('button', { class: 'btn sm icon', title: 'Xoá điểm dừng', onclick: () => deleteStop(s.id) }, '✕')));
  const li = h('li', { class: `stop ${sel ? 'sel' : ''}`, 'data-id': s.id }, head, sel ? stopEditor(d, s, i) : null);
  bindDrag(li, grip, 'stop', s.id);
  return li;
}

function selectStop(id) {
  S.stopId = id;
  persist();
  renderMid();
  refresh();
  const s = selStop();
  if (s) {
    mapv.focus(s, 9);
    $(`#stops li[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });
  }
}

function setStop(id, label, fn, soft = true) {
  edit(label, (t) => {
    const f = findStop(id, t);
    if (!f) return false;
    return fn(f.s, f);
  }, { soft });
}

function textField(s, label, key, opts = {}) {
  return input(label, s[key], (v) => setStop(s.id, `Sửa ${label.toLowerCase()}`, (x) => {
    const t = v.trim();
    if (t) x[key] = t;
    else delete x[key];
  }, opts.soft !== false), opts);
}

function stopEditor(d, s, i) {
  const st = s.vfId ? db.byId.get(String(s.vfId)) : null;
  const results = h('ul', { class: 'results' });
  const searchBox = h('input', {
    placeholder: db.state === 'ready' ? 'Tìm trạm VinFast theo tên, địa chỉ hoặc mã…' : 'Đang tải danh sách trạm…',
    disabled: db.state !== 'ready',
    oninput: (e) => {
      results.innerHTML = '';
      for (const x of search(e.target.value, 10)) {
        const xs = STATUS[x.st] || STATUS['?'];
        results.append(h('li', { onclick: () => useStation(x) },
          h('span', { class: 'dot', style: { background: xs.color } }),
          h('div', { class: 'grow' }, h('div', {}, x.name), h('div', { class: 'muted small' }, `${xs.short} · ${x.addr}`))));
      }
    },
  });
  const hl = st ? health(st.id) : null;
  const stInfo = s.vfId
    ? h('div', {},
        h('div', { style: { fontWeight: 600 } }, st ? st.name : (s.vfName || `Trạm ${s.vfId}`)),
        st
          ? h('div', { class: 'small row', style: { display: 'flex', gap: '6px', alignItems: 'center' } },
              h('span', { class: 'dot', style: { background: STATUS[st.st].color } }), STATUS[st.st].label,
              st.st === 'U' && st.open ? ` · dự kiến mở ${openLabel(st)}` : '',
              hl ? h('span', { class: 'muted' }, ` · hoạt động ${hl.up}% thời gian ${statsDays()} ngày qua`) : null,
              h('span', { class: 'muted' }, ` · mã ${st.id}`))
          : h('div', { class: 'small lowish' }, db.state === 'ready' ? `Không thấy mã ${s.vfId} trong dữ liệu VinFast hiện tại` : `Mã ${s.vfId}`))
    : h('div', { class: 'muted small' }, s.kind === 'charge' ? 'Chưa gắn trạm VinFast. Tìm bên dưới hoặc bấm một trạm trên bản đồ.' : 'Không gắn trạm (điểm này không sạc).');
  const kindSel = h('select', {
    onchange: (e) => setStop(s.id, 'Đổi loại điểm dừng', (x) => {
      x.kind = e.target.value;
      if (x.kind === 'charge' && x.socOut == null) x.socOut = 90;
      if (x.kind !== 'charge') x.socOut = null;
    }, false),
  }, Object.entries(KINDS).map(([k, label]) => h('option', { value: k, selected: (s.kind || 'visit') === k || undefined }, label)));
  const daySel = h('select', {
    onchange: (e) => moveStopToDay(s.id, Number(e.target.value)),
  }, S.trip.days.map((x, k) => h('option', { value: k, selected: k === S.day || undefined }, `N${x.n} · ${x.title || ''}`)));
  return h('div', { class: 'editor', onclick: (e) => e.stopPropagation() },
    h('div', { class: 'grid' },
      textField(s, 'Tên điểm dừng', 'name', { wide: 'w6' }),
      h('label', { class: 'field w2' }, 'Loại', kindSel),
      input('Giờ đến dự kiến', s.eta, (v) => setStop(s.id, 'Sửa giờ đến', (x) => { if (v) x.eta = v; else delete x.eta; }), { wide: 'w2', input: { type: 'time' } }),
      s.kind === 'charge'
        ? input('Sạc tới (%)', s.socOut, (v) => {
            const n = numOrNull(v);
            if (n === undefined || (n != null && (n < 0 || n > 100))) return toast('Mức pin từ 0 đến 100');
            setStop(s.id, 'Sửa mức sạc tới', (x) => { x.socOut = n; });
          }, { wide: 'w2', input: { type: 'number', min: 0, max: 100, step: 5 } })
        : h('div', { class: 'w2' }),
      input('Km theo lịch', s.km, (v) => {
        const n = numOrNull(v);
        if (n === undefined || (n != null && n < 0)) return toast('Km phải là số không âm');
        setStop(s.id, 'Sửa km theo lịch', (x) => { if (n == null) delete x.km; else x.km = n; });
      }, { wide: 'w2', input: { type: 'number', min: 0 } }),
      h('label', { class: 'field w2' }, 'Đường bộ đo được', h('input', { value: s.roadKm != null ? `${s.roadKm} km` : '', disabled: true, 'data-role': 'roadkm' })),
      h('label', { class: 'field w2' }, 'Địa hình',
        h('label', { class: 'check', style: { minHeight: '32px' } },
          h('input', { type: 'checkbox', checked: s.terrain === 'mountain', onchange: (e) => setStop(s.id, 'Đổi địa hình', (x) => { x.terrain = e.target.checked ? 'mountain' : 'flat'; }) }),
          `Đường núi (×${String(S.car.mountainFactor).replace('.', ',')})`)),
      h('div', { class: 'w6 station-box' },
        h('div', { class: 'muted small' }, 'Trạm sạc VinFast'),
        stInfo,
        h('div', { class: 'row', style: { display: 'flex', gap: '6px' } },
          searchBox,
          st ? h('button', { class: 'btn sm', onclick: () => mapv.openStation(st, { center: true }) }, 'Xem trên bản đồ') : null,
          s.vfId ? h('button', { class: 'btn sm ghost', onclick: () => setStop(s.id, 'Bỏ trạm', (x) => { delete x.vfId; delete x.vfName; }, false) }, 'Bỏ trạm') : null),
        results),
      h('div', { class: 'w6 row' },
        input('Toạ độ (vĩ độ, kinh độ) — dán được link Google Maps', posText(s), (v, el) => {
          const p = parseLatLng(v);
          if (!p && v.trim()) { el.value = posText(s); return toast('Toạ độ dạng "10.77, 106.70"'); }
          setStop(s.id, 'Sửa toạ độ', (x) => { if (p) Object.assign(x, p); else { delete x.lat; delete x.lng; } });
        }),
        h('button', { class: 'btn sm', onclick: () => mapv.startPick(`Bấm lên bản đồ để đặt vị trí: ${s.name || 'điểm dừng'}`, (p) => setStop(s.id, 'Đặt vị trí trên bản đồ', (x) => Object.assign(x, p), false)) }, 'Chọn trên bản đồ')),
      textField(s, 'Lối vào / vị trí', 'where', { wide: 'w3' }),
      textField(s, 'Sạc (công suất, thời gian)', 'charge', { wide: 'w3' }),
      textField(s, 'Ăn uống', 'eat', { wide: 'w3' }),
      textField(s, 'Từ khoá tìm đường (khi thiếu toạ độ)', 'q', { wide: 'w3' }),
      textField(s, 'Ghi chú', 'note', { wide: 'w6', tag: 'textarea' }),
      h('label', { class: 'field w3' }, 'Chuyển sang ngày', daySel)));
}

function newStop(t, extra = {}) {
  return { id: newId(t), name: '', kind: 'visit', terrain: 'flat', ...extra };
}

function insertAt(d) {
  const i = d.stops.findIndex((x) => x.id === S.stopId);
  return i >= 0 ? i + 1 : d.stops.length;
}

function addStop(extra = {}) {
  let id = null;
  const di = S.day;
  edit(extra.vfId ? 'Thêm điểm sạc' : 'Thêm điểm dừng', (t) => {
    const d = t.days[di];
    const s = newStop(t, extra);
    id = s.id;
    d.stops.splice(insertAt(d), 0, s);
  });
  if (id) selectStop(id);
}

function useStation(st) {
  const s = selStop();
  if (!s) return toast('Chọn một điểm dừng trước');
  setStop(s.id, 'Gắn trạm VinFast', (x) => {
    const keepName = x.name && x.name !== x.vfName;
    x.vfId = st.id;
    x.vfName = st.name;
    x.lat = st.lat;
    x.lng = st.lng;
    if (!keepName) x.name = st.name;
    if (x.kind !== 'charge') { x.kind = 'charge'; if (x.socOut == null) x.socOut = 90; }
  }, false);
  toast(`Đã gắn trạm ${st.name}${s.name && s.name !== s.vfName ? ' · tên điểm dừng giữ nguyên, sửa nếu cần' : ''}`, 5000);
}

function addStationStop(st) {
  addStop({ name: st.name, kind: 'charge', vfId: st.id, vfName: st.name, lat: st.lat, lng: st.lng, socOut: 90 });
}

function deleteStop(id) {
  const f = findStop(id);
  if (!f) return;
  setStop(id, `Xoá ${f.s.name || 'điểm dừng'}`, (_, x) => { x.d.stops.splice(x.si, 1); }, false);
  toast('Đã xoá điểm dừng · Ctrl+Z để hoàn tác');
}

function duplicateStop(id) {
  let nid = null;
  setStop(id, 'Nhân đôi điểm dừng', (s, f) => {
    const c = { ...JSON.parse(JSON.stringify(s)), id: newId(S.trip), name: `${s.name || ''} (bản sao)` };
    delete c.roadKm;
    nid = c.id;
    f.d.stops.splice(f.si + 1, 0, c);
  }, false);
  if (nid) selectStop(nid);
}

function moveStopBy(id, delta) {
  setStop(id, 'Đổi thứ tự điểm dừng', (s, f) => {
    const j = f.si + delta;
    if (j < 0 || j >= f.d.stops.length) return false;
    f.d.stops.splice(f.si, 1);
    f.d.stops.splice(j, 0, s);
  }, false);
}

function moveStop(id, targetId, pos) {
  if (id === targetId) return;
  setStop(id, 'Đổi thứ tự điểm dừng', (s, f) => {
    f.d.stops.splice(f.si, 1);
    const t = f.d.stops.findIndex((x) => x.id === targetId);
    if (t < 0) return false;
    f.d.stops.splice(pos === 'before' ? t : t + 1, 0, s);
  }, false);
}

function moveStopToDay(id, di) {
  setStop(id, 'Chuyển điểm dừng sang ngày khác', (s, f) => {
    if (f.di === di) return false;
    f.d.stops.splice(f.si, 1);
    S.trip.days[di].stops.push(s);
  }, false);
  S.day = di;
  renderAll({ fit: true });
}

// ---------- derived values, updated in place (no re-render while typing) ----------
const arrClass = (p) => (p < S.car.reservePct ? 'low' : p < S.car.reservePct + 5 ? 'lowish' : '');

function dayStats(d) {
  const proj = projectDay(d, S.car);
  const road = proj.reduce((a, p) => a + p.km, 0);
  const plan = d.stops.reduce((a, s) => a + (s.km || 0), 0);
  const min = proj.length ? Math.min(...proj.map((p) => p.arrive)) : null;
  return { proj, road, plan, min, last: proj.length ? proj[proj.length - 1].leave : null };
}

function legState(d) {
  return legsOf(d).map((leg) => ({
    ok: leg.ok,
    pending: leg.ok && osrm.isPending(leg.from, leg.stop),
    failed: leg.ok && osrm.hasFailed(leg.from, leg.stop),
    measured: leg.ok && osrm.cachedKm(leg.from, leg.stop) != null,
  }));
}

function updateDerived() {
  if (!S.trip) return;
  const sum = summary(S.trip);
  let tripRoad = 0;
  S.trip.days.forEach((d, i) => {
    const ds = dayStats(d);
    tripRoad += ds.road;
    const li = $(`#left li[data-day="${i}"]`);
    if (!li) return;
    li.querySelector('[data-role=dtitle]').textContent = d.title || '(chưa đặt tên)';
    const el = li.querySelector('[data-role=dsum]');
    el.textContent = `${Math.round(ds.road)} km${ds.min != null ? ` · thấp nhất ${fmtPct(ds.min)}` : ''}`;
    el.className = ds.min != null ? arrClass(ds.min) : '';
  });
  const ts = $('[data-role=trip-sum]');
  const last = S.trip.days[S.trip.days.length - 1];
  if (ts) ts.textContent = `${weekday(S.trip.days[0].date)} ${fmtDate(S.trip.days[0].date)} → ${weekday(last.date)} ${fmtDate(last.date)} · ${sum.days} ngày · ${sum.stops} điểm dừng · ${Math.round(tripRoad).toLocaleString('vi-VN')} km`;
  const d = curDay();
  if (S.tab === 'day' && d && $('#stops')) {
    const ds = dayStats(d);
    const ls = legState(d);
    d.stops.forEach((s, i) => {
      const li = $(`#stops li[data-id="${s.id}"]`);
      if (!li) return;
      const p = ds.proj[i];
      const q = (r) => li.querySelector(`[data-role=${r}]`);
      q('name').textContent = s.name || '(chưa đặt tên)';
      q('badge').textContent = `${s.kind === 'charge' ? '⚡' : ''}${i + 1}`;
      q('badge').className = `badge ${s.kind || 'visit'}`;
      const l = ls[i];
      const legTxt = `${(Math.round(p.km * 10) / 10).toLocaleString('vi-VN')} km${s.roadKm != null ? ' đường bộ' : ' theo lịch'}`;
      q('leg').textContent = `${legTxt}${p.off ? ` (lịch ${s.km} km)` : ''}${l.pending ? ' · đang đo…' : l.failed ? ' · không đo được' : !l.ok ? ' · thiếu toạ độ' : ''}`;
      q('leg').className = p.off ? 'lowish' : '';
      q('arr').textContent = `tới ${fmtPct(p.arrive)}`;
      q('arr').className = arrClass(p.arrive);
      q('leave').textContent = s.kind === 'charge' && s.socOut != null ? `sạc tới ${fmtPct(p.leave)}` : '';
      q('eta').textContent = s.eta ? `đến ${s.eta}` : '';
      const st = s.kind === 'charge' && s.vfId ? db.byId.get(String(s.vfId)) : null;
      const stEl = q('st');
      stEl.innerHTML = '';
      if (st) stEl.append(h('span', { class: 'dot', style: { background: STATUS[st.st].color } }), ` ${STATUS[st.st].short}`);
      else if (s.kind === 'charge') stEl.append(h('span', { class: 'lowish' }, s.vfId && db.state === 'ready' ? 'trạm không còn' : s.vfId ? '' : 'chưa gắn trạm'));
      const rk = q('roadkm');
      if (rk) rk.value = s.roadKm != null ? `${s.roadKm} km` : '';
    });
    const tot = $('[data-role=totals]');
    if (tot) {
      const pend = ls.filter((x) => x.pending).length;
      const charges = d.stops.filter((s) => s.kind === 'charge').length;
      tot.innerHTML = '';
      tot.append(...[
        h('span', {}, 'Đường bộ ', h('b', {}, `${Math.round(ds.road)} km`), ds.plan && Math.abs(ds.plan - ds.road) >= 1 ? ` (lịch ${Math.round(ds.plan)} km)` : ''),
        h('span', {}, h('b', {}, charges), ' điểm sạc'),
        ds.min != null ? h('span', {}, 'pin thấp nhất khi tới ', h('b', { class: arrClass(ds.min) }, fmtPct(ds.min))) : null,
        ds.last != null ? h('span', {}, 'cuối ngày còn ', h('b', {}, fmtPct(ds.last))) : null,
        pend ? h('span', { class: 'muted' }, `đang đo ${pend} chặng…`) : null,
      ].filter(Boolean));
    }
  }
}

// ---------- whole-trip review ----------
function reviewItems() {
  const items = [];
  const today = new Date().toISOString().slice(0, 10);
  const reserve = S.car.reservePct;
  S.trip.days.forEach((d, di) => {
    const proj = projectDay(d, S.car);
    d.stops.forEach((s, si) => {
      const p = proj[si];
      const add = (level, text) => items.push({ di, d, s, si, level, text });
      if (p.arrive < reserve) add(p.arrive < 8 ? 'bad' : 'warn', `Tới nơi chỉ còn ~${fmtPct(p.arrive)} pin (đường bộ ${Math.round(p.km)} km${p.off ? `, lịch ghi ${s.km} km` : ''})`);
      if (s.kind === 'charge') {
        if (!s.vfId) add('warn', 'Điểm sạc chưa gắn trạm VinFast');
        else if (db.state === 'ready') {
          const st = db.byId.get(String(s.vfId));
          if (!st) add('bad', `Không thấy trạm mã ${s.vfId} trong dữ liệu VinFast hiện tại`);
          else {
            const future = st.open && st.open > today;
            if (future) add(st.open > d.date ? 'bad' : 'warn', `Trạm dự kiến mở ${openLabel(st)}${st.open > d.date ? `, sau ngày đi qua (${fmtDate(d.date)})` : ''} · hiện: ${STATUS[st.st].label.toLowerCase()}`);
            else if (st.st !== 'A') add(st.st === 'B' ? 'info' : 'bad', `Trạm lúc này: ${STATUS[st.st].label.toLowerCase()}`);
            const hl = health(st.id);
            if (hl && hl.up < 90) add(hl.up < 60 ? 'bad' : 'warn', `Trạm chỉ hoạt động ${hl.up}% thời gian ${statsDays()} ngày qua`);
          }
        }
      }
      if (!hasPos(s)) add('info', 'Thiếu toạ độ: không đo được đường, không hiện trên bản đồ');
    });
  });
  const rank = { bad: 0, warn: 1, info: 2 };
  return items.sort((a, b) => rank[a.level] - rank[b.level] || a.di - b.di || a.si - b.si);
}

let reviewSig = '';
function updateReview() {
  if (!S.trip) return;
  const items = reviewItems();
  const bad = items.filter((x) => x.level !== 'info').length;
  const c = $('[data-role=rv-count]');
  if (c) c.textContent = bad ? `(${bad})` : '';
  const ul = $('#review');
  if (!ul) return;
  const sig = JSON.stringify(items.map((x) => [x.s.id, x.level, x.text]));
  if (sig === reviewSig) return;
  reviewSig = sig;
  ul.innerHTML = '';
  if (!items.length) {
    ul.append(h('li', { class: 'info' }, h('div', { class: 'rt' }, 'Không thấy vấn đề nào.'),
      h('div', { class: 'muted small' }, db.state === 'ready' ? 'Mọi chặng tới nơi trên mức dự trữ, mọi trạm sạc đang hoạt động.' : 'Đang chờ dữ liệu trạm VinFast để rà trạng thái trạm.')));
    return;
  }
  ul.append(h('li', { class: 'info', style: { cursor: 'default' } }, h('div', { class: 'muted small' },
    `${items.filter((x) => x.level === 'bad').length} việc cần sửa, ${items.filter((x) => x.level === 'warn').length} cần để ý, ${items.filter((x) => x.level === 'info').length} lưu ý.`,
    db.stats ? '' : ' Chưa có số liệu lịch sử trạm, chỉ rà trạng thái lúc này.')));
  for (const x of items) {
    ul.append(h('li', {
      class: x.level,
      onclick: () => { S.day = x.di; S.tab = 'day'; S.stopId = x.s.id; persist(); renderAll({ fit: true }); },
    },
      h('div', { class: 'rt' }, `N${x.d.n} · ${x.si + 1}. ${x.s.name || '(chưa đặt tên)'}`),
      h('div', { class: `rx small ${x.level}` }, x.text)));
  }
}

// ---------- render ----------
let refreshTimer = null;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 150);
}

function refresh() {
  syncMeasured();
  const d = curDay();
  if (d) measureDay(d);
  updateDerived();
  updateReview();
  mapv.showDay(d, S.stopId);
  paintTop();
}

function renderAll({ fit = false } = {}) {
  renderLeft();
  renderMid();
  syncMeasured();
  const d = curDay();
  if (d) measureDay(d);
  updateDerived();
  updateReview();
  mapv.showDay(d, S.stopId, { fit });
  paintTop();
}

// ---------- boot ----------
function wire() {
  $('#b-open').addEventListener('click', () => $('#file').click());
  $('#file').addEventListener('change', (e) => { loadFile(e.target.files[0]); e.target.value = ''; });
  $('#b-save').addEventListener('click', download);
  $('#b-undo').addEventListener('click', undo);
  $('#b-redo').addEventListener('click', redo);
  $('#st-pill').addEventListener('click', () => { if (db.state !== 'loading') startStations(); });
  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === 's') { e.preventDefault(); download(); }
    else if (!typing && k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if (!typing && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); redo(); }
  });
  const drop = $('#drop');
  let depth = 0;
  const isFile = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => { if (isFile(e)) { depth += 1; drop.hidden = false; } });
  window.addEventListener('dragleave', (e) => { if (isFile(e) && --depth <= 0) { depth = 0; drop.hidden = true; } });
  window.addEventListener('dragover', (e) => { if (isFile(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    if (!isFile(e)) return;
    e.preventDefault();
    depth = 0;
    drop.hidden = true;
    loadFile(e.dataTransfer.files[0]);
  });
  const legend = h('div', { class: 'legend' }, ['A', 'B', 'I', 'U'].map((k) => h('span', {}, h('span', { class: 'dot', style: { background: STATUS[k].color } }), STATUS[k].short)));
  $('#right').append(legend);
}

function startStations() {
  loadStations(() => {
    paintTop();
    if (db.state === 'ready') {
      mapv.stationsChanged();
      if (S.trip && S.tab === 'day' && S.stopId) renderMid();
      updateDerived();
      updateReview();
    }
  });
}

restore();
wire();
mapv.initMap($('#map'), {
  onStopClick: (id) => selectStop(id),
  onUseStation: useStation,
  onAddStation: addStationStop,
  selectedStop: selStop,
});
osrm.onUpdate(scheduleRefresh);
initSync($('#sync-bar'), {
  getTrip: () => S.trip,
  loadTrip: (trip, label) => setTrip(normalize(trip), label),
  checkTrip,
});
renderAll({ fit: true });
startStations();
