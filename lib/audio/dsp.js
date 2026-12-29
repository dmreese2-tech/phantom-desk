'use strict';
// Phantom Desk's audio engine: a 32-channel X32-style mixer in plain
// JavaScript. It reads the same raw values the desk stores (0..1 floats and
// enum ints) and turns them into sound. The processing is a fair
// approximation, not Behringer's own: EQ shapes, the fader law and the
// dynamics follow the published ranges, tuned by ear, not measured.
const U = require('../x32-units');

const NCH = 32, NBUS = 16, NDCA = 8;
const pad2 = (n) => String(n).padStart(2, '0');
const TAPS = { INLC: 0, PREEQ: 1, POSTEQ: 2, PRE: 3, POST: 4, GRP: 5 };

// ---------- filters ----------
class Biquad {
  constructor() { this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0; this.z1 = 0; this.z2 = 0; this.on = false; }
  set(c) { this.b0 = c[0]; this.b1 = c[1]; this.b2 = c[2]; this.a1 = c[3]; this.a2 = c[4]; this.on = true; }
  off() { this.on = false; }
  run(x, n) {
    if (!this.on) return;
    let z1 = this.z1, z2 = this.z2;
    const b0 = this.b0, b1 = this.b1, b2 = this.b2, a1 = this.a1, a2 = this.a2;
    for (let i = 0; i < n; i++) {
      const v = x[i];
      const y = b0 * v + z1;
      z1 = b1 * v - a1 * y + z2;
      z2 = b2 * v - a2 * y;
      x[i] = y;
    }
    // Flush denormals.
    this.z1 = Math.abs(z1) < 1e-20 ? 0 : z1;
    this.z2 = Math.abs(z2) < 1e-20 ? 0 : z2;
  }
}

// RBJ audio EQ cookbook coefficients, normalised so a0 = 1.
function coefs(type, fs, f, q, gainDb) {
  const w = 2 * Math.PI * Math.min(f, fs * 0.45) / fs;
  const cw = Math.cos(w), sw = Math.sin(w);
  const A = Math.pow(10, gainDb / 40);
  const alpha = sw / (2 * Math.max(q, 0.05));
  let b0, b1, b2, a0, a1, a2;
  switch (type) {
    case 'hp': b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
    case 'lp': b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
    case 'hp1': { // first order, as a biquad
      const k = Math.tan(w / 2); const n = 1 / (1 + k);
      return [n, -n, 0, (k - 1) * n, 0];
    }
    case 'peak': b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A; break;
    case 'lshelf': {
      const s = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) - (A - 1) * cw + s); b1 = 2 * A * ((A - 1) - (A + 1) * cw); b2 = A * ((A + 1) - (A - 1) * cw - s);
      a0 = (A + 1) + (A - 1) * cw + s; a1 = -2 * ((A - 1) + (A + 1) * cw); a2 = (A + 1) + (A - 1) * cw - s; break;
    }
    case 'hshelf': {
      const s = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) + (A - 1) * cw + s); b1 = -2 * A * ((A - 1) + (A + 1) * cw); b2 = A * ((A + 1) + (A - 1) * cw - s);
      a0 = (A + 1) - (A - 1) * cw + s; a1 = 2 * ((A - 1) - (A + 1) * cw); a2 = (A + 1) - (A - 1) * cw - s; break;
    }
    default: return [1, 0, 0, 0, 0];
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

const msCoef = (ms, fs) => (ms <= 0 ? 0 : Math.exp(-1 / (ms * 0.001 * fs)));

// ---------- dynamics ----------
// Gate and expanders, as on the X32 gate section.
class Gate {
  constructor() { this.env = 0; this.gain = 1; this.hold = 0; this.minGain = 1; }
  run(x, n, p) {
    const thr = p.thr, floor = p.floor, ratio = p.ratio, duck = p.duck;
    let env = this.env, g = this.gain, hold = this.hold, minG = 1;
    for (let i = 0; i < n; i++) {
      const a = Math.abs(x[i]);
      env = a > env ? a : env * p.envRel;
      let target;
      if (duck) target = env > thr ? floor : 1;
      else if (env >= thr) { target = 1; hold = p.holdN; }
      else if (hold > 0) { hold--; target = 1; }
      else if (ratio > 0) { // expander: (env/thr)^(ratio-1), no lower than the range
        const r = env / thr;
        target = r <= 0 ? floor : Math.max(floor, Math.pow(r, ratio - 1));
      } else target = floor;
      g = target > g ? target + (g - target) * p.att : target + (g - target) * p.rel;
      x[i] *= g;
      if (g < minG) minG = g;
    }
    this.env = env < 1e-12 ? 0 : env; this.gain = g; this.hold = hold; this.minGain = minG;
  }
}

// Compressor or expander (the X32 dyn section), worked in dB every 16 samples.
class Dyn {
  constructor() { this.env = 0; this.grDb = 0; this.minGain = 1; }
  run(x, n, p) {
    let env = this.env, gr = this.grDb, minG = 1;
    const SUB = 16;
    for (let s = 0; s < n; s += SUB) {
      const end = Math.min(n, s + SUB);
      let peak = 0, sq = 0;
      for (let i = s; i < end; i++) { const a = Math.abs(x[i]); if (a > peak) peak = a; sq += x[i] * x[i]; }
      const level = p.rms ? Math.sqrt(sq / (end - s)) * 1.414 : peak;
      env = level > env ? level + (env - level) * p.envAtt : level + (env - level) * p.envRel;
      const lvlDb = env > 1e-9 ? 20 * Math.log10(env) : -180;
      let want = 0; // gain change in dB (negative is reduction)
      const over = lvlDb - p.thr, k = p.knee;
      if (p.expand) {
        if (over < 0) want = Math.max(-60, over * (p.ratio - 1));
      } else if (k > 0 && Math.abs(over) <= k / 2) {
        const t = over + k / 2; want = -(1 - 1 / p.ratio) * t * t / (2 * k);
      } else if (over > k / 2) want = -(1 - 1 / p.ratio) * over;
      gr = want < gr ? want + (gr - want) * p.att16 : want + (gr - want) * p.rel16;
      const g = Math.pow(10, (gr + p.makeup) / 20);
      const wet = p.mix, dry = 1 - wet;
      for (let i = s; i < end; i++) x[i] = x[i] * (dry + wet * g);
      const lin = Math.pow(10, gr / 20);
      if (lin < minG) minG = lin;
    }
    this.env = env; this.grDb = gr; this.minGain = minG;
  }
}

// ---------- strips ----------
class Strip {
  constructor(n) {
    this.n = n;
    this.hp = [new Biquad(), new Biquad()];
    this.eq = [new Biquad(), new Biquad(), new Biquad(), new Biquad()];
    this.gate = new Gate();
    this.dyn = new Dyn();
    this.p = null;
  }
}

class Mixer {
  constructor(opts) {
    this.fs = opts.sampleRate || 48000;
    this.block = opts.block || 480;
    this.raw = {};
    this.dirty = true;
    this.ch = Array.from({ length: NCH }, (_, i) => new Strip(i + 1));
    this.work = new Float32Array(this.block);
    this.bus = Array.from({ length: NBUS }, () => new Float32Array(this.block));
    this.L = new Float32Array(this.block); this.R = new Float32Array(this.block); this.M = new Float32Array(this.block);
    this.soloL = new Float32Array(this.block); this.soloR = new Float32Array(this.block);
    this.out = new Float32Array(this.block * 2);
    this.monitor = 'auto'; // auto (solo when any solo is on, else main), main, mono, bus:N
    this.tracksOn = opts.tracksOn || 'all';
    this.levels = { chIn: new Float32Array(NCH), chGate: new Float32Array(NCH), chDyn: new Float32Array(NCH), chOut: new Float32Array(NCH),
      bus: new Float32Array(NBUS), main: new Float32Array(2), mono: new Float32Array(1) };
  }

  setRaw(path, value) { this.raw[path] = value; this.dirty = true; }
  setAll(values) { this.raw = Object.assign({}, values); this.dirty = true; }
  v(path, d) { const x = this.raw[path]; return x == null ? d : x; }

  // Turn raw desk values into ready-to-use numbers. Runs only after a change.
  prepare() {
    const fs = this.fs;
    const v = this.v.bind(this);
    const muteGroups = [1, 2, 3, 4, 5, 6].map((g) => !!v('/config/mute/' + g, 0));
    const dca = [];
    for (let d = 1; d <= NDCA; d++) dca.push({ on: !!v('/dca/' + d + '/on', 1), gain: U.faderGain(v('/dca/' + d + '/fader', 0.75)) / U.faderGain(0.75) });
    const routing = ['1-8', '9-16', '17-24', '25-32'].map((b, k) => U.inBlockSource(v('/config/routing/IN/' + b, k)));
    const busLinked = [];
    for (let b = 1; b <= NBUS; b += 2) { const l = !!v('/config/buslink/' + b + '-' + (b + 1), 0); busLinked[b - 1] = l; busLinked[b] = l; }
    let anySolo = false;
    const solo = [];
    for (let c = 0; c < NCH; c++) { solo[c] = !!v('/-stat/solosw/' + pad2(c + 1), 0); if (solo[c]) anySolo = true; }
    this.anySolo = anySolo;

    for (let c = 0; c < NCH; c++) {
      const st = this.ch[c];
      const b = '/ch/' + pad2(c + 1);
      const p = {};
      // source: 1-32 are the routed inputs; other sources stay silent for now
      const srcSel = v(b + '/config/source', c + 1);
      p.track = -1; p.inGain = 0;
      if (srcSel >= 1 && srcSel <= 32) {
        const blk = routing[Math.floor((srcSel - 1) / 8)];
        if (blk) {
          const num = blk.first + ((srcSel - 1) % 8);
          const portOk = this.tracksOn === 'all' || this.tracksOn === blk.port;
          if (portOk) p.track = num - 1;
          const ha = U.headampIndex(blk.port, num);
          const haDb = ha >= 0 ? U.headampDb(v('/headamp/' + String(ha).padStart(3, '0') + '/gain', 1 / 6)) : 0;
          p.inGain = U.dbToGain(haDb + U.trimDb(v(b + '/preamp/trim', 0.5))) * (v(b + '/preamp/invert', 0) ? -1 : 1);
        }
      }
      // low cut
      p.hp = !!v(b + '/preamp/hpon', 0);
      if (p.hp) {
        const f = U.hpfHz(v(b + '/preamp/hpf', 0)), slope = U.HP_SLOPES[v(b + '/preamp/hpslope', 0)] || 12;
        if (slope === 12) { st.hp[0].set(coefs('hp', fs, f, 0.7071)); st.hp[1].off(); }
        else if (slope === 18) { st.hp[0].set(coefs('hp1', fs, f)); st.hp[1].set(coefs('hp', fs, f, 1.0)); }
        else { st.hp[0].set(coefs('hp', fs, f, 0.5412)); st.hp[1].set(coefs('hp', fs, f, 1.3066)); }
      }
      // gate
      p.gate = !!v(b + '/gate/on', 0);
      if (p.gate) {
        const mode = U.GATE_MODES[v(b + '/gate/mode', 3)] || 'GATE';
        const rangeDb = U.gateRangeDb(v(b + '/gate/range', 0.5));
        p.gp = {
          thr: U.dbToGain(U.gateThrDb(v(b + '/gate/thr', 0.5))), floor: U.dbToGain(-rangeDb),
          ratio: mode === 'EXP2' ? 2 : mode === 'EXP3' ? 3 : mode === 'EXP4' ? 4 : 0, duck: mode === 'DUCK',
          att: msCoef(Math.max(0.05, U.attackMs(v(b + '/gate/attack', 0))), fs), rel: msCoef(U.releaseMs(v(b + '/gate/release', 0.5)), fs),
          holdN: Math.round(U.holdMs(v(b + '/gate/hold', 0.5)) * fs / 1000), envRel: msCoef(5, fs)
        };
      }
      // compressor
      p.dyn = !!v(b + '/dyn/on', 0);
      p.dynPre = v(b + '/dyn/pos', 1) === 0;
      if (p.dyn) {
        const sub = 16;
        p.dp = {
          expand: v(b + '/dyn/mode', 0) === 1, rms: v(b + '/dyn/det', 0) === 1,
          thr: U.dynThrDb(v(b + '/dyn/thr', 1)), ratio: U.RATIOS[v(b + '/dyn/ratio', 5)] || 3, knee: U.kneeDb(v(b + '/dyn/knee', 0)) * 6,
          makeup: U.makeupDb(v(b + '/dyn/mgain', 0)), mix: v(b + '/dyn/mix', 1),
          att16: msCoef(Math.max(0.05, U.attackMs(v(b + '/dyn/attack', 0.1))) / sub, fs), rel16: msCoef(U.releaseMs(v(b + '/dyn/release', 0.5)) / sub, fs),
          envAtt: msCoef(0.5 / sub, fs), envRel: msCoef(40 / sub, fs)
        };
      }
      // EQ
      p.eq = !!v(b + '/eq/on', 0);
      if (p.eq) {
        for (let k = 1; k <= 4; k++) {
          const e = b + '/eq/' + k;
          const type = U.EQ_TYPES[v(e + '/type', 2)] || 'PEQ';
          const f = U.eqHz(v(e + '/f', 0.5)), g = U.eqDb(v(e + '/g', 0.5)), q = U.eqQ(v(e + '/q', 0.5));
          const bq = st.eq[k - 1];
          if (type === 'LCut') bq.set(coefs('hp', fs, f, q));
          else if (type === 'HCut') bq.set(coefs('lp', fs, f, q));
          else if (Math.abs(g) < 0.05) bq.off();
          else if (type === 'LShv') bq.set(coefs('lshelf', fs, f, Math.max(0.3, q / 2), g));
          else if (type === 'HShv') bq.set(coefs('hshelf', fs, f, Math.max(0.3, q / 2), g));
          else if (type === 'VEQ') bq.set(coefs('peak', fs, f, q * (1 + Math.abs(g) / 15), g)); // narrower as it boosts
          else bq.set(coefs('peak', fs, f, q, g));
        }
      }
      // fader, DCAs, mutes
      const dcaMask = v(b + '/grp/dca', 0), muteMask = v(b + '/grp/mute', 0);
      let gain = U.faderGain(v(b + '/mix/fader', 0)), muted = !v(b + '/mix/on', 1);
      for (let d = 0; d < NDCA; d++) if (dcaMask & (1 << d)) { gain *= dca[d].gain; if (!dca[d].on) muted = true; }
      for (let g = 0; g < 6; g++) if ((muteMask & (1 << g)) && muteGroups[g]) muted = true;
      p.muted = muted;
      p.fader = muted ? 0 : gain;
      const pan = U.pan(v(b + '/mix/pan', 0.5));
      p.toLR = !!v(b + '/mix/st', 1);
      p.panL = Math.cos((pan + 1) * Math.PI / 4); p.panR = Math.sin((pan + 1) * Math.PI / 4);
      p.toM = v(b + '/mix/mono', 0) ? U.faderGain(v(b + '/mix/mlevel', 0)) : 0;
      p.solo = solo[c];
      // bus sends
      p.sends = [];
      for (let k = 1; k <= NBUS; k++) {
        const s = b + '/mix/' + pad2(k);
        if (!v(s + '/on', 0)) continue;
        const odd = k % 2 === 1 ? k : k - 1;
        const tap = v(b + '/mix/' + pad2(odd) + '/type', 4);
        let level = U.faderGain(v(s + '/level', 0));
        if (busLinked[k - 1]) { // a linked pair takes the odd send's level and pan
          if (k !== odd) continue;
          if (!v(s + '/on', 0)) continue;
          level = U.faderGain(v(s + '/level', 0));
          const sp = U.pan(v(s + '/pan', 0.5));
          if (level > 0) {
            p.sends.push({ bus: odd - 1, tap, g: level * Math.cos((sp + 1) * Math.PI / 4) });
            p.sends.push({ bus: odd, tap, g: level * Math.sin((sp + 1) * Math.PI / 4) });
          }
          continue;
        }
        if (level > 0) p.sends.push({ bus: k - 1, tap, g: level });
      }
      p.byTap = [[], [], [], [], [], []];
      for (const s of p.sends) p.byTap[Math.min(5, Math.max(0, s.tap))].push(s);
      st.p = p;
    }

    // buses
    this.busP = [];
    for (let k = 1; k <= NBUS; k++) {
      const b = '/bus/' + pad2(k);
      let gain = U.faderGain(v(b + '/mix/fader', 0)), muted = !v(b + '/mix/on', 1);
      const dm = v(b + '/grp/dca', 0), mm = v(b + '/grp/mute', 0);
      for (let d = 0; d < NDCA; d++) if (dm & (1 << d)) { gain *= dca[d].gain; if (!dca[d].on) muted = true; }
      for (let g = 0; g < 6; g++) if ((mm & (1 << g)) && muteGroups[g]) muted = true;
      const pan = U.pan(v(b + '/mix/pan', 0.5));
      this.busP.push({ g: muted ? 0 : gain, toLR: !!v(b + '/mix/st', 0), panL: Math.cos((pan + 1) * Math.PI / 4), panR: Math.sin((pan + 1) * Math.PI / 4),
        toM: v(b + '/mix/mono', 0) ? U.faderGain(v(b + '/mix/mlevel', 0)) : 0 });
    }
    this.mainG = v('/main/st/mix/on', 1) ? U.faderGain(v('/main/st/mix/fader', 0.75)) : 0;
    this.monoG = v('/main/m/mix/on', 1) ? U.faderGain(v('/main/m/mix/fader', 0)) : 0;
    this.dirty = false;
  }

  // Mix one block. tracks(t, out, n) fills out with track t's next n samples.
  process(readTrack) {
    if (this.dirty) this.prepare();
    const n = this.block, x = this.work, L = this.L, R = this.R, M = this.M, sL = this.soloL, sR = this.soloR;
    L.fill(0); R.fill(0); M.fill(0); sL.fill(0); sR.fill(0);
    for (const b of this.bus) b.fill(0);
    const lv = this.levels;

    for (let c = 0; c < NCH; c++) {
      const st = this.ch[c], p = st.p;
      if (p.track < 0 || p.inGain === 0) { lv.chIn[c] = 0; lv.chOut[c] = 0; lv.chGate[c] = 1; lv.chDyn[c] = 1; continue; }
      const silent = !readTrack(p.track, x, n);
      if (silent && !p.gate && !p.dyn) {
        // nothing to hear and no envelope to keep moving
        lv.chIn[c] = 0; lv.chOut[c] = 0; continue;
      }
      const ig = p.inGain;
      for (let i = 0; i < n; i++) x[i] *= ig;
      if (p.hp) { st.hp[0].run(x, n); st.hp[1].run(x, n); }
      lv.chIn[c] = peak(x, n);
      sendTap(p.byTap[TAPS.INLC], x, n, this.bus, p.muted);
      if (p.gate) { st.gate.run(x, n, p.gp); lv.chGate[c] = st.gate.minGain; } else lv.chGate[c] = 1;
      if (p.dyn && p.dynPre) st.dyn.run(x, n, p.dp);
      sendTap(p.byTap[TAPS.PREEQ], x, n, this.bus, p.muted);
      if (p.eq) for (let k = 0; k < 4; k++) st.eq[k].run(x, n);
      sendTap(p.byTap[TAPS.POSTEQ], x, n, this.bus, p.muted);
      if (p.dyn && !p.dynPre) st.dyn.run(x, n, p.dp);
      lv.chDyn[c] = p.dyn ? st.dyn.minGain : 1;
      sendTap(p.byTap[TAPS.PRE], x, n, this.bus, p.muted);
      if (p.solo) for (let i = 0; i < n; i++) { sL[i] += x[i] * 0.7071; sR[i] += x[i] * 0.7071; }
      const fg = p.fader;
      if (fg === 0) { lv.chOut[c] = 0; continue; }
      for (let i = 0; i < n; i++) x[i] *= fg;
      lv.chOut[c] = peak(x, n);
      sendTap(p.byTap[TAPS.POST], x, n, this.bus, false);
      sendTap(p.byTap[TAPS.GRP], x, n, this.bus, false);
      if (p.toLR) { const gl = p.panL, gr = p.panR; for (let i = 0; i < n; i++) { L[i] += x[i] * gl; R[i] += x[i] * gr; } }
      if (p.toM > 0) { const gm = p.toM; for (let i = 0; i < n; i++) M[i] += x[i] * gm; }
    }

    for (let k = 0; k < NBUS; k++) {
      const bp = this.busP[k], b = this.bus[k];
      if (bp.g === 0) { lv.bus[k] = 0; continue; }
      for (let i = 0; i < n; i++) b[i] *= bp.g;
      lv.bus[k] = peak(b, n);
      if (bp.toLR) for (let i = 0; i < n; i++) { L[i] += b[i] * bp.panL; R[i] += b[i] * bp.panR; }
      if (bp.toM > 0) for (let i = 0; i < n; i++) M[i] += b[i] * bp.toM;
    }
    const mg = this.mainG, mm = this.monoG;
    for (let i = 0; i < n; i++) { L[i] *= mg; R[i] *= mg; M[i] *= mm; }
    lv.main[0] = peak(L, n); lv.main[1] = peak(R, n); lv.mono[0] = peak(M, n);

    // What the monitor (headphones) hears.
    let a = L, bb = R;
    const mon = this.monitor;
    if ((mon === 'auto' && this.anySolo) || mon === 'solo') { a = sL; bb = sR; }
    else if (mon === 'mono') { a = M; bb = M; }
    else if (mon.startsWith('bus:')) {
      const k = Math.max(1, Math.min(NBUS, Number(mon.slice(4)))) - 1;
      a = this.bus[k]; bb = this.bus[(k % 2 === 0 && k + 1 < NBUS && this.raw['/config/buslink/' + (k + 1) + '-' + (k + 2)]) ? k + 1 : k];
    }
    const out = this.out;
    for (let i = 0; i < n; i++) { out[2 * i] = clip(a[i]); out[2 * i + 1] = clip(bb[i]); }
    return out;
  }
}

function sendTap(list, x, n, bus, muted) {
  if (!list.length || muted) return;
  for (const s of list) { const b = bus[s.bus], g = s.g; for (let i = 0; i < n; i++) b[i] += x[i] * g; }
}
function peak(x, n) { let m = 0; for (let i = 0; i < n; i++) { const a = x[i] < 0 ? -x[i] : x[i]; if (a > m) m = a; } return m; }
function clip(v) { return v > 1 ? 1 : v < -1 ? -1 : v; }

module.exports = { Mixer, Biquad, coefs, NCH, NBUS };
