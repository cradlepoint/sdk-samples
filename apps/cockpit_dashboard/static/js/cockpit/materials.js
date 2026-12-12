// Procedural textures, materials and geometry helpers for the cockpit shell.
import * as THREE from 'three';
import { makeCanvas, rng } from './util.js';

function tex(canvas, repeatX = 1, repeatY = 1, srgb = true) {
  const t = new THREE.CanvasTexture(canvas);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeatX, repeatY);
  t.anisotropy = 8;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  return t;
}

// Brushed metal: fine horizontal streaks. Used as albedo and roughness variation.
function brushedCanvas(seed, base, contrast) {
  const w = 512;
  const h = 512;
  const c = makeCanvas(w, h);
  const g = c.getContext('2d');
  const r = rng(seed);
  g.fillStyle = base;
  g.fillRect(0, 0, w, h);
  for (let i = 0; i < 2600; i++) {
    const y = r() * h;
    const x = r() * w;
    const len = 20 + r() * 220;
    const v = Math.floor(128 + (r() - 0.5) * 255 * contrast);
    g.strokeStyle = `rgba(${v},${v},${v},${0.04 + r() * 0.09})`;
    g.lineWidth = 0.5 + r() * 1.2;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + len, y + (r() - 0.5) * 0.8);
    g.stroke();
  }
  // speckle
  for (let i = 0; i < 4000; i++) {
    const v = Math.floor(100 + r() * 100);
    g.fillStyle = `rgba(${v},${v},${v},0.06)`;
    g.fillRect(r() * w, r() * h, 1, 1);
  }
  return c;
}

// Panel plate with seams, rivets and wear: for large flat surfaces.
function panelCanvas(seed, base) {
  const w = 1024;
  const h = 1024;
  const c = makeCanvas(w, h);
  const g = c.getContext('2d');
  const r = rng(seed);
  g.fillStyle = base;
  g.fillRect(0, 0, w, h);
  const cell = 256;
  for (let y = 0; y < h; y += cell) {
    for (let x = 0; x < w; x += cell) {
      const v = Math.floor(r() * 14);
      g.fillStyle = `rgba(${v + 20},${v + 26},${v + 32},0.35)`;
      g.fillRect(x + 3, y + 3, cell - 6, cell - 6);
      g.strokeStyle = 'rgba(0,0,0,0.7)';
      g.lineWidth = 3;
      g.strokeRect(x + 1.5, y + 1.5, cell - 3, cell - 3);
      g.strokeStyle = 'rgba(255,255,255,0.07)';
      g.lineWidth = 1.5;
      g.strokeRect(x + 5, y + 5, cell - 10, cell - 10);
      g.fillStyle = 'rgba(190,200,210,0.35)';
      for (const [rx, ry] of [[14, 14], [cell - 14, 14], [14, cell - 14], [cell - 14, cell - 14]]) {
        g.beginPath();
        g.arc(x + rx, y + ry, 3, 0, Math.PI * 2);
        g.fill();
      }
    }
  }
  for (let i = 0; i < 160; i++) {
    g.strokeStyle = `rgba(255,255,255,${0.02 + r() * 0.05})`;
    g.lineWidth = 0.6;
    const x = r() * w;
    const y = r() * h;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + (r() - 0.5) * 140, y + (r() - 0.5) * 140);
    g.stroke();
  }
  return c;
}

function carbonCanvas() {
  const c = makeCanvas(128, 128);
  const g = c.getContext('2d');
  g.fillStyle = '#0b0d10';
  g.fillRect(0, 0, 128, 128);
  for (let y = 0; y < 128; y += 16) {
    for (let x = 0; x < 128; x += 16) {
      const alt = ((x + y) / 16) % 2 === 0;
      const grd = g.createLinearGradient(x, y, alt ? x + 16 : x, alt ? y : y + 16);
      grd.addColorStop(0, '#20252b');
      grd.addColorStop(1, '#07080a');
      g.fillStyle = grd;
      g.fillRect(x + 1, y + 1, 14, 14);
    }
  }
  return c;
}

function hazardCanvas() {
  const c = makeCanvas(128, 32);
  const g = c.getContext('2d');
  g.fillStyle = '#16181c';
  g.fillRect(0, 0, 128, 32);
  g.fillStyle = '#d99a1c';
  for (let x = -32; x < 160; x += 32) {
    g.beginPath();
    g.moveTo(x, 32);
    g.lineTo(x + 16, 32);
    g.lineTo(x + 32, 0);
    g.lineTo(x + 16, 0);
    g.fill();
  }
  return c;
}

export function buildMaterials() {
  const brushed = tex(brushedCanvas(11, '#6c7480', 1), 2, 2);
  const brushedRough = tex(brushedCanvas(12, '#8a8a8a', 0.8), 2, 2, false);
  const panel = tex(panelCanvas(21, '#2b323b'), 1, 1);
  const carbon = tex(carbonCanvas(), 6, 6);
  const hazard = tex(hazardCanvas(), 4, 1);

  const M = {
    brushed,
    hazard,
    gunmetal: new THREE.MeshStandardMaterial({
      color: 0x9aa3ad, map: brushed, metalness: 0.9, roughness: 0.5, roughnessMap: brushedRough,
    }),
    plate: new THREE.MeshStandardMaterial({
      color: 0xb8c0c8, map: panel, metalness: 0.7, roughness: 0.55, roughnessMap: brushedRough,
    }),
    dark: new THREE.MeshStandardMaterial({ color: 0x14181d, metalness: 0.8, roughness: 0.4 }),
    carbon: new THREE.MeshStandardMaterial({
      color: 0xffffff, map: carbon, metalness: 0.5, roughness: 0.35,
    }),
    rubber: new THREE.MeshStandardMaterial({ color: 0x0c0d0f, metalness: 0.0, roughness: 0.92 }),
    chrome: new THREE.MeshStandardMaterial({ color: 0xdfe6ee, metalness: 1, roughness: 0.16 }),
    brass: new THREE.MeshStandardMaterial({ color: 0xc9a24a, metalness: 1, roughness: 0.3 }),
    knobBody: new THREE.MeshStandardMaterial({
      color: 0x20252b, metalness: 0.9, roughness: 0.32, map: brushed,
    }),
    hazardMat: new THREE.MeshStandardMaterial({ map: hazard, metalness: 0.2, roughness: 0.6 }),
    glass: new THREE.MeshPhysicalMaterial({
      color: 0xffffff, metalness: 0, roughness: 0.04, transparent: true, opacity: 0.12,
      clearcoat: 1, clearcoatRoughness: 0.03, envMapIntensity: 1.6, depthWrite: false,
    }),
    redCover: new THREE.MeshPhysicalMaterial({
      color: 0xff2a1f, transparent: true, opacity: 0.55, roughness: 0.15, metalness: 0,
      clearcoat: 1, envMapIntensity: 1.4, side: THREE.DoubleSide,
    }),
  };
  return M;
}

// A box with beveled edges. Catches highlights, which is most of what makes
// the cockpit read as machined metal rather than flat boxes.
export function roundedBox(w, h, d, r = 0.02, seg = 3) {
  const rr = Math.min(r, w / 2 - 0.0005, h / 2 - 0.0005);
  const s = new THREE.Shape();
  const x = -w / 2;
  const y = -h / 2;
  s.moveTo(x + rr, y);
  s.lineTo(x + w - rr, y);
  s.quadraticCurveTo(x + w, y, x + w, y + rr);
  s.lineTo(x + w, y + h - rr);
  s.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  s.lineTo(x + rr, y + h);
  s.quadraticCurveTo(x, y + h, x, y + h - rr);
  s.lineTo(x, y + rr);
  s.quadraticCurveTo(x, y, x + rr, y);
  const bevel = Math.min(rr * 0.6, d / 3);
  const g = new THREE.ExtrudeGeometry(s, {
    depth: Math.max(d - bevel * 2, 0.001), bevelEnabled: true, bevelThickness: bevel,
    bevelSize: bevel, bevelSegments: seg, curveSegments: 4,
  });
  g.translate(0, 0, -(d - bevel * 2) / 2);
  g.computeVertexNormals();
  return g;
}

// A procedural environment (gradient room with light strips) so metals have
// something to reflect even though the only real light is emissive.
export function buildEnvironment(renderer) {
  const scene = new THREE.Scene();
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(50, 32, 16),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      vertexShader: 'varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }',
      fragmentShader: `varying vec3 vP;
        void main(){
          float h = normalize(vP).y;
          vec3 low = vec3(0.01,0.015,0.03);
          vec3 mid = vec3(0.03,0.05,0.09);
          vec3 hi  = vec3(0.10,0.14,0.22);
          vec3 c = mix(low, mid, smoothstep(-0.6, 0.1, h));
          c = mix(c, hi, smoothstep(0.1, 0.9, h));
          gl_FragColor = vec4(c,1.);
        }`,
    })
  );
  scene.add(sky);
  const strip = (w, h, x, y, z, col, intensity) => {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(col).multiplyScalar(intensity), side: THREE.DoubleSide })
    );
    m.position.set(x, y, z);
    m.lookAt(0, 0, 0);
    scene.add(m);
  };
  strip(30, 2, 0, 20, -10, 0x9fd8ff, 6);
  strip(2, 18, -22, 4, -6, 0x38d6ff, 4);
  strip(2, 18, 22, 4, -6, 0xffa23a, 3.5);
  strip(24, 1.2, 0, -8, -16, 0x6d7cff, 2);
  strip(18, 3, 0, 12, 16, 0xffffff, 2);
  const pm = new THREE.PMREMGenerator(renderer);
  const rt = pm.fromScene(scene, 0.03);
  pm.dispose();
  scene.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
  return rt.texture;
}
