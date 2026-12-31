'use strict';
// The monitor page: status, clients, meters, scenes and cues with GO, and
// a live listen to the mix in the browser.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PUBLIC = path.join(__dirname, '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };

function startWeb(desk, cfg) {
  const token = cfg.httpToken || '';
  const allowed = (req) => {
    if (!token) return true;
    const u = new URL(req.url, 'http://x');
    return u.searchParams.get('token') === token || req.headers['x-phantom-token'] === token;
  };

  const readBody = (req) => new Promise((resolve) => {
    let s = '';
    req.on('data', (d) => { s += d; if (s.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { resolve({}); } });
  });
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const int = (x) => { const n = Number(x); return Number.isInteger(n) ? n : NaN; };

  const api = {
    'GET /api/status': async () => desk.status(),
    'GET /api/strips': async () => desk.strips(),
    'GET /api/show': async () => desk.showInfo(),
    'GET /api/log': async () => desk.logLines.slice(-150),
    'POST /api/go': async () => desk.go('web page'),
    'POST /api/next': async () => desk.show.step(1),
    'POST /api/prev': async () => desk.show.step(-1),
    'POST /api/undo': async () => desk.undo('web page'),
    'POST /api/position': async (b) => { desk.show.setPosition(int(b.index)); return {}; },
    'POST /api/mode': async (b) => {
      const m = int(b.mode);
      if (![0, 1, 2].includes(m)) throw new Error('mode is 0 (cues), 1 (scenes) or 2 (snippets)');
      desk.control.send({ path: '/-prefs/show_control', args: [{ type: 'i', value: m }] });
      desk.dirty = true;
      return {};
    },
    'POST /api/scene/save': async (b) => {
      const n = int(b.n);
      const r = await desk.show.serial(() => desk.show.saveScene(n, b.name || '', b.note || ''));
      // Keep the desk's own scene list in step, as /save does on a real X32.
      desk.control.send({ path: '/save', args: [{ type: 's', value: 'scene' }, { type: 'i', value: n }, { type: 's', value: String(b.name || '') }, { type: 's', value: String(b.note || '') }] });
      return r;
    },
    'POST /api/scene/recall': async (b) => ({ ok: await desk.show.serial(() => desk.show.recallScene(int(b.n), 'web page')) }),
    'POST /api/scene/delete': async (b) => { desk.show.deleteScene(int(b.n)); return {}; },
    'POST /api/snippet/recall': async (b) => ({ ok: await desk.show.serial(() => desk.show.recallSnippet(int(b.n), 'web page')) }),
    'POST /api/cue': async (b) => { await desk.show.setCue(int(b.index), b); return {}; },
    'POST /api/cue/clear': async (b) => { await desk.show.clearCue(int(b.index)); return {}; },
    'POST /api/monitor': async (b) => { desk.engine.setMonitor(String(b.mode || 'auto')); return {}; },
    'POST /api/transport': async (b) => { desk.engine.transport(b.playing !== false, !!b.restart); return {}; },
    'POST /api/tracks/reload': async () => { desk.engine.reload(); return {}; },
    'POST /api/snapshot': async () => { await desk.maybeSnapshot(true); return {}; },
    'POST /api/reset': async (b) => {
      if (b.confirm !== 'RESET') throw new Error('Send {"confirm": "RESET"} to reset the desk');
      await desk.reset('the web page');
      return {};
    }
  };

  const server = http.createServer(async (req, res) => {
    if (!allowed(req)) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('Add ?token=... to the address'); return; }
    const u = new URL(req.url, 'http://x');
    const key = req.method + ' ' + u.pathname;
    if (api[key]) {
      try { json(res, 200, (await api[key](req.method === 'POST' ? await readBody(req) : {})) || {}); }
      catch (e) { json(res, 400, { error: e.message }); }
      return;
    }
    const scn = /^\/api\/scene\/(\d{1,2})\.scn$/.exec(u.pathname);
    if (req.method === 'GET' && scn) {
      const f = desk.show.sceneFile(Number(scn[1]));
      if (!fs.existsSync(f)) { res.writeHead(404); res.end('No such scene'); return; }
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="phantom-scene-' + scn[1] + '.scn"' });
      fs.createReadStream(f).pipe(res);
      return;
    }
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    let file = path.normalize(path.join(PUBLIC, u.pathname === '/' ? 'index.html' : u.pathname));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });

  const wss = new WebSocketServer({ server, path: '/ws', verifyClient: (info) => allowed(info.req) });
  const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
  const all = (obj) => { const s = JSON.stringify(obj); for (const ws of wss.clients) if (ws.readyState === 1) ws.send(s); };
  wss.on('connection', (ws) => {
    ws.listen = false;
    send(ws, { type: 'hello', sampleRate: cfg.sampleRate });
    ws.on('message', (d, isBinary) => {
      if (isBinary) return;
      let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
      if (m.type === 'listen') ws.listen = !!m.on;
    });
  });

  // Sound goes out in 40 ms packets to the pages that are listening.
  let pending = [], pendingLen = 0;
  desk.engine.on('pcm', (pcm) => {
    let any = false;
    for (const ws of wss.clients) if (ws.listen) { any = true; break; }
    if (!any) { pending = []; pendingLen = 0; return; }
    pending.push(pcm); pendingLen += pcm.length;
    if (pendingLen < (cfg.sampleRate / 25) * 2) return;
    const out = Buffer.alloc(pendingLen * 2);
    let o = 0;
    for (const p of pending) { Buffer.from(p.buffer, p.byteOffset, p.byteLength).copy(out, o); o += p.byteLength; }
    pending = []; pendingLen = 0;
    for (const ws of wss.clients) if (ws.listen && ws.readyState === 1 && ws.bufferedAmount < 256000) ws.send(out);
  });
  let lvTick = 0;
  desk.engine.on('levels', (lv) => { if (++lvTick % 2 === 0) all({ type: 'levels', levels: lv }); });
  desk.on('log', (e) => all({ type: 'log', entry: e }));
  desk.on('show', () => all({ type: 'show' }));
  desk.on('clients', () => all({ type: 'clients' }));
  desk.state.on('change', (p) => { if (/\/(config\/name|mix\/(on|fader))$|solosw|\/dca\/\d\/(on|fader)$/.test(p)) all({ type: 'strips' }); });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.httpPort, cfg.httpHost, () => { desk.log('info', 'Monitor page on http://' + (cfg.httpHost === '0.0.0.0' ? '<server address>' : cfg.httpHost) + ':' + cfg.httpPort + '/'); resolve(server); });
  });
}

module.exports = startWeb;
