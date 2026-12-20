export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function toast(msg, ms = 3500) {
  const el = h('div', { class: 'toast', role: 'status' }, msg);
  document.body.append(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 250);
  }, ms);
}

// Modal dialog. buttons: [{ label, value, primary, danger }]; resolves with the value of the button pressed (null on Esc / backdrop).
export function modal(title, body, buttons = [{ label: 'Đóng', value: null }]) {
  return new Promise((resolve) => {
    const back = h('div', { class: 'modal-back' });
    const done = (v) => {
      back.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(null); }
    };
    const box = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('h3', {}, title),
      body,
      h('div', { class: 'actions' }, buttons.map((b) => h('button', {
        class: `btn ${b.primary ? 'primary' : b.danger ? 'danger' : 'ghost'}`,
        onclick: () => done(typeof b.value === 'function' ? b.value() : b.value),
      }, b.label))));
    back.append(box);
    back.addEventListener('mousedown', (e) => { if (e.target === back) done(null); });
    document.addEventListener('keydown', onKey, true);
    document.body.append(back);
    const first = box.querySelector('input, textarea, select') || box.querySelector('.btn.primary');
    if (first) setTimeout(() => first.focus(), 30);
  });
}

export const pad2 = (n) => String(n).padStart(2, '0');

export function fmtTime(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function fmtDateTime(ts) {
  const d = new Date(ts);
  return `${fmtTime(ts)} ${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}`;
}

export const fmtDate = (iso) => (iso ? iso.split('-').reverse().join('/') : '');
export const fmtKm = (km) => `${Math.round(km).toLocaleString('vi-VN')} km`;
export const fmtPct = (p) => `${Math.max(0, Math.round(p))}%`;

// Lower-case without Vietnamese diacritics, for searching.
export const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
