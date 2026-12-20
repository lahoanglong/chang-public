// Planner side of the computer <-> phone sync: pairing code, "Gửi lên điện thoại", "Lấy lịch từ điện thoại".
import { h, modal, toast, fmtTime, fmtDateTime } from './ui.js';
import {
  deriveKeys, normCode, fmtCode, seal, unseal, publish, poll, parseEnvelope, makeAssembler, Subscription,
} from '../shared/sync-core.js';
import { summary } from './model.js';

const KEY = 'chang.plan.sync';
const WAIT_MS = 25000;

let cfg = {};
try { cfg = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { cfg = {}; }

let hooks = {};
let keys = null;
let sub = null;
let els = {};
const seen = new Set();
const ackWaiters = new Map();
let pullWaiter = null;

const STATE_TEXT = { off: 'chưa ghép', connecting: 'đang kết nối', live: 'đang nghe', retry: 'mất kết nối, thử lại', offline: 'mất mạng' };

export function initSync(bar, h0) {
  hooks = h0;
  els.pair = h('button', { class: 'pill', type: 'button', onclick: askCode, title: 'Mã ghép hiện trên điện thoại (Chặng → Đồng bộ với máy tính)' });
  els.send = h('button', { class: 'btn primary', onclick: sendTrip, title: 'Gửi lịch đang mở lên điện thoại (mã hoá đầu cuối)' }, 'Gửi lên điện thoại');
  els.pull = h('button', { class: 'btn', id: 'sync-pull', onclick: pullTrip, title: 'Hỏi điện thoại lịch nó đang chạy' }, 'Lấy lịch từ điện thoại');
  els.status = h('span', { class: 'sync-status muted', role: 'status', 'aria-live': 'polite' });
  bar.append(els.send, els.pull, els.pair, els.status);
  paint();
  if (cfg.code) connect().catch((e) => setStatus(`Không khởi tạo được đồng bộ: ${e.message}`, 'bad'));
}

function paint() {
  const st = sub ? sub.state : 'off';
  els.pair.textContent = cfg.code ? `Điện thoại ${fmtCode(cfg.code).slice(0, 4)}-… · ${STATE_TEXT[st] || st}` : 'Ghép với điện thoại';
  els.pair.className = `pill ${!cfg.code ? '' : st === 'live' ? 'ok' : 'warn'}`;
}

function setStatus(text, level = '') {
  els.status.textContent = text;
  els.status.title = text;
  els.status.className = `sync-status ${level || 'muted'}`;
}

async function connect() {
  if (sub) sub.stop();
  keys = await deriveKeys(cfg.code);
  sub = new Subscription(keys.topic, { onEnvelope, onState: paint });
  sub.start();
  window.addEventListener('online', () => sub?.nudge());
  paint();
}

async function askCode() {
  for (;;) {
    const field = h('input', {
      value: cfg.code ? fmtCode(cfg.code) : '',
      placeholder: 'XXXX-XXXX-XXXX-XXXX',
      autocomplete: 'off',
      spellcheck: 'false',
      style: { fontSize: '22px', letterSpacing: '3px', textAlign: 'center', fontFamily: 'ui-monospace, Consolas, monospace', minHeight: '48px' },
    });
    field.addEventListener('keydown', (e) => { if (e.key === 'Enter') field.closest('.modal')?.querySelector('.btn.primary')?.click(); });
    const v = await modal('Ghép với điện thoại', h('div', {},
      h('p', { class: 'muted' }, 'Trên điện thoại mở Chặng → Đồng bộ với máy tính, rồi gõ mã 16 ký tự hiện ở đó. Chỉ cần làm một lần; mã được nhớ trong trình duyệt này.'),
      field,
      h('p', { class: 'muted small' }, 'Lịch được mã hoá bằng mã này trước khi rời máy; máy chủ chuyển tin (ntfy.sh) không đọc được.')),
    [{ label: 'Huỷ', value: null }, ...(cfg.code ? [{ label: 'Bỏ ghép', value: '__forget', danger: true }] : []), { label: 'Ghép', value: () => field.value, primary: true }]);
    if (v == null) return !!cfg.code;
    if (v === '__forget') {
      cfg = {};
      localStorage.setItem(KEY, '{}');
      sub?.stop();
      sub = null;
      keys = null;
      paint();
      setStatus('');
      return false;
    }
    const code = normCode(v);
    if (!code) {
      toast('Mã chưa đúng: cần 16 ký tự chữ và số 2–7, ví dụ ABCD-EFGH-JKLM-NPQR');
      continue;
    }
    cfg = { code };
    localStorage.setItem(KEY, JSON.stringify(cfg));
    setStatus('Đang tạo khoá…');
    await connect();
    setStatus('Đã ghép. Điện thoại cần có mạng và đang mở Chặng để nhận.', 'ok');
    return true;
  }
}

async function ensurePaired() {
  if (cfg.code && keys) return true;
  return askCode();
}

function stageText(a, at) {
  const t = fmtTime(at || a.at || Date.now());
  switch (a.stage) {
    case 'received': return [`Điện thoại đã nhận lúc ${t} · chờ bấm "Dùng lịch này" trên điện thoại`, 'ok'];
    case 'accepted': return [`Điện thoại đã dùng lịch này lúc ${t}`, 'ok'];
    case 'rejected': return [`Điện thoại đã bỏ qua lịch này lúc ${t}`, 'warn'];
    case 'invalid': return [`Điện thoại báo lịch lỗi: ${a.error || 'không đọc được'}`, 'bad'];
    default: return [`Điện thoại phản hồi lúc ${t}`, 'ok'];
  }
}

const NO_REPLY = 'Chưa thấy điện thoại phản hồi — điện thoại cần có mạng và mở Chặng';

async function sendTrip() {
  const trip = hooks.getTrip();
  if (!trip) return toast('Chưa có lịch để gửi');
  try {
    hooks.checkTrip(trip);
  } catch (e) {
    return modal('Lịch chưa hợp lệ', h('p', {}, e.message));
  }
  if (!(await ensurePaired())) return;
  els.send.disabled = true;
  try {
    setStatus('Đang mã hoá và gửi…');
    const sum = summary(trip);
    const env = await seal(keys.key, 'trip', 'planner', { trip, sentAt: Date.now(), summary: sum });
    await publish(keys.topic, env.messages);
    setStatus(`Đã gửi lúc ${fmtTime(env.ts)} (${sum.days} ngày, ${sum.stops} điểm dừng) · chờ điện thoại…`);
    let answered = false;
    ackWaiters.set(env.id, (a, at) => {
      answered = true;
      const [text, level] = stageText(a, at);
      setStatus(text, level);
      if (a.stage === 'accepted') toast(text);
    });
    setTimeout(async () => {
      if (answered) return;
      await catchUp(env.ts);
      if (!answered) setStatus(NO_REPLY, 'warn');
    }, WAIT_MS);
  } catch (e) {
    setStatus(e.message, 'bad');
  } finally {
    els.send.disabled = false;
  }
}

async function pullTrip() {
  if (!(await ensurePaired())) return;
  els.pull.disabled = true;
  try {
    const env = await seal(keys.key, 'pull', 'planner', { at: Date.now() });
    await publish(keys.topic, env.messages);
    setStatus(`Đã hỏi điện thoại lúc ${fmtTime(env.ts)} · chờ điện thoại gửi lịch…`);
    let answered = false;
    pullWaiter = { id: env.id, done: () => { answered = true; } };
    setTimeout(async () => {
      if (answered) return;
      await catchUp(env.ts);
      if (!answered) setStatus(NO_REPLY, 'warn');
    }, WAIT_MS);
  } catch (e) {
    setStatus(e.message, 'bad');
  } finally {
    els.pull.disabled = false;
  }
}

// Read what the live connection may have missed since a send.
async function catchUp(sinceTs) {
  if (!keys) return;
  try {
    const assemble = makeAssembler();
    for (const m of await poll(keys.topic, Math.floor(sinceTs / 1000) - 5)) {
      const env = parseEnvelope(m.message);
      const whole = env && assemble(env);
      if (whole) await onEnvelope(whole);
    }
  } catch {
    /* the live connection keeps listening */
  }
}

async function onEnvelope(env) {
  if (env.from === 'planner' || seen.has(env.id)) return;
  let payload;
  try {
    payload = await unseal(keys.key, env);
  } catch {
    return; // not sealed with our code, or altered
  }
  seen.add(env.id);
  if (env.kind === 'ack') {
    const w = ackWaiters.get(payload.ref);
    if (w) w(payload, env.ts);
    return;
  }
  if (env.kind === 'trip') await phoneTrip(payload, env);
}

async function sendAck(ref, stage, extra = {}) {
  try {
    const env = await seal(keys.key, 'ack', 'planner', { ref, stage, at: Date.now(), ...extra });
    await publish(keys.topic, env.messages);
  } catch {
    /* the phone only shows it as a courtesy */
  }
}

async function phoneTrip(p, env) {
  if (pullWaiter && (!p.reply || p.reply === pullWaiter.id)) { pullWaiter.done(); pullWaiter = null; }
  const trip = p && p.trip;
  try {
    hooks.checkTrip(trip);
  } catch (e) {
    setStatus(`Điện thoại gửi lịch lỗi: ${e.message}`, 'bad');
    return;
  }
  const sum = summary(trip);
  const prog = p.progress || {};
  const done = Array.isArray(prog.done) ? prog.done.length : 0;
  const swaps = prog.swaps ? Object.keys(prog.swaps).length : 0;
  setStatus(`Điện thoại gửi lịch lúc ${fmtTime(p.sentAt || env.ts)}`, 'ok');
  const ok = await modal('Lịch từ điện thoại', h('div', {},
    h('p', {}, `${sum.days} ngày · ${sum.stops} điểm dừng · gửi lúc ${fmtDateTime(p.sentAt || env.ts)}`),
    trip.name ? h('p', { class: 'muted' }, trip.name) : null,
    h('p', { class: 'muted small' }, [
      prog.day != null ? `Điện thoại đang ở ngày ${prog.day + 1}` : null,
      `đã qua ${done} điểm dừng`,
      swaps ? `đã đổi ${swaps} trạm sạc trên đường (không nằm trong lịch)` : null,
    ].filter(Boolean).join(' · ')),
    h('p', { class: 'muted small' }, 'Mở lịch này sẽ thay lịch đang sửa; có thể hoàn tác (Ctrl+Z).')),
  [{ label: 'Bỏ qua', value: false }, { label: 'Mở lịch này', value: true, primary: true }]);
  if (!ok) return;
  hooks.loadTrip(trip, 'Lấy lịch từ điện thoại');
  toast(`Đã mở lịch từ điện thoại · ${sum.days} ngày · ${sum.stops} điểm dừng`);
  sendAck(env.id, 'accepted');
}
