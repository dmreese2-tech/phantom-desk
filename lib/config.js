'use strict';
// Settings, read from /etc/phantom-desk/config.json (or the file named by
// --config or PHANTOM_DESK_CONFIG). Anything left out takes the default.
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULTS = {
  deskName: 'Phantom Desk',
  // "auto" means every IPv4 address of this server except loopback.
  // A list such as ["192.168.1.50"] listens only there.
  listen: 'auto',
  oscPort: 10023,
  emulatorHost: '127.0.0.1',
  emulatorPort: 10023,
  // Phantom Desk's own two links to the emulator use fixed local ports.
  linkPorts: [10024, 10025],
  httpHost: '0.0.0.0',
  httpPort: 8023,
  // Set a token to require ?token=... (or the X-Phantom-Token header) on the web page.
  httpToken: '',
  dataDir: '/var/lib/phantom-desk',
  tracksDir: '/var/lib/phantom-desk/tracks',
  maxTrackSeconds: 600,
  sampleRate: 48000,
  // "none" (listen in the browser only) or "aplay" (also play on the server's sound card).
  output: 'none',
  aplayDevice: '',
  snapshotSeconds: 20
};

function load(file) {
  const f = file || process.env.PHANTOM_DESK_CONFIG || '/etc/phantom-desk/config.json';
  let user = {};
  if (fs.existsSync(f)) {
    try { user = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new Error('Could not read ' + f + ': ' + e.message); }
  }
  const c = Object.assign({}, DEFAULTS, user);
  c.configFile = fs.existsSync(f) ? f : null;
  if (!user.tracksDir) c.tracksDir = path.join(c.dataDir, 'tracks');
  c.listenAddresses = c.listen === 'auto' ? lanAddresses() : [].concat(c.listen);
  return c;
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if ((a.family === 'IPv4' || a.family === 4) && !a.internal) out.push(a.address);
  }
  return out;
}

module.exports = { load, DEFAULTS, lanAddresses };
