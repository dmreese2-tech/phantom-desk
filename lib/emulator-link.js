'use strict';
// Phantom Desk's own connection to the X32 emulator on 127.0.0.1:10023.
// It reads values, reads and writes /node lines, and stays subscribed with
// /xremote so it hears every change any client makes.
const dgram = require('dgram');
const { EventEmitter } = require('events');
const osc = require('./osc');

class EmulatorLink extends EventEmitter {
  constructor(opts) {
    super();
    this.host = opts.host || '127.0.0.1';
    this.port = opts.port || 10023;
    this.timeoutMs = opts.timeoutMs || 400;
    // The emulator keeps at most 4 /xremote listeners and never frees one,
    // so the link that listens binds a fixed local port (the same slot after
    // every restart) and clients' /xremote is answered by Phantom Desk itself.
    this.remote = opts.remote !== false;
    this.localPort = opts.localPort || 0;
    this.pending = new Map(); // path -> [resolve]
    this.nodePending = []; // [{ prefix, resolve }]
    this.lastHeard = 0;
    this.sock = dgram.createSocket('udp4');
    this.sock.on('message', (buf) => this._onMessage(buf));
    this.sock.on('error', (e) => this.emit('error', e));
  }

  open() {
    return new Promise((resolve, reject) => {
      this.sock.once('error', reject);
      this.sock.bind(this.localPort, '127.0.0.1', () => {
        this.sock.removeListener('error', reject);
        if (this.remote) {
          this._remote = setInterval(() => this.send({ path: '/xremote' }), 8000);
          this._remote.unref();
          this.send({ path: '/xremote' });
        }
        resolve();
      });
    });
  }

  close() {
    clearInterval(this._remote);
    try { this.sock.close(); } catch (e) { /* closed */ }
  }

  _onMessage(buf) {
    let msgs;
    try { msgs = osc.decode(buf); } catch (e) { return; }
    this.lastHeard = Date.now();
    for (const m of msgs) {
      if (m.path === 'node') {
        const line = m.args[0] ? String(m.args[0].value) : '';
        const i = this.nodePending.findIndex((p) => line.startsWith(p.prefix));
        if (i >= 0) { const p = this.nodePending.splice(i, 1)[0]; p.resolve(line.replace(/\n$/, '')); }
        continue;
      }
      const waiting = this.pending.get(m.path);
      if (waiting && waiting.length) { waiting.shift()(m.args); continue; }
      // Anything else is an /xremote update.
      this.emit('update', m);
    }
  }

  send(msg) {
    const buf = osc.encode(msg);
    this.sock.send(buf, 0, buf.length, this.port, this.host);
  }

  // Ask for one value. Resolves to the reply's args, or null on timeout.
  query(path) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      if (!this.pending.has(path)) this.pending.set(path, []);
      this.pending.get(path).push(finish);
      setTimeout(() => {
        const list = this.pending.get(path) || [];
        const i = list.indexOf(finish);
        if (i >= 0) list.splice(i, 1);
        finish(null);
      }, this.timeoutMs);
      this.send({ path });
    });
  }

  // Send a command such as /save and wait for the emulator's answer on the
  // same address. Resolves to the reply's args, or null on timeout.
  ask(path, args, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      if (!this.pending.has(path)) this.pending.set(path, []);
      this.pending.get(path).push(finish);
      setTimeout(() => {
        const list = this.pending.get(path) || [];
        const i = list.indexOf(finish);
        if (i >= 0) list.splice(i, 1);
        finish(null);
      }, timeoutMs || 2000);
      this.send({ path, args: args || [] });
    });
  }

  // Read one /node line, such as "/ch/01/mix ON -10.0 ON +0 OFF -oo".
  node(nodePath) {
    const clean = nodePath.replace(/^\//, '');
    return new Promise((resolve) => {
      const entry = { prefix: '/' + clean + ' ', resolve: null };
      let done = false;
      entry.resolve = (v) => { if (!done) { done = true; resolve(v); } };
      this.nodePending.push(entry);
      setTimeout(() => {
        const i = this.nodePending.indexOf(entry);
        if (i >= 0) this.nodePending.splice(i, 1);
        entry.resolve(null);
      }, this.timeoutMs);
      this.send({ path: '/node', args: [osc.S(clean)] });
    });
  }

  // Read many nodes, a few at a time so nothing is dropped.
  async nodes(list, inFlight = 24) {
    const out = new Array(list.length);
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const i = next++;
        let line = await this.node(list[i]);
        if (line == null) line = await this.node(list[i]); // one retry
        out[i] = line;
      }
    };
    await Promise.all(Array.from({ length: inFlight }, worker));
    return out;
  }

  async queries(paths, inFlight = 32) {
    const out = {};
    let next = 0;
    const worker = async () => {
      while (next < paths.length) {
        const p = paths[next++];
        let v = await this.query(p);
        if (v == null) v = await this.query(p);
        out[p] = v;
      }
    };
    await Promise.all(Array.from({ length: inFlight }, worker));
    return out;
  }

  // Write /node lines back, paced so the emulator keeps up.
  async writeLines(lines, opts = {}) {
    const batch = opts.batch || 16;
    const pauseMs = opts.pauseMs == null ? 2 : opts.pauseMs;
    for (let i = 0; i < lines.length; i++) {
      this.send({ path: '/', args: [osc.S(lines[i])] });
      if ((i + 1) % batch === 0) await new Promise((r) => setTimeout(r, pauseMs));
    }
    // Let the emulator finish the last batch.
    await new Promise((r) => setTimeout(r, Math.max(pauseMs, 10)));
  }

  // Is the emulator answering?
  async ping() {
    return !!(await this.query('/info'));
  }
}

module.exports = EmulatorLink;
