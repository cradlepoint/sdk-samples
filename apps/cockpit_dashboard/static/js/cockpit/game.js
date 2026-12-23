// Perimeter Defense: an intrusion prevention system you play from the gunner
// station. AI attack bots (scanners, botnet nodes and rogue AIs) fly in from
// the dark network edge toward your firewall dome. Shoot them down before they
// reach it, and shoot down the exploit packets the rogue AIs fire.
//
// It is a real 3D scene: physically shaded bots (bots.js), an image based
// lighting environment, a hex-grid firewall dome, glossy ground, debris, sparks
// and bloom. No image or model files. It runs in its own overlay with its own
// renderer; the cockpit stops rendering while it is open (main.js).
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { buildEnvironment } from './materials.js';
import { createBot, botKit, glowTexture, createTurretGun } from './bots.js';
import { Sky } from './sky.js';
import { GameSound } from './gamesound.js';

const DOME_R = 32;          // radius of the firewall dome around the turret
const SPAWN_D = 175;
const SND_KEY = 'cockpit_ips_sound';
const NAME_KEY = 'cockpit_swarm_name'; // kept from the old game so saved names carry over
const BOARD_SIZE = 5;
const NAME_MAX = 10;
const DEFAULT_NAME = 'PILOT';
const TAU = Math.PI * 2;
const MAX_HP = 100;

// names are short arcade tags: upper case letters, digits and a few marks
const cleanName = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9 ._-]/g, '').trim().slice(0, NAME_MAX);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* storage may be blocked */ } },
};
const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function normBoard(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r) => r && Number(r.score) > 0)
    .map((r) => ({ name: cleanName(r.name) || DEFAULT_NAME, score: Math.floor(Number(r.score)), stage: Math.floor(Number(r.stage)) || 0, ts: Number(r.ts) || 0 }))
    .sort((a, b) => b.score - a.score)
    .slice(0, BOARD_SIZE);
}

// bot kinds: points, hit radius (world units), hit points, speed, damage to the
// perimeter if it gets through, model scale, label colour
const KINDS = [
  { name: 'SCANNER BOT', short: 'SCANNER', pts: 50, r: 2.4, hp: 1, speed: 19, dmg: 5, scale: 2.6, col: '#ffb02e' },
  { name: 'BOTNET NODE', short: 'BOTNET', pts: 100, r: 2.7, hp: 2, speed: 13, dmg: 9, scale: 2.8, col: '#ff6a3d' },
  { name: 'ROGUE AI', short: 'ROGUE AI', pts: 400, r: 4.4, hp: 6, speed: 11, dmg: 18, scale: 3.4, col: '#ff4fd8' },
];

// ------------------------------------------------------------------ textures
// ------------------------------------------------------------------ shaders

// post: lens fringing, vignette, grain, and a red flash when the perimeter is hit
const FX = {
  uniforms: { tDiffuse: { value: null }, uTime: { value: 0 }, uDmg: { value: 0 }, uAspect: { value: 1 } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }',
  fragmentShader: `uniform sampler2D tDiffuse; uniform float uTime; uniform float uDmg; uniform float uAspect; varying vec2 vUv;
    float rnd(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233)))*43758.5453); }
    void main(){
      vec2 c = vUv - 0.5;
      float r2 = dot(c*vec2(uAspect,1.0), c*vec2(uAspect,1.0));
      float ca = 0.0004 + r2*0.004 + uDmg*0.004;
      vec3 col;
      col.r = texture2D(tDiffuse, vUv + c*ca).r;
      col.g = texture2D(tDiffuse, vUv).g;
      col.b = texture2D(tDiffuse, vUv - c*ca).b;
      col *= mix(0.55, 1.0, smoothstep(1.0, 0.18, length(c*vec2(uAspect*0.8,1.0)*1.3)));
      col += (rnd(vUv*vec2(1920.,1080.) + uTime) - 0.5) * 0.02;
      col = mix(col, col*vec3(1.5,0.45,0.4) + vec3(0.12,0.0,0.0), uDmg*0.5);
      col *= 0.94 + 0.06*sin(vUv.y*900.0);
      gl_FragColor = vec4(col, 1.0);
    }`,
};

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _hit = new THREE.Vector3();
const _dummy = new THREE.Object3D();
const _up = new THREE.Vector3(0, 1, 0);

// Swept test of a segment against a sphere. Returns the fraction along the
// segment (0..1) of the closest approach, or -1 for a miss.
function sweep(p0, p1, c, R, out) {
  _w.copy(p1).sub(p0);
  const l2 = _w.lengthSq();
  let t = l2 > 0 ? ((c.x - p0.x) * _w.x + (c.y - p0.y) * _w.y + (c.z - p0.z) * _w.z) / l2 : 0;
  t = clamp(t, 0, 1);
  out.copy(p0).addScaledVector(_w, t);
  return out.distanceToSquared(c) <= R * R ? t : -1;
}

export class PerimeterDefense {
  constructor(host, audio, opts = {}) {
    this.host = host;
    this.audio = audio;
    this.onExit = opts.onExit || (() => {});
    this.onHi = opts.onHi || (() => {});
    // the cockpit's current star speed, so the game's stars match its rear windows
    this.getSpeed = opts.getSpeed || (() => 1);
    this.active = false;
    this.built = false;
    this.board = [];
    this._topHi();
    this.refreshBoard();
    this.keys = {};
    this.entering = false;
    this.score = 0;
    this.snd = new GameSound();
    this.snd.muted = store.get(SND_KEY) === 'off';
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
    this.sky.speed = this.getSpeed(); // start at the cockpit's speed, no ramp
    this.active = true;
    this.el.classList.add('on');
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    window.addEventListener('keydown', this._kd, true);
    window.addEventListener('keyup', this._ku, true);
    window.addEventListener('blur', this._blur);
    this.snd.start();
    this._soundBtn();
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
    this.snd.stop();
    this._clearField();
    this.el.classList.remove('on');
    this.onExit();
  }

  // ------------------------------------------------------------------ setup
  _build() {
    this.built = true;
    const el = document.createElement('div');
    el.className = 'ips';
    el.innerHTML = `
      <div class="ips-hud">
        <div class="ips-col"><span class="lbl">SCORE</span><span data-k="score">0</span></div>
        <div class="ips-col mid"><span class="lbl">HIGH SCORE</span><span data-k="hi">0</span><span class="who" data-k="hiname"></span></div>
        <div class="ips-col end"><span class="lbl">WAVE</span><span data-k="stage">1</span></div>
      </div>
      <div class="ips-integrity" data-k="integrity">
        <span class="lbl">PERIMETER INTEGRITY</span>
        <div class="bar"><i data-k="hpbar"></i></div>
        <span class="num" data-k="hpnum">100%</span>
      </div>
      <div class="ips-feed" data-k="feed"></div>
      <div class="ips-msg" data-k="msg"></div>
      <form class="ips-entry" data-k="entry" autocomplete="off">
        <div class="t">NEW HIGH SCORE</div>
        <div class="s" data-k="entryScore"></div>
        <label for="ips-name">ENTER YOUR NAME</label>
        <div class="row">
          <input id="ips-name" data-k="name" type="text" maxlength="${NAME_MAX}" spellcheck="false" autocapitalize="characters">
          <button type="submit">SAVE</button>
        </div>
        <div class="hint">Enter to save \u00b7 up to ${NAME_MAX} letters or digits</div>
      </form>
      <div class="ips-help">Mouse or arrow keys / WASD to aim \u00b7 Click or Space to fire \u00b7 M sound \u00b7 P pause \u00b7 Esc leave the turret</div>
      <button type="button" class="ips-exit ips-snd" data-k="snd">SOUND ON</button>
      <button type="button" class="ips-exit" data-k="exit">LEAVE TURRET</button>`;
    this.host.appendChild(el);
    this.el = el;
    this.ui = {};
    el.querySelectorAll('[data-k]').forEach((n) => { this.ui[n.dataset.k] = n; });
    this.ui.exit.addEventListener('click', (e) => { e.stopPropagation(); this.stop(); });
    this.ui.snd.addEventListener('click', (e) => { e.stopPropagation(); this._toggleSound(); });
    this.ui.entry.addEventListener('submit', (e) => { e.preventDefault(); this._submitName(); });
    this.ui.entry.addEventListener('pointerdown', (e) => e.stopPropagation());
    // show the name as it will be saved (upper case, allowed characters only)
    this.ui.name.addEventListener('input', () => {
      const v = this.ui.name.value.toUpperCase().replace(/[^A-Z0-9 ._-]/g, '').slice(0, NAME_MAX);
      if (v !== this.ui.name.value) this.ui.name.value = v;
    });

    const r = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
    this.pr = Math.min(window.devicePixelRatio || 1, 1.5);
    r.setPixelRatio(this.pr);
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.1;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.domElement.className = 'ips-canvas';
    el.prepend(r.domElement);
    this.renderer = r;

    // 2D overlay for the crosshair and target brackets
    const hc = document.createElement('canvas');
    hc.className = 'ips-hudcv';
    r.domElement.after(hc);
    this.hudCv = hc;
    this.hudCtx = hc.getContext('2d');

    const scene = new THREE.Scene();
    scene.environment = buildEnvironment(r);
    scene.environmentIntensity = 0.9;
    this.scene = scene;
    this.camera = new THREE.PerspectiveCamera(66, 1, 0.05, 1500);
    this.camera.rotation.order = 'YXZ';

    scene.add(new THREE.HemisphereLight(0x4a6a9a, 0x05070c, 0.7));
    const key = new THREE.DirectionalLight(0xcfe0ff, 2.6);
    key.position.set(-60, 90, 20);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0x9fbcff, 3.2); // lights the faces turned toward the turret
    fill.position.set(10, 20, 90);
    scene.add(fill);
    const back = new THREE.DirectionalLight(0xff4a3a, 0.15);
    back.position.set(30, 10, -90);
    scene.add(back);

    this.composer = new EffectComposer(r, new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4 }));
    this.composer.addPass(new RenderPass(scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(512, 512), 0.45, 0.5, 1.0);
    this.composer.addPass(this.bloom);
    this.fx = new ShaderPass(FX);
    this.composer.addPass(this.fx);
    this.composer.addPass(new OutputPass());

    this._buildWorld();
    this._buildGun();
    this._buildFx();

    this.ray = new THREE.Raycaster();
    this.cur = new THREE.Vector2(0, 0.1); // crosshair, in screen coordinates -1..1
    const cv = r.domElement;
    cv.addEventListener('pointermove', (e) => this._pointer(e));
    cv.addEventListener('pointerdown', (e) => {
      this.snd.resume();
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
    this.W = w;
    this.H = h;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = w + 'px';
    this.renderer.domElement.style.height = h + 'px';
    this.composer.setPixelRatio(this.pr);
    this.composer.setSize(w, h);
    this.bloom.resolution.set(w * 0.5, h * 0.5);
    this.hudCv.width = Math.round(w * this.pr);
    this.hudCv.height = Math.round(h * this.pr);
    this.hudCv.style.width = w + 'px';
    this.hudCv.style.height = h + 'px';
    this.camera.aspect = w / h;
    // keep the middle of the field in view on narrow windows
    this.camera.fov = w / h < 1.4 ? 74 : 66;
    this.camera.updateProjectionMatrix();
    this.fx.uniforms.uAspect.value = w / h;
  }

  // ------------------------------------------------------------------ world
  _buildWorld() {
    const K = botKit();
    const scene = this.scene;
    // deep space: the same nebula, planets and streaming stars as outside the
    // cockpit windows, so the stars rush toward the turret
    this.sky = new Sky(scene);
    this.sky.setRear(true); // stars recede like the cockpit's rear windows

    // the firewall shield is invisible: breaches still register at DOME_R, and
    // the hit uniforms are kept for the game logic, but nothing blocks the view
    this.domeU = { uTime: { value: 0 }, uHit: { value: [0, 1, 2, 3].map(() => new THREE.Vector4(0, 0, 0, 0)) }, uFlash: { value: 0 } };
    this.hitIdx = 0;
    // turret deck under the guns
    const deck = new THREE.Mesh(new THREE.CylinderGeometry(7, 8, 1.2, 48), K.armorDark);
    deck.position.set(0, -2.6, 0);
    scene.add(deck);
  }

  _buildGun() {
    const { gun, muzzles, coilMat } = createTurretGun();
    this.coilMat = coilMat;
    this.muzzles = muzzles;
    gun.scale.setScalar(0.62);
    this.gun = gun;
    this.gunQ = new THREE.Quaternion();
    this.scene.add(gun);
    // cyan muzzle light, kept in the scene at a fixed count so shaders never recompile
    this.muzzleLight = new THREE.PointLight(0x40d8ff, 0, 45, 2);
    this.scene.add(this.muzzleLight);
    this.recoil = 0;
  }

  _buildFx() {
    const K = botKit();
    const scene = this.scene;
    const tex = glowTexture();
    // flashes: additive sprites that swell and fade
    this.flashes = [];
    for (let i = 0; i < 16; i++) {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, toneMapped: false, fog: false }));
      s.visible = false;
      scene.add(s);
      this.flashes.push({ s, t: 0, life: 1, size: 1, on: false });
    }
    this.flashN = 0;
    // shock rings that face the turret
    this.rings = [];
    for (let i = 0; i < 8; i++) {
      const m = new THREE.Mesh(new THREE.RingGeometry(0.86, 1, 56), new THREE.MeshBasicMaterial({
        color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false, fog: false,
      }));
      m.visible = false;
      scene.add(m);
      this.rings.push({ m, t: 0, life: 1, size: 1, on: false });
    }
    this.ringN = 0;
    // armour debris
    const nd = 160;
    this.debris = new THREE.InstancedMesh(new THREE.TetrahedronGeometry(0.3), K.armorFlat, nd);
    this.debris.frustumCulled = false;
    this.debris.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.dList = [];
    for (let i = 0; i < nd; i++) {
      this.dList.push({ p: new THREE.Vector3(), v: new THREE.Vector3(), r: new THREE.Vector3(), w: new THREE.Vector3(), s: 1, life: 0, max: 1 });
      _dummy.scale.setScalar(0);
      _dummy.position.set(0, -999, 0);
      _dummy.updateMatrix();
      this.debris.setMatrixAt(i, _dummy.matrix);
    }
    this.dN = 0;
    scene.add(this.debris);
    // explosion lights
    this.boomLights = [];
    for (let i = 0; i < 3; i++) {
      const l = new THREE.PointLight(0xffa050, 0, 90, 2);
      scene.add(l);
      this.boomLights.push({ l, t: 0, life: 1, peak: 0 });
    }
    this.boomN = 0;
    // sparks
    const n = 3200;
    this.pN = n;
    this.pPos = new Float32Array(n * 3).fill(-9999);
    this.pCol = new Float32Array(n * 3);
    this.pBase = new Float32Array(n * 3);
    this.pVel = new Float32Array(n * 3);
    this.pLife = new Float32Array(n);
    this.pNext = 0;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pPos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(this.pCol, 3));
    this.parts = new THREE.Points(g, new THREE.PointsMaterial({
      size: 0.9, map: tex, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false, fog: false,
    }));
    this.parts.frustumCulled = false;
    scene.add(this.parts);
    // bolt and packet meshes
    this.geo = {
      bolt: new THREE.BoxGeometry(0.09, 0.09, 3.2),
      packet: new THREE.IcosahedronGeometry(0.7, 1),
    };
    this.mat = {
      bolt: new THREE.MeshBasicMaterial({ color: new THREE.Color(0x9fefff).multiplyScalar(4), toneMapped: false, fog: false }),
      packet: new THREE.MeshBasicMaterial({ color: new THREE.Color(0xff5a2a).multiplyScalar(3.2), toneMapped: false }),
    };
    this.packetGlow = new THREE.SpriteMaterial({ map: tex, color: new THREE.Color(0xff4a1a).multiplyScalar(2), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, toneMapped: false, fog: false });
  }

  _flash(pos, size, color, life = 0.45) {
    const f = this.flashes[this.flashN++ % this.flashes.length];
    f.s.position.copy(pos);
    f.s.material.color.set(color).multiplyScalar(2.4);
    f.t = 0; f.life = life; f.size = size; f.on = true;
    f.s.visible = true;
  }

  _ring(pos, size, color, life = 0.6) {
    const f = this.rings[this.ringN++ % this.rings.length];
    f.m.position.copy(pos);
    f.m.lookAt(this.camera.position);
    f.m.material.color.set(color).multiplyScalar(2.2);
    f.t = 0; f.life = life; f.size = size; f.on = true;
    f.m.visible = true;
  }

  _boomLight(pos, peak, color = 0xffa050) {
    const b = this.boomLights[this.boomN++ % this.boomLights.length];
    b.l.position.copy(pos);
    b.l.color.set(color);
    b.t = 0; b.life = 0.5; b.peak = peak;
  }

  _sparks(pos, colors, count, speed, spread = 1) {
    const c = new THREE.Color();
    for (let i = 0; i < count; i++) {
      const j = this.pNext;
      this.pNext = (this.pNext + 1) % this.pN;
      _v.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize().multiplyScalar(speed * (0.25 + Math.random()) * spread);
      this.pPos.set([pos.x, pos.y, pos.z], j * 3);
      this.pVel.set([_v.x, _v.y, _v.z], j * 3);
      c.setHex(colors[i % colors.length]).multiplyScalar(2.6);
      this.pBase.set([c.r, c.g, c.b], j * 3);
      this.pLife[j] = rand(0.4, 1.3);
    }
  }

  _debris(pos, count, speed) {
    for (let i = 0; i < count; i++) {
      const d = this.dList[this.dN++ % this.dList.length];
      d.p.copy(pos);
      d.v.set(Math.random() - 0.5, Math.random() - 0.3, Math.random() - 0.5).normalize().multiplyScalar(speed * (0.3 + Math.random()));
      d.r.set(Math.random() * 6, Math.random() * 6, Math.random() * 6);
      d.w.set(rand(-8, 8), rand(-8, 8), rand(-8, 8));
      d.s = rand(0.5, 1.6);
      d.life = d.max = rand(1.2, 2.6);
    }
  }

  // a full explosion for a bot of the given kind at `pos`
  _explode(pos, kind) {
    const big = kind === 2;
    const sz = [7, 9, 17][kind];
    this._flash(pos, sz, 0xffc070, 0.5);
    this._flash(pos, sz * 0.55, 0xffffff, 0.22);
    this._ring(pos, sz * 1.6, kind === 2 ? 0xff4fd8 : 0xff9a3a, big ? 0.9 : 0.6);
    if (big) this._ring(pos, sz * 2.4, 0xffe0a0, 1.1);
    this._boomLight(pos, big ? 900 : 380);
    this._sparks(pos, [0xffd27a, 0xff7a2a, 0xffffff, 0xff3a2a], big ? 200 : 100, big ? 30 : 20);
    this._debris(pos, [8, 12, 30][kind], big ? 20 : 14);
  }

  // ------------------------------------------------------------------ input
  _key(e, down) {
    if (!this.active) return;
    const k = e.key;
    if (down) this.snd.resume();
    // typing a name: the box gets every key; Esc still leaves (keeping the score)
    if (this.entering) {
      e.stopPropagation();
      if (k === 'Escape' && down) { e.preventDefault(); this.stop(); }
      return;
    }
    const game = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', ' ', 'a', 'd', 'w', 's', 'A', 'D', 'W', 'S', 'p', 'P', 'm', 'M', 'Escape'];
    if (!game.includes(k)) return;
    e.preventDefault();
    e.stopPropagation();
    if (k === 'Escape') { if (down) this.stop(); return; }
    if ((k === 'm' || k === 'M') && down && !e.repeat) { this._toggleSound(); return; }
    if ((k === 'p' || k === 'P') && down && !e.repeat) {
      if (this.state !== 'over') { this.paused = !this.paused; this._showPause(); }
      return;
    }
    const map = { ArrowLeft: 'L', a: 'L', A: 'L', ArrowRight: 'R', d: 'R', D: 'R', ArrowUp: 'U', w: 'U', W: 'U', ArrowDown: 'D', s: 'D', S: 'D', ' ': 'F' };
    const m = map[k];
    if (!m) return;
    this.keys[m] = down;
    if (m === 'F' && down && this.paused) { this.paused = false; this._showPause(); }
    if (m === 'F' && down && this.state === 'over' && this.timer <= 0) this._newGame();
  }

  _toggleSound() {
    this.snd.setMuted(!this.snd.muted);
    store.set(SND_KEY, this.snd.muted ? 'off' : 'on');
    this._soundBtn();
  }

  _soundBtn() { if (this.ui) this.ui.snd.textContent = this.snd.muted ? 'SOUND OFF' : 'SOUND ON'; }

  _pointer(e) {
    const r = this.renderer.domElement.getBoundingClientRect();
    this.cur.set(clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1, 1), clamp(-((e.clientY - r.top) / r.height) * 2 + 1, -1, 1));
  }

  // ------------------------------------------------------------------ game state
  _newGame() {
    this.score = 0;
    this._topHi();
    this.hp = MAX_HP;
    this.nextRepair = 15000;
    this.stage = 0;
    this.shots = 0;
    this.hits = 0;
    this.kills = 0;
    this.paused = false;
    this.botSeq = 0;
    this.shake = 0;
    this.dmgFlash = 0;
    this.hitMark = 0;
    this.fireCd = 0;
    this.overShown = false;
    this._clearField();
    this._nextStage();
    this._hud();
  }

  _clearField() {
    for (const e of this.enemies || []) { this.scene.remove(e.bot.root); e.bot.dispose(); }
    for (const b of this.bolts || []) this.scene.remove(b.m);
    for (const p of this.packets || []) this._dropPacket(p);
    this.enemies = [];
    this.bolts = [];
    this.packets = [];
    this.queue = [];
    if (this.ui) this.ui.feed.innerHTML = '';
  }

  _dropPacket(p) { this.scene.remove(p.m); }

  _nextStage() {
    this.stage++;
    this.state = 'intro';
    this.timer = 2.4;
    this.spawnTimer = 0.5;
    // wave plan: scanners first, botnet nodes from wave 2, rogue AIs from wave 3
    const n = Math.min(8 + this.stage * 3, 40);
    const rogues = this.stage >= 3 ? Math.min(1 + Math.floor((this.stage - 3) / 2), 5) : 0;
    const crawlers = this.stage >= 2 ? Math.floor(n * 0.3) : 0;
    const q = [];
    for (let i = 0; i < n - rogues - crawlers; i++) q.push(0);
    for (let i = 0; i < crawlers; i++) q.splice(Math.floor(Math.random() * (q.length + 1)), 0, 1);
    for (let i = 0; i < rogues; i++) q.splice(Math.floor(q.length * (0.35 + 0.6 * ((i + 1) / (rogues + 1)))), 0, 2);
    this.queue = q;
    this._msg(`WAVE ${this.stage}`, 'INCOMING THREATS');
    this.snd.waveStart();
    this._hud();
  }

  _spawn(kind) {
    const K = KINDS[kind];
    const yaw = rand(-0.72, 0.72);
    const el = rand(0.05, 0.46);
    const base = new THREE.Vector3(Math.sin(yaw) * Math.cos(el), Math.sin(el), -Math.cos(yaw) * Math.cos(el)).multiplyScalar(SPAWN_D);
    const target = new THREE.Vector3(rand(-4, 4), rand(-3, 3), rand(-4, 4));
    const dir = target.clone().sub(base).normalize();
    const side = new THREE.Vector3().crossVectors(dir, _up).normalize();
    const up2 = new THREE.Vector3().crossVectors(side, dir).normalize();
    const bot = createBot(kind);
    bot.root.scale.setScalar(K.scale);
    this.scene.add(bot.root);
    const k = Math.min(1 + this.stage * 0.035, 1.6);
    const e = {
      kind, bot, id: ++this.botSeq, hp: K.hp, r: K.r,
      base, pos: base.clone(), target, side, up2, speed: K.speed * k * rand(0.9, 1.1),
      amp: kind === 0 ? rand(5, 13) : kind === 1 ? rand(3, 7) : 0, wf: rand(0.5, 1.2), wp: rand(0, TAU),
      jink: new THREE.Vector3(), jinkT: rand(1, 2.2),
      state: 'in', hold: rand(66, 82), orbit: Math.random() < 0.5 ? 1 : -1, fireCd: rand(1.5, 3), charge: 0, age: 0, bank: 0, prevX: base.x,
      sx: 0, sy: 0, sr: 0, sd: 0, on: false,
    };
    e.bot.root.position.copy(base);
    this.enemies.push(e);
    return e;
  }

  // ------------------------------------------------------------------ frame
  _frame() {
    if (!this.active) return;
    this.raf = requestAnimationFrame(this._loop);
    const now = performance.now();
    const dt = Math.min((now - this.lastT) / 1000, 0.05);
    this.lastT = now;
    this.time = (this.time || 0) + dt;
    if (!this.paused) this._update(dt);
    else this.snd.threat(null);
    this._camera(dt);
    this.fx.uniforms.uTime.value = this.time;
    this.fx.uniforms.uDmg.value = this.dmgFlash;
    this.composer.render(dt);
    this._drawHud();
  }

  _update(dt) {
    const t = this.time;
    this.sky.update(dt, t, this.getSpeed());
    this.sky.setAlert(this.dmgFlash * 0.7);
    this.domeU.uTime.value = t;
    this.domeU.uFlash.value = Math.max(0, this.domeU.uFlash.value - dt * 1.6);
    this.dmgFlash = Math.max(0, this.dmgFlash - dt * 1.5);
    this.shake = Math.max(0, this.shake - dt * 1.4);
    this.hitMark = Math.max(0, this.hitMark - dt);

    if (this.state === 'intro' || this.state === 'clear') {
      this.timer -= dt;
      if (this.timer <= 0) {
        if (this.state === 'intro') { this.state = 'play'; this._msg(''); }
        else this._nextStage();
      }
    } else if (this.state === 'over') {
      this.timer -= dt;
      if (this.timer <= 0 && !this.overShown) {
        this.overShown = true;
        if (this._qualifies(this.score)) this._askName();
        else this._showOver(null);
      }
    }

    // keyboard moves the crosshair
    const kx = (this.keys.R ? 1 : 0) - (this.keys.L ? 1 : 0);
    const ky = (this.keys.U ? 1 : 0) - (this.keys.D ? 1 : 0);
    if (kx || ky) this.cur.set(clamp(this.cur.x + kx * 1.7 * dt, -1, 1), clamp(this.cur.y + ky * 1.7 * dt, -1, 1));

    this._updateAim(dt);
    if (this.state === 'play') this._spawnWave(dt);
    this._updateEnemies(dt);
    this._updateShots(dt);
    this._updateFx(dt);
    const th = [0, 1, 2].map(() => ({ d: 1e9, n: 0, pan: 0 }));
    for (const e of this.enemies) {
      const x = th[e.kind];
      x.n++;
      const d = e.pos.length();
      if (d < x.d) { x.d = d; x.pan = this._pan(e.pos); }
    }
    this.snd.threat(th);
    if (this.hp < 35 && this.state === 'play') this.snd.lowAlarm();

    if (this.state === 'play' && !this.queue.length && !this.enemies.length) this._waveClear();
  }

  _spawnWave(dt) {
    if (!this.queue.length) return;
    this.spawnTimer -= dt;
    if (this.spawnTimer > 0) return;
    const open = this.enemies.length;
    if (open >= 6 + this.stage) { this.spawnTimer = 0.5; return; }
    const group = Math.min(this.queue.length, 1 + ((Math.random() * Math.min(3, 1 + this.stage * 0.5)) | 0));
    for (let i = 0; i < group; i++) {
      const kind = this.queue.shift();
      this._spawn(kind);
      if (kind === 2) break; // rogue AIs come alone
    }
    this.spawnTimer = Math.max(0.9, 3.2 - this.stage * 0.14) * rand(0.7, 1.3);
  }

  _waveClear() {
    this.state = 'clear';
    this.timer = 3;
    const bonus = Math.round(this.hp) * 10;
    this._addScore(bonus);
    const before = this.hp;
    this.hp = Math.min(MAX_HP, this.hp + 10);
    this._msg(`WAVE ${this.stage} CLEARED`, `PERIMETER BONUS +${bonus}${this.hp > before ? ' \u00b7 INTEGRITY +' + Math.round(this.hp - before) + '%' : ''}`);
    this.snd.waveClear();
    this._hud();
  }

  // the muzzle aim point: where the crosshair ray first meets a threat, or far away
  _pan(pos) { return clamp(pos.x / Math.max(20, Math.abs(pos.z) * 0.8), -1, 1); }

  _updateAim(dt) {
    const cam = this.camera;
    // the turret swings gently toward the cursor
    this.camYaw = (this.camYaw || 0) + (-this.cur.x * 0.14 - (this.camYaw || 0)) * (1 - Math.exp(-6 * dt));
    this.camPitch = (this.camPitch || 0) + (this.cur.y * 0.07 - (this.camPitch || 0)) * (1 - Math.exp(-6 * dt));
    cam.position.set(0, 0, 0);
    cam.rotation.set(this.camPitch, this.camYaw, 0);
    cam.updateMatrixWorld(true);
    this.ray.setFromCamera(this.cur, cam);
    const o = this.ray.ray.origin;
    const d = this.ray.ray.direction;
    let best = 110;
    let locked = null;
    const test = (c, R, who) => {
      _w.copy(c).sub(o);
      const tca = _w.dot(d);
      if (tca < 3) return;
      const d2 = _w.lengthSq() - tca * tca;
      if (d2 > R * R) return;
      const tt = tca - Math.sqrt(R * R - d2);
      if (tt < best) { best = tt; locked = who; }
    };
    for (const e of this.enemies) test(e.pos, e.r + 0.8, e);
    for (const p of this.packets) test(p.pos, 1.5, p);
    this.locked = locked;
    this.aim = this.aim || new THREE.Vector3();
    this.aim.copy(o).addScaledVector(d, best);
  }

  _camera(dt) {
    if (!this.aim) return;
    const cam = this.camera;
    const s = this.shake * this.shake;
    if (s > 0) cam.position.set((Math.random() - 0.5) * s * 0.5, (Math.random() - 0.5) * s * 0.5, 0);
    cam.updateMatrixWorld(true);
    // gun hangs below the camera and swings to point at the aim point
    this.recoil = Math.max(0, this.recoil - dt * 7);
    _v.set(0, -0.62, -0.3 - this.recoil * 0.15).applyMatrix4(cam.matrixWorld);
    this.gun.position.copy(_v);
    _w.copy(this.aim);
    this.gun.lookAt(_w);
    this.gunQ.copy(this.gun.quaternion);
    this.gun.updateMatrixWorld(true);
    const pulse = 1.0 + this.recoil * 3;
    this.coilMat.color.set(0x40d8ff).multiplyScalar(pulse);
    this.muzzleLight.intensity = this.recoil * 260;
    this.muzzleLight.position.copy(this.muzzles[0].getWorldPosition(_hit)).addScaledVector(_w.sub(_hit).normalize(), 2);
  }

  _updateEnemies(dt) {
    const t = this.time;
    for (let i = this.enemies.length - 1; i >= 0; i--) {
      const e = this.enemies[i];
      if (!e) continue; // the perimeter fell and the field was cleared
      const K = KINDS[e.kind];
      e.age += dt;
      const prev = e.pos.x;
      if (e.kind === 2) this._rogue(e, dt);
      else {
        _v.copy(e.target).sub(e.base);
        const dist = _v.length() || 1;
        _v.divideScalar(dist);
        e.base.addScaledVector(_v, e.speed * dt);
        // weave in the plane across the approach; botnet nodes also dash sideways
        const amp = e.amp * clamp((dist - DOME_R) / 70, 0.3, 1);
        if (e.kind === 1) {
          e.jinkT -= dt;
          if (e.jinkT <= 0) { e.jinkT = rand(1.1, 2.2); e.jink.copy(e.side).multiplyScalar((Math.random() < 0.5 ? -1 : 1) * rand(9, 16)).addScaledVector(e.up2, rand(-6, 6)); }
          e.base.addScaledVector(e.jink, dt);
          e.jink.multiplyScalar(Math.exp(-2.2 * dt));
        }
        e.pos.copy(e.base)
          .addScaledVector(e.side, Math.sin(t * e.wf + e.wp) * amp)
          .addScaledVector(e.up2, Math.cos(t * e.wf * 0.8 + e.wp) * amp * 0.6);
        if (e.pos.length() <= DOME_R + e.r * 0.4) { this._breach(e, i); continue; }
      }
      const root = e.bot.root;
      root.position.copy(e.pos);
      root.lookAt(0, 0, 0);
      const vx = (e.pos.x - prev) / Math.max(dt, 1e-3);
      e.bank += (clamp(-vx * 0.04, -0.6, 0.6) - e.bank) * Math.min(1, dt * 4);
      root.rotateZ(e.bank);
      e.bot.charge = e.charge;
      e.bot.damage = 1 - e.hp / K.hp;
      e.bot.update(dt, t);
    }
  }

  _rogue(e, dt) {
    if (e.state === 'in') {
      _v.copy(e.target).sub(e.base).normalize();
      e.base.addScaledVector(_v, e.speed * dt);
      if (e.base.length() <= e.hold) { e.state = 'hold'; }
    } else {
      // circle the dome at a distance, bobbing, and lob exploit packets
      const ang = Math.atan2(e.base.x, -e.base.z) + e.orbit * 0.1 * dt;
      if (Math.abs(ang) > 0.8) e.orbit = -Math.sign(ang);
      const rad = Math.hypot(e.base.x, e.base.z);
      e.base.x = Math.sin(ang) * rad;
      e.base.z = -Math.cos(ang) * rad;
      e.base.y += Math.sin(this.time * 0.9 + e.id) * 0.8 * dt;
      e.fireCd -= dt;
      e.charge = e.fireCd < 0.8 ? 1 - Math.max(0, e.fireCd) / 0.8 : 0;
      if (e.charge > 0 && !e.chSnd) { e.chSnd = true; this.snd.charge(this._pan(e.pos)); }
      if (e.fireCd <= 0 && this.state === 'play') {
        e.fireCd = Math.max(1.3, 3.0 - this.stage * 0.12) * rand(0.8, 1.2);
        e.charge = 0;
        e.chSnd = false;
        this._packet(e);
      }
    }
    e.pos.copy(e.base);
  }

  _packet(e) {
    const m = new THREE.Mesh(this.geo.packet, this.mat.packet);
    const glow = new THREE.Sprite(this.packetGlow);
    glow.scale.setScalar(5);
    m.add(glow);
    m.position.copy(e.pos);
    this.scene.add(m);
    const target = new THREE.Vector3(rand(-6, 6), rand(-4, 4), rand(-6, 6));
    const dir = target.sub(e.pos).normalize();
    this.packets.push({ m, pos: m.position, dir, speed: 30 + this.stage * 1.2, age: 0 });
    this.snd.packet(this._pan(e.pos));
  }

  _updateShots(dt) {
    // player bolts
    for (let i = this.bolts.length - 1; i >= 0; i--) {
      const b = this.bolts[i];
      b.p0.copy(b.m.position);
      b.m.position.addScaledVector(b.dir, 300 * dt);
      b.life -= dt;
      let done = b.life <= 0;
      let bestT = 2;
      let who = null;
      let kind = '';
      for (const e of this.enemies) {
        const t = sweep(b.p0, b.m.position, e.pos, e.r + 0.35, _hit);
        if (t >= 0 && t < bestT) { bestT = t; who = e; kind = 'e'; b.hitAt = (b.hitAt || new THREE.Vector3()).copy(_hit); }
      }
      for (const p of this.packets) {
        const t = sweep(b.p0, b.m.position, p.pos, 1.2, _hit);
        if (t >= 0 && t < bestT) { bestT = t; who = p; kind = 'p'; b.hitAt = (b.hitAt || new THREE.Vector3()).copy(_hit); }
      }
      if (who) {
        this.hits++;
        done = true;
        if (kind === 'e') this._hitEnemy(who, b.hitAt, b.dir);
        else this._killPacket(who, true);
      }
      if (done) { this.scene.remove(b.m); this.bolts.splice(i, 1); }
    }
    // exploit packets
    for (let i = this.packets.length - 1; i >= 0; i--) {
      const p = this.packets[i];
      p.age += dt;
      p.m.position.addScaledVector(p.dir, p.speed * dt);
      p.m.rotation.x += dt * 5;
      p.m.rotation.y += dt * 7;
      if (p.pos.length() <= DOME_R + 0.8) {
        this._ripple(p.pos);
        this._flash(p.pos, 5, 0xff6a3a, 0.35);
        this._sparks(p.pos, [0xff7a2a, 0xffd27a], 24, 12);
        this._damage(6, 'EXPLOIT PACKET');
        this._dropPacket(p);
        this.packets.splice(i, 1);
      }
    }
  }

  _hitEnemy(e, at, dir) {
    e.hp--;
    e.bot.flash = 0.08;
    this.hitMark = 0.18;
    this._flash(at, 2.2, 0xaaf0ff, 0.15);
    this._sparks(at, [0xffffff, 0x8fe8ff, 0xffb060], 10, 10);
    if (e.hp > 0) { this.snd.clang(this._pan(at)); this._debris(at, 2, 8); return; }
    this._destroy(e, true);
  }

  _destroy(e, scored) {
    const K = KINDS[e.kind];
    const i = this.enemies.indexOf(e);
    if (i >= 0) this.enemies.splice(i, 1);
    this._explode(e.pos, e.kind);
    this.scene.remove(e.bot.root);
    e.bot.dispose();
    this.snd.explode(this._pan(e.pos), [0.7, 1, 2][e.kind]);
    if (scored) {
      this.kills++;
      this._addScore(K.pts);
      this._feed(`BLOCKED &nbsp;${K.name} #${String(e.id).padStart(4, '0')} &nbsp;+${K.pts}`, '');
    }
  }

  _killPacket(p, scored) {
    const i = this.packets.indexOf(p);
    if (i >= 0) this.packets.splice(i, 1);
    this._flash(p.pos, 5, 0xffd27a, 0.3);
    this._sparks(p.pos, [0xffd27a, 0xff7a2a, 0xffffff], 36, 14);
    this._boomLight(p.pos, 120);
    this._dropPacket(p);
    this.snd.zap(this._pan(p.pos));
    if (scored) this._addScore(25);
  }

  // a bot reached the dome
  _breach(e, i) {
    const K = KINDS[e.kind];
    const p = e.pos.clone().setLength(DOME_R);
    this.enemies.splice(i, 1);
    this._ripple(p);
    this._explode(p, e.kind);
    this.scene.remove(e.bot.root);
    e.bot.dispose();
    this.snd.explode(this._pan(p), [0.7, 1, 2][e.kind]);
    this._damage(K.dmg, `${K.name} #${String(e.id).padStart(4, '0')}`);
  }

  _damage(n, what) {
    if (this.state === 'over') return;
    this.hp = Math.max(0, this.hp - n);
    this.shake = Math.min(1.2, this.shake + 0.5 + n * 0.02);
    this.dmgFlash = Math.min(1, 0.55 + n * 0.02);
    this.domeU.uFlash.value = 1;
    this._feed(`BREACH &nbsp;${what} &nbsp;-${n}%`, 'bad');
    this.snd.breach();
    this._hud();
    if (this.hp <= 0) this._gameOver();
  }

  _ripple(pos) {
    const h = this.domeU.uHit.value[this.hitIdx++ % 4];
    _v.copy(pos).normalize();
    h.set(_v.x, _v.y, _v.z, this.time);
  }

  _gameOver() {
    this.state = 'over';
    this.timer = 1.6;
    this.overShown = false;
    this.keys = {};
    this.fireHeld = false;
    // the firewall collapses: ripples all over the dome and a pile of explosions
    for (let i = 0; i < 4; i++) this._ripple(new THREE.Vector3(rand(-1, 1), rand(0, 0.8), -rand(0.3, 1)).multiplyScalar(DOME_R));
    for (let i = 0; i < 3; i++) this._explode(new THREE.Vector3(rand(-14, 14), rand(-2, 10), -rand(14, 30)), 1);
    for (const e of this.enemies) { this.scene.remove(e.bot.root); e.bot.dispose(); }
    this.enemies = [];
    for (const p of this.packets) this._dropPacket(p);
    this.packets = [];
    this.queue = [];
    this._msg('PERIMETER BREACHED');
    this.snd.threat(null);
    this.snd.gameOver();
  }

  // player fire
  _fire() {
    this.fireCd -= this._dt;
    if (this.fireCd > 0) return;
    this.fireCd = 0.13;
    const muz = this.muzzles[(this.shots++) % 2];
    muz.getWorldPosition(_hit);
    const m = new THREE.Mesh(this.geo.bolt, this.mat.bolt);
    m.position.copy(_hit);
    const dir = _w.copy(this.aim).sub(_hit).normalize().clone();
    m.lookAt(_hit.clone().add(dir));
    this.scene.add(m);
    this.bolts.push({ m, dir, p0: new THREE.Vector3(), life: 1.4 });
    this.recoil = 1;
    this.snd.shot(this.shots % 2 ? 1 : -1);
  }

  _addScore(n) {
    this.score += n;
    if (this.score >= this.nextRepair) {
      this.hp = Math.min(MAX_HP, this.hp + 20);
      this.nextRepair += this.nextRepair <= 15000 ? 35000 : 50000;
      this._feed('SIGNATURES UPDATED &nbsp;INTEGRITY +20%', 'good');
      this.snd.repair();
    }
    if (this.score > this.hi) { this.hi = this.score; this.hiName = 'YOU'; }
    this._hud();
  }

  _updateFx(dt) {
    // firing
    this._dt = dt;
    if ((this.keys.F || this.fireHeld) && (this.state === 'play' || this.state === 'intro' || this.state === 'clear')) this._fire();
    else this.fireCd = Math.max(0, this.fireCd - dt);

    for (const f of this.flashes) {
      if (!f.on) continue;
      f.t += dt;
      const k = f.t / f.life;
      if (k >= 1) { f.on = false; f.s.visible = false; continue; }
      f.s.scale.setScalar(f.size * (0.3 + Math.sqrt(k) * 1.1));
      f.s.material.opacity = (1 - k) * (1 - k);
    }
    for (const f of this.rings) {
      if (!f.on) continue;
      f.t += dt;
      const k = f.t / f.life;
      if (k >= 1) { f.on = false; f.m.visible = false; continue; }
      f.m.scale.setScalar(f.size * (0.1 + 0.9 * Math.sqrt(k)));
      f.m.material.opacity = (1 - k) * 0.9;
    }
    for (const b of this.boomLights) {
      if (b.t >= b.life) { b.l.intensity = 0; continue; }
      b.t += dt;
      b.l.intensity = b.peak * Math.pow(1 - b.t / b.life, 2);
    }
    // debris
    for (let i = 0; i < this.dList.length; i++) {
      const d = this.dList[i];
      if (d.life <= 0) continue;
      d.life -= dt;
      if (d.life <= 0) { _dummy.scale.setScalar(0); _dummy.position.set(0, -999, 0); }
      else {
        d.v.y -= 7 * dt;
        d.v.multiplyScalar(Math.exp(-0.5 * dt));
        d.p.addScaledVector(d.v, dt);
        d.r.addScaledVector(d.w, dt);
        _dummy.position.copy(d.p);
        _dummy.rotation.set(d.r.x, d.r.y, d.r.z);
        _dummy.scale.setScalar(d.s * Math.min(1, d.life / (d.max * 0.3)));
      }
      _dummy.updateMatrix();
      this.debris.setMatrixAt(i, _dummy.matrix);
    }
    this.debris.instanceMatrix.needsUpdate = true;
    // sparks
    const P = this.pPos;
    const Vv = this.pVel;
    for (let j = 0; j < this.pN; j++) {
      if (this.pLife[j] <= 0) continue;
      this.pLife[j] -= dt;
      const i = j * 3;
      if (this.pLife[j] <= 0) { P[i + 1] = -9999; this.pCol[i] = this.pCol[i + 1] = this.pCol[i + 2] = 0; continue; }
      Vv[i + 1] -= 9 * dt;
      P[i] += Vv[i] * dt; P[i + 1] += Vv[i + 1] * dt; P[i + 2] += Vv[i + 2] * dt;
      const damp = Math.exp(-1.4 * dt);
      Vv[i] *= damp; Vv[i + 1] *= damp; Vv[i + 2] *= damp;
      const l = Math.min(1, this.pLife[j] * 1.8);
      this.pCol[i] = this.pBase[i] * l; this.pCol[i + 1] = this.pBase[i + 1] * l; this.pCol[i + 2] = this.pBase[i + 2] * l;
    }
    this.parts.geometry.attributes.position.needsUpdate = true;
    this.parts.geometry.attributes.color.needsUpdate = true;
  }

  // ------------------------------------------------------------------ overlay
  _drawHud() {
    const ctx = this.hudCtx;
    const pr = this.pr;
    const W = this.W;
    const H = this.H;
    ctx.setTransform(pr, 0, 0, pr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const cam = this.camera;
    const f = H / 2 / Math.tan((cam.fov * Math.PI) / 360);
    const cx = (this.cur.x * 0.5 + 0.5) * W;
    const cy = (-this.cur.y * 0.5 + 0.5) * H;
    ctx.lineWidth = 1.5;
    ctx.font = '600 12px "SF Mono", Menlo, Consolas, monospace';
    let near = null;
    let nearD = 1e9;
    const items = this.paused ? [] : this.enemies;
    for (const e of items) {
      _v.copy(e.pos).project(cam);
      if (_v.z > 1 || _v.z < -1) { e.on = false; continue; }
      const dist = e.pos.distanceTo(cam.position);
      e.sx = (_v.x * 0.5 + 0.5) * W;
      e.sy = (-_v.y * 0.5 + 0.5) * H;
      e.sr = Math.max(16, (e.r * 1.25 * f) / dist);
      e.sd = dist;
      e.on = true;
      const d = Math.hypot(e.sx - cx, e.sy - cy);
      if (d < nearD) { nearD = d; near = e; }
      this._bracket(ctx, e.sx, e.sy, e.sr, KINDS[e.kind].col, e === this.locked ? 1 : 0.55);
    }
    for (const p of this.paused ? [] : this.packets) {
      _v.copy(p.pos).project(cam);
      if (_v.z > 1) continue;
      const x = (_v.x * 0.5 + 0.5) * W;
      const y = (-_v.y * 0.5 + 0.5) * H;
      const r = Math.max(12, (1.6 * f) / p.pos.distanceTo(cam.position));
      ctx.strokeStyle = 'rgba(255,90,60,0.9)';
      ctx.beginPath(); ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y); ctx.closePath(); ctx.stroke();
    }
    // label for the threat nearest the crosshair
    if (near && nearD < Math.max(110, near.sr + 40)) {
      const K = KINDS[near.kind];
      const lx = near.sx + near.sr + 10;
      const ly = near.sy - near.sr;
      ctx.fillStyle = 'rgba(2,8,16,0.65)';
      ctx.fillRect(lx - 4, ly - 12, 158, 50);
      ctx.fillStyle = K.col;
      ctx.fillText(`BOT-${String(near.id).padStart(4, '0')}  ${K.short}`, lx, ly);
      ctx.fillStyle = '#9fd8ee';
      ctx.fillText(`RANGE ${Math.max(0, Math.round(near.sd - DOME_R))} m`, lx, ly + 15);
      ctx.fillStyle = K.col;
      ctx.fillText('INTEGRITY ' + '\u25a0'.repeat(near.hp) + '\u25a1'.repeat(K.hp - near.hp), lx, ly + 30);
    }
    // crosshair
    if (!this.paused) {
      const lock = !!this.locked;
      const col = lock ? '#ff5a4a' : '#5de6ff';
      const gap = 7 + this.recoil * 4 + (lock ? -2 : 0);
      ctx.strokeStyle = col;
      ctx.lineWidth = 2;
      ctx.shadowColor = col;
      ctx.shadowBlur = 8;
      ctx.beginPath(); ctx.arc(cx, cy, 15 + this.recoil * 3, 0, TAU); ctx.stroke();
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(cx - 28, cy); ctx.lineTo(cx - gap, cy); ctx.moveTo(cx + gap, cy); ctx.lineTo(cx + 28, cy);
      ctx.moveTo(cx, cy - 28); ctx.lineTo(cx, cy - gap); ctx.moveTo(cx, cy + gap); ctx.lineTo(cx, cy + 28);
      ctx.stroke();
      if (this.hitMark > 0) {
        const k = 8 + (0.18 - this.hitMark) * 40;
        ctx.strokeStyle = '#fff';
        ctx.beginPath();
        for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) { ctx.moveTo(cx + sx * k, cy + sy * k); ctx.lineTo(cx + sx * (k + 7), cy + sy * (k + 7)); }
        ctx.stroke();
      }
      ctx.shadowBlur = 0;
    }
  }

  _bracket(ctx, x, y, r, col, a) {
    const l = Math.max(6, r * 0.42);
    ctx.strokeStyle = col;
    ctx.globalAlpha = a;
    ctx.beginPath();
    for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      ctx.moveTo(x + sx * r, y + sy * (r - l)); ctx.lineTo(x + sx * r, y + sy * r); ctx.lineTo(x + sx * (r - l), y + sy * r);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // ------------------------------------------------------------------ messages
  _askName() {
    this.entering = true;
    this._msg('');
    this.ui.entryScore.textContent = `${String(this.score).padStart(6, '0')} \u00b7 WAVE ${this.stage}`;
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
      return `<tr${cls}><td>${i + 1}</td><td>${esc(r.name)}</td><td>${String(r.score).padStart(6, '0')}</td><td>${r.stage ? 'WAVE ' + r.stage : ''}</td></tr>`;
    }).join('');
    const table = rows ? `<table class="ips-board">${rows}</table>` : '';
    this._msg('PERIMETER BREACHED', this._results() + table + '<span class="again">FIRE TO DEFEND AGAIN \u00b7 ESC TO LEAVE</span>');
  }

  _results() {
    const ratio = this.shots ? ((this.hits / this.shots) * 100).toFixed(1) : '0.0';
    return `THREATS BLOCKED ${this.kills} \u00b7 SHOTS ${this.shots} \u00b7 ACCURACY ${ratio}%`;
  }

  _hud() {
    if (!this.ui) return;
    this.ui.score.textContent = String(this.score).padStart(6, '0');
    this.ui.hi.textContent = String(this.hi).padStart(6, '0');
    this.ui.hiname.textContent = this.hiName || '';
    this.ui.stage.textContent = String(this.stage);
    const hp = Math.round(this.hp == null ? MAX_HP : this.hp);
    this.ui.hpbar.style.width = hp + '%';
    this.ui.hpnum.textContent = hp + '%';
    this.ui.integrity.classList.toggle('low', hp < 35);
  }

  _feed(html, cls) {
    const row = document.createElement('div');
    row.className = 'row ' + cls;
    row.innerHTML = html;
    this.ui.feed.appendChild(row);
    while (this.ui.feed.children.length > 6) this.ui.feed.firstChild.remove();
    setTimeout(() => row.remove(), 5000);
  }

  _msg(title, sub = '') {
    this.ui.msg.innerHTML = title || sub ? `<div class="t">${title}</div>${sub ? `<div class="s">${sub}</div>` : ''}` : '';
  }

  _showPause() {
    if (this.paused) this._msg('PAUSED', 'P OR FIRE TO RESUME');
    else if (this.state === 'play') this._msg('');
  }
}
