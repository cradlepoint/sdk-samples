// Sound for Perimeter Defense, synthesized with the Web Audio API (no files).
// The game has its own audio context, opened when the game starts (a click, so
// the browser allows it) and closed when it ends, so it works whether or not
// the cockpit's AUDIO switch is on, and it never starts the cockpit engine hum.
// The game has its own mute (M key or the SOUND button). Effects are placed
// left and right by where they happen, and the big ones go through a short
// reverb.
// What each bot type sounds like as it approaches. tones are in Hz; the
// *Rise values say how much each setting grows as the bot closes in.
const APPROACH = [
  // scanner: a quadcopter. Bright rotor swish with a quick blade chop.
  { tones: [220, 223], type: 'sine', toneLp: 600, toneGain: 0.18, noiseHz: 900, noiseQ: 1.2, noiseGain: 0.9, noiseRise: 0.6, chopHz: 10, chopRise: 10, chopDepth: 0.45, cut: 140, rise: 0.12, g0: 0.08, g1: 0.2 },
  // botnet node: a swarm of electronic insects. A fifth apart, fast tremolo, fizzy noise.
  { tones: [330, 495], type: 'triangle', toneLp: 1400, toneGain: 0.3, noiseHz: 1800, noiseQ: 2.5, noiseGain: 0.35, noiseRise: 0.4, chopHz: 22, chopRise: 10, chopDepth: 0.45, cut: 200, rise: 0.08, g0: 0.06, g1: 0.13 },
  // rogue AI: a heavy, slow menacing throb with a low hollow hum.
  { tones: [110, 111.6, 165], type: 'sine', toneLp: 400, toneGain: 0.4, noiseHz: 300, noiseQ: 0.9, noiseGain: 0.5, noiseRise: 0.3, chopHz: 2.5, chopRise: 2, chopDepth: 0.5, cut: 90, rise: 0.05, g0: 0.07, g1: 0.12 },
];

export class GameSound {
  constructor() {
    this.ctx = null;
    this.live = null;
    this.muted = false;
    this.beepAt = 0;
  }

  get ok() { return !!(this.ctx && !this.muted && this.ctx.state !== 'closed'); }

  // browsers can leave the context suspended until a click or key press
  resume() { if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume(); }

  setMuted(m) {
    this.muted = m;
    if (this.live && this.ctx) this.live.out.gain.setTargetAtTime(m ? 0 : 1, this.ctx.currentTime, 0.03);
  }

  // call when the game opens; builds the ambience and the reverb
  start() {
    if (this.live) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    // 'playback' asks for larger audio buffers: a busy 3D page can starve small
    // ones, which sounds like crackle. The extra delay is a few tens of ms.
    try { this.ctx = new AC({ latencyHint: 'playback' }); } catch (e) {
      try { this.ctx = new AC(); } catch (e2) { this.ctx = null; return; }
    }
    const ctx = this.ctx;
    if (ctx.state === 'suspended') ctx.resume();
    const out = ctx.createGain();
    out.gain.value = this.muted ? 0 : 1;
    // a gentle compressor for punch, then a hard limiter so nothing clips
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.knee.value = 8;
    comp.ratio.value = 5;
    comp.attack.value = 0.004;
    comp.release.value = 0.18;
    const limit = ctx.createDynamicsCompressor();
    limit.threshold.value = -4;
    limit.knee.value = 0;
    limit.ratio.value = 20;
    limit.attack.value = 0.001;
    limit.release.value = 0.08;
    // out is the final mute and level stage. Everything goes comp -> limiter -> out,
    // so effects and approach sounds together can never clip. (No layer goes
    // below ~90 Hz, where a fast limiter would distort the waveform.)
    out.connect(ctx.destination);
    comp.connect(limit);
    limit.connect(out);
    // one shared noise buffer: per-shot random buffers caused stutter
    const sn = Math.floor(ctx.sampleRate * 2);
    this.noiseBuf = ctx.createBuffer(1, sn, ctx.sampleRate);
    const snd = this.noiseBuf.getChannelData(0);
    for (let i = 0; i < sn; i++) snd[i] = Math.random() * 2 - 1;
    const bus = ctx.createGain();
    bus.gain.value = 0.8;
    bus.connect(comp);
    // reverb: a short, mono decaying noise impulse (a long stereo one is
    // expensive to convolve and competes with the page for CPU)
    const len = Math.floor(ctx.sampleRate * 0.9);
    const ir = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = ir.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3);
    const verb = ctx.createConvolver();
    verb.buffer = ir;
    const verbIn = ctx.createGain();
    verbIn.gain.value = 0.35;
    verbIn.connect(verb);
    verb.connect(bus);
    // ambience: a low machine drone and a faint data shimmer
    const drone = ctx.createGain();
    drone.gain.value = 0.0001;
    drone.gain.setTargetAtTime(0.05, ctx.currentTime, 1.2);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 220;
    lp.connect(drone);
    drone.connect(bus);
    const oscs = [41.2, 41.9, 61.7, 82.4].map((f) => {
      const o = ctx.createOscillator();
      o.type = f > 80 ? 'triangle' : 'sawtooth';
      o.frequency.value = f;
      o.connect(lp);
      o.start();
      return o;
    });
    const lfo = ctx.createOscillator();
    const lfoG = ctx.createGain();
    lfo.frequency.value = 0.12;
    lfoG.gain.value = 60;
    lfo.connect(lfoG);
    lfoG.connect(lp.frequency);
    lfo.start();
    // approach sounds, one layer per bot type, each panned to its nearest bot
    // and louder as it closes in (see APPROACH above). All stay quiet and in
    // the mid-range so they cannot distort.
    const layers = APPROACH.map((spec) => this._layer(spec, comp));
    this.live = { out, bus, verbIn, drone, oscs, lfo, layers };
  }

  // one approach layer: a few tones plus band-passed noise, chopped by a slow
  // oscillator, high-passed, then panned
  _layer(spec, dest) {
    const ctx = this.ctx;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = spec.toneLp;
    const toneG = ctx.createGain();
    toneG.gain.value = spec.toneGain;
    const oscs = spec.tones.map((f) => {
      const o = ctx.createOscillator();
      o.type = spec.type;
      o.frequency.value = f;
      o.connect(lp);
      o.start();
      return o;
    });
    lp.connect(toneG);
    const nsrc = ctx.createBufferSource();
    nsrc.buffer = this.noiseBuf;
    nsrc.loop = true;
    const nbp = ctx.createBiquadFilter();
    nbp.type = 'bandpass';
    nbp.frequency.value = spec.noiseHz;
    nbp.Q.value = spec.noiseQ;
    const nG = ctx.createGain();
    nG.gain.value = spec.noiseGain;
    nsrc.connect(nbp);
    nbp.connect(nG);
    const chop = ctx.createGain();
    chop.gain.value = 1 - spec.chopDepth;
    const chopLfo = ctx.createOscillator();
    const chopDepth = ctx.createGain();
    chopLfo.frequency.value = spec.chopHz;
    chopDepth.gain.value = spec.chopDepth;
    chopLfo.connect(chopDepth);
    chopDepth.connect(chop.gain);
    toneG.connect(chop);
    nG.connect(chop);
    const cut = ctx.createBiquadFilter();
    cut.type = 'highpass';
    cut.frequency.value = spec.cut;
    cut.Q.value = 0.7;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    chop.connect(cut);
    cut.connect(gain);
    const pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    if (pan) { gain.connect(pan); pan.connect(dest); } else gain.connect(dest);
    nsrc.start();
    chopLfo.start();
    return { spec, oscs, nsrc, nbp, chopLfo, gain, pan };
  }

  stop() {
    const L = this.live;
    if (!L) return;
    this.live = null;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    L.drone.gain.setTargetAtTime(0.0001, t, 0.15);
    L.layers.forEach((l) => l.gain.gain.setTargetAtTime(0, t, 0.1));
    setTimeout(() => {
      try { L.oscs.forEach((o) => o.stop()); L.lfo.stop(); L.layers.forEach((l) => { l.oscs.forEach((o) => o.stop()); l.nsrc.stop(); l.chopLfo.stop(); }); ctx.close(); } catch (e) { /* already stopped */ }
      if (this.ctx === ctx) this.ctx = null;
    }, 600);
  }

  // list has one entry per bot type: { d: distance of its nearest bot, n: how
  // many are alive, pan: where the nearest one is }. null silences them all.
  threat(list) {
    const L = this.live;
    if (!L || !this.ok) return;
    const t = this.ctx.currentTime;
    L.layers.forEach((l, i) => {
      const e = list && list[i];
      const n = e ? e.n : 0;
      const close = n ? Math.max(0, Math.min(1, 1 - (e.d - 32) / 150)) : 0;
      const sp = l.spec;
      l.oscs.forEach((o, k) => o.frequency.setTargetAtTime(sp.tones[k] * (1 + close * sp.rise), t, 0.3));
      l.nbp.frequency.setTargetAtTime(sp.noiseHz * (1 + close * sp.noiseRise), t, 0.3);
      l.chopLfo.frequency.setTargetAtTime(sp.chopHz + close * sp.chopRise, t, 0.3);
      l.gain.gain.setTargetAtTime(n ? sp.g0 + close * sp.g1 : 0, t, 0.4);
      if (l.pan) l.pan.pan.setTargetAtTime(Math.max(-1, Math.min(1, e ? e.pan : 0)) * 0.6, t, 0.2);
    });
  }

  // blip while integrity is low
  lowAlarm() {
    if (!this.live || !this.ok) return;
    const now = performance.now();
    if (now - this.beepAt < 900) return;
    this.beepAt = now;
    this._tone(990, 0.12, 'square', 0.05, 0, 0);
    setTimeout(() => this._tone(740, 0.14, 'square', 0.05, 0, 0), 150);
  }

  // ---- building blocks
  _out(pan, wet) {
    const ctx = this.ctx;
    const g = ctx.createGain();
    let tail = g;
    if (ctx.createStereoPanner) {
      const p = ctx.createStereoPanner();
      p.pan.value = Math.max(-1, Math.min(1, pan || 0));
      g.connect(p);
      tail = p;
    }
    const dest = this.live ? this.live.bus : ctx.destination;
    tail.connect(dest);
    if (wet && this.live) {
      const s = ctx.createGain();
      s.gain.value = wet;
      tail.connect(s);
      s.connect(this.live.verbIn);
    }
    return g;
  }

  _tone(freq, dur, type, vol, slide = 0, pan = 0, wet = 0, delay = 0) {
    if (!this.ok) return;
    const ctx = this.ctx;
    const t = ctx.currentTime + delay;
    const o = ctx.createOscillator();
    const g = this._out(pan, wet);
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(25, freq + slide), t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g);
    o.start(t);
    o.stop(t + dur + 0.03);
  }

  // filtered noise with a decay; sweep moves the filter over the sound.
  // Cut from the shared buffer at a random spot, with a 3 ms fade in so the
  // start never clicks.
  _noise(dur, f0, f1, vol, pan = 0, wet = 0, type = 'lowpass', delay = 0) {
    if (!this.ok || !this.noiseBuf) return;
    const ctx = this.ctx;
    const t = ctx.currentTime + delay;
    const s = ctx.createBufferSource();
    s.buffer = this.noiseBuf;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(30, f1), t + dur);
    const g = this._out(pan, wet);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f);
    f.connect(g);
    s.start(t, Math.random() * (this.noiseBuf.duration - dur - 0.05), dur + 0.02);
  }

  // ---- effects. pan is -1 (left) to 1 (right); size 0..2
  shot(side) {
    const pan = side * 0.35;
    // a sharp, bright crack (3 to 8 kHz) over deep bass, nothing in the midrange.
    // Levels are kept low enough that the layers never add up past full scale.
    this._noise(0.035, 8000, 3500, 0.55, pan, 0.1, 'bandpass');
    this._noise(0.09, 6500, 2800, 0.28, pan, 0.2, 'bandpass', 0.008);
    this._tone(3400, 0.03, 'sine', 0.18, -1800, pan);
    this._tone(92, 0.2, 'sine', 0.6, -58, pan, 0.1);
    this._tone(50, 0.36, 'sine', 0.5, -16, pan, 0.2);
    this._noise(0.09, 300, 70, 0.45, pan, 0.1, 'lowpass');
    this._noise(0.7, 240, 55, 0.14, pan, 0.5, 'lowpass', 0.03);
  }

  clang(pan) {
    this._tone(1180, 0.16, 'triangle', 0.08, -200, pan, 0.1);
    this._tone(1830, 0.1, 'sine', 0.05, -300, pan);
    this._noise(0.05, 5000, 2500, 0.09, pan, 0, 'bandpass');
  }

  zap(pan) {
    this._tone(900, 0.12, 'square', 0.04, -700, pan);
    this._noise(0.12, 4000, 1200, 0.09, pan, 0.15, 'bandpass');
  }

  explode(pan, size = 1) {
    const dur = 0.5 + size * 0.5;
    this._noise(dur, 2400, 120, 0.3 + size * 0.1, pan, 0.4 + size * 0.1);
    this._tone(110 + size * 20, dur * 0.8, 'sine', 0.3, -85, pan, 0.2);
    if (size >= 1) this._noise(0.3, 7000, 900, 0.1, pan, 0.2, 'highpass', 0.02);
    if (size >= 1.5) this._tone(55, 1.2, 'sine', 0.3, -25, pan, 0.4, 0.05);
  }

  packet(pan) {
    this._tone(220, 0.55, 'sawtooth', 0.035, 600, pan, 0.2);
    this._noise(0.5, 400, 3000, 0.07, pan, 0.2, 'bandpass');
  }

  charge(pan) {
    this._tone(300, 0.7, 'sawtooth', 0.035, 900, pan, 0.2);
  }

  breach() {
    this._noise(1.2, 900, 60, 0.4, 0, 0.5);
    this._tone(70, 0.9, 'sine', 0.4, -40, 0, 0.3);
    this._tone(310, 0.5, 'sawtooth', 0.07, -200, 0);
    this._tone(210, 0.5, 'sawtooth', 0.07, -100, 0, 0, 0.12);
  }

  repair() {
    [660, 880, 1320].forEach((f, i) => this._tone(f, 0.16, 'triangle', 0.07, 0, 0, 0.2, i * 0.09));
  }

  waveStart() {
    [196, 247, 294, 392].forEach((f, i) => this._tone(f, 0.22, 'triangle', 0.07, 0, 0, 0.3, i * 0.11));
    this._noise(0.9, 300, 3000, 0.07, 0, 0.3, 'bandpass');
  }

  waveClear() {
    [392, 494, 587, 784, 988].forEach((f, i) => this._tone(f, 0.25, 'triangle', 0.08, 0, 0, 0.35, i * 0.1));
  }

  gameOver() {
    this._noise(2, 1200, 50, 0.4, 0, 0.6);
    [330, 262, 196, 131].forEach((f, i) => this._tone(f, 0.5, 'sawtooth', 0.07, -f * 0.2, 0, 0.4, 0.2 + i * 0.28));
  }
}
