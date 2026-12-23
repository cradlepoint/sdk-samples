// Builds the cockpit: shell, windows, dash, consoles, screens and controls.
import * as THREE from 'three';
import { clamp, deg, makeCanvas } from './util.js';
import { roundedBox } from './materials.js';
import { botKit, createTurretGun } from './bots.js';
import {
  Screen, drawNav, drawSystems, drawCli, drawVpn, drawObd, drawComms, drawBanner, drawGpio,
  drawWan, drawLan, drawWifi, drawFlow,
} from './screens.js';

// Where things sit. Angles are measured from straight ahead (right is positive).
const LOWER_TILT = 52.4;
const FACE_TILT = 11.6;
const lowerPt = (f) => ({ r: 1.2 + 0.65 * f, y: 0.5 * f });
const facePt = (f) => ({ r: 1.9 + 0.18 * f, y: 0.5 + 0.88 * f });

export function buildCockpit({ scene, kit, interact, ui, d, audio, M, act }) {
  const root = new THREE.Group();
  scene.add(root);
  const refs = { lamps: {}, gauges: {}, screens: {}, knobs: {}, items: {} };

  const mount = (obj, aDeg, r, y, tilt) => {
    const a = deg(aDeg);
    obj.position.set(r * Math.sin(a), y, -r * Math.cos(a));
    obj.rotation.order = 'YXZ';
    obj.rotation.y = -a;
    obj.rotation.x = -deg(tilt);
    root.add(obj);
    return obj;
  };
  const lowerAt = (a, f) => {
    const p = lowerPt(f);
    const g = new THREE.Group();
    mount(g, a, p.r, p.y, LOWER_TILT);
    return g;
  };
  const arcPoints = (r, y, a0, a1, n = 96) => {
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const a = deg(a0 + ((a1 - a0) * i) / n);
      pts.push(new THREE.Vector3(r * Math.sin(a), y, -r * Math.cos(a)));
    }
    return pts;
  };
  const strip = (r, y, a0, a1, color, thick = 0.006, i = 1.6) => {
    const rec = kit.glow(color, i);
    const m = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(arcPoints(r, y, a0, a1)), 160, thick, 6, false), rec.mat);
    root.add(m);
    return rec;
  };

  // ---------------------------------------------------------------- shell
  // Dash: one lathe surface wrapped around the pilot.
  // The lower console stops at a sill; the upper face is only built behind the
  // screens, so slim window slivers show space between and under them.
  const dashMat = new THREE.MeshStandardMaterial({ color: 0x8a939d, map: M.brushed, metalness: 0.85, roughness: 0.5, side: THREE.DoubleSide });
  const lathe = (pts, a0, a1, seg) => {
    const g = new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), seg, Math.PI - deg(a1), deg(a1 - a0));
    const m = new THREE.Mesh(g, dashMat);
    root.add(m);
    return m;
  };
  const SILL_R = 1.72;
  const SILL_Y = ((SILL_R - 1.2) / 0.65) * 0.5; // on the lower console slope
  lathe([[1.12, -0.3], [1.12, 0.0], [1.2, 0.0], [SILL_R, SILL_Y], [SILL_R + 0.012, SILL_Y + 0.01], [SILL_R + 0.024, SILL_Y - 0.004], [SILL_R + 0.024, SILL_Y - 0.25]], -180, 180, 256);
  const faceProf = [[1.9, 0.5], [2.08, 1.38], [1.9, 1.43], [1.9, 1.36]];
  // angular ranges of the face panels, set by where the screens sit (see SCREENS below)
  const faceSpans = [];
  // behind a screen the face starts higher, hidden by the bezel, so a slim window
  // shows between the sill and the bottom of each screen
  const screenSpans = [];
  const SCREEN_FACE_F = 0.16;
  const screenFaceProf = [[facePt(SCREEN_FACE_F).r, facePt(SCREEN_FACE_F).y], ...faceProf.slice(1)];
  // sill trim
  strip(SILL_R + 0.012, SILL_Y + 0.012, -180, 180, 0x37e6ff, 0.004, 1.8);
  // upper header band
  const wallMat = new THREE.MeshStandardMaterial({ color: 0x7c858f, map: M.brushed, metalness: 0.7, roughness: 0.6, side: THREE.DoubleSide });
  void wallMat;
  const header = new THREE.Mesh(new THREE.CylinderGeometry(2.55, 2.55, 0.7, 96, 1, true), new THREE.MeshStandardMaterial({ color: 0x55606b, map: M.brushed, metalness: 0.8, roughness: 0.5, side: THREE.DoubleSide }));
  header.position.y = 3.2;
  // window glass: a faint flat tint, no reflections, so nothing glares in the windows
  const windowMat = new THREE.MeshBasicMaterial({ color: 0x9fc4ff, transparent: true, opacity: 0.035, depthWrite: false, side: THREE.DoubleSide });
  const floor = new THREE.Mesh(new THREE.CircleGeometry(2.6, 64).rotateX(-Math.PI / 2), M.carbon);
  floor.position.y = -0.3;
  const ceil = new THREE.Mesh(new THREE.CircleGeometry(2.6, 64).rotateX(Math.PI / 2), M.plate);
  ceil.position.y = 3.55;
  root.add(header, floor, ceil);

  // struts between the windows
  const strutMat = new THREE.MeshStandardMaterial({ color: 0x4a535d, map: M.brushed, metalness: 0.9, roughness: 0.38 });
  [[-88, 0.17], [88, 0.17], [-46, 0.09], [46, 0.09], [-124, 0.12], [124, 0.12],
    [-152, 0.1], [152, 0.1], [180, 0.14]].forEach(([a, w]) => {
    const s = new THREE.Mesh(roundedBox(w, 1.95, 0.13, 0.02), strutMat);
    const r = 2.5;
    s.position.set(r * Math.sin(deg(a)), 2.38, -r * Math.cos(deg(a)));
    s.rotation.y = -deg(a);
    root.add(s);
    const ls = kit.glow(0x37e6ff, 0.9);
    const l = new THREE.Mesh(new THREE.BoxGeometry(0.008, 1.8, 0.004), ls.mat);
    l.position.set(0, 0, 0.068);
    s.add(l);
  });
  // window glass all the way round
  const glass = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 2.4, 1.5, 96, 1, true), windowMat);
  glass.position.y = 2.18;
  root.add(glass);

  // accent light strips
  const accents = [
    strip(2.04, 1.405, -180, 180, 0x37e6ff, 0.005, 2.0),
    strip(1.2, 0.012, -180, 180, 0xffb02e, 0.004, 1.6),
    strip(2.5, 1.45, -180, 180, 0x37e6ff, 0.004, 1.2),
    strip(2.5, 2.93, -180, 180, 0x6d7cff, 0.006, 1.4),
  ];
  void accents;

  // ceiling light panels
  for (let i = 0; i < 6; i++) {
    const a = -140 + i * 56;
    const l = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.01, 0.12), kit.glow(0x9fd8ff, 0.5).mat);
    l.position.set(2.0 * Math.sin(deg(a)), 3.5, -2.0 * Math.cos(deg(a)));
    l.rotation.y = -deg(a);
    root.add(l);
  }

  // conduits and cable runs under the screens
  const cableMat = M.rubber;
  for (let k = 0; k < 3; k++) {
    const c = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(arcPoints(1.34 + k * 0.02, 0.05 + k * 0.015, -180, 180, 120)), 300, 0.012, 8, false), cableMat);
    root.add(c);
  }

  // ----------------------------------------------------- screens on the dash face
  // t is the frame width; the console screens use a thin one so they fit side by side
  const bezelGroup = (w, h, accent = 0x37e6ff, t = 0.05) => {
    const g = new THREE.Group();
    const back = new THREE.Mesh(roundedBox(w + t * 2.2, h + t * 2.2, 0.03, 0.02), M.dark);
    back.position.z = -0.03;
    g.add(back);
    const frameMat = M.gunmetal;
    const mk = (bw, bh, x, y) => {
      const m = new THREE.Mesh(roundedBox(bw, bh, 0.05, 0.012), frameMat);
      m.position.set(x, y, 0.012);
      g.add(m);
    };
    mk(w + t * 2, t, 0, h / 2 + t / 2);
    mk(w + t * 2, t, 0, -h / 2 - t / 2);
    mk(t, h, -w / 2 - t / 2, 0);
    mk(t, h, w / 2 + t / 2, 0);
    const led = new THREE.Mesh(new THREE.BoxGeometry(w * 0.9, 0.006, 0.004), kit.glow(accent, 1.6).mat);
    led.position.set(0, -h / 2 - t - 0.012, 0.03);
    g.add(led);
    if (t >= 0.03) for (const sx of [-1, 1]) for (const sy of [-1, 1]) kit.screw(g, sx * (w / 2 + t / 2), sy * (h / 2 + t / 2), 0.04);
    return g;
  };

  // A screen's 3D panel: its on-screen controls are clickable, and a
  // double-click on it flies the camera there (see main.js).
  refs.screenViews = [];
  const attachScreen = (screen, plane, group, view) => {
    kit.screens.push(screen);
    if (view) refs.screenViews.push({ mesh: plane, view });
    const it = {
      group, hit: [plane], noRing: true, cur: null,
      hotAt: (uv, mode) => screen.hotAt(uv, mode),
      tip: () => (it.cur && it.cur.tip) || '',
      up: (moved) => {
        if (moved || !it.cur || !it.cur.onPress) return;
        audio.blip();
        it.cur.onPress();
        screen.last = -1; // redraw now so the press shows at once
      },
      wheel: (dir) => {
        if (!it.cur || !it.cur.onWheel) return;
        it.cur.onWheel(dir);
        screen.last = -1;
      },
    };
    interact.add(it);
  };

  const screenAt = (screen, w, h, a, f, accent, view) => {
    const p = facePt(f);
    const g = bezelGroup(w, h, accent);
    // a flat screen on a curved dash: move it in until its corners clear the curve
    const inset = p.r - Math.sqrt(Math.max(p.r * p.r - (w / 2 + 0.08) ** 2, 0)) + 0.04;
    mount(g, a, p.r - inset, p.y, FACE_TILT);
    const housing = new THREE.Mesh(roundedBox(w + 0.12, h + 0.12, inset + 0.02, 0.025), M.dark);
    housing.position.z = -0.03 - (inset + 0.02) / 2;
    g.add(housing);
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(w, h), screen.material);
    plane.position.z = 0.0185;
    g.add(plane);
    attachScreen(screen, plane, g, view);
    // the face panel behind this screen, trimmed just inside its edges
    const half = Math.atan((w / 2 + 0.05) / (p.r - inset)) * 180 / Math.PI;
    screenSpans.push([a - half + 0.6, a + half - 0.6]);
    // mounting bracket down to the sill
    const br = new THREE.Mesh(roundedBox(0.09, 0.16, 0.07, 0.015), M.gunmetal);
    br.position.set(0, -h / 2 - 0.1, -0.06);
    g.add(br);
    return g;
  };

  // WAN and FLOW share the 800x500 layout of the console screens, drawn sharper
  const BIG = { scale: 2.4, minPx: 24 };
  const S = {};
  S.wan = new Screen(800, 500, drawWan, 6, { delay: 0.5, ...BIG });
  S.flow = new Screen(800, 500, drawFlow, 4, { delay: 0.9, ...BIG });
  S.cli = new Screen(1280, 800, drawCli, 12, { delay: 1.3, scale: 1.5 });
  S.vpn = new Screen(1024, 640, drawVpn, 4, { delay: 1.7, scale: 1.5 });
  S.obd = new Screen(1024, 640, drawObd, 4, { delay: 1.9, scale: 1.5 });
  S.gpio = new Screen(1024, 640, drawGpio, 3, { delay: 2.1, scale: 1.5 });
  S.comms = new Screen(1024, 640, drawComms, 6, { delay: 2.3, scale: 1.5 });
  S.banner = new Screen(1536, 300, drawBanner, 6, { delay: 0.2, scale: 1.25 });
  // the four console screens are physically small, so they get bigger text
  const CON = { scale: 1.6, minPx: 24 };
  S.nav = new Screen(800, 500, drawNav, 6, { delay: 2.5, ...CON });
  S.lan = new Screen(800, 500, drawLan, 6, { delay: 2.6, ...CON });
  S.wifi = new Screen(800, 500, drawWifi, 8, { delay: 2.7, ...CON });
  S.sys = new Screen(800, 500, drawSystems, 4, { delay: 2.8, ...CON });
  refs.screens = S;

  screenAt(S.wan, 1.36, 0.85, -48, 0.54, 0x37e6ff, 'wan');
  screenAt(S.flow, 1.36, 0.85, 0, 0.54, 0xff4fd8, 'flow');
  screenAt(S.cli, 1.36, 0.85, 48, 0.54, 0x3dff9a, 'cli');
  screenAt(S.vpn, 1.1, 0.6875, -92, 0.56, 0xff4fd8, 'vpn');
  screenAt(S.obd, 1.1, 0.6875, 92, 0.56, 0xffb02e, 'obd');
  // outer face panels beyond the last screens, then the panels behind each screen
  const seg = (a0, a1) => Math.max(4, Math.round((a1 - a0) / 2));
  faceSpans.forEach(([a0, a1]) => lathe(faceProf, a0, a1, seg(a0, a1)));
  screenSpans.forEach(([a0, a1]) => lathe(screenFaceProf, a0, a1, seg(a0, a1)));

  // lower side consoles (GPIO left, comms right) on the sloped panel
  const lowerScreen = (screen, a, f, w, h, accent, view, t = 0.05) => {
    const p = lowerPt(f);
    const g = bezelGroup(w, h, accent, t);
    mount(g, a, p.r, p.y, LOWER_TILT);
    // lift the flat screen along its normal until its corners clear the cone
    const lift = p.r - Math.sqrt(Math.max(p.r * p.r - (w / 2 + t + 0.03) ** 2, 0)) + 0.03;
    g.translateZ(lift);
    const housing = new THREE.Mesh(roundedBox(w + t * 2.2, h + t * 2.2, lift + 0.02, Math.min(0.025, t)), M.dark);
    housing.position.z = -0.03 - (lift + 0.02) / 2;
    g.add(housing);
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(w, h), screen.material);
    plane.position.z = 0.0185;
    g.add(plane);
    attachScreen(screen, plane, g, view);
  };
  lowerScreen(S.gpio, -90, 0.5, 0.86, 0.5375, 0x3dff9a, 'gpio');
  lowerScreen(S.comms, 90, 0.5, 0.86, 0.5375, 0x3dff9a, 'comms');

  // ------------------------------------------------------- console screens
  // Navigation, LAN, WiFi and Systems across the front of the helm, centred on
  // the desk (which runs from f=0 up to the sill at SILL_R, f~0.8) so they sit
  // below the sill. The panel is a cone, so the top edges are on a smaller
  // radius than the centres: 30 degrees apart leaves a clear gap at the top
  // corners. Their controls are on-screen.
  const CON_W = 0.56;
  const CON_H = CON_W * (500 / 800);
  const CON_T = 0.014;
  const CON_F = 0.38;
  [[S.nav, -45, 0x37e6ff, 'nav'], [S.lan, -15, 0x3dff9a, 'lan'],
    [S.wifi, 15, 0x37e6ff, 'wifi'], [S.sys, 45, 0x3dff9a, 'systems']]
    .forEach(([scr, a, accent, view]) => lowerScreen(scr, a, CON_F, CON_W, CON_H, accent, view, CON_T));

  const labelAt = (anchor, text, x, y, w = 0.12) => {
    const l = kit.label(text, { w, h: 0.02 });
    l.position.set(x, y, 0.0012);
    anchor.add(l);
  };

  // reboot, beyond the comms screen (WAN power and ping are on-screen controls now)
  {
    const a3 = lowerAt(116, 0.5);
    const hb = kit.holdButton({
      holdMs: 2500,
      tip: (frac, covered) => `<b>Reboot router</b><br>${covered ? 'Lift the red cover first.' : 'Press and hold for 2.5 seconds. You will be asked to confirm.'}`,
      onComplete: () => { if (window.confirm('Reboot the router now?')) act.reboot(); },
    });
    a3.add(hb.group);
    hb.items.forEach((it) => interact.add(it));
    labelAt(a3, 'REBOOT', 0, -0.098, 0.1);
  }

  // ------------------------------------------------------------ gunner station
  // The game's twin-barrel turret (bots.js createTurretGun) built into the back
  // of the desk: spade grips on the desk inside, the gun on a turntable in the
  // turret bay, barrels out through the lower rear window. Clicking any of it
  // starts the Perimeter Defense game (game.js).
  {
    const K = botKit();
    const hit = [];
    const part = (parent, m) => { parent.add(m); hit.push(m); return m; };
    // turret bay: a housing that rises out of the desk behind the sill,
    // top flush with the sill. Local -z points out the back.
    const bay = new THREE.Group();
    mount(bay, 180, 0, 0, 0);
    const BAY_R0 = SILL_R - 0.1;
    const BAY_R1 = 2.12;
    const BAY_TOP = SILL_Y + 0.01;
    const housing = part(bay, new THREE.Mesh(roundedBox(0.78, BAY_TOP + 0.3, BAY_R1 - BAY_R0, 0.03), K.armorDark));
    housing.position.set(0, (BAY_TOP - 0.3) / 2, -(BAY_R0 + BAY_R1) / 2);
    for (const sx of [-1, 1]) {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(0.006, 0.004, BAY_R1 - BAY_R0 - 0.04), kit.glow(0x40d8ff, 1.6).mat);
      rail.position.set(sx * 0.36, BAY_TOP + 0.003, -(BAY_R0 + BAY_R1) / 2);
      bay.add(rail);
    }
    // turntable and yoke
    const PIV_R = 1.92;
    const GUN_Y = BAY_TOP + 0.17;
    const table = part(bay, new THREE.Mesh(new THREE.CylinderGeometry(0.27, 0.3, 0.05, 32), K.armor));
    table.position.set(0, BAY_TOP + 0.025, -PIV_R);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.285, 0.007, 8, 48).rotateX(Math.PI / 2), kit.glow(0x40d8ff, 1.6).mat);
    ring.position.set(0, BAY_TOP + 0.052, -PIV_R);
    bay.add(ring);
    for (const sx of [-1, 1]) {
      const arm = part(bay, new THREE.Mesh(roundedBox(0.04, 0.2, 0.16, 0.012), K.armorDark));
      arm.position.set(sx * 0.25, BAY_TOP + 0.12, -PIV_R);
    }
    // the gun itself, same model as in the game, scaled to the cabin
    const { gun } = createTurretGun();
    gun.scale.setScalar(0.3);
    gun.rotation.y = Math.PI; // barrels along local -z, out the back
    gun.position.set(0, GUN_Y, -PIV_R);
    gun.traverse((m) => { if (m.isMesh) hit.push(m); });
    bay.add(gun);
    // spade grips on the desk, inside the cabin, linked to the gun's breech
    const GRIP_R = 1.36;
    const gy = ((GRIP_R - 1.2) / 0.52) * SILL_Y; // desk surface under the grips
    const plate = part(bay, new THREE.Mesh(roundedBox(0.7, 0.03, 0.2, 0.01), K.armorDark));
    plate.position.set(0, gy + 0.02, -GRIP_R);
    for (const sx of [-1, 1]) {
      const post = part(bay, new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.02, 0.2, 12), M.chrome));
      post.position.set(sx * 0.27, gy + 0.13, -GRIP_R);
      const grip = part(bay, new THREE.Mesh(new THREE.CapsuleGeometry(0.03, 0.1, 6, 14), M.rubber));
      grip.position.set(sx * 0.27, gy + 0.3, -GRIP_R);
      const trig = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.026, 0.012), kit.glow(0xff4d4d, 1.4).mat);
      trig.position.set(sx * 0.27, gy + 0.3, -GRIP_R + 0.034);
      bay.add(trig);
    }
    // cross bar between the grips and a linkage arm back to the breech
    const bar = part(bay, new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.54, 12).rotateZ(Math.PI / 2), M.gunmetal));
    bar.position.set(0, gy + 0.22, -GRIP_R);
    const linkLen = PIV_R - 0.3 - GRIP_R;
    const link = part(bay, new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.03, Math.hypot(linkLen, GUN_Y - gy - 0.22)), M.gunmetal));
    link.position.set(0, (gy + 0.22 + GUN_Y) / 2, -(GRIP_R + linkLen / 2));
    link.rotation.x = Math.atan2(GUN_Y - gy - 0.22, linkLen);
    const lab = kit.label('GUNNER STATION', { w: 0.3, h: 0.026 });
    lab.position.set(0, gy + 0.04, -GRIP_R + 0.101);
    bay.add(lab);
    interact.add({
      group: bay, hit, ringR: 0.32, noRing: true,
      tip: () => `<b>Man the turret</b><br>Click to play Perimeter Defense${ui.swarmHi ? ` · high score ${ui.swarmHi}` : ''}.`,
      up: (moved) => { if (!moved && ui.startGame) { audio.blip(); ui.startGame(); } },
    });
  }

  // ------------------------------------------------------------------- overhead
  {
    const g = new THREE.Group();
    g.position.set(0, 2.62, -0.85);
    g.rotation.x = deg(58);
    root.add(g);
    const slab = new THREE.Mesh(roundedBox(3.3, 1.1, 0.07, 0.03), M.plate);
    slab.position.z = -0.04;
    g.add(slab);
    const rim = new THREE.Mesh(roundedBox(3.4, 1.2, 0.04, 0.04), M.dark);
    rim.position.z = -0.075;
    g.add(rim);
    const hz = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.03, 0.004), M.hazardMat);
    hz.position.set(0, -0.5, 0.0);
    g.add(hz);
    // banner
    const bw = 1.9;
    const bh = bw * (300 / 1536);
    const bezel = bezelGroup(bw, bh, 0x37e6ff);
    bezel.position.set(0, 0.3, 0);
    g.add(bezel);
    const bp = new THREE.Mesh(new THREE.PlaneGeometry(bw, bh), S.banner.material);
    bp.position.z = 0.0185;
    bezel.add(bp);
    kit.screens.push(S.banner);
    // master caution
    const mc = kit.button({
      w: 0.26, h: 0.15, color: 0xffa000, text: 'MASTER\nCAUTION',
      tip: () => '<b>Master caution</b><br>Click to acknowledge the current warnings and silence the alarm.',
      onPress: () => { ui.ack = true; ui.ackAt = performance.now(); audio.click(); },
    });
    mc.group.position.set(-1.3, 0.3, 0);
    g.add(mc.group);
    interact.add(mc);
    refs.master = mc;
    // auto throttle
    const ab = kit.button({
      w: 0.2, h: 0.12, color: 0x37e6ff, text: 'AUTO\nVELOCITY', latch: true, lit: true,
      tip: (on) => `<b>Auto velocity</b><br>${on ? 'ON: star speed follows WAN traffic.' : 'OFF: the stars cruise at a steady speed.'}`,
      onPress: (on) => { ui.throttleAuto = on; },
    });
    ab.group.position.set(1.3, 0.3, 0);
    g.add(ab.group);
    interact.add(ab);
    refs.autoBtn = ab;
    // toggles and knobs
    const tgl = (x, label, tip, cb, value = false, lamp = 0x3dff9a) => {
      const t = kit.toggle({ value, tip: (on) => `<b>${label}</b><br>${tip(on)}`, onToggle: cb, lampColor: lamp });
      t.group.position.set(x, -0.2, 0);
      g.add(t.group);
      t.items.forEach((it) => interact.add(it));
      const l = kit.label(label, { w: 0.2, h: 0.02 });
      l.position.set(x, -0.3, 0.001);
      g.add(l);
      return t;
    };
    tgl(-1.2, 'AUDIO', (on) => (on ? 'Sound on.' : 'Sound off.'), (on) => { audio.init(); audio.setEnabled(on); ui.audioOn = on; }, false);
    const dim = kit.knob({
      n: 6, value: 4, labels: ['1', '2', '3', '4', '5', '6'],
      tip: (i) => `<b>Cockpit lights</b><br>Level ${i + 1} of 6`,
      onChange: (i) => { ui.dim = i; kit.setDimmer(0.35 + (i / 5) * 0.9); },
    });
    dim.group.position.set(0.4, -0.2, 0);
    g.add(dim.group);
    interact.add(dim);
    const l1 = kit.label('LIGHTS', { w: 0.14, h: 0.02 });
    l1.position.set(0.4, -0.3, 0.001);
    g.add(l1);
    const vol = kit.knob({
      n: 5, value: 3, labels: ['0', '1', '2', '3', '4'],
      tip: (i) => `<b>Volume</b><br>${i * 25}%`,
      onChange: (i) => { audio.init(); if (audio.master) audio.master.gain.setTargetAtTime(i * 0.25 * 0.8 + 0.0001, audio.ctx.currentTime, 0.05); },
    });
    vol.group.position.set(0.85, -0.2, 0);
    g.add(vol.group);
    interact.add(vol);
    const l2 = kit.label('VOLUME', { w: 0.14, h: 0.02 });
    l2.position.set(0.85, -0.3, 0.001);
    g.add(l2);
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) kit.screw(g, sx * 1.58, sy * 0.52, 0);
  }

  // ------------------------------------------------------- armrests + joystick (decor, reacts)
  const armrest = (x, withStick) => {
    const arm = new THREE.Group();
    arm.position.set(x, 0.32, 0.3);
    root.add(arm);
    const pad = new THREE.Mesh(roundedBox(0.2, 0.1, 0.7, 0.03), M.dark);
    arm.add(pad);
    const trim = new THREE.Mesh(new THREE.BoxGeometry(0.006, 0.004, 0.62), kit.glow(0x37e6ff, 1.2).mat);
    trim.position.set(x > 0 ? -0.095 : 0.095, 0.05, 0);
    arm.add(trim);
    if (!withStick) return null;
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.065, 0.05, 24), M.gunmetal);
    base.position.set(0, 0.075, -0.1);
    arm.add(base);
    const boot = new THREE.Mesh(new THREE.ConeGeometry(0.04, 0.09, 16), M.rubber);
    boot.position.set(0, 0.13, -0.1);
    arm.add(boot);
    const stick = new THREE.Group();
    stick.position.set(0, 0.11, -0.1);
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.018, 0.14, 12), M.chrome);
    shaft.position.y = 0.07;
    const grip = new THREE.Mesh(new THREE.CapsuleGeometry(0.03, 0.09, 6, 16), M.rubber);
    grip.position.y = 0.18;
    const trig = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.025, 0.012), kit.glow(0xff4d4d, 1.2).mat);
    trig.position.set(0, 0.2, -0.032);
    stick.add(shaft, grip, trig);
    arm.add(stick);
    return stick;
  };
  refs.stick = armrest(0.78, true);
  armrest(-0.78, false);

  // ---------------------------------------------------------------------- lights
  const L = {};
  L.dome = new THREE.PointLight(0xbcd6ff, 3.2, 8, 2);
  L.dome.position.set(0, 3.0, -0.3);
  L.cyan = new THREE.PointLight(0x37e6ff, 2.2, 5, 2);
  L.cyan.position.set(0, 1.1, -1.4);
  L.amber = new THREE.PointLight(0xffa24a, 1.6, 5, 2);
  L.amber.position.set(1.4, 0.5, -0.6);
  L.violet = new THREE.PointLight(0x8a6bff, 1.6, 5, 2);
  L.violet.position.set(-1.4, 0.7, -0.8);
  L.over = new THREE.PointLight(0x7fe3ff, 1.5, 4, 2);
  L.over.position.set(0, 2.3, -1.2);
  Object.values(L).forEach((l) => root.add(l));
  scene.add(new THREE.HemisphereLight(0x3a4f6a, 0x0a0d12, 0.55));
  refs.lights = L;

  // --------------------------------------------------------------- instanced screws
  const bakeScrews = () => {
    scene.updateMatrixWorld(true);
    const geo = new THREE.CylinderGeometry(0.007, 0.007, 0.004, 8).rotateX(Math.PI / 2);
    const mesh = new THREE.InstancedMesh(geo, M.chrome, kit.screws.length);
    const m = new THREE.Matrix4();
    const t = new THREE.Matrix4();
    kit.screws.forEach((s, i) => {
      t.makeTranslation(s.x, s.y, s.z);
      m.multiplyMatrices(s.parent.matrixWorld, t);
      mesh.setMatrixAt(i, m);
    });
    mesh.instanceMatrix.needsUpdate = true;
    root.add(mesh);
  };

  return {
    root, refs, S, bakeScrews,
  };
}
