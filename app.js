'use strict';
/* Drivelog: personal fuel, cost and trip tracker. All data stays on this device (IndexedDB). */

// ---------- storage ----------
const DB = (() => {
  let dbp;
  function open() {
    if (!dbp) dbp = new Promise((res, rej) => {
      const r = indexedDB.open('drivelog', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(mode, fn) {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('kv', mode);
      const req = fn(t.objectStore('kv'));
      t.oncomplete = () => res(req && req.result);
      t.onerror = () => rej(t.error);
    });
  }
  return {
    get: k => tx('readonly', s => s.get(k)),
    set: (k, v) => tx('readwrite', s => s.put(v, k)),
    del: k => tx('readwrite', s => s.delete(k)),
  };
})();

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const DEFAULT = () => ({
  v: 1,
  vehicles: [{ id: 'v1', name: 'Toyota Vitz', tank: 42 }],
  activeVeh: 'v1',
  fills: [], costs: [], reminders: [], trips: [],
  pms: [{ id: 'cash', name: 'Cash', type: 'cash' }],
  settings: { currency: 'LKR', name: '' },
});
let S = DEFAULT();
let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => DB.set('state', S).catch(e => toast('Save failed: ' + e.message)), 150);
}

// ---------- helpers ----------
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = v => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return isFinite(n) ? n : null; };
const fmt = (n, d = 0) => n == null || !isFinite(n) ? '–' : Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const money = (n, d = 0) => n == null ? '–' : (S.settings.currency + ' ' + fmt(n, d));
const today = () => new Date().toISOString().slice(0, 10);
const dstr = d => { if (!d) return ''; const x = new Date(d); return isNaN(x) ? d : x.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); };
const dtstr = t => new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const dur = ms => { const m = Math.round(ms / 60000); const h = Math.floor(m / 60); return h ? `${h}h ${m % 60}m` : `${m}m`; };
const veh = () => S.vehicles.find(v => v.id === S.activeVeh) || S.vehicles[0];
const fillsV = () => S.fills.filter(f => f.veh === veh().id).sort((a, b) => a.odo - b.odo || a.date.localeCompare(b.date));
const costsV = () => S.costs.filter(c => c.veh === veh().id).sort((a, b) => b.date.localeCompare(a.date));
const tripsV = () => S.trips.filter(t => t.veh === veh().id).sort((a, b) => b.start - a.start);
function toast(msg, ms = 2500) {
  const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg;
  document.body.appendChild(t); setTimeout(() => t.remove(), ms);
}
const COST_CATS = ['Service', 'Repair', 'Tyres', 'Insurance', 'Revenue licence', 'Emission test', 'Parking', 'Highway toll', 'Car wash', 'Accessories', 'Leasing / loan', 'Other'];

// ---------- fuel economy ----------
function econ(fills) {
  // full-tank method: km/L between consecutive full fills, all fuel in between counted
  const out = new Map();
  let lastFull = null, litres = 0, broken = false;
  for (const f of fills) {
    litres += f.litres || 0;
    if (f.missed) broken = true;
    if (f.full) {
      if (lastFull && !broken && litres > 0 && f.odo > lastFull.odo) {
        const dist = f.odo - lastFull.odo;
        out.set(f.id, { kmpl: dist / litres, dist, litres });
      }
      lastFull = f; litres = 0; broken = false;
    }
  }
  return out;
}
function fuelStats() {
  const fs = fillsV(); const e = econ(fs);
  const vals = [...e.values()];
  const totDist = vals.reduce((a, b) => a + b.dist, 0), totL = vals.reduce((a, b) => a + b.litres, 0);
  const spend = fs.reduce((a, f) => a + (f.total || 0), 0);
  const firstOdo = fs.length ? fs[0].odo : null, lastOdo = fs.length ? fs[fs.length - 1].odo : null;
  const spendAfterFirst = fs.slice(1).reduce((a, f) => a + (f.total || 0), 0);
  const costKm = lastOdo > firstOdo ? spendAfterFirst / (lastOdo - firstOdo) : null;
  const kms = vals.map(v => v.kmpl);
  const lastP = [...fs].reverse().find(f => f.litres && f.total);
  return {
    fs, e, avg: totL ? totDist / totL : null, best: kms.length ? Math.max(...kms) : null, worst: kms.length ? Math.min(...kms) : null,
    last: vals.length ? vals[vals.length - 1].kmpl : null, spend, costKm, lastOdo, litres: fs.reduce((a, f) => a + (f.litres || 0), 0),
    lastPrice: lastP ? lastP.total / lastP.litres : null,
  };
}
function currentOdo() {
  const a = fillsV().map(f => f.odo), b = costsV().map(c => c.odo || 0);
  return Math.max(0, ...a, ...b, veh().odo || 0);
}

// ---------- charts (SVG) ----------
function bars(data, { h = 150, color = 'var(--accent)', fmtV = v => fmt(v) } = {}) {
  if (!data.length) return '<div class="empty">No data yet</div>';
  const w = 340, pad = 18, max = Math.max(...data.map(d => d.v), 1), bw = (w - 10) / data.length;
  let s = `<svg class="chart" viewBox="0 0 ${w} ${h + pad}">`;
  data.forEach((d, i) => {
    const bh = (d.v / max) * (h - 18), x = 5 + i * bw;
    s += `<rect x="${x + bw * .15}" y="${h - bh}" width="${bw * .7}" height="${bh}" rx="3" fill="${color}"/>`;
    if (data.length <= 12) s += `<text x="${x + bw / 2}" y="${h - bh - 4}" fill="currentColor" class="axis" font-size="9" text-anchor="middle">${esc(fmtV(d.v))}</text>`;
    s += `<text x="${x + bw / 2}" y="${h + 13}" fill="currentColor" class="axis" font-size="9" text-anchor="middle">${esc(d.l)}</text>`;
  });
  return s + '</svg>';
}
function line(data, { h = 150, color = 'var(--good)', d = 1 } = {}) {
  if (data.length < 2) return '<div class="empty">Needs at least 2 full-tank fill-ups</div>';
  const w = 340, pad = 18, vs = data.map(p => p.v), mn = Math.min(...vs) * .95, mx = Math.max(...vs) * 1.05;
  const X = i => 10 + i * (w - 20) / (data.length - 1), Y = v => 10 + (h - 20) * (1 - (v - mn) / (mx - mn || 1));
  let s = `<svg class="chart" viewBox="0 0 ${w} ${h + pad}"><polyline fill="none" stroke="${color}" stroke-width="2.5" points="${data.map((p, i) => X(i) + ',' + Y(p.v)).join(' ')}"/>`;
  data.forEach((p, i) => { s += `<circle cx="${X(i)}" cy="${Y(p.v)}" r="3" fill="${color}"/>`; });
  s += `<text x="4" y="12" fill="currentColor" class="axis" font-size="9">${fmt(mx, d)}</text><text x="4" y="${h - 2}" fill="currentColor" class="axis" font-size="9">${fmt(mn, d)}</text>`;
  const step = Math.ceil(data.length / 6);
  data.forEach((p, i) => { if (i % step === 0 || i === data.length - 1) s += `<text x="${X(i)}" y="${h + 13}" fill="currentColor" class="axis" font-size="9" text-anchor="${i === 0 ? 'start' : i === data.length - 1 ? 'end' : 'middle'}">${esc(p.l)}</text>`; });
  return s + '</svg>';
}
function monthly(items, valFn, months = 6) {
  const now = new Date(), out = [];
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1), key = d.toISOString().slice(0, 7);
    out.push({ key, l: d.toLocaleDateString('en-GB', { month: 'short' }), v: 0 });
  }
  for (const it of items) { const m = out.find(o => o.key === it.date.slice(0, 7)); if (m) m.v += valFn(it) || 0; }
  return out;
}

// ---------- reminders ----------
function remStatus(r) {
  const odo = currentOdo();
  let dueIn = null, label = [];
  if (r.dueDate) {
    const days = Math.round((new Date(r.dueDate) - new Date(today())) / 864e5);
    label.push(days < 0 ? `${-days} days overdue` : days === 0 ? 'due today' : `in ${days} days`);
    dueIn = days <= 0 ? 'bad' : days <= 14 ? 'warn' : 'good';
  }
  if (r.dueOdo) {
    const km = r.dueOdo - odo;
    label.push(km < 0 ? `${fmt(-km)} km overdue` : `in ${fmt(km)} km`);
    const st = km <= 0 ? 'bad' : km <= 500 ? 'warn' : 'good';
    if (!dueIn || ['good', 'warn', 'bad'].indexOf(st) > ['good', 'warn', 'bad'].indexOf(dueIn)) dueIn = st;
  }
  return { cls: dueIn || 'good', text: label.join(' · ') || 'no due date' };
}
function icsFor(r) {
  const d = (r.dueDate || today()).replace(/-/g, '');
  const body = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Drivelog//EN', 'BEGIN:VEVENT', `UID:${r.id}@drivelog`,
    `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`, `DTSTART;VALUE=DATE:${d}`,
    `SUMMARY:${veh().name}: ${r.title}`.replace(/[,;]/g, ' '), 'BEGIN:VALARM', 'TRIGGER:-P3D', 'ACTION:DISPLAY', 'DESCRIPTION:Reminder', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  download(new Blob([body], { type: 'text/calendar' }), 'reminder.ics');
}

// ---------- trips: records & badges ----------
function tripRecords(trips) {
  if (!trips.length) return null;
  const by = f => trips.reduce((a, b) => f(b) > f(a) ? b : a);
  const totKm = trips.reduce((a, t) => a + t.dist, 0) / 1000, totMs = trips.reduce((a, t) => a + t.dur, 0);
  const movMs = trips.reduce((a, t) => a + (t.moving || 0), 0);
  return {
    top: by(t => t.max || 0), longest: by(t => t.dist), longestT: by(t => t.dur), totKm, totMs, count: trips.length,
    avg: movMs ? totKm / (movMs / 36e5) : null,
  };
}
function badges(trips) {
  const r = tripRecords(trips) || { totKm: 0, totMs: 0, count: 0 };
  const hr = t => new Date(t.start).getHours();
  const weekAgo = Date.now() - 7 * 864e5;
  return [
    ['🚗', 'First drive', 'Record your first trip', r.count >= 1],
    ['🛣️', 'Road tripper', 'One trip over 100 km', trips.some(t => t.dist >= 100000)],
    ['🗺️', 'Long hauler', 'One trip over 250 km', trips.some(t => t.dist >= 250000)],
    ['⏱️', 'Marathon', 'One trip over 3 hours', trips.some(t => t.dur >= 3 * 36e5)],
    ['💯', 'Ton up', '100 km/h top speed', trips.some(t => t.max >= 100)],
    ['🧭', '1,000 km club', '1,000 km recorded', r.totKm >= 1000],
    ['🌍', '5,000 km club', '5,000 km recorded', r.totKm >= 5000],
    ['🕐', '24 hours', '24 hours behind the wheel', r.totMs >= 24 * 36e5],
    ['🦉', 'Night owl', 'Start a trip between midnight and 4 am', trips.some(t => hr(t) < 4)],
    ['🌅', 'Early bird', 'Start a trip between 4 and 6 am', trips.some(t => hr(t) >= 4 && hr(t) < 6)],
    ['🔥', 'Busy week', '7 trips in 7 days', trips.filter(t => t.start > weekAgo).length >= 7],
    ['🏁', 'Half century', '50 trips recorded', r.count >= 50],
  ];
}

const topTxt = t => (t.est ? '~' : '') + fmt(t.max);

// ---------- trip recorder ----------
const R = { on: false, trip: null, watch: null, wake: null, timer: null, lastSave: 0, map: null, poly: null, marker: null, cur: 0 };
const hav = (a, b) => {
  const R6 = 6371000, toR = x => x * Math.PI / 180;
  const dLa = toR(b[0] - a[0]), dLo = toR(b[1] - a[1]);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(toR(a[0])) * Math.cos(toR(b[0])) * Math.sin(dLo / 2) ** 2;
  return 2 * R6 * Math.asin(Math.sqrt(h));
};
async function wakeOn() {
  try { if ('wakeLock' in navigator) { R.wake = await navigator.wakeLock.request('screen'); } } catch (e) { /* not available */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && R.on) { wakeOn(); if (R.trip) R.trip.gaps = (R.trip.gaps || 0) + 1; }
});
function startTrip(resume) {
  if (!('geolocation' in navigator)) return toast('Location is not available');
  if (!resume) R.trip = { id: uid(), veh: veh().id, start: Date.now(), pts: [], dist: 0, max: 0, moving: 0, spd: [] };
  R.on = true; wakeOn();
  R.watch = navigator.geolocation.watchPosition(onPos, err => {
    toast(err.code === 1 ? 'Allow location for Drivelog in Settings > Privacy > Location Services' : 'GPS: ' + err.message, 4000);
  }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  R.timer = setInterval(updateLive, 1000);
  render();
}
function onPos(p) {
  const t = R.trip; if (!t) return;
  const c = p.coords, now = p.timestamp || Date.now();
  if (c.accuracy > 40) return; // too inaccurate
  const pt = [+c.latitude.toFixed(6), +c.longitude.toFixed(6), now];
  const prev = t.pts[t.pts.length - 1];
  let kmh = c.speed != null && c.speed >= 0 ? c.speed * 3.6 : null;
  if (prev) {
    const d = hav(prev, pt), dt = (now - prev[2]) / 1000;
    if (dt <= 0) return;
    const derived = d / dt * 3.6;
    if (derived > 260) return; // GPS jump
    if (kmh == null) kmh = derived;
    if (d < 4 && kmh < 3) { R.cur = 0; return; } // standing still, ignore jitter
    if (dt < 120) { t.dist += d; if (kmh > 5) t.moving += dt * 1000; }
  }
  t.spd.push(kmh || 0); if (t.spd.length > 3) t.spd.shift();
  const smooth = [...t.spd].sort((a, b) => a - b)[Math.floor(t.spd.length / 2)];
  R.cur = kmh || 0;
  if (t.spd.length >= 3 && smooth > t.max) t.max = smooth;
  pt.push(Math.round(kmh || 0));
  t.pts.push(pt);
  if (R.poly) { R.poly.addLatLng([pt[0], pt[1]]); R.marker.setLatLng([pt[0], pt[1]]); R.map.panTo([pt[0], pt[1]], { animate: false }); }
  if (now - R.lastSave > 10000) { R.lastSave = now; DB.set('recTrip', t); }
}
function updateLive() {
  const t = R.trip; if (!t || !$('#lv-spd')) return;
  $('#lv-spd').textContent = fmt(R.cur);
  $('#lv-dist').textContent = fmt(t.dist / 1000, 1);
  $('#lv-time').textContent = dur(Date.now() - t.start);
  $('#lv-max').textContent = fmt(t.max);
  $('#lv-avg').textContent = t.moving ? fmt(t.dist / 1000 / (t.moving / 36e5)) : '–';
  $('#lv-pts').textContent = t.pts.length;
}
async function stopTrip() {
  const t = R.trip; R.on = false;
  if (R.watch != null) navigator.geolocation.clearWatch(R.watch);
  clearInterval(R.timer); R.watch = null;
  try { R.wake && R.wake.release(); } catch (e) { }
  R.map = R.poly = null;
  await DB.del('recTrip');
  R.trip = null;
  if (!t || t.pts.length < 2 || t.dist < 100) { toast('Trip too short, not saved'); render(); return; }
  const end = t.pts[t.pts.length - 1][2];
  const meta = { id: t.id, veh: t.veh, start: t.start, end, dur: end - t.start, dist: t.dist, max: t.max, moving: Math.min(t.moving, end - t.start), n: t.pts.length, name: '' };
  const before = tripRecords(tripsV());
  await DB.set('trip:' + t.id, t.pts);
  S.trips.push(meta); save();
  const msgs = [];
  if (before) { if (meta.max > before.top.max) msgs.push('New top speed!'); if (meta.dist > before.longest.dist) msgs.push('New longest trip!'); }
  toast('Trip saved. ' + msgs.join(' '), 4000);
  render();
  showTrip(meta.id);
}

// ---------- maps ----------
const TILE = () => `https://{s}.basemaps.cartocdn.com/${matchMedia('(prefers-color-scheme: light)').matches ? 'rastertiles/voyager' : 'dark_all'}/{z}/{x}/{y}{r}.png`;
function mkMap(el, opts = {}) {
  const m = L.map(el, { zoomControl: false, attributionControl: true, ...opts });
  L.tileLayer(TILE(), { maxZoom: 19, subdomains: 'abcd', attribution: '© OpenStreetMap © CARTO' }).addTo(m);
  return m;
}
const spdColor = k => k < 30 ? '#3ecf8e' : k < 60 ? '#a3d95b' : k < 80 ? '#f5b041' : k < 100 ? '#ff8c42' : '#ff4d4d';
function drawRoute(m, pts) {
  if (!pts || pts.length < 2) return;
  for (let i = 1; i < pts.length; i++) {
    L.polyline([[pts[i - 1][0], pts[i - 1][1]], [pts[i][0], pts[i][1]]], { color: spdColor(pts[i][3] || 0), weight: 5, opacity: .95 }).addTo(m);
  }
  L.circleMarker([pts[0][0], pts[0][1]], { radius: 6, color: '#fff', fillColor: '#3ecf8e', fillOpacity: 1 }).addTo(m);
  const e = pts[pts.length - 1];
  L.circleMarker([e[0], e[1]], { radius: 6, color: '#fff', fillColor: '#ff6b6b', fillOpacity: 1 }).addTo(m);
  m.fitBounds(L.latLngBounds(pts.map(p => [p[0], p[1]])), { padding: [24, 24] });
}

// ---------- views ----------
let TAB = 'home', SUB = {};
function render() {
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.tab === TAB));
  $('#vehSel').innerHTML = S.vehicles.map(v => `<option value="${esc(v.id)}"${v.id === veh().id ? ' selected' : ''}>${esc(v.name)}</option>`).join('');
  $('#fab').style.display = ['fuel', 'costs', 'home'].includes(TAB) || (TAB === 'more' && SUB.more === 'rem') ? '' : 'none';
  const V = { home: vHome, fuel: vFuel, trips: vTrips, costs: vCosts, more: vMore }[TAB];
  $('#title').textContent = { home: 'Drivelog', fuel: 'Fuel', trips: 'Trips', costs: 'Costs', more: 'More' }[TAB];
  $('#main').innerHTML = V();
  if (TAB === 'trips' && R.on) mountLiveMap();
}
function vHome() {
  const st = fuelStats(), cs = costsV(), rems = S.reminders.filter(r => (r.veh === veh().id || r.veh === '*') && !r.done);
  const due = rems.map(r => ({ r, s: remStatus(r) })).filter(x => x.s.cls !== 'good');
  const yr = new Date().getFullYear() + '';
  const yrFuel = st.fs.filter(f => f.date.startsWith(yr)).reduce((a, f) => a + (f.total || 0), 0);
  const yrCost = cs.filter(c => c.date.startsWith(yr)).reduce((a, c) => a + (c.amount || 0), 0);
  const rec = tripRecords(tripsV());
  const mon = monthly(st.fs, f => f.total).map((m, i) => ({ ...m, v: m.v + monthly(cs, c => c.amount)[i].v }));
  return `
  <button class="btn-w" data-act="showQR" style="margin-bottom:12px;padding:14px;font-size:17px;background:#fff;color:#111">▦ Show fuel QR</button>
  ${R.on ? `<div class="hint"><span class="rec"></span>Recording a trip. <a href="#" data-act="tab" data-v="trips">Open</a></div>` : ''}
  ${due.length ? `<div class="card"><h2>Due soon</h2>${due.map(x => `<div class="row"><div class="main"><div class="t">${esc(x.r.title)}</div><div class="sub">${esc(x.s.text)}</div></div><span class="pill ${x.s.cls}">${x.s.cls === 'bad' ? 'Overdue' : 'Soon'}</span></div>`).join('')}</div>` : ''}
  ${S.pms.some(m => m.type === 'card' && m.avail != null) ? `<div class="card"><h2>Card balances</h2>${S.pms.filter(m => m.type === 'card' && m.avail != null).map(m => `<div class="row" data-act="editPm" data-id="${esc(m.id)}"><div class="main"><div class="t">${esc(m.name)}</div><div class="sub">updated ${dstr(m.availAt)}${m.limit ? ' · limit ' + money(m.limit) : ''}</div></div><div class="amt">${money(m.avail)}</div></div>`).join('')}</div>` : ''}
  <div class="card"><h2>Fuel economy</h2><div class="grid">
    <div class="stat"><div class="v">${fmt(st.avg, 1)}</div><div class="l">avg km/L</div></div>
    <div class="stat"><div class="v">${fmt(st.last, 1)}</div><div class="l">last km/L</div></div>
    <div class="stat"><div class="v">${st.costKm ? fmt(st.costKm, 1) : '–'}</div><div class="l">${esc(S.settings.currency)} per km (fuel)</div></div>
    <div class="stat"><div class="v">${fmt(st.lastOdo)}</div><div class="l">odometer km</div></div>
  </div></div>
  <div class="card"><h2>${yr} spending</h2><div class="grid">
    <div class="stat"><div class="v">${fmt(yrFuel)}</div><div class="l">fuel, ${esc(S.settings.currency)}</div></div>
    <div class="stat"><div class="v">${fmt(yrCost)}</div><div class="l">other costs, ${esc(S.settings.currency)}</div></div>
  </div><div style="margin-top:12px">${bars(mon, { fmtV: v => v >= 1000 ? fmt(v / 1000) + 'k' : fmt(v) })}</div></div>
  ${rec ? `<div class="card"><h2>Driving records</h2><div class="grid">
    <div class="stat"><div class="v">${topTxt(rec.top)}</div><div class="l">top speed km/h</div></div>
    <div class="stat"><div class="v">${fmt(rec.longest.dist / 1000, 1)}</div><div class="l">longest trip km</div></div>
  </div></div>` : ''}
  ${!st.fs.length ? `<div class="card"><div class="empty">Tap + to log your first fill-up, or import your Fuelio backup from More.</div></div>` : ''}`;
}
function vFuel() {
  const st = fuelStats();
  const list = [...st.fs].reverse();
  const eco = st.fs.filter(f => st.e.has(f.id)).slice(-20).map(f => ({ l: f.date.slice(5).replace('-', '/'), v: st.e.get(f.id).kmpl }));
  const price = st.fs.filter(f => f.litres && f.total).slice(-20).map(f => ({ l: f.date.slice(5).replace('-', '/'), v: f.total / f.litres }));
  return `
  <button class="btn-w" data-act="showQR" style="margin-bottom:12px;padding:14px;font-size:17px;background:#fff;color:#111">▦ Show fuel QR</button>
  <div class="card"><div class="grid3">
    <div class="stat"><div class="v">${fmt(st.avg, 1)}</div><div class="l">avg km/L</div></div>
    <div class="stat"><div class="v">${fmt(st.best, 1)}</div><div class="l">best</div></div>
    <div class="stat"><div class="v">${fmt(st.worst, 1)}</div><div class="l">worst</div></div>
    <div class="stat"><div class="v">${fmt(st.litres)}</div><div class="l">litres total</div></div>
    <div class="stat"><div class="v">${st.spend >= 1e5 ? fmt(st.spend / 1000) + 'k' : fmt(st.spend)}</div><div class="l">spent</div></div>
    <div class="stat"><div class="v">${fmt(st.lastPrice)}</div><div class="l">last price/L</div></div>
  </div></div>
  <div class="card"><h2>km/L trend</h2>${line(eco)}</div>
  ${payCard()}
  <div class="card"><h2>Price per litre</h2>${line(price, { color: 'var(--warn)', d: 0 })}</div>
  <div class="card"><h2>Fill-ups</h2>${list.length ? list.map(f => {
    const e = st.e.get(f.id);
    return `<div class="row" data-act="editFill" data-id="${esc(f.id)}"><div class="main"><div class="t">${dstr(f.date)}</div><div class="sub">${fmt(f.odo)} km · ${fmt(f.litres, 2)} L${f.full ? '' : ' · partial'}${f.missed ? ' · missed before' : ''}${f.station ? ' · ' + esc(f.station) : ''}${f.pays ? ' · ' + esc(f.pays.map(p => pmById(p.pm)?.name.split(' ').slice(0, 2).join(' ') || '').join(' + ')) : ''}</div></div><div class="amt">${money(f.total)}<small>${e ? fmt(e.kmpl, 1) + ' km/L' : '&nbsp;'}</small></div></div>`;
  }).join('') : '<div class="empty">No fill-ups yet</div>'}</div>`;
}
function vCosts() {
  const cs = costsV();
  const byCat = {}; cs.forEach(c => byCat[c.cat] = (byCat[c.cat] || 0) + (c.amount || 0));
  const cats = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
  const tot = cats.reduce((a, b) => a + b[1], 0);
  return `
  <div class="card"><h2>By category</h2>${cats.length ? cats.map(([k, v]) => `<div class="row"><div class="main"><div class="t">${esc(k)}</div><div style="height:6px;background:var(--card2);border-radius:3px;margin-top:6px"><div style="height:6px;border-radius:3px;background:var(--accent);width:${(v / tot * 100).toFixed(1)}%"></div></div></div><div class="amt">${money(v)}</div></div>`).join('') : '<div class="empty">No costs yet. Tap + to add a service, repair, insurance or anything else.</div>'}</div>
  <div class="card"><h2>Monthly (last 12)</h2>${bars(monthly(cs, c => c.amount, 12), { color: 'var(--warn)', fmtV: v => v >= 1000 ? fmt(v / 1000) + 'k' : fmt(v) })}</div>
  ${cs.length ? `<div class="card"><h2>All costs</h2>${cs.map(c => `<div class="row" data-act="editCost" data-id="${esc(c.id)}"><div class="main"><div class="t">${esc(c.title || c.cat)}</div><div class="sub">${dstr(c.date)} · ${esc(c.cat)}${c.odo ? ' · ' + fmt(c.odo) + ' km' : ''}</div></div><div class="amt">${money(c.amount)}</div></div>`).join('')}</div>` : ''}`;
}
function vTrips() {
  if (R.on) {
    return `<div class="card"><div class="speedo"><span id="lv-spd">0</span> <small>km/h</small></div>
      <div class="live">
        <div class="stat"><div class="v" id="lv-dist">0</div><div class="l">km</div></div>
        <div class="stat"><div class="v" id="lv-time">0m</div><div class="l">time</div></div>
        <div class="stat"><div class="v" id="lv-max">0</div><div class="l">top km/h</div></div>
      </div>
      <div class="map bigmap" id="livemap"></div>
      <p class="small muted">Avg moving <span id="lv-avg">–</span> km/h · <span id="lv-pts">0</span> GPS points. Keep Drivelog open on screen; recording pauses if you switch apps or lock the phone.</p>
      <button class="btn-d btn-w" data-act="stopTrip">Stop and save trip</button></div>`;
  }
  const ts = tripsV(), rec = tripRecords(ts), seg = SUB.trips || 'list';
  let body = '';
  if (seg === 'list') {
    body = ts.length ? `<div class="card">${ts.map(t => `<div class="row" data-act="showTrip" data-id="${esc(t.id)}"><div class="main"><div class="t">${esc(t.name || dtstr(t.start))}</div><div class="sub">${t.name ? dtstr(t.start) + ' · ' : ''}${dur(t.dur)} · top ${topTxt(t)} km/h${t.src === 'gmaps' ? ' · <span class="pill">Google Maps</span>' : ''}</div></div><div class="amt">${fmt(t.dist / 1000, 1)} km</div></div>`).join('')}</div>`
      : '<div class="card"><div class="empty">No trips yet. Mount your phone, plug it in, and tap Start trip.</div></div>';
  } else if (seg === 'records') {
    body = rec ? `<div class="card"><h2>Personal bests</h2>
      <div class="row" data-act="showTrip" data-id="${esc(rec.top.id)}"><div class="main"><div class="t">Top speed</div><div class="sub">${dtstr(rec.top.start)}</div></div><div class="amt">${topTxt(rec.top)} km/h</div></div>
      <div class="row" data-act="showTrip" data-id="${esc(rec.longest.id)}"><div class="main"><div class="t">Longest distance</div><div class="sub">${dtstr(rec.longest.start)}</div></div><div class="amt">${fmt(rec.longest.dist / 1000, 1)} km</div></div>
      <div class="row" data-act="showTrip" data-id="${esc(rec.longestT.id)}"><div class="main"><div class="t">Longest drive</div><div class="sub">${dtstr(rec.longestT.start)}</div></div><div class="amt">${dur(rec.longestT.dur)}</div></div></div>
      <div class="card"><h2>All time</h2><div class="grid">
        <div class="stat"><div class="v">${fmt(rec.totKm)}</div><div class="l">km driven</div></div>
        <div class="stat"><div class="v">${fmt(rec.totMs / 36e5, 1)}</div><div class="l">hours driving</div></div>
        <div class="stat"><div class="v">${rec.count}</div><div class="l">trips</div></div>
        <div class="stat"><div class="v">${fmt(rec.avg)}</div><div class="l">avg moving km/h</div></div>
      </div></div>
      <div class="card"><h2>Weekly km</h2>${bars(weekly(ts))}</div>` : '<div class="card"><div class="empty">Records appear after your first trip.</div></div>';
  } else {
    body = `<div class="card"><h2>Badges</h2><div class="grid">${badges(ts).map(([ic, t, d, on]) => `<div class="badge${on ? '' : ' off'}"><div class="ic">${ic}</div><div><div class="t" style="font-weight:600">${esc(t)}</div><div class="small muted">${esc(d)}</div></div></div>`).join('')}</div></div>`;
  }
  return `<button class="btn-g btn-w" data-act="startTrip" style="margin-bottom:12px;padding:15px;font-size:17px">● Start trip</button>
    <div class="seg">${[['list', 'Trips'], ['records', 'Records'], ['badges', 'Badges']].map(([k, l]) => `<button data-act="sub" data-k="trips" data-v="${k}" class="${seg === k ? 'on' : ''}">${l}</button>`).join('')}</div>${body}`;
}
function payCard() {
  const yr = new Date().getFullYear() + '', rep = payReport(yr);
  if (!rep.some(r => r.name !== 'Not recorded')) return '';
  const cards = S.pms.filter(m => m.type === 'card' && m.cap);
  const cbm = cashbackMap(), cyc = cards.map(m => {
    const k = cycleKey(m, today()); let sum = 0;
    for (const f of S.fills) if (f.pays && f.pays.some(p => p.pm === m.id) && cycleKey(m, f.date) === k) sum += cbm.get(f.id + '|' + m.id) || 0;
    return `<div class="small muted" style="margin-top:6px">${esc(m.name)} cashback this statement: ${money(sum)} of ${money(m.cap)} cap</div>`;
  }).join('');
  return `<div class="card"><h2>Paid with, ${yr}</h2>${rep.map(r => `<div class="row"><div class="main"><div class="t">${esc(r.name)}</div><div class="sub">${r.cb ? 'cashback ' + money(r.cb) : ''}${r.cb && r.sur ? ' · ' : ''}${r.sur ? 'surcharge ' + money(r.sur) : ''}${r.cb || r.sur ? ' · net ' + money(r.net) : ''}</div></div><div class="amt">${money(r.spent)}</div></div>`).join('')}${cyc}</div>`;
}
function weekly(ts) {
  const out = [], now = new Date(); now.setHours(0, 0, 0, 0);
  const monday = new Date(now); monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
  for (let i = 7; i >= 0; i--) { const s = new Date(monday); s.setDate(monday.getDate() - 7 * i); out.push({ s: +s, e: +s + 7 * 864e5, l: s.getDate() + '/' + (s.getMonth() + 1), v: 0 }); }
  ts.forEach(t => { const w = out.find(o => t.start >= o.s && t.start < o.e); if (w) w.v += t.dist / 1000; });
  return out;
}
function mountLiveMap() {
  const el = $('#livemap'); if (!el || !window.L) return;
  R.map = mkMap(el); const pts = R.trip.pts.map(p => [p[0], p[1]]);
  R.poly = L.polyline(pts, { color: '#3ea6ff', weight: 5 }).addTo(R.map);
  const last = pts[pts.length - 1] || [6.9271, 79.8612];
  R.marker = L.circleMarker(last, { radius: 8, color: '#fff', fillColor: '#3ea6ff', fillOpacity: 1 }).addTo(R.map);
  R.map.setView(last, 16);
  updateLive();
}
function vMore() {
  const seg = SUB.more || 'rem';
  let body = '';
  if (seg === 'rem') {
    const rs = S.reminders.filter(r => r.veh === veh().id || r.veh === '*').sort((a, b) => (a.done - b.done));
    body = `<div class="card"><h2>Reminders</h2>${rs.length ? rs.map(r => { const s = remStatus(r); return `<div class="row" data-act="editRem" data-id="${esc(r.id)}"><div class="main"><div class="t" style="${r.done ? 'text-decoration:line-through;color:var(--muted)' : ''}">${esc(r.title)}</div><div class="sub">${r.dueDate ? dstr(r.dueDate) : ''}${r.dueDate && r.dueOdo ? ' or ' : ''}${r.dueOdo ? fmt(r.dueOdo) + ' km' : ''}${r.everyMonths || r.everyKm ? ' · repeats' : ''}</div></div>${r.done ? '<span class="pill">Done</span>' : `<span class="pill ${s.cls}">${esc(s.text)}</span>`}</div>`; }).join('') : '<div class="empty">No reminders. Tap + for oil change, revenue licence, insurance renewal…</div>'}</div>`;
  } else if (seg === 'pay') {
    body = `<div class="card"><h2>Payment methods</h2>${S.pms.map(m => `<div class="row" data-act="editPm" data-id="${esc(m.id)}"><div class="main"><div class="t">${esc(m.name)}</div><div class="sub">${m.type === 'card' ? `${m.cb ? fmt(m.cb, 1) + '% cashback' + (m.brands ? ' at ' + esc(m.brands) : '') : 'no cashback'}${m.sur ? ' · ' + fmt(m.sur, 1) + '% surcharge' : ''}` : 'Cash'}</div></div>${m.type === 'card' && m.avail != null ? `<div class="amt">${money(m.avail)}<small>${m.availAt ? 'set ' + dstr(m.availAt) : ''}</small></div>` : ''}</div>`).join('')}
      <div class="btns" style="margin-top:10px"><button style="flex:1" data-act="editPm">Add card</button><button data-act="presetIoc">Add DFCC IOC card</button></div></div>
      <p class="small muted" style="padding:0 4px">Available balances go down when you pay a fill-up or cost by card. Update them from your banking app when the monthly reminder comes up.</p>`;
  } else if (seg === 'veh') {
    body = `<div class="card"><h2>Vehicles</h2>${S.vehicles.map(v => `<div class="row" data-act="editVeh" data-id="${esc(v.id)}"><div class="main"><div class="t">${esc(v.name)}</div><div class="sub">${v.plate ? esc(v.plate) + ' · ' : ''}tank ${fmt(v.tank)} L</div></div>${v.id === veh().id ? '<span class="pill good">Active</span>' : ''}</div>`).join('')}
      <button class="btn-w" data-act="editVeh" style="margin-top:10px">Add vehicle</button></div>
      <div class="card"><h2>Settings</h2><label>Currency</label><input id="setCur" value="${esc(S.settings.currency)}"><button class="btn-w" data-act="saveSettings" style="margin-top:10px">Save</button></div>`;
  } else {
    body = `<div class="card"><h2>Backup</h2><p class="small muted">Everything is stored only on this iPhone. Export a backup to Files or iCloud Drive now and then.</p>
      <div class="btns"><button class="btn-p" data-act="exportJson">Export backup</button><button data-act="importJson">Restore backup</button></div></div>
      <div class="card"><h2>Import from Fuelio</h2><p class="small muted">In Fuelio: Settings › Backup › Export to CSV, save the file to Files, then pick it here. Fill-ups and costs go into the active vehicle.</p>
      <button class="btn-w" data-act="importFuelio">Import Fuelio CSV</button></div>
      <div class="card"><h2>Import drives from Google Maps</h2><p class="small muted">Google Maps Timeline records your drives in the background. In Google Maps: tap your profile picture › Settings › Personal content › Export Timeline data, save it to Files, then pick it here. Only car drives are imported; ones already imported are skipped.</p>
      <label>Only drives since</label><input type="date" id="tlSince" value="${esc(S.settings.tlSince || '')}">
      <button class="btn-w" data-act="importTimeline" style="margin-top:10px">Import Google Maps Timeline</button></div>
      <div class="card"><h2>Export CSV</h2><div class="btns"><button data-act="exportCsv" data-v="fills">Fill-ups CSV</button><button data-act="exportCsv" data-v="costs">Costs CSV</button><button data-act="exportCsv" data-v="trips">Trips CSV</button></div></div>
      <div class="card"><h2>About</h2><p class="small muted">Drivelog ${VERSION}. Maps © OpenStreetMap contributors, © CARTO. ${navigator.standalone ? 'Running from the Home Screen.' : 'Tip: in Safari tap Share › Add to Home Screen.'}</p>
      <div class="btns"><button data-act="checkUpdate">Check for update</button><button class="btn-d" data-act="wipe">Erase all data</button></div></div>`;
  }
  return `<div class="seg">${[['rem', 'Reminders'], ['pay', 'Cards'], ['veh', 'Vehicles'], ['data', 'Data']].map(([k, l]) => `<button data-act="sub" data-k="more" data-v="${k}" class="${seg === k ? 'on' : ''}">${l}</button>`).join('')}</div>${body}`;
}

// ---------- sheets (forms) ----------
const dlg = $('#dlg');
// number fields: thousand separators for money, fixed decimals for litres and price
function fmtNum(v, kind) {
  if (v == null || v === '' || !isFinite(v)) return '';
  const d = kind === 'money' ? (Math.round(v * 100) % 100 ? 2 : 0) : +kind;
  return Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtFields(root) { root.querySelectorAll('[data-fmt]').forEach(el => { if (el !== document.activeElement) el.value = fmtNum(num(el.value), el.dataset.fmt); }); }
document.addEventListener('focusout', e => { const el = e.target; if (el.dataset && el.dataset.fmt) el.value = fmtNum(num(el.value), el.dataset.fmt); });
document.addEventListener('focusin', e => { const el = e.target; if (el.dataset && el.dataset.fmt === 'money' && el.value) { el.value = el.value.replace(/,/g, ''); } });
function sheet(title, html) {
  $('#sheet').innerHTML = `<h3><span>${esc(title)}</span><button class="x" data-act="close">✕</button></h3>${html}`;
  setTimeout(() => fmtFields($('#sheet')));
  if (!dlg.open) dlg.showModal();
}
function closeSheet() { if (dlg.open) dlg.close(); }
dlg.addEventListener('click', e => { if (e.target === dlg) closeSheet(); });
const val = id => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
const chk = id => !!document.getElementById(id)?.checked;

function editFill(id) {
  const f = S.fills.find(x => x.id === id) || { date: today(), odo: '', litres: '', total: '', full: true, missed: false, station: '', note: '' };
  const st = fuelStats();
  sheet(id ? 'Edit fill-up' : 'Add fill-up', `${id ? '' : '<button class="btn-w" data-act="showQR" style="background:#fff;color:#111;margin:4px 0 2px">▦ Show fuel QR</button>'}
    <div class="two"><div><label>Date</label><input type="date" id="fDate" value="${esc(f.date)}"></div>
    <div><label>Odometer (km)</label><input inputmode="numeric" id="fOdo" value="${esc(f.odo)}" placeholder="${st.lastOdo ? 'last ' + st.lastOdo : ''}"></div></div>
    <div class="two"><div><label>Litres</label><input inputmode="decimal" data-fmt="2" id="fL" value="${esc(f.litres)}"></div>
    <div><label>Price per litre</label><input inputmode="decimal" data-fmt="2" id="fP" value="${f.litres && f.total ? (f.total / f.litres).toFixed(2) : st.lastPrice ? st.lastPrice.toFixed(0) : ''}"></div></div>
    <label>Total paid (${esc(S.settings.currency)})</label><input inputmode="decimal" data-fmt="money" id="fT" value="${esc(f.total)}">
    <div class="small muted" style="margin-top:4px">Fill any two of litres, price and total; the third is worked out.</div>
    <label class="chk"><input type="checkbox" id="fFull" ${f.full ? 'checked' : ''}> Full tank</label>
    <label class="chk"><input type="checkbox" id="fMiss" ${f.missed ? 'checked' : ''}> I missed logging the previous fill-up</label>
    <label>Station</label><div style="display:flex;gap:8px"><input id="fSt" value="${esc(f.station)}" placeholder="e.g. Ceypetco Nugegoda"><button data-act="locStation" style="flex:none" aria-label="Use my location">📍</button></div>
    <input type="hidden" id="fLat" value="${esc(f.lat ?? '')}"><input type="hidden" id="fLon" value="${esc(f.lon ?? '')}">
    <div id="stChips" class="chips"></div>
    <label>Paid with</label><div id="pays"></div>
    <div class="btns" style="margin-top:6px"><button data-act="addPay" style="flex:1">＋ Split with another method</button></div>
    <div id="payInfo" class="small" style="margin-top:6px"></div>
    <label>Note</label><input id="fN" value="${esc(f.note)}">
    <div class="btns" style="margin-top:16px"><button class="btn-p" style="flex:1" data-act="saveFill" data-id="${esc(id || '')}">Save</button>${id ? `<button class="btn-d" data-act="delFill" data-id="${esc(id)}">Delete</button>` : ''}</div>`);
  if (!id) findStations(true);
  PAY = f.pays ? f.pays.map(x => ({ ...x })) : id ? [] : [{ pm: S.settings.lastPm || defaultPm(), amount: num(f.total) || 0 }];
  if (!PAY.length) PAY = [{ pm: '', amount: num(f.total) || 0 }];
  PAY_OLD = f.pays || null;
  renderPays();
  const L_ = $('#fL'), P = $('#fP'), T = $('#fT');
  T.addEventListener('input', () => syncPay()); L_.addEventListener('input', () => setTimeout(syncPay)); P.addEventListener('input', () => setTimeout(syncPay));
  const calc = src => () => {
    const l = num(L_.value), p = num(P.value), t = num(T.value);
    if (src !== 'T' && l && p) T.value = fmtNum(Math.round(l * p * 100) / 100, 'money');
    else if (src === 'T' && t && p) L_.value = fmtNum(t / p, '2');
  };
  L_.addEventListener('input', calc('L')); P.addEventListener('input', calc('P')); T.addEventListener('input', calc('T'));
}
// ---------- nearby fuel stations ----------
async function overpassStations(lat, lon, radius = 400) {
  const q = `[out:json][timeout:8];(node["amenity"="fuel"](around:${radius},${lat},${lon});way["amenity"="fuel"](around:${radius},${lat},${lon}););out center tags;`;
  for (const host of ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']) {
    try {
      const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 9000);
      const r = await fetch(host, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal });
      clearTimeout(tm); if (!r.ok) continue;
      const d = await r.json();
      return (d.elements || []).map(e => {
        const t = e.tags || {}, la = e.lat ?? e.center?.lat, lo = e.lon ?? e.center?.lon;
        const brand = t.brand || t.operator || '', nm = t.name || t['name:en'] || '';
        const name = nm && brand && !nm.toLowerCase().includes(brand.toLowerCase().split(' ')[0]) ? `${brand} ${nm}` : (nm || brand || 'Fuel station');
        return { name, lat: la, lon: lo, d: hav([lat, lon], [la, lo]), src: 'osm' };
      });
    } catch (e) { /* try next */ }
  }
  return null;
}
async function findStations(auto) {
  const box = $('#stChips'); if (!box) return;
  if (!('geolocation' in navigator)) return;
  box.innerHTML = '<span class="small muted">Finding your location…</span>';
  const pos = await new Promise(res => navigator.geolocation.getCurrentPosition(res, () => res(null), { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 }));
  if (!$('#stChips')) return;
  if (!pos) { box.innerHTML = auto ? '' : '<span class="small muted">Location not available. Allow it in Settings › Privacy › Location Services.</span>'; return; }
  const lat = +pos.coords.latitude.toFixed(6), lon = +pos.coords.longitude.toFixed(6);
  $('#fLat').value = lat; $('#fLon').value = lon;
  // your own past fill-ups nearby
  const mine = new Map();
  for (const f of S.fills) if (f.lat && f.station) { const d = hav([lat, lon], [f.lat, f.lon]); if (d < 300 && (!mine.has(f.station) || mine.get(f.station).d > d)) mine.set(f.station, { name: f.station, d, src: 'mine' }); }
  box.innerHTML = '<span class="small muted">Looking up nearby stations…</span>';
  const osm = await overpassStations(lat, lon) || [];
  if (!$('#stChips')) return;
  const list = [...mine.values(), ...osm.filter(o => ![...mine.keys()].some(k => k.toLowerCase() === o.name.toLowerCase()))].sort((a, b) => (a.src === 'mine' ? a.d - 80 : a.d) - (b.src === 'mine' ? b.d - 80 : b.d)).slice(0, 6);
  if (!list.length) { box.innerHTML = '<span class="small muted">Location saved. No fuel station found within 400 m; type the name.</span>'; return; }
  box.innerHTML = list.map((x, i) => `<button class="chip" data-act="pickStation" data-name="${esc(x.name)}">${x.src === 'mine' ? '★ ' : ''}${esc(x.name)} <small>${fmt(x.d)} m</small></button>`).join('');
  const fst = $('#fSt'); if (fst && !fst.value && list[0].d < 250) { fst.value = list[0].name; box.firstElementChild.classList.add('on'); }
}

// ---------- payment methods ----------
let PAY = [], PAY_OLD = null;
const pmById = id => S.pms.find(m => m.id === id);
// next method for a split: a card not yet used with the most available, else cash
function nextPm() { const used = PAY.map(p => p.pm); const c = S.pms.filter(m => !used.includes(m.id) && m.type === 'card').sort((a, b) => (b.avail ?? -1) - (a.avail ?? -1))[0]; return c ? c.id : (used.includes('cash') ? '' : 'cash'); }
function defaultPm() { const c = S.pms.find(m => m.type === 'card' && m.fuel); return c ? c.id : 'cash'; }
function pmOptions(sel) { return `<option value="">Not recorded</option>` + S.pms.map(m => `<option value="${esc(m.id)}"${m.id === sel ? ' selected' : ''}>${esc(m.name)}${m.type === 'card' && m.avail != null ? ' (' + fmt(m.avail) + ')' : ''}</option>`).join(''); }
function syncPay() {
  const t = num(val('fT')) || 0;
  if (PAY.length === 1) { PAY[0].amount = Math.round(t * 100) / 100; const a = document.querySelector('[data-payamt="0"]'); if (a) a.value = fmtNum(PAY[0].amount, 'money'); }
  else if (PAY.length > 1) { const rest = t - PAY.slice(0, -1).reduce((a, p) => a + (p.amount || 0), 0); PAY[PAY.length - 1].amount = Math.max(0, Math.round(rest * 100) / 100); const a = document.querySelector(`[data-payamt="${PAY.length - 1}"]`); if (a) a.value = fmtNum(PAY[PAY.length - 1].amount, 'money'); }
  payInfo();
}
function renderPays() {
  const box = $('#pays'); if (!box) return;
  box.innerHTML = PAY.map((p, i) => `<div style="display:flex;gap:6px;margin-top:${i ? 6 : 0}px"><select data-paypm="${i}" style="flex:1.4">${pmOptions(p.pm)}</select><input inputmode="decimal" data-fmt="money" data-payamt="${i}" value="${p.amount || ''}" style="flex:1" placeholder="Amount">${PAY.length > 1 ? `<button class="x" data-act="rmPay" data-i="${i}">✕</button>` : ''}</div>`).join('');
  fmtFields(box);
  box.querySelectorAll('[data-paypm]').forEach(el => el.addEventListener('change', () => { PAY[+el.dataset.paypm].pm = el.value; payInfo(); }));
  box.querySelectorAll('[data-payamt]').forEach(el => el.addEventListener('input', () => { PAY[+el.dataset.payamt].amount = num(el.value) || 0; if (+el.dataset.payamt < PAY.length - 1) syncPay(); else payInfo(); }));
  payInfo();
}
// balance a card would have before this entry (adds back what this entry already took when editing)
function availBefore(pmId) {
  const m = pmById(pmId); if (!m || m.avail == null) return null;
  const back = (PAY_OLD || []).filter(p => p.pm === pmId).reduce((a, p) => a + (p.charged || p.amount || 0), 0);
  return m.avail + back;
}
function payInfo() {
  const el = $('#payInfo'); if (!el) return;
  const lines = [], used = {};
  PAY.forEach((p, i) => {
    const m = pmById(p.pm); if (!m || m.type !== 'card') return;
    const charge = (p.amount || 0) * (1 + (m.sur || 0) / 100);
    used[m.id] = (used[m.id] || 0) + charge;
    const av = availBefore(m.id);
    if (av == null) { lines.push(`<span class="muted">${esc(m.name)}: balance not set</span>`); return; }
    const left = av - used[m.id];
    if (left < 0) lines.push(`<span style="color:var(--bad)">⚠ ${esc(m.name)} has only ${money(av)} available, ${money(-left)} short.</span> <a href="#" data-act="splitRest" data-i="${i}">Pay ${money(Math.floor(av / (1 + (m.sur || 0) / 100)))} on it and split the rest</a>`);
    else lines.push(`<span class="muted">${esc(m.name)}: ${money(av)} available, ${money(left)} after this${m.sur ? ` (incl. ${fmt(m.sur, 1)}% surcharge)` : ''}</span>`);
  });
  const t = num(val('fT')) || 0, sum = PAY.reduce((a, p) => a + (p.amount || 0), 0);
  if (PAY.length > 1 && Math.abs(sum - t) > 1) lines.push(`<span style="color:var(--warn)">Payments add up to ${money(sum)}, total is ${money(t)}</span>`);
  el.innerHTML = lines.join('<br>');
}
function applyPays(pays, sign) {
  for (const p of pays || []) { const m = pmById(p.pm); if (m && m.type === 'card' && m.avail != null) m.avail = Math.round((m.avail - sign * (p.charged || 0)) * 100) / 100; }
}
function finalPays(station) {
  return PAY.filter(p => p.pm && p.amount > 0).map(p => { const m = pmById(p.pm) || {}; return { pm: p.pm, amount: p.amount, charged: Math.round(p.amount * (1 + (m.sur || 0) / 100) * 100) / 100 }; });
}
// statement cycle that a date falls in, for cashback caps
function cycleKey(m, date) {
  const d = new Date(date), sd = m.stmtDay || 1;
  const k = d.getDate() > sd ? new Date(d.getFullYear(), d.getMonth(), 1) : new Date(d.getFullYear(), d.getMonth() - 1, 1);
  return k.toISOString().slice(0, 7);
}
const brandOk = (m, station) => !m.brands || !station || m.brands.split(/[,/]/).some(b => b.trim() && station.toLowerCase().includes(b.trim().toLowerCase()));
// cashback earned per (fill/cost, method), with the per-statement cap applied in date order
function cashbackMap() {
  const out = new Map(), used = {};
  const items = [...S.fills.map(f => ({ ...f, kind: 'fill' })), ...S.costs.map(c => ({ ...c, kind: 'cost' }))].filter(x => x.pays).sort((a, b) => a.date.localeCompare(b.date));
  for (const it of items) for (const p of it.pays) {
    const m = pmById(p.pm); if (!m || !m.cb) continue;
    if (it.kind === 'fill' && !brandOk(m, it.station)) continue;
    if (it.kind === 'cost' && !m.cbOther) continue;
    const rate = it.kind === 'fill' ? m.cb : m.cbOther, ck = m.id + '|' + cycleKey(m, it.date);
    let cb = p.amount * rate / 100; if (m.cap && it.kind === 'fill') { cb = Math.min(cb, Math.max(0, m.cap - (used[ck] || 0))); used[ck] = (used[ck] || 0) + cb; }
    out.set(it.id + '|' + m.id, cb);
  }
  return out;
}
function payReport(year) {
  const cbm = cashbackMap(), rows = {};
  const add = (it, kind) => { for (const p of it.pays || [{ pm: '', amount: kind === 'fill' ? it.total || 0 : it.amount || 0, charged: 0 }]) {
    const k = p.pm || ''; const r = rows[k] = rows[k] || { spent: 0, cb: 0, sur: 0 };
    r.spent += p.amount || 0; r.cb += cbm.get(it.id + '|' + p.pm) || 0; r.sur += Math.max(0, (p.charged || p.amount || 0) - (p.amount || 0));
  } };
  S.fills.filter(f => f.veh === veh().id && f.date.startsWith(year)).forEach(f => add(f, 'fill'));
  S.costs.filter(c => c.veh === veh().id && c.date.startsWith(year)).forEach(c => add(c, 'cost'));
  return Object.entries(rows).map(([k, r]) => ({ name: k ? (pmById(k)?.name || 'Deleted method') : 'Not recorded', ...r, net: r.cb - r.sur })).sort((a, b) => b.spent - a.spent);
}
function editPm(id, preset) {
  const m = S.pms.find(x => x.id === id) || preset || { name: '', type: 'card', remind: true };
  const card = m.type !== 'cash';
  sheet(id ? m.name : 'Add card', `
    <label>Name</label><input id="pmN" value="${esc(m.name)}" placeholder="e.g. DFCC Lanka IOC Mastercard">
    ${card ? `<div class="two"><div><label>Credit limit</label><input inputmode="decimal" data-fmt="money" id="pmL" value="${esc(m.limit ?? '')}"></div>
    <div><label>Available now</label><input inputmode="decimal" data-fmt="money" id="pmA" value="${esc(m.avail ?? '')}"></div></div>
    <div class="small muted" style="margin-top:4px">${m.availAt ? 'Last updated ' + dstr(m.availAt) + '. ' : ''}Copy "available balance" from your banking app.</div>
    <div class="two"><div><label>Statement date (day)</label><input inputmode="numeric" id="pmD" value="${esc(m.stmtDay ?? '')}" placeholder="e.g. 25"></div>
    <div><label>Fuel surcharge %</label><input inputmode="decimal" id="pmS" value="${esc(m.sur ?? '')}" placeholder="e.g. 1"></div></div>
    <div class="two"><div><label>Fuel cashback %</label><input inputmode="decimal" id="pmC" value="${esc(m.cb ?? '')}"></div>
    <div><label>Cap per statement</label><input inputmode="decimal" data-fmt="money" id="pmCap" value="${esc(m.cap ?? '')}" placeholder="no cap"></div></div>
    <div class="two"><div><label>Only at stations named</label><input id="pmB" value="${esc(m.brands || '')}" placeholder="e.g. IOC (blank = all)"></div>
    <div><label>Other spend cashback %</label><input inputmode="decimal" id="pmO" value="${esc(m.cbOther ?? '')}"></div></div>
    <label class="chk"><input type="checkbox" id="pmF" ${m.fuel ? 'checked' : ''}> My usual fuel card (picked first for fill-ups)</label>
    <label class="chk"><input type="checkbox" id="pmR" ${m.remind !== false ? 'checked' : ''}> Remind me monthly to update the balance</label>` : '<p class="small muted">Cash has no balance to track.</p>'}
    <div class="btns" style="margin-top:16px"><button class="btn-p" style="flex:1" data-act="savePm" data-id="${esc(id || '')}">Save</button>${id && id !== 'cash' ? `<button class="btn-d" data-act="delPm" data-id="${esc(id)}">Delete</button>` : ''}</div>`);
}
function nextStmt(day) {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  let n = new Date(d.getFullYear(), d.getMonth(), day || d.getDate()); if (n <= d) n = new Date(d.getFullYear(), d.getMonth() + 1, day || d.getDate());
  return n.toISOString().slice(0, 10);
}
function savePm(id) {
  const name = val('pmN'); if (!name) return toast('Give it a name');
  let m = S.pms.find(x => x.id === id);
  if (!m) { m = { id: uid(), type: 'card' }; S.pms.push(m); }
  m.name = name;
  if (m.type === 'card') {
    const av = num(val('pmA'));
    if (av !== m.avail) { m.avail = av; m.availAt = today(); }
    Object.assign(m, { limit: num(val('pmL')), stmtDay: num(val('pmD')), sur: num(val('pmS')), cb: num(val('pmC')), cap: num(val('pmCap')), brands: val('pmB'), cbOther: num(val('pmO')), fuel: chk('pmF'), remind: chk('pmR') });
    if (m.fuel) S.pms.forEach(x => { if (x !== m) x.fuel = false; });
    const r = S.reminders.find(x => x.pm === m.id && !x.done);
    if (m.remind) {
      const title = `Update ${m.name} balance`;
      if (!r) S.reminders.push({ id: uid(), veh: '*', pm: m.id, title, dueDate: nextStmt(m.stmtDay ? m.stmtDay + 1 : null), everyMonths: 1, done: false });
      else {
        r.title = title;
        // balance updated near or after the due date: tick this month off and schedule the next one
        if (m.availAt === today() && new Date(r.dueDate) - new Date(today()) <= 5 * 864e5) {
          r.done = true; const d = new Date(r.dueDate);
          do d.setMonth(d.getMonth() + 1); while (d.toISOString().slice(0, 10) <= today());
          S.reminders.push({ ...r, id: uid(), done: false, dueDate: d.toISOString().slice(0, 10) });
        }
      }
    } else if (r) S.reminders = S.reminders.filter(x => x !== r);
  }
  save(); closeSheet(); render();
}

function saveFill(id) {
  let litres = num(val('fL')), total = num(val('fT')); const price = num(val('fP')), odo = num(val('fOdo'));
  if (!litres && total && price) litres = total / price;
  if (!total && litres && price) total = litres * price;
  if (!odo || !litres) return toast('Odometer and litres are needed');
  const rec = { date: val('fDate') || today(), odo, litres: +litres.toFixed(2), total: total ? Math.round(total * 100) / 100 : null, full: chk('fFull'), missed: chk('fMiss'), station: val('fSt'), note: val('fN'), lat: num(val('fLat')), lon: num(val('fLon')) };
  if (rec.lat == null) { delete rec.lat; delete rec.lon; }
  const pays = finalPays();
  if (pays.length) { rec.pays = pays; S.settings.lastPm = pays[0].pm; }
  if (id) { const f = S.fills.find(x => x.id === id); applyPays(f.pays, -1); if (!pays.length) delete f.pays; Object.assign(f, rec); }
  else S.fills.push({ id: uid(), veh: veh().id, ...rec });
  applyPays(pays, 1);
  save(); closeSheet(); render();
  const e = econ(fillsV()); const me = id || S.fills[S.fills.length - 1].id;
  if (e.get(me)) toast(`${fmt(e.get(me).kmpl, 1)} km/L since last full tank`);
}
function editCost(id) {
  const c = S.costs.find(x => x.id === id) || { date: today(), cat: 'Service', title: '', amount: '', odo: '', note: '' };
  sheet(id ? 'Edit cost' : 'Add cost', `
    <label>Category</label><select id="cCat">${COST_CATS.map(k => `<option${k === c.cat ? ' selected' : ''}>${esc(k)}</option>`).join('')}${COST_CATS.includes(c.cat) ? '' : `<option selected>${esc(c.cat)}</option>`}</select>
    <label>Title</label><input id="cTitle" value="${esc(c.title)}" placeholder="e.g. Oil + filter change">
    <div class="two"><div><label>Amount (${esc(S.settings.currency)})</label><input inputmode="decimal" data-fmt="money" id="cAmt" value="${esc(c.amount)}"></div>
    <div><label>Date</label><input type="date" id="cDate" value="${esc(c.date)}"></div></div>
    <label>Odometer (km, optional)</label><input inputmode="numeric" id="cOdo" value="${esc(c.odo || '')}">
    <label>Paid with</label><select id="cPm">${pmOptions(c.pays ? c.pays[0].pm : id ? '' : (S.settings.lastCostPm || 'cash'))}</select>
    <label>Note</label><input id="cNote" value="${esc(c.note)}">
    ${id ? '' : `<label class="chk"><input type="checkbox" id="cRem"> Also remind me next time</label>
    <div id="cRemBox" style="display:none" class="two"><div><label>In months</label><input inputmode="numeric" id="cRm" placeholder="e.g. 6"></div><div><label>Or in km</label><input inputmode="numeric" id="cRk" placeholder="e.g. 5000"></div></div>`}
    <div class="btns" style="margin-top:16px"><button class="btn-p" style="flex:1" data-act="saveCost" data-id="${esc(id || '')}">Save</button>${id ? `<button class="btn-d" data-act="delCost" data-id="${esc(id)}">Delete</button>` : ''}</div>`);
  const cr = $('#cRem'); if (cr) cr.addEventListener('change', () => { $('#cRemBox').style.display = cr.checked ? '' : 'none'; });
}
function saveCost(id) {
  const amount = num(val('cAmt')); if (amount == null) return toast('Enter an amount');
  const rec = { date: val('cDate') || today(), cat: val('cCat'), title: val('cTitle'), amount, odo: num(val('cOdo')), note: val('cNote') };
  const pm = val('cPm'); if (pm) { rec.pays = [{ pm, amount, charged: amount }]; S.settings.lastCostPm = pm; }
  if (id) { const c = S.costs.find(x => x.id === id); applyPays(c.pays, -1); if (!pm) delete c.pays; Object.assign(c, rec); }
  else S.costs.push({ id: uid(), veh: veh().id, ...rec });
  applyPays(rec.pays, 1);
  if (!id && chk('cRem')) {
    const m = num(val('cRm')), k = num(val('cRk'));
    if (m || k) {
      const d = new Date(rec.date); if (m) d.setMonth(d.getMonth() + m);
      S.reminders.push({ id: uid(), veh: veh().id, title: rec.title || rec.cat, dueDate: m ? d.toISOString().slice(0, 10) : '', dueOdo: k ? (rec.odo || currentOdo()) + k : null, everyMonths: m || null, everyKm: k || null, done: false });
    }
  }
  save(); closeSheet(); render();
}
function editRem(id) {
  const r = S.reminders.find(x => x.id === id) || { title: '', dueDate: '', dueOdo: '', everyMonths: '', everyKm: '', note: '' };
  sheet(id ? 'Reminder' : 'Add reminder', `
    <label>What</label><input id="rT" value="${esc(r.title)}" placeholder="e.g. Engine oil change">
    <div class="two"><div><label>Due date</label><input type="date" id="rD" value="${esc(r.dueDate)}"></div><div><label>Or at odometer km</label><input inputmode="numeric" id="rO" value="${esc(r.dueOdo || '')}" placeholder="now ${fmt(currentOdo())}"></div></div>
    <div class="two"><div><label>Repeat every months</label><input inputmode="numeric" id="rM" value="${esc(r.everyMonths || '')}"></div><div><label>Repeat every km</label><input inputmode="numeric" id="rK" value="${esc(r.everyKm || '')}"></div></div>
    <div class="btns" style="margin-top:16px"><button class="btn-p" style="flex:1" data-act="saveRem" data-id="${esc(id || '')}">Save</button>
    ${id && !r.done ? `<button class="btn-g" data-act="doneRem" data-id="${esc(id)}">Done</button>` : ''}</div>
    ${id ? `<div class="btns" style="margin-top:8px">${r.dueDate ? `<button data-act="icsRem" data-id="${esc(id)}">Add to Calendar</button>` : ''}<button class="btn-d" data-act="delRem" data-id="${esc(id)}">Delete</button></div>` : ''}
    <p class="small muted">Web apps can't send reliable alerts, so "Add to Calendar" puts date reminders in your iPhone Calendar with a 3-day alert. Due items also show on Home.</p>`);
}
function saveRem(id) {
  const t = val('rT'); if (!t) return toast('Give it a name');
  const rec = { title: t, dueDate: val('rD'), dueOdo: num(val('rO')), everyMonths: num(val('rM')), everyKm: num(val('rK')) };
  if (id) Object.assign(S.reminders.find(x => x.id === id), rec); else S.reminders.push({ id: uid(), veh: veh().id, done: false, ...rec });
  save(); closeSheet(); render();
}
function doneRem(id) {
  const r = S.reminders.find(x => x.id === id);
  if (r.pm && pmById(r.pm)) { closeSheet(); editPm(r.pm); toast('Enter the new available balance and save'); return; }
  r.done = true;
  if (r.everyMonths || r.everyKm) {
    const d = new Date(); if (r.everyMonths) d.setMonth(d.getMonth() + r.everyMonths);
    S.reminders.push({ ...r, id: uid(), done: false, dueDate: r.everyMonths ? d.toISOString().slice(0, 10) : '', dueOdo: r.everyKm ? currentOdo() + r.everyKm : null });
    toast('Next one scheduled');
  }
  save(); closeSheet(); render();
}
function editVeh(id) {
  const v = S.vehicles.find(x => x.id === id) || { name: '', plate: '', tank: '' };
  sheet(id ? 'Vehicle' : 'Add vehicle', `
    <label>Name</label><input id="vN" value="${esc(v.name)}"><label>Number plate</label><input id="vP" value="${esc(v.plate || '')}">
    <label>Tank size (L)</label><input inputmode="decimal" id="vT" value="${esc(v.tank || '')}">
    <label>QR codes and documents</label>
    ${id ? `<div class="atts">${(v.atts || []).map(a => `<div class="att"><img data-att="${esc(a.id)}" alt=""><input value="${esc(a.label)}" data-attlabel="${esc(a.id)}" placeholder="Label"><button class="x" data-act="delAtt" data-id="${esc(a.id)}" data-veh="${esc(id)}">✕</button></div>`).join('')}</div>
    <button class="btn-w" data-act="addAtt" data-id="${esc(id)}" style="margin-top:8px">＋ Add images (Fuel Pass QR, licence…)</button>
    <p class="small muted">Shown full screen with "Show QR". Swipe between them at the pump. The first one shows first.</p>` : '<p class="small muted">Save the vehicle first, then add QR codes here.</p>'}
    <div class="btns" style="margin-top:16px"><button class="btn-p" style="flex:1" data-act="saveVeh" data-id="${esc(id || '')}">Save</button>
    ${id && S.vehicles.length > 1 ? `<button class="btn-d" data-act="delVeh" data-id="${esc(id)}">Delete</button>` : ''}</div>`);
  loadThumbs($('#sheet'));
  $('#sheet').querySelectorAll('[data-attlabel]').forEach(inp => inp.addEventListener('change', () => {
    const a = (v.atts || []).find(x => x.id === inp.dataset.attlabel); if (a) { a.label = inp.value.trim(); save(); }
  }));
}
// ---------- attachments (QR codes etc.) ----------
async function loadThumbs(root) {
  for (const img of root.querySelectorAll('img[data-att]')) { const d = await DB.get('att:' + img.dataset.att); if (d) img.src = d; }
}
function pickImages() {
  return new Promise(res => {
    const i = document.createElement('input'); i.type = 'file'; i.accept = 'image/*'; i.multiple = true;
    i.style.cssText = 'position:absolute;left:-9999px;opacity:0'; document.body.appendChild(i);
    i.addEventListener('change', () => { const fs = [...i.files]; i.remove(); res(fs); }); i.click();
  });
}
function shrinkImage(file, max = 1600) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file), im = new Image();
    im.onload = () => {
      const sc = Math.min(1, max / Math.max(im.width, im.height)), c = document.createElement('canvas');
      c.width = Math.round(im.width * sc); c.height = Math.round(im.height * sc);
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(im, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url); res(c.toDataURL('image/jpeg', 0.92));
    };
    im.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Could not read ' + file.name)); };
    im.src = url;
  });
}
async function addAtt(vid) {
  const v = S.vehicles.find(x => x.id === vid); const files = await pickImages(); if (!files.length) return;
  v.atts = v.atts || [];
  for (const f of files) {
    try {
      const d = await shrinkImage(f), id = uid();
      await DB.set('att:' + id, d);
      v.atts.push({ id, label: v.atts.length ? 'Image ' + (v.atts.length + 1) : 'Fuel Pass QR' });
    } catch (e) { toast(e.message, 3000); }
  }
  save(); editVeh(vid); toast(`Added ${files.length} image${files.length > 1 ? 's' : ''}`);
}
async function showQR() {
  const v = veh(), atts = v.atts || [];
  if (!atts.length) { toast('Add your Fuel Pass QR in More › Vehicles first', 3500); return; }
  const ov = document.createElement('div'); ov.className = 'qrv';
  ov.innerHTML = `<div class="qrtop"><span>${esc(v.name)}${v.plate ? ' · ' + esc(v.plate) : ''}</span><button class="x" data-qrclose>✕</button></div>
    <div class="qrs">${atts.map(a => `<div class="qrslide"><img data-att="${esc(a.id)}" alt=""><div class="qrlab">${esc(a.label)}</div></div>`).join('')}</div>
    ${atts.length > 1 ? `<div class="qrdots">${atts.map((a, i) => `<i class="${i ? '' : 'on'}"></i>`).join('')}</div>` : ''}`;
  (dlg.open ? dlg : document.body).appendChild(ov); loadThumbs(ov);
  const sc = ov.querySelector('.qrs');
  sc.addEventListener('scroll', () => { const i = Math.round(sc.scrollLeft / sc.clientWidth); ov.querySelectorAll('.qrdots i').forEach((d, k) => d.classList.toggle('on', k === i)); });
  ov.querySelector('[data-qrclose]').addEventListener('click', () => ov.remove());
}
async function showTrip(id) {
  const t = S.trips.find(x => x.id === id); if (!t) return;
  sheet('Trip', `<input id="tName" value="${esc(t.name)}" placeholder="Name this trip, e.g. Colombo to Kandy">
    <div class="map" id="tmap" style="margin-top:10px"></div>
    <div class="small muted" style="margin:6px 0">Route colour: <span style="color:#3ecf8e">&lt;30</span> · <span style="color:#a3d95b">30–60</span> · <span style="color:#f5b041">60–80</span> · <span style="color:#ff8c42">80–100</span> · <span style="color:#ff4d4d">100+</span> km/h</div>
    <div class="grid3">
      <div class="stat"><div class="v">${fmt(t.dist / 1000, 1)}</div><div class="l">km</div></div>
      <div class="stat"><div class="v">${dur(t.dur)}</div><div class="l">total time</div></div>
      <div class="stat"><div class="v">${topTxt(t)}</div><div class="l">top km/h${t.est ? ' (est.)' : ''}</div></div>
      <div class="stat"><div class="v">${t.moving ? fmt(t.dist / 1000 / (t.moving / 36e5)) : '–'}</div><div class="l">avg moving</div></div>
      <div class="stat"><div class="v">${dur(t.moving || 0)}</div><div class="l">moving</div></div>
      <div class="stat"><div class="v">${dur(Math.max(0, t.dur - (t.moving || 0)))}</div><div class="l">stopped</div></div>
    </div>
    <p class="small muted">${dtstr(t.start)} to ${dtstr(t.end)}${t.src === 'gmaps' ? '. From Google Maps Timeline: the route is approximate and speeds are estimates between Timeline points.' : ''}</p>
    <div class="btns"><button class="btn-p" style="flex:1" data-act="saveTripName" data-id="${esc(id)}">Save name</button><button data-act="gpxTrip" data-id="${esc(id)}">GPX</button><button class="btn-d" data-act="delTrip" data-id="${esc(id)}">Delete</button></div>`);
  const pts = await DB.get('trip:' + id);
  if (window.L) { const m = mkMap($('#tmap')); setTimeout(() => { m.invalidateSize(); drawRoute(m, pts); }, 60); }
}

// ---------- import / export ----------
function download(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file], title: name }).catch(() => { });
    return;
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
function pickFile(accept) {
  // iOS Safari can drop the change event of a file input that isn't in the page, so attach it first
  return new Promise(res => {
    const i = document.createElement('input'); i.type = 'file'; i.accept = accept;
    i.style.cssText = 'position:absolute;left:-9999px;opacity:0';
    document.body.appendChild(i);
    i.addEventListener('change', () => { const f = i.files[0]; i.remove(); if (f) toast('Reading ' + f.name + '…', 1500); res(f); });
    i.click();
  });
}
async function exportJson() {
  const trips = {};
  for (const t of S.trips) trips[t.id] = await DB.get('trip:' + t.id);
  const atts = {};
  for (const v of S.vehicles) for (const a of v.atts || []) atts[a.id] = await DB.get('att:' + a.id);
  download(new Blob([JSON.stringify({ app: 'drivelog', exported: new Date().toISOString(), state: S, trips, atts })], { type: 'application/json' }), `drivelog-backup-${today()}.json`);
}
async function importJson() {
  const f = await pickFile('.json,application/json,text/plain,*/*'); if (!f) return;
  try {
    const d = JSON.parse(await f.text());
    if (d.app !== 'drivelog' || !d.state) throw new Error('Not a Drivelog backup');
    if (!confirm('Replace everything on this phone with this backup?')) return;
    S = { ...DEFAULT(), ...d.state };
    for (const [k, v] of Object.entries(d.trips || {})) if (v) await DB.set('trip:' + k, v);
    for (const [k, v] of Object.entries(d.atts || {})) if (v) await DB.set('att:' + k, v);
    await DB.set('state', S); render(); toast('Backup restored');
  } catch (e) { toast('Restore failed: ' + e.message, 4000); }
}
function parseCSV(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}
function fuelioSections(text) {
  const rows = parseCSV(text.replace(/^\uFEFF/, '')), secs = {}; let cur = null;
  for (const r of rows) {
    if (r[0] && r[0].startsWith('##')) { cur = r[0].replace(/#/g, '').trim().toLowerCase(); secs[cur] = { head: null, rows: [] }; continue; }
    if (!cur || !r.some(x => x)) continue;
    if (!secs[cur].head) secs[cur].head = r.map(h => h.toLowerCase()); else secs[cur].rows.push(r);
  }
  return secs;
}
const col = (head, ...names) => {
  const clean = h => h.replace(/\s*\(.*\)\s*$/, '').trim();
  for (const n of names) { const i = head.findIndex(h => clean(h) === n); if (i >= 0) return i; }
  return head.findIndex(h => names.some(n => h.startsWith(n)));
};
const fdate = s => { s = (s || '').trim().slice(0, 10); if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s; const m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})/); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : today(); };
async function importFuelio() {
  const f = await pickFile('.csv,text/csv,text/plain'); if (!f) return;
  try {
    const secs = fuelioSections(await f.text());
    const log = secs.log, costs = secs.costs, cats = secs.costcategories;
    if (!log && !costs) throw new Error('No "## Log" section found. Is this a Fuelio CSV?');
    const v = veh().id; let nf = 0, nc = 0;
    const seen = new Set(S.fills.filter(x => x.veh === v).map(x => x.date + '|' + x.odo));
    let fixed = 0, nr = 0, upd = 0;
    S.costs = S.costs.filter(c => c.amount);
    const vs = secs.vehicle;
    if (vs && vs.rows[0]) {
      const vh = vs.head, r0 = vs.rows[0], cur = veh();
      const g = n => { const i = col(vh, n); return i >= 0 ? (r0[i] || '').trim() : ''; };
      if (!cur.plate && g('plate')) cur.plate = g('plate');
      const tank = num(g('tank1capacity')); if (tank) cur.tank = tank;
      if (cur.name === 'Toyota Vitz' && g('make')) cur.name = [g('make'), g('model'), g('year')].filter(Boolean).join(' ');
    }
    if (log) {
      const h = log.head, iD = col(h, 'data', 'date'), iO = col(h, 'odo'), iF = col(h, 'fuel'), iFull = col(h, 'full'), iP = col(h, 'price'), iC = col(h, 'city'), iN = col(h, 'notes'), iM = col(h, 'missed'), iVP = col(h, 'volumeprice'), iLa = col(h, 'latitude'), iLo = col(h, 'longitude');
      for (const r of log.rows) {
        const odo = num(r[iO]), litres = num(r[iF]); if (!odo || !litres) continue;
        const date = fdate(r[iD]);
        let total = num(r[iP]); const vp = iVP >= 0 ? num(r[iVP]) : null;
        if (!total && vp) total = vp * litres;
        // Fuelio sometimes stores the price per litre in the total column (e.g. 398 for 30 L): fix it
        if (total && total / litres < 50 && total >= 50) { total = total * litres; fixed++; }
        if (total) total = Math.round(total * 100) / 100;
        // Fuelio Full: 1 = full tank, 0 or 2 = partial
        const rec = { date, odo, litres: Math.round(litres * 1000) / 1000, total, full: (r[iFull] || '').trim() === '1', missed: iM >= 0 && r[iM] === '1', station: iC >= 0 ? r[iC] : '', note: iN >= 0 ? r[iN] : '' };
        const la = iLa >= 0 ? num(r[iLa]) : null, lo = iLo >= 0 ? num(r[iLo]) : null;
        if (la && lo) { rec.lat = la; rec.lon = lo; }
        const old = seen.has(date + '|' + odo) && S.fills.find(x => x.veh === v && x.date === date && x.odo === odo);
        if (old) { Object.assign(old, rec); upd++; } else { S.fills.push({ id: uid(), veh: v, ...rec }); nf++; }
      }
    }
    if (costs) {
      const catMap = {};
      if (cats) { const ci = col(cats.head, 'costtypeid'), cn = col(cats.head, 'name'); cats.rows.forEach(r => catMap[r[ci]] = (r[cn] || '').replace(/\uFEFF/g, '').trim()); }
      const h = costs.head, iT = col(h, 'costtitle', 'title'), iD = col(h, 'date'), iO = col(h, 'odo'), iCT = col(h, 'costtypeid'), iN = col(h, 'notes'), iA = col(h, 'cost'), iTpl = col(h, 'istemplate'), iInc = col(h, 'isincome'),
        iRO = col(h, 'remindodo'), iRD = col(h, 'reminddate'), iRpO = col(h, 'repeatodo'), iRpM = col(h, 'repeatmonths');
      const haveCost = new Set(S.costs.filter(x => x.veh === v).map(x => x.date + '|' + x.title + '|' + x.amount));
      const haveRem = new Set(S.reminders.filter(x => x.veh === v).map(x => x.title));
      for (const r of costs.rows) {
        if (iTpl >= 0 && r[iTpl] === '1') continue;
        const title = (r[iT] || '').trim(), cat = catMap[r[iCT]] || 'Other';
        const amount = num(r[iA]);
        const rOdo = iRO >= 0 ? num(r[iRO]) : null, rDate = iRD >= 0 ? fdate(r[iRD]) : '';
        const hasDate = rDate && rDate > '2015-01-01';
        if ((rOdo && rOdo > 0) || hasDate) {
          const t = !title ? cat : title.length < 10 && !title.toLowerCase().includes(cat.toLowerCase()) ? `${cat} ${title.toLowerCase()}` : title;
          if (!haveRem.has(t)) {
            S.reminders.push({ id: uid(), veh: v, title: t, dueDate: hasDate ? rDate : '', dueOdo: rOdo > 0 ? rOdo : null, everyKm: num(r[iRpO]) || null, everyMonths: num(r[iRpM]) || null, done: false });
            haveRem.add(t); nr++;
          }
        }
        if (!amount) continue;
        const date = fdate(r[iD]); if (haveCost.has(date + '|' + title + '|' + amount)) continue;
        S.costs.push({ id: uid(), veh: v, date, odo: num(r[iO]) || null, cat, title, amount: iInc >= 0 && r[iInc] === '1' ? -amount : amount, note: iN >= 0 ? r[iN] : '' }); nc++;
      }
    }
    save(); render(); toast(`Imported ${nf} fill-ups, ${nc} costs and ${nr} reminders` + (upd ? `, updated ${upd} fill-ups` : '') + (fixed ? `. Fixed ${fixed} fill-up where Fuelio had the litre price as the total.` : ''), 6000);
  } catch (e) { toast('Import failed: ' + e.message, 5000); }
}

// ---------- Google Maps Timeline import ----------
function tlPoint(v) {
  if (!v) return null;
  if (typeof v === 'object') v = v.latLng || v.point || v.placeLocation?.latLng || '';
  const m = String(v).replace(/^geo:/, '').match(/(-?\d+(?:\.\d+)?)°?\s*,\s*(-?\d+(?:\.\d+)?)/);
  return m ? [+(+m[1]).toFixed(6), +(+m[2]).toFixed(6)] : null;
}
function tlTime(t) { const x = Date.parse(t); return isFinite(x) ? x : null; }
const TL_CAR = /passenger.?vehicle|driving|in.?car|motor|taxi|in.?vehicle/i;
function parseTimeline(d) {
  let segs = Array.isArray(d) ? d : d.semanticSegments || d.timelineObjects || [];
  const path = [], drives = [];
  for (const s of segs) {
    const st = tlTime(s.startTime || s.activitySegment?.duration?.startTimestamp);
    if (s.timelinePath && st != null) {
      for (const p of s.timelinePath) {
        const ll = tlPoint(p.point || p); if (!ll) continue;
        const t = p.time ? tlTime(p.time) : st + (+(p.durationMinutesOffsetFromStartTime || 0)) * 60000;
        if (t != null) path.push([ll[0], ll[1], t]);
      }
    }
    const a = s.activity || s.activitySegment;
    if (!a) continue;
    const type = a.topCandidate?.type || a.activityType || '';
    if (!TL_CAR.test(type)) continue;
    const start = tlTime(s.startTime || a.duration?.startTimestamp), end = tlTime(s.endTime || a.duration?.endTimestamp);
    if (start == null || end == null || end <= start) continue;
    const sp = tlPoint(a.start || a.startLocation && { latLng: `${a.startLocation.latitudeE7 / 1e7}, ${a.startLocation.longitudeE7 / 1e7}` });
    const ep = tlPoint(a.end || a.endLocation && { latLng: `${a.endLocation.latitudeE7 / 1e7}, ${a.endLocation.longitudeE7 / 1e7}` });
    const wp = (a.waypointPath?.waypoints || []).map(w => [w.latE7 / 1e7, w.lngE7 / 1e7]);
    drives.push({ start, end, dist: num(a.distanceMeters ?? a.distance ?? a.waypointPath?.distanceMeters) || 0, sp, ep, wp });
  }
  path.sort((a, b) => a[2] - b[2]);
  return { drives, path };
}
async function importTimeline() {
  const f = await pickFile('.json,application/json,text/plain,*/*'); if (!f) return;
  try {
    const { drives, path } = parseTimeline(JSON.parse(await f.text()));
    if (!drives.length) throw new Error('No car drives found. Is this a Google Maps Timeline export?');
    const since = val('tlSince'); S.settings.tlSince = since;
    const sinceT = since ? Date.parse(since) : 0;
    const have = new Set(S.trips.map(t => Math.round(t.start / 60000)));
    let n = 0, skipped = 0;
    for (const d of drives) {
      if (d.start < sinceT) { skipped++; continue; }
      if (have.has(Math.round(d.start / 60000))) { skipped++; continue; }
      // route: start, timeline points during the drive, end
      let pts = path.filter(p => p[2] >= d.start && p[2] <= d.end).map(p => [p[0], p[1], p[2]]);
      if (!pts.length && d.wp.length) pts = d.wp.map((w, i) => [w[0], w[1], d.start + (d.end - d.start) * i / Math.max(1, d.wp.length - 1)]);
      if (d.sp) pts.unshift([d.sp[0], d.sp[1], d.start]);
      if (d.ep) pts.push([d.ep[0], d.ep[1], d.end]);
      // Timeline times are often rounded to whole minutes, so measure speed over windows of 3+ minutes
      let geo = 0, max = 0; const cum = [0];
      for (let i = 1; i < pts.length; i++) { geo += hav(pts[i - 1], pts[i]); cum.push(geo); }
      for (let i = 1; i < pts.length; i++) {
        let j = i - 1; while (j > 0 && pts[i][2] - pts[j][2] < 180000) j--;
        const dt = (pts[i][2] - pts[j][2]) / 1000, k = dt >= 60 ? (cum[i] - cum[j]) / dt * 3.6 : 0;
        pts[i].push(Math.round(Math.min(k, 160)));
        if (dt >= 150 && k < 160 && k > max) max = k;
      }
      if (pts[0]) pts[0].push(pts[1] ? pts[1][3] : 0);
      const dist = d.dist || geo * 1.1; // road distance is longer than the straight-line path
      if (dist < 1000) { skipped++; continue; }
      const avg = dist / 1000 / ((d.end - d.start) / 36e5);
      const id = uid();
      await DB.set('trip:' + id, pts);
      S.trips.push({ id, veh: veh().id, start: d.start, end: d.end, dur: d.end - d.start, dist, max: Math.max(max, avg), moving: d.end - d.start, n: pts.length, name: '', src: 'gmaps', est: true });
      have.add(Math.round(d.start / 60000)); n++;
    }
    save(); render(); toast(`Imported ${n} drives from Google Maps` + (skipped ? ` (${skipped} skipped: already imported, too short or too old)` : ''), 5000);
  } catch (e) { toast('Import failed: ' + e.message, 5000); }
}
function csvOut(rows) { return rows.map(r => r.map(x => { x = x == null ? '' : String(x); return /[",\n]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x; }).join(',')).join('\n'); }
function exportCsv(kind) {
  let rows;
  if (kind === 'fills') { const e = econ(fillsV()); rows = [['date', 'odometer_km', 'litres', 'total', 'price_per_litre', 'full', 'km_per_litre', 'station', 'paid_with', 'note'], ...fillsV().map(f => [f.date, f.odo, f.litres, f.total, f.total && f.litres ? (f.total / f.litres).toFixed(2) : '', f.full ? 1 : 0, e.get(f.id) ? e.get(f.id).kmpl.toFixed(2) : '', f.station, (f.pays || []).map(p => (pmById(p.pm)?.name || '') + ' ' + p.amount).join(' + '), f.note])]; }
  else if (kind === 'costs') rows = [['date', 'category', 'title', 'amount', 'odometer_km', 'note'], ...costsV().map(c => [c.date, c.cat, c.title, c.amount, c.odo, c.note])];
  else rows = [['start', 'end', 'name', 'distance_km', 'duration_min', 'moving_min', 'top_kmh'], ...tripsV().map(t => [new Date(t.start).toISOString(), new Date(t.end).toISOString(), t.name, (t.dist / 1000).toFixed(2), Math.round(t.dur / 6e4), Math.round((t.moving || 0) / 6e4), Math.round(t.max)])];
  download(new Blob([csvOut(rows)], { type: 'text/csv' }), `drivelog-${kind}-${today()}.csv`);
}
async function gpxTrip(id) {
  const t = S.trips.find(x => x.id === id), pts = await DB.get('trip:' + id) || [];
  const g = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Drivelog" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>${esc(t.name || dtstr(t.start))}</name><trkseg>${pts.map(p => `<trkpt lat="${p[0]}" lon="${p[1]}"><time>${new Date(p[2]).toISOString()}</time></trkpt>`).join('')}</trkseg></trk></gpx>`;
  download(new Blob([g], { type: 'application/gpx+xml' }), `trip-${new Date(t.start).toISOString().slice(0, 10)}.gpx`);
}

// ---------- events ----------
const ACT = {
  tab: el => { TAB = el.dataset.v; render(); },
  sub: el => { SUB[el.dataset.k] = el.dataset.v; render(); },
  close: closeSheet,
  editFill: el => editFill(el.dataset.id), saveFill: el => saveFill(el.dataset.id),
  delFill: el => { if (confirm('Delete this fill-up? Any card balance it used is added back.')) { const f = S.fills.find(x => x.id === el.dataset.id); applyPays(f && f.pays, -1); S.fills = S.fills.filter(x => x.id !== el.dataset.id); save(); closeSheet(); render(); } },
  addPay: () => { PAY.push({ pm: nextPm(), amount: 0 }); renderPays(); syncPay(); },
  rmPay: el => { PAY.splice(+el.dataset.i, 1); renderPays(); syncPay(); },
  splitRest: el => { const i = +el.dataset.i, m = pmById(PAY[i].pm), av = availBefore(m.id); PAY[i].amount = Math.max(0, Math.floor(av / (1 + (m.sur || 0) / 100))); if (i === PAY.length - 1) PAY.push({ pm: nextPm(), amount: 0 }); renderPays(); syncPay(); },
  editPm: el => editPm(el.dataset.id), savePm: el => savePm(el.dataset.id),
  presetIoc: () => editPm(null, { name: 'DFCC Lanka IOC Mastercard', type: 'card', limit: 50000, cb: 3, cap: 1500, sur: 1, brands: 'IOC', cbOther: 1, fuel: true, remind: true }),
  delPm: el => { if (!confirm('Delete this payment method? Past fill-ups keep their amounts.')) return; S.pms = S.pms.filter(m => m.id !== el.dataset.id); S.reminders = S.reminders.filter(r => r.pm !== el.dataset.id); save(); closeSheet(); render(); },
  editCost: el => editCost(el.dataset.id), saveCost: el => saveCost(el.dataset.id),
  delCost: el => { if (confirm('Delete this cost?')) { const c = S.costs.find(x => x.id === el.dataset.id); applyPays(c && c.pays, -1); S.costs = S.costs.filter(x => x.id !== el.dataset.id); save(); closeSheet(); render(); } },
  editRem: el => editRem(el.dataset.id), saveRem: el => saveRem(el.dataset.id), doneRem: el => doneRem(el.dataset.id),
  icsRem: el => icsFor(S.reminders.find(x => x.id === el.dataset.id)),
  delRem: el => { S.reminders = S.reminders.filter(x => x.id !== el.dataset.id); save(); closeSheet(); render(); },
  editVeh: el => editVeh(el.dataset.id),
  checkUpdate: async () => {
    toast('Checking…');
    try { const r = await fetch('app.js', { cache: 'no-store' }); const m = (await r.text()).match(/const VERSION = '([^']+)'/);
      if (m && m[1] !== VERSION) { toast('Updating to ' + m[1] + '…'); const reg = await navigator.serviceWorker?.getRegistration(); await reg?.update(); setTimeout(() => location.reload(), 800); }
      else toast('You have the latest version (' + VERSION + ')'); } catch (e) { toast('Offline, try again later'); }
  },
  locStation: () => findStations(false),
  pickStation: el => { $('#fSt').value = el.dataset.name; document.querySelectorAll('.chip').forEach(c => c.classList.toggle('on', c === el)); },
  addAtt: el => addAtt(el.dataset.id), showQR: () => showQR(),
  delAtt: async el => {
    if (!confirm('Remove this image?')) return;
    const v = S.vehicles.find(x => x.id === el.dataset.veh); v.atts = (v.atts || []).filter(a => a.id !== el.dataset.id);
    await DB.del('att:' + el.dataset.id); save(); editVeh(v.id);
  },
  saveVeh: el => {
    const id = el.dataset.id, rec = { name: val('vN') || 'Car', plate: val('vP'), tank: num(val('vT')) };
    if (id) Object.assign(S.vehicles.find(v => v.id === id), rec); else { const n = { id: uid(), ...rec }; S.vehicles.push(n); S.activeVeh = n.id; }
    save(); closeSheet(); render();
  },
  delVeh: el => {
    const id = el.dataset.id; if (!confirm('Delete this vehicle and all its fill-ups, costs and reminders?')) return;
    S.vehicles = S.vehicles.filter(v => v.id !== id); ['fills', 'costs', 'reminders'].forEach(k => S[k] = S[k].filter(x => x.veh !== id));
    S.activeVeh = S.vehicles[0].id; save(); closeSheet(); render();
  },
  saveSettings: () => { S.settings.currency = val('setCur') || 'LKR'; save(); render(); toast('Saved'); },
  startTrip: () => startTrip(false), stopTrip: () => { if (confirm('Stop recording and save this trip?')) stopTrip(); },
  showTrip: el => showTrip(el.dataset.id),
  saveTripName: el => { S.trips.find(t => t.id === el.dataset.id).name = val('tName'); save(); closeSheet(); render(); },
  delTrip: async el => { if (!confirm('Delete this trip?')) return; S.trips = S.trips.filter(t => t.id !== el.dataset.id); await DB.del('trip:' + el.dataset.id); save(); closeSheet(); render(); },
  gpxTrip: el => gpxTrip(el.dataset.id),
  exportJson, importJson, importFuelio, importTimeline, exportCsv: el => exportCsv(el.dataset.v),
  wipe: async () => { if (!confirm('Erase ALL Drivelog data on this phone? Export a backup first.')) return; for (const t of S.trips) await DB.del('trip:' + t.id); S = DEFAULT(); await DB.set('state', S); render(); },
};
document.addEventListener('click', e => {
  const n = e.target.closest('[data-tab]'); if (n) { TAB = n.dataset.tab; render(); $('#view').scrollTop = 0; return; }
  const a = e.target.closest('[data-act]'); if (!a) return;
  e.preventDefault(); const fn = ACT[a.dataset.act]; if (fn) fn(a);
});
$('#fab').addEventListener('click', () => {
  if (TAB === 'costs') editCost(); else if (TAB === 'more') editRem(); else editFill();
});
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { if (!R.on) render(); });
$('#vehSel').addEventListener('change', e => { S.activeVeh = e.target.value; save(); render(); });

// ---------- boot ----------
const VERSION = '1.13';
(async () => {
  try { const s = await DB.get('state'); if (s) S = { ...DEFAULT(), ...s, pms: s.pms || DEFAULT().pms, settings: { ...DEFAULT().settings, ...(s.settings || {}) } }; } catch (e) { toast('Storage error: ' + e.message); }
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { }
  render();
  const pending = await DB.get('recTrip');
  if (pending && pending.pts && pending.pts.length) {
    R.trip = pending; TAB = 'trips';
    if (confirm('A trip was still recording when the app closed. Continue recording it? (Cancel saves it as finished.)')) startTrip(true);
    else { R.on = true; await stopTrip(); }
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => reg.update()).catch(() => { });
    let had = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (had && !R.on) location.reload(); had = true; });
  }
})();
