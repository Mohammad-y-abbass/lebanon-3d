// Sounds of the Cessna, all made live with Web Audio (no files): engine and propeller following the rpm,
// wind with airspeed, rumble rolling on the ground, stall horn, flaps motor, tyre chirp, start-up, rain,
// thunder, crash. The cockpit view hears the engine muffled, with a cabin hum. Browsers only allow sound
// after a click or key press, so the audio starts on the first one. N mutes.

export class PlaneAudio {
  constructor() {
    this.muted = localStorage.getItem('lb-muted') === '1';
    this.ac = null;
    const wake = () => { this.init(); removeEventListener('keydown', wake); removeEventListener('pointerdown', wake); };
    addEventListener('keydown', wake); addEventListener('pointerdown', wake);
    addEventListener('keydown', (e) => { if (e.code === 'KeyN' && !e.repeat) this.toggleMute(); });
    this.listeners = new Set();
  }

  onMute(fn) { this.listeners.add(fn); fn(this.muted); }
  toggleMute() {
    this.muted = !this.muted; localStorage.setItem('lb-muted', this.muted ? '1' : '0');
    if (this.ac) this.master.gain.setTargetAtTime(this.muted ? 0 : 0.55, this.ac.currentTime, 0.05);
    for (const fn of this.listeners) fn(this.muted);
  }

  init() {
    if (this.ac) return;
    const ac = this.ac = new AudioContext();
    this.master = ac.createGain(); this.master.gain.value = this.muted ? 0 : 0.55; this.master.connect(ac.destination);
    this.noise = this.noiseBuf(3);
    const N = (loop = true) => { const s = ac.createBufferSource(); s.buffer = this.noise; s.loop = loop; return s; };
    const osc = (type) => { const o = ac.createOscillator(); o.type = type; return o; };
    const gain = (v) => { const g = ac.createGain(); g.gain.value = v; return g; };
    const filt = (type, f, q = 1) => { const b = ac.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; return b; };

    // engine: firing pulses (sawtooth), uneven sub-harmonic, propeller tone, exhaust noise, through a
    // low-pass that opens with throttle
    const e = this.e = {};
    e.o1 = osc('sawtooth'); e.o2 = osc('square'); e.prop = osc('triangle'); e.lfo = osc('sine');
    e.mix = gain(0.7);
    e.o1.connect(e.mix); e.o2.connect(gain(0.35)).connect(e.mix); e.prop.connect(gain(0.15)).connect(e.mix);
    const en = N(); en.connect(filt('bandpass', 180, 0.8)).connect(gain(0.5)).connect(e.mix);
    e.lfo.connect(gain(0.25)).connect(e.mix.gain);
    e.lp = filt('lowpass', 800, 1.2); e.out = gain(0);
    e.mix.connect(e.lp).connect(e.out).connect(this.master);
    // wind
    e.wf = filt('bandpass', 600, 0.6); e.wind = gain(0); N().connect(e.wf).connect(e.wind).connect(this.master);
    // cabin hum (cockpit view)
    const hum = osc('sine'); hum.frequency.value = 118; e.hum = gain(0); hum.connect(e.hum).connect(this.master);
    // rolling on the ground
    e.roll = gain(0); e.rollAm = osc('sine'); e.rollAm.frequency.value = 6;
    const rollAmG = gain(0); e.rollAm.connect(rollAmG).connect(e.roll.gain); e.rollAmG = rollAmG;
    N().connect(filt('lowpass', 220)).connect(e.roll).connect(this.master);
    // stall horn (a reed: square wave with vibrato through a band-pass)
    const horn = osc('square'); horn.frequency.value = 1650;
    const vib = osc('sine'); vib.frequency.value = 14; vib.connect(gain(40)).connect(horn.frequency);
    e.horn = gain(0); horn.connect(filt('bandpass', 1700, 3)).connect(e.horn).connect(this.master);
    // rain on the canopy: hiss plus random drops (drops made in update)
    e.rain = gain(0); N().connect(filt('highpass', 1500)).connect(e.rain).connect(this.master);
    // flaps motor
    e.flapO = osc('sawtooth'); e.flapO.frequency.value = 240; e.flap = gain(0);
    e.flapO.connect(filt('lowpass', 900)).connect(e.flap).connect(this.master);

    for (const s of [e.o1, e.o2, e.prop, e.lfo, en, hum, e.rollAm, horn, vib, e.flapO]) s.start();
    this.osc = osc; this.gain = gain; this.filt = filt; this.N = N;
  }

  noiseBuf(sec) {
    const b = this.ac.createBuffer(1, this.ac.sampleRate * sec, this.ac.sampleRate), d = b.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    return b;
  }

  // one-shot helper: attack, hold, release on a fresh gain
  env(t, a, hold, rel, peak) {
    const g = this.ac.createGain();
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(peak, t + a);
    g.gain.setValueAtTime(peak, t + a + hold); g.gain.linearRampToValueAtTime(0, t + a + hold + rel);
    g.connect(this.master); return g;
  }

  chirp(strength) {
    if (!this.ac) return;
    const ac = this.ac, t = ac.currentTime;
    [0, 0.12].forEach((d, i) => {
      const n = this.N(false), b = this.filt('bandpass', 2400, 6);
      b.frequency.setValueAtTime(2400, t + d); b.frequency.exponentialRampToValueAtTime(900, t + d + 0.25);
      n.connect(b).connect(this.env(t + d, 0.005, 0.05, 0.2, (i ? 0.3 : 0.5) * strength)); n.start(t + d); n.stop(t + d + 0.4);
      const k = this.osc('sine'); k.frequency.setValueAtTime(90, t + d); k.frequency.exponentialRampToValueAtTime(40, t + d + 0.15);
      k.connect(this.env(t + d, 0.002, 0.02, 0.15, 0.6 * strength)); k.start(t + d); k.stop(t + d + 0.3);
    });
  }

  startup() {
    if (!this.ac) return;
    const ac = this.ac, t = ac.currentTime;
    this.quietUntil = t + 3.6; // the loop comes in as the start-up fades
    const o = this.osc('sawtooth');
    o.frequency.setValueAtTime(8, t); o.frequency.linearRampToValueAtTime(14, t + 1.2); o.frequency.setValueAtTime(30, t + 1.4);
    o.frequency.exponentialRampToValueAtTime(23, t + 3.5);
    const lp = this.filt('lowpass', 300); lp.frequency.setValueAtTime(1400, t + 1.4); lp.frequency.exponentialRampToValueAtTime(700, t + 3.5);
    const g = ac.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.4, t + 0.2); g.gain.linearRampToValueAtTime(0.25, t + 1.3);
    g.gain.linearRampToValueAtTime(0.9, t + 1.5); g.gain.linearRampToValueAtTime(0.5, t + 3.3); g.gain.linearRampToValueAtTime(0, t + 4);
    const sh = ac.createWaveShaper(), cv = new Float32Array(256);
    for (let i = 0; i < 256; i++) cv[i] = Math.tanh(3 * (i / 128 - 1));
    sh.curve = cv;
    o.connect(sh).connect(lp).connect(g).connect(this.master); o.start(t); o.stop(t + 4.1);
    const sw = this.osc('square'); sw.frequency.setValueAtTime(140, t); sw.frequency.linearRampToValueAtTime(200, t + 1.3);
    sw.connect(this.env(t, 0.05, 1.2, 0.1, 0.05)); sw.start(t); sw.stop(t + 1.5);
  }

  crash() {
    if (!this.ac) return;
    const ac = this.ac, t = ac.currentTime;
    const n = this.N(false), lp = this.filt('lowpass', 5000);
    lp.frequency.setValueAtTime(5000, t); lp.frequency.exponentialRampToValueAtTime(200, t + 2.5);
    const g = ac.createGain(); g.gain.setValueAtTime(1, t); g.gain.exponentialRampToValueAtTime(0.001, t + 2.8);
    n.connect(lp).connect(g).connect(this.master); n.start(t); n.stop(t + 3);
    const k = this.osc('sine'); k.frequency.setValueAtTime(70, t); k.frequency.exponentialRampToValueAtTime(25, t + 0.6);
    k.connect(this.env(t, 0.002, 0.05, 0.6, 1)); k.start(t); k.stop(t + 0.8);
    for (let i = 0; i < 8; i++) {
      const d = 0.1 + Math.random() * 1.2, o = this.osc('square'); o.frequency.value = 400 + Math.random() * 2500;
      o.connect(this.env(t + d, 0.001, 0.01, 0.15, 0.08)); o.start(t + d); o.stop(t + d + 0.2);
    }
  }

  // a firework burst dist metres away: the bang arrives at the speed of sound, duller and quieter far off
  boom(dist) {
    if (!this.ac || dist > 12000) return;
    const ac = this.ac, t = ac.currentTime + dist / 343;
    const near = Math.max(0, 1 - dist / 12000);
    const n = this.N(false), lp = this.filt('lowpass', 300 + 3000 * near * near);
    const g = ac.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.7 * near * near + 0.05, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.001, t + 1.2 + (1 - near) * 1.5);
    n.connect(lp).connect(g).connect(this.master); n.start(t); n.stop(t + 3);
    const k = this.osc('sine'); k.frequency.setValueAtTime(70, t); k.frequency.exponentialRampToValueAtTime(30, t + 0.4);
    k.connect(this.env(t, 0.005, 0.02, 0.5, 0.5 * near + 0.05)); k.start(t); k.stop(t + 0.6);
  }

  thunder(dist = 0.5) {
    if (!this.ac) return;
    const ac = this.ac, t = ac.currentTime + 0.3 + dist * 3; // light first, sound later
    const n = this.N(false), lp = this.filt('lowpass', 900);
    lp.frequency.setValueAtTime(900 - dist * 500, t); lp.frequency.exponentialRampToValueAtTime(90, t + 5);
    const g = ac.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(1 - dist * 0.5, t + 0.08);
    g.gain.linearRampToValueAtTime(0.5, t + 0.6); g.gain.linearRampToValueAtTime(0.8 - dist * 0.4, t + 1.1); g.gain.exponentialRampToValueAtTime(0.001, t + 5.5);
    n.connect(lp).connect(g).connect(this.master); n.start(t); n.stop(t + 6);
  }

  /**
   * Follow the flight. s: { active, rpm, throttle, airspeed (m/s), onGround, groundSpeed, stalled, crashed,
   * flapsMoving, cockpit, rain (0..1) }
   */
  update(s, dt) {
    if (!this.ac) return;
    const e = this.e, t = this.ac.currentTime, T = (p, v, k = 0.15) => p.setTargetAtTime(v, t, k);
    const on = s.active && !s.crashed;
    const f = (s.rpm / 60) * 2, th = s.throttle, inside = s.cockpit;
    T(e.o1.frequency, f, 0.1); T(e.o2.frequency, f / 2, 0.1); T(e.prop.frequency, f * 1.5, 0.1); T(e.lfo.frequency, f / 4, 0.1);
    T(e.lp.frequency, inside ? 260 + th * 500 : 500 + th * 2200, 0.2);
    const quiet = this.quietUntil && t < this.quietUntil ? 0.15 : 1;
    T(e.out.gain, on ? (0.3 + th * 0.5) * quiet * (inside ? 0.8 : 1) : 0, 0.2);
    const sp = Math.min(1, s.airspeed / 80);
    T(e.wind.gain, s.active ? sp * sp * (inside ? 0.25 : 0.8) : 0, 0.3); T(e.wf.frequency, 300 + sp * 1800, 0.3);
    T(e.hum.gain, on && inside ? 0.06 : 0, 0.3);
    const gs = Math.min(1, s.groundSpeed / 30);
    T(e.roll.gain, s.active && s.onGround && !s.crashed ? 0.15 + gs * 0.6 : 0, 0.1);
    T(e.rollAmG.gain, s.onGround ? 0.2 : 0, 0.2); T(e.rollAm.frequency, 3 + gs * 9, 0.2);
    T(e.horn.gain, on && s.stalled ? 0.18 : 0, 0.03);
    T(e.flap.gain, on && s.flapsMoving ? 0.08 : 0, 0.1);
    T(e.rain.gain, s.rain * (inside ? 0.2 : 0.1), 0.5);
    // raindrops ticking on the canopy
    if (s.rain > 0.05 && Math.random() < dt * 60 * s.rain) {
      const p = this.N(false), b = this.filt('bandpass', 2000 + Math.random() * 4000, 4);
      p.connect(b).connect(this.env(t, 0.001, 0.002, 0.02, (inside ? 0.35 : 0.15) * Math.random()));
      p.start(t, Math.random() * 2); p.stop(t + 0.05);
    }
  }
}
