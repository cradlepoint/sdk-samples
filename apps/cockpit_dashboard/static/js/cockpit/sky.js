// Everything outside the windows: nebula, planet, sun, and the streaming stars.
import * as THREE from 'three';
import { rng } from './util.js';

const NOISE = `
float hash(vec3 p){ p = fract(p*0.3183099+.1); p*=17.0; return fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
float noise(vec3 x){
  vec3 i=floor(x); vec3 f=fract(x); f=f*f*(3.0-2.0*f);
  return mix(mix(mix(hash(i+vec3(0,0,0)),hash(i+vec3(1,0,0)),f.x),
                 mix(hash(i+vec3(0,1,0)),hash(i+vec3(1,1,0)),f.x),f.y),
             mix(mix(hash(i+vec3(0,0,1)),hash(i+vec3(1,0,1)),f.x),
                 mix(hash(i+vec3(0,1,1)),hash(i+vec3(1,1,1)),f.x),f.y),f.z);
}
float fbm(vec3 p){ float a=.5, s=0.; for(int i=0;i<6;i++){ s+=a*noise(p); p=p*2.03+vec3(1.7,9.2,3.1); a*=.5; } return s; }
`;

export class Sky {
  constructor(scene) {
    this.group = new THREE.Group();
    scene.add(this.group);
    this.uniforms = { uTime: { value: 0 }, uTint: { value: new THREE.Color(0x4466ff) }, uAlert: { value: 0 } };
    this.offset = 0;
    this.speed = 1;
    this._nebula();
    this._farStars();
    this._planet();
    this._ringed();
    this._sun();
    this._stream();
  }

  _nebula() {
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: this.uniforms,
      vertexShader: 'varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }',
      fragmentShader: `varying vec3 vDir; uniform float uTime; uniform vec3 uTint; uniform float uAlert;
        ${NOISE}
        void main(){
          vec3 d = vDir;
          float n1 = fbm(d*2.2 + vec3(0.,0.,uTime*0.004));
          float n2 = fbm(d*4.5 + 7.0);
          float band = smoothstep(0.35, 0.95, 1.0 - abs(d.y*1.3 + 0.15*sin(d.x*3.0)));
          float cloud = smoothstep(0.38, 0.8, n1) * (0.4 + 0.6*band);
          vec3 c1 = vec3(0.28,0.10,0.45);
          vec3 c2 = vec3(0.05,0.30,0.50);
          vec3 c3 = vec3(0.65,0.25,0.30);
          vec3 col = mix(c2, c1, n2);
          col = mix(col, c3, smoothstep(0.55,0.9,n2)*0.5);
          col = mix(col, vec3(0.7,0.08,0.05), uAlert*0.55);
          vec3 base = vec3(0.004,0.006,0.016) + uTint*0.012;
          vec3 outc = base + col * cloud * 0.55;
          outc += vec3(0.9,0.85,1.0) * pow(smoothstep(0.62,1.0,n2*n1*2.0),3.0) * 0.5 * band;
          gl_FragColor = vec4(outc, 1.0);
        }`,
    });
    const m = new THREE.Mesh(new THREE.SphereGeometry(900, 48, 32), mat);
    m.renderOrder = -10;
    this.group.add(m);
  }

  _farStars() {
    const r = rng(7);
    const n = 5000;
    const pos = new Float32Array(n * 3);
    const col = new Float32Array(n * 3);
    const size = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const u = r() * 2 - 1;
      const t = r() * Math.PI * 2;
      const s = Math.sqrt(1 - u * u);
      pos.set([s * Math.cos(t) * 800, u * 800, s * Math.sin(t) * 800], i * 3);
      const k = r();
      const c = new THREE.Color().setHSL(k < 0.6 ? 0.6 : k < 0.85 ? 0.08 : 0.0, 0.5 * r(), 0.7 + 0.3 * r());
      col.set([c.r, c.g, c.b], i * 3);
      size[i] = 0.8 + Math.pow(r(), 6) * 3.2;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('size', new THREE.BufferAttribute(size, 1));
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uPx: { value: Math.min(window.devicePixelRatio || 1, 2) }, uTime: this.uniforms.uTime },
      vertexShader: `attribute float size; attribute vec3 color; varying vec3 vC; varying float vT; uniform float uPx; uniform float uTime;
        void main(){ vC = color; vT = 0.75 + 0.25*sin(uTime*2.0 + position.x*0.37 + position.y*0.11);
          gl_PointSize = size*uPx; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
      fragmentShader: `varying vec3 vC; varying float vT;
        void main(){ vec2 p = gl_PointCoord-.5; float d = length(p); if(d>.5) discard;
          float a = smoothstep(.5,.0,d); gl_FragColor = vec4(vC*vT*1.6, a); }`,
    });
    this.farStars = new THREE.Points(g, mat);
    this.farStars.frustumCulled = false;
    this.farStars.renderOrder = -9;
    this.group.add(this.farStars);
  }

  _planet() {
    const mat = new THREE.ShaderMaterial({
      uniforms: { uSun: { value: new THREE.Vector3(0.8, 0.35, 0.5).normalize() }, uTime: this.uniforms.uTime },
      vertexShader: `varying vec3 vN; varying vec3 vP; varying vec3 vW;
        void main(){ vN = normalize(normalMatrix*normal); vP = position; vW = normalize((modelMatrix*vec4(normal,0.)).xyz);
          gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
      fragmentShader: `varying vec3 vN; varying vec3 vP; varying vec3 vW; uniform vec3 uSun; uniform float uTime;
        ${NOISE}
        void main(){
          vec3 p = normalize(vP);
          float lat = p.y;
          float n = fbm(p*3.0 + vec3(uTime*0.002,0.,0.));
          float cont = smoothstep(0.48, 0.56, n);
          vec3 ocean = vec3(0.02,0.12,0.30);
          vec3 land = mix(vec3(0.10,0.28,0.12), vec3(0.45,0.38,0.24), fbm(p*9.0));
          vec3 col = mix(ocean, land, cont);
          col = mix(col, vec3(0.92), smoothstep(0.78,0.93,abs(lat)));
          float clouds = smoothstep(0.5,0.75,fbm(p*5.0 + vec3(uTime*0.01, 0., 3.)));
          col = mix(col, vec3(1.), clouds*0.75);
          float lit = max(dot(normalize(vW), uSun), 0.0);
          float term = smoothstep(0.0, 0.35, lit);
          vec3 night = vec3(0.004,0.006,0.012) + vec3(1.0,0.75,0.35)*pow(smoothstep(0.62,0.8,fbm(p*14.0)),3.0)*cont*0.35*(1.0-term);
          vec3 outc = col*term*1.15 + night;
          float fres = pow(1.0 - max(dot(normalize(vN), vec3(0.,0.,1.)),0.0), 3.0);
          outc += vec3(0.25,0.55,1.0)*fres*(0.25+term*1.1);
          gl_FragColor = vec4(outc,1.);
        }`,
    });
    this.planet = new THREE.Mesh(new THREE.SphereGeometry(55, 64, 48), mat);
    this.planet.position.set(-190, -40, -420);
    this.planet.renderOrder = -8;
    this.group.add(this.planet);
    // atmosphere shell
    const atm = new THREE.Mesh(
      new THREE.SphereGeometry(58.5, 48, 32),
      new THREE.ShaderMaterial({
        transparent: true, side: THREE.BackSide, depthWrite: false, blending: THREE.AdditiveBlending,
        vertexShader: 'varying vec3 vN; void main(){ vN = normalize(normalMatrix*normal); gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }',
        fragmentShader: 'varying vec3 vN; void main(){ float i = pow(0.62 - dot(vN, vec3(0.,0.,1.)), 3.0); gl_FragColor = vec4(0.25,0.55,1.0,1.0)*clamp(i,0.,1.)*1.6; }',
      })
    );
    atm.position.copy(this.planet.position);
    atm.renderOrder = -7;
    this.group.add(atm);
  }

  _ringed() {
    const g = new THREE.Group();
    const body = new THREE.Mesh(
      new THREE.SphereGeometry(30, 48, 32),
      new THREE.ShaderMaterial({
        vertexShader: 'varying vec3 vP; varying vec3 vW; void main(){ vP = position; vW = normalize((modelMatrix*vec4(normal,0.)).xyz); gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }',
        fragmentShader: `varying vec3 vP; varying vec3 vW; ${NOISE}
          void main(){ vec3 p = normalize(vP);
            float b = 0.5+0.5*sin(p.y*22.0 + fbm(p*3.0)*3.0);
            vec3 col = mix(vec3(0.72,0.50,0.30), vec3(0.93,0.78,0.55), b);
            float lit = max(dot(normalize(vW), normalize(vec3(0.8,0.35,0.5))), 0.0);
            gl_FragColor = vec4(col*(0.04+lit*1.05),1.); }`,
      })
    );
    g.add(body);
    const ringGeo = new THREE.RingGeometry(40, 78, 128, 1);
    const ringMat = new THREE.ShaderMaterial({
      transparent: true, side: THREE.DoubleSide, depthWrite: false,
      vertexShader: 'varying vec2 vUv; varying vec3 vPos; void main(){ vPos = position; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }',
      fragmentShader: `varying vec3 vPos;
        void main(){ float r = length(vPos.xy); float t = (r-40.)/38.;
          float bands = 0.55+0.45*sin(t*70.0)*sin(t*23.0+1.0);
          float gap = smoothstep(0.52,0.54,t)*(1.0-smoothstep(0.58,0.6,t));
          float a = smoothstep(0.0,0.06,t)*(1.0-smoothstep(0.9,1.0,t))*bands*(1.0-gap*0.9);
          gl_FragColor = vec4(vec3(0.82,0.72,0.55)*0.9, a*0.75); }`,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = Math.PI / 2 + 0.28;
    ring.rotation.y = 0.12;
    g.add(ring);
    g.position.set(260, 95, -520);
    g.renderOrder = -8;
    this.ringed = g;
    this.group.add(g);
  }

  _sun() {
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uAlert: this.uniforms.uAlert },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }',
      fragmentShader: `varying vec2 vUv; uniform float uAlert;
        void main(){ vec2 p = vUv-.5; float d = length(p)*2.0;
          float core = exp(-d*d*60.0)*6.0;
          float halo = exp(-d*5.0)*0.55;
          float streak = exp(-abs(p.y)*70.0)*exp(-abs(p.x)*4.5)*0.9 + exp(-abs(p.x)*70.0)*exp(-abs(p.y)*4.5)*0.35;
          vec3 col = vec3(1.0,0.86,0.62)*core + vec3(1.0,0.55,0.25)*halo + vec3(1.0,0.8,0.6)*streak;
          col = mix(col, col*vec3(1.0,0.3,0.2), uAlert*0.7);
          gl_FragColor = vec4(col, clamp(core+halo+streak, 0.,1.)); }`,
    });
    this.sun = new THREE.Mesh(new THREE.PlaneGeometry(220, 220), mat);
    this.sun.position.set(380, 180, -600);
    this.sun.renderOrder = -6;
    this.group.add(this.sun);
  }

  // The streaming stars: points that travel toward the ship, stretching into
  // streaks as the speed rises.
  _stream() {
    this.stream = new THREE.Group();
    this.group.add(this.stream);
    const r = rng(99);
    const n = 4600;
    // Stars travel from z = -(depth - back) ahead of the ship to z = +back
    // behind it, so they sweep past the side windows and trail away out of the
    // rear windows too.
    const depth = 360;
    const back = 100;
    const pos = new Float32Array(n * 3);
    const seed = new Float32Array(n);
    const colr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      // Tunnel distribution: keep clear of the cockpit (eye at y=1.25) so no
      // star ever passes through the hull.
      let x;
      let y;
      do {
        x = (r() * 2 - 1) * 70;
        y = (r() * 2 - 1) * 50;
      } while (Math.hypot(x, y - 1.25) < 4.5);
      pos.set([x, y, -r() * depth], i * 3);
      seed[i] = r();
      const c = new THREE.Color().setHSL(r() < 0.7 ? 0.58 : 0.08, 0.35 * r(), 0.75 + 0.25 * r());
      colr.set([c.r, c.g, c.b], i * 3);
    }
    this.streamU = {
      uOffset: { value: 0 }, uSpeed: { value: 0 }, uDepth: { value: depth }, uBack: { value: back },
      uPx: { value: Math.min(window.devicePixelRatio || 1, 2) },
      uAlert: this.uniforms.uAlert,
    };
    const common = `
      attribute float aSeed; attribute vec3 aColor; uniform float uOffset; uniform float uSpeed; uniform float uDepth; uniform float uBack; uniform float uPx; uniform float uAlert;
      varying vec3 vC; varying float vA;
      vec3 place(vec3 p, float s){
        float k = 0.55 + s*0.9;
        float z = mod(p.z + uOffset*k, uDepth) - uDepth + uBack;
        return vec3(p.xy, z);
      }
      // fade in far ahead, fade out far behind
      float zfade(float z){
        float z0 = uBack - uDepth;
        return smoothstep(z0, z0 + uDepth*0.25, z) * (1.0 - smoothstep(uBack*0.6, uBack, z));
      }`;
    // Core points
    const pg = new THREE.BufferGeometry();
    pg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    pg.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    pg.setAttribute('aColor', new THREE.BufferAttribute(colr, 3));
    const pointMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, uniforms: this.streamU,
      vertexShader: `${common}
        void main(){ vec3 p = place(position, aSeed); vC = mix(aColor, vec3(1.0,0.4,0.3), uAlert*0.6);
          vA = zfade(p.z); vec4 mv = modelViewMatrix*vec4(p,1.);
          gl_PointSize = (1.2 + aSeed*1.8) * uPx * clamp(60.0/(-mv.z), 0.6, 3.5);
          gl_Position = projectionMatrix*mv; }`,
      fragmentShader: `varying vec3 vC; varying float vA;
        void main(){ vec2 q = gl_PointCoord-.5; float d=length(q); if(d>.5) discard; gl_FragColor = vec4(vC*1.8, smoothstep(.5,.0,d)*vA); }`,
    });
    const pts = new THREE.Points(pg, pointMat);
    pts.frustumCulled = false;
    this.stream.add(pts);

    // Streak lines (two vertices per star)
    const lp = new Float32Array(n * 6);
    const ls = new Float32Array(n * 2);
    const lc = new Float32Array(n * 6);
    const le = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 2; k++) {
        lp.set([pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]], (i * 2 + k) * 3);
        lc.set([colr[i * 3], colr[i * 3 + 1], colr[i * 3 + 2]], (i * 2 + k) * 3);
        ls[i * 2 + k] = seed[i];
        le[i * 2 + k] = k;
      }
    }
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.BufferAttribute(lp, 3));
    lg.setAttribute('aSeed', new THREE.BufferAttribute(ls, 1));
    lg.setAttribute('aColor', new THREE.BufferAttribute(lc, 3));
    lg.setAttribute('aEnd', new THREE.BufferAttribute(le, 1));
    const lineMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, uniforms: this.streamU,
      vertexShader: `${common} attribute float aEnd;
        void main(){ vec3 p = place(position, aSeed);
          float len = uSpeed * (0.6 + aSeed) * 0.9;
          p.z -= aEnd * len;
          vC = mix(aColor, vec3(1.0,0.4,0.3), uAlert*0.6);
          vA = zfade(p.z) * (1.0 - aEnd*0.85) * clamp(uSpeed*0.35, 0.0, 1.0);
          gl_Position = projectionMatrix*modelViewMatrix*vec4(p,1.); }`,
      fragmentShader: 'varying vec3 vC; varying float vA; void main(){ gl_FragColor = vec4(vC*1.6, vA); }',
    });
    this.lines = new THREE.LineSegments(lg, lineMat);
    this.lines.frustumCulled = false;
    this.stream.add(this.lines);
  }

  update(dt, t, speed) {
    this.speed += (speed - this.speed) * (1 - Math.exp(-1.5 * dt));
    this.offset += this.speed * dt * 14;
    this.streamU.uOffset.value = this.offset;
    this.streamU.uSpeed.value = this.speed;
    this.uniforms.uTime.value = t;
    this.planet.rotation.y += dt * 0.01;
    this.ringed.rotation.y += dt * 0.004;
  }

  // Turn the stream of stars around, so a viewer looking down -z sees what the
  // cockpit's rear windows see: the sparse stars behind the ship, flying away.
  setRear(on) {
    this.stream.rotation.y = on ? Math.PI : 0;
  }

  setAlert(v) { this.uniforms.uAlert.value = v; }
}
