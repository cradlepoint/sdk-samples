// AI attack bots flying past the cockpit windows, in squads. They are only
// scenery: they do not reflect router data. Squads cross in three ways:
// fly-bys from ahead, overtakers that come up from behind, and crossers that
// sweep across the front. Every path keeps clear of the hull.
import * as THREE from 'three';
import { createBot } from './bots.js';

const EYE_Y = 1.25;
// no bot comes closer than this to the cockpit's fore-aft axis while it is
// alongside the cabin; bots are up to ~4 units across, the hull ~2.6 in radius
const CLEAR_R = 14;
const CLEAR_Z0 = 40; // full clearance within this distance fore and aft
const CLEAR_Z1 = 90; // no push beyond this
const _dir = new THREE.Vector2();
const rand = (a, b) => a + Math.random() * (b - a);

// [kinds in the squad]
const SQUADS = [[0, 0, 0], [0, 0, 0, 0], [0, 0], [1], [1, 1], [0, 0, 0, 0, 0], [2], [0, 1, 0], [1, 0, 0]];

export class BotFleet {
  constructor(scene, opts = {}) {
    this.group = new THREE.Group();
    scene.add(this.group);
    this.count = opts.squads || 7;
    this.squads = [];
    const used = new Set();
    for (let i = 0; i < this.count; i++) {
      let si;
      do { si = (Math.random() * SQUADS.length) | 0; } while (used.has(si) && used.size < SQUADS.length);
      used.add(si);
      this.squads.push(this._makeSquad(SQUADS[si], i));
    }
  }

  _makeSquad(kinds, idx) {
    const s = { members: [], wait: 0, active: false, pos: new THREE.Vector3(), v: new THREE.Vector3(), mode: 0, weave: 0, wf: 1, wp: 0, side: new THREE.Vector3(1, 0, 0), t: 0 };
    kinds.forEach((k, i) => {
      const bot = createBot(k);
      const big = k === 2;
      bot.root.scale.setScalar(big ? 4.2 : rand(3.2, 4.0));
      bot.root.visible = false;
      this.group.add(bot.root);
      // V formation: leader first, wingmen stepping back and out
      const rank = Math.ceil(i / 2);
      const sgn = i % 2 ? 1 : -1;
      s.members.push({ bot, off: new THREE.Vector3(i ? sgn * rank * 10 : 0, i ? rand(-2, 2) : 0, i ? -rank * 8 : 0), last: new THREE.Vector3(), bank: 0, phase: rand(0, 6.28) });
    });
    this._reset(s, idx < 3); // a few start already in view
    return s;
  }

  _reset(s, inView) {
    const r = Math.random();
    s.mode = r < 0.55 ? 0 : r < 0.8 ? 1 : 2;
    const speedBase = s.members.some((m) => m.bot.kind === 2) ? 0.6 : 1;
    // lateral distance from the cockpit axis, clear of the hull and windows' sills
    const ang = rand(0, Math.PI * 2);
    const rad = rand(11, 42);
    let x = Math.cos(ang) * rad;
    let y = EYE_Y + Math.sin(ang) * rad * 0.6;
    if (s.mode === 0) { s.pos.set(x, y, -rand(300, 420)); s.v.set(rand(-1.5, 1.5), rand(-0.5, 0.5), rand(26, 48) * speedBase); }
    else if (s.mode === 1) { s.pos.set(x, y, rand(110, 150)); s.v.set(rand(-1.5, 1.5), rand(-0.5, 0.5), -rand(55, 80) * speedBase); }
    else {
      const dir = Math.random() < 0.5 ? 1 : -1;
      x = -dir * rand(170, 220);
      y = EYE_Y + rand(-18, 34);
      s.pos.set(x, y, -rand(35, 130));
      s.v.set(dir * rand(30, 50) * speedBase, rand(-0.8, 0.8), rand(-1, 3));
    }
    s.weave = rand(0.5, 2.2);
    s.wf = rand(0.5, 1.4);
    s.wp = rand(0, 6.28);
    s.t = 0;
    if (inView && s.mode === 0) s.pos.z = -rand(30, 140);
    s.wait = inView ? 0 : rand(2, 16);
    s.active = false;
    s.members.forEach((m) => { m.bot.root.visible = false; m.first = true; });
  }

  update(dt, speed01, t) {
    const boost = 1 + speed01 * 0.9;
    for (const s of this.squads) {
      if (!s.active) {
        s.wait -= dt;
        if (s.wait > 0) continue;
        s.active = true;
      }
      s.t += dt;
      s.pos.addScaledVector(s.v, dt * boost);
      let gone = true;
      for (const m of s.members) {
        const root = m.bot.root;
        // gentle weave across the path, a little different for each wingman
        const w = Math.sin(s.t * s.wf + s.wp + m.phase * 0.4) * s.weave;
        const w2 = Math.cos(s.t * s.wf * 0.8 + s.wp + m.phase) * s.weave * 0.5;
        let nx = s.pos.x + m.off.x + (s.mode === 2 ? 0 : w);
        let ny = s.pos.y + m.off.y + w2;
        const nz = s.pos.z + m.off.z + (s.mode === 2 ? w * 2 : 0);
        // wingman offsets, drift and weave can carry a bot across the axis:
        // push it out radially near the cabin, easing off with distance along z
        const az = Math.abs(nz);
        if (s.mode !== 2 && az < CLEAR_Z1) { // crossers already pass well ahead
          const k = az <= CLEAR_Z0 ? 1 : 1 - (az - CLEAR_Z0) / (CLEAR_Z1 - CLEAR_Z0);
          const minR = CLEAR_R * k * k * (3 - 2 * k);
          _dir.set(nx, ny - EYE_Y);
          const d = _dir.length();
          if (d < minR) {
            if (d < 1e-3) _dir.set(s.pos.x || 1, s.pos.y - EYE_Y);
            _dir.normalize().multiplyScalar(minR);
            nx = _dir.x;
            ny = EYE_Y + _dir.y;
          }
        }
        if (m.first) { m.last.set(nx, ny, nz); m.first = false; root.visible = true; }
        const dx = nx - m.last.x;
        const dy = ny - m.last.y;
        const dz = nz - m.last.z;
        m.last.set(nx, ny, nz);
        root.position.set(nx, ny, nz);
        if (dx * dx + dy * dy + dz * dz > 1e-8) {
          root.lookAt(nx + dx * 20, ny + dy * 20, nz + dz * 20);
          const bank = THREE.MathUtils.clamp((s.mode === 2 ? dz : dx) / Math.max(dt, 1e-3) * 0.02, -0.7, 0.7);
          m.bank += (bank - m.bank) * Math.min(1, dt * 3);
          root.rotateZ(m.bank);
        }
        m.bot.update(dt, t);
        if (Math.abs(nx) < 330 && nz > -460 && nz < 190 && Math.abs(ny) < 180) gone = false;
      }
      if (gone) this._reset(s, false);
    }
  }
}
