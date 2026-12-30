#!/usr/bin/env node
'use strict';
// Checks a running Phantom Desk from the outside, the way a client sees it.
//   node tools/selftest.js [desk address, default 127.0.0.1] [port, default 10023]
// It changes channel 32, scene 99, snippet 99 and cue slot 99, and puts
// them back afterwards (scene 99 and snippet 99 are left deleted).
const dgram = require('dgram');
const osc = require('../lib/osc');

const HOST = process.argv[2] || '127.0.0.1';
const PORT = Number(process.argv[3] || 10023);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function client() {
  const sock = dgram.createSocket('udp4');
  const inbox = [];
  sock.on('message', (buf) => { try { for (const m of osc.decode(buf)) inbox.push(m); } catch (e) { /* ignore */ } });
  const ready = new Promise((r) => sock.bind(0, r));
  return {
    inbox,
    async send(path, args) { await ready; const b = osc.encode({ path, args: args || [] }); sock.send(b, 0, b.length, PORT, HOST); },
    async ask(path, args, ms = 600) {
      const start = inbox.length;
      await this.send(path, args);
      const t = Date.now();
      while (Date.now() - t < ms) {
        const hit = inbox.slice(start).find((m) => m.path === path);
        if (hit) return hit.args;
        await wait(10);
      }
      return null;
    },
    close() { sock.close(); }
  };
}

const results = [];
function check(name, ok, detail) { results.push({ name, ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  (' + detail + ')' : '')); }
const near = (a, b) => a != null && Math.abs(a - b) < 0.002;
const val = (args) => (args && args[0] ? args[0].value : null);

(async () => {
  const A = client(), B = client();
  const F = '/ch/32/mix/fader', ON = '/ch/32/mix/on', NAME = '/ch/32/config/name';
  const before = { fader: val(await A.ask(F)), on: val(await A.ask(ON)), name: val(await A.ask(NAME)) };

  const xinfo = await A.ask('/xinfo');
  check('Answers /xinfo like an X32', !!xinfo && xinfo.length >= 4, xinfo && xinfo.map((a) => a.value).join(', '));
  const info = await A.ask('/info');
  check('Answers /info', !!info, info && info.map((a) => a.value).join(', '));

  // Live changes reach a client that follows the desk, but not the one that made them.
  await B.send('/xremote');
  await wait(100);
  const mark = B.inbox.length, markA = A.inbox.length;
  await A.send(F, [osc.F(0.6)]);
  await wait(250);
  const seen = B.inbox.slice(mark).find((m) => m.path === F);
  check('A change from one client reaches a client using /xremote', !!seen && near(seen.args[0].value, 0.6));
  check('The client that made the change does not get it echoed back', !A.inbox.slice(markA).some((m) => m.path === F));
  check('The desk keeps the new value', near(val(await A.ask(F)), 0.6));

  // Scene save and recall.
  await A.send(NAME, [osc.S('Selftest')]);
  await A.send(ON, [osc.I(1)]);
  await wait(50);
  const saved = await A.ask('/save', [osc.S('scene'), osc.I(99), osc.S('Selftest scene'), osc.S('made by selftest')], 4000);
  check('Saves scene 99', !!saved, saved && saved.map((a) => a.value).join(' '));
  await A.send(F, [osc.F(0.1)]);
  await A.send(ON, [osc.I(0)]);
  await A.send(NAME, [osc.S('Changed')]);
  await wait(50);
  const t = Date.now();
  const loaded = await A.ask('/load', [osc.S('scene'), osc.I(99)], 8000);
  const took = Date.now() - t;
  check('Recalls scene 99', !!loaded && val(loaded) === 'scene', took + ' ms');
  check('Scene recall puts the fader back', near(val(await A.ask(F)), 0.6), String(val(await A.ask(F))));
  check('Scene recall puts the mute back', val(await A.ask(ON)) === 1);
  check('Scene recall puts the name back', val(await A.ask(NAME)) === 'Selftest');
  const sname = await A.ask('/-show/showfile/scene/099/name');
  check('The desk lists the scene by name', val(sname) === 'Selftest scene', String(val(sname)));
  check('The desk shows scene 99 as holding data', val(await A.ask('/-show/showfile/scene/099/hasdata')) === 1);

  // Snippets, the way Mix Assist stores a mute cue: mutes only, channel 32.
  const S = '/-show/showfile/snippet/099/';
  await A.send(ON, [osc.I(0)]);
  await A.send(S + 'eventtyp', [osc.I(1 << 7)]);
  await A.send(S + 'channels', [osc.I(1 << 31)]);
  await A.send(S + 'auxbuses', [osc.I(0)]);
  await A.send(S + 'maingrps', [osc.I(0)]);
  await wait(30);
  const ssave = await A.ask('/save', [osc.S('snippet'), osc.I(99), osc.S('Selftest mute')], 4000);
  check('Saves snippet 99 (mute of channel 32)', !!ssave);
  check('The desk shows snippet 99 as holding data', val(await A.ask(S + 'hasdata')) === 1);
  check('Saving keeps the snippet\u2019s mutes-only filter', val(await A.ask(S + 'eventtyp')) === 1 << 7);
  await A.send(ON, [osc.I(1)]);
  await A.send(F, [osc.F(0.2)]);
  await wait(30);
  const sload = await A.ask('/load', [osc.S('snippet'), osc.I(99)], 4000);
  check('Recalls snippet 99', !!sload && val(sload) === 'snippet');
  check('Snippet recall mutes channel 32 again', val(await A.ask(ON)) === 0);
  check('Snippet recall leaves the fader alone', near(val(await A.ask(F)), 0.2));

  // Cues: slot 99 recalls scene 99.
  const C = '/-show/showfile/cue/099/';
  await A.send(C + 'numb', [osc.I(9900)]);
  await A.send(C + 'name', [osc.S('Selftest cue')]);
  await A.send(C + 'scene', [osc.I(99)]);
  await A.send(C + 'bit', [osc.I(-1)]);
  await A.send(C + 'skip', [osc.I(0)]);
  await wait(30);
  await A.send('/-action/gocue', [osc.I(99)]);
  await wait(1500);
  check('GO on cue 99 recalls its scene', near(val(await A.ask(F)), 0.6) && val(await A.ask(ON)) === 1);
  check('The desk shows cue 99 as current', val(await A.ask('/-show/prepos/current')) === 99);

  // Meters.
  const mstart = A.inbox.length;
  await A.send('/meters', [osc.S('/meters/0')]);
  await wait(400);
  const meters = A.inbox.slice(mstart).filter((m) => m.path === '/meters/0');
  const blob = meters[0] && meters[0].args[0] && meters[0].args[0].value;
  check('Sends /meters/0 blobs every 50 ms', meters.length >= 4, meters.length + ' in 400 ms');
  check('Meter blob holds 70 levels', !!blob && blob.readInt32LE(0) === 70 && blob.length === 284);
  check('Meters show sound on the inputs', !!blob && Array.from({ length: 32 }, (_, i) => blob.readFloatLE(4 + i * 4)).some((x) => x > 0.001));

  // Clean up.
  await A.send(C + 'numb', [osc.I(0)]); await A.send(C + 'name', [osc.S('')]); await A.send(C + 'scene', [osc.I(-1)]);
  await A.send('/delete', [osc.S('scene'), osc.I(99)]);
  await A.send('/delete', [osc.S('snippet'), osc.I(99)]);
  if (before.fader != null) await A.send(F, [osc.F(before.fader)]);
  if (before.on != null) await A.send(ON, [osc.I(before.on)]);
  if (before.name != null) await A.send(NAME, [osc.S(before.name)]);
  await wait(100);
  A.close(); B.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log('\n' + (results.length - failed) + ' of ' + results.length + ' checks passed');
  process.exit(failed ? 1 : 0);
})();
