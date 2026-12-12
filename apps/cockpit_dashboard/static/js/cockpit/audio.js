// Synthesized cockpit sounds (no audio files). Starts on the first user gesture.
export class CockpitAudio {
  constructor() {
    this.ctx = null;
    this.enabled = true;
    this.master = null;
    this.hum = null;
    this.alarmAt = 0;
  }

  init() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    this.ctx = new AC();
    this.master = this.ctx.createGain();
    this.master.gain.value = this.enabled ? 0.8 : 0;
    this.master.connect(this.ctx.destination);
    // engine hum: two detuned saws through a low-pass, plus filtered noise
    const lp = this.ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 160;
    const g = this.ctx.createGain();
    g.gain.value = 0.07;
    [55, 55.7, 82.4].forEach((f) => {
      const o = this.ctx.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = f;
      o.connect(lp);
      o.start();
    });
    const nb = this.ctx.createBuffer(1, this.ctx.sampleRate * 2, this.ctx.sampleRate);
    const d = nb.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    const ns = this.ctx.createBufferSource();
    ns.buffer = nb;
    ns.loop = true;
    const nf = this.ctx.createBiquadFilter();
    nf.type = 'bandpass';
    nf.frequency.value = 220;
    nf.Q.value = 0.6;
    const ng = this.ctx.createGain();
    ng.gain.value = 0.05;
    ns.connect(nf); nf.connect(ng); ng.connect(this.master);
    ns.start();
    lp.connect(g);
    g.connect(this.master);
    this.hum = { lp, nf, ng, g };
  }

  setEnabled(on) {
    this.enabled = on;
    if (this.master) this.master.gain.setTargetAtTime(on ? 0.8 : 0, this.ctx.currentTime, 0.05);
  }

  // speed 0..1 opens the engine filter up
  setSpeed(v) {
    if (!this.hum) return;
    const t = this.ctx.currentTime;
    this.hum.lp.frequency.setTargetAtTime(140 + v * 420, t, 0.3);
    this.hum.nf.frequency.setTargetAtTime(200 + v * 900, t, 0.3);
    this.hum.ng.gain.setTargetAtTime(0.04 + v * 0.07, t, 0.3);
  }

  tone(freq, dur = 0.06, type = 'square', vol = 0.12, slide = 0) {
    if (!this.ctx || !this.enabled) return;
    const t = this.ctx.currentTime;
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(30, freq + slide), t + dur);
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(this.master);
    o.start(t); o.stop(t + dur + 0.02);
  }

  noise(dur = 0.05, freq = 1200, vol = 0.2) {
    if (!this.ctx || !this.enabled) return;
    const t = this.ctx.currentTime;
    const b = this.ctx.createBuffer(1, Math.max(1, Math.floor(this.ctx.sampleRate * dur)), this.ctx.sampleRate);
    const d = b.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length);
    const s = this.ctx.createBufferSource();
    s.buffer = b;
    const f = this.ctx.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = freq;
    const g = this.ctx.createGain();
    g.gain.value = vol;
    s.connect(f); f.connect(g); g.connect(this.master);
    s.start(t);
  }

  click() { this.tone(2200, 0.03, 'square', 0.07); this.noise(0.03, 3000, 0.12); }
  thunk() { this.tone(140, 0.09, 'sine', 0.25, -60); this.noise(0.06, 700, 0.22); }
  tick() { this.tone(1500, 0.02, 'square', 0.05); }
  blip() { this.tone(880, 0.07, 'sine', 0.1, 400); }
  ping() { this.tone(1320, 0.5, 'sine', 0.18, -300); }
  deny() { this.tone(180, 0.18, 'sawtooth', 0.12); }
  confirm() { this.tone(660, 0.08, 'triangle', 0.14); setTimeout(() => this.tone(990, 0.12, 'triangle', 0.14), 90); }

  alarm(level) {
    if (!this.ctx || !this.enabled) return;
    const now = performance.now();
    if (now - this.alarmAt < (level >= 2 ? 1200 : 3500)) return;
    this.alarmAt = now;
    if (level >= 2) {
      this.tone(880, 0.18, 'square', 0.1);
      setTimeout(() => this.tone(660, 0.18, 'square', 0.1), 220);
    } else {
      this.tone(1040, 0.12, 'triangle', 0.1);
    }
  }
}
