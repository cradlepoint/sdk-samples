// Canvas-driven cockpit displays. Each draw function paints one screen from the
// live telemetry; Screen wraps it in a texture that the 3D panels display.
import * as THREE from 'three';
import { clamp, hash01, makeCanvas, fmtBits, fmtBytes, fmtDuration, fmtCoord, parseNum, shortId } from './util.js';

export const C = {
  cyan: '#37e6ff', amber: '#ffb02e', green: '#3dff9a', red: '#ff4d4d', magenta: '#ff4fd8',
  white: '#ffffff', dim: '#9bbccb', faint: '#17323f', bg1: '#04101a', bg2: '#020a10',
};
const SANS = '"Eurostile","Bank Gothic","Segoe UI","Helvetica Neue",Arial,sans-serif';
const MONO = '"SF Mono",Menlo,Consolas,"DejaVu Sans Mono",monospace';

// ---- drawing helpers ----------------------------------------------------
// Nothing on a screen is drawn smaller than this (in the screen's design units).
// Each Screen sets it before drawing, so small physical screens get bigger text.
let MIN_PX = 21;
const px = (n) => Math.max(n, MIN_PX);

function txt(ctx, s, x, y, o = {}) {
  ctx.save();
  ctx.font = `${o.weight || '600'} ${px(o.size || 22)}px ${o.mono ? MONO : SANS}`;
  ctx.fillStyle = o.color || C.white;
  ctx.textAlign = o.align || 'left';
  ctx.textBaseline = o.base || 'alphabetic';
  if ('letterSpacing' in ctx) ctx.letterSpacing = (o.spacing || 0) + 'px';
  if (o.glow) { ctx.shadowColor = o.glowColor || o.color || C.cyan; ctx.shadowBlur = Math.min(o.glow, 5); }
  ctx.fillText(String(s), x, y);
  ctx.restore();
}

function fit(ctx, s, maxW, size, o = {}) {
  ctx.save();
  ctx.font = `${o.weight || '600'} ${px(size)}px ${o.mono ? MONO : SANS}`;
  let out = String(s);
  while (out.length > 1 && ctx.measureText(out).width > maxW) out = out.slice(0, -2);
  ctx.restore();
  return out.length < String(s).length ? out.trimEnd() + '\u2026' : out;
}

// largest font size (<= size) at which s fits in maxW
function fitSize(ctx, s, maxW, size, o = {}) {
  ctx.save();
  if ('letterSpacing' in ctx) ctx.letterSpacing = (o.spacing || 0) + 'px';
  let n = size;
  for (; n > MIN_PX; n -= 2) {
    ctx.font = `${o.weight || '600'} ${n}px ${o.mono ? MONO : SANS}`;
    if (ctx.measureText(String(s)).width <= maxW) break;
  }
  ctx.restore();
  return n;
}

function rr(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function bg(ctx, w, h, title, sub, accent = C.cyan, titleSize = 0) {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, C.bg1);
  g.addColorStop(1, C.bg2);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(55,230,255,0.05)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x < w; x += 40) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, h); }
  for (let y = 0; y < h; y += 40) { ctx.moveTo(0, y + 0.5); ctx.lineTo(w, y + 0.5); }
  ctx.stroke();
  // corner brackets
  ctx.strokeStyle = accent;
  ctx.lineWidth = 3;
  const k = 26;
  const m = 10;
  ctx.beginPath();
  ctx.moveTo(m, m + k); ctx.lineTo(m, m); ctx.lineTo(m + k, m);
  ctx.moveTo(w - m - k, m); ctx.lineTo(w - m, m); ctx.lineTo(w - m, m + k);
  ctx.moveTo(m, h - m - k); ctx.lineTo(m, h - m); ctx.lineTo(m + k, h - m);
  ctx.moveTo(w - m - k, h - m); ctx.lineTo(w - m, h - m); ctx.lineTo(w - m, h - m - k);
  ctx.stroke();
  const ts = titleSize || Math.round(w / 40);
  txt(ctx, title, 36, 20 + ts, { size: ts, color: accent, glow: 10, spacing: 3, weight: '700' });
  if (sub) txt(ctx, sub, w - 36, 20 + ts, { size: ts * 0.62, color: C.dim, align: 'right', spacing: 2 });
  const ly = 32 + ts;
  const lg = ctx.createLinearGradient(36, 0, w - 36, 0);
  lg.addColorStop(0, accent);
  lg.addColorStop(1, 'rgba(55,230,255,0)');
  ctx.fillStyle = lg;
  ctx.fillRect(36, ly, w - 72, 2);
  return ly + 14;
}

function bar(ctx, x, y, w, h, pct, color, label, value) {
  pct = clamp(pct == null ? 0 : pct, 0, 100);
  ctx.fillStyle = 'rgba(55,230,255,0.08)';
  rr(ctx, x, y, w, h, h / 2); ctx.fill();
  ctx.strokeStyle = 'rgba(55,230,255,0.25)'; ctx.lineWidth = 1; ctx.stroke();
  if (pct > 0) {
    const g = ctx.createLinearGradient(x, 0, x + w, 0);
    g.addColorStop(0, color);
    g.addColorStop(1, color);
    ctx.save();
    ctx.shadowColor = color; ctx.shadowBlur = 12;
    ctx.fillStyle = g;
    rr(ctx, x, y, Math.max(h, (w * pct) / 100), h, h / 2); ctx.fill();
    ctx.restore();
  }
  // segment ticks
  ctx.strokeStyle = 'rgba(0,0,0,0.55)'; ctx.lineWidth = 2;
  ctx.beginPath();
  for (let i = 1; i < 20; i++) { const sx = x + (w * i) / 20; ctx.moveTo(sx, y); ctx.lineTo(sx, y + h); }
  ctx.stroke();
  if (label) txt(ctx, label, x, y - 8, { size: 18, color: C.dim, spacing: 2 });
  if (value != null) txt(ctx, value, x + w, y - 8, { size: 20, color: C.white, align: 'right', mono: true });
}

function levelColor(p, warn = 70, crit = 90) { return p >= crit ? C.red : p >= warn ? C.amber : C.green; }

function spark(ctx, arr, x, y, w, h, color, max, o = {}) {
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.25)';
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = 'rgba(55,230,255,0.12)';
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) { ctx.beginPath(); ctx.moveTo(x, y + (h * i) / 4); ctx.lineTo(x + w, y + (h * i) / 4); ctx.stroke(); }
  if (arr && arr.length > 1) {
    let m = max;
    if (!m) m = Math.max(1e-6, ...arr) * 1.15;
    const pts = arr.map((v, i) => [x + (w * i) / (arr.length - 1), y + h - clamp(v / m, 0, 1) * h]);
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
    ctx.shadowColor = color; ctx.shadowBlur = 8;
    ctx.strokeStyle = color; ctx.lineWidth = o.lw || 2.5; ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.lineTo(x + w, y + h); ctx.lineTo(x, y + h); ctx.closePath();
    const fg = ctx.createLinearGradient(0, y, 0, y + h);
    fg.addColorStop(0, color + '55');
    fg.addColorStop(1, color + '00');
    ctx.fillStyle = fg; ctx.fill();
  }
  ctx.restore();
}

function arcGauge(ctx, cx, cy, r, pct, color, label, value, unit) {
  const a0 = Math.PI * 0.75;
  const a1 = Math.PI * 2.25;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineWidth = r * 0.14;
  ctx.strokeStyle = 'rgba(55,230,255,0.13)';
  ctx.beginPath(); ctx.arc(cx, cy, r, a0, a1); ctx.stroke();
  if (pct != null && pct > 0) {
    ctx.shadowColor = color; ctx.shadowBlur = 18;
    ctx.strokeStyle = color;
    ctx.beginPath(); ctx.arc(cx, cy, r, a0, a0 + (a1 - a0) * clamp(pct / 100, 0, 1)); ctx.stroke();
  }
  ctx.shadowBlur = 0;
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(55,230,255,0.35)';
  for (let i = 0; i <= 40; i++) {
    const a = a0 + ((a1 - a0) * i) / 40;
    const len = i % 5 === 0 ? r * 0.16 : r * 0.08;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * (r * 0.78), cy + Math.sin(a) * (r * 0.78));
    ctx.lineTo(cx + Math.cos(a) * (r * 0.78 - len), cy + Math.sin(a) * (r * 0.78 - len));
    ctx.stroke();
  }
  ctx.restore();
  txt(ctx, value, cx, cy + r * 0.12, { size: r * 0.46, align: 'center', color: C.white, glow: 12, glowColor: color, mono: true, weight: '700' });
  if (unit) txt(ctx, unit, cx, cy + r * 0.38, { size: r * 0.17, align: 'center', color: C.dim, spacing: 2 });
  txt(ctx, label, cx, cy + r * 0.78, { size: r * 0.17, align: 'center', color, spacing: 3 });
}

function kv(ctx, x, y, k, v, color, w = 300) {
  txt(ctx, k, x, y, { size: 17, color: C.dim, spacing: 2 });
  txt(ctx, fit(ctx, v, w, 22, { mono: true }), x, y + 26, { size: 22, color: color || C.white, mono: true });
}

function nodata(ctx, w, h, msg, sub) {
  ctx.save();
  ctx.fillStyle = 'rgba(255,176,46,0.05)';
  ctx.fillRect(0, h * 0.4, w, h * 0.2);
  ctx.restore();
  txt(ctx, msg, w / 2, h * 0.5, { size: Math.round(w / 24), align: 'center', color: C.amber, glow: 14, spacing: 4, weight: '700' });
  if (sub) txt(ctx, sub, w / 2, h * 0.5 + w / 20, { size: Math.round(w / 48), align: 'center', color: C.dim, spacing: 1 });
}

function stateColor(s) {
  if (s === 'connected' || s === 'up' || s === 'ok') return C.green;
  if (s === 'connecting') return C.amber;
  return C.red;
}

// ---- on-screen buttons ----------------------------------------------------
// E.hot registers a clickable area in design units; the Screen maps a click
// on its 3D panel back to that area. Areas without a handler never block a
// drag, so you can still look around over a screen.
function btn(ctx, E, x, y, w, h, label, on, onPress, tip, size = 26, color = C.cyan) {
  ctx.save();
  rr(ctx, x, y, w, h, 8);
  ctx.globalAlpha = on ? 0.32 : 0.09;
  ctx.fillStyle = color; ctx.fill();
  ctx.globalAlpha = on ? 1 : 0.55;
  ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.stroke();
  ctx.restore();
  txt(ctx, label, x + w / 2, y + h / 2 + 1, { size, align: 'center', base: 'middle', color: on ? C.white : color, weight: '700', spacing: 2 });
  if (E.hot) E.hot(x, y, w, h, { onPress, tip });
}

const wrapIdx = (i, n) => ((i % n) + n) % n;

// ---- console: WAN (800x500) -------------------------------------------------
export function drawWan(ctx, w, h, E) {
  const { d, ui } = E;
  const y0 = bg(ctx, w, h, 'WAN', 'UPLINKS', C.cyan, 30);
  const devs = d.devices();
  if (!devs.length) { nodata(ctx, w, h, d.everOk ? 'NO WAN DEVICES' : 'NO TELEMETRY', d.everOk ? '' : 'waiting for the router'); return; }
  const primary = d.wan().primary;
  // Until the arrows are used, follow the router's primary (connected) WAN,
  // falling back to any connected device.
  let idx;
  if (ui.wanSel == null) {
    idx = devs.findIndex((x) => x.id === primary);
    if (idx < 0) idx = devs.findIndex((x) => x.connection_state === 'connected');
    if (idx < 0) idx = 0;
  } else {
    idx = wrapIdx(ui.wanSel, devs.length);
  }
  const dev = devs[idx];

  // device selector
  const sy = y0 + 2;
  const sh = 52;
  btn(ctx, E, 30, sy, 70, sh, '\u25c0', false, () => { ui.wanSel = idx - 1; }, '<b>Previous WAN device</b>', 28);
  btn(ctx, E, w - 100, sy, 70, sh, '\u25b6', false, () => { ui.wanSel = idx + 1; }, '<b>Next WAN device</b>', 28);
  const col = stateColor(dev.connection_state);
  ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = 10;
  ctx.beginPath(); ctx.arc(130, sy + sh / 2, 9, 0, 7); ctx.fill(); ctx.shadowBlur = 0;
  const label = `${shortId(dev.id)}${dev.id === primary ? ' \u2605' : ''}  ${idx + 1}/${devs.length}`;
  txt(ctx, fit(ctx, label, w - 470, 30, { weight: '700' }), 150, sy + sh / 2 + 1, { size: 30, base: 'middle', weight: '700' });
  // WAN power: enable/disable this device's WAN profile (only when it has one)
  if (dev.disabled != null && E.act) {
    const off = dev.disabled === true;
    btn(ctx, E, w - 290, sy, 180, sh, off ? 'ENABLE' : 'DISABLE', off, () => {
      if (!off && !window.confirm(`Disable WAN device ${dev.id}? This can cut the router off from its uplink.`)) return;
      E.act.wanDevice(dev.id, off);
    }, `<b>WAN power: ${dev.id}</b><br>${off ? 'This device is disabled. Click to enable it.' : 'Click to disable this device. You confirm first.'}`, 24, off ? C.green : C.red);
  }

  // state + headline value
  const by = sy + sh + 18;
  const isCell = dev.type === 'cellular';
  txt(ctx, fit(ctx, String(dev.connection_state || '--').toUpperCase(), 270, 28, { weight: '700' }), 40, by + 30, { size: 28, color: col, weight: '700', spacing: 2, glow: 8 });
  if (isCell) {
    const sig = dev.signal;
    const sc = sig == null ? C.dim : sig > 66 ? C.green : sig > 33 ? C.amber : C.red;
    txt(ctx, sig == null ? '--' : Math.round(sig) + '%', 40, by + 104, { size: 68, mono: true, weight: '700', color: sc, glow: 12 });
    txt(ctx, 'SIGNAL', 40, by + 138, { size: 24, color: C.dim, spacing: 3 });
  } else {
    // link_state can read "up" on an unplugged port, so plugged wins
    const ls = dev.plugged === false ? 'UNPLUGGED' : dev.link_state ? String(dev.link_state).toUpperCase() : '--';
    // keep the headline clear of the details column at x=330
    txt(ctx, ls, 40, by + 104, { size: fitSize(ctx, ls, 270, 56, { weight: '700' }), weight: '700', color: col, glow: 12 });
    txt(ctx, dev.type === 'sfp' ? 'SFP LINK' : 'ETHERNET LINK', 40, by + 138, { size: 24, color: C.dim, spacing: 3 });
  }

  // details
  const rows = [['IP', dev.ip || '--', C.white]];
  if (isCell && dev.radio) {
    const r = dev.radio;
    const pick = (a, b) => parseNum(a != null && a !== '' ? a : b);
    const rsrp = pick(r.rsrp_5g, r.rsrp);
    const sinr = pick(r.sinr_5g, r.sinr);
    rows.push(['NET', `${r.srvc || dev.service || '--'}${r.band ? '  ' + r.band : ''}`, C.amber]);
    rows.push(['RF', `${rsrp == null ? '--' : rsrp + ' dBm'}  SINR ${sinr == null ? '--' : sinr}`, C.cyan]);
  } else {
    rows.push(['SVC', dev.service || String(dev.type).toUpperCase(), C.cyan]);
  }
  rows.push(['UP', fmtDuration(dev.uptime), C.white]);
  const rx = 330;
  rows.forEach(([k, v, c], i) => {
    const y = by + 30 + i * 40;
    txt(ctx, k, rx, y, { size: 22, color: C.dim, spacing: 2 });
    txt(ctx, fit(ctx, v, w - rx - 116, 26, { mono: true }), rx + 86, y, { size: 26, mono: true, color: c });
  });

  // throughput
  const gy = by + 172;
  const gh = h - gy - 20;
  const rxh = d.h('rx:' + dev.id);
  const txh = d.h('tx:' + dev.id);
  const max = Math.max(1, ...rxh, ...txh) * 1.2;
  spark(ctx, rxh, 30, gy, w - 60, gh, C.cyan, max);
  spark(ctx, txh, 30, gy, w - 60, gh, C.amber, max, { lw: 2 });
  txt(ctx, '\u25bc ' + fmtBits(dev.rx_bps), 42, gy + 32, { size: 26, color: C.cyan, mono: true, glow: 6 });
  txt(ctx, '\u25b2 ' + fmtBits(dev.tx_bps), 320, gy + 32, { size: 26, color: C.amber, mono: true, glow: 6 });
  if (ui.wanCmd && performance.now() - ui.wanCmd.at < 8000) {
    txt(ctx, ui.wanCmd.msg, w / 2, gy + gh - 14, { size: 24, color: ui.wanCmd.ok === false ? C.red : C.green, align: 'center', glow: 10, spacing: 2 });
  } else if (dev.error) {
    txt(ctx, fit(ctx, dev.error, w - 90, 22, { mono: true }), 42, gy + gh - 14, { size: 22, color: C.red, mono: true });
  }
}

// ---- console: LAN (800x500) -------------------------------------------------
export function drawLan(ctx, w, h, E) {
  const { d, t } = E;
  const lanN = d.misc().lan_clients;
  const y0 = bg(ctx, w, h, 'LAN', lanN == null ? 'ETHERNET' : `${lanN} CLIENT${lanN === 1 ? '' : 'S'}`, C.green, 30);
  const ports = d.eth();
  if (!ports.length) { nodata(ctx, w, h, d.everOk ? 'NO ETHERNET DATA' : 'NO TELEMETRY', d.everOk ? '' : 'waiting for the router'); return; }
  const n = Math.min(ports.length, 8);
  const cols = n <= 4 ? n : Math.ceil(n / 2);
  const rowsN = n <= 4 ? 1 : 2;
  const gx = 30;
  const gy = y0 + 4;
  const cw = (w - 60) / cols;
  const ch = (h - gy - 24) / rowsN;
  ports.slice(0, n).forEach((p, i) => {
    const x = gx + (i % cols) * cw + 6;
    const y = gy + Math.floor(i / cols) * ch + 6;
    const tw = cw - 12;
    const th = ch - 12;
    const up = String(p.link).toLowerCase() === 'up';
    const col = up ? C.green : C.dim;
    ctx.fillStyle = up ? 'rgba(61,255,154,0.08)' : 'rgba(55,230,255,0.04)';
    rr(ctx, x, y, tw, th, 10); ctx.fill();
    ctx.strokeStyle = up ? C.green : 'rgba(55,230,255,0.25)'; ctx.lineWidth = 2; ctx.stroke();
    // link LED, and an activity LED that flickers only while the counters move
    const moving = (p.rx_bps || 0) + (p.tx_bps || 0) > 0;
    const blink = up && moving && Math.sin(t * 9 + i * 2) > 0.2;
    ctx.fillStyle = up ? C.green : '#16282f'; ctx.fillRect(x + 14, y + 14, 26, 10);
    ctx.fillStyle = blink ? C.amber : '#16282f'; ctx.fillRect(x + tw - 40, y + 14, 26, 10);
    const cx = x + tw / 2;
    txt(ctx, fit(ctx, p.name || ('PORT ' + p.port), tw - 16, 28, { weight: '700' }), cx, y + 56, { size: 28, align: 'center', weight: '700', color: up ? C.white : C.dim });
    txt(ctx, fit(ctx, up ? String(p.speed || 'UP') : 'NO LINK', tw - 12, 26, { mono: true }), cx, y + 88, { size: 26, align: 'center', mono: true, color: col });
    let ly = y + 88;
    const line = (s, c) => {
      ly += 28;
      if (ly < y + th - 6) txt(ctx, fit(ctx, s, tw - 12, 22, { mono: true }), cx, ly, { size: 22, align: 'center', mono: true, color: c });
    };
    if (up) {
      // live rate (from counter deltas on the router), then the running totals
      line('\u25bc ' + fmtBits(p.rx_bps), C.cyan);
      line('\u25b2 ' + fmtBits(p.tx_bps), C.amber);
      // compact totals so both fit: "162.3M / 54.9M"
      const sb = (b) => fmtBytes(b).replace(/ ?B$/, '').replace(' ', '');
      line(sb(p.rx_bytes) + ' / ' + sb(p.tx_bytes), C.dim);
    }
    if (p.poe && String(p.poe).toLowerCase() === 'on') line('PoE ' + (p.poe_voltage != null ? p.poe_voltage.toFixed(0) + 'V' : 'ON'), C.magenta);
    if (p.errors) line(p.errors + ' ERR', C.red);
    if (p.enabled === false) line('DISABLED', C.amber);
  });
  if (ports.length > n) txt(ctx, `+${ports.length - n} more ports`, w - 40, h - 8, { size: 21, align: 'right', color: C.dim });
}

// ---- console: WiFi (800x500) ------------------------------------------------
function bandOf(d, c) {
  const r = (d.wifi().radios || []).find((x) => x.index === c.radio);
  const b = r && r.band ? String(r.band) : '';
  if (b.includes('5')) return 5;
  if (b.includes('2')) return 2.4;
  return c.radio === 1 ? 5 : 2.4;
}

export function drawWifi(ctx, w, h, E) {
  const { d, ui, t } = E;
  const y0 = bg(ctx, w, h, 'WIFI', '', C.cyan, 30);
  const wf = d.wifi();
  const all = wf.clients || [];
  const clients = all.filter((c) => ui.band === 0 || (ui.band === 1 ? bandOf(d, c) === 2.4 : bandOf(d, c) === 5));

  // band filter
  const names = ['all bands', '2.4 GHz clients', '5 GHz clients'];
  ['ALL', '2.4', '5'].forEach((b, i) => btn(ctx, E, 30 + i * 104, y0 + 2, 94, 48, b, ui.band === i,
    () => { ui.band = i; }, `<b>WiFi band filter</b><br>Show ${names[i]}.`, 24));
  txt(ctx, `${clients.length} CLIENT${clients.length === 1 ? '' : 'S'}`, w - 30, y0 + 36, { size: 28, align: 'right', mono: true, weight: '700', glow: 8 });

  // radar
  const R = 148;
  const cx = 30 + R + 4;
  const cy = y0 + 66 + R;
  ctx.save();
  const rg = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
  rg.addColorStop(0, 'rgba(55,230,255,0.10)');
  rg.addColorStop(1, 'rgba(55,230,255,0.01)');
  ctx.fillStyle = rg; ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.fill();
  ctx.strokeStyle = 'rgba(55,230,255,0.3)'; ctx.lineWidth = 1.5;
  [0.33, 0.66, 1].forEach((f) => { ctx.beginPath(); ctx.arc(cx, cy, R * f, 0, 7); ctx.stroke(); });
  const sw = (t * 1.1) % (Math.PI * 2);
  for (let i = 0; i < 30; i++) {
    ctx.beginPath(); ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, R, sw - (i + 1) * 0.03, sw - i * 0.03);
    ctx.closePath();
    ctx.fillStyle = `rgba(61,255,154,${0.28 * (1 - i / 30)})`; ctx.fill();
  }
  ctx.strokeStyle = C.green; ctx.lineWidth = 2.5; ctx.shadowColor = C.green; ctx.shadowBlur = 10;
  ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(sw) * R, cy + Math.sin(sw) * R); ctx.stroke();
  ctx.restore();
  ctx.fillStyle = C.white; ctx.beginPath(); ctx.arc(cx, cy, 6, 0, 7); ctx.fill();
  clients.forEach((c) => {
    const rssi = c.rssi == null ? -80 : c.rssi;
    const rad = R * clamp(0.08 + ((-rssi - 35) / 55) * 0.88, 0.08, 0.97);
    const ang = hash01(c.mac) * Math.PI * 2;
    let diff = (sw - ang) % (Math.PI * 2);
    if (diff < 0) diff += Math.PI * 2;
    const glow = clamp(1 - diff / 3.0, 0.25, 1);
    const col = bandOf(d, c) === 5 ? C.cyan : C.amber;
    ctx.save();
    ctx.globalAlpha = glow;
    ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = 14 * glow;
    ctx.beginPath(); ctx.arc(cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad, 7 + glow * 3, 0, 7); ctx.fill();
    ctx.restore();
  });

  // client list
  const lx = 360;
  const rowH = 44;
  const maxRows = 7;
  const shown = clients.length > maxRows ? clients.slice(0, maxRows - 1) : clients;
  shown.forEach((c, i) => {
    const y = y0 + 98 + i * rowH;
    const col = bandOf(d, c) === 5 ? C.cyan : C.amber;
    ctx.fillStyle = col; ctx.beginPath(); ctx.arc(lx + 8, y - 8, 7, 0, 7); ctx.fill();
    txt(ctx, fit(ctx, c.name || c.mac, w - lx - 150, 24, { mono: true }), lx + 26, y, { size: 24, mono: true });
    txt(ctx, c.rssi == null ? '--' : Math.round(c.rssi) + ' dBm', w - 30, y, { size: 24, align: 'right', mono: true, color: C.dim });
  });
  if (clients.length > maxRows) txt(ctx, `+${clients.length - shown.length} more`, lx + 26, y0 + 98 + (maxRows - 1) * rowH, { size: 22, color: C.dim });
  if (!clients.length) {
    const msg = !d.everOk ? 'waiting for the router' : all.length ? 'none on this band' : 'no wifi clients';
    txt(ctx, msg, lx + 10, y0 + 110, { size: 24, color: C.dim });
  }
}

// ---- console: Flow (800x500) ------------------------------------------------
export function drawFlow(ctx, w, h, E) {
  const { d } = E;
  const y0 = bg(ctx, w, h, 'FLOW', 'LAST ~2 MIN', C.magenta, 30);
  const rows = [
    ['DOWN Mbps', d.h('rxAll'), C.cyan, null],
    ['UP Mbps', d.h('txAll'), C.amber, null],
    ['CPU %', d.h('cpu'), C.green, 100],
    ['MEM %', d.h('mem'), C.magenta, 100],
    ['TEMP \u00b0C', d.h('temp'), C.red, null],
  ];
  const rh = (h - y0 - 16) / rows.length;
  rows.forEach(([label, arr, col, max], i) => {
    const y = y0 + i * rh;
    spark(ctx, arr, 200, y + 8, w - 230, rh - 16, col, max);
    txt(ctx, label, 30, y + rh / 2 - 12, { size: 22, color: C.dim, spacing: 2, base: 'middle' });
    const last = arr.length ? arr[arr.length - 1] : null;
    txt(ctx, last == null ? '--' : last.toFixed(last < 10 ? 1 : 0), 30, y + rh / 2 + 20, { size: 32, mono: true, color: col, weight: '700', base: 'middle', glow: 6 });
  });
}

// ---- Router CLI (1280x800) --------------------------------------------------
export function drawCli(ctx, w, h, E) {
  const { ui, t } = E;
  const c = ui.cli;
  const y0 = bg(ctx, w, h, 'ROUTER CLI', c.enabled === false ? 'DISABLED' : 'COMMAND LINE', C.green);
  const fs = 24;
  const lh = 30;
  ctx.save();
  ctx.font = `500 ${fs}px ${MONO}`;
  const chw = ctx.measureText('M').width;
  ctx.restore();
  const cols = Math.max(20, Math.floor((w - 80) / chw));
  // wrap long lines; cached until the scrollback changes
  if (c._rev !== c.rev || c._cols !== cols) {
    const out = [];
    c.lines.forEach((ln) => {
      const s = String(ln.t).replace(/\t/g, '    ');
      if (!s.length) { out.push({ t: '', c: ln.c }); return; }
      for (let i = 0; i < s.length; i += cols) out.push({ t: s.slice(i, i + cols), c: ln.c });
    });
    c._wrapped = out; c._rev = c.rev; c._cols = cols;
  }
  const wrapped = c._wrapped;
  const barH = 58;
  const barY = h - 30 - barH;
  const top = y0 + 6;
  const rows = Math.floor((barY - 12 - top) / lh);
  c.maxScroll = Math.max(0, wrapped.length - rows);
  c.scroll = clamp(c.scroll, 0, c.maxScroll);
  const start = Math.max(0, wrapped.length - rows - c.scroll);
  const colOf = { cmd: C.green, err: C.red, dim: C.dim, out: '#d6f4ff' };
  wrapped.slice(start, start + rows).forEach((ln, i) => {
    txt(ctx, ln.t, 40, top + (i + 1) * lh - 6, { size: fs, mono: true, color: colOf[ln.c] || colOf.out, weight: '500' });
  });
  if (c.scroll > 0) txt(ctx, `\u25b2 ${c.scroll} lines up \u00b7 scroll down for the latest`, w - 40, top + 24, { size: 21, align: 'right', color: C.amber });

  // prompt bar
  const focused = c.focused;
  ctx.fillStyle = focused ? 'rgba(61,255,154,0.12)' : 'rgba(61,255,154,0.05)';
  rr(ctx, 30, barY, w - 60, barH, 10); ctx.fill();
  ctx.strokeStyle = focused ? C.green : 'rgba(61,255,154,0.4)'; ctx.lineWidth = focused ? 3 : 2; ctx.stroke();
  const py = barY + barH / 2 + 1;
  txt(ctx, '$', 50, py, { size: 28, mono: true, color: C.green, base: 'middle', weight: '700' });
  const ix = 84;
  const avail = Math.max(10, Math.floor((w - ix - 230) / chw));
  if (c.busy) {
    txt(ctx, 'RUNNING' + '.'.repeat(1 + Math.floor(t * 3) % 3), w - 50, py, { size: 22, align: 'right', base: 'middle', color: C.amber, spacing: 2, weight: '700' });
  } else if (focused) {
    txt(ctx, 'ENTER TO RUN', w - 50, py, { size: 21, align: 'right', base: 'middle', color: C.dim, spacing: 2 });
  }
  const s = c.input;
  if (!s && !focused) {
    txt(ctx, c.enabled === false ? 'the CLI is turned off for this app' : 'click here and type a command, e.g. help', ix, py, { size: fs, mono: true, base: 'middle', color: C.dim, weight: '500' });
  } else {
    const caret = clamp(c.caret, 0, s.length);
    const off = Math.max(0, caret - avail + 1);
    txt(ctx, s.slice(off, off + avail), ix, py, { size: fs, mono: true, base: 'middle', color: C.white, weight: '500' });
    if (focused && Math.sin(t * 7) > -0.3) {
      ctx.fillStyle = 'rgba(61,255,154,0.75)';
      ctx.fillRect(ix + (caret - off) * chw, py - fs * 0.6, Math.max(3, chw * 0.2), fs * 1.2);
    }
  }
  if (E.hot) {
    E.hot(30, barY, w - 60, barH, {
      onPress: () => { if (ui.cliFocus) ui.cliFocus(); },
      tip: '<b>Router CLI</b><br>Click, type a command and press Enter.<br><span>Up/Down recall history, Esc stops typing.</span>',
    });
    E.hot(0, 0, w, h, { onWheel: (dir) => { c.scroll = clamp(c.scroll - dir * 3, 0, c.maxScroll || 0); } });
  }
}

// ---- console: Navigation (800x500) -------------------------------------------
export function drawNav(ctx, w, h, E) {
  const { d, ui, t } = E;
  const y0 = bg(ctx, w, h, 'NAV', 'GNSS POSITION', C.cyan, 30);
  const g = d.gps();
  if (!g) { nodata(ctx, w, h, d.everOk ? 'GNSS OFFLINE' : 'NO TELEMETRY', d.everOk ? 'no GPS data on this router' : 'waiting for the router'); return; }
  const R = 124;
  const cx = 30 + R + 10;
  const cy = y0 + 22 + R;
  const hd = g.heading == null ? 0 : g.heading;
  // compass ring, rotated so the heading is at the top
  ctx.save();
  ctx.translate(cx, cy);
  ctx.strokeStyle = 'rgba(55,230,255,0.4)'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(0, 0, R, 0, 7); ctx.stroke();
  ctx.rotate((-hd * Math.PI) / 180);
  for (let a = 0; a < 360; a += 10) {
    const major = a % 30 === 0;
    ctx.save();
    ctx.rotate((a * Math.PI) / 180);
    ctx.strokeStyle = major ? C.cyan : 'rgba(55,230,255,0.45)';
    ctx.lineWidth = major ? 3 : 1.5;
    ctx.beginPath(); ctx.moveTo(0, -R); ctx.lineTo(0, -R + (major ? 18 : 9)); ctx.stroke();
    if (a % 90 === 0) txt(ctx, { 0: 'N', 90: 'E', 180: 'S', 270: 'W' }[a], 0, -R + 46, { size: 28, align: 'center', color: a === 0 ? C.red : C.white, weight: '700' });
    ctx.restore();
  }
  ctx.restore();
  ctx.fillStyle = C.amber; ctx.shadowColor = C.amber; ctx.shadowBlur = 12;
  ctx.beginPath(); ctx.moveTo(cx, cy - R - 4); ctx.lineTo(cx - 10, cy - R - 22); ctx.lineTo(cx + 10, cy - R - 22); ctx.closePath(); ctx.fill();
  ctx.beginPath(); ctx.moveTo(cx, cy - 28); ctx.lineTo(cx - 17, cy + 22); ctx.lineTo(cx, cy + 10); ctx.lineTo(cx + 17, cy + 22); ctx.closePath(); ctx.fill();
  ctx.shadowBlur = 0;
  txt(ctx, g.heading == null ? '---' : Math.round(hd).toString().padStart(3, '0') + '\u00b0', cx, cy + R + 46, { size: 36, align: 'center', mono: true, glow: 10, weight: '700' });
  txt(ctx, 'HEADING', cx, cy + R + 74, { size: 22, align: 'center', color: C.dim, spacing: 3 });

  // readouts
  const rx = 330;
  txt(ctx, g.lock ? 'FIX ACQUIRED' : 'NO FIX', rx, y0 + 34, { size: 28, color: g.lock ? C.green : C.amber, glow: 10, spacing: 3, weight: '700' });
  const kn = g.speed_knots;
  const rows = [
    ['LAT', fmtCoord(g.lat, 'N', 'S')],
    ['LON', fmtCoord(g.lon, 'E', 'W')],
    ['SPEED', kn == null ? '--' : `${(kn * 1.852).toFixed(1)} km/h`],
    ['ALT', g.alt == null ? '--' : `${g.alt.toFixed(0)} m`],
    ['SATS', g.satellites == null ? '--' : String(g.satellites)],
  ];
  rows.forEach(([k, v], i) => {
    const y = y0 + 78 + i * 42;
    txt(ctx, k, rx, y, { size: 22, color: C.dim, spacing: 2 });
    txt(ctx, fit(ctx, v, w - rx - 140, 26, { mono: true }), rx + 110, y, { size: 26, mono: true });
  });

  // track plot: real fixes kept by the router only when it has moved
  // track_min_m metres, so a parked router shows no route
  const tr = Array.isArray(g.track) ? g.track : [];
  const px0 = rx;
  const py0 = y0 + 290;
  const pw = w - rx - 30;
  const ph = h - py0 - 20;
  ctx.fillStyle = 'rgba(0,0,0,0.3)'; ctx.fillRect(px0, py0, pw, ph);
  ctx.strokeStyle = 'rgba(55,230,255,0.2)'; ctx.strokeRect(px0 + 0.5, py0 + 0.5, pw, ph);
  if (tr.length > 1) {
    const lats = tr.map((p) => p[0]);
    const lons = tr.map((p) => p[1]);
    const minLa = Math.min(...lats); const maxLa = Math.max(...lats);
    const minLo = Math.min(...lons); const maxLo = Math.max(...lons);
    const midLa = (minLa + maxLa) / 2;
    const kx = Math.cos((midLa * Math.PI) / 180); // metres per degree of longitude shrink with latitude
    const spanM = Math.max((maxLa - minLa) * 111320, (maxLo - minLo) * 111320 * kx, 200);
    const pxPerM = (Math.min(pw, ph) - 24) / spanM;
    const sx = (lo) => px0 + pw / 2 + (lo - (minLo + maxLo) / 2) * 111320 * kx * pxPerM;
    const sy = (la) => py0 + ph / 2 - (la - midLa) * 111320 * pxPerM;
    ctx.strokeStyle = C.cyan; ctx.lineWidth = 2.5;
    ctx.beginPath();
    tr.forEach((p, i) => (i ? ctx.lineTo(sx(p[1]), sy(p[0])) : ctx.moveTo(sx(p[1]), sy(p[0]))));
    ctx.stroke();
    const last = tr[tr.length - 1];
    ctx.fillStyle = C.amber;
    ctx.beginPath(); ctx.arc(sx(last[1]), sy(last[0]), 6 + Math.sin(t * 5) * 1.5, 0, 7); ctx.fill();
    const scale = spanM >= 1000 ? (spanM / 1000).toFixed(1) + ' km' : Math.round(spanM) + ' m';
    txt(ctx, `TRACK ${tr.length} PTS \u00b7 ${scale}`, px0 + 10, py0 + 24, { size: 20, color: C.dim, spacing: 1 });
  } else {
    const msg = !g.lock ? 'TRACK: waiting for fix' : 'TRACK: stationary';
    txt(ctx, msg, px0 + 14, py0 + ph / 2 + 8, { size: 22, color: C.dim });
  }
}

// ---- console: Ship systems (800x500) ----------------------------------------
export function drawSystems(ctx, w, h, E) {
  const { d } = E;
  const y0 = bg(ctx, w, h, 'SYSTEMS', 'DIAGNOSTICS', C.green, 30);
  if (!d.everOk) { nodata(ctx, w, h, 'NO TELEMETRY', 'waiting for the router'); return; }
  const s = d.sys();
  const cpu = d.cpuPct();
  const mem = d.memPct();
  const disk = d.diskPct();
  const t = s.temperature;
  const bars = [
    ['CPU', cpu, levelColor(cpu || 0), cpu == null ? '--' : cpu.toFixed(0) + '%'],
    ['MEMORY', mem, levelColor(mem || 0), mem == null ? '--' : mem.toFixed(0) + '%'],
    ['STORAGE', disk, levelColor(disk || 0), disk == null ? '--' : disk.toFixed(0) + '%'],
    ['TEMP', t == null ? null : (t / 110) * 100, levelColor(t == null ? 0 : t, 80, 90), t == null ? '--' : t.toFixed(0) + '\u00b0C'],
  ];
  bars.forEach(([label, pct, col, val], i) => {
    const y = y0 + 28 + i * 46;
    txt(ctx, label, 30, y, { size: 22, color: C.dim, spacing: 2, base: 'middle' });
    bar(ctx, 170, y - 9, w - 300, 18, pct, col);
    txt(ctx, val, w - 30, y, { size: 26, align: 'right', mono: true, base: 'middle', weight: '700' });
  });
  const load = s.load || {};
  const ntp = s.ntp || {};
  const ecm = d.misc().ecm_state;
  const mt = s.modem_temperature;
  const id = d.ident();
  const cells = [
    ['UPTIME', fmtDuration(s.uptime), C.cyan],
    ['LOAD', [load['1min'], load['5min'], load['15min']].map((v) => (v == null ? '-' : v.toFixed(1))).join(' '), C.white],
    ['NTP', ntp.mode ? String(ntp.mode).toUpperCase() : '--', C.white],
    ['NETCLOUD', ecm ? String(ecm).toUpperCase() : '--', ecm === 'connected' ? C.green : C.amber],
    ['MODEM', mt == null ? '--' : mt.toFixed(0) + '\u00b0C', C.white],
    ['HULL', id.model || '--', C.white],
  ];
  const cw = (w - 60) / 3;
  cells.forEach(([k, v, col], i) => {
    const x = 30 + (i % 3) * cw;
    const y = y0 + 216 + Math.floor(i / 3) * 70;
    txt(ctx, k, x, y, { size: 22, color: C.dim, spacing: 2 });
    txt(ctx, fit(ctx, v, cw - 16, 26, { mono: true }), x, y + 30, { size: 26, mono: true, color: col });
  });
  const warns = d.warnings.filter((x) => x.lvl >= 1);
  const wy = h - 24;
  if (!warns.length) txt(ctx, '\u25cf ALL SYSTEMS NOMINAL', w / 2, wy, { size: 26, align: 'center', color: C.green, glow: 12, spacing: 3, weight: '700' });
  else txt(ctx, fit(ctx, '\u25b2 ' + warns.map((x) => x.msg).join(' \u00b7 '), w - 60, 26, { weight: '700' }), w / 2, wy, { size: 26, align: 'center', color: warns.some((x) => x.lvl >= 2) ? C.red : C.amber, glow: 12, weight: '700' });
}

// ---- VPN -----------------------------------------------------------------
export function drawVpn(ctx, w, h, E) {
  const { d, t } = E;
  const y0 = bg(ctx, w, h, 'VPN TUNNELS', 'SECURE LINKS', C.magenta);
  const v = d.vpn();
  if (!v.length) { nodata(ctx, w, h, 'NO TUNNELS', 'none configured'); return; }
  v.slice(0, 6).forEach((tn, i) => {
    const y = y0 + 20 + i * 62;
    const up = tn.state === 'up';
    const col = up ? C.green : tn.state === 'connecting' ? C.amber : tn.enabled ? C.red : C.dim;
    ctx.fillStyle = 'rgba(255,79,216,0.06)'; rr(ctx, 36, y, w - 72, 50, 8); ctx.fill();
    ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.globalAlpha = 0.6; ctx.stroke(); ctx.globalAlpha = 1;
    // link animation
    const lx = 60;
    ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = 12;
    ctx.beginPath(); ctx.arc(lx, y + 25, 8, 0, 7); ctx.fill(); ctx.shadowBlur = 0;
    ctx.strokeStyle = col; ctx.setLineDash([6, 6]); ctx.lineDashOffset = up ? -t * 30 : 0; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(lx + 14, y + 25); ctx.lineTo(lx + 90, y + 25); ctx.stroke(); ctx.setLineDash([]);
    ctx.beginPath(); ctx.arc(lx + 104, y + 25, 6, 0, 7); ctx.stroke();
    txt(ctx, fit(ctx, tn.name || 'tunnel', 280, 24), lx + 130, y + 33, { size: 24, weight: '700' });
    txt(ctx, (tn.enabled ? String(tn.state || 'down') : 'disabled').toUpperCase(), w - 56, y + 33, { size: 22, align: 'right', color: col, glow: 10, spacing: 2, weight: '700' });
  });
  if (v.length > 6) txt(ctx, `+${v.length - 6} more`, 40, h - 30, { size: 18, color: C.dim });
}

// ---- OBD-II -------------------------------------------------------------------
export function drawObd(ctx, w, h, E) {
  const { d } = E;
  const y0 = bg(ctx, w, h, 'VEHICLE BUS', 'OBD-II', C.amber);
  const o = d.obd();
  if (!o || !o.pids || !o.pids.length) { nodata(ctx, w, h, 'OBD-II NO DATA', 'no vehicle adapter reporting'); return; }
  const val = (p) => (p && p.last_value != null ? parseNum(p.last_value) : null);
  const rpm = d.obdPid(/rpm/i);
  const spd = d.obdPid(/speed/i);
  const rv = val(rpm);
  const sv = val(spd);
  arcGauge(ctx, 180, y0 + 150, 100, rv == null ? 0 : (rv / 8000) * 100, C.amber, 'RPM', rv == null ? '--' : Math.round(rv), '');
  arcGauge(ctx, 420, y0 + 150, 100, sv == null ? 0 : (sv / 200) * 100, C.cyan, 'SPEED', sv == null ? '--' : Math.round(sv), (spd && spd.units) || '');
  txt(ctx, 'VIN ' + (o.vin || '--'), 36, h - 24, { size: 16, color: C.dim, mono: true });
  const rest = o.pids.filter((p) => p !== rpm && p !== spd).slice(0, 5);
  rest.forEach((p, i) => {
    const y = y0 + 300 + i * 30;
    txt(ctx, fit(ctx, p.name || ('PID ' + p.pid), 330, 18), 40, y, { size: 18, color: C.dim });
    txt(ctx, `${p.last_value != null ? p.last_value : '--'} ${p.units || ''}`, w - 40, y, { size: 18, align: 'right', mono: true });
  });
}

// ---- Gunner station (1024x640) -----------------------------------------------
// Attract screen for the Perimeter Defense game; the button starts it (game.js).
// Top-down glyphs of the three attack bots: scanner, botnet node, rogue AI.
function botGlyph(ctx, x, y, kind, t, s = 1) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s, s);
  const spin = t * 9 + x * 0.05;
  if (kind === 0) {
    ctx.strokeStyle = 'rgba(190,205,220,0.85)'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(-18, -14); ctx.lineTo(18, 14); ctx.moveTo(18, -14); ctx.lineTo(-18, 14); ctx.stroke();
    for (const [rx, ry] of [[-18, -14], [18, -14], [-18, 14], [18, 14]]) {
      ctx.save(); ctx.translate(rx, ry); ctx.rotate(spin * (rx > 0 ? 1 : -1));
      ctx.beginPath(); ctx.moveTo(-9, 0); ctx.lineTo(9, 0); ctx.stroke(); ctx.restore();
    }
    ctx.fillStyle = '#5d6672';
    ctx.beginPath(); ctx.ellipse(0, 0, 11, 8, 0, 0, 7); ctx.fill();
    ctx.fillStyle = '#ff2a1a';
    ctx.beginPath(); ctx.arc(0, 4, 3.6, 0, 7); ctx.fill();
  } else if (kind === 1) {
    ctx.strokeStyle = 'rgba(190,205,220,0.85)'; ctx.lineWidth = 3;
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4 + t * 0.4;
      ctx.beginPath(); ctx.moveTo(Math.cos(a) * 11, Math.sin(a) * 11); ctx.lineTo(Math.cos(a) * 22, Math.sin(a) * 22); ctx.stroke();
    }
    ctx.fillStyle = '#69727e';
    ctx.beginPath(); ctx.arc(0, 0, 11, 0, 7); ctx.fill();
    ctx.strokeStyle = '#c4202c'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(0, 0, 17, spin * 0.15, spin * 0.15 + 4.2); ctx.stroke();
    ctx.fillStyle = '#ff2a1a';
    ctx.beginPath(); ctx.arc(0, 0, 4.5, 0, 7); ctx.fill();
  } else {
    ctx.strokeStyle = '#ff4fd8'; ctx.lineWidth = 5;
    ctx.beginPath(); ctx.arc(0, 0, 22, t * 0.8, t * 0.8 + 4); ctx.stroke();
    ctx.strokeStyle = 'rgba(200,210,225,0.9)'; ctx.lineWidth = 4;
    ctx.beginPath(); ctx.arc(0, 0, 16, -t * 1.2, -t * 1.2 + 3.4); ctx.stroke();
    ctx.fillStyle = '#ff8a2a';
    ctx.beginPath(); ctx.arc(0, 0, 9, 0, 7); ctx.fill();
    ctx.fillStyle = '#ff2a1a';
    ctx.beginPath(); ctx.arc(0, 0, 4, 0, 7); ctx.fill();
  }
  ctx.restore();
}
export function drawGunner(ctx, w, h, E) {
  const { ui, t } = E;
  bg(ctx, w, h, 'GUNNER STATION', 'IPS TURRET', C.magenta, 30);
  // radar: threats creeping in toward the firewall at the centre
  const rx = w / 2;
  const ry = 205;
  ctx.strokeStyle = 'rgba(55,230,255,0.28)'; ctx.lineWidth = 2;
  for (const r of [40, 80, 120]) { ctx.beginPath(); ctx.arc(rx, ry, r, 0, 7); ctx.stroke(); }
  ctx.beginPath(); ctx.moveTo(rx - 130, ry); ctx.lineTo(rx + 130, ry); ctx.moveTo(rx, ry - 130); ctx.lineTo(rx, ry + 130); ctx.stroke();
  const sw = (t * 1.2) % (Math.PI * 2);
  const grad = ctx.createConicGradient ? ctx.createConicGradient(sw, rx, ry) : null;
  if (grad) {
    grad.addColorStop(0, 'rgba(55,230,255,0.35)');
    grad.addColorStop(0.12, 'rgba(55,230,255,0)');
    grad.addColorStop(1, 'rgba(55,230,255,0)');
    ctx.fillStyle = grad;
    ctx.beginPath(); ctx.arc(rx, ry, 120, 0, 7); ctx.fill();
  }
  ctx.strokeStyle = C.cyan; ctx.lineWidth = 4;
  ctx.beginPath(); ctx.arc(rx, ry, 14, 0, 7); ctx.stroke();
  for (let i = 0; i < 7; i++) {
    const a = i * 0.9 + 0.4;
    const k = (t * 0.12 + i * 0.37) % 1;
    const d = 125 - k * 100;
    ctx.fillStyle = i % 3 === 2 ? C.magenta : i % 2 ? C.amber : C.red;
    ctx.beginPath(); ctx.arc(rx + Math.cos(a) * d, ry + Math.sin(a) * d, 4.5, 0, 7); ctx.fill();
  }
  // the three bot types, flanking the radar
  botGlyph(ctx, 150, 120, 0, t, 1.5);
  botGlyph(ctx, 150, 205, 1, t, 1.5);
  botGlyph(ctx, 150, 290, 2, t, 1.5);
  txt(ctx, 'SCANNER', 215, 126, { size: 22, color: C.dim, mono: true });
  txt(ctx, 'BOTNET NODE', 215, 211, { size: 22, color: C.dim, mono: true });
  txt(ctx, 'ROGUE AI', 215, 296, { size: 22, color: C.dim, mono: true });
  txt(ctx, 'PERIMETER DEFENSE', w / 2, 375, { size: 62, align: 'center', color: C.cyan, glow: 14, spacing: 6, weight: '800' });
  const hi = ui.swarmHi || 0;
  const who = hi && ui.swarmHiName ? '  ' + ui.swarmHiName : '';
  txt(ctx, 'HIGH SCORE  ' + String(hi).padStart(6, '0') + who, w / 2, 418, { size: 28, align: 'center', mono: true, color: C.amber, glow: 6 });
  const on = Math.sin(t * 4) > 0;
  btn(ctx, E, w / 2 - 230, 440, 460, 80, 'MAN THE TURRET', on, () => { if (ui.startGame) ui.startGame(); },
    '<b>Perimeter Defense</b><br>Click to take the turret and stop the AI attack.<br><span>Esc leaves the turret.</span>', 36, C.magenta);
  txt(ctx, 'Mouse or arrows to aim \u00b7 Space or click to fire \u00b7 P pause \u00b7 Esc leave', w / 2, 568, { size: 22, align: 'center', color: C.dim });
  txt(ctx, 'Stop the bots before they breach the firewall.', w / 2, 602, { size: 22, align: 'center', color: C.dim });
}
// ---- Comms ----------------------------------------------------------------
export const PING_TARGETS = ['8.8.8.8', '1.1.1.1', '9.9.9.9', 'cloudflare.com'];

export function drawComms(ctx, w, h, E) {
  const { d, ui, t } = E;
  const y0 = bg(ctx, w, h, 'COMMS', 'SUBSPACE PING', C.green);
  const sel = ((ui.pingSel % PING_TARGETS.length) + PING_TARGETS.length) % PING_TARGETS.length;
  const p = d.s.action && d.s.action.ping;
  const running = (p && p.status === 'running') || (d.s.action && d.s.action.busy);

  // target selector
  const bw = (w - 80 - 3 * 12) / 4;
  PING_TARGETS.forEach((tg, i) => btn(ctx, E, 40 + i * (bw + 12), y0 + 6, bw, 56, tg, sel === i,
    () => { ui.pingSel = i; }, `<b>Ping target</b><br>${tg}`, 23, C.green));
  // ping button
  btn(ctx, E, 40, y0 + 84, 230, 70, running ? 'PINGING\u2026' : 'PING', running, () => {
    if (!running && E.act) E.act.ping(PING_TARGETS[sel]);
  }, `<b>Ping</b><br>Send 4 pings from the router to ${PING_TARGETS[sel]}.`, 30, C.green);
  txt(ctx, fit(ctx, PING_TARGETS[sel], w - 460, 36, { mono: true }), 300, y0 + 132, { size: 36, mono: true, color: C.cyan, glow: 10, weight: '700' });
  if (running) {
    const k = (t * 1.4) % 1;
    for (let i = 0; i < 3; i++) {
      const r = ((k + i / 3) % 1) * 60;
      ctx.strokeStyle = `rgba(61,255,154,${1 - r / 60})`; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(w - 100, y0 + 119, r, 0, 7); ctx.stroke();
    }
  }

  // last result
  const ry = y0 + 200;
  if (p && p.ts && !running) {
    const ok = p.rx != null ? p.rx > 0 : p.status === 'done';
    kv(ctx, 40, ry, 'RESULT', p.status === 'error' ? 'ERROR' : (ok ? 'ECHO RECEIVED' : 'NO REPLY'), ok ? C.green : C.red, 420);
    kv(ctx, 500, ry, 'HOST', p.host || '--', C.white, 440);
    kv(ctx, 40, ry + 80, 'LOSS', p.loss != null ? p.loss + ' %' : '--', p.loss > 0 ? C.amber : C.white, 200);
    kv(ctx, 280, ry + 80, 'AVG', p.avg != null ? p.avg + ' ms' : '--', C.cyan, 200);
    kv(ctx, 520, ry + 80, 'MIN / MAX', p.min != null ? `${p.min} / ${p.max} ms` : '--', C.white, 400);
    txt(ctx, `${p.rx != null ? p.rx : '-'} / ${p.tx != null ? p.tx : '-'} PACKETS`, 40, ry + 190, { size: 22, color: C.dim, mono: true, spacing: 2 });
  } else if (!running) {
    txt(ctx, 'Pick a target and press PING.', 40, ry + 30, { size: 24, color: C.dim });
  }
  const wan = d.wan();
  txt(ctx, 'UPLINK ' + (wan.state ? String(wan.state).toUpperCase() : '--'), 40, h - 24, { size: 22, color: stateColor(wan.state), spacing: 3, glow: 8 });
}

// ---- Overhead banner ---------------------------------------------------------
export function drawBanner(ctx, w, h, E) {
  const { d, t } = E;
  ctx.fillStyle = '#02080d'; ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(55,230,255,0.4)'; ctx.lineWidth = 3; ctx.strokeRect(6, 6, w - 12, h - 12);
  const id = d.ident();
  txt(ctx, (id.name || id.model || 'ROUTER').toString().toUpperCase(), 36, 54, { size: 44, color: C.cyan, glow: 14, spacing: 6, weight: '700' });
  txt(ctx, `${id.model || ''}  ${id.fw ? 'FW ' + id.fw : ''}  ${id.serial ? 'S/N ' + id.serial : ''}`, 36, 96, { size: 20, color: C.dim, mono: true, spacing: 1 });
  const sys = d.sys();
  const date = sys.time ? new Date(sys.time * 1000) : null;
  txt(ctx, date ? date.toISOString().substr(11, 8) + ' ZULU' : '--:--:--', w - 36, 54, { size: 44, align: 'right', mono: true, glow: 12, weight: '700' });
  txt(ctx, 'MISSION ELAPSED ' + fmtDuration(sys.uptime), w - 36, 96, { size: 20, align: 'right', color: C.dim, mono: true, spacing: 2 });
  const worst = d.worst();
  const warns = d.warnings;
  let msg = d.everOk ? 'ALL SYSTEMS NOMINAL' : 'AWAITING TELEMETRY';
  let col = d.everOk ? C.green : C.amber;
  if (worst >= 1) {
    const top = warns.filter((x) => x.lvl === worst);
    msg = top.map((x) => x.msg).join('   \u2022   ');
    col = worst >= 2 ? C.red : C.amber;
  } else if (worst === 0) { msg = warns.map((x) => x.msg).join('   \u2022   '); col = C.cyan; }
  if (!d.ok && d.everOk) { msg = 'TELEMETRY LINK LOST'; col = C.red; }
  const blink = worst >= 1 && !E.ui.ack ? (Math.sin(t * 8) > 0 ? 1 : 0.35) : 1;
  ctx.globalAlpha = blink;
  txt(ctx, fit(ctx, msg, w - 72, 34), w / 2, h - 40, { size: 34, align: 'center', color: col, glow: 16, spacing: 6, weight: '700' });
  ctx.globalAlpha = 1;
}

// ---- GPIO ---------------------------------------------------------------------
export function drawGpio(ctx, w, h, E) {
  const { d, t } = E;
  const y0 = bg(ctx, w, h, 'GPIO', 'DISCRETE I/O', C.green);
  const g = d.gpio();
  if (!g) { nodata(ctx, w, h, 'NO GPIO DATA', ''); return; }
  const keys = Object.keys(g).sort();
  const cols = 2;
  const per = Math.ceil(keys.length / cols);
  const rowH = Math.min(64, (h - y0 - 30) / per);
  const fs = clamp(rowH * 0.5, 21, 30);
  keys.forEach((k, i) => {
    const c = Math.floor(i / per);
    const r = i % per;
    const x = 40 + c * ((w - 80) / cols);
    const y = y0 + 22 + r * rowH;
    const on = Number(g[k]) === 1;
    const isAlarm = /RED/.test(k);
    const col = isAlarm ? C.red : /GRN|GREEN/.test(k) ? C.green : C.cyan;
    ctx.fillStyle = on ? col : '#12262f';
    ctx.shadowColor = col; ctx.shadowBlur = on ? 14 : 0;
    ctx.beginPath(); ctx.arc(x + 12, y - fs * 0.35, fs * 0.42, 0, 7); ctx.fill(); ctx.shadowBlur = 0;
    txt(ctx, fit(ctx, k.replace(/_/g, ' '), (w - 80) / cols - 90, fs, { mono: true }), x + 34, y, { size: fs, color: on ? C.white : C.dim, mono: true });
    txt(ctx, on ? 'ON' : 'OFF', x + (w - 80) / cols - 30, y, { size: fs, color: on ? col : C.dim, mono: true, align: 'right', weight: '700' });
  });
  void t;
}

// ---- Small numeric readout under each 3D gauge ----------------------------------------------
export function drawReadout(ctx, w, h, E, spec) {
  ctx.fillStyle = '#02080d'; ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(55,230,255,0.35)'; ctx.lineWidth = 2; ctx.strokeRect(2, 2, w - 4, h - 4);
  txt(ctx, spec.text(E), w / 2, h * 0.68, { size: h * 0.55, align: 'center', color: spec.color(E), mono: true, glow: 10, weight: '700' });
}

// ---- Screen wrapper ------------------------------------------------------------
export class Screen {
  constructor(w, h, draw, fps = 6, opts = {}) {
    this.w = w;
    this.h = h;
    this.k = opts.scale || 1;
    this.canvas = makeCanvas(Math.round(w * this.k), Math.round(h * this.k));
    this.ctx = this.canvas.getContext('2d');
    this.draw = draw;
    this.fps = fps;
    this.last = -1;
    this.power = 0;
    this.delay = opts.delay || 0;
    this.boost = opts.boost || 1.0;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 8;
    this.material = new THREE.MeshBasicMaterial({ map: this.texture, toneMapped: false });
    this.material.color.setScalar(this.boost);
    this.dim = 1;
    this.minPx = opts.minPx || 21;
    this.hots = [];   // clickable areas from the last draw, in design units
  }

  // The on-screen control under a texture coordinate, or null.
  // mode 'press' looks for click handlers, 'wheel' for scroll handlers.
  hotAt(uv, mode = 'press') {
    if (!uv) return null;
    const x = uv.x * this.w;
    const y = (1 - uv.y) * this.h;
    for (let i = this.hots.length - 1; i >= 0; i--) {
      const s = this.hots[i];
      if (x < s.x || x > s.x + s.w || y < s.y || y > s.y + s.h) continue;
      if (mode === 'wheel' ? s.onWheel : s.onPress) return s;
    }
    return null;
  }

  update(t, dt, E, boot) {
    // boot sequence: each screen flickers on after its own delay
    const bt = boot - this.delay;
    const target = bt <= 0 ? 0 : clamp(bt / 0.8, 0, 1);
    this.power = target < 1 ? target * (0.55 + 0.45 * Math.sin(bt * 60) ** 2) : 1;
    const interval = 1 / this.fps;
    if (t - this.last < interval && this.power >= 1) return;
    this.last = t;
    const c = this.ctx;
    c.save();
    c.setTransform(this.k, 0, 0, this.k, 0, 0);
    c.clearRect(0, 0, this.w, this.h);
    if (this.power > 0.02) {
      const hots = [];
      const hot = (x, y, w, h, o) => hots.push({ x, y, w, h, ...o });
      MIN_PX = this.minPx;
      try {
        this.draw(c, this.w, this.h, { ...E, t, hot });
      } finally {
        MIN_PX = 21;
      }
      this.hots = hots;
      // scanlines + vignette
      c.fillStyle = 'rgba(0,0,0,0.07)';
      for (let y = 0; y < this.h; y += 4) c.fillRect(0, y, this.w, 1);
      const vg = c.createRadialGradient(this.w / 2, this.h / 2, this.h * 0.35, this.w / 2, this.h / 2, this.w * 0.75);
      vg.addColorStop(0, 'rgba(0,0,0,0)');
      vg.addColorStop(1, 'rgba(0,0,0,0.22)');
      c.fillStyle = vg;
      c.fillRect(0, 0, this.w, this.h);
    }
    if (this.power < 1) {
      c.fillStyle = `rgba(0,0,0,${1 - this.power})`;
      c.fillRect(0, 0, this.w, this.h);
    }
    c.restore();
    this.texture.needsUpdate = true;
  }

  setBrightness(v) { this.material.color.setScalar(this.boost * v); }
}
