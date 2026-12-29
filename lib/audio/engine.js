'use strict';
// The main thread's side of the audio engine: starts the worker, passes it
// desk changes, and hands its sound to listeners (the web page, aplay).
const { Worker } = require('worker_threads');
const { spawn } = require('child_process');
const path = require('path');
const { EventEmitter } = require('events');

class AudioEngine extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts;
    this.levels = null;
    this.tracks = { kind: 'none', names: [], seconds: 0 };
    this.monitor = 'auto';
    this.playing = true;
  }

  start(values) {
    const o = this.opts;
    this.worker = new Worker(path.join(__dirname, 'worker.js'), {
      workerData: { sampleRate: o.sampleRate, tracksDir: o.tracksDir, maxTrackSeconds: o.maxTrackSeconds, values }
    });
    this.worker.on('message', (m) => {
      if (m.type === 'pcm') { this.emit('pcm', m.pcm); if (this.aplay) this._toAplay(m.pcm); }
      else if (m.type === 'levels') { this.levels = m.levels; this.overruns = m.overruns; this.emit('levels', m.levels); }
      else if (m.type === 'tracks') { this.tracks = { kind: m.kind, names: m.names, seconds: m.seconds }; this.emit('tracks', this.tracks); }
      else if (m.type === 'log') this.emit('log', m.level, m.text);
    });
    this.worker.on('error', (e) => this.emit('log', 'warn', 'Audio engine stopped: ' + e.message));
    if (o.output === 'aplay') this._startAplay();
  }

  set(path, value) { if (this.worker) this.worker.postMessage({ type: 'set', path, value }); }
  setMonitor(mode) { this.monitor = mode; this.worker.postMessage({ type: 'monitor', mode }); }
  transport(playing, restart) { this.playing = playing; this.worker.postMessage({ type: 'transport', playing, restart: !!restart }); }
  reload() { this.worker.postMessage({ type: 'reload' }); }

  _startAplay() {
    const dev = this.opts.aplayDevice ? ['-D', this.opts.aplayDevice] : [];
    this.aplay = spawn('aplay', [...dev, '-q', '-t', 'raw', '-f', 'S16_LE', '-c', '2', '-r', String(this.opts.sampleRate), '--buffer-time=100000'], { stdio: ['pipe', 'ignore', 'pipe'] });
    this.aplay.on('error', (e) => { this.emit('log', 'warn', 'Could not start aplay for the sound card: ' + e.message); this.aplay = null; });
    this.aplay.on('exit', (code) => { if (this.aplay) this.emit('log', 'warn', 'aplay stopped (code ' + code + ')'); this.aplay = null; });
    this.aplay.stdin.on('error', () => {});
  }

  _toAplay(pcm) {
    const b = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    if (this.aplay.stdin.writableLength < 96000) this.aplay.stdin.write(b);
  }

  stop() {
    if (this.worker) this.worker.terminate();
    if (this.aplay) { const a = this.aplay; this.aplay = null; a.kill(); }
  }
}

module.exports = AudioEngine;
