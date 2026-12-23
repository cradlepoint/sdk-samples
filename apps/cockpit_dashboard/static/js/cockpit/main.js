// Cockpit dashboard entry: renderer, post effects, camera rig and wiring.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { clamp, damp, deg, lerp } from './util.js';
import { Data } from './data.js';
import { buildMaterials, buildEnvironment } from './materials.js';
import { Sky } from './sky.js';
import { BotFleet } from './fleet.js';
import { Kit, Interact } from './controls.js';
import { buildCockpit } from './cockpit.js';
import { CockpitAudio } from './audio.js';
import { PerimeterDefense } from './game.js';

const host = document.getElementById('cockpit');
const tipEl = document.getElementById('cockpit-tip');
const bootEl = document.getElementById('cockpit-boot');
const linkEl = document.getElementById('cockpit-link');

// Shared UI state read by the screens and written by the controls.
const ui = {
  wanSel: null, band: 0, pingSel: 0, // wanSel null = follow the primary WAN
  throttleAuto: true, throttle: 0.15, audioOn: false,
  ack: false, ackKey: '', dim: 4, wanCmd: null,
};

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
} catch (e) {
  bootEl.innerHTML = '<div class="boot-box"><b>WebGL is not available</b><br>This view needs a browser with WebGL 2.</div>';
  throw e;
}
const PR = Math.min(window.devicePixelRatio || 1, 1.75);
renderer.setPixelRatio(PR);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.domElement.style.touchAction = 'none';
host.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(62, 1, 0.05, 2500);
const EYE = new THREE.Vector3(0, 1.25, 0);
camera.position.copy(EYE);
scene.environment = buildEnvironment(renderer);
scene.environmentIntensity = 0.9;

const audio = new CockpitAudio();
const data = new Data();
const M = buildMaterials();
const sky = new Sky(scene);
const fleet = new BotFleet(scene); // AI attack bots flying past the windows
const kit = new Kit(M, audio);
const interact = new Interact(camera, renderer.domElement, tipEl, scene);

// ------------------------------------------------------------- actions
async function post(body) {
  try {
    const r = await fetch('api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    return !!(r.ok && j.ok);
  } catch (e) {
    return false;
  } finally {
    setTimeout(() => data.poll(), 700);
  }
}
const act = {
  ping: (host_) => post({ action: 'ping', host: host_ }),
  reboot: () => post({ action: 'reboot', confirm: true }),
  wanDevice: async (id, enable) => {
    ui.wanCmd = { at: performance.now(), msg: (enable ? 'ENABLING ' : 'DISABLING ') + id.toUpperCase() + '\u2026' };
    const ok = await post({ action: 'wan_device', device: id, enable });
    ui.wanCmd = { at: performance.now(), ok, msg: ok ? 'COMMAND ACCEPTED' : 'COMMAND FAILED' };
    return ok;
  },
};

// gunner station game: a separate view with its own renderer; the cockpit
// stops rendering while it is open
const game = new PerimeterDefense(host, audio, {
  onHi: (v, name) => { ui.swarmHi = v; ui.swarmHiName = name || ''; },
  onExit: () => { tipEl.style.display = 'none'; clock.getDelta(); document.body.classList.remove('in-game'); },
  getSpeed: () => sky.speed,
});
ui.swarmHi = game.hi;
ui.startGame = () => {
  if (ui.audioOn) audio.init();
  tipEl.style.display = 'none';
  document.body.classList.add('in-game'); // header buttons would cover the WAVE readout
  game.start();
};

const cockpit = buildCockpit({ scene, kit, interact, ui, d: data, audio, M, act });
scene.updateMatrixWorld(true);
cockpit.bakeScrews();
kit.setDimmer(0.35 + (ui.dim / 5) * 0.9);

// ------------------------------------------------------------ post processing
const size = new THREE.Vector2();
const rt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4 });
const composer = new EffectComposer(renderer, rt);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(512, 512), 0.45, 0.5, 1.05);
composer.addPass(bloom);
const fx = new ShaderPass({
  uniforms: {
    tDiffuse: { value: null }, uTime: { value: 0 }, uSpeed: { value: 0 }, uAlert: { value: 0 }, uAspect: { value: 1 },
  },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }',
  fragmentShader: `uniform sampler2D tDiffuse; uniform float uTime; uniform float uSpeed; uniform float uAlert; uniform float uAspect; varying vec2 vUv;
    float rnd(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233)))*43758.5453); }
    void main(){
      vec2 c = vUv - 0.5;
      float r2 = dot(c*vec2(uAspect,1.0), c*vec2(uAspect,1.0));
      vec2 uv = vUv + c * r2 * 0.02;
      // chromatic aberration grows toward the edges and with speed
      float ca = (0.0001 + r2*0.0015) * (1.0 + uSpeed);
      vec3 col;
      col.r = texture2D(tDiffuse, uv + c*ca).r;
      col.g = texture2D(tDiffuse, uv).g;
      col.b = texture2D(tDiffuse, uv - c*ca).b;
      float vig = smoothstep(1.05, 0.25, length(c*vec2(uAspect*0.75,1.0)*1.25));
      col *= mix(0.7, 1.0, vig);
      col += (rnd(vUv*vec2(1920.,1080.) + uTime) - 0.5) * 0.012;
      col = mix(col, col*vec3(1.25,0.55,0.5), uAlert*0.35*(0.6+0.4*sin(uTime*6.0)));
      gl_FragColor = vec4(col, 1.0);
    }`,
});
composer.addPass(fx);
composer.addPass(new OutputPass());

function resize() {
  const w = Math.max(host.clientWidth, 320);
  const h = Math.max(host.clientHeight, 240);
  renderer.setSize(w, h, false);
  renderer.domElement.style.width = w + 'px';
  renderer.domElement.style.height = h + 'px';
  composer.setPixelRatio(PR);
  composer.setSize(w, h);
  bloom.resolution.set(w * PR * 0.5, h * PR * 0.5);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  fx.uniforms.uAspect.value = w / h;
  size.set(w, h);
}
new ResizeObserver(resize).observe(host);
window.addEventListener('resize', resize);
resize();

// --------------------------------------------------------------- camera rig
const look = { yaw: 0, pitch: deg(-22), fov: 68, tYaw: 0, tPitch: deg(-22), tFov: 68, vYaw: 0, vPitch: 0 };
// [yaw, pitch, fov] for each station; double-click a screen to fly to it
const VIEWS = {
  center: [0, -22, 68], wan: [-48, -9, 33], flow: [0, -9, 33], cli: [48, -9, 33],
  nav: [-45, -38, 26], lan: [-15, -38, 26], wifi: [15, -38, 26], systems: [45, -38, 26],
  vpn: [-92, -8, 30], obd: [92, -8, 30], gpio: [-90, -33, 36], comms: [90, -33, 36],
  gunner: [180, -22, 50], overhead: [0, 54, 62],
};
const VIEW_KEYS = ['center', 'wan', 'flow', 'cli', 'nav', 'lan', 'wifi', 'systems', 'vpn', 'obd'];
const TAU = Math.PI * 2;
function goView(name) {
  const v = VIEWS[name];
  if (!v) return;
  // look can spin all the way round, so turn the short way to the station
  const want = deg(v[0]);
  look.tYaw += ((((want - look.tYaw) % TAU) + TAU + Math.PI) % TAU) - Math.PI;
  look.tPitch = deg(v[1]); look.tFov = v[2];
  look.vYaw = look.vPitch = 0;
  setView(name);
  audio.blip();
}
function setView(name) { ui.view = name; }
ui.goView = goView;

const dom = renderer.domElement;
let dragging = false;
let lx = 0;
let ly = 0;
let downAt = [0, 0];
// drag and scroll direction: natural (drag moves the scene, like a touch
// screen) or inverted (drag moves the view, like a scrollbar). Saved per browser.
const navBtn = document.getElementById('nav-dir-btn');
let navInvert = localStorage.getItem('cockpit_nav_invert') === '1';
const showNav = () => {
  if (!navBtn) return;
  navBtn.querySelector('i').className = navInvert ? 'fas fa-arrows-alt' : 'fas fa-hand-paper';
  navBtn.title = navInvert
    ? 'Drag direction: inverted (drag moves the view). Click for natural.'
    : 'Drag direction: natural (drag moves the scene). Click to invert.';
  navBtn.classList.toggle('on', navInvert);
};
if (navBtn) {
  navBtn.addEventListener('click', () => {
    navInvert = !navInvert;
    localStorage.setItem('cockpit_nav_invert', navInvert ? '1' : '0');
    showNav();
    navBtn.blur();
  });
}
showNav();
dom.addEventListener('pointerdown', (e) => {
  dom.setPointerCapture(e.pointerId);
  if (ui.audioOn) audio.init();
  if (interact.down(e)) return;
  dragging = true; lx = e.clientX; ly = e.clientY; downAt = [e.clientX, e.clientY];
  look.vYaw = look.vPitch = 0;
  dom.style.cursor = 'grabbing';
});
dom.addEventListener('pointermove', (e) => {
  if (interact.move(e)) return;
  if (!dragging) return;
  const k = 0.0042 * (look.fov / 62);
  const inv = navInvert ? -1 : 1;
  const dx = (e.clientX - lx) * inv;
  const dy = (e.clientY - ly) * inv;
  lx = e.clientX; ly = e.clientY;
  // natural: drag left to look right, drag up to look down; inverted is the reverse
  look.tYaw -= dx * k; look.tPitch += dy * k;
  look.vYaw = -dx * k * 60; look.vPitch = dy * k * 60;
  if (ui.view) setView(null);
});
const endDrag = (e) => {
  if (interact.up(e)) return;
  if (dragging) {
    dragging = false;
    dom.style.cursor = 'grab';
    // a plain click on empty space ends CLI typing; a drag keeps it
    if (Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) < 4) cliIn.blur();
  }
};
dom.addEventListener('pointerup', endDrag);
dom.addEventListener('pointercancel', endDrag);
dom.addEventListener('pointerleave', () => { tipEl.style.display = 'none'; });
// double-click a screen to fly to it (again to come back), or empty space for the helm
const dblRay = new THREE.Raycaster();
dom.addEventListener('dblclick', (e) => {
  if (interact.pick(e.clientX, e.clientY)) return; // a control, not a zoom
  const r = dom.getBoundingClientRect();
  dblRay.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  const sv = cockpit.refs.screenViews;
  const hit = dblRay.intersectObjects(sv.map((x) => x.mesh), false)[0];
  const v = hit && sv.find((x) => x.mesh === hit.object);
  goView(v && ui.view !== v.view ? v.view : 'center');
});
dom.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (interact.wheel(e)) return;
  look.tFov = clamp(look.tFov + Math.sign(e.deltaY) * (navInvert ? -3 : 3), 28, 85);
}, { passive: false });
window.addEventListener('keydown', (e) => {
  if (game.active) return;
  if (e.target && /INPUT|TEXTAREA/.test(e.target.tagName)) return;
  const idx = '1234567890'.indexOf(e.key);
  if (idx >= 0) { goView(VIEW_KEYS[idx]); return; }
  if (e.key === 'g' || e.key === 'G') { goView('gunner'); return; }
  const s = 0.06;
  if (e.key === 'ArrowLeft' || e.key === 'a') look.tYaw -= s;
  else if (e.key === 'ArrowRight' || e.key === 'd') look.tYaw += s;
  else if (e.key === 'ArrowUp' || e.key === 'w') look.tPitch += s;
  else if (e.key === 'ArrowDown' || e.key === 's') look.tPitch -= s;
  else if (e.key === 'Escape') goView('center');
  else if (e.key === ' ') { ui.ack = true; e.preventDefault(); }
  else if (e.key === 'f') { if (document.fullscreenElement) document.exitFullscreen(); else host.requestFullscreen && host.requestFullscreen(); }
});

// ------------------------------------------------------------------ router CLI
// Typing goes to a hidden input; the CLI screen draws its value and caret.
const cliIn = document.getElementById('cockpit-cli-input');
const cli = {
  lines: [{ t: 'Router CLI. Click the prompt below and type a command, for example: help', c: 'dim' }],
  rev: 1, busy: false, focused: false, scroll: 0, input: '', caret: 0, history: [], hi: -1, enabled: true,
};
ui.cli = cli;
const cliRedraw = () => { cockpit.refs.screens.cli.last = -1; };
const cliPush = (text, c = 'out') => {
  String(text).split('\n').forEach((t) => cli.lines.push({ t, c }));
  if (cli.lines.length > 1500) cli.lines.splice(0, cli.lines.length - 1500);
  cli.rev++;
  cliRedraw();
};
const cliSync = () => {
  cli.input = cliIn.value;
  cli.caret = cliIn.selectionStart == null ? cliIn.value.length : cliIn.selectionStart;
  cliRedraw();
};
ui.cliFocus = () => cliIn.focus({ preventScroll: true });
cliIn.addEventListener('focus', () => { cli.focused = true; cliRedraw(); });
cliIn.addEventListener('blur', () => { cli.focused = false; cliRedraw(); });
['input', 'keyup', 'select', 'click'].forEach((ev) => cliIn.addEventListener(ev, cliSync));

async function runCli(raw) {
  const cmd = raw.trim();
  if (!cmd) return;
  if (cmd === 'clear' || cmd === 'cls') { cli.lines = []; cli.rev++; cliRedraw(); return; }
  if (cli.busy) { cliPush('wait for the last command to finish', 'err'); return; }
  if (cli.history[cli.history.length - 1] !== cmd) cli.history.push(cmd);
  if (cli.history.length > 50) cli.history.shift();
  cli.hi = -1;
  cliPush('$ ' + cmd, 'cmd');
  cli.scroll = 0;
  cli.busy = true;
  try {
    const r = await fetch('api/cli', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cmd }) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 403) cli.enabled = false;
    if (j.ok) {
      const out = String(j.output || '').replace(/^\n+/, '').replace(/\s+$/, '');
      cliPush(out || '(no output)', out ? 'out' : 'dim');
      if (j.truncated) cliPush('[output truncated]', 'dim');
    } else {
      cliPush(j.error || 'HTTP ' + r.status, 'err');
    }
  } catch (e) {
    cliPush('router unreachable', 'err');
  } finally {
    cli.busy = false;
    cli.scroll = 0;
    cliRedraw();
  }
}

cliIn.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const cmd = cliIn.value;
    cliIn.value = '';
    cliSync();
    runCli(cmd);
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault();
    const H = cli.history;
    if (!H.length || (e.key === 'ArrowDown' && cli.hi < 0)) return;
    cli.hi = e.key === 'ArrowUp' ? Math.max(0, (cli.hi < 0 ? H.length : cli.hi) - 1) : cli.hi + 1;
    if (cli.hi >= H.length) { cli.hi = -1; cliIn.value = ''; } else cliIn.value = H[cli.hi];
    cliIn.setSelectionRange(cliIn.value.length, cliIn.value.length);
    cliSync();
  } else if (e.key === 'PageUp' || e.key === 'PageDown') {
    e.preventDefault();
    cli.scroll = Math.max(0, cli.scroll + (e.key === 'PageUp' ? 10 : -10));
    cliRedraw();
  } else if (e.key === 'Escape') {
    cliIn.blur();
  } else {
    setTimeout(cliSync, 0);
  }
});
// keep the CLI focused while dragging to look around (canvas clicks would blur it)
dom.addEventListener('mousedown', (e) => { if (cli.focused) e.preventDefault(); });

// ------------------------------------------------------------------ data
data.onUpdate = (d) => {
  const key = d.warnings.filter((w) => w.lvl >= 1).map((w) => w.id).sort().join('|');
  if (key !== ui.ackKey) { ui.ackKey = key; ui.ack = false; }
};
data.start();

// ------------------------------------------------------------------ loop
const clock = new THREE.Clock();
let bootT = 0;
let speedVal = 0;
let alertLvl = 0;
let started = false;
setView('center');

function frame() {
  // the game has the screen: skip the cockpit entirely (data keeps polling)
  if (game.active) { requestAnimationFrame(frame); return; }
  const dt = Math.min(clock.getDelta(), 0.1);
  const t = clock.elapsedTime;
  bootT += dt;
  if (!started && bootT > 0.4) {
    started = true;
    bootEl.classList.add('done');
    setTimeout(() => { bootEl.style.display = 'none'; }, 1400);
  }

  // look inertia and smoothing
  if (!dragging) { look.tYaw += look.vYaw * dt; look.tPitch += look.vPitch * dt; look.vYaw *= Math.exp(-5 * dt); look.vPitch *= Math.exp(-5 * dt); }
  // full 360 look: keep yaw within one turn by shifting both values together
  if (look.yaw > Math.PI) { look.yaw -= TAU; look.tYaw -= TAU; } else if (look.yaw < -Math.PI) { look.yaw += TAU; look.tYaw += TAU; }
  look.tPitch = clamp(look.tPitch, deg(-62), deg(72));
  look.yaw = damp(look.yaw, look.tYaw, 10, dt);
  look.pitch = damp(look.pitch, look.tPitch, 10, dt);
  look.fov = damp(look.fov, look.tFov, 8, dt);

  // velocity: WAN traffic by default, a steady cruise when AUTO VELOCITY is off
  const wTarget = ui.throttleAuto ? data.warpFromThroughput() : ui.throttle;
  speedVal = damp(speedVal, wTarget, 1.6, dt);
  const speed = 0.7 + speedVal * 34;
  sky.update(dt, t, speed);
  fleet.update(dt, speedVal, t);
  audio.setSpeed(speedVal);

  // alerts
  const worst = data.worst();
  const wantAlert = worst >= 2 && !ui.ack ? 1 : 0;
  alertLvl = damp(alertLvl, wantAlert, 3, dt);
  sky.setAlert(alertLvl);
  fx.uniforms.uAlert.value = alertLvl;
  const L = cockpit.refs.lights;
  L.dome.color.setHex(0xbcd6ff).lerp(new THREE.Color(0xff3a2a), alertLvl * (0.6 + 0.4 * Math.sin(t * 6)));
  if (worst >= 1 && !ui.ack) {
    audio.alarm(worst);
    cockpit.refs.master.set(Math.sin(t * 7) > 0);
  } else cockpit.refs.master.set(false);

  // camera: breathing, engine shake
  const sh = speedVal * 0.0035;
  camera.position.set(
    EYE.x + Math.sin(t * 1.3) * 0.004 + (Math.random() - 0.5) * sh,
    EYE.y + Math.sin(t * 0.9) * 0.004 + (Math.random() - 0.5) * sh,
    EYE.z
  );
  camera.rotation.order = 'YXZ';
  camera.rotation.y = -look.yaw;
  camera.rotation.x = look.pitch;
  camera.fov = look.fov + speedVal * 3;
  camera.updateProjectionMatrix();
  fx.uniforms.uSpeed.value = speedVal;
  fx.uniforms.uTime.value = t;
  bloom.strength = 0.5 + alertLvl * 0.25 + speedVal * 0.2;

  // stick, screens
  if (cockpit.refs.stick) {
    cockpit.refs.stick.rotation.x = Math.sin(t * 0.8) * 0.03 - speedVal * 0.28;
    cockpit.refs.stick.rotation.z = Math.sin(t * 0.55) * 0.04 + look.vYaw * 0.01;
  }
  kit.updaters.forEach((u) => u(dt));
  const E = { d: data, ui, t, act };
  kit.screens.forEach((s) => s.update(t, dt, E, bootT));
  interact.update(t);

  // link banner
  const lost = data.everOk && !data.ok && performance.now() - data.lastOk > 6000;
  linkEl.style.display = lost ? 'block' : 'none';

  composer.render(dt);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
void lerp;
