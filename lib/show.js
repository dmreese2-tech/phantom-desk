'use strict';
// Scenes, snippets and the cue list: the part of the X32 the emulator
// does not do. Scenes are saved as real X32 .scn files (one /node line per
// section), so a scene from Phantom Desk can be opened in X32-Edit, and a
// .scn file from the interACT desk can be dropped into the scenes folder.
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const osc = require('./osc');
const tables = require('../data/x32-tables.json');

const pad3 = (n) => String(n).padStart(3, '0');
const pad2 = (n) => String(n).padStart(2, '0');
const SLOTS = 100; // scenes, snippets and cues are numbered 0 to 99

// Snippet filters. The bit meanings below are Phantom Desk's best reading
// of the X32 snippet editor and match what Mix Assist assumes (mutes are
// eventtyp bit 7, DCAs are maingrps bits 6-13). They have not been checked
// against a real desk yet.
const SNIPPET_PARTS = [
  { bit: 0, name: 'config', match: (s) => s.startsWith('/config/') },
  { bit: 1, name: 'preamp', match: (s) => s.startsWith('/preamp/') || s.startsWith('/delay/') },
  { bit: 2, name: 'gate', match: (s) => s.startsWith('/gate/') },
  { bit: 3, name: 'dyn', match: (s) => s.startsWith('/dyn/') },
  { bit: 4, name: 'eq', match: (s) => s.startsWith('/eq/') },
  { bit: 5, name: 'insert', match: (s) => s.startsWith('/insert/') },
  { bit: 6, name: 'groups', match: (s) => s.startsWith('/grp/') },
  { bit: 7, name: 'mute', match: (s) => s === '/mix/on' || s === '/on' },
  { bit: 8, name: 'fader', match: (s) => /^\/mix\/(fader|pan|st|mono|mlevel)$/.test(s) || s === '/fader' },
  { bit: 9, name: 'sends', match: (s) => /^\/mix\/\d\d\//.test(s) }
];
function snippetStrips(f) {
  const out = [];
  for (let i = 0; i < 32; i++) if (f.channels & (1 << i)) out.push('/ch/' + pad2(i + 1));
  for (let i = 0; i < 8; i++) if (f.auxbuses & (1 << i)) out.push('/auxin/' + pad2(i + 1));
  for (let i = 0; i < 8; i++) if (f.auxbuses & (1 << (i + 8))) out.push('/fxrtn/' + pad2(i + 1));
  for (let i = 0; i < 16; i++) if (f.auxbuses & (1 << (i + 16))) out.push('/bus/' + pad2(i + 1));
  for (let i = 0; i < 6; i++) if (f.maingrps & (1 << i)) out.push('/mtx/' + pad2(i + 1));
  for (let i = 0; i < 8; i++) if (f.maingrps & (1 << (i + 6))) out.push('/dca/' + (i + 1));
  if (f.maingrps & (1 << 14)) out.push('/main/st');
  if (f.maingrps & (1 << 15)) out.push('/main/m');
  return out;
}
const LEAF_PATHS = Object.keys(tables.leaves);
function snippetPaths(f) {
  const strips = snippetStrips(f);
  const parts = SNIPPET_PARTS.filter((p) => f.eventtyp & (1 << p.bit));
  if (!strips.length || !parts.length) return [];
  const out = [];
  for (const p of LEAF_PATHS) {
    const strip = strips.find((s) => p.startsWith(s + '/'));
    if (!strip) continue;
    const rest = p.slice(strip.length);
    if (parts.some((part) => part.match(rest))) out.push(p);
  }
  return out;
}

function argOf(type, value) {
  if (type === 'f') return osc.F(value);
  if (type === 's') return osc.S(value);
  return osc.I(value);
}

// The parts of the show the emulator keeps under /-show and /-prefs.
const SHOW_LEAVES = LEAF_PATHS.filter((p) =>
  /^\/-show\/showfile\/(show\/|scene\/\d{3}\/(name|notes|safes|hasdata)$|snippet\/\d{3}\/|cue\/\d{3}\/)/.test(p) ||
  p === '/-prefs/show_control' || p === '/-show/prepos/current');

function atomicWrite(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

class Show extends EventEmitter {
  constructor(opts) {
    super();
    this.link = opts.link; // EmulatorLink used for writes and reads
    this.dir = opts.dataDir;
    this.log = opts.log || (() => {});
    this.undoStack = [];
    this.sceneDir = path.join(this.dir, 'scenes');
    this.snippetDir = path.join(this.dir, 'snippets');
    fs.mkdirSync(this.sceneDir, { recursive: true });
    fs.mkdirSync(this.snippetDir, { recursive: true });
    this.dirty = false;
    this.busy = Promise.resolve();
  }

  // One recall or save at a time, in order.
  serial(fn) {
    const p = this.busy.then(fn, fn);
    this.busy = p.catch(() => {});
    return p;
  }

  sceneFile(n) { return path.join(this.sceneDir, pad3(n) + '.scn'); }
  snippetFile(n) { return path.join(this.snippetDir, pad3(n) + '.json'); }
  validSlot(n) { return Number.isInteger(n) && n >= 0 && n < SLOTS; }

  async captureLines() {
    const lines = await this.link.nodes(tables.sceneNodes);
    const missing = lines.filter((l) => l == null).length;
    return { lines: lines.filter((l) => l != null), missing };
  }

  // ---------- scenes ----------
  async saveScene(n, name, note) {
    if (!this.validSlot(n)) throw new Error('Scene numbers run from 0 to 99');
    const { lines, missing } = await this.captureLines();
    const header = '#4.0# "' + clean(name) + '" "' + clean(note) + '" %000000000 1 PhantomDesk';
    atomicWrite(this.sceneFile(n), header + '\n' + lines.join('\n') + '\n');
    this.log('scene', 'Saved scene ' + n + (name ? ' "' + name + '"' : '') + ' (' + lines.length + ' lines' + (missing ? ', ' + missing + ' sections did not answer' : '') + ')');
    this.emit('changed');
    return { lines: lines.length, missing };
  }

  readScene(n) {
    const f = this.sceneFile(n);
    if (!fs.existsSync(f)) return null;
    const text = fs.readFileSync(f, 'utf8');
    const all = text.split(/\r?\n/);
    const head = /^#[\d.]+#\s+"([^"]*)"\s+"([^"]*)"/.exec(all[0] || '') || [];
    return { name: head[1] || '', note: head[2] || '', lines: all.filter((l) => l.startsWith('/')) };
  }

  async recallScene(n, why) {
    const s = this.readScene(n);
    if (!s) { this.log('warn', 'Scene ' + n + ' is empty, nothing recalled'); return false; }
    const t = Date.now();
    await this.link.writeLines(s.lines);
    // In scene mode the desk shows the loaded scene as the current one.
    if ((await this.showControl()) === 1) this.setPosition(n);
    this.log('scene', 'Recalled scene ' + n + (s.name ? ' "' + s.name + '"' : '') + (why ? ' (' + why + ')' : '') + ' in ' + (Date.now() - t) + ' ms');
    this.dirty = true;
    this.emit('recalled', { kind: 'scene', n });
    return true;
  }

  deleteScene(n) {
    const f = this.sceneFile(n);
    if (fs.existsSync(f)) fs.unlinkSync(f);
    this.log('scene', 'Deleted scene ' + n);
    this.emit('changed');
  }

  listScenes() {
    return fs.readdirSync(this.sceneDir).filter((f) => /^\d{3}\.scn$/.test(f)).map((f) => {
      const n = Number(f.slice(0, 3));
      const s = this.readScene(n);
      return { n, name: s.name, note: s.note, lines: s.lines.length, savedAt: fs.statSync(this.sceneFile(n)).mtime.toISOString() };
    }).sort((a, b) => a.n - b.n);
  }

  // ---------- snippets ----------
  async snippetFilters(n) {
    const b = '/-show/showfile/snippet/' + pad3(n) + '/';
    const got = await this.link.queries(['eventtyp', 'channels', 'auxbuses', 'maingrps'].map((k) => b + k));
    const v = (k) => { const a = got[b + k]; return a && a[0] ? a[0].value | 0 : 0; };
    return { eventtyp: v('eventtyp'), channels: v('channels'), auxbuses: v('auxbuses'), maingrps: v('maingrps') };
  }

  async saveSnippet(n, name) {
    if (!this.validSlot(n)) throw new Error('Snippet numbers run from 0 to 99');
    const filters = await this.snippetFilters(n);
    const paths = snippetPaths(filters);
    const got = await this.link.queries(paths);
    const values = [];
    for (const p of paths) { const a = got[p]; if (a && a[0]) values.push([p, a[0].type, a[0].value]); }
    const parts = SNIPPET_PARTS.filter((x) => filters.eventtyp & (1 << x.bit)).map((x) => x.name);
    atomicWrite(this.snippetFile(n), JSON.stringify({ n, name: name || '', filters, parts, strips: snippetStrips(filters), values, savedAt: new Date().toISOString() }, null, 1));
    this.log('snippet', 'Saved snippet ' + n + (name ? ' "' + name + '"' : '') + ': ' + values.length + ' values (' + (parts.join(', ') || 'no parameters ticked') + ')');
    this.emit('changed');
    return { values: values.length, filters, parts };
  }

  readSnippet(n) {
    const f = this.snippetFile(n);
    if (!fs.existsSync(f)) return null;
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; }
  }

  async recallSnippet(n, why) {
    const s = this.readSnippet(n);
    if (!s) { this.log('warn', 'Snippet ' + n + ' is empty, nothing recalled'); return false; }
    let i = 0;
    for (const [p, type, value] of s.values) {
      this.link.send(osc.M(p, [argOf(type, value)]));
      if (++i % 16 === 0) await new Promise((r) => setTimeout(r, 2));
    }
    await new Promise((r) => setTimeout(r, 10));
    if ((await this.showControl()) === 2) this.setPosition(n);
    this.log('snippet', 'Recalled snippet ' + n + (s.name ? ' "' + s.name + '"' : '') + ': ' + s.values.length + ' values' + (why ? ' (' + why + ')' : ''));
    this.dirty = true;
    this.emit('recalled', { kind: 'snippet', n });
    return true;
  }

  deleteSnippet(n) {
    const f = this.snippetFile(n);
    if (fs.existsSync(f)) fs.unlinkSync(f);
    this.emit('changed');
  }

  listSnippets() {
    return fs.readdirSync(this.snippetDir).filter((f) => /^\d{3}\.json$/.test(f)).map((f) => {
      const s = this.readSnippet(Number(f.slice(0, 3)));
      return s && { n: s.n, name: s.name, parts: s.parts, strips: s.strips.length, values: s.values.length, savedAt: s.savedAt };
    }).filter(Boolean).sort((a, b) => a.n - b.n);
  }

  // ---------- the show's own record of a slot ----------
  // The emulator stores a scene's or snippet's name on /save, but sets the
  // field after the name (a scene's notes are kept, its safes are set to 1;
  // a snippet's eventtyp is set to 1) where it means hasdata, and leaves
  // hasdata at 0. X32-Edit then says the scene or snippet is empty. So
  // Phantom Desk passes the /save on, puts back the field the emulator
  // changed and sets hasdata itself. /delete has the same slip.
  async markSaved(kind, n, msg, saved) {
    const b = '/-show/showfile/' + kind + '/' + pad3(n) + '/';
    const keep = kind === 'scene' ? 'safes' : 'eventtyp';
    let keepArgs;
    if (kind === 'snippet' && saved && saved.filters) keepArgs = [osc.I(saved.filters.eventtyp)];
    else keepArgs = await this.link.query(b + keep);
    const ans = await this.link.ask('/save', msg.args);
    if (keepArgs && keepArgs[0]) this.link.send(osc.M(b + keep, [osc.I(keepArgs[0].value | 0)]));
    this.link.send(osc.M(b + 'hasdata', [osc.I(1)]));
    await new Promise((r) => setTimeout(r, 5));
    this.dirty = true;
    return ans;
  }

  async markDeleted(kind, n, msg) {
    const b = '/-show/showfile/' + kind + '/' + pad3(n) + '/';
    const ans = await this.link.ask('/delete', msg.args);
    this.link.send(osc.M(b + 'hasdata', [osc.I(0)]));
    await new Promise((r) => setTimeout(r, 5));
    this.dirty = true;
    return ans;
  }

  // ---------- cue list (the X32 show's cues) ----------
  async cues() {
    const paths = [];
    for (let i = 0; i < SLOTS; i++) for (const k of ['numb', 'name', 'skip', 'scene', 'bit']) paths.push('/-show/showfile/cue/' + pad3(i) + '/' + k);
    const got = await this.link.queries(paths);
    const val = (i, k) => { const a = got['/-show/showfile/cue/' + pad3(i) + '/' + k]; return a && a[0] ? a[0].value : null; };
    const out = [];
    for (let i = 0; i < SLOTS; i++) {
      const numb = val(i, 'numb'), name = val(i, 'name');
      if (!numb && !name) continue;
      out.push({ index: i, number: (numb || 0) / 100, name: name || '', skip: !!val(i, 'skip'), scene: val(i, 'scene'), snippet: val(i, 'bit') });
    }
    return out;
  }

  async setCue(index, cue) {
    if (!this.validSlot(index)) throw new Error('Cue positions run from 0 to 99');
    const b = '/-show/showfile/cue/' + pad3(index) + '/';
    const send = (k, a) => this.link.send(osc.M(b + k, [a]));
    send('numb', osc.I(Math.round((Number(cue.number) || index + 1) * 100)));
    send('name', osc.S(String(cue.name || '').slice(0, 31)));
    send('skip', osc.I(cue.skip ? 1 : 0));
    send('scene', osc.I(cue.scene == null || cue.scene === '' ? -1 : Number(cue.scene)));
    send('bit', osc.I(cue.snippet == null || cue.snippet === '' ? -1 : Number(cue.snippet)));
    await new Promise((r) => setTimeout(r, 20));
    this.dirty = true;
    this.emit('changed');
  }

  async clearCue(index) {
    await this.setCue(index, { number: 0, name: '', skip: false, scene: -1, snippet: -1 });
    this.link.send(osc.M('/-show/showfile/cue/' + pad3(index) + '/numb', [osc.I(0)]));
  }

  async showControl() {
    const a = await this.link.query('/-prefs/show_control');
    return a && a[0] ? a[0].value : 0; // 0 cues, 1 scenes, 2 snippets
  }

  async position() {
    const a = await this.link.query('/-show/prepos/current');
    return a && a[0] ? a[0].value : 0;
  }

  setPosition(i) {
    this.link.send(osc.M('/-show/prepos/current', [osc.I(i)]));
    this.dirty = true;
    this.emit('position', i);
  }

  // The list the GO button walks, for the desk's current show control mode.
  async queue(forMode) {
    const mode = forMode != null ? forMode : await this.showControl();
    if (mode === 1) return { mode: 'scenes', items: this.listScenes().map((s) => ({ index: s.n, name: s.name })) };
    if (mode === 2) return { mode: 'snippets', items: this.listSnippets().map((s) => ({ index: s.n, name: s.name })) };
    return { mode: 'cues', items: (await this.cues()).filter((c) => !c.skip).map((c) => ({ index: c.index, name: c.name, number: c.number, scene: c.scene, snippet: c.snippet })) };
  }

  async fireCue(index, why) {
    const all = await this.cues();
    const cue = all.find((c) => c.index === index);
    if (!cue) { this.log('warn', 'Cue position ' + index + ' is empty'); return false; }
    this.log('cue', 'GO cue ' + cue.number + (cue.name ? ' "' + cue.name + '"' : '') + (why ? ' (' + why + ')' : ''));
    if (cue.scene != null && cue.scene >= 0) await this.recallScene(cue.scene, 'cue ' + cue.number);
    if (cue.snippet != null && cue.snippet >= 0) await this.recallSnippet(cue.snippet, 'cue ' + cue.number);
    this.setPosition(index);
    return true;
  }

  // GO from a client (/-action/gocue, goscene or gosnippet n): fire item n,
  // or the first one after it when position n is empty, then move the
  // selection on to the next one, as the desk's own GO does.
  goAt(mode, n, why) {
    return this.serial(async () => {
      const kind = ['cue', 'scene', 'snippet'][mode];
      const q = await this.queue(mode);
      let i = q.items.findIndex((x) => x.index === n);
      if (i < 0) i = q.items.findIndex((x) => x.index > n);
      if (i < 0) { this.log('warn', 'GO ' + kind + ' ' + n + (why ? ' (' + why + ')' : '') + ': nothing stored at or after ' + n); return null; }
      const item = q.items[i];
      if (item.index !== n) this.log('cue', 'GO ' + kind + ' ' + n + ': that position is empty, so it fired ' + item.index + ' instead');
      await this.fireItem(mode, item.index, why);
      const nextItem = q.items[i + 1];
      if (nextItem) this.setPosition(nextItem.index);
      return { fired: item, next: nextItem || null };
    });
  }

  // Fires one GO item, first keeping what it will change so Undo can put it
  // back. mode: 0 cue, 1 scene, 2 snippet.
  async fireItem(mode, index, why) {
    let scene = mode === 1 ? index : -1, snippet = mode === 2 ? index : -1;
    if (mode === 0) {
      const cue = (await this.cues()).find((c) => c.index === index);
      if (cue) { scene = cue.scene != null ? cue.scene : -1; snippet = cue.snippet != null ? cue.snippet : -1; }
    }
    const point = { mode, index, at: Date.now() };
    if (scene >= 0 && this.readScene(scene)) point.lines = (await this.captureLines()).lines;
    const s = snippet >= 0 ? this.readSnippet(snippet) : null;
    if (s && !point.lines) {
      const paths = s.values.map((v) => v[0]);
      const got = await this.link.queries(paths);
      point.values = [];
      for (const p of paths) { const a = got[p]; if (a && a[0]) point.values.push([p, a[0].type, a[0].value]); }
    }
    if (point.lines || point.values) {
      this.undoStack.push(point);
      if (this.undoStack.length > 50) this.undoStack.shift();
    }
    if (mode === 0) return this.fireCue(index, why);
    if (mode === 1) return this.recallScene(index, why);
    return this.recallSnippet(index, why);
  }

  // Undo: put back what the last GO changed and select that item again, so
  // the desk is where the previous cue left it. Each press goes back one more.
  undo(why) {
    return this.serial(async () => {
      const point = this.undoStack.pop();
      if (!point) { this.log('warn', 'Undo' + (why ? ' (' + why + ')' : '') + ': nothing to undo'); return null; }
      if (point.lines) await this.link.writeLines(point.lines);
      if (point.values) {
        let i = 0;
        for (const [p, type, value] of point.values) {
          this.link.send(osc.M(p, [argOf(type, value)]));
          if (++i % 16 === 0) await new Promise((r) => setTimeout(r, 2));
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      this.setPosition(point.index);
      const kind = ['cue', 'scene', 'snippet'][point.mode];
      this.log(kind === 'cue' ? 'cue' : kind, 'Undid GO ' + kind + ' ' + point.index + (why ? ' (' + why + ')' : '') + '; it is selected again');
      this.dirty = true;
      this.emit('recalled', { kind: 'undo', n: point.index });
      return { index: point.index, mode: point.mode, left: this.undoStack.length };
    });
  }

  // GO: fire the selected item, then move to the next one.
  go(why) {
    return this.serial(async () => {
      const q = await this.queue();
      if (!q.items.length) { this.log('warn', 'GO pressed with an empty ' + q.mode + ' list'); return null; }
      const pos = await this.position();
      let i = q.items.findIndex((x) => x.index === pos);
      if (i < 0) i = q.items.findIndex((x) => x.index > pos);
      if (i < 0) i = 0;
      const item = q.items[i];
      await this.fireItem(['cues', 'scenes', 'snippets'].indexOf(q.mode), item.index, why);
      const nextItem = q.items[i + 1];
      if (nextItem) this.setPosition(nextItem.index);
      return { fired: item, next: nextItem || null, mode: q.mode };
    });
  }

  step(dir) {
    return this.serial(async () => {
      const q = await this.queue();
      if (!q.items.length) return null;
      const pos = await this.position();
      let i = q.items.findIndex((x) => x.index === pos);
      if (i < 0) i = dir > 0 ? -1 : q.items.length;
      i = Math.max(0, Math.min(q.items.length - 1, i + dir));
      this.setPosition(q.items[i].index);
      return q.items[i];
    });
  }

  // ---------- starting over ----------
  // Deletes every stored scene and snippet, empties the cue list and puts the
  // mix back as a new desk. The monitor page's Reset button uses it.
  async reset(factory) {
    this.undoStack = [];
    for (const s of this.listScenes()) this.deleteScene(s.n);
    for (const s of this.listSnippets()) this.deleteSnippet(s.n);
    if (factory) await factory(this.link);
    const msgs = [];
    const add = (p, a) => msgs.push(osc.M(p, [a]));
    for (let n = 0; n < SLOTS; n++) {
      const sc = '/-show/showfile/scene/' + pad3(n) + '/', sn = '/-show/showfile/snippet/' + pad3(n) + '/', cu = '/-show/showfile/cue/' + pad3(n) + '/';
      add(sc + 'name', osc.S('')); add(sc + 'notes', osc.S('')); add(sc + 'safes', osc.I(0)); add(sc + 'hasdata', osc.I(0));
      add(sn + 'name', osc.S('')); ['eventtyp', 'channels', 'auxbuses', 'maingrps', 'hasdata'].forEach((k) => add(sn + k, osc.I(0)));
      add(cu + 'numb', osc.I(0)); add(cu + 'name', osc.S('')); add(cu + 'skip', osc.I(0)); add(cu + 'scene', osc.I(-1)); add(cu + 'bit', osc.I(-1));
      ['miditype', 'midichan', 'midipara1', 'midipara2'].forEach((k) => add(cu + k, osc.I(0)));
    }
    let i = 0;
    for (const m of msgs) {
      this.link.send(m);
      if (++i % 32 === 0) await new Promise((r) => setTimeout(r, 2));
    }
    await new Promise((r) => setTimeout(r, 20));
    this.dirty = true;
    this.log('warn', 'Reset the desk: scenes, snippets and cues deleted, mix back to a new desk');
    this.emit('changed');
    this.emit('position', 0);
  }

  // ---------- keeping the desk across restarts ----------
  async snapshot() {
    const { lines } = await this.captureLines();
    const got = await this.link.queries(SHOW_LEAVES);
    const show = [];
    for (const p of SHOW_LEAVES) { const a = got[p]; if (a && a[0]) show.push([p, a[0].type, a[0].value]); }
    atomicWrite(path.join(this.dir, 'live.scn'), '#4.0# "Live" "Phantom Desk live state" %000000000 1 PhantomDesk\n' + lines.join('\n') + '\n');
    atomicWrite(path.join(this.dir, 'show.json'), JSON.stringify(show));
    this.dirty = false;
    return lines.length;
  }

  // factory is an async function that sets up a fresh desk.
  async restore(factory) {
    const live = path.join(this.dir, 'live.scn');
    if (fs.existsSync(live)) {
      const lines = fs.readFileSync(live, 'utf8').split(/\r?\n/).filter((l) => l.startsWith('/'));
      await this.link.writeLines(lines);
      this.log('info', 'Put back the desk as it was (' + lines.length + ' lines)');
    } else if (factory) {
      await factory(this.link);
      this.log('info', 'Started from a fresh desk');
    }
    const showFile = path.join(this.dir, 'show.json');
    if (fs.existsSync(showFile)) {
      let show = [];
      try { show = JSON.parse(fs.readFileSync(showFile, 'utf8')); } catch (e) { /* ignore */ }
      let i = 0;
      for (const [p, type, value] of show) {
        this.link.send(osc.M(p, [argOf(type, value)]));
        if (++i % 32 === 0) await new Promise((r) => setTimeout(r, 2));
      }
    }
    // Mark the slots that have files as holding data, as the desk shows them.
    for (const s of this.listScenes()) this.link.send(osc.M('/-show/showfile/scene/' + pad3(s.n) + '/hasdata', [osc.I(1)]));
    for (const s of this.listSnippets()) this.link.send(osc.M('/-show/showfile/snippet/' + pad3(s.n) + '/hasdata', [osc.I(1)]));
  }
}

function clean(s) { return String(s || '').replace(/["\n\r]/g, '').slice(0, 31); }

module.exports = Show;
module.exports.snippetPaths = snippetPaths;
module.exports.SNIPPET_PARTS = SNIPPET_PARTS;
