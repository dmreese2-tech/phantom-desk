'use strict';
// Phantom Desk itself: ties the emulator links, the desk mirror, scenes and
// cues, the audio engine, the meters and the network proxy together.
const { EventEmitter } = require('events');
const EmulatorLink = require('./emulator-link');
const DeskState = require('./desk-state');
const Show = require('./show');
const Proxy = require('./proxy');
const Meters = require('./meters');
const AudioEngine = require('./audio/engine');
const { applyFactory } = require('./factory');
const osc = require('./osc');
const tables = require('../data/x32-tables.json');

const VERSION = require('../package.json').version;

// Addresses a real X32 knows that are commands, not values.
const COMMANDS = new Set(['/xremote', '/xremotenfb', '/xinfo', '/info', '/status', '/node', '/', '/save', '/load', '/delete',
  '/copy', '/add', '/renew', '/meters', '/shutdown', '/subscribe', '/formatsubscribe', '/batchsubscribe', '/unsubscribe',
  '/showdump', '/undo', '/-undo']);
// Addresses from other consoles that clients sometimes send to an X32 by mistake.
const OTHER_DESKS = {
  '/-snap/load': 'the X Air (XR18) scene load address',
  '/-snap/save': 'the X Air (XR18) scene save address',
  '/snap/load': 'a Wing scene address',
  '/lr/mix/fader': 'the X Air main fader address',
  '/lr/mix/on': 'the X Air main mute address'
};
const KNOWN_PREFIXES = (() => {
  const s = new Set();
  for (const p of Object.keys(tables.leaves)) {
    const parts = p.split('/');
    for (let i = 2; i <= parts.length; i++) s.add(parts.slice(0, i).join('/'));
  }
  return s;
})();

class PhantomDesk extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.logLines = [];
    this.warned = new Set();
    this.lastSet = new Map(); // path -> { key, t }
    this.stats = { messages: 0, started: Date.now() };
    this.dirty = false;
    this.lastClientSet = 0;
    this.emulatorOk = false;
  }

  log(level, text) {
    const e = { t: new Date().toISOString(), level, text };
    this.logLines.push(e);
    if (this.logLines.length > 300) this.logLines.shift();
    this.emit('log', e);
    const line = '[' + level + '] ' + text;
    if (level === 'warn') console.warn(line); else console.log(line);
  }

  async start() {
    const c = this.cfg;
    this.control = new EmulatorLink({ host: c.emulatorHost, port: c.emulatorPort, remote: false, localPort: c.linkPorts[1] });
    this.watch = new EmulatorLink({ host: c.emulatorHost, port: c.emulatorPort, remote: true, localPort: c.linkPorts[0] });
    await this.control.open();
    await this.watch.open();
    this.log('info', 'Phantom Desk ' + VERSION + ' starting, looking for the X32 emulator on ' + c.emulatorHost + ':' + c.emulatorPort);
    await this.waitForEmulator();

    this.show = new Show({ link: this.control, dataDir: c.dataDir, log: (l, t) => this.log(l, t) });
    this.show.on('position', () => this.emit('show'));
    this.show.on('changed', () => this.emit('show'));
    this.show.on('recalled', () => this.emit('show'));
    await this.show.restore(applyFactory);

    this.state = new DeskState(this.watch);
    const missing = await this.state.load();
    if (missing) this.log('warn', missing + ' desk values did not answer when Phantom Desk started');

    this.engine = new AudioEngine({ sampleRate: c.sampleRate, tracksDir: c.tracksDir, maxTrackSeconds: c.maxTrackSeconds, output: c.output, aplayDevice: c.aplayDevice });
    this.engine.on('log', (l, t) => this.log(l, t));
    this.engine.on('tracks', (t) => this.log('info', t.kind === 'files' ? 'Playing ' + t.names.filter(Boolean).length + ' WAV tracks from ' + c.tracksDir : 'No WAV tracks found in ' + c.tracksDir + ', playing the built-in test sounds'));
    this.engine.start(this.state.values);
    this.state.on('change', (p, v) => { this.engine.set(p, v); if (p === '/-show/prepos/current' || p === '/-prefs/show_control') this.emit('show'); });

    this.watch.on('update', (m) => this.fanOut(m));

    this.proxy = new Proxy({
      listen: c.listenAddresses, port: c.oscPort, emulatorHost: c.emulatorHost, emulatorPort: c.emulatorPort,
      hook: (m, cl) => this.hook(m, cl), rewriteReply: (m, cl) => this.rewrite(m, cl)
    });
    this.proxy.on('error', (e) => this.log('warn', 'Network: ' + e.message));
    this.proxy.on('client', (cl) => { this.log('client', 'New client ' + cl.address + ':' + cl.port + ' on ' + cl.listenIp); this.emit('clients'); });
    this.meters = new Meters(this.proxy, this.engine);
    if (!c.listenAddresses.length) this.log('warn', 'No network address to listen on. Set "listen" in the config file.');
    await this.proxy.start();
    this.log('info', 'Listening for X32 clients on ' + c.listenAddresses.map((a) => a + ':' + c.oscPort).join(', '));

    this._snap = setInterval(() => this.maybeSnapshot(), Math.max(5, c.snapshotSeconds) * 1000);
    this._health = setInterval(async () => {
      const ok = await this.control.ping();
      if (ok !== this.emulatorOk) { this.emulatorOk = ok; this.log(ok ? 'info' : 'warn', ok ? 'The emulator is answering again' : 'The X32 emulator stopped answering'); this.emit('clients'); }
    }, 5000);
  }

  async waitForEmulator() {
    for (let i = 0; i < 60; i++) {
      if (await this.control.ping()) { this.emulatorOk = true; this.log('info', 'Found the X32 emulator'); return; }
      if (i === 2) this.log('warn', 'Still waiting for the X32 emulator (is the x32emu service running?)');
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('The X32 emulator did not answer on ' + this.cfg.emulatorHost + ':' + this.cfg.emulatorPort);
  }

  // ---------- traffic from clients ----------
  async hook(m, c) {
    this.stats.messages++;
    const p = m.path, a = m.args || [];
    const s0 = a[0] && a[0].type === 's' ? a[0].value : null;
    const n1 = a[1] ? Number(a[1].value) : NaN;
    const reply = (args) => this.proxy.toClient(c, osc.M(p, args));
    const who = c.address;

    switch (p) {
      case '/xremote':
      case '/xremotenfb':
        // Phantom Desk sends this client every change for the next 10 s.
        if (!c.xremoteUntil || c.xremoteUntil < Date.now()) this.log('client', who + ' is following desk changes (/xremote)');
        c.xremoteUntil = Date.now() + 10000;
        return 'handled';
      case '/shutdown':
        this.log('warn', who + ' sent /shutdown. A real X32 would switch off; Phantom Desk ignores it so the server keeps running.');
        return 'handled';
      case '/meters':
        return this.meters.request(m, c) ? 'handled' : 'pass';
      case '/save':
        if ((s0 === 'scene' || s0 === 'snippet') && Number.isInteger(n1)) {
          // Phantom Desk saves the contents, then has the emulator store the
          // name and mends the slot (the emulator marks the wrong field).
          if (s0 === 'snippet') await new Promise((r) => setTimeout(r, 15)); // let filter changes sent just before land
          const r = await this.show.serial(() => s0 === 'scene'
            ? this.show.saveScene(n1, a[2] ? String(a[2].value) : '', a[3] ? String(a[3].value) : '')
            : this.show.saveSnippet(n1, a[2] ? String(a[2].value) : ''));
          const ans = await this.show.serial(() => this.show.markSaved(s0, n1, m, r));
          this.log('client', who + ' saved ' + s0 + ' ' + n1);
          reply(ans || [osc.S(s0), osc.I(1)]);
          return 'handled';
        }
        return 'pass';
      case '/load':
        if (s0 === 'scene' && Number.isInteger(n1)) {
          const ok = await this.show.serial(() => this.show.recallScene(n1, 'from ' + who));
          reply([osc.S('scene'), osc.I(ok ? 1 : 0)]);
          return 'handled';
        }
        if (s0 === 'snippet' && Number.isInteger(n1)) {
          const ok = await this.show.serial(() => this.show.recallSnippet(n1, 'from ' + who));
          reply([osc.S('snippet'), osc.I(ok ? 1 : 0)]);
          return 'handled';
        }
        if (s0 === 'cue' && Number.isInteger(n1)) {
          // Loading a cue fires its scene and snippet, as GO does.
          const ok = await this.show.serial(() => this.show.fireCue(n1, 'load from ' + who));
          reply([osc.S('cue'), osc.I(ok ? 1 : 0)]);
          return 'handled';
        }
        this.log('compat', who + ' sent /load ' + (s0 || '') + (Number.isInteger(n1) ? ' ' + n1 : '') + ', which Phantom Desk does not load yet.');
        return 'pass';
      case '/delete':
        if ((s0 === 'scene' || s0 === 'snippet') && Number.isInteger(n1)) {
          if (s0 === 'scene') this.show.deleteScene(n1); else this.show.deleteSnippet(n1);
          const ans = await this.show.serial(() => this.show.markDeleted(s0, n1, m));
          reply(ans || [osc.S(s0), osc.I(1)]);
          return 'handled';
        }
        return 'pass';
      case '/-action/goscene': {
        const n = a[0] ? Number(a[0].value) : NaN;
        if (Number.isInteger(n)) await this.show.goAt(1, n, 'GO from ' + who);
        return 'handled';
      }
      case '/-action/gosnippet': {
        const n = a[0] ? Number(a[0].value) : NaN;
        if (Number.isInteger(n)) await this.show.goAt(2, n, 'GO from ' + who);
        return 'handled';
      }
      case '/-action/gocue': {
        const n = a[0] ? Number(a[0].value) : NaN;
        if (Number.isInteger(n)) await this.show.goAt(0, n, 'GO from ' + who);
        this.emit('show');
        return 'handled';
      }
      case '/-action/doundo':
      case '/phantom/undo': {
        const r = await this.undo('from ' + who);
        if (p === '/phantom/undo') reply(r ? [osc.I(r.index)] : []);
        return 'handled';
      }
      case '/-action/undopt':
        // The desk sets an undo point before a GO. Phantom Desk keeps its own
        // for every GO, so this only shows up in the log.
        this.log('compat', who + ' set an undo point (/-action/undopt); Phantom Desk keeps one for every GO by itself.');
        return 'handled';
      case '/-action/initall':
        this.log('warn', who + ' reset the whole desk');
        await this.show.serial(() => applyFactory(this.control));
        this.dirty = true;
        return 'handled';
      case '/phantom/go': {
        const r = await this.go('OSC from ' + who);
        reply(r && r.fired ? [osc.S(r.fired.name || String(r.fired.index))] : []);
        return 'handled';
      }
      case '/phantom/next':
      case '/phantom/prev': {
        const r = await this.show.step(p === '/phantom/next' ? 1 : -1);
        reply(r ? [osc.I(r.index), osc.S(r.name || '')] : []);
        return 'handled';
      }
      default:
    }
    if (p === '/-stat/lock' && a[0] && Number(a[0].value) === 2) {
      this.log('warn', who + ' asked the desk to shut down (/-stat/lock 2). Phantom Desk ignores it.');
      return 'handled';
    }
    if (a.length && p !== '/' && p !== '/node') {
      this.lastSet.set(p, { key: c.key, t: Date.now() });
      this.lastClientSet = Date.now();
      this.dirty = true;
    } else if (p === '/' && a.length) { this.lastClientSet = Date.now(); this.dirty = true; }
    this.checkCompat(p, who);
    return 'pass';
  }

  checkCompat(p, who) {
    if (COMMANDS.has(p) || KNOWN_PREFIXES.has(p) || p.startsWith('/-action/') || p.startsWith('/-libs') || p.startsWith('/-usb') || p.startsWith('/-urec') || p.startsWith('/phantom/')) return;
    if (this.warned.has(p)) return;
    this.warned.add(p);
    const other = OTHER_DESKS[p];
    this.log('compat', who + ' sent ' + p + (other ? ', which is ' + other + '.' : ', which is not an X32 address.') + ' A real X32 ignores it.');
  }

  rewrite(m, c) {
    const name = this.cfg.deskName;
    if (m.path === '/xinfo' && m.args.length >= 2) return osc.M('/xinfo', [osc.S(c.listenIp), osc.S(name)].concat(m.args.slice(2)));
    if (m.path === '/status' && m.args.length >= 3) return osc.M('/status', [m.args[0], osc.S(c.listenIp), osc.S(name)].concat(m.args.slice(3)));
    if (m.path === '/info' && m.args.length >= 2) return osc.M('/info', [m.args[0], osc.S(name)].concat(m.args.slice(2)));
    return m;
  }

  // ---------- changes out to clients that follow the desk ----------
  fanOut(m) {
    this.dirty = true;
    if (m.path === '/' || m.path === 'node' || !this.proxy) return;
    const now = Date.now();
    const last = this.lastSet.get(m.path);
    const buf = osc.encode(m);
    for (const c of this.proxy.clients.values()) {
      if (!c.xremoteUntil || c.xremoteUntil < now) continue;
      // The X32 does not echo a change back to the client that made it.
      if (last && last.key === c.key && now - last.t < 1500) continue;
      this.proxy.toClient(c, buf);
    }
  }

  // ---------- show control used by the web page ----------
  async go(why) {
    const r = await this.show.go(why);
    this.emit('show');
    return r;
  }

  async undo(why) {
    const r = await this.show.undo(why);
    this.emit('show');
    return r;
  }

  // The monitor page's Reset button: a new desk, with nothing stored.
  async reset(why) {
    this.log('warn', 'Reset requested from ' + (why || 'the web page'));
    await this.show.serial(() => this.show.reset(applyFactory));
    this.dirty = true;
    await this.maybeSnapshot(true);
    this.emit('show');
  }

  async maybeSnapshot(force) {
    if (!force && (!this.dirty || Date.now() - this.lastClientSet < 2000)) return;
    this.dirty = false;
    const t = Date.now();
    try {
      const lines = await this.show.serial(() => this.show.snapshot());
      if (force) this.log('info', 'Saved the live desk (' + lines + ' lines in ' + (Date.now() - t) + ' ms)');
    } catch (e) { this.dirty = true; this.log('warn', 'Could not save the live desk: ' + e.message); }
  }

  async stop() {
    clearInterval(this._snap); clearInterval(this._health);
    try { await this.maybeSnapshot(true); } catch (e) { /* best effort */ }
    if (this.proxy) this.proxy.stop();
    if (this.meters) this.meters.stop();
    if (this.engine) this.engine.stop();
    this.control.close(); this.watch.close();
  }

  status() {
    const cfg = this.cfg;
    const now = Date.now();
    return {
      version: VERSION, deskName: cfg.deskName, emulator: this.emulatorOk,
      listen: cfg.listenAddresses.map((a) => a + ':' + cfg.oscPort),
      uptime: Math.round((now - this.stats.started) / 1000), messages: this.stats.messages,
      clients: this.proxy ? this.proxy.clientList().map((x) => {
        const c = this.proxy.clients.get(x.address + ':' + x.port + '@' + x.via);
        return Object.assign(x, { following: !!(c && c.xremoteUntil > now) });
      }) : [],
      tracks: this.engine ? this.engine.tracks : null,
      monitor: this.engine ? this.engine.monitor : 'auto', playing: this.engine ? this.engine.playing : false,
      output: cfg.output, overruns: this.engine ? this.engine.overruns || 0 : 0
    };
  }

  strips() {
    const v = (p, d) => this.state.get(p, d);
    const pad2 = (n) => String(n).padStart(2, '0');
    const out = [];
    for (let c = 1; c <= 32; c++) {
      const b = '/ch/' + pad2(c);
      out.push({ n: c, name: v(b + '/config/name', ''), color: v(b + '/config/color', 0), on: !!v(b + '/mix/on', 1), fader: v(b + '/mix/fader', 0), source: v(b + '/config/source', c), solo: !!v('/-stat/solosw/' + pad2(c), 0) });
    }
    const buses = [];
    for (let k = 1; k <= 16; k++) { const b = '/bus/' + pad2(k); buses.push({ n: k, name: v(b + '/config/name', ''), on: !!v(b + '/mix/on', 1), fader: v(b + '/mix/fader', 0) }); }
    const dcas = [];
    for (let d = 1; d <= 8; d++) dcas.push({ n: d, name: v('/dca/' + d + '/config/name', ''), on: !!v('/dca/' + d + '/on', 1), fader: v('/dca/' + d + '/fader', 0.75) });
    return { channels: out, buses, dcas, main: { on: !!v('/main/st/mix/on', 1), fader: v('/main/st/mix/fader', 0.75) } };
  }

  async showInfo() {
    const mode = await this.show.showControl();
    return {
      mode: ['cues', 'scenes', 'snippets'][mode] || 'cues', position: await this.show.position(),
      scenes: this.show.listScenes(), snippets: this.show.listSnippets(), cues: await this.show.cues()
    };
  }
}

module.exports = PhantomDesk;
