'use strict';
// X32 raw values (0..1 floats and enum ints) to real units, following
// Patrick-Gilles Maillot's unofficial X32 OSC protocol notes.

const logMap = (f, lo, hi) => lo * Math.pow(hi / lo, f);
const linMap = (f, lo, hi) => lo + (hi - lo) * f;

// Fader law: four straight segments, 0 is -oo, 1 is +10 dB.
function faderDb(f) {
  f = Number(f) || 0;
  if (f <= 0) return -Infinity;
  if (f >= 0.5) return f * 40 - 30;
  if (f >= 0.25) return f * 80 - 50;
  if (f >= 0.0625) return f * 160 - 70;
  return f * 480 - 90;
}
function dbToFader(db) {
  if (db === -Infinity || db <= -90) return 0;
  if (db >= -10) return (db + 30) / 40;
  if (db >= -30) return (db + 50) / 80;
  if (db >= -60) return (db + 70) / 160;
  return (db + 90) / 480;
}
const dbToGain = (db) => (db === -Infinity ? 0 : Math.pow(10, db / 20));
const faderGain = (f) => dbToGain(faderDb(f));

const U = {
  faderDb, dbToFader, dbToGain, faderGain,
  trimDb: (f) => linMap(f, -18, 18),
  headampDb: (f) => linMap(f, -12, 60),
  hpfHz: (f) => logMap(f, 20, 400),
  eqHz: (f) => logMap(f, 20, 20000),
  eqDb: (f) => linMap(f, -15, 15),
  eqQ: (f) => logMap(f, 10, 0.3),
  pan: (f) => linMap(f, -1, 1), // -1 left .. +1 right
  gateThrDb: (f) => linMap(f, -80, 0),
  gateRangeDb: (f) => linMap(f, 3, 60),
  attackMs: (f) => linMap(f, 0, 120),
  holdMs: (f) => logMap(f, 0.02, 2000),
  releaseMs: (f) => logMap(f, 5, 4000),
  dynThrDb: (f) => linMap(f, -60, 0),
  kneeDb: (f) => linMap(f, 0, 5),
  makeupDb: (f) => linMap(f, 0, 24),
  RATIOS: [1.1, 1.3, 1.5, 2, 2.5, 3, 4, 5, 7, 10, 20, 100],
  EQ_TYPES: ['LCut', 'LShv', 'PEQ', 'VEQ', 'HShv', 'HCut'],
  GATE_MODES: ['EXP2', 'EXP3', 'EXP4', 'GATE', 'DUCK'],
  SEND_TAPS: ['IN/LC', '<-EQ', 'EQ->', 'PRE', 'POST', 'GRP'],
  HP_SLOPES: [12, 18, 24],
  // /config/routing/IN block choices, in X32 order.
  IN_BLOCKS: ['AN1-8', 'AN9-16', 'AN17-24', 'AN25-32', 'A1-8', 'A9-16', 'A17-24', 'A25-32', 'A33-40', 'A41-48',
    'B1-8', 'B9-16', 'B17-24', 'B25-32', 'B33-40', 'B41-48', 'CARD1-8', 'CARD9-16', 'CARD17-24', 'CARD25-32']
};

// Which port and input number a routing choice feeds (8 inputs per block).
U.inBlockSource = function (choice) {
  const name = U.IN_BLOCKS[choice];
  if (!name) return null;
  const m = /^(AN|A|B|CARD)(\d+)-/.exec(name);
  const port = { AN: 'local', A: 'aes50a', B: 'aes50b', CARD: 'card' }[m[1]];
  return { port, first: Number(m[2]) };
};

// Headamp index for a port and input: local 000-031, AES50A 032-079, AES50B 080-127.
U.headampIndex = function (port, n) {
  if (port === 'local') return n - 1;
  if (port === 'aes50a') return 31 + n;
  if (port === 'aes50b') return 79 + n;
  return -1; // card inputs have no preamp
};

module.exports = U;
