/* Multi-camera: extra cameras run their own detector + door line; every crossing is merged into one feed. */
(function () {
  var $ = function (i) { return document.getElementById(i); };
  var PW = 160, PH = 90, W = 2000, mode = 'same', merged = [], cams = [], nextCam = 2;
  var cn = function (c) { return 'Cam ' + c; };
  function totals() {
    var i = 0, o = 0;
    merged.forEach(function (m) { if (m.dir === 'IN') i++; else o++; });
    return { in: i, out: o };
  }
  function render() {
    var ul = $('log'), t = totals();
    $('countIn').textContent = t.in; $('countOut').textContent = t.out;
    $('countRoom').textContent = Math.max(0, t.in - t.out);
    if (!merged.length) { ul.innerHTML = '<li class="empty">No events yet</li>'; return; }
    ul.innerHTML = merged.slice(-50).reverse().map(function (m) {
      return '<li class="' + m.dir.toLowerCase() + '"><b>' + m.dir + '</b><span>' + m.cams.map(cn).join(' + ') + (m.cams.length > 1 ? ' \u2713' : '') + '</span><span>' + m.time + '</span></li>';
    }).join('');
  }
  function add(cam, dir, time) {
    var now = performance.now();
    if (mode === 'same') {
      for (var i = merged.length - 1; i >= 0 && now - merged[i].t < W; i--) {
        var m = merged[i];
        if (m.dir === dir && m.cams.indexOf(cam) < 0) { m.cams.push(cam); render(); return; }
      }
    }
    merged.push({ t: now, dir: dir, cams: [cam], time: time });
    render();
  }
  function tiles() {
    cams.forEach(function (c) { c.countEl.textContent = 'IN ' + c.in + ' \u00b7 OUT ' + c.out; });
  }
  function reset() {
    merged = [];
    cams.forEach(function (c) { c.cnt.reset(); c.in = 0; c.out = 0; c.trk = new Tracker(); c.heat.fill(0); c.heatMax = 1; c.floorHeat.fill(0); c.floorMax = 1; });
    tiles(); render();
  }
  window.PegusesMerge = { add: add, render: render, totals: totals, reset: reset, list: function () { return merged; }, cameras: function () { return cams.length + 1; } };
  $('exportCsv').onclick = function () {
    var rows = ['time,direction,cameras,confirmed_by_multiple'];
    merged.forEach(function (m) { rows.push(m.time + ',' + m.dir + ',' + m.cams.map(cn).join('+') + ',' + (m.cams.length > 1)); });
    window.PegusesShare.show('Events (CSV, all cameras merged)', rows.join('\n'));
  };

  var card = document.createElement('div');
  card.className = 'card'; card.id = 'camsCard';
  card.innerHTML = '<h2>Cameras <button id="camAdd" class="small">Add camera</button></h2>' +
    '<div class="row"><label class="field">Merge mode<select id="mergeMode"><option value="same">Same door, different angles (remove duplicates)</option><option value="add">Different doors (add together)</option></select></label>' +
    '<label class="slider">Match window <output id="mergeWinOut">2.0</output> s<input id="mergeWin" type="range" min="5" max="60" value="20"></label></div>' +
    '<p class="note">Camera 1 is the main view above. Add more cameras, draw each one\u2019s own door line, and all crossings feed the same IN / OUT / IN ROOM counters and event list. In \u201cSame door\u201d mode, a crossing seen by two cameras within the match window counts once and is marked \u2713.</p>' +
    '<div class="camgrid" id="camGrid"></div>';
  var lower = $('lower'); lower.parentNode.insertBefore(card, lower);
  $('mergeMode').onchange = function () { mode = this.value; };
  $('mergeWin').oninput = function () { W = +this.value * 100; $('mergeWinOut').textContent = (W / 1000).toFixed(1); };
  $('camAdd').onclick = addCam;

  async function fillSel(c) {
    try {
      var devs = (await navigator.mediaDevices.enumerateDevices()).filter(function (d) { return d.kind === 'videoinput'; });
      c.sel.innerHTML = '';
      devs.forEach(function (d, i) {
        var o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || ('Camera ' + (i + 1)); c.sel.appendChild(o);
      });
      if (!devs.length) c.sel.innerHTML = '<option>No camera found</option>';
      else c.sel.selectedIndex = Math.min(cams.indexOf(c) + 1, devs.length - 1);
    } catch (e) { /* ignore */ }
  }
  function setLive(c, on) { c.tag.className = 'tag' + (on ? ' on' : ''); c.tag.textContent = on ? 'LIVE' : 'OFFLINE'; }
  function stop(c) {
    if (c.stream) c.stream.getTracks().forEach(function (t) { t.stop(); });
    if (c.url) URL.revokeObjectURL(c.url);
    if (c.img) { c.img.onload = c.img.onerror = null; c.img.removeAttribute('src'); c.img = null; }   // ends the network stream
    c.stream = null; c.url = null; c.video.srcObject = null; c.video.removeAttribute('src'); setLive(c, false);
  }
  // network camera: an MJPEG (or snapshot) http address, or rtsp:// in the desktop app, which
  // converts it and serves it from its own origin so the page may read the pixels
  var DESKTOP = location.protocol === 'app:';
  function startNet(c, url) {
    stop(c);
    if (!/^(https?|rtsp|rtsps):\/\//i.test(url)) { c.note.textContent = 'Use an address that starts with rtsp://, http:// or https://.'; return; }
    if (/^rtsps?:/i.test(url) && !DESKTOP) { c.note.textContent = 'RTSP cameras work only in the desktop app. In a browser, use the camera\u2019s HTTP (MJPEG) address.'; return; }
    var img = new Image(); c.img = img;
    if (!DESKTOP) img.crossOrigin = 'anonymous';
    c.note.textContent = 'Connecting\u2026';
    img.onload = function () {
      if (c.img !== img) return;
      try { c.pctx.drawImage(img, 0, 0, 1, 1); c.pctx.getImageData(0, 0, 1, 1); }
      catch (e) { stop(c); c.note.textContent = 'This camera doesn\u2019t allow web pages to read its picture. Use the desktop app for it.'; return; }
      c.det = new Detector(PW, PH); c.trk = new Tracker();   // an MJPEG stream loads once, on its first frame
      setLive(c, true);
      c.note.textContent = c.line ? 'Running.' : 'Click door point 1, point 2, then a point inside the room.';
    };
    img.onerror = function () { if (c.img === img) { stop(c); c.note.textContent = 'Could not connect. Check the address, user name and password, and that this computer can reach the camera.' +
      (DESKTOP ? '' : ' Many cameras also block web pages from reading them; the desktop app works around that.'); } };
    img.src = DESKTOP ? 'app://peguses/cam?u=' + encodeURIComponent(url) : url;
    try { localStorage.setItem('cam-url-' + c.id, url.replace(/\/\/[^/@]*@/, '//')); } catch (e) { /* ignore */ }   // remembered without user name and password
  }
  async function start(c) {
    var url = c.urlIn.value.trim();
    if (url) { startNet(c, url); return; }
    try {
      stop(c);
      var id = c.sel.value;
      c.stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: id ? { exact: id } : undefined, width: { ideal: 640 }, height: { ideal: 360 } }, audio: false });
      c.video.srcObject = c.stream; await c.video.play();
      c.det = new Detector(PW, PH); c.trk = new Tracker(); setLive(c, true);
      c.note.textContent = c.line ? 'Running.' : 'Click door point 1, point 2, then a point inside the room.';
    } catch (e) { c.note.textContent = 'Could not start: ' + e.message; }
  }
  async function loadFile(c, f) {
    if (!f) return;
    try {
      stop(c); c.url = URL.createObjectURL(f); c.video.src = c.url; c.video.loop = true; await c.video.play();
      c.det = new Detector(PW, PH); c.trk = new Tracker(); setLive(c, true);
    } catch (e) { c.note.textContent = 'Could not play video: ' + e.message; }
  }
  function addCam() {
    var c = { id: nextCam++, det: new Detector(PW, PH), trk: new Tracker(), cnt: new LineCounter(), frame: 0, last: 0, line: null, clicks: [], stream: null, url: null, in: 0, out: 0, mode: 'line', surfClicks: [], surfNorm: null, surface: null, heat: new Float32Array(PW * PH), heatMax: 1, floorHeat: new Float32Array(Surface.GRID * Surface.GRID), floorMax: 1 };
    c.video = document.createElement('video'); c.video.muted = true; c.video.playsInline = true;
    c.proc = document.createElement('canvas'); c.proc.width = PW; c.proc.height = PH;
    c.pctx = c.proc.getContext('2d', { willReadFrequently: true });
    var el = document.createElement('div'); el.className = 'camtile';
    el.innerHTML = '<div class="camwrap"><span class="tag">OFFLINE</span><canvas width="320" height="180"></canvas></div>' +
      '<div class="camrow"><b>' + cn(c.id) + '</b><span class="camcount">IN 0 \u00b7 OUT 0</span></div>' +
      '<select></select>' +
      '<input class="camurl" type="text" placeholder="Network camera address (optional): rtsp://\u2026 or http://\u2026" spellcheck="false">' +
      '<div class="row"><button class="camsurf">Surface</button><button class="camsurfx">Clear</button><label class="check"><input class="camheat" type="checkbox" checked> Heat</label></div>' +
      '<div class="row dims"><label>Width (m)<input class="camw" type="number" min="0.5" step="0.1" value="4"></label><label>Depth (m)<input class="camd" type="number" min="0.5" step="0.1" value="3"></label></div>' +
      '<canvas class="camfloor" width="240" height="180" hidden></canvas><p class="note camstat"></p>' +
      '<div class="row"><button class="camstart primary">Start</button><button class="camline">Door line</button><label class="btn">Video<input class="camfile" type="file" accept="video/*" hidden></label><button class="camrm">\u2715</button></div>' +
      '<p class="note camnote">Start the camera, then click door point 1, point 2 and a point inside the room.</p>';
    c.el = el; c.cv = el.querySelector('canvas'); c.ctx = c.cv.getContext('2d');
    c.tag = el.querySelector('.tag'); c.countEl = el.querySelector('.camcount'); c.note = el.querySelector('.camnote'); c.sel = el.querySelector('select');
    c.urlIn = el.querySelector('.camurl');
    try { c.urlIn.value = localStorage.getItem('cam-url-' + c.id) || ''; } catch (e) { /* ignore */ }
    c.fcv = el.querySelector('.camfloor'); c.stat = el.querySelector('.camstat'); c.heatOn = el.querySelector('.camheat'); c.dw = el.querySelector('.camw'); c.dd = el.querySelector('.camd');
    el.querySelector('.camsurf').onclick = function () { c.surfClicks = []; c.surfNorm = null; c.surface = null; c.fcv.hidden = true; c.mode = 'surface'; c.note.textContent = 'Click the 4 corners of a floor area, then set its real width and depth in metres.'; };
    el.querySelector('.camsurfx').onclick = function () { c.surfClicks = []; c.surfNorm = null; c.surface = null; c.fcv.hidden = true; if (c.mode === 'surface') c.mode = null; };
    c.dw.oninput = c.dd.oninput = function () { if (c.surfNorm) buildSurf(c); };
    cams.push(c); $('camGrid').appendChild(el); fillSel(c);
    el.querySelector('.camstart').onclick = function () { start(c); };
    el.querySelector('.camline').onclick = function () { c.clicks = []; c.line = null; c.cnt.line = null; c.mode = 'line'; c.note.textContent = 'Click door point 1, point 2, then a point inside the room.'; };
    el.querySelector('.camfile').onchange = function (e) { loadFile(c, e.target.files[0]); };
    el.querySelector('.camrm').onclick = function () { stop(c); el.remove(); cams.splice(cams.indexOf(c), 1); };
    c.cv.onclick = function (e) {
      var r = c.cv.getBoundingClientRect(), p = [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
      if (c.mode === 'surface') {
        c.surfClicks.push(p);
        if (c.surfClicks.length === 4) { c.surfNorm = Surface.order(c.surfClicks); c.surfClicks = []; c.mode = null; buildSurf(c); }
        return;
      }
      if (c.mode !== 'line' || c.line) return;
      c.clicks.push(p);
      if (c.clicks.length === 3) {
        c.mode = null;
        var k = c.clicks; c.line = { a: k[0], b: k[1], inside: k[2] };
        c.cnt.setLine([k[0][0] * PW, k[0][1] * PH], [k[1][0] * PW, k[1][1] * PH], [k[2][0] * PW, k[2][1] * PH]);
        c.note.textContent = 'Door line set. Counting.';
      }
    };
  }
  function jetc(t) {
    var f = function (v) { return Math.max(0, Math.min(1, v)); };
    return [255 * f(1.5 - Math.abs(4 * t - 3)), 255 * f(1.5 - Math.abs(4 * t - 2)), 255 * f(1.5 - Math.abs(4 * t - 1))];
  }
  function buildSurf(c) {
    var W = +c.dw.value || 4, D = +c.dd.value || 3;
    if (c.surfNorm) {
      c.surface = new Surface(c.surfNorm.map(function (p) { return [p[0] * PW, p[1] * PH]; }), W, D);
      if (!c.surface.valid) { c.surface = null; c.surfNorm = null; c.note.textContent = 'That is not a valid floor area. Try again.'; }
    } else c.surface = null;
    c.fcv.hidden = !c.surface;
    if (c.surface) {
      c.fcv.height = Math.max(80, Math.min(300, Math.round(240 * D / W))); c.floorHeat.fill(0); c.floorMax = 1;
      c.note.textContent = 'Floor surface set. Width = far edge, depth = left edge.';
    }
  }
  function heatDraw(c) {
    if (!c.hc) { c.hc = document.createElement('canvas'); c.hc.width = PW; c.hc.height = PH; c.hx = c.hc.getContext('2d'); }
    var img = c.hx.createImageData(PW, PH), x = c.ctx, w = c.cv.width, h = c.cv.height;
    for (var i = 0; i < c.heat.length; i++) {
      var t = Math.min(1, c.heat[i] / c.heatMax);
      if (t < 0.04) continue;
      var q = jetc(t);
      img.data[i * 4] = q[0]; img.data[i * 4 + 1] = q[1]; img.data[i * 4 + 2] = q[2]; img.data[i * 4 + 3] = Math.min(255, t * 280);
    }
    c.hx.putImageData(img, 0, 0);
    x.save();
    if (c.surfNorm) { x.beginPath(); c.surfNorm.forEach(function (p, i) { if (i) x.lineTo(p[0] * w, p[1] * h); else x.moveTo(p[0] * w, p[1] * h); }); x.closePath(); x.clip(); }
    x.globalAlpha = 0.55; x.drawImage(c.hc, 0, 0, w, h); x.restore();
  }
  function surfDraw(c) {
    var x = c.ctx, w = c.cv.width, h = c.cv.height, pts = c.surfNorm || c.surfClicks;
    if (!pts.length) return;
    var path = function () { pts.forEach(function (p, i) { if (i) x.lineTo(p[0] * w, p[1] * h); else x.moveTo(p[0] * w, p[1] * h); }); };
    if (c.surfNorm) { x.save(); x.fillStyle = 'rgba(0,0,0,0.35)'; x.beginPath(); x.rect(0, 0, w, h); path(); x.closePath(); x.fill('evenodd'); x.restore(); }
    x.strokeStyle = '#4dd0ff'; x.lineWidth = 2; x.beginPath(); path(); if (c.surfNorm) x.closePath(); x.stroke();
    x.fillStyle = '#4dd0ff'; pts.forEach(function (p) { x.fillRect(p[0] * w - 4, p[1] * h - 4, 8, 8); });
  }
  function floorDraw(c, tracks) {
    if (!c.surface || !c.surface.valid) return;
    var cv = c.fcv, f = cv.getContext('2d'), cw = cv.width, ch = cv.height, G = Surface.GRID;
    f.fillStyle = '#0b0f14'; f.fillRect(0, 0, cw, ch);
    for (var j = 0; j < G; j++) for (var i = 0; i < G; i++) {
      var t = Math.min(1, c.floorHeat[j * G + i] / c.floorMax);
      if (t < 0.04) continue;
      var q = jetc(t);
      f.fillStyle = 'rgba(' + (q[0] | 0) + ',' + (q[1] | 0) + ',' + (q[2] | 0) + ',' + Math.min(1, t * 1.4) + ')';
      f.fillRect(i * cw / G, j * ch / G, cw / G + 0.5, ch / G + 0.5);
    }
    f.strokeStyle = '#4dd0ff'; f.lineWidth = 2; f.strokeRect(1, 1, cw - 2, ch - 2);
    tracks.forEach(function (t) {
      var uv = c.surface.toFloor(t.pt);
      if (uv[0] < -0.05 || uv[0] > 1.05 || uv[1] < -0.05 || uv[1] > 1.05) return;
      f.fillStyle = '#3fb950'; f.strokeStyle = '#fff'; f.lineWidth = 1.5;
      f.beginPath(); f.arc(uv[0] * cw, uv[1] * ch, 5, 0, 7); f.fill(); f.stroke();
    });
  }
  $('resetHeat').addEventListener('click', function () {
    cams.forEach(function (c) { c.heat.fill(0); c.heatMax = 1; c.floorHeat.fill(0); c.floorMax = 1; });
  });
  function draw(c, tracks) {
    var x = c.ctx, w = c.cv.width, h = c.cv.height, k = w / PW;
    x.drawImage(c.img || c.video, 0, 0, w, h);
    if (c.heatOn.checked) heatDraw(c);
    surfDraw(c);
    var pts = c.line ? [c.line.a, c.line.b, c.line.inside] : c.clicks;
    pts.forEach(function (p, i) { x.fillStyle = i < 2 ? '#ffd866' : '#ff66ff'; x.beginPath(); x.arc(p[0] * w, p[1] * h, 4, 0, 7); x.fill(); });
    if (pts.length >= 2) { x.strokeStyle = '#ffd866'; x.lineWidth = 2; x.beginPath(); x.moveTo(pts[0][0] * w, pts[0][1] * h); x.lineTo(pts[1][0] * w, pts[1][1] * h); x.stroke(); }
    x.lineWidth = 2; x.strokeStyle = '#3fb950'; x.font = 'bold 11px system-ui'; x.fillStyle = '#3fb950';
    (tracks || []).forEach(function (t) { x.strokeRect(t.box[0] * k, t.box[1] * k, t.box[2] * k, t.box[3] * k); x.fillText(window.PegusesPeople ? PegusesPeople.label(c.id, t.id) : '#' + t.id, t.box[0] * k, t.box[1] * k - 3); });
  }
  function step(c) {
    var v = c.img || c.video;
    if (c.img ? !c.img.naturalWidth || c.tag.textContent !== 'LIVE' : v.readyState < 2 || v.paused) return;
    var now = performance.now();
    if (now - c.last < 66) return;
    c.last = now;
    c.pctx.drawImage(v, 0, 0, PW, PH);
    var res = c.det.process(c.pctx.getImageData(0, 0, PW, PH).data, { threshold: +$('thr').value, minArea: +$('minArea').value });
    var dets = res.dets;
    if (c.surface && $('ignoreOutside').checked) dets = dets.filter(function (d) { return c.surface.inside(d.pt); });
    var tracks = c.trk.update(dets, PH);
    c.frame++;
    if (window.PegusesPeople) PegusesPeople.update(c.id, tracks, c.frame, v, new Date().toLocaleTimeString());
    for (var i = 0; i < c.heat.length; i++) { c.heat[i] = c.heat[i] * 0.998 + res.mask[i]; if (c.heat[i] > c.heatMax) c.heatMax = c.heat[i]; }
    var zone = null, inZone = null;
    if (c.surface && !res.warming) {
      zone = c.surface.measure(res.mask, PW, PH);
      for (var m = 0; m < c.floorHeat.length; m++) { c.floorHeat[m] = c.floorHeat[m] * 0.998 + zone.cells[m]; if (c.floorHeat[m] > c.floorMax) c.floorMax = c.floorHeat[m]; }
    }
    if (c.surface) inZone = tracks.filter(function (t) { return c.surface.inside(t.pt); }).length;
    c.stat.textContent = 'Activity ' + (zone ? zone.frac * 100 : res.activity).toFixed(1) + '%' + (inZone === null ? '' : ' \u00b7 In zone ' + inZone) + (c.surface ? ' \u00b7 ' + (c.surface.widthM * c.surface.depthM).toFixed(1) + ' m\u00b2' : '');
    var evs = c.cnt.update(tracks, c.frame);
    draw(c, tracks);
    floorDraw(c, tracks);
    if (evs.length) {
      var time = new Date().toLocaleTimeString();
      evs.forEach(function (e) { if (e.dir === 'IN') c.in++; else c.out++; add(c.id, e.dir, time); });
      tiles();
    }
  }
  (function tick() { requestAnimationFrame(tick); cams.forEach(step); })();
  render();
})();
