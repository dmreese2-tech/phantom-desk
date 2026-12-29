'use strict';
// Runs the mixer on its own thread, in real time, one 10 ms block at a time.
const { parentPort, workerData } = require('worker_threads');
const { Mixer } = require('./dsp');
const sources = require('./sources');

const fs48 = workerData.sampleRate || 48000;
const block = Math.round(fs48 / 100);
const mixer = new Mixer({ sampleRate: fs48, block });
mixer.setAll(workerData.values || {});
let tracks = [], names = [], pos = 0, playing = true, loopLen = 0;

function load() {
  const log = (level, text) => parentPort.postMessage({ type: 'log', level, text });
  let got = sources.loadFolder(workerData.tracksDir, fs48, workerData.maxTrackSeconds || 600, log);
  let kind = 'files';
  if (!got.loaded) { got = sources.builtIn(fs48); kind = 'built-in'; }
  tracks = got.tracks; names = got.names;
  loopLen = Math.max(0, ...tracks.map((t) => (t ? t.length : 0)));
  pos = 0;
  parentPort.postMessage({ type: 'tracks', kind, names, seconds: loopLen / fs48 });
}

// Every track loops on the length of the longest, as a multitrack would.
const readTrack = (t, out, n) => {
  const src = tracks[t];
  if (!src || !playing) return false;
  const L = src.length;
  for (let i = 0; i < n; i++) {
    const k = (pos + i) % loopLen;
    out[i] = k < L ? src[k] / 32768 : 0;
  }
  return true;
};

parentPort.on('message', (m) => {
  if (m.type === 'set') mixer.setRaw(m.path, m.value);
  else if (m.type === 'all') mixer.setAll(m.values);
  else if (m.type === 'monitor') mixer.monitor = m.mode;
  else if (m.type === 'transport') { playing = m.playing; if (m.restart) pos = 0; }
  else if (m.type === 'reload') load();
});

load();
let next = process.hrtime.bigint();
const blockNs = BigInt(Math.round(block * 1e9 / fs48));
let levelTick = 0, overruns = 0;
const peak = { chIn: new Float32Array(32), chOut: new Float32Array(32), chGate: new Float32Array(32).fill(1), chDyn: new Float32Array(32).fill(1), bus: new Float32Array(16), main: new Float32Array(2), mono: new Float32Array(1) };

function tick() {
  const now = process.hrtime.bigint();
  // Stay up to 4 blocks ahead; if we fell far behind, skip ahead rather than rush.
  if (now - next > blockNs * 20n) { next = now; overruns++; }
  while (next <= now + blockNs * 3n) {
    const out = mixer.process(readTrack);
    if (playing && loopLen) pos = (pos + block) % loopLen;
    const pcm = new Int16Array(out.length);
    for (let i = 0; i < out.length; i++) pcm[i] = out[i] * 32767;
    parentPort.postMessage({ type: 'pcm', pcm }, [pcm.buffer]);
    const lv = mixer.levels;
    for (const k of Object.keys(peak)) {
      const a = peak[k], b = lv[k];
      const gr = k === 'chGate' || k === 'chDyn';
      for (let i = 0; i < a.length; i++) a[i] = gr ? Math.min(a[i], b[i]) : Math.max(a[i], b[i]);
    }
    next += blockNs;
    if (++levelTick >= 5) { // 50 ms
      levelTick = 0;
      parentPort.postMessage({ type: 'levels', levels: Object.fromEntries(Object.entries(peak).map(([k, v]) => [k, Array.from(v)])), overruns });
      for (const k of Object.keys(peak)) peak[k].fill(k === 'chGate' || k === 'chDyn' ? 1 : 0);
    }
  }
  setTimeout(tick, 4);
}
tick();
