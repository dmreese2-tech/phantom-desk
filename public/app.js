'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const token = new URLSearchParams(location.search).get('token') || '';
  const q = token ? '?token=' + encodeURIComponent(token) : '';
  const api = async (method, path, body) => {
    const r = await fetch(path + q, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // X32 fader position (0..1) to dB, four-segment law.
  function faderDb(f) {
    if (f <= 0) return -Infinity;
    if (f >= 0.5) return f * 40 - 30;
    if (f >= 0.25) return f * 80 - 50;
    if (f >= 0.0625) return f * 160 - 70;
    return f * 480 - 90;
  }
  const dbText = (f) => { const d = faderDb(f); return d === -Infinity ? '-oo' : (d > 0 ? '+' : '') + d.toFixed(1); };
  const meterPct = (lin) => { if (!lin) return 0; const db = 20 * Math.log10(lin); return Math.max(0, Math.min(100, (db + 60) / 60 * 100)); };

  // ---------- status ----------
  async function loadStatus() {
    const s = await api('GET', '/api/status');
    $('deskName').textContent = s.deskName + ' · ' + s.version;
    const emu = $('emu');
    emu.textContent = s.emulator ? 'Desk running' : 'Emulator not answering';
    emu.className = 'pill ' + (s.emulator ? 'ok' : 'bad');
    $('listen').textContent = s.listen.join(', ') || 'no address';
    const t = s.tracks;
    $('tracks').textContent = !t ? '…' : t.kind === 'files' ? t.names.filter(Boolean).length + ' WAV tracks, ' + Math.round(t.seconds) + ' s loop' : 'Built-in test sounds on all 32 inputs';
    const up = s.uptime;
    $('uptime').textContent = up < 3600 ? Math.round(up / 60) + ' min' : (up / 3600).toFixed(1) + ' h';
    $('clients').innerHTML = s.clients.length ? s.clients.map((c) => '<li>' + esc(c.address + ':' + c.port) + ' <span class="muted">via ' + esc(c.via) + ', ' + c.messages + ' messages' + (c.following ? ', following changes' : '') + '</span></li>').join('') : '<li class="muted">None yet</li>';
    $('monitor').value = s.monitor;
    $('playBtn').textContent = s.playing ? 'Pause tracks' : 'Play tracks';
    $('playBtn').dataset.playing = s.playing ? '1' : '0';
  }

  // ---------- show ----------
  async function loadShow() {
    const s = await api('GET', '/api/show');
    $('mode').value = String(['cues', 'scenes', 'snippets'].indexOf(s.mode));
    const pos = s.position;
    $('scenes').innerHTML = s.scenes.map((x) => '<tr class="' + (s.mode === 'scenes' && x.n === pos ? 'current' : '') + '"><td class="mono">' + x.n + '</td><td>' + esc(x.name) + '</td><td class="muted">' + new Date(x.savedAt).toLocaleString() + '</td><td>' +
      '<button class="small" data-recall="' + x.n + '">Recall</button> <a class="small muted" href="/api/scene/' + x.n + '.scn' + q + '">.scn</a> <button class="small" data-del="' + x.n + '">Delete</button></td></tr>').join('') || '<tr><td colspan="4" class="muted">No scenes saved yet</td></tr>';
    $('cues').innerHTML = s.cues.map((c) => '<tr class="' + (s.mode === 'cues' && c.index === pos ? 'current' : '') + '"><td class="mono">' + c.number.toFixed(2) + (c.skip ? ' (skip)' : '') + '</td><td>' + esc(c.name) + '</td><td>' + (c.scene >= 0 ? c.scene : '') + '</td><td>' + (c.snippet >= 0 ? c.snippet : '') + '</td><td>' +
      '<button class="small" data-pos="' + c.index + '">Select</button> <button class="small" data-clear="' + c.index + '">Clear</button></td></tr>').join('') || '<tr><td colspan="5" class="muted">No cues yet</td></tr>';
    $('snippets').innerHTML = s.snippets.map((x) => '<tr class="' + (s.mode === 'snippets' && x.n === pos ? 'current' : '') + '"><td class="mono">' + x.n + '</td><td>' + esc(x.name) + '</td><td class="muted">' + esc(x.parts.join(', ')) + ' on ' + x.strips + ' strips</td><td><button class="small" data-snip="' + x.n + '">Recall</button></td></tr>').join('') || '<tr><td colspan="4" class="muted">No snippets saved yet</td></tr>';
    const list = s.mode === 'scenes' ? s.scenes.map((x) => ({ i: x.n, t: x.n + ' ' + x.name })) : s.mode === 'snippets' ? s.snippets.map((x) => ({ i: x.n, t: x.n + ' ' + x.name })) : s.cues.filter((c) => !c.skip).map((c) => ({ i: c.index, t: c.number.toFixed(2) + ' ' + c.name }));
    const cur = list.find((x) => x.i === pos) || list.find((x) => x.i > pos) || list[0];
    $('nextUp').textContent = cur ? cur.t : 'nothing in the list';
  }

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    try {
      if (b.dataset.recall) await api('POST', '/api/scene/recall', { n: Number(b.dataset.recall) });
      else if (b.dataset.del) { if (confirm('Delete scene ' + b.dataset.del + '?')) await api('POST', '/api/scene/delete', { n: Number(b.dataset.del) }); }
      else if (b.dataset.pos) await api('POST', '/api/position', { index: Number(b.dataset.pos) });
      else if (b.dataset.clear) await api('POST', '/api/cue/clear', { index: Number(b.dataset.clear) });
      else if (b.dataset.snip) await api('POST', '/api/snippet/recall', { n: Number(b.dataset.snip) });
      else return;
      loadShow();
    } catch (err) { alert(err.message); }
  });
  $('goBtn').onclick = () => api('POST', '/api/go').then(loadShow);
  $('nextBtn').onclick = () => api('POST', '/api/next').then(loadShow);
  $('prevBtn').onclick = () => api('POST', '/api/prev').then(loadShow);
  $('undoBtn').onclick = () => api('POST', '/api/undo').then(loadShow);
  $('mode').onchange = () => api('POST', '/api/mode', { mode: Number($('mode').value) }).then(() => setTimeout(loadShow, 100));
  $('saveScene').onsubmit = async (e) => {
    e.preventDefault();
    const n = Number($('sceneN').value);
    if (!Number.isInteger(n) || n < 0 || n > 99) return alert('Pick a scene number from 0 to 99');
    try { await api('POST', '/api/scene/save', { n, name: $('sceneName').value }); loadShow(); } catch (err) { alert(err.message); }
  };
  $('addCue').onsubmit = async (e) => {
    e.preventDefault();
    const index = Number($('cueIndex').value);
    if (!Number.isInteger(index) || index < 0 || index > 99) return alert('Pick a cue slot from 0 to 99');
    const num = (id) => ($(id).value === '' ? -1 : Number($(id).value));
    try { await api('POST', '/api/cue', { index, number: $('cueNumber').value || index + 1, name: $('cueName').value, scene: num('cueScene'), snippet: num('cueSnippet') }); loadShow(); } catch (err) { alert(err.message); }
  };

  // ---------- strips and meters ----------
  let stripEls = [], busEls = [];
  async function loadStrips() {
    const s = await api('GET', '/api/strips');
    const strip = (x, label) => '<div class="strip ' + (x.on ? '' : 'muted-ch') + (x.solo ? ' solo' : '') + '"><div class="nm">' + esc(x.name || label) + '</div><div class="meter"><i></i></div><div class="db">' + dbText(x.fader) + '</div></div>';
    $('strips').innerHTML = s.channels.map((c) => strip(c, 'Ch ' + c.n)).join('');
    $('buses').innerHTML = s.buses.map((b) => strip(b, 'Bus ' + b.n)).join('') + s.dcas.map((d) => strip(d, 'DCA ' + d.n)).join('') + strip({ name: 'Main LR', on: s.main.on, fader: s.main.fader }, 'Main');
    stripEls = Array.from($('strips').querySelectorAll('.meter i'));
    busEls = Array.from($('buses').querySelectorAll('.meter i'));
  }
  function showLevels(lv) {
    lv.chOut.forEach((v, i) => { if (stripEls[i]) stripEls[i].style.height = meterPct(Math.max(v, lv.chIn[i] * 0.3)) + '%'; });
    lv.bus.forEach((v, i) => { if (busEls[i]) busEls[i].style.height = meterPct(v) + '%'; });
    if (busEls[24]) busEls[24].style.height = meterPct(Math.max(lv.main[0], lv.main[1])) + '%';
    $('mL').style.width = meterPct(lv.main[0]) + '%';
    $('mR').style.width = meterPct(lv.main[1]) + '%';
  }

  // ---------- log ----------
  function addLog(e) {
    const li = document.createElement('li');
    li.className = e.level;
    li.textContent = new Date(e.t).toLocaleTimeString() + '  ' + e.text;
    const log = $('log');
    log.prepend(li);
    while (log.children.length > 200) log.lastChild.remove();
  }

  // ---------- listening ----------
  let ctx = null, gain = null, playHead = 0, listening = false, sampleRate = 48000;
  function playPcm(buf) {
    if (!ctx) return;
    const pcm = new Int16Array(buf);
    const frames = pcm.length / 2;
    const ab = ctx.createBuffer(2, frames, sampleRate);
    const L = ab.getChannelData(0), R = ab.getChannelData(1);
    for (let i = 0; i < frames; i++) { L[i] = pcm[2 * i] / 32768; R[i] = pcm[2 * i + 1] / 32768; }
    const src = ctx.createBufferSource();
    src.buffer = ab; src.connect(gain);
    const now = ctx.currentTime;
    if (playHead < now + 0.05 || playHead > now + 0.6) playHead = now + 0.15; // catch up or resync
    src.start(playHead);
    playHead += ab.duration;
  }
  $('listenBtn').onclick = () => {
    listening = !listening;
    if (listening && !ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate });
      gain = ctx.createGain(); gain.gain.value = Number($('vol').value); gain.connect(ctx.destination);
    }
    if (ctx) (listening ? ctx.resume() : ctx.suspend());
    $('listenBtn').textContent = listening ? 'Stop listening' : 'Listen';
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'listen', on: listening }));
  };
  $('vol').oninput = () => { if (gain) gain.gain.value = Number($('vol').value); };
  $('monitor').onchange = () => api('POST', '/api/monitor', { mode: $('monitor').value });
  $('playBtn').onclick = () => api('POST', '/api/transport', { playing: $('playBtn').dataset.playing !== '1' }).then(loadStatus);
  $('restartBtn').onclick = () => api('POST', '/api/transport', { playing: true, restart: true }).then(loadStatus);
  $('resetBtn').onclick = async () => {
    if (!confirm('Reset Phantom Desk? This deletes every stored scene, snippet and cue and sets the mix back to a new desk. It can\u2019t be undone.')) return;
    const b = $('resetBtn'); b.disabled = true; b.textContent = 'Resetting\u2026';
    try { await api('POST', '/api/reset', { confirm: 'RESET' }); b.textContent = 'Reset done'; }
    catch (e) { b.textContent = 'Reset failed: ' + e.message; }
    setTimeout(() => { b.disabled = false; b.textContent = 'Reset Phantom Desk'; }, 3000);
  };
  $('reloadBtn').onclick = () => api('POST', '/api/tracks/reload').then(() => setTimeout(loadStatus, 1500));

  // ---------- live updates ----------
  let ws = null, stripTimer = null, showTimer = null;
  function connect() {
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws' + q);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => { if (listening) ws.send(JSON.stringify({ type: 'listen', on: true })); };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') { if (listening) playPcm(ev.data); return; }
      const m = JSON.parse(ev.data);
      if (m.type === 'hello') sampleRate = m.sampleRate;
      else if (m.type === 'levels') showLevels(m.levels);
      else if (m.type === 'log') addLog(m.entry);
      else if (m.type === 'show') { clearTimeout(showTimer); showTimer = setTimeout(loadShow, 150); }
      else if (m.type === 'strips') { clearTimeout(stripTimer); stripTimer = setTimeout(loadStrips, 250); }
      else if (m.type === 'clients') loadStatus();
    };
    ws.onclose = () => setTimeout(connect, 2000);
  }

  (async () => {
    try {
      await Promise.all([loadStatus(), loadShow(), loadStrips()]);
      (await api('GET', '/api/log')).forEach(addLog);
    } catch (e) { addLog({ t: new Date().toISOString(), level: 'warn', text: 'Could not reach Phantom Desk: ' + e.message }); }
    connect();
    setInterval(loadStatus, 10000);
  })();
})();
