'use strict';
// The network face of Phantom Desk. It listens where a real X32 would
// (UDP 10023 on the server's LAN addresses) and passes traffic to the
// emulator on 127.0.0.1, giving every client its own socket so replies and
// /xremote updates reach the right one. A hook can answer or change a
// message before it reaches the emulator.
const dgram = require('dgram');
const { EventEmitter } = require('events');
const osc = require('./osc');

const IDLE_MS = 5 * 60 * 1000;

class Proxy extends EventEmitter {
  constructor(opts) {
    super();
    this.listen = opts.listen; // [ip]
    this.port = opts.port || 10023;
    this.upHost = opts.emulatorHost || '127.0.0.1';
    this.upPort = opts.emulatorPort || 10023;
    this.hook = opts.hook || null; // async (msg, client) => 'pass' | 'handled' | msg
    this.rewriteReply = opts.rewriteReply || null; // (msg, client) => msg | null
    this.sockets = [];
    this.clients = new Map(); // "ip:port@listen" -> client
    this.queue = Promise.resolve();
  }

  async start() {
    for (const ip of this.listen) {
      const sock = dgram.createSocket('udp4');
      sock.on('message', (buf, rinfo) => this._fromClient(sock, ip, buf, rinfo));
      sock.on('error', (e) => this.emit('error', e));
      await new Promise((resolve, reject) => {
        sock.once('error', reject);
        sock.bind(this.port, ip, () => { sock.removeListener('error', reject); resolve(); });
      });
      this.sockets.push(sock);
    }
    this._sweep = setInterval(() => this._dropIdle(), 30000);
    this._sweep.unref();
  }

  stop() {
    clearInterval(this._sweep);
    for (const s of this.sockets) { try { s.close(); } catch (e) { /* closed */ } }
    for (const c of this.clients.values()) { try { c.up.close(); } catch (e) { /* closed */ } }
    this.clients.clear();
  }

  clientList() {
    return Array.from(this.clients.values()).map((c) => ({
      address: c.address, port: c.port, via: c.listenIp, lastSeen: c.lastSeen, messages: c.count
    }));
  }

  _client(sock, listenIp, rinfo) {
    const key = rinfo.address + ':' + rinfo.port + '@' + listenIp;
    let c = this.clients.get(key);
    if (c) return c;
    const up = dgram.createSocket('udp4');
    c = { key, address: rinfo.address, port: rinfo.port, listenIp, sock, up, lastSeen: Date.now(), count: 0, ready: null };
    up.on('message', (buf) => this._fromEmulator(c, buf));
    up.on('error', () => { /* dropped with the client */ });
    c.ready = new Promise((resolve) => up.bind(0, '127.0.0.1', resolve));
    this.clients.set(key, c);
    this.emit('client', c);
    return c;
  }

  _dropIdle() {
    const now = Date.now();
    for (const [key, c] of this.clients) {
      if (now - c.lastSeen > IDLE_MS) { try { c.up.close(); } catch (e) { /* closed */ } this.clients.delete(key); }
    }
  }

  // Messages are handled one at a time, in arrival order, so a slow scene
  // save never lets a later message overtake it.
  _fromClient(sock, listenIp, buf, rinfo) {
    const c = this._client(sock, listenIp, rinfo);
    c.lastSeen = Date.now();
    c.count++;
    this.queue = this.queue.then(() => this._handle(c, buf)).catch((e) => this.emit('error', e));
  }

  async _handle(c, buf) {
    await c.ready;
    let msgs;
    try { msgs = osc.decode(buf); } catch (e) { this.emit('bad', c, e); return; }
    // A bundle is passed through whole unless the hook wants a part of it.
    if (!this.hook) return this.toEmulator(c, buf);
    for (const m of msgs) {
      const r = await this.hook(m, c);
      if (r === 'handled') continue;
      if (r && r !== 'pass') this.toEmulator(c, osc.encode(r));
      else this.toEmulator(c, msgs.length === 1 ? buf : osc.encode(m));
    }
  }

  toEmulator(c, buf) {
    c.up.send(buf, 0, buf.length, this.upPort, this.upHost);
  }

  toClient(c, msg) {
    const buf = Buffer.isBuffer(msg) ? msg : osc.encode(msg);
    c.sock.send(buf, 0, buf.length, c.port, c.address);
  }

  _fromEmulator(c, buf) {
    if (this.rewriteReply) {
      let msgs;
      try { msgs = osc.decode(buf); } catch (e) { return this.toClient(c, buf); }
      for (const m of msgs) {
        const r = this.rewriteReply(m, c);
        if (r === null) continue;
        this.toClient(c, r === m ? (msgs.length === 1 ? buf : osc.encode(m)) : r);
      }
      return;
    }
    this.toClient(c, buf);
  }
}

module.exports = Proxy;
