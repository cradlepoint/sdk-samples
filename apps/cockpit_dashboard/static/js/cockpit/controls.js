// Interactive hardware: knobs, levers, switches, buttons and gauges, plus the
// pointer handling that makes them work.
import * as THREE from 'three';
import { clamp, damp, deg, lerp, makeCanvas } from './util.js';
import { roundedBox } from './materials.js';
import { Screen, drawReadout } from './screens.js';

// ---------------------------------------------------------------------------
// Pointer interaction with the 3D controls
// ---------------------------------------------------------------------------
export class Interact {
  constructor(camera, dom, tipEl, scene) {
    this.camera = camera;
    this.dom = dom;
    this.tipEl = tipEl;
    this.items = [];
    this.meshes = [];
    this.ray = new THREE.Raycaster();
    this.ndc = new THREE.Vector2();
    this.hover = null;
    this.active = null;
    this.start = { x: 0, y: 0 };
    this.last = { x: 0, y: 0 };
    this.moved = false;
    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(0.9, 1, 48),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(0x37e6ff).multiplyScalar(2.5), transparent: true, opacity: 0.9, depthTest: false, toneMapped: false })
    );
    this.ring.renderOrder = 999;
    this.ring.visible = false;
    scene.add(this.ring);
  }

  add(item) {
    this.items.push(item);
    (item.hit || []).forEach((m) => {
      m.userData.item = item;
      this.meshes.push(m);
    });
    return item;
  }

  // Item under the pointer. Screens (items with hotAt) only count where an
  // on-screen control sits, so dragging over the rest of a screen still looks around.
  pick(clientX, clientY, mode = 'press') {
    const r = this.dom.getBoundingClientRect();
    this.ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    this.ray.setFromCamera(this.ndc, this.camera);
    const hits = this.ray.intersectObjects(this.meshes, false);
    for (const h of hits) {
      const it = h.object.userData.item;
      if (!it || (it.enabled && !it.enabled())) continue;
      if (it.hotAt) {
        const spot = it.hotAt(h.uv, mode);
        if (!spot) return null; // the screen hides anything behind it
        it.cur = spot;
      }
      return it;
    }
    return null;
  }

  down(e) {
    const it = this.pick(e.clientX, e.clientY);
    if (!it) return false;
    this.active = it;
    this.moved = false;
    this.start = { x: e.clientX, y: e.clientY };
    this.last = { x: e.clientX, y: e.clientY };
    if (it.down) it.down(e);
    return true;
  }

  move(e) {
    if (this.active) {
      const dx = e.clientX - this.last.x;
      const dy = e.clientY - this.last.y;
      this.last = { x: e.clientX, y: e.clientY };
      if (Math.hypot(e.clientX - this.start.x, e.clientY - this.start.y) > 4) this.moved = true;
      if (this.active.drag) {
        this.active.drag(dx, dy, e.clientX - this.start.x, e.clientY - this.start.y, e);
      }
      return true;
    }
    this.updateHover(e);
    return false;
  }

  up(e) {
    if (!this.active) return false;
    const it = this.active;
    this.active = null;
    if (it.up) it.up(this.moved, e);
    return true;
  }

  wheel(e) {
    const it = this.pick(e.clientX, e.clientY, 'wheel');
    if (it && it.wheel) {
      it.wheel(e.deltaY > 0 ? 1 : -1);
      return true;
    }
    return false;
  }

  updateHover(e) {
    const it = this.pick(e.clientX, e.clientY);
    if (it !== this.hover) {
      this.hover = it;
      this.dom.style.cursor = it ? (it.cursor || 'pointer') : 'grab';
      if (it) {
        const p = new THREE.Vector3();
        it.group.getWorldPosition(p);
        this.ring.position.copy(p);
        const q = new THREE.Quaternion();
        it.group.getWorldQuaternion(q);
        this.ring.quaternion.copy(q);
        const s = it.ringR || 0.06;
        this.ring.scale.set(s, s, s);
        this.ring.visible = !it.noRing;
      } else {
        this.ring.visible = false;
      }
    }
    if (it && this.tipEl) {
      const t = it.tip ? it.tip() : '';
      this.tipEl.innerHTML = t;
      this.tipEl.style.display = t ? 'block' : 'none';
      this.tipEl.style.left = Math.min(e.clientX + 16, window.innerWidth - 270) + 'px';
      this.tipEl.style.top = e.clientY + 18 + 'px';
    } else if (this.tipEl) {
      this.tipEl.style.display = 'none';
    }
  }

  update(t) {
    if (this.ring.visible) {
      const s = (this.hover && this.hover.ringR) || 0.06;
      const k = 1 + Math.sin(t * 6) * 0.06;
      this.ring.scale.set(s * k, s * k, s * k);
    }
  }
}

// ---------------------------------------------------------------------------
// Control factory
// ---------------------------------------------------------------------------
export class Kit {
  constructor(M, audio) {
    this.M = M;
    this.audio = audio;
    this.lum = [];          // emissive materials affected by the dimmer
    this.updaters = [];     // per-frame callbacks
    this.screens = [];
    this.dimmer = 1;
    this.screws = [];
    this.mats = {};
  }

  // --- emissive materials ----------------------------------------------
  glow(color, intensity = 1) {
    const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(color), toneMapped: false });
    const rec = { mat, base: new THREE.Color(color), i: intensity, level: 1 };
    this.lum.push(rec);
    this.applyLum(rec);
    return rec;
  }

  applyLum(rec) {
    rec.mat.color.copy(rec.base).multiplyScalar(rec.i * rec.level * this.dimmer);
  }

  setDimmer(v) {
    this.dimmer = v;
    this.lum.forEach((r) => this.applyLum(r));
    this.screens.forEach((s) => s.setBrightness(0.45 + v * 0.7));
  }

  // --- decals ----------------------------------------------------------
  label(text, { w = 0.14, h = 0.028, color = '#9fd8ff', size = 28, align = 'center', weight = '700', intensity = 0.9 } = {}) {
    const c = makeCanvas(Math.round(w * 1400), Math.round(h * 1400));
    const g = c.getContext('2d');
    g.font = `${weight} ${Math.round(c.height * 0.72)}px "Eurostile","Bank Gothic","Segoe UI",Arial,sans-serif`;
    if ('letterSpacing' in g) g.letterSpacing = Math.round(c.height * 0.08) + 'px';
    g.fillStyle = color;
    g.textBaseline = 'middle';
    g.textAlign = align;
    g.fillText(text, align === 'center' ? c.width / 2 : align === 'left' ? 2 : c.width - 2, c.height / 2 + 1);
    void size;
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    const mat = new THREE.MeshBasicMaterial({ map: t, transparent: true, toneMapped: false, depthWrite: false });
    const rec = { mat, base: new THREE.Color(1, 1, 1), i: intensity, level: 1 };
    this.lum.push(rec);
    this.applyLum(rec);
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
    m.position.z = 0.0008;
    return m;
  }

  // Engraved plate behind a control cluster.
  plate(w, h, d = 0.012, mat = this.M.plate, r = 0.012) {
    const m = new THREE.Mesh(roundedBox(w, h, d, r), mat);
    return m;
  }

  screw(parent, x, y, z = 0) {
    this.screws.push({ parent, x, y, z });
  }

  // --- knob --------------------------------------------------------------------
  knob({ n = 4, value = 0, radius = 0.034, start = -135, end = 135, labels, tip, onChange, wrap = true, scaleR = 0.075, loopLabel }) {
    const g = new THREE.Group();
    const st = { idx: clamp(value, 0, n - 1), ang: 0, target: 0 };
    const angOf = (i) => (n === 1 ? 0 : start + ((end - start) * i) / (n - 1));
    st.ang = st.target = angOf(st.idx);

    // dial scale (ticks and optional labels)
    const sc = makeCanvas(256, 256);
    const sg = sc.getContext('2d');
    sg.translate(128, 128);
    sg.strokeStyle = '#8fd8ee';
    sg.fillStyle = '#8fd8ee';
    sg.lineWidth = 4;
    for (let i = 0; i < n; i++) {
      const a = deg(angOf(i) - 90);
      sg.beginPath();
      sg.moveTo(Math.cos(a) * 92, Math.sin(a) * 92);
      sg.lineTo(Math.cos(a) * 112, Math.sin(a) * 112);
      sg.stroke();
      if (labels && labels[i] != null && n <= 7) {
        sg.font = '700 22px Arial, sans-serif';
        sg.textAlign = 'center';
        sg.textBaseline = 'middle';
        sg.fillText(labels[i], Math.cos(a) * 80 * 1.0, Math.sin(a) * 80 * 1.0);
      }
    }
    sg.lineWidth = 2;
    sg.globalAlpha = 0.5;
    sg.beginPath();
    sg.arc(0, 0, 118, deg(start - 90), deg(end - 90));
    sg.stroke();
    void loopLabel;
    const stex = new THREE.CanvasTexture(sc);
    stex.colorSpace = THREE.SRGBColorSpace;
    const smat = new THREE.MeshBasicMaterial({ map: stex, transparent: true, toneMapped: false, depthWrite: false });
    const srec = { mat: smat, base: new THREE.Color(1, 1, 1), i: 0.75, level: 1 };
    this.lum.push(srec);
    this.applyLum(srec);
    const scale = new THREE.Mesh(new THREE.PlaneGeometry(scaleR * 2, scaleR * 2), smat);
    scale.position.z = 0.0008;
    g.add(scale);

    // skirt and knurled body
    const skirt = new THREE.Mesh(new THREE.CylinderGeometry(radius * 1.25, radius * 1.35, 0.008, 40).rotateX(Math.PI / 2), this.M.dark);
    skirt.position.z = 0.004;
    g.add(skirt);
    const shape = new THREE.Shape();
    const teeth = 30;
    for (let i = 0; i <= teeth * 2; i++) {
      const a = (i / (teeth * 2)) * Math.PI * 2;
      const rr = i % 2 ? radius * 0.93 : radius;
      const x = Math.cos(a) * rr;
      const y = Math.sin(a) * rr;
      if (i === 0) shape.moveTo(x, y); else shape.lineTo(x, y);
    }
    const bodyGeo = new THREE.ExtrudeGeometry(shape, { depth: 0.03, bevelEnabled: true, bevelThickness: 0.003, bevelSize: 0.002, bevelSegments: 2 });
    const body = new THREE.Mesh(bodyGeo, this.M.knobBody);
    body.position.z = 0.008;
    const rot = new THREE.Group();
    rot.add(body);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.72, radius * 0.78, 0.006, 32).rotateX(Math.PI / 2), this.M.chrome);
    cap.position.z = 0.0425;
    rot.add(cap);
    const ind = this.glow(0xffffff, 1.6);
    const mark = new THREE.Mesh(new THREE.BoxGeometry(0.0045, radius * 0.62, 0.002), ind.mat);
    mark.position.set(0, radius * 0.38, 0.0465);
    rot.add(mark);
    g.add(rot);

    const hitMesh = new THREE.Mesh(new THREE.CylinderGeometry(radius * 1.5, radius * 1.5, 0.05, 16).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial());
    hitMesh.visible = false;
    hitMesh.position.z = 0.02;
    g.add(hitMesh);

    const set = (i, silent) => {
      i = clamp(i, 0, n - 1);
      if (i === st.idx) return;
      st.idx = i;
      st.target = angOf(i);
      this.audio.tick();
      if (!silent && onChange) onChange(i);
    };
    let startIdx = 0;
    const item = {
      group: g,
      hit: [hitMesh],
      ringR: radius * 2.4,
      tip: () => (tip ? tip(st.idx) : ''),
      cursor: 'ns-resize',
      down: () => { startIdx = st.idx; },
      drag: (dx, dy, tx, ty) => set(startIdx + Math.round((tx - ty) / 26), false),
      up: (moved) => { if (!moved) set(wrap ? (st.idx + 1) % n : Math.min(n - 1, st.idx + 1), false); },
      wheel: (dir) => set(st.idx - dir, false),
      get value() { return st.idx; },
      set: (i, silent = true) => { st.idx = clamp(i, 0, n - 1); st.target = angOf(st.idx); if (!silent && onChange) onChange(st.idx); },
    };
    this.updaters.push((dt) => {
      st.ang = damp(st.ang, st.target, 18, dt);
      rot.rotation.z = -deg(st.ang);
    });
    return item;
  }

  // --- throttle lever ---------------------------------------------------------------
  lever({ value = 0.3, tip, onChange, length = 0.2 }) {
    const g = new THREE.Group();
    const st = { v: value, shown: value };
    // slot plate with tick scale
    const plate = this.plate(0.1, length * 1.7, 0.01, this.M.dark, 0.01);
    plate.position.z = 0.005;
    g.add(plate);
    const slot = new THREE.Mesh(new THREE.BoxGeometry(0.014, length * 1.5, 0.004), new THREE.MeshBasicMaterial({ color: 0x000000 }));
    slot.position.z = 0.0105;
    g.add(slot);
    for (let i = 0; i <= 10; i++) {
      const y = lerp(-length * 0.75, length * 0.75, i / 10);
      const tk = new THREE.Mesh(new THREE.BoxGeometry(i % 5 === 0 ? 0.03 : 0.018, 0.0016, 0.001), this.glow(i > 7 ? 0xff7a3a : 0x6fd8ff, 0.9).mat);
      tk.position.set(0.034, y, 0.0108);
      g.add(tk);
    }
    const piv = new THREE.Group();
    piv.position.set(0, -length * 0.1, 0.012);
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.0055, 0.0075, length * 0.9, 12), this.M.chrome);
    arm.position.y = length * 0.45;
    piv.add(arm);
    const grip = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.016, 0.075, 20), this.M.rubber);
    grip.position.y = length * 0.9 + 0.01;
    piv.add(grip);
    for (let i = 0; i < 4; i++) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.0195, 0.0025, 8, 20).rotateX(Math.PI / 2), this.M.chrome);
      ring.position.y = length * 0.9 - 0.016 + i * 0.016;
      piv.add(ring);
    }
    const cap = new THREE.Mesh(new THREE.SphereGeometry(0.019, 16, 12), this.M.rubber);
    cap.position.y = length * 0.9 + 0.047;
    piv.add(cap);
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.016, 20).rotateZ(Math.PI / 2), this.M.gunmetal);
    hub.position.set(0, -length * 0.1, 0.012);
    g.add(hub);
    g.add(piv);
    const hitMesh = new THREE.Mesh(new THREE.BoxGeometry(0.07, length * 1.5, 0.12), new THREE.MeshBasicMaterial());
    hitMesh.visible = false;
    hitMesh.position.set(0, length * 0.3, 0.05);
    g.add(hitMesh);
    const apply = () => { piv.rotation.x = deg(lerp(30, -30, st.shown)); };
    apply();
    let startV = 0;
    const item = {
      group: g,
      hit: [hitMesh],
      ringR: 0.1,
      cursor: 'ns-resize',
      tip: () => (tip ? tip(st.v) : ''),
      down: () => { startV = st.v; },
      drag: (dx, dy, tx, ty) => {
        const v = clamp(startV - ty / 170, 0, 1);
        if (Math.abs(v - st.v) > 0.004) {
          if (Math.floor(v * 10) !== Math.floor(st.v * 10)) this.audio.tick();
          st.v = v;
          if (onChange) onChange(v);
        }
      },
      wheel: (dir) => { st.v = clamp(st.v - dir * 0.05, 0, 1); this.audio.tick(); if (onChange) onChange(st.v); },
      get value() { return st.v; },
      set: (v) => { st.v = clamp(v, 0, 1); },
    };
    this.updaters.push((dt) => { st.shown = damp(st.shown, st.v, 20, dt); apply(); });
    return item;
  }

  // --- toggle switch with optional guard --------------------------------------
  toggle({ value = false, guard = false, tip, onToggle, color = 0xffffff, lampColor = 0x3dff9a }) {
    const g = new THREE.Group();
    const st = { on: value, shown: value ? 1 : 0, open: 0, openT: 0, closeAt: 0 };
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.03, 0.008, 6).rotateX(Math.PI / 2), this.M.chrome);
    base.position.z = 0.004;
    g.add(base);
    const well = new THREE.Mesh(new THREE.CylinderGeometry(0.017, 0.017, 0.004, 20).rotateX(Math.PI / 2), this.M.rubber);
    well.position.z = 0.009;
    g.add(well);
    const lever = new THREE.Group();
    lever.position.z = 0.01;
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.0045, 0.006, 0.05, 12), this.M.chrome);
    shaft.position.y = 0.025;
    const tipB = new THREE.Mesh(new THREE.SphereGeometry(0.0095, 16, 12), new THREE.MeshStandardMaterial({ color, metalness: 0.95, roughness: 0.18 }));
    tipB.position.y = 0.053;
    lever.add(shaft, tipB);
    g.add(lever);
    const lamp = this.glow(lampColor, 1);
    const lampM = new THREE.Mesh(new THREE.BoxGeometry(0.014, 0.004, 0.002), lamp.mat);
    lampM.position.set(0, -0.042, 0.002);
    g.add(lampM);
    const setLamp = () => { lamp.level = 0.06 + st.on * 1.4; this.applyLum(lamp); };
    setLamp();
    const hitSw = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.08, 12).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial());
    hitSw.visible = false;
    hitSw.position.z = 0.03;
    g.add(hitSw);

    const toggleNow = async () => {
      const next = !st.on;
      st.on = next;
      this.audio.thunk();
      setLamp();
      if (onToggle) {
        let res = true;
        try { res = await onToggle(next); } catch (e) { res = false; }
        if (res === false) { st.on = !next; this.audio.deny(); setLamp(); }
      }
    };
    const swItem = {
      group: g,
      hit: [hitSw],
      ringR: 0.05,
      enabled: () => !guard || st.openT > 0.7,
      tip: () => (tip ? tip(st.on, guard && st.openT <= 0.7) : ''),
      down: () => {},
      up: (moved) => { if (!moved) { st.closeAt = performance.now() + 6000; toggleNow(); } },
      get value() { return st.on; },
      set: (v) => { st.on = !!v; setLamp(); },
    };
    const items = [swItem];
    let coverPivot = null;
    if (guard) {
      coverPivot = new THREE.Group();
      coverPivot.position.set(0, 0.04, 0.02);
      const cover = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.036, 0.08, 20, 1, true, -Math.PI / 2, Math.PI).rotateZ(Math.PI / 2), this.M.redCover);
      cover.position.set(0, -0.04, 0.0);
      coverPivot.add(cover);
      const lip = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.006, 0.006), this.M.brass);
      lip.position.set(0, 0.0, 0.0);
      coverPivot.add(lip);
      g.add(coverPivot);
      const hitCover = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.085, 0.05), new THREE.MeshBasicMaterial());
      hitCover.visible = false;
      hitCover.position.set(0, -0.0, 0.03);
      coverPivot.add(hitCover);
      items.push({
        group: g,
        hit: [hitCover],
        ringR: 0.055,
          enabled: () => st.openT < 0.5,
        tip: () => '<b>Safety cover</b><br>Click to lift. It closes by itself.',
        up: (moved) => { if (!moved) { st.open = 1; st.closeAt = performance.now() + 6000; this.audio.click(); } },
      });
    }
    this.updaters.push((dt) => {
      st.shown = damp(st.shown, st.on ? 1 : 0, 25, dt);
      lever.rotation.x = deg(lerp(-26, 26, st.shown));
      if (guard) {
        if (st.open && performance.now() > st.closeAt) { st.open = 0; this.audio.click(); }
        st.openT = damp(st.openT, st.open, 12, dt);
        coverPivot.rotation.x = -deg(st.openT * 115) + deg(0);
      }
    });
    return { group: g, items };
  }

  // --- push button ----------------------------------------------------------------
  button({ w = 0.06, h = 0.06, color = 0x37e6ff, text, tip, onPress, latch = false, round = false, lit = false }) {
    const g = new THREE.Group();
    const bez = round
      ? new THREE.Mesh(new THREE.CylinderGeometry(w * 0.62, w * 0.66, 0.01, 36).rotateX(Math.PI / 2), this.M.chrome)
      : new THREE.Mesh(roundedBox(w * 1.25, h * 1.25, 0.012, 0.008), this.M.dark);
    bez.position.z = 0.006;
    g.add(bez);
    const capG = new THREE.Group();
    capG.position.z = 0.012;
    const lamp = this.glow(color, 1);
    let lens;
    if (text) {
      const c = makeCanvas(256, Math.round(256 * (h / w)));
      const cg = c.getContext('2d');
      cg.fillStyle = '#' + new THREE.Color(color).getHexString();
      cg.fillRect(0, 0, c.width, c.height);
      cg.fillStyle = 'rgba(0,0,0,0.88)';
      cg.textAlign = 'center';
      cg.textBaseline = 'middle';
      const lines = String(text).split('\n');
      // largest font that fits the lens: ~55% of the height per line, shrunk to fit the width
      let px = Math.round((c.height * 0.55) / lines.length);
      const fit = () => { cg.font = `800 ${px}px Arial, sans-serif`; return Math.max(...lines.map((ln) => cg.measureText(ln).width)); };
      while (px > 10 && fit() > c.width * 0.86) px -= 2;
      lines.forEach((ln, i) => cg.fillText(ln, c.width / 2, c.height / 2 + (i - (lines.length - 1) / 2) * px * 1.1));
      const tx = new THREE.CanvasTexture(c);
      tx.colorSpace = THREE.SRGBColorSpace;
      lamp.mat.map = tx;
      lamp.mat.needsUpdate = true;
      lamp.mat.color.set(0xffffff);
      lamp.base.set(0xffffff);
    }
    if (round) {
      const body = new THREE.Mesh(new THREE.CylinderGeometry(w * 0.5, w * 0.54, 0.02, 36).rotateX(Math.PI / 2), this.M.rubber);
      body.position.z = 0.01;
      lens = new THREE.Mesh(new THREE.CircleGeometry(w * 0.44, 36), lamp.mat);
      lens.position.z = 0.0205;
      capG.add(body, lens);
    } else {
      const body = new THREE.Mesh(roundedBox(w, h, 0.018, 0.007), this.M.dark);
      body.position.z = 0.009;
      lens = new THREE.Mesh(new THREE.PlaneGeometry(w * 0.86, h * 0.86), lamp.mat);
      lens.position.z = 0.0185;
      capG.add(body, lens);
    }
    g.add(capG);
    const hitMesh = new THREE.Mesh(new THREE.BoxGeometry(w * 1.3, h * 1.3, 0.05), new THREE.MeshBasicMaterial());
    hitMesh.visible = false;
    hitMesh.position.z = 0.025;
    g.add(hitMesh);
    const st = { on: lit, press: 0, flash: 0 };
    const setLevel = () => { lamp.level = text ? (st.on ? 1.5 : 0.28) : (st.on ? 2.4 : 0.14); this.applyLum(lamp); };
    setLevel();
    const item = {
      group: g,
      hit: [hitMesh],
      ringR: Math.max(w, h) * 1.1,
      tip: () => (tip ? tip(st.on) : ''),
      down: () => { st.press = 1; this.audio.click(); },
      up: (moved) => {
        st.press = 0;
        if (moved) return;
        if (latch) st.on = !st.on; else st.flash = 0.25;
        setLevel();
        if (onPress) onPress(st.on);
      },
      set: (on) => { st.on = !!on; setLevel(); },
      get on() { return st.on; },
    };
    this.updaters.push((dt) => {
      capG.position.z = damp(capG.position.z, 0.012 - st.press * 0.007, 40, dt);
      if (st.flash > 0) {
        st.flash -= dt;
        lamp.level = 2.6;
        if (st.flash <= 0) setLevel(); else this.applyLum(lamp);
      }
    });
    return item;
  }

  // --- hold-to-confirm guarded button ---------------------------------------------------------
  holdButton({ holdMs = 2500, tip, onComplete, color = 0xff3b30 }) {
    const g = new THREE.Group();
    const st = { holding: false, t: 0, open: 0, openT: 0, closeAt: 0, done: 0 };
    const ring = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.04, 0.012, 36).rotateX(Math.PI / 2), this.M.hazardMat);
    ring.position.z = 0.006;
    g.add(ring);
    const capLamp = this.glow(color, 1);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.027, 0.03, 0.022, 32).rotateX(Math.PI / 2), capLamp.mat);
    cap.position.z = 0.02;
    g.add(cap);
    capLamp.level = 0.35;
    this.applyLum(capLamp);
    const leds = [];
    for (let i = 0; i < 8; i++) {
      const l = this.glow(0xff9a2e, 1);
      l.level = 0.08;
      this.applyLum(l);
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.008, 0.012, 0.003), l.mat);
      m.position.set(-0.042 + i * 0.012, -0.062, 0.002);
      g.add(m);
      leds.push(l);
    }
    const hitBtn = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.06, 16).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial());
    hitBtn.visible = false;
    hitBtn.position.z = 0.03;
    g.add(hitBtn);
    const cover = new THREE.Group();
    cover.position.set(0, 0.052, 0.036);
    const dome = new THREE.Mesh(new THREE.SphereGeometry(0.046, 20, 12, 0, Math.PI * 2, 0, Math.PI / 2).rotateX(Math.PI / 2), this.M.redCover);
    dome.position.set(0, -0.052, -0.022);
    cover.add(dome);
    g.add(cover);
    const hitCover = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.09, 0.05), new THREE.MeshBasicMaterial());
    hitCover.visible = false;
    hitCover.position.set(0, -0.05, 0);
    cover.add(hitCover);

    const btn = {
      group: g,
      hit: [hitBtn],
      ringR: 0.055,
      enabled: () => st.openT > 0.7,
      tip: () => (tip ? tip(st.holding ? st.t / holdMs : 0, st.openT <= 0.7) : ''),
      down: () => { st.holding = true; st.t = 0; st.done = 0; st.closeAt = performance.now() + 8000; this.audio.click(); },
      up: () => { st.holding = false; },
    };
    const cov = {
      group: g,
      hit: [hitCover],
      ringR: 0.06,
      enabled: () => st.openT < 0.5,
      tip: () => '<b>Safety cover</b><br>Click to lift. It closes by itself.',
      up: (moved) => { if (!moved) { st.open = 1; st.closeAt = performance.now() + 8000; this.audio.click(); } },
    };
    this.updaters.push((dt) => {
      if (st.open && !st.holding && performance.now() > st.closeAt) { st.open = 0; this.audio.click(); }
      st.openT = damp(st.openT, st.open, 10, dt);
      cover.rotation.x = -deg(st.openT * 118);
      if (st.holding) {
        st.t += dt * 1000;
        if (Math.floor(st.t / 400) !== Math.floor((st.t - dt * 1000) / 400)) this.audio.tick();
        if (st.t >= holdMs && !st.done) {
          st.done = 1;
          st.holding = false;
          this.audio.confirm();
          if (onComplete) onComplete();
        }
      } else if (!st.done) st.t = Math.max(0, st.t - dt * 2000);
      const frac = clamp(st.t / holdMs, 0, 1);
      leds.forEach((l, i) => { l.level = frac > i / leds.length ? 2.4 : 0.08; this.applyLum(l); });
      capLamp.level = st.holding ? 1.2 + Math.sin(performance.now() / 60) * 0.5 : 0.35;
      this.applyLum(capLamp);
    });
    return { group: g, items: [btn, cov] };
  }

  // --- round analogue gauge ----------------------------------------------------------------------
  gauge({ radius = 0.1, label, unit, min = 0, max = 100, ticks, zones = [], format = (v) => String(Math.round(v)), color = () => '#37e6ff', readout }) {
    const g = new THREE.Group();
    const S = 512;
    const c = makeCanvas(S, S);
    const x = c.getContext('2d');
    x.translate(S / 2, S / 2);
    const rg = x.createRadialGradient(0, 0, 20, 0, 0, S / 2);
    rg.addColorStop(0, '#0c1a24');
    rg.addColorStop(1, '#03080c');
    x.fillStyle = rg;
    x.beginPath(); x.arc(0, 0, S / 2, 0, 7); x.fill();
    const a0 = deg(135);
    const sweep = deg(270);
    zones.forEach((z) => {
      x.strokeStyle = z.color;
      x.lineWidth = 16;
      x.globalAlpha = 0.9;
      x.beginPath();
      x.arc(0, 0, 214, a0 + sweep * z.from, a0 + sweep * z.to);
      x.stroke();
    });
    x.globalAlpha = 1;
    const tl = ticks || [0, 0.25, 0.5, 0.75, 1].map((f) => ({ f, label: format(min + (max - min) * f) }));
    for (let i = 0; i <= 40; i++) {
      const f = i / 40;
      const a = a0 + sweep * f;
      const major = i % 10 === 0;
      x.strokeStyle = '#a8e6ff';
      x.lineWidth = major ? 6 : 2.5;
      x.beginPath();
      x.moveTo(Math.cos(a) * 190, Math.sin(a) * 190);
      x.lineTo(Math.cos(a) * (major ? 160 : 175), Math.sin(a) * (major ? 160 : 175));
      x.stroke();
    }
    x.fillStyle = '#d6f4ff';
    x.font = '700 34px Arial, sans-serif';
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    tl.forEach((t) => {
      const a = a0 + sweep * t.f;
      x.fillText(t.label, Math.cos(a) * 128, Math.sin(a) * 128);
    });
    x.fillStyle = '#37e6ff';
    x.font = '800 40px Arial, sans-serif';
    x.fillText(label, 0, 78);
    x.fillStyle = '#7ba3b5';
    x.font = '600 28px Arial, sans-serif';
    x.fillText(unit || '', 0, 118);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    const faceMat = new THREE.MeshBasicMaterial({ map: tex, toneMapped: false });
    const face = { mat: faceMat, base: new THREE.Color(1, 1, 1), i: 1.05, level: 1 };
    this.lum.push(face);
    this.applyLum(face);

    const bezel = new THREE.Mesh(new THREE.TorusGeometry(radius * 1.04, radius * 0.1, 16, 64), this.M.chrome);
    bezel.position.z = 0.012;
    const inner = new THREE.Mesh(new THREE.CylinderGeometry(radius * 1.12, radius * 1.16, 0.026, 48).rotateX(Math.PI / 2), this.M.dark);
    inner.position.z = 0.002;
    const fm = new THREE.Mesh(new THREE.CircleGeometry(radius, 64), faceMat);
    fm.position.z = 0.0145;
    const needlePivot = new THREE.Group();
    needlePivot.position.z = 0.02;
    const needleL = this.glow(0xff7a2e, 2.2);
    const needle = new THREE.Mesh(new THREE.BoxGeometry(radius * 0.045, radius * 0.86, 0.002), needleL.mat);
    needle.position.y = radius * 0.3;
    const tail = new THREE.Mesh(new THREE.BoxGeometry(radius * 0.06, radius * 0.22, 0.002), this.M.chrome);
    tail.position.y = -radius * 0.11;
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.08, radius * 0.09, 0.008, 20).rotateX(Math.PI / 2), this.M.chrome);
    needlePivot.add(needle, tail, hub);
    const glass = new THREE.Mesh(new THREE.SphereGeometry(radius * 1.02, 32, 12, 0, Math.PI * 2, 0, 0.55), this.M.glass);
    glass.position.z = 0.016;
    g.add(inner, bezel, fm, needlePivot, glass);
    // the dome is Y-up by default; point it toward +Z
    glass.rotation.set(Math.PI / 2, 0, 0);

    const st = { f: 0, shown: 0 };
    // numeric readout beneath
    if (readout) {
      const sc = new Screen(256, 90, (ctx, w, h, E) => drawReadout(ctx, w, h, E, readout), 3);
      sc.boost = 1.0;
      this.screens.push(sc);
      const rm = new THREE.Mesh(new THREE.PlaneGeometry(radius * 1.3, radius * 0.46), sc.material);
      rm.position.set(0, -radius * 1.5, 0.0015);
      g.add(rm);
      g.userData.readout = sc;
    }
    const item = {
      group: g,
      set: (f) => { st.f = clamp(f, 0, 1); },
      hit: [],
    };
    this.updaters.push((dt) => {
      st.shown = damp(st.shown, st.f, 5, dt);
      needlePivot.rotation.z = -(a0 + sweep * clamp(st.shown, 0, 1) - deg(270));
    });
    void color;
    return item;
  }
}
