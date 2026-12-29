'use strict';
// Answers /meters requests the way an X32 does: a client asks for a meter
// set, and the desk sends it a blob of levels every 50 ms for 10 seconds.
// The levels come from Phantom Desk's own mixer. Sets 0, 1 and 2 are made
// here; any other set is passed to the emulator.
const osc = require('./osc');

const LIFE_MS = 10000;

function blob(values) {
  const b = Buffer.alloc(4 + values.length * 4);
  b.writeInt32LE(values.length, 0);
  for (let i = 0; i < values.length; i++) b.writeFloatLE(values[i] || 0, 4 + i * 4);
  return b;
}

// Gain reduction meters on the X32 read 1.0 with no reduction.
function sets(lv) {
  const z = (n) => new Array(n).fill(0);
  if (!lv) return { '/meters/0': z(70), '/meters/1': z(32).concat(new Array(64).fill(1)), '/meters/2': z(49) };
  return {
    // 32 inputs, 8 aux ins, 8 FX returns, 16 buses, 6 matrices
    '/meters/0': lv.chIn.concat(z(8), z(8), lv.bus, z(6)),
    // 32 inputs, 32 gate gain reduction, 32 compressor gain reduction
    '/meters/1': lv.chOut.concat(lv.chGate, lv.chDyn),
    // 16 buses, 6 matrices, main L, main R, mono, then the rest at zero
    '/meters/2': lv.bus.concat(z(6), lv.main, lv.mono, z(24))
  };
}

class Meters {
  constructor(proxy, engine) {
    this.proxy = proxy;
    this.engine = engine;
    this.subs = new Map(); // client key + set -> { c, set, until, every, last }
    this.timer = setInterval(() => this._tick(), 50);
    this.timer.unref();
  }

  // Returns true when Phantom Desk answers this request itself.
  request(m, c) {
    const set = m.args[0] && m.args[0].type === 's' ? m.args[0].value : null;
    if (!['/meters/0', '/meters/1', '/meters/2'].includes(set)) return false;
    // The X32 takes an optional time factor: updates every 50 ms x factor.
    const tf = m.args.length > 1 ? Number(m.args[m.args.length - 1].value) : 1;
    const every = 50 * Math.max(1, Math.min(99, tf | 0 || 1));
    this.subs.set(c.key + ' ' + set, { c, set, until: Date.now() + LIFE_MS, every, last: 0 });
    return true;
  }

  _tick() {
    if (!this.subs.size) return;
    const now = Date.now();
    const all = sets(this.engine && this.engine.levels);
    for (const [k, s] of this.subs) {
      if (now > s.until || !this.proxy.clients.has(s.c.key)) { this.subs.delete(k); continue; }
      if (now - s.last < s.every - 5) continue;
      s.last = now;
      this.proxy.toClient(s.c, osc.M(s.set, [osc.B(blob(all[s.set]))]));
    }
  }

  stop() { clearInterval(this.timer); }
}

module.exports = Meters;
module.exports.blob = blob;
