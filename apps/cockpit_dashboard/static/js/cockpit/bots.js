// The AI attack bots: three physically shaded robot models, built once from
// procedural geometry and textures (no image or model files), then cloned.
// Used by the Perimeter Defense game (game.js) and by the bots that fly past
// the cockpit windows (fleet.js).
//
// Models face +z, so Object3D.lookAt(target) points the front (the red eye) at it.
// Static parts are merged into one mesh per material, so a bot is a handful of
// draw calls; only the rotors, rings and plates are separate so they can spin.
import * as THREE from 'three';
import { makeCanvas, rng } from './util.js';

export const BOT_KINDS = [
  { id: 'scanner', name: 'SCANNER BOT', radius: 1.0 },
  { id: 'crawler', name: 'BOTNET NODE', radius: 1.0 },
  { id: 'rogue', name: 'ROGUE AI', radius: 1.5 },
];

// ------------------------------------------------------------------ textures
// Riveted armour panels with scratches and grime: colour, height and roughness
// maps drawn together so the seams line up in all three.
function panelMaps() {
  const S = 512;
  const r = rng(4242);
  const cv = [makeCanvas(S, S), makeCanvas(S, S), makeCanvas(S, S)];
  const [c, h, g] = cv.map((x) => x.getContext('2d'));
  c.fillStyle = '#585e66'; c.fillRect(0, 0, S, S);
  h.fillStyle = '#808080'; h.fillRect(0, 0, S, S);
  g.fillStyle = '#707070'; g.fillRect(0, 0, S, S);
  const panels = [];
  const split = (x, y, w, hh, d) => {
    if (d >= 3 || (d >= 1 && r() < 0.22)) { panels.push([x, y, w, hh]); return; }
    if (w >= hh) { const k = w * (0.35 + r() * 0.3); split(x, y, k, hh, d + 1); split(x + k, y, w - k, hh, d + 1); }
    else { const k = hh * (0.35 + r() * 0.3); split(x, y, w, k, d + 1); split(x, y + k, w, hh - k, d + 1); }
  };
  split(0, 0, S, S, 0);
  for (const [x, y, w, hh] of panels) {
    const tone = 78 + ((r() * 46) | 0);
    c.fillStyle = `rgb(${tone},${tone + 3},${tone + 9})`;
    c.fillRect(x, y, w, hh);
    const rough = 70 + ((r() * 110) | 0);
    g.fillStyle = `rgb(${rough},${rough},${rough})`;
    g.fillRect(x, y, w, hh);
    const lift = 118 + ((r() * 22) | 0);
    h.fillStyle = `rgb(${lift},${lift},${lift})`;
    h.fillRect(x, y, w, hh);
    // seam: a dark groove with a thin highlight beside it
    h.strokeStyle = '#141414'; h.lineWidth = 5; h.strokeRect(x + 2.5, y + 2.5, w - 5, hh - 5);
    h.strokeStyle = '#c8c8c8'; h.lineWidth = 1.5; h.strokeRect(x + 6.5, y + 6.5, w - 13, hh - 13);
    c.strokeStyle = '#0b0d10'; c.lineWidth = 4; c.strokeRect(x + 2.5, y + 2.5, w - 5, hh - 5);
    g.strokeStyle = '#d8d8d8'; g.lineWidth = 4; g.strokeRect(x + 2.5, y + 2.5, w - 5, hh - 5);
    // rivets
    if (w > 50 && hh > 50) {
      for (const [rx, ry] of [[x + 14, y + 14], [x + w - 14, y + 14], [x + 14, y + hh - 14], [x + w - 14, y + hh - 14]]) {
        h.fillStyle = '#f0f0f0'; h.beginPath(); h.arc(rx, ry, 3.4, 0, 7); h.fill();
        c.fillStyle = '#9aa2ac'; c.beginPath(); c.arc(rx, ry, 2.4, 0, 7); c.fill();
      }
    }
  }
  // scratches
  for (let i = 0; i < 220; i++) {
    const x = r() * S, y = r() * S, a = r() * 6.283, l = 8 + r() * 46;
    const x2 = x + Math.cos(a) * l, y2 = y + Math.sin(a) * l;
    c.strokeStyle = `rgba(190,200,210,${0.1 + r() * 0.2})`; c.lineWidth = 0.8;
    c.beginPath(); c.moveTo(x, y); c.lineTo(x2, y2); c.stroke();
    h.strokeStyle = 'rgba(40,40,40,0.5)'; h.lineWidth = 0.8;
    h.beginPath(); h.moveTo(x, y); h.lineTo(x2, y2); h.stroke();
    g.strokeStyle = 'rgba(30,30,30,0.6)'; g.lineWidth = 1;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x2, y2); g.stroke();
  }
  // grime
  for (let i = 0; i < 26; i++) {
    const x = r() * S, y = r() * S, rad = 22 + r() * 60;
    for (const [ctx, col] of [[c, '0,0,0'], [g, '255,255,255']]) {
      const gr = ctx.createRadialGradient(x, y, 0, x, y, rad);
      gr.addColorStop(0, `rgba(${col},${0.16 + r() * 0.16})`);
      gr.addColorStop(1, `rgba(${col},0)`);
      ctx.fillStyle = gr; ctx.fillRect(x - rad, y - rad, rad * 2, rad * 2);
    }
  }
  const tex = cv.map((x, i) => {
    const t = new THREE.CanvasTexture(x);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 4;
    if (i === 0) t.colorSpace = THREE.SRGBColorSpace;
    return t;
  });
  return { color: tex[0], height: tex[1], rough: tex[2] };
}

let GLOW_TEX = null;
// soft round glow shared by sprites, spark points and flashes
export function glowTexture() {
  if (GLOW_TEX) return GLOW_TEX;
  const cv = makeCanvas(128, 128);
  const x = cv.getContext('2d');
  const gr = x.createRadialGradient(64, 64, 0, 64, 64, 64);
  gr.addColorStop(0, 'rgba(255,255,255,1)');
  gr.addColorStop(0.12, 'rgba(255,255,255,0.75)');
  gr.addColorStop(0.4, 'rgba(255,255,255,0.18)');
  gr.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = gr;
  x.fillRect(0, 0, 128, 128);
  GLOW_TEX = new THREE.CanvasTexture(cv);
  GLOW_TEX.colorSpace = THREE.SRGBColorSpace;
  return GLOW_TEX;
}

// ------------------------------------------------------------------ materials
let KIT = null;
export function botKit() {
  if (KIT) return KIT;
  const T = panelMaps();
  const metal = (color, extra = {}) => new THREE.MeshStandardMaterial({
    color, map: T.color, bumpMap: T.height, bumpScale: 2.2, roughnessMap: T.rough, roughness: 1, metalness: 0.55, envMapIntensity: 2.2, ...extra,
  });
  const glowSprite = (hex, k) => new THREE.SpriteMaterial({
    map: glowTexture(), color: new THREE.Color(hex).multiplyScalar(k), blending: THREE.AdditiveBlending,
    depthWrite: false, transparent: true, toneMapped: false, fog: false,
  });
  KIT = {
    maps: T,
    armor: metal(0xd8dde4),
    armorDark: metal(0x7d8590, { roughness: 0.9 }),
    armorShell: metal(0xb9c0c9, { side: THREE.DoubleSide }),
    armorFlat: metal(0x9aa3ae, { flatShading: true }),
    paint: new THREE.MeshPhysicalMaterial({
      color: 0x8c1018, map: T.color, bumpMap: T.height, bumpScale: 1.4, metalness: 0.55, roughness: 0.4,
      clearcoat: 1, clearcoatRoughness: 0.12, envMapIntensity: 2.2,
    }),
    carbon: new THREE.MeshStandardMaterial({ color: 0x1b1e23, map: T.color, bumpMap: T.height, bumpScale: 1.2, metalness: 0.35, roughness: 0.55, envMapIntensity: 1.8 }),
    lens: new THREE.MeshPhysicalMaterial({ color: 0x050608, metalness: 0.2, roughness: 0.05, clearcoat: 1, clearcoatRoughness: 0.03, envMapIntensity: 3 }),
    blur: new THREE.MeshBasicMaterial({ color: 0xa8b4c2, transparent: true, opacity: 0.1, side: THREE.DoubleSide, depthWrite: false }),
    eye: new THREE.MeshBasicMaterial({ color: new THREE.Color(0xff2418).multiplyScalar(3.2), toneMapped: false }),
    core: new THREE.MeshBasicMaterial({ color: new THREE.Color(0xff7a1a).multiplyScalar(2.6), toneMapped: false }),
    glowRed: glowSprite(0xff2a1a, 1.5),
    glowOrange: glowSprite(0xff8a2a, 1.6),
  };
  // a faint self-lit tint so the bots read as shapes against dark space
  for (const k of ['armor', 'armorDark', 'armorShell', 'armorFlat']) {
    KIT[k].emissive = new THREE.Color(0x7a96c0);
    KIT[k].emissiveMap = T.color;
    KIT[k].emissiveIntensity = 0.32;
  }
  KIT.paint.emissive = new THREE.Color(0x6a1018);
  KIT.paint.emissiveIntensity = 0.5;
  return KIT;
}

// ------------------------------------------------------------------ merging
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();

class Builder {
  constructor() { this.by = new Map(); }
  add(geo, mat, p = [0, 0, 0], rot = [0, 0, 0], s = [1, 1, 1]) {
    _m.compose(_p.fromArray(p), _q.setFromEuler(_e.set(rot[0], rot[1], rot[2])), _s.fromArray(s));
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    g.applyMatrix4(_m);
    geo.dispose();
    if (!this.by.has(mat)) this.by.set(mat, []);
    this.by.get(mat).push(g);
    return this;
  }
  build() {
    const grp = new THREE.Group();
    for (const [mat, list] of this.by) {
      let n = 0;
      for (const g of list) n += g.attributes.position.count;
      const pos = new Float32Array(n * 3);
      const nor = new Float32Array(n * 3);
      const uv = new Float32Array(n * 2);
      let o = 0;
      for (const g of list) {
        pos.set(g.attributes.position.array, o * 3);
        nor.set(g.attributes.normal.array, o * 3);
        if (g.attributes.uv) uv.set(g.attributes.uv.array, o * 2);
        o += g.attributes.position.count;
        g.dispose();
      }
      const out = new THREE.BufferGeometry();
      out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      grp.add(new THREE.Mesh(out, mat));
    }
    return grp;
  }
}

const sphere = (r, w = 28, h = 18) => new THREE.SphereGeometry(r, w, h);
const cyl = (rt, rb, len, seg = 16) => new THREE.CylinderGeometry(rt, rb, len, seg);
const torus = (R, t, seg = 40) => new THREE.TorusGeometry(R, t, 12, seg);
const box = (x, y, z) => new THREE.BoxGeometry(x, y, z);

// a part that spins: its own pivot at `pos`, rotating about `axis`
function spinner(parent, b, pos, axis, speed) {
  const grp = b.build();
  const piv = new THREE.Group();
  piv.position.fromArray(pos);
  piv.add(grp);
  piv.userData.spin = { axis, speed };
  parent.add(piv);
  return piv;
}

function addGlow(parent, mat, pos, size) {
  const s = new THREE.Sprite(mat);
  s.position.fromArray(pos);
  s.scale.set(size, size, 1);
  parent.add(s);
  return s;
}

// ------------------------------------------------------------------ models
// Scanner: a quadcopter recon drone with a single red lens.
function buildScanner(K) {
  const root = new THREE.Group();
  const b = new Builder();
  b.add(sphere(1), K.armor, [0, 0, 0], [0, 0, 0], [0.5, 0.3, 0.64]);
  b.add(sphere(1), K.carbon, [0, 0.16, -0.08], [0, 0, 0], [0.34, 0.2, 0.42]);
  b.add(sphere(1), K.paint, [0, -0.12, 0.02], [0, 0, 0], [0.4, 0.17, 0.5]);
  b.add(torus(0.17, 0.045), K.carbon, [0, 0.02, 0.6]);
  b.add(sphere(1), K.lens, [0, 0.02, 0.56], [0, 0, 0], [0.15, 0.15, 0.08]);
  b.add(cyl(0.012, 0.02, 0.55, 8), K.carbon, [0.1, 0.4, -0.32], [-0.35, 0, 0]);
  b.add(sphere(0.03, 8, 6), K.paint, [0.1, 0.65, -0.42]);
  b.add(box(0.5, 0.05, 0.16), K.carbon, [0, -0.22, 0.12]);
  for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    const x = sx * 0.58, z = sz * 0.46;
    const len = Math.hypot(x, z);
    b.add(box(0.07, 0.05, len), K.armorDark, [x / 2, 0.02, z / 2], [0, Math.atan2(x, z), 0]);
    b.add(cyl(0.1, 0.1, 0.14, 14), K.carbon, [x, 0.06, z]);
    b.add(cyl(0.05, 0.06, 0.1, 10), K.paint, [x, 0.14, z]);
    b.add(cyl(0.012, 0.012, 0.18, 6), K.carbon, [x * 0.9, -0.14, z * 0.9]);
  }
  root.add(b.build());
  let i = 0;
  for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    const rb = new Builder();
    rb.add(box(0.74, 0.012, 0.075), K.carbon, [0, 0, 0]);
    rb.add(box(0.075, 0.012, 0.74), K.carbon, [0, 0, 0]);
    rb.add(new THREE.CircleGeometry(0.4, 28), K.blur, [0, 0.004, 0], [-Math.PI / 2, 0, 0]);
    spinner(root, rb, [sx * 0.58, 0.2, sz * 0.46], 'y', (i % 2 ? 1 : -1) * 42);
    i++;
  }
  const eye = new THREE.Mesh(new THREE.SphereGeometry(0.095, 14, 10), K.eye);
  eye.position.set(0, 0.02, 0.6);
  eye.userData.role = 'eye';
  root.add(eye);
  addGlow(root, K.glowRed, [0, 0.02, 0.68], 0.85);
  addGlow(root, K.glowRed, [0.1, 0.65, -0.42], 0.2);
  return root;
}

// Botnet node: a spiked sphere with counter-rotating rings and a cyclops eye.
function buildCrawler(K) {
  const root = new THREE.Group();
  const b = new Builder();
  b.add(sphere(0.55, 36, 24), K.armor);
  b.add(torus(0.24, 0.06), K.carbon, [0, 0, 0.5]);
  b.add(sphere(1), K.lens, [0, 0, 0.52], [0, 0, 0], [0.2, 0.2, 0.08]);
  // spikes spread over the sphere, leaving the front clear for the eye
  const dirs = [];
  const n = 22;
  for (let i = 0; i < n; i++) {
    const y = 1 - (i / (n - 1)) * 2;
    const rad = Math.sqrt(1 - y * y);
    const th = i * 2.399963;
    const d = new THREE.Vector3(Math.cos(th) * rad, y, Math.sin(th) * rad);
    if (d.z > 0.55) continue;
    dirs.push(d);
  }
  const up = new THREE.Vector3(0, 1, 0);
  for (const d of dirs) {
    const q = new THREE.Quaternion().setFromUnitVectors(up, d);
    const e = new THREE.Euler().setFromQuaternion(q);
    b.add(cyl(0.012, 0.075, 0.62, 8), K.carbon, d.clone().multiplyScalar(0.78).toArray(), [e.x, e.y, e.z]);
    b.add(sphere(0.045, 8, 6), K.paint, d.clone().multiplyScalar(1.1).toArray());
  }
  for (const [x, y] of [[0.3, 0.3], [-0.3, 0.3], [0, -0.42]]) b.add(cyl(0.07, 0.09, 0.16, 10), K.armorDark, [x, y, 0.38], [Math.PI / 2, 0, 0]);
  root.add(b.build());
  const r1 = new Builder();
  r1.add(torus(0.8, 0.055, 56), K.paint);
  r1.add(torus(0.8, 0.02, 56), K.carbon, [0, 0, 0.06]);
  spinner(root, r1, [0, 0, 0], 'z', 1.4);
  const r2 = new Builder();
  r2.add(torus(0.95, 0.04, 64), K.armorDark, [0, 0, 0], [Math.PI / 2, 0, 0]);
  r2.add(box(0.12, 0.08, 0.2), K.paint, [0.95, 0, 0]);
  r2.add(box(0.12, 0.08, 0.2), K.paint, [-0.95, 0, 0]);
  spinner(root, r2, [0, 0, 0], 'y', -1.1);
  const eye = new THREE.Mesh(new THREE.SphereGeometry(0.13, 16, 12), K.eye);
  eye.position.set(0, 0, 0.55);
  eye.userData.role = 'eye';
  root.add(eye);
  addGlow(root, K.glowRed, [0, 0, 0.66], 1.0);
  addGlow(root, K.glowOrange, [0, 0, -0.6], 0.8);
  return root;
}

// Rogue AI: an armoured core inside counter-rotating plate shells.
function buildRogue(K) {
  const root = new THREE.Group();
  const b = new Builder();
  b.add(new THREE.IcosahedronGeometry(0.62, 1), K.armorFlat);
  b.add(torus(0.3, 0.07), K.carbon, [0, 0, 0.56]);
  b.add(sphere(1), K.lens, [0, 0, 0.6], [0, 0, 0], [0.24, 0.24, 0.1]);
  // dorsal sensor mast and rear thrusters
  b.add(cyl(0.02, 0.04, 0.9, 8), K.carbon, [0, 0.95, -0.2], [-0.2, 0, 0]);
  b.add(cyl(0.015, 0.03, 0.7, 8), K.carbon, [-0.3, 0.8, -0.3], [-0.3, 0, 0.35]);
  b.add(cyl(0.015, 0.03, 0.7, 8), K.carbon, [0.3, 0.8, -0.3], [-0.3, 0, -0.35]);
  for (const [x, y] of [[0.42, 0.42], [-0.42, 0.42], [0.42, -0.42], [-0.42, -0.42]]) {
    b.add(cyl(0.13, 0.17, 0.4, 14), K.armorDark, [x, y, -0.62], [Math.PI / 2, 0, 0]);
    b.add(cyl(0.1, 0.1, 0.05, 14), K.core, [x, y, -0.84], [Math.PI / 2, 0, 0]);
  }
  root.add(b.build());
  const inner = new THREE.Mesh(new THREE.IcosahedronGeometry(0.46, 2), K.core);
  inner.userData.role = 'core';
  root.add(inner);
  // plate shells, poles on the z axis so the eye and engines stay clear
  const shell = (rad, phiLen, thStart, thLen, phis, speed, mat, thick) => {
    const sb = new Builder();
    for (const ph of phis) {
      const g = new THREE.SphereGeometry(rad, 22, 8, ph, phiLen, thStart, thLen).rotateX(Math.PI / 2);
      sb.add(g, mat);
      sb.add(new THREE.SphereGeometry(rad - thick, 22, 8, ph, phiLen, thStart, thLen).rotateX(Math.PI / 2), K.carbon);
    }
    spinner(root, sb, [0, 0, 0], 'z', speed);
  };
  shell(0.88, 1.35, 0.75, 1.64, [0, 2.1, 4.2], 0.9, K.armorShell, 0.04);
  shell(1.08, 1.0, 0.95, 1.25, [0.4, 2.5, 4.6], -1.3, K.armorShell, 0.04);
  shell(1.26, 0.7, 1.12, 0.9, [0, 1.57, 3.14, 4.71], 1.9, K.armorShell, 0.04);
  const eye = new THREE.Mesh(new THREE.SphereGeometry(0.17, 18, 14), K.eye);
  eye.position.set(0, 0, 0.62);
  eye.userData.role = 'eye';
  root.add(eye);
  addGlow(root, K.glowRed, [0, 0, 0.76], 1.5);
  addGlow(root, K.glowOrange, [0, 0, 0], 2.2);
  for (const [x, y] of [[0.42, 0.42], [-0.42, 0.42], [0.42, -0.42], [-0.42, -0.42]]) addGlow(root, K.glowOrange, [x, y, -0.9], 0.55);
  return root;
}

const BUILDERS = [buildScanner, buildCrawler, buildRogue];
const TEMPLATES = [];

// A live bot: a clone of the kind's template with its own eye and core
// materials so one bot can flash without lighting up the rest.
export function createBot(kind) {
  const K = botKit();
  if (!TEMPLATES[kind]) TEMPLATES[kind] = BUILDERS[kind](K);
  const root = TEMPLATES[kind].clone(true);
  const spins = [];
  let eye = null;
  let core = null;
  root.traverse((o) => {
    if (o.userData.spin) spins.push({ o, ...o.userData.spin });
    if (o.userData.role === 'eye') { eye = o; o.material = K.eye.clone(); }
    if (o.userData.role === 'core') { core = o; o.material = K.core.clone(); }
  });
  const eyeBase = new THREE.Color(0xff2418).multiplyScalar(3.2);
  const coreBase = new THREE.Color(0xff7a1a).multiplyScalar(2.6);
  const phase = Math.random() * 6.28;
  const bot = {
    root,
    kind,
    flash: 0,
    charge: 0,
    damage: 0, // 0 intact .. 1 nearly dead
    update(dt, t) {
      for (const s of spins) s.o.rotation[s.axis] += s.speed * dt;
      if (bot.flash > 0) bot.flash = Math.max(0, bot.flash - dt);
      const pulse = 1 + 0.25 * Math.sin(t * 5 + phase);
      if (eye) {
        if (bot.flash > 0) eye.material.color.setScalar(9);
        else eye.material.color.copy(eyeBase).multiplyScalar(pulse * (1 + bot.charge * 1.8));
      }
      if (core) core.material.color.copy(coreBase).lerp(new THREE.Color(5, 4.2, 3), bot.damage * 0.6).multiplyScalar(pulse);
    },
    dispose() {
      if (eye) eye.material.dispose();
      if (core) core.material.dispose();
    },
  };
  return bot;
}

// ------------------------------------------------------------------ turret
// The player's twin-barrel gun, shared by the game (first person) and the
// cockpit's gunner station. Barrels point along +z; muzzles are empties at the tips.
export function createTurretGun() {
  const K = botKit();
  const gun = new THREE.Group(); // barrels point along +z
  const cyan = new THREE.MeshBasicMaterial({ color: new THREE.Color(0x40d8ff).multiplyScalar(3.2), toneMapped: false });
  const recv = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.55, 1.5), K.armor);
  recv.position.set(0, -0.05, -0.2);
  const cowl = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.3, 1.0), K.carbon);
  cowl.position.set(0, 0.22, -0.3);
  gun.add(recv, cowl);
  const muzzles = [];
  for (const sx of [-1, 1]) {
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.095, 3.6, 20).rotateX(Math.PI / 2), K.carbon);
    barrel.position.set(sx * 0.46, 0, 2.2);
    const shroud = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.17, 1.5, 20).rotateX(Math.PI / 2), K.armorDark);
    shroud.position.set(sx * 0.46, 0, 1.0);
    const brake = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.11, 0.42, 16).rotateX(Math.PI / 2), K.armor);
    brake.position.set(sx * 0.46, 0, 4.0);
    gun.add(barrel, shroud, brake);
    for (const z of [0.55, 1.0, 1.45]) {
      const c = new THREE.Mesh(new THREE.TorusGeometry(0.175, 0.02, 8, 24), cyan);
      c.position.set(sx * 0.46, 0, z);
      gun.add(c);
    }
    const m = new THREE.Object3D();
    m.position.set(sx * 0.46, 0, 4.25);
    gun.add(m);
    muzzles.push(m);
  }
  return { gun, muzzles, coilMat: cyan };
}
