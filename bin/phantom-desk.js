#!/usr/bin/env node
'use strict';
// Start Phantom Desk:  phantom-desk [--config /etc/phantom-desk/config.json]
const config = require('../lib/config');
const PhantomDesk = require('../lib/phantom');
const startWeb = require('../lib/web');

const argv = process.argv.slice(2);
const i = argv.indexOf('--config');
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('phantom-desk [--config FILE]\n\nReads /etc/phantom-desk/config.json by default. See README.md for the settings.');
  process.exit(0);
}

(async () => {
  const cfg = config.load(i >= 0 ? argv[i + 1] : undefined);
  const desk = new PhantomDesk(cfg);
  let stopping = false;
  const stop = async (sig) => {
    if (stopping) return;
    stopping = true;
    desk.log('info', 'Stopping (' + sig + '), saving the live desk first');
    const t = setTimeout(() => process.exit(0), 8000);
    try { await desk.stop(); } catch (e) { /* exit anyway */ }
    clearTimeout(t);
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  try {
    await desk.start();
    await startWeb(desk, cfg);
  } catch (e) {
    console.error('Phantom Desk could not start: ' + e.message);
    process.exit(1);
  }
})();
