// Telemetry: polls /api/state, keeps short histories and derives warnings.
import { clamp, parseNum } from './util.js';

const HIST = 90;

export class Data {
  constructor() {
    this.s = {};            // latest snapshot from the router
    this.ok = false;        // last poll worked
    this.everOk = false;
    this.lastOk = 0;
    this.hist = {};
    this.warnings = [];
    this.pollMs = 1500;
    this.onUpdate = null;
  }

  start() {
    const loop = async () => {
      await this.poll();
      setTimeout(loop, this.pollMs);
    };
    loop();
  }

  async poll() {
    try {
      const r = await fetch('api/state', { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const s = await r.json();
      if (!s || !s.ts) throw new Error('empty');
      this.s = s;
      this.ok = true;
      this.everOk = true;
      this.lastOk = performance.now();
      this.ingest();
      if (this.onUpdate) this.onUpdate(this);
    } catch (e) {
      this.ok = false;
    }
  }

  push(key, v, n = HIST) {
    if (v == null || isNaN(v)) return; // no sample: leave a gap, never invent one
    const a = this.hist[key] || (this.hist[key] = []);
    a.push(v);
    if (a.length > n) a.shift();
  }

  h(key) { return this.hist[key] || []; }

  ingest() {
    const s = this.s;
    this.push('cpu', this.cpuPct());
    this.push('mem', this.memPct());
    this.push('temp', this.temp());
    let rx = 0;
    let tx = 0;
    let have = false;
    for (const d of this.devices()) {
      if (d.rx_bps != null) this.push('rx:' + d.id, d.rx_bps / 1e6);
      if (d.tx_bps != null) this.push('tx:' + d.id, d.tx_bps / 1e6);
      this.push('sig:' + d.id, d.signal);
      if (d.rx_bps != null || d.tx_bps != null) have = true;
      rx += d.rx_bps || 0;
      tx += d.tx_bps || 0;
    }
    if (have) { this.push('rxAll', rx / 1e6); this.push('txAll', tx / 1e6); }
    this.computeWarnings();
    void s;
  }

  // ---- accessors -------------------------------------------------------
  ident() { return this.s.slow || {}; }
  sys() { return this.s.system || {}; }
  wan() { return this.s.wan || { devices: [] }; }
  devices() { return (this.s.wan && this.s.wan.devices) || []; }
  eth() { return this.s.eth || []; }
  wifi() { return this.s.wifi || { clients: [], radios: [] }; }
  vpn() { return this.s.vpn || []; }
  gpio() { return this.s.gpio || null; }
  obd() { return this.s.obd || null; }
  gps() { return this.s.gps || null; }
  misc() { return this.s.misc || {}; }

  primary() {
    const id = this.wan().primary;
    return this.devices().find((d) => d.id === id) || null;
  }

  // Aggregate current throughput in bits per second.
  // null when no device has reported a rate yet (rates need two samples)
  throughput() {
    let rx = null;
    let tx = null;
    for (const d of this.devices()) {
      if (d.rx_bps != null) rx = (rx || 0) + d.rx_bps;
      if (d.tx_bps != null) tx = (tx || 0) + d.tx_bps;
    }
    return { rx, tx };
  }

  cpuPct() {
    const c = this.sys().cpu;
    if (!c || [c.user, c.nice, c.system].every((x) => x == null)) return null;
    const parts = [c.user, c.nice, c.system].map((x) => (x == null ? 0 : x));
    const sum = parts[0] + parts[1] + parts[2];
    // The tree reports fractions (0..1) on some builds and percent on others.
    return clamp(parts.every((x) => x <= 1) ? sum * 100 : sum, 0, 100);
  }

  memPct() {
    const m = this.sys().mem;
    if (!m || !m.total) return null;
    return clamp((1 - m.available / m.total) * 100, 0, 100);
  }

  diskPct() {
    const d = this.sys().disk;
    if (!d || !d.total) return null;
    return clamp((1 - d.free / d.total) * 100, 0, 100);
  }

  temp() { return this.sys().temperature; }

  // Best single "signal" number 0..100 for the cockpit gauge.
  signalPct() {
    const p = this.primary();
    if (p && p.signal != null) return clamp(p.signal, 0, 100);
    const v = this.sys().wan_signal_strength;
    return v == null ? null : clamp(v, 0, 100);
  }

  obdPid(re) {
    const o = this.obd();
    if (!o || !o.pids) return null;
    return o.pids.find((p) => re.test(String(p.name || ''))) || null;
  }

  computeWarnings() {
    const w = [];
    const wan = this.wan();
    const devs = this.devices();
    if (devs.length && !devs.some((d) => d.connection_state === 'connected')) {
      w.push({ lvl: 2, id: 'wan', msg: 'NO WAN LINK' });
    } else if (wan.state && wan.state !== 'connected' && devs.length) {
      w.push({ lvl: 1, id: 'wan', msg: 'WAN ' + String(wan.state).toUpperCase() });
    }
    const t = this.temp();
    if (t != null && t >= 90) w.push({ lvl: 2, id: 'temp', msg: 'CORE TEMP CRITICAL' });
    else if (t != null && t >= 80) w.push({ lvl: 1, id: 'temp', msg: 'CORE TEMP HIGH' });
    if (this.memPct() != null && this.memPct() >= 92) w.push({ lvl: 1, id: 'mem', msg: 'MEMORY LOW' });
    const dp = this.diskPct();
    if (dp != null && dp >= 92) w.push({ lvl: 1, id: 'disk', msg: 'STORAGE FULL' });
    for (const v of this.vpn()) {
      if (v.enabled && v.state !== 'up') w.push({ lvl: 1, id: 'vpn:' + v.name, msg: 'VPN ' + (v.name || '?') + ' ' + String(v.state || 'down').toUpperCase() });
    }
    const g = this.gps();
    if (g && !g.lock) w.push({ lvl: 0, id: 'gps', msg: 'GPS NO FIX' });
    this.warnings = w;
  }

  worst() {
    let m = -1;
    for (const w of this.warnings) m = Math.max(m, w.lvl);
    return m; // -1 nominal, 0 info, 1 caution, 2 warning
  }

  // WAN device speed -> starfield velocity (log scaled, 0..1).
  warpFromThroughput() {
    const { rx, tx } = this.throughput();
    if (rx == null && tx == null) return 0;
    const mbps = ((rx || 0) + (tx || 0)) / 1e6;
    return clamp(Math.log10(1 + mbps) / Math.log10(1 + 600), 0, 1);
  }

  parseSignal(v) { return parseNum(v); }
}
