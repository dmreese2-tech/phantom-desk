'use strict';
// A live copy of the desk values the audio engine and the monitor page need.
// It reads them once from the emulator, then follows /xremote updates.
const { EventEmitter } = require('events');
const tables = require('../data/x32-tables.json');

// Addresses that change the sound, plus names and colours for the screen.
const WATCH = [
  /^\/ch\/\d\d\/(config\/(name|color|source)|preamp\/(trim|invert|hpon|hpf|hpslope)|grp\/(dca|mute)|delay\/(on|time))$/,
  /^\/ch\/\d\d\/gate\/(on|mode|thr|range|attack|hold|release)$/,
  /^\/ch\/\d\d\/dyn\/(on|mode|det|env|thr|ratio|knee|mgain|attack|hold|release|pos|auto|mix)$/,
  /^\/ch\/\d\d\/eq\/(on|\d\/(type|f|g|q))$/,
  /^\/ch\/\d\d\/mix\/(on|fader|st|pan|mono|mlevel|\d\d\/(on|level|pan|type))$/,
  /^\/bus\/\d\d\/(config\/(name|color)|grp\/(dca|mute)|mix\/(on|fader|st|pan|mono|mlevel))$/,
  /^\/main\/(st|m)\/(config\/(name|color)|mix\/(on|fader|pan))$/,
  /^\/dca\/\d\/(on|fader|config\/(name|color))$/,
  /^\/config\/(mute\/\d|buslink\/\d+-\d+|chlink\/\d+-\d+|routing\/IN\/(1-8|9-16|17-24|25-32))$/,
  /^\/headamp\/\d\d\d\/(gain|phantom)$/,
  /^\/-stat\/solosw\/\d\d$/,
  /^\/-show\/prepos\/current$/, /^\/-prefs\/show_control$/
];

// Some multi-value messages arrive as one address with several args.
const MULTI = {
  '/config/mute': (i) => '/config/mute/' + (i + 1)
};

class DeskState extends EventEmitter {
  constructor(link) {
    super();
    this.link = link;
    this.values = {};
    this.paths = Object.keys(tables.leaves).filter((p) => WATCH.some((re) => re.test(p)));
    this.watchSet = new Set(this.paths);
    link.on('update', (m) => this.apply(m));
  }

  async load() {
    const got = await this.link.queries(this.paths);
    let missing = 0;
    for (const p of this.paths) {
      const a = got[p];
      if (a && a.length) this.values[p] = a[0].value; else missing++;
    }
    this.emit('loaded', { count: this.paths.length - missing, missing });
    return missing;
  }

  apply(m) {
    if (m.path === '/' || m.path === 'node') return;
    if (MULTI[m.path] && m.args.length > 1) {
      m.args.forEach((a, i) => this.set(MULTI[m.path](i), a.value));
      return;
    }
    if (!m.args.length) return;
    this.set(m.path, m.args[0].value);
  }

  set(path, value) {
    if (!this.watchSet.has(path)) return;
    if (this.values[path] === value) return;
    this.values[path] = value;
    this.emit('change', path, value);
  }

  get(path, fallback) {
    const v = this.values[path];
    return v == null ? fallback : v;
  }
}

module.exports = DeskState;
module.exports.WATCH = WATCH;
