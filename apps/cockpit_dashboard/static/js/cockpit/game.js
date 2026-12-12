// Star Swarm: a formation-and-dive arcade shooter played from the gunner
// station. Enemies fly in along curved paths, settle into a formation, then
// peel off to dive at the turret. Original ships and enemies, no assets.
//
// It runs in its own overlay with its own renderer; the cockpit stops
// rendering while it is open (main.js) so the two never compete for the GPU.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

const HALF_W = 10;          // playfield half width
const TOP = 12;             // spawn / wrap height
const BOTTOM = -12;
const PLAYER_Y = -8.4;
// The scoreboard lives on the router (/api/scores, saved to a file there) so it
// survives reboots and every browser sees the same one. Only the last name you
// typed is kept in this browser, to prefill the name box.
const NAME_KEY = 'cockpit_swarm_name';
const BOARD_SIZE = 5;
const NAME_MAX = 10;
const DEFAULT_NAME = 'PILOT';
const TAU = Math.PI * 2;

// names are short arcade tags: upper case letters, digits and a few marks
const cleanName = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9 ._-]/g, '').trim().slice(0, NAME_MAX);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* storage may be blocked */ } },
};

function normBoard(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r) => r && Number(r.score) > 0)
    .map((r) => ({ name: cleanName(r.name) || DEFAULT_NAME, score: Math.floor(Number(r.score)), stage: Math.floor(Number(r.stage)) || 0, ts: Number(r.ts) || 0 }))
    .sort((a, b) => b.score - a.score)
    .slice(0, BOARD_SIZE);
}

// enemy kinds: points in formation / diving, hit radius, hit points
const KINDS = [
  { name: 'darter', pts: 50, dive: 100, r: 0.62, hp: 1 },
  { name: 'stinger', pts: 80, dive: 160, r: 0.66, hp: 1 },
  { name: 'warden', pts: 150, dive: 400, r: 0.8, hp: 2 },
];

const V = (x, y) => new THREE.Vector3(x, y, 0);
const rand = (a, b) => a + Math.random() * (b - a);

export class StarSwarm {
  constructor(host, audio, opts = {}) {
    this.host = host;
    this.audio = audio;
    this.onExit = opts.onExit || (() => {});
    this.onHi = opts.onHi || (() => {});
    this.active = false;
    this.built = false;
    this.board = [];
    this._topHi();
    this.refreshBoard();
    this.keys = {};
    this.entering = false;
    this.score = 0;
  }

  // high score shown in the HUD and on the gunner screen = top of the board
  _topHi() {
    const top = this.board[0];
    this.hi = top ? top.score : 0;
    this.hiName = top ? top.name : '';
  }

  _qualifies(score) {
    if (score <= 0) return false;
    return this.board.length < BOARD_SIZE || score > this.board[this.board.length - 1].score;
  }

  _setBoard(rows) {
    this.board = normBoard(rows);
    // during a game the HUD may already show this player's higher score
    const live = this.active && this.state !== 'over' && this.score > (this.board[0] ? this.board[0].score : 0);
    if (!live) this._topHi();
    this.onHi(this.hi, this.hiName);
    this._hud();
  }

  // fetch the shared board from the router
  async refreshBoard() {
    try {
      const r = await fetch('/api/scores', { cache: 'no-store' });
      if (!r.ok) return;
      const j = await r.json();
      this._setBoard(j.scores);
    } catch (e) { /* keep what we have; the next game tries again */ }
  }

  // Add a score: shown on the board straight away, then saved on the router.
  // The router's reply replaces the board, so scores from other browsers show up.
  _record(name, score, stage) {
    const entry = { name: cleanName(name) || DEFAULT_NAME, score, stage, ts: Date.now() / 1000 };
    store.set(NAME_KEY, entry.name);
    this._setBoard([...this.board, entry]);
    fetch('/api/scores', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: entry.name, score, stage }),
    }).then((r) => r.json()).then((j) => {
      if (!j || !j.ok) throw new Error((j && j.error) || 'not saved');
      this._setBoard(j.scores);
      if (this.overShown && !this.entering && this.state === 'over') this._showOver(j.entry);
    }).catch(() => {
      if (this.state === 'over' && this.overShown) this._msgNote('SCORE NOT SAVED ON THE ROUTER');
    });
    return entry;
  }

  // ------------------------------------------------------------------ lifecycle
  start() {
    if (!this.built) this._build();
    this.active = true;
    this.el.classList.add('on');
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    window.addEventListener('keydown', this._kd, true);
    window.addEventListener('keyup', this._ku, true);
    window.addEventListener('blur', this._blur);
    this._resize();
    this._newGame();
    this.refreshBoard(); // pick up scores set from other browsers
    this.lastT = performance.now();
    this.raf = requestAnimationFrame(this._loop);
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('keydown', this._kd, true);
    window.removeEventListener('keyup', this._ku, true);
    window.removeEventListener('blur', this._blur);
    this.keys = {};
    this.fireHeld = false;
    // never lose a board score: keep what is in the name box, or for a game left
    // mid-flight, use the last name entered here
    if (this.entering) this._submitName();
    else if (this.state !== 'over' && this._qualifies(this.score)) {
      this._record(store.get(NAME_KEY) || DEFAULT_NAME, this.score, this.stage);
    }
    this.el.classList.remove('on');
    this.onExit();
  }

  // ------------------------------------------------------------------ setup
  _build() {
    this.built = true;
    const el = document.createElement('div');
    el.className = 'swarm';
    el.innerHTML = `
      <div class="swarm-hud">
        <div class="swarm-col"><span class="lbl">SCORE</span><span data-k="score">0</span></div>
        <div class="swarm-col mid"><span class="lbl">HIGH SCORE</span><span data-k="hi">0</span><span class="who" data-k="hiname"></span></div>
        <div class="swarm-col end"><span class="lbl">STAGE</span><span data-k="stage">1</span></div>
      </div>
      <div class="swarm-lives" data-k="lives"></div>
      <div class="swarm-msg" data-k="msg"></div>
      <form class="swarm-entry" data-k="entry" autocomplete="off">
        <div class="t">NEW HIGH SCORE</div>
        <div class="s" data-k="entryScore"></div>
        <label for="swarm-name">ENTER YOUR NAME</label>
        <div class="row">
          <input id="swarm-name" data-k="name" type="text" maxlength="${NAME_MAX}" spellcheck="false" autocapitalize="characters">
          <button type="submit">SAVE</button>
        </div>
        <div class="hint">Enter to save \u00b7 up to ${NAME_MAX} letters or digits</div>
      </form>
      <div class="swarm-help">\u2190 \u2192 or A D or mouse to move \u00b7 Space or click to fire \u00b7 P pause \u00b7 Esc leave the turret</div>
      <button type="button" class="swarm-exit" data-k="exit">LEAVE TURRET</button>`;
    this.host.appendChild(el);
    this.el = el;
    this.ui = {};
    el.querySelectorAll('[data-k]').forEach((n) => { this.ui[n.dataset.k] = n; });
    this.ui.exit.addEventListener('click', (e) => { e.stopPropagation(); this.stop(); });
    this.ui.entry.addEventListener('submit', (e) => { e.preventDefault(); this._submitName(); });
    this.ui.entry.addEventListener('pointerdown', (e) => e.stopPropagation());
    // show the name as it will be saved (upper case, allowed characters only)
    this.ui.name.addEventListener('input', () => {
      const v = this.ui.name.value.toUpperCase().replace(/[^A-Z0-9 ._-]/g, '').slice(0, NAME_MAX);
      if (v !== this.ui.name.value) this.ui.name.value = v;
    });

    const r = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.domElement.className = 'swarm-canvas';
    el.prepend(r.domElement);
    this.renderer = r;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x02030b);
    this.scene = scene;
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.1, 400);
    scene.add(new THREE.AmbientLight(0x8090c0, 0.55));
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(2, -10, 14);
    scene.add(key);
    const rim = new THREE.DirectionalLight(0xff4fd8, 0.9);
    rim.position.set(-4, 12, 6);
    scene.add(rim);

    this.composer = new EffectComposer(r);
    this.composer.addPass(new RenderPass(scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(512, 512), 0.85, 0.45, 0.55);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());

    this._buildStars();
    this._buildModels();
    this._buildParticles();

    this.ray = new THREE.Raycaster();
    this.plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
    const cv = r.domElement;
    cv.addEventListener('pointermove', (e) => this._pointer(e));
    cv.addEventListener('pointerdown', (e) => {
      this._pointer(e);
      this.fireHeld = true;
      if (this.state === 'over' && this.timer <= 0 && !this.entering) this._newGame();
    });
    const up = () => { this.fireHeld = false; };
    cv.addEventListener('pointerup', up);
    cv.addEventListener('pointerleave', up);
    new ResizeObserver(() => this._resize()).observe(el);

    this._kd = (e) => this._key(e, true);
    this._ku = (e) => this._key(e, false);
    this._blur = () => { this.keys = {}; this.fireHeld = false; if (this.state !== 'over') this.paused = true; this._showPause(); };
    this._loop = () => this._frame();
  }

  _resize() {
    if (!this.renderer) return;
    const w = Math.max(this.el.clientWidth, 320);
    const h = Math.max(this.el.clientHeight, 240);
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = w + 'px';
    this.renderer.domElement.style.height = h + 'px';
    this.composer.setSize(w, h);
    this.bloom.resolution.set(w * 0.5, h * 0.5);
    const a = w / h;
    this.camera.aspect = a;
    // keep the whole playfield in view on narrow windows
    const k = Math.max(1, 1.25 / a);
    this.camera.position.set(0, -15.5 * k, 21 * k);
    this.camera.lookAt(0, 0.6, 0);
    this.camera.updateProjectionMatrix();
  }

  _buildStars() {
    this.starLayers = [];
    const palette = [0xffffff, 0x9fd8ff, 0xffd27a, 0xff7ad9, 0x8aff9f];
    [[-6, 0.09, 2.5, 260], [-18, 0.14, 6, 240], [-40, 0.26, 11, 200]].forEach(([z, size, speed, n]) => {
      const pos = new Float32Array(n * 3);
      const col = new Float32Array(n * 3);
      const c = new THREE.Color();
      for (let i = 0; i < n; i++) {
        pos.set([rand(-45, 45), rand(-45, 45), z + rand(-3, 3)], i * 3);
        c.setHex(palette[(Math.random() * palette.length) | 0]).multiplyScalar(rand(0.5, 1.3));
        col.set([c.r, c.g, c.b], i * 3);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.BufferAttribute(col, 3));
      const m = new THREE.PointsMaterial({ size: size * 3, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
      const p = new THREE.Points(g, m);
      p.frustumCulled = false;
      this.scene.add(p);
      this.starLayers.push({ p, pos, speed });
    });
  }

  // ------------------------------------------------------------------ models
  _buildModels() {
    const std = (color, emissive, ei = 0.5, extra = {}) => new THREE.MeshStandardMaterial({
      color, emissive: emissive == null ? color : emissive, emissiveIntensity: ei, metalness: 0.35, roughness: 0.35, ...extra,
    });
    const glow = (hex, k = 2.5) => new THREE.MeshBasicMaterial({ color: new THREE.Color(hex).multiplyScalar(k), toneMapped: false });
    this.mat = {
      hull: std(0xe8eef8, 0x223044, 0.4),
      red: std(0xff3a4a, 0xff1a2a, 0.6),
      canopy: std(0x2a8cff, 0x1a5cff, 0.9),
      engine: glow(0x37e6ff, 3),
      dGold: std(0xffc93d, 0xff9a00, 0.55),
      dFin: std(0x3d8bff, 0x1a4cff, 0.6, { side: THREE.DoubleSide }),
      eye: glow(0xff2a2a, 2.5),
      sBody: std(0xff3d6e, 0xff1050, 0.6),
      sHead: std(0xf4f7ff, 0x8899bb, 0.4),
      sWing: std(0xd8e4ff, 0x6a7cff, 0.5, { transparent: true, opacity: 0.85, side: THREE.DoubleSide }),
      wRing: std(0x2affd5, 0x00c8a0, 0.7),
      wCore: std(0x7dff6a, 0x40ff30, 0.8),
      wRingHit: std(0xb06aff, 0x8a2aff, 0.8),
      wCoreHit: std(0xff6ad8, 0xff2ab0, 0.8),
      shot: glow(0xfff2a0, 3.2),
      bomb: glow(0xff5a3a, 3),
    };
    this.geo = {
      shot: new THREE.BoxGeometry(0.1, 0.7, 0.1),
      bomb: new THREE.OctahedronGeometry(0.17),
    };

    // player turret ship
    const ship = new THREE.Group();
    const M = this.mat;
    const fus = new THREE.Mesh(new THREE.ConeGeometry(0.34, 1.5, 10), M.hull);
    fus.position.y = 0.15;
    const wing = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.34, 0.1), M.hull);
    wing.position.y = -0.3;
    const tips = [-1, 1].map((s) => {
      const t = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.62, 0.14), M.red);
      t.position.set(s * 0.95, -0.2, 0);
      return t;
    });
    const can = new THREE.Mesh(new THREE.SphereGeometry(0.16, 16, 12), M.canopy);
    can.scale.set(1, 1.5, 0.8);
    can.position.set(0, 0.05, 0.2);
    const eng = [-1, 1].map((s) => {
      const e = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.08, 0.3, 12), M.engine);
      e.position.set(s * 0.34, -0.66, 0);
      return e;
    });
    ship.add(fus, wing, can, ...tips, ...eng);
    ship.rotation.x = -0.35; // lean toward the camera so its top shows
    this.ship = ship;
    this.scene.add(ship);
  }

  _makeEnemy(kind) {
    const M = this.mat;
    const g = new THREE.Group();
    const body = new THREE.Group(); // tilts toward the camera
    body.rotation.x = -0.45;
    g.add(body);
    const wings = [];
    if (kind === 0) {
      const core = new THREE.Mesh(new THREE.OctahedronGeometry(0.42), M.dGold);
      core.scale.set(0.9, 1.25, 0.75);
      body.add(core);
      for (const s of [-1, 1]) {
        const shape = new THREE.Shape();
        shape.moveTo(0, 0); shape.lineTo(s * 0.95, 0.45); shape.lineTo(s * 0.7, -0.4); shape.closePath();
        const fin = new THREE.Mesh(new THREE.ShapeGeometry(shape), M.dFin);
        const piv = new THREE.Group();
        piv.position.x = s * 0.22;
        piv.add(fin);
        body.add(piv);
        wings.push({ piv, s, axis: 'y' });
        const eye = new THREE.Mesh(new THREE.SphereGeometry(0.07, 8, 6), M.eye);
        eye.position.set(s * 0.14, -0.28, 0.25);
        body.add(eye);
      }
    } else if (kind === 1) {
      const b = new THREE.Mesh(new THREE.CapsuleGeometry(0.2, 0.55, 6, 12), M.sBody);
      body.add(b);
      const head = new THREE.Mesh(new THREE.SphereGeometry(0.2, 14, 10), M.sHead);
      head.position.y = -0.42;
      body.add(head);
      for (const s of [-1, 1]) {
        for (const up of [-1, 1]) {
          const w = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.16, 0.03), M.sWing);
          w.position.x = s * 0.5;
          const piv = new THREE.Group();
          piv.position.y = up * 0.12;
          piv.rotation.z = s * up * 0.5;
          piv.add(w);
          body.add(piv);
          wings.push({ piv, s, up, axis: 'z' });
        }
      }
    } else {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.55, 0.13, 10, 28), M.wRing);
      const core = new THREE.Mesh(new THREE.SphereGeometry(0.33, 18, 12), M.wCore);
      body.add(ring, core);
      const spin = new THREE.Group();
      for (let i = 0; i < 6; i++) {
        const sp = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.32, 8), M.wRing);
        const a = (i * TAU) / 6;
        sp.position.set(Math.cos(a) * 0.8, Math.sin(a) * 0.8, 0);
        sp.rotation.z = a - Math.PI / 2;
        spin.add(sp);
      }
      body.add(spin);
      wings.push({ piv: spin, axis: 'spin' });
      g.userData.ring = ring;
      g.userData.core = core;
      g.userData.spikes = spin;
    }
    this.scene.add(g);
    return { g, wings };
  }

  _buildParticles() {
    const n = 2400;
    this.pN = n;
    this.pPos = new Float32Array(n * 3).fill(-999);
    this.pCol = new Float32Array(n * 3);
    this.pBase = new Float32Array(n * 3);
    this.pVel = new Float32Array(n * 3);
    this.pLife = new Float32Array(n);
    this.pNext = 0;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pPos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(this.pCol, 3));
    const m = new THREE.PointsMaterial({ size: 0.32, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
    this.parts = new THREE.Points(g, m);
    this.parts.frustumCulled = false;
    this.scene.add(this.parts);
  }

  _burst(x, y, colors, count = 46, speed = 7) {
    const c = new THREE.Color();
    for (let i = 0; i < count; i++) {
      const j = this.pNext;
      this.pNext = (this.pNext + 1) % this.pN;
      const a = Math.random() * TAU;
      const v = speed * (0.3 + Math.random());
      this.pPos.set([x, y, rand(-0.3, 0.3)], j * 3);
      this.pVel.set([Math.cos(a) * v, Math.sin(a) * v, rand(-2, 2)], j * 3);
      c.setHex(colors[i % colors.length]).multiplyScalar(2.2);
      this.pBase.set([c.r, c.g, c.b], j * 3);
      this.pLife[j] = rand(0.5, 1.0);
    }
  }

  // ------------------------------------------------------------------ input
  _key(e, down) {
    if (!this.active) return;
    const k = e.key;
    // typing a name: the box gets every key; Esc still leaves (keeping the score)
    if (this.entering) {
      e.stopPropagation();
      if (k === 'Escape' && down) { e.preventDefault(); this.stop(); }
      return;
    }
    const game = ['ArrowLeft', 'ArrowRight', 'ArrowUp', ' ', 'a', 'd', 'A', 'D', 'w', 'W', 'z', 'Z', 'p', 'P', 'Escape'];
    if (!game.includes(k)) return;
    e.preventDefault();
    e.stopPropagation();
    if (k === 'Escape') { if (down) this.stop(); return; }
    if ((k === 'p' || k === 'P') && down && !e.repeat) {
      if (this.state !== 'over') { this.paused = !this.paused; this._showPause(); }
      return;
    }
    const map = { ArrowLeft: 'L', a: 'L', A: 'L', ArrowRight: 'R', d: 'R', D: 'R', ' ': 'F', ArrowUp: 'F', w: 'F', W: 'F', z: 'F', Z: 'F' };
    const m = map[k];
    if (!m) return;
    this.keys[m] = down;
    if (m === 'F' && down && this.paused) { this.paused = false; this._showPause(); }
    if (m === 'F' && down && this.state === 'over' && this.timer <= 0) this._newGame();
    if (m === 'L' || m === 'R') this.mouseAt = 0; // keyboard takes over from the mouse
  }

  _pointer(e) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.ray.setFromCamera(ndc, this.camera);
    const hit = new THREE.Vector3();
    if (this.ray.ray.intersectPlane(this.plane, hit)) {
      this.mouseX = hit.x;
      this.mouseAt = performance.now();
    }
  }

  // ------------------------------------------------------------------ game state
  _newGame() {
    this.score = 0;
    this._topHi();
    this.lives = 2;          // reserve ships
    this.nextLife = 20000;
    this.stage = 0;
    this.shots = 0;
    this.hits = 0;
    this.paused = false;
    this._clearField();
    this.ship.visible = true;
    this.px = 0;
    this.invuln = 0;
    this._nextStage();
    this._hud();
  }

  _clearField() {
    (this.enemies || []).forEach((e) => this.scene.remove(e.g));
    (this.bullets || []).forEach((b) => this.scene.remove(b.m));
    (this.bombs || []).forEach((b) => this.scene.remove(b.m));
    this.enemies = [];
    this.bullets = [];
    this.bombs = [];
  }

  _nextStage() {
    this.stage++;
    this.state = 'intro';
    this.timer = 2.0;
    this.diveTimer = 3;
    this.formT = 0;
    this._msg(`STAGE ${this.stage}`, 'GET READY');
    this._jingle();
    this._hud();
  }

  // Formation slots: wardens on top, stingers, then darters.
  _slots() {
    const s = [];
    for (let i = 0; i < 4; i++) s.push({ kind: 2, x: (i - 1.5) * 2.6, y: 9.2 });
    for (let r = 0; r < 2; r++) for (let i = 0; i < 8; i++) s.push({ kind: 1, x: (i - 3.5) * 2.05, y: 7.6 - r * 1.45 });
    for (let r = 0; r < 2; r++) for (let i = 0; i < 10; i++) s.push({ kind: 0, x: (i - 4.5) * 1.8, y: 4.6 - r * 1.4 });
    return s;
  }

  _spawnWave() {
    const slots = this._slots();
    const take = (kind, n, pick) => {
      const pool = slots.filter((x) => x.kind === kind && !x.used);
      pool.sort(pick);
      return pool.slice(0, n).map((x) => { x.used = true; return x; });
    };
    const center = (a, b) => Math.abs(a.x) - Math.abs(b.x);
    // Paths for each group. Points are mirrored for the right-hand side.
    const topIn = (s) => [V(1.2 * s, TOP + 1), V(1.4 * s, 6), V(3 * s, 0.5), V(6.5 * s, -2), V(8.5 * s, 1.5), V(6 * s, 4.5)];
    const sideIn = (s) => [V(-13 * s, -7), V(-7 * s, -4), V(-2.5 * s, 0.5), V(-3.5 * s, 5), V(-7 * s, 5.5), V(-8 * s, 2), V(-5 * s, 0.5)];
    const groups = [
      { members: [...take(1, 4, center), ...take(0, 4, center)], path: (i) => topIn(i % 2 ? 1 : -1) },
      { members: [...take(2, 4, center), ...take(1, 4, center)], path: () => sideIn(1) },
      { members: take(1, 8, center), path: () => sideIn(-1) },
      { members: take(0, 8, center), path: () => topIn(1) },
      { members: take(0, 8, center), path: () => topIn(-1) },
    ];
    const speed = 13 + this.stage * 0.6;
    groups.forEach((gr, gi) => {
      gr.members.forEach((slot, i) => {
        const { g, wings } = this._makeEnemy(slot.kind);
        g.visible = false;
        const curve = new THREE.CatmullRomCurve3(gr.path(i));
        this.enemies.push({
          kind: slot.kind, g, wings, sx: slot.x, sy: slot.y, hp: KINDS[slot.kind].hp,
          state: 'wait', delay: gi * 2.6 + Math.floor(i / (gi === 0 ? 2 : 1)) * 0.16,
          curve, len: curve.getLength(), u: 0, speed,
          x: 0, y: TOP + 2, vx: 0, vy: -1, phase: Math.random() * TAU, shotsLeft: 0, fireCd: 0,
        });
      });
    });
  }

  _slotPos(e) {
    // sway while the swarm arrives, then breathe in and out
    const settled = this.entryDone;
    const k = settled ? 1 + 0.075 * Math.sin(this.formT * 1.7) : 1;
    const sway = settled ? 0 : Math.sin(this.formT * 0.9) * 1.1;
    return [e.sx * k + sway, 6.5 + (e.sy - 6.5) * k];
  }

  // ------------------------------------------------------------------ frame
  _frame() {
    if (!this.active) return;
    this.raf = requestAnimationFrame(this._loop);
    const now = performance.now();
    const dt = Math.min((now - this.lastT) / 1000, 0.05);
    this.lastT = now;
    if (!this.paused) this._update(dt);
    this.composer.render(dt);
  }

  _update(dt) {
    this.formT += dt;
    // background stars stream past
    for (const L of this.starLayers) {
      const p = L.pos;
      for (let i = 1; i < p.length; i += 3) {
        p[i] -= L.speed * dt;
        if (p[i] < -45) p[i] += 90;
      }
      L.p.geometry.attributes.position.needsUpdate = true;
    }

    // state machine
    if (this.state === 'intro') {
      this.timer -= dt;
      if (this.timer <= 0) {
        this.state = 'play';
        this._msg('');
        this._spawnWave();
      }
    } else if (this.state === 'dead') {
      this.timer -= dt;
      const busy = this.enemies.some((e) => e.state === 'dive');
      if (this.timer <= 0 && !busy) {
        if (this.lives < 0) this._gameOver();
        else {
          this.state = 'play';
          this.ship.visible = true;
          this.px = 0;
          this.invuln = 2.0;
          this._msg('');
        }
      }
    } else if (this.state === 'over') {
      this.timer -= dt;
      if (this.timer <= 0 && !this.overShown) {
        this.overShown = true;
        if (this._qualifies(this.score)) this._askName();
        else this._showOver(null);
      }
    }

    this._updatePlayer(dt);
    this._updateEnemies(dt);
    this._updateShots(dt);
    this._updateParticles(dt);

    if (this.state === 'play' && this.enemies.length === 0) this._nextStage();
  }

  _updatePlayer(dt) {
    const alive = this.state === 'play' || this.state === 'intro';
    if (!alive) return;
    let vx = 0;
    const kb = (this.keys.R ? 1 : 0) - (this.keys.L ? 1 : 0);
    if (kb) vx = kb * 12;
    else if (this.mouseAt && performance.now() - this.mouseAt < 4000 && this.mouseX != null) {
      const d = this.mouseX - this.px;
      vx = Math.max(-12, Math.min(12, d * 10));
    }
    this.px = Math.max(-HALF_W + 1, Math.min(HALF_W - 1, this.px + vx * dt));
    this.ship.position.set(this.px, PLAYER_Y, 0);
    this.ship.rotation.y = -vx * 0.035;
    if (this.invuln > 0) {
      this.invuln -= dt;
      this.ship.visible = Math.floor(this.invuln * 10) % 2 === 0;
    } else this.ship.visible = true;
    // fire: two shots in flight at most
    this.fireCd = (this.fireCd || 0) - dt;
    if ((this.keys.F || this.fireHeld) && this.fireCd <= 0 && this.bullets.length < 2 && this.state === 'play') {
      const m = new THREE.Mesh(this.geo.shot, this.mat.shot);
      m.position.set(this.px, PLAYER_Y + 0.9, 0);
      this.scene.add(m);
      this.bullets.push({ m });
      this.fireCd = 0.16;
      this.shots++;
      this._sfx('shot');
    }
  }

  _updateEnemies(dt) {
    const t = this.formT;
    let entering = false;
    for (const e of this.enemies) {
      // flap / spin
      for (const w of e.wings) {
        if (w.axis === 'y') w.piv.rotation.y = w.s * (0.2 + 0.55 * Math.sin(t * 10 + e.phase));
        else if (w.axis === 'z') w.piv.rotation.z = w.s * w.up * (0.35 + 0.35 * Math.sin(t * 14 + e.phase));
        else w.piv.rotation.z += dt * 2.5;
      }
      const ox = e.x;
      const oy = e.y;
      if (e.state === 'wait') {
        entering = true;
        e.delay -= dt;
        if (e.delay <= 0) { e.state = 'enter'; e.u = 0; e.g.visible = true; }
        continue;
      }
      if (e.state === 'enter' || e.state === 'dive') {
        if (e.state === 'enter') entering = true;
        e.u += (e.speed * dt) / e.len;
        const p = e.curve.getPointAt(Math.min(e.u, 1));
        e.x = p.x; e.y = p.y;
        if (e.state === 'dive') this._diverFire(e, dt);
        if (e.u >= 1) {
          if (e.state === 'dive') { e.x = e.sx; e.y = TOP + 1; } // wrap to the top
          e.state = 'home';
        }
      } else if (e.state === 'home') {
        const [tx, ty] = this._slotPos(e);
        const dx = tx - e.x;
        const dy = ty - e.y;
        const d = Math.hypot(dx, dy);
        const step = (9 + this.stage * 0.4) * dt;
        if (d <= step) { e.x = tx; e.y = ty; e.state = 'form'; } else { e.x += (dx / d) * step; e.y += (dy / d) * step; }
      } else if (e.state === 'form') {
        const [tx, ty] = this._slotPos(e);
        e.x = tx; e.y = ty;
      }
      // face the direction of travel; face the turret in formation
      const vx = e.x - ox;
      const vy = e.y - oy;
      let target = 0;
      if (e.state !== 'form' && Math.hypot(vx, vy) > 1e-4) target = Math.atan2(vy, vx) + Math.PI / 2;
      let da = target - e.g.rotation.z;
      da = ((da + Math.PI) % TAU + TAU) % TAU - Math.PI;
      e.g.rotation.z += da * Math.min(1, dt * 10);
      e.g.position.set(e.x, e.y, e.state === 'form' ? 0 : 0.4);
    }
    const was = this.entryDone;
    this.entryDone = !entering && this.enemies.length > 0;
    if (this.entryDone && !was) this.formT = 0;

    // launch dives once the swarm has formed
    if (this.state === 'play' && this.entryDone) {
      this.diveTimer -= dt;
      const diving = this.enemies.filter((e) => e.state === 'dive').length;
      const maxDivers = Math.min(2 + Math.floor(this.stage / 2), 6);
      if (this.diveTimer <= 0 && diving < maxDivers) {
        this.diveTimer = Math.max(0.55, 2.4 - this.stage * 0.22) * rand(0.7, 1.3);
        this._launchDive();
      }
    }
  }

  _launchDive() {
    const ready = this.enemies.filter((e) => e.state === 'form');
    if (!ready.length) return;
    // wardens are rarer but bring escorts
    const wardens = ready.filter((e) => e.kind === 2);
    const lead = wardens.length && Math.random() < 0.3 ? wardens[(Math.random() * wardens.length) | 0] : ready[(Math.random() * ready.length) | 0];
    const side = lead.x < 0 ? -1 : 1;
    const px = this.px;
    const path = (ox, oy) => [
      V(lead.x + ox, lead.y + oy),
      V(lead.x + side * 1.4 + ox, lead.y + 1.3 + oy),
      V(lead.x + side * 3 + ox, lead.y - 0.2 + oy),
      V((lead.x + px) / 2 + ox, 1.5 + oy),
      V(px - side * 2.5 + ox, -4 + oy),
      V(px + side * 1.5 + ox, -9 + oy),
      V(px + side * 3.5 + ox, BOTTOM - 1 + oy),
    ];
    const go = (e, ox, oy) => {
      e.curve = new THREE.CatmullRomCurve3(path(ox, oy));
      e.len = e.curve.getLength();
      e.u = 0;
      e.state = 'dive';
      e.speed = (e.kind === 1 ? 12.5 : 11.5) + this.stage * 0.7;
      e.shotsLeft = Math.min(1 + Math.floor(this.stage / 2), 3);
      e.fireCd = rand(0.2, 0.8);
    };
    go(lead, 0, 0);
    if (lead.kind === 2) {
      const escorts = ready.filter((e) => e.kind === 1 && e !== lead && Math.abs(e.x - lead.x) < 3).slice(0, 2);
      escorts.forEach((e, i) => go(e, (i ? 1 : -1) * 1.3, -1.1));
    }
    this._sfx('dive');
  }

  _diverFire(e, dt) {
    e.fireCd -= dt;
    if (e.shotsLeft <= 0 || e.fireCd > 0 || e.y > 8 || e.y < -2 || this.state !== 'play') return;
    if (this.bombs.length >= 10 + this.stage) return;
    e.shotsLeft--;
    e.fireCd = rand(0.35, 0.8);
    const m = new THREE.Mesh(this.geo.bomb, this.mat.bomb);
    m.position.set(e.x, e.y - 0.5, 0);
    this.scene.add(m);
    const dx = this.px - e.x;
    const dy = PLAYER_Y - e.y;
    const d = Math.hypot(dx, dy) || 1;
    const sp = 9 + this.stage * 0.5;
    let vx = (dx / d) * sp;
    vx = Math.max(-4, Math.min(4, vx));
    this.bombs.push({ m, vx, vy: -Math.max(6, Math.abs((dy / d) * sp)) });
  }

  _updateShots(dt) {
    // player shots up the field
    for (let i = this.bullets.length - 1; i >= 0; i--) {
      const b = this.bullets[i];
      b.m.position.y += 30 * dt;
      let hit = false;
      for (let j = this.enemies.length - 1; j >= 0; j--) {
        const e = this.enemies[j];
        if (e.state === 'wait') continue;
        const k = KINDS[e.kind];
        if (Math.hypot(b.m.position.x - e.x, b.m.position.y - e.y) < k.r) {
          hit = true;
          this.hits++;
          this._hitEnemy(e, j);
          break;
        }
      }
      if (hit || b.m.position.y > TOP + 1) {
        this.scene.remove(b.m);
        this.bullets.splice(i, 1);
      }
    }
    // enemy shots down
    for (let i = this.bombs.length - 1; i >= 0; i--) {
      const b = this.bombs[i];
      b.m.position.x += b.vx * dt;
      b.m.position.y += b.vy * dt;
      b.m.rotation.z += dt * 8;
      let gone = b.m.position.y < BOTTOM;
      if (!gone && this._playerHittable() && Math.hypot(b.m.position.x - this.px, b.m.position.y - PLAYER_Y) < 0.6) {
        gone = true;
        this._killPlayer();
      }
      if (gone) { this.scene.remove(b.m); this.bombs.splice(i, 1); }
    }
    // rammed by a diver
    if (this._playerHittable()) {
      for (let j = this.enemies.length - 1; j >= 0; j--) {
        const e = this.enemies[j];
        if (e.state === 'wait' || e.state === 'form') continue;
        if (Math.hypot(e.x - this.px, e.y - PLAYER_Y) < KINDS[e.kind].r + 0.55) {
          this._destroyEnemy(e, j, false);
          this._killPlayer();
          break;
        }
      }
    }
  }

  _playerHittable() { return this.state === 'play' && this.invuln <= 0; }

  _hitEnemy(e, j) {
    e.hp--;
    if (e.hp > 0) {
      // wardens change colour after the first hit
      e.g.userData.ring.material = this.mat.wRingHit;
      e.g.userData.core.material = this.mat.wCoreHit;
      e.g.userData.spikes.children.forEach((c) => { c.material = this.mat.wRingHit; });
      this._sfx('clang');
      return;
    }
    this._destroyEnemy(e, j, true);
  }

  _destroyEnemy(e, j, scored) {
    const k = KINDS[e.kind];
    if (scored) this._addScore(e.state === 'form' ? k.pts : k.dive);
    const colors = e.kind === 0 ? [0xffc93d, 0x3d8bff, 0xffffff] : e.kind === 1 ? [0xff3d6e, 0xd8e4ff, 0xffffff] : [0x2affd5, 0x7dff6a, 0xb06aff];
    this._burst(e.x, e.y, colors, e.kind === 2 ? 70 : 46);
    this.scene.remove(e.g);
    this.enemies.splice(j, 1);
    this._sfx('boom');
  }

  _killPlayer() {
    this._burst(this.px, PLAYER_Y, [0xffffff, 0xff3a4a, 0x37e6ff, 0xffd27a], 120, 10);
    this.ship.visible = false;
    this.lives--;
    this.state = 'dead';
    this.timer = 2.2;
    this._sfx('die');
    this._hud();
    if (this.lives >= 0) this._msg('', 'READY');
  }

  _gameOver() {
    this.state = 'over';
    this.timer = 1.2;
    this.overShown = false;
    this.keys = {};
    this.fireHeld = false;
    this._msg('GAME OVER');
  }

  _askName() {
    this.entering = true;
    this._msg('');
    this.ui.entryScore.textContent = `${String(this.score).padStart(6, '0')} \u00b7 STAGE ${this.stage}`;
    this.ui.name.value = cleanName(store.get(NAME_KEY));
    this.ui.entry.classList.add('on');
    this.ui.name.focus();
    this.ui.name.select();
  }

  _submitName() {
    if (!this.entering) return;
    this.entering = false;
    this.ui.entry.classList.remove('on');
    this.ui.name.blur();
    const entry = this._record(this.ui.name.value, this.score, this.stage);
    this._hud();
    // a short pause so the Enter that saved the name does not also restart
    this.timer = 0.4;
    this.overShown = true;
    this._showOver(entry);
  }

  _msgNote(text) {
    const s = this.ui.msg.querySelector('.s');
    if (s && !s.querySelector('.note')) s.insertAdjacentHTML('beforeend', `<span class="note">${esc(text)}</span>`);
  }

  _showOver(mine) {
    let marked = false;
    const rows = this.board.map((r, i) => {
      const me = !marked && mine && r.name === cleanName(mine.name) && r.score === mine.score && r.stage === mine.stage;
      if (me) marked = true;
      const cls = me ? ' class="me"' : '';
      return `<tr${cls}><td>${i + 1}</td><td>${esc(r.name)}</td><td>${String(r.score).padStart(6, '0')}</td><td>${r.stage ? 'STAGE ' + r.stage : ''}</td></tr>`;
    }).join('');
    const table = rows ? `<table class="swarm-board">${rows}</table>` : '';
    this._msg('GAME OVER', this._results() + table + '<span class="again">FIRE TO PLAY AGAIN \u00b7 ESC TO LEAVE</span>');
  }

  _results() {
    const ratio = this.shots ? ((this.hits / this.shots) * 100).toFixed(1) : '0.0';
    return `SHOTS FIRED ${this.shots} \u00b7 HITS ${this.hits} \u00b7 ACCURACY ${ratio}%`;
  }

  _addScore(n) {
    this.score += n;
    if (this.score >= this.nextLife) {
      this.lives++;
      this.nextLife += this.nextLife === 20000 ? 50000 : 70000;
      this._sfx('life');
    }
    if (this.score > this.hi) { this.hi = this.score; this.hiName = 'YOU'; }
    this._hud();
  }

  _updateParticles(dt) {
    const P = this.pPos;
    const Vv = this.pVel;
    for (let j = 0; j < this.pN; j++) {
      if (this.pLife[j] <= 0) continue;
      this.pLife[j] -= dt;
      const i = j * 3;
      if (this.pLife[j] <= 0) { P[i + 1] = -999; this.pCol[i] = this.pCol[i + 1] = this.pCol[i + 2] = 0; continue; }
      P[i] += Vv[i] * dt; P[i + 1] += Vv[i + 1] * dt; P[i + 2] += Vv[i + 2] * dt;
      Vv[i] *= 0.96; Vv[i + 1] *= 0.96;
      const l = Math.min(1, this.pLife[j] * 1.6);
      this.pCol[i] = this.pBase[i] * l; this.pCol[i + 1] = this.pBase[i + 1] * l; this.pCol[i + 2] = this.pBase[i + 2] * l;
    }
    this.parts.geometry.attributes.position.needsUpdate = true;
    this.parts.geometry.attributes.color.needsUpdate = true;
  }

  // ------------------------------------------------------------------ HUD + sound
  _hud() {
    if (!this.ui) return;
    this.ui.score.textContent = String(this.score).padStart(6, '0');
    this.ui.hi.textContent = String(this.hi).padStart(6, '0');
    this.ui.hiname.textContent = this.hiName || '';
    this.ui.stage.textContent = String(this.stage);
    this.ui.lives.innerHTML = '<span class="ship"></span>'.repeat(Math.max(0, this.lives));
  }

  _msg(title, sub = '') {
    this.ui.msg.innerHTML = title || sub ? `<div class="t">${title}</div>${sub ? `<div class="s">${sub}</div>` : ''}` : '';
  }

  _showPause() {
    if (this.paused) this._msg('PAUSED', 'P OR FIRE TO RESUME');
    else if (this.state === 'play') this._msg('');
  }

  _sfx(kind) {
    const a = this.audio;
    if (!a || !a.ctx || !a.enabled) return;
    if (kind === 'shot') a.tone(1500, 0.07, 'square', 0.045, -1000);
    else if (kind === 'boom') { a.noise(0.18, 700, 0.28); a.tone(220, 0.14, 'sawtooth', 0.06, -150); }
    else if (kind === 'clang') a.tone(700, 0.1, 'triangle', 0.1, 500);
    else if (kind === 'dive') a.tone(1100, 0.45, 'sine', 0.04, -800);
    else if (kind === 'die') { a.noise(0.7, 300, 0.45); a.tone(420, 0.8, 'sawtooth', 0.1, -380); }
    else if (kind === 'life') [880, 1175, 1568].forEach((f, i) => setTimeout(() => a.tone(f, 0.1, 'triangle', 0.1), i * 90));
  }

  _jingle() {
    const a = this.audio;
    if (!a || !a.ctx || !a.enabled) return;
    [392, 523, 659, 784, 659, 1046].forEach((f, i) => setTimeout(() => a.tone(f, 0.13, 'triangle', 0.09), i * 110));
  }
}
