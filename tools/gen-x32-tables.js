#!/usr/bin/env node
'use strict';
// Builds data/x32-tables.json from the X32 emulator's source tables:
// every leaf OSC address with its value type, and every node (a /node
// line) that holds leaves. Phantom Desk uses the nodes to save scenes and
// the leaves to mirror the desk state for the audio engine.
//
//   node tools/gen-x32-tables.js /opt/phantom-desk/emulator/src
const fs = require('fs');
const path = require('path');

const src = process.argv[2];
if (!src) { console.error('usage: gen-x32-tables.js <emulator source dir>'); process.exit(1); }
const files = fs.readdirSync(src).filter((f) => /\.h$/.test(f) || f === 'X32.c');
const re = /\{"(\/[^"]+)",\s*\{([A-Z0-9_]+)\},\s*(F_[A-Z]+)/g;
const leaves = {};
const nodeSet = new Set();
const TYPE = { F32: 'f', FX32: 'f', I32: 'i', E32: 'i', P32: 'i', S32: 's' };
for (const f of files) {
  const text = fs.readFileSync(path.join(src, f), 'utf8');
  let m;
  while ((m = re.exec(text))) {
    const [, p, t, flag] = m;
    if (flag === 'F_XET' && TYPE[t]) leaves[p] = TYPE[t];
  }
}
// A node is the parent of one or more leaves.
for (const p of Object.keys(leaves)) nodeSet.add(p.slice(0, p.lastIndexOf('/')));
const sorted = (a) => Array.from(a).sort();
// What a scene holds: every section of a real X32 .scn file.
const SCENE_ROOTS = ['/config/', '/ch/', '/auxin/', '/fxrtn/', '/bus/', '/mtx/', '/main/', '/dca/', '/fx/', '/outputs/', '/headamp/'];
const sceneNodes = sorted(nodeSet).filter((n) => SCENE_ROOTS.some((r) => (n + '/').startsWith(r)) &&
  // /config/osc, /config/userrout and similar global setup stay out of scenes on the desk
  !/^\/config\/(osc|tape|amixenable|dp48|userctrl)/.test(n));
const out = {
  generatedFrom: 'X32 emulator source tables (Patrick-Gilles Maillot, X32-Behringer)',
  leafCount: Object.keys(leaves).length,
  leaves,
  sceneNodes
};
fs.writeFileSync(path.join(__dirname, '..', 'data', 'x32-tables.json'), JSON.stringify(out, null, 0) + '\n');
console.log('leaves', out.leafCount, 'scene nodes', sceneNodes.length);
