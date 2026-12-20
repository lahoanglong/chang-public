// Trip model shared with the phone app: same JSON schema as app-web/data/trip.json,
// same validation as app-web/js/store.js checkTrip, same projection as app-web/js/trip.js projectDay.

export const DEFAULT_START = '2027-03-08';

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

// A trip needs a list of days, each with a list of stops; everything else is optional.
export function checkTrip(trip) {
  if (!isObj(trip)) throw new Error('Lộ trình phải là một đối tượng JSON { "days": [...] }');
  if (!Array.isArray(trip.days)) throw new Error('Lộ trình thiếu danh sách ngày "days"');
  trip.days.forEach((d, i) => {
    if (!isObj(d) || !Array.isArray(d.stops)) throw new Error(`Ngày thứ ${i + 1} thiếu danh sách điểm dừng "stops"`);
    d.stops.forEach((s, j) => {
      if (!isObj(s)) throw new Error(`Ngày thứ ${i + 1}, điểm ${j + 1} không hợp lệ`);
    });
  });
  return trip;
}

export const KINDS = { charge: 'Sạc', visit: 'Tham quan', sleep: 'Ngủ đêm' };

export function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

export const isIsoDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

export function tripStart(trip) {
  const d = trip?.days?.[0]?.date;
  return isIsoDate(d) ? d : DEFAULT_START;
}

// Days are numbered and dated from the trip start, in list order.
export function renumber(trip, start = tripStart(trip)) {
  trip.days.forEach((d, i) => {
    d.n = i + 1;
    d.date = addDays(start, i);
  });
}

export function newId(trip) {
  const used = new Set((trip?.days || []).flatMap((d) => d.stops.map((s) => s.id)));
  let id;
  do id = `p${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 6)}`;
  while (used.has(id));
  return id;
}

// Every stop needs a unique id: the phone keys the driver's progress by it.
export function normalize(trip) {
  checkTrip(trip);
  const seen = new Set();
  for (const d of trip.days) {
    if (!isObj(d.start)) d.start = { name: '', soc: 100 };
    for (const s of d.stops) {
      if (typeof s.id !== 'string' || !s.id || seen.has(s.id)) s.id = newId(trip);
      seen.add(s.id);
    }
  }
  if (trip.days.some((d) => !isIsoDate(d.date) || d.n == null)) renumber(trip);
  return trip;
}

export const hasPos = (p) => !!p && Number.isFinite(p.lat) && Number.isFinite(p.lng);

// The leg into each stop starts at the previous stop, or at the day start for the first one.
export function legsOf(day) {
  return day.stops.map((s, i) => {
    const from = i > 0 ? day.stops[i - 1] : day.start;
    return { stop: s, from, ok: hasPos(from) && hasPos(s) };
  });
}

export function pctForKm(km, terrain, car) {
  return (km * (terrain === 'mountain' ? car.mountainFactor : 1)) / (car.kmPerFull / 100);
}

// Battery along a planned day using measured road km (plan km when not measured):
// arrive = previous leave - energy for the leg; charging stops leave at their planned level.
export function projectDay(day, car) {
  let soc = day.start?.soc ?? 100;
  return day.stops.map((s) => {
    const km = s.roadKm ?? s.km ?? 0;
    const arrive = soc - pctForKm(km, s.terrain, car);
    const leave = s.kind === 'charge' && s.socOut != null ? Math.max(arrive, s.socOut) : arrive;
    soc = leave;
    const off = s.roadKm != null && s.km != null && Math.abs(s.roadKm - s.km) >= Math.max(15, 0.15 * s.km);
    return { id: s.id, km, arrive, leave, off };
  });
}

// The planned arrival % the phone shows for each stop (socIn), from the same projection; true when any changed.
export function deriveSoc(trip, car) {
  let changed = false;
  for (const d of trip.days) {
    projectDay(d, car).forEach((p, i) => {
      const v = Math.round(p.arrive) || 0;
      if (d.stops[i].socIn !== v) { d.stops[i].socIn = v; changed = true; }
    });
  }
  return changed;
}

export function summary(trip) {
  return { days: trip.days.length, stops: trip.days.reduce((n, d) => n + d.stops.length, 0) };
}

export function blankTrip() {
  return {
    id: `plan-${Date.now().toString(36)}`,
    name: 'Chuyến đi mới',
    days: [{ n: 1, date: DEFAULT_START, title: 'Ngày 1', start: { name: '', time: '06:00', soc: 100 }, stops: [] }],
  };
}

// Where the next day starts: the night's stay, else the last stop with coordinates.
export function endOfDay(day) {
  if (!day) return null;
  if (day.sleep && hasPos(day.sleep)) return { name: day.sleep.name || '', lat: day.sleep.lat, lng: day.sleep.lng };
  for (let i = day.stops.length - 1; i >= 0; i--) {
    const s = day.stops[i];
    if (hasPos(s)) return { name: s.name || '', lat: s.lat, lng: s.lng };
  }
  return hasPos(day.start) ? { name: day.start.name || '', lat: day.start.lat, lng: day.start.lng } : null;
}
