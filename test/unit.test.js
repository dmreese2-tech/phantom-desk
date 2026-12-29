'use strict';
// Checks that need no emulator. The full check against a running desk is
// tools/selftest.js.
const test = require('node:test');
const assert = require('node:assert');
const osc = require('../lib/osc');
const U = require('../lib/x32-units');
const { blob } = require('../lib/meters');
const { snippetPaths } = require('../lib/show');
const { Mixer, coefs } = require('../lib/audio/dsp');
const { factoryValues } = require('../lib/factory');
const tables = require('../data/x32-tables.json');

test('OSC messages survive a round trip', () => {
  const m = osc.M('/ch/01/mix/fader', [osc.F(0.75)]);
  const back = osc.decode(osc.encode(m))[0];
  assert.strictEqual(back.path, '/ch/01/mix/fader');
  assert.ok(Math.abs(back.args[0].value - 0.75) < 1e-6);
  const s = osc.decode(osc.encode(osc.M('/save', [osc.S('scene'), osc.I(3), osc.S('Act 2')])))[0];
  assert.deepStrictEqual(s.args.map((a) => a.value), ['scene', 3, 'Act 2']);
});

test('fader law matches the X32 at its marked points', () => {
  assert.ok(Math.abs(U.faderDb(0.75)) < 0.01); // 0 dB
  assert.ok(Math.abs(U.faderDb(1) - 10) < 0.01); // +10 dB
  assert.ok(Math.abs(U.faderDb(0.5) + 10) < 0.01); // -10 dB
  assert.strictEqual(U.faderGain(0), 0);
});

test('a meter blob is a little-endian count then floats', () => {
  const b = blob([0.5, 0.25]);
  assert.strictEqual(b.readInt32LE(0), 2);
  assert.strictEqual(b.readFloatLE(4), 0.5);
  assert.strictEqual(b.length, 12);
});

test('a mute-only snippet on channel 3 holds only that mute', () => {
  const paths = snippetPaths({ eventtyp: 1 << 7, channels: 1 << 2, auxbuses: 0, maingrps: 0 });
  assert.deepStrictEqual(paths, ['/ch/03/mix/on']);
  const dca = snippetPaths({ eventtyp: 1 << 7, channels: 0, auxbuses: 0, maingrps: 1 << 7 });
  assert.deepStrictEqual(dca, ['/dca/2/on']);
});

test('every factory value is a real X32 address', () => {
  for (const [p] of factoryValues()) assert.ok(tables.leaves[p], p);
});

function deskWith(extra) {
  const v = {};
  for (let c = 1; c <= 32; c++) {
    const p = '/ch/' + String(c).padStart(2, '0');
    v[p + '/config/source'] = c; v[p + '/mix/fader'] = 0; v[p + '/mix/on'] = 1; v[p + '/mix/st'] = 1; v[p + '/mix/pan'] = 0.5;
  }
  for (let h = 0; h < 32; h++) v['/headamp/' + String(h).padStart(3, '0') + '/gain'] = 12 / 72; // 0 dB
  v['/main/st/mix/fader'] = 0.75; v['/main/st/mix/on'] = 1;
  return Object.assign(v, extra);
}
const sine = (t, out, n) => { if (t !== 0) return false; for (let i = 0; i < n; i++) out[i] = 0.5 * Math.sin(2 * Math.PI * 1000 * i / 48000); return true; };

test('channel 1 at 0 dB, centre pan, comes out at -3 dB each side', () => {
  const m = new Mixer({ sampleRate: 48000, block: 480 });
  m.setAll(deskWith({ '/ch/01/mix/fader': 0.75 }));
  m.process(sine);
  assert.ok(Math.abs(m.levels.main[0] - 0.5 * Math.SQRT1_2) < 0.01, String(m.levels.main[0]));
});

test('mute, a DCA and a mute group each silence the channel', () => {
  for (const extra of [{ '/ch/01/mix/on': 0 }, { '/ch/01/grp/dca': 1, '/dca/1/on': 0 }, { '/ch/01/grp/mute': 4, '/config/mute/3': 1 }]) {
    const m = new Mixer({ sampleRate: 48000, block: 480 });
    m.setAll(deskWith(Object.assign({ '/ch/01/mix/fader': 0.75 }, extra)));
    m.process(sine);
    assert.strictEqual(m.levels.main[0], 0, JSON.stringify(extra));
  }
});

test('a pre-fader bus send keeps working with the fader down', () => {
  const m = new Mixer({ sampleRate: 48000, block: 480 });
  m.setAll(deskWith({ '/ch/01/mix/01/on': 1, '/ch/01/mix/01/level': 0.75, '/ch/01/mix/01/type': 3, '/bus/01/mix/fader': 0.75, '/bus/01/mix/on': 1 }));
  m.process(sine);
  assert.ok(m.levels.bus[0] > 0.4, String(m.levels.bus[0]));
  assert.strictEqual(m.levels.main[0], 0);
});

test('a low cut at 400 Hz takes most of a 50 Hz tone away', () => {
  const low = (t, out, n) => { if (t !== 0) return false; for (let i = 0; i < n; i++) out[i] = 0.5 * Math.sin(2 * Math.PI * 50 * (i + low.k) / 48000); low.k += n; return true; };
  low.k = 0;
  const m = new Mixer({ sampleRate: 48000, block: 480 });
  m.setAll(deskWith({ '/ch/01/mix/fader': 0.75, '/ch/01/preamp/hpon': 1, '/ch/01/preamp/hpf': 1, '/ch/01/preamp/hpslope': 2 }));
  for (let i = 0; i < 20; i++) m.process(low);
  assert.ok(m.levels.main[0] < 0.01, String(m.levels.main[0]));
});

test('EQ coefficients are stable', () => {
  for (const t of ['hp', 'lp', 'peak', 'lshelf', 'hshelf']) {
    const c = coefs(t, 48000, 1000, 0.7, 6);
    assert.ok(Math.abs(c[4]) < 1 && c.every(Number.isFinite), t);
  }
});
