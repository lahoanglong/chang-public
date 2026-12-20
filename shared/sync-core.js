// Computer <-> phone trip sync, end-to-end encrypted, relayed by ntfy.
// The relay only sees a topic derived from the pairing code and ciphertext; the code never leaves the devices.
// Keep in step with app-web/js/sync.js (the phone side carries its own copy of this protocol).

export const NTFY = 'https://ntfy.sh';
// ntfy.sh refuses publishes sent by web pages of other sites (HTTP 403, anti-abuse), so they go through the
// relay in relay/worker.js when its URL is set here; subscribing goes straight to ntfy.sh, which still allows it.
// Empty: publish straight to ntfy.sh. Same value as app-web/js/sync.js, app-web/js/media.js and the guest page.
export const RELAY = '';
// Testing only: localStorage 'chang.relay' overrides RELAY in this browser (e.g. a local `wrangler dev`).
const RELAY_KEY = 'chang.relay';
const BLOCKED = 'ntfy.sh không nhận tin gửi thẳng từ trang web (chặn chống lạm dụng). Cần máy chủ chuyển tiếp để gửi.';
const REFUSED = 'Máy chủ chuyển tiếp không nhận trang này (chỉ nhận từ trang Chặng đã đăng ký). Kiểm tra địa chỉ máy chủ chuyển tiếp.';
const CHUNK = 3000; // characters of ciphertext per ntfy message (limit 4096 bytes per message)
const MAX_PARTS = 64;

const enc = new TextEncoder();
const dec = new TextDecoder();
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function publishBase() {
  try {
    return (localStorage.getItem(RELAY_KEY) || RELAY || NTFY).replace(/\/+$/, '');
  } catch {
    return (RELAY || NTFY).replace(/\/+$/, '');
  }
}

// 80 random bits as 16 base32 characters.
export function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let out = '';
  let val = 0;
  let bits = 0;
  for (const b of bytes) {
    val = ((val << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += B32[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

// Accepts the code typed with dashes, spaces, lower case, or with look-alike digits.
export function normCode(text) {
  const c = String(text || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/0/g, 'O').replace(/1/g, 'I').replace(/8/g, 'B');
  return /^[A-Z2-7]{16}$/.test(c) ? c : null;
}

export const fmtCode = (code) => (code ? code.match(/.{1,4}/g).join('-') : '');

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function deriveKeys(code) {
  const topic = `chang-${hex(await crypto.subtle.digest('SHA-256', enc.encode(`topic|${code}`))).slice(0, 24)}`;
  const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('chang-sync-v1'), iterations: 150000, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { topic, key };
}

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function unb64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

const canGzip = () => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

// The clear header fields are bound to the ciphertext, so they cannot be altered in transit.
const aad = (e) => enc.encode(`chang-sync|${e.v}|${e.kind}|${e.from}|${e.ts}|${e.id}|${e.z}`);

const randomId = () => hex(crypto.getRandomValues(new Uint8Array(8)));

// Envelope {v:1, kind, from, ts, id, iv, z, data}: data = base64(AES-GCM(gzip(JSON))), z = 1 when gzipped.
// Envelopes too long for one ntfy message are split into parts carrying p: [index, count].
export async function seal(key, kind, from, payload) {
  let bytes = enc.encode(JSON.stringify(payload));
  let z = 0;
  if (canGzip()) {
    bytes = await pipe(bytes, new CompressionStream('gzip'));
    z = 1;
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const head = { v: 1, kind, from, ts: Date.now(), id: randomId(), iv: b64(iv), z };
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(head) }, key, bytes));
  const data = b64(ct);
  const n = Math.max(1, Math.ceil(data.length / CHUNK));
  if (n > MAX_PARTS) throw new Error('Lộ trình quá lớn để gửi qua đường truyền này');
  const messages = n === 1
    ? [JSON.stringify({ ...head, data })]
    : Array.from({ length: n }, (_, i) => JSON.stringify({ ...head, p: [i, n], data: data.slice(i * CHUNK, (i + 1) * CHUNK) }));
  return { id: head.id, ts: head.ts, messages };
}

export async function unseal(key, env) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(env.iv), additionalData: aad(env) }, key, unb64(env.data));
  let bytes = new Uint8Array(pt);
  if (env.z) {
    if (!canGzip()) throw new Error('Thiết bị này không giải nén được tin');
    bytes = await pipe(bytes, new DecompressionStream('gzip'));
  }
  return JSON.parse(dec.decode(bytes));
}

const KINDS = ['trip', 'pull', 'ack'];
const FROMS = ['planner', 'phone'];

export function parseEnvelope(text) {
  let e;
  try {
    e = JSON.parse(text);
  } catch {
    return null;
  }
  if (!e || e.v !== 1 || !KINDS.includes(e.kind) || !FROMS.includes(e.from)) return null;
  if (typeof e.id !== 'string' || !Number.isFinite(e.ts) || typeof e.iv !== 'string' || typeof e.data !== 'string') return null;
  if (e.p != null) {
    const [i, n] = Array.isArray(e.p) ? e.p : [];
    if (!Number.isInteger(i) || !Number.isInteger(n) || n < 1 || n > MAX_PARTS || i < 0 || i >= n) return null;
  }
  return e;
}

// ntfy keeps messages about 12 hours: a part older than that can no longer be completed or replayed.
const RETENTION_MS = 12 * 3600000;

// Joins split envelopes: assemble(env, time) returns the whole envelope once every part is in, else null.
// time is the ntfy time (unix seconds) of the message that carried the part. Unfinished envelopes are remembered
// with the time of their first part, so the Subscription never moves its resume point past one (assemble.earliest()).
// Expiry uses this device's clock at arrival, never the ntfy time: a wrong clock on either side would otherwise
// discard every part on arrival (or keep dead ones forever).
export function makeAssembler(maxAgeMs = RETENTION_MS) {
  const open = new Map(); // envelope id -> { seenAt, time, parts, got }
  const done = new Map(); // envelope id -> when it finished; a part replayed later must not reopen it
  const prune = () => {
    const now = Date.now();
    for (const [id, x] of open) if (now - x.seenAt > maxAgeMs) open.delete(id);
    for (const [id, at] of done) if (now - at > maxAgeMs) done.delete(id);
  };
  const assemble = (env, time) => {
    if (!env.p) return env;
    prune();
    if (done.has(env.id)) return null;
    const [i, n] = env.p;
    let x = open.get(env.id);
    if (!x || x.parts.length !== n) {
      const t = Number.isFinite(time) ? time : null;
      x = { seenAt: x?.seenAt ?? Date.now(), time: x ? x.time : t, parts: new Array(n).fill(null), got: 0 };
      open.set(env.id, x);
    }
    if (x.parts[i] == null) {
      x.parts[i] = env.data;
      x.got += 1;
    }
    if (x.got < n) return null;
    open.delete(env.id);
    done.set(env.id, Date.now());
    const { p, ...whole } = env;
    return { ...whole, data: x.parts.join('') };
  };
  // Oldest first-part time (unix seconds) among unfinished envelopes: undefined when none, null when one has no time.
  assemble.earliest = () => {
    prune();
    let min;
    for (const x of open.values()) {
      if (x.time == null) return null;
      if (min === undefined || x.time < min) min = x.time;
    }
    return min;
  };
  return assemble;
}

export class SyncError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

export async function publish(topic, messages) {
  for (const body of messages) {
    let r;
    try {
      r = await fetch(`${publishBase()}/${topic}`, { method: 'POST', body });
    } catch {
      // ntfy.sh answers browser publishes with a 403 that carries no CORS header, so it surfaces as a network error
      if (publishBase() === NTFY && navigator.onLine !== false) throw new SyncError(BLOCKED, 403);
      throw new SyncError('Không kết nối được máy chủ chuyển tin (mất mạng?)');
    }
    // The relay answers 403 for an origin outside its list; it reports ntfy.sh's own refusal as 502.
    if (r.status === 403) throw new SyncError(publishBase() === NTFY ? BLOCKED : REFUSED, 403);
    if (r.status === 429) throw new SyncError('Máy chủ chuyển tin báo gửi quá nhiều, thử lại sau ít phút', 429);
    if (!r.ok) throw new SyncError(`Máy chủ chuyển tin báo lỗi ${r.status}`, r.status);
  }
}

// One-shot read of cached messages (ntfy keeps them about 12 hours).
export async function poll(topic, since) {
  const r = await fetch(`${NTFY}/${topic}/json?poll=1&since=${encodeURIComponent(since)}`);
  if (!r.ok) throw new SyncError(`Không đọc được tin (${r.status})`, r.status);
  const text = await r.text();
  return text.split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter((m) => m && m.event === 'message');
}

// Live subscription over Server-Sent Events, reconnecting with backoff and resuming where it left off:
// after the last message seen, or from the first part of the oldest message still missing parts (see advance()).
export class Subscription {
  constructor(topic, { since = null, onEnvelope, onState, onCursor, skip } = {}) {
    this.topic = topic;
    this.since = since;
    this.onEnvelope = onEnvelope || (() => {});
    this.onState = onState || (() => {});
    this.onCursor = onCursor || (() => {});
    // true for an envelope nobody here needs (our own echo, one already handled): its parts are not buffered
    this.skip = skip || (() => false);
    this.assemble = makeAssembler();
    this.es = null;
    this.timer = null;
    this.watch = null;
    this.tries = 0;
    this.beat = 0;
    this.stopped = true;
    this.state = 'off';
  }

  set(state) {
    if (this.state === state) return;
    this.state = state;
    this.onState(state);
  }

  start() {
    this.stopped = false;
    this.connect();
    clearInterval(this.watch);
    this.watch = setInterval(() => {
      if (this.es && this.state === 'live' && Date.now() - this.beat > 120000) this.retry();
    }, 30000);
  }

  connect() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped) return;
    if (this.es) this.es.close();
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.set('offline');
      return;
    }
    this.set('connecting');
    const q = this.since ? `?since=${encodeURIComponent(this.since)}` : '';
    const es = new EventSource(`${NTFY}/${this.topic}/sse${q}`);
    this.es = es;
    const alive = () => {
      this.beat = Date.now();
      this.tries = 0;
      this.set('live');
    };
    es.addEventListener('open', alive);
    es.addEventListener('keepalive', alive);
    es.onmessage = (ev) => {
      alive();
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (!m || m.event !== 'message') return;
      const env = parseEnvelope(m.message);
      const whole = env && !this.skip(env) ? this.assemble(env, m.time) : null;
      if (whole) this.onEnvelope(whole, m);
      this.advance(m);
    };
    es.onerror = () => {
      if (this.es !== es) return;
      this.retry();
    };
  }

  // The resume point only passes messages that are fully dealt with: it stops just before the first part of
  // the oldest unfinished envelope, else it moves to the message just read. After a reconnect or an app restart
  // ntfy replays from there, so the parts already read are delivered again. A time is used while pinned, and one
  // second earlier because ntfy does not document whether a timestamp is inclusive; a replayed extra is deduplicated.
  advance(m) {
    const open = this.assemble.earliest();
    let next = null;
    if (open === undefined) next = m.id || null;
    else if (open !== null) next = String(open - 1);
    if (!next || next === this.since) return;
    this.since = next;
    this.onCursor(next);
  }

  retry() {
    if (this.es) this.es.close();
    this.es = null;
    if (this.stopped) return;
    this.set(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'retry');
    const ms = Math.min(60000, 2000 * 2 ** this.tries);
    this.tries += 1;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), ms);
  }

  // Called when the network comes back or the app returns to the foreground.
  nudge() {
    if (this.stopped) return;
    if (!this.es || this.state !== 'live') {
      this.tries = 0;
      this.connect();
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.watch);
    if (this.es) this.es.close();
    this.es = null;
    this.set('off');
  }
}
