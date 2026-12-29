'use strict';
// A fresh Phantom Desk: what a new X32 looks like after a full reset, so
// the first start sounds like a real desk (each channel on its own input,
// faders down, main LR at 0 dB). Used on first start and for /-action/initall.
const osc = require('./osc');
const pad2 = (n) => String(n).padStart(2, '0');
const pad3 = (n) => String(n).padStart(3, '0');

function factoryValues() {
  const v = [];
  const f = (p, x) => v.push([p, osc.F(x)]);
  const i = (p, x) => v.push([p, osc.I(x)]);
  const s = (p, x) => v.push([p, osc.S(x)]);
  ['1-8', '9-16', '17-24', '25-32'].forEach((b, k) => i('/config/routing/IN/' + b, k));
  for (let c = 1; c <= 32; c++) {
    const b = '/ch/' + pad2(c);
    s(b + '/config/name', '');
    i(b + '/config/source', c);
    i(b + '/config/color', 0);
    f(b + '/preamp/trim', 0.5);
    i(b + '/preamp/hpon', 0);
    i(b + '/gate/on', 0); i(b + '/dyn/on', 0); i(b + '/eq/on', 0);
    for (let k = 1; k <= 4; k++) { f(b + '/eq/' + k + '/g', 0.5); f(b + '/eq/' + k + '/q', 0.4648); }
    i(b + '/eq/1/type', 1); i(b + '/eq/2/type', 2); i(b + '/eq/3/type', 2); i(b + '/eq/4/type', 4);
    f(b + '/eq/1/f', 0.2); f(b + '/eq/2/f', 0.3); f(b + '/eq/3/f', 0.5467); f(b + '/eq/4/f', 0.8);
    i(b + '/mix/on', 1); f(b + '/mix/fader', 0); i(b + '/mix/st', 1); f(b + '/mix/pan', 0.5);
    i(b + '/mix/mono', 0); f(b + '/mix/mlevel', 0);
    i(b + '/grp/dca', 0); i(b + '/grp/mute', 0);
    for (let k = 1; k <= 16; k++) { i(b + '/mix/' + pad2(k) + '/on', 1); f(b + '/mix/' + pad2(k) + '/level', 0); }
    for (let k = 1; k <= 16; k += 2) i(b + '/mix/' + pad2(k) + '/type', 4);
  }
  for (let h = 0; h < 128; h++) { f('/headamp/' + pad3(h) + '/gain', 1 / 6); i('/headamp/' + pad3(h) + '/phantom', 0); }
  for (let k = 1; k <= 16; k++) { const b = '/bus/' + pad2(k); i(b + '/mix/on', 1); f(b + '/mix/fader', 0); i(b + '/mix/st', 0); f(b + '/mix/pan', 0.5); s(b + '/config/name', ''); }
  for (let d = 1; d <= 8; d++) { i('/dca/' + d + '/on', 1); f('/dca/' + d + '/fader', 0.75); s('/dca/' + d + '/config/name', ''); }
  for (let g = 1; g <= 6; g++) i('/config/mute/' + g, 0);
  i('/main/st/mix/on', 1); f('/main/st/mix/fader', 0.75); f('/main/st/mix/pan', 0.5);
  i('/main/m/mix/on', 1); f('/main/m/mix/fader', 0);
  i('/-prefs/show_control', 0); i('/-show/prepos/current', 0);
  return v;
}

async function applyFactory(link) {
  let n = 0;
  for (const [p, a] of factoryValues()) {
    link.send(osc.M(p, [a]));
    if (++n % 32 === 0) await new Promise((r) => setTimeout(r, 2));
  }
  await new Promise((r) => setTimeout(r, 20));
  return n;
}

module.exports = { factoryValues, applyFactory };
