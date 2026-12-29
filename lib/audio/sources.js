'use strict';
// What plays into the 32 inputs: a folder of WAV files (one per input), or
// built-in test sounds when there is no folder.
const fs = require('fs');
const path = require('path');

const NTRACKS = 32;

// ---------- WAV files ----------
function readWav(file, fs48, maxSeconds) {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let off = 12, fmt = null, data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4), size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      let format = buf.readUInt16LE(body);
      const channels = buf.readUInt16LE(body + 2), rate = buf.readUInt32LE(body + 4), bits = buf.readUInt16LE(body + 14);
      if (format === 0xfffe && size >= 26) format = buf.readUInt16LE(body + 24); // extensible
      fmt = { format, channels, rate, bits };
    } else if (id === 'data') {
      data = { start: body, size: Math.min(size, buf.length - body) };
    }
    off = body + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('WAV file has no audio');
  const { format, channels, rate, bits } = fmt;
  const bytes = bits / 8, frame = bytes * channels;
  let frames = Math.floor(data.size / frame);
  const maxIn = Math.floor(maxSeconds * rate);
  if (frames > maxIn) frames = maxIn;
  const read = (i) => {
    let p = data.start + i, v = 0;
    if (format === 3 && bits === 32) return buf.readFloatLE(p);
    if (bits === 16) v = buf.readInt16LE(p) / 32768;
    else if (bits === 24) v = buf.readIntLE(p, 3) / 8388608;
    else if (bits === 32) v = buf.readInt32LE(p) / 2147483648;
    else if (bits === 8) v = (buf.readUInt8(p) - 128) / 128;
    else throw new Error(bits + '-bit WAV files are not supported');
    return v;
  };
  // Mix to mono, then resample to the engine rate.
  const mono = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let s = 0;
    for (let c = 0; c < channels; c++) s += read(f * frame + c * bytes);
    mono[f] = s / channels;
  }
  const out = rate === fs48 ? mono : resample(mono, rate, fs48);
  return toInt16(out);
}

function resample(x, from, to) {
  const n = Math.floor(x.length * to / from);
  const out = new Float32Array(n), step = from / to;
  for (let i = 0; i < n; i++) {
    const t = i * step, j = Math.floor(t), fr = t - j;
    const a = x[j] || 0, b = x[j + 1] || a;
    out[i] = a + (b - a) * fr;
  }
  return out;
}

function toInt16(x) {
  const out = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767)));
  return out;
}

// Files are matched to inputs by a leading number ("01 Kick.wav" goes to
// input 1); files with no number fill the remaining inputs in name order.
function loadFolder(dir, fs48, maxSeconds, log) {
  const tracks = new Array(NTRACKS).fill(null), names = new Array(NTRACKS).fill('');
  if (!dir || !fs.existsSync(dir)) return { tracks, names, loaded: 0 };
  const files = fs.readdirSync(dir).filter((f) => /\.wav$/i.test(f)).sort();
  const unnumbered = [];
  for (const f of files) {
    const m = /^(\d{1,2})\D/.exec(f);
    const n = m ? Number(m[1]) : 0;
    if (n >= 1 && n <= NTRACKS && !tracks[n - 1]) tracks[n - 1] = f; else unnumbered.push(f);
  }
  for (const f of unnumbered) { const i = tracks.indexOf(null); if (i >= 0) tracks[i] = f; }
  let loaded = 0;
  for (let i = 0; i < NTRACKS; i++) {
    const f = tracks[i];
    if (!f || typeof f !== 'string') { tracks[i] = null; continue; }
    try {
      tracks[i] = readWav(path.join(dir, f), fs48, maxSeconds);
      names[i] = f.replace(/\.wav$/i, '');
      loaded++;
    } catch (e) {
      log && log('warn', 'Could not read ' + f + ': ' + e.message);
      tracks[i] = null;
    }
  }
  return { tracks, names, loaded };
}

// ---------- built-in test sounds ----------
// A two-bar groove at 120 BPM (4 seconds) for inputs 1-8, and steady tones
// on the rest, so every strip has something to meter and hear.
function builtIn(fs48) {
  const len = fs48 * 4, beat = fs48 / 2;
  const tracks = [], names = [];
  let seed = 12345;
  const noise = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x3fffffff - 1; };
  const make = (name, fn) => { const x = new Float32Array(len); fn(x); tracks.push(toInt16(x)); names.push(name); };
  const hit = (x, at, dur, fn) => { for (let i = 0; i < dur && at + i < len; i++) x[at + i] += fn(i / fs48, i); };

  make('Kick', (x) => { for (let b = 0; b < 8; b++) hit(x, b * beat, fs48 * 0.4, (t) => 0.9 * Math.sin(2 * Math.PI * (45 * t + 60 * (1 - Math.exp(-t * 30)) / 30)) * Math.exp(-t * 9)); });
  make('Snare', (x) => { for (const b of [1, 3, 5, 7]) hit(x, b * beat, fs48 * 0.25, (t) => (0.5 * noise() + 0.35 * Math.sin(2 * Math.PI * 190 * t)) * Math.exp(-t * 18)); });
  make('Hi-hat', (x) => { for (let e = 0; e < 16; e++) hit(x, e * beat / 2, fs48 * 0.06, (t) => 0.3 * noise() * Math.exp(-t * 60)); });
  const bassNotes = [41.2, 41.2, 55, 49];
  make('Bass', (x) => { for (let b = 0; b < 8; b++) { const f = bassNotes[Math.floor(b / 2)]; hit(x, b * beat, beat, (t) => 0.5 * Math.tanh(2 * Math.sin(2 * Math.PI * f * t)) * Math.min(1, t * 200) * Math.exp(-t * 2)); } });
  const chords = [[261.6, 329.6, 392], [220, 261.6, 329.6], [174.6, 220, 261.6], [196, 246.9, 293.7]];
  make('Keys', (x) => { for (let c = 0; c < 4; c++) hit(x, c * 2 * beat, 2 * beat, (t) => chords[c].reduce((s, f) => s + 0.12 * Math.sin(2 * Math.PI * f * t) + 0.04 * Math.sin(4 * Math.PI * f * t), 0) * Math.exp(-t * 1.2)); });
  // A vowel-like voice: a buzzy tone through two formant peaks, sung as a phrase.
  const tune = [220, 246.9, 261.6, 246.9, 220, 196, 220, 0];
  make('Vocal', (x) => {
    let ph = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0;
    const formant = (f, bw) => { const r = Math.exp(-Math.PI * bw / fs48), a1 = -2 * r * Math.cos(2 * Math.PI * f / fs48), a2 = r * r; return { a1, a2, g: 1 - r }; };
    const F1 = formant(700, 110), F2 = formant(1220, 120);
    for (let i = 0; i < len; i++) {
      const note = tune[Math.floor(i / beat) % 8];
      if (!note) { x[i] = 0; continue; }
      const vib = 1 + 0.01 * Math.sin(2 * Math.PI * 5.5 * i / fs48);
      ph += note * vib / fs48; if (ph >= 1) ph -= 1;
      const src = (ph < 0.5 ? 1 : -1) * 0.3 + 0.02 * noise();
      const a = F1.g * src - F1.a1 * y1 - F1.a2 * y2; y2 = y1; y1 = a;
      const b = F2.g * src - F2.a1 * z1 - F2.a2 * z2; z2 = z1; z1 = b;
      const env = Math.min(1, (i % beat) / 800) * Math.min(1, (beat - (i % beat)) / 800);
      x[i] = (a * 0.6 + b * 0.4) * env * 1.5;
    }
  });
  make('Guitar', (x) => { // plucked string (Karplus-Strong) strums
    for (let c = 0; c < 8; c++) {
      for (const f of chords[Math.floor(c / 2)]) {
        const p = Math.round(fs48 / (f / 2)), line = new Float32Array(p).map(() => noise() * 0.25);
        for (let i = 0, k = 0; i < beat && c * beat + i < len; i++, k = (k + 1) % p) {
          x[c * beat + i + Math.round(f / 10)] += line[k] || 0;
          line[k] = 0.996 * 0.5 * (line[k] + line[(k + 1) % p]);
        }
      }
    }
  });
  make('Room mic', (x) => { for (let i = 0; i < len; i++) x[i] = 0.02 * noise(); });
  // 9-32: steady tones from 110 Hz up, a third quieter each, so each strip is easy to pick out.
  for (let i = 9; i <= NTRACKS; i++) {
    const f = Math.round(110 * Math.pow(2, (i - 9) / 4));
    make('Tone ' + f + ' Hz', (x) => { for (let k = 0; k < len; k++) x[k] = 0.25 * Math.sin(2 * Math.PI * f * k / fs48); });
  }
  return { tracks, names, loaded: tracks.length };
}

module.exports = { loadFolder, builtIn, readWav, NTRACKS };
