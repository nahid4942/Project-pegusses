/* Bag counter: motion detection + tracking + a counting line, tuned for a conveyor / processing line. */
(function () {
  var $ = function (i) { return document.getElementById(i); };
  var PW = 240, PH = 135, FRAME_MS = 50, SPD = { 1: 18, 2: 35, 3: 60 }, SPDN = { 1: 'Slow', 2: 'Medium', 3: 'Fast' };
  var video = document.createElement('video'); video.muted = true; video.playsInline = true;
  var proc = document.createElement('canvas'); proc.width = PW; proc.height = PH;
  var pctx = proc.getContext('2d', { willReadFrequently: true });
  var cv = $('bgView'), ctx = cv.getContext('2d');
  var stream = null, fileUrl = null, running = false, last = 0, frame = 0, mode = 'line', ac = null;
  var det = new Detector(PW, PH), trk = new Tracker(SPD[2], 20), cnt = new LineCounter();
  var lineN = null, lineClicks = [], roi = null, roiClicks = [], teachClicks = [], models = [], counted = {}, maskOn = false;
  var mcv = (function () { var c = document.createElement('canvas'); c.width = PW; c.height = PH; return c; })();
  var total = 0, batch = 0, done = 0, back = 0, log = [], stamps = [], buckets = {}, sizes = [], flash = {}, bannerT = 0;

  function median(a) { var s = a.slice().sort(function (x, y) { return x - y; }); return s[s.length >> 1]; }
  function beep() {
    try {
      ac = ac || new (window.AudioContext || window.webkitAudioContext)();
      var o = ac.createOscillator(), g = ac.createGain(); o.frequency.value = 880; g.gain.value = 0.15;
      o.connect(g); g.connect(ac.destination); o.start(); o.stop(ac.currentTime + 0.25);
    } catch (e) { /* ignore */ }
  }
  function setState(s, on) {
    $('bgState').textContent = s; $('bgTag').textContent = on ? 'LIVE' : 'OFFLINE'; $('bgTag').style.background = on ? '#1f9d55' : '#666';
    if (on) $('status').textContent = 'Counting bags';
  }

  /* ---- counting ---- */
  function addBags(n, id, dir) {
    var now = performance.now(), tg = +$('bgTarget').value || 0;
    total += n; batch += n; stamps.push({ t: now, n: n });
    var key = Math.floor(Date.now() / 60000); buckets[key] = (buckets[key] || 0) + n;
    var time = new Date().toLocaleTimeString();
    log.push({ time: time, n: n, no: total, batch: done + 1, dir: dir });
    flash[id] = now; $('bgLast').textContent = time;
    while (tg > 0 && batch >= tg) {
      batch -= tg; done++;
      var b = $('bgBanner'); b.textContent = 'Batch ' + done + ' complete \u00b7 ' + tg + ' bags'; b.hidden = false;
      clearTimeout(bannerT); bannerT = setTimeout(function () { b.hidden = true; }, 3500); beep();
    }
    ui();
  }
  function handle(e, tracks) {
    if (e.dir === 'OUT') { back++; if (!$('bgBoth').checked) { ui(); return; } }
    if (counted[e.id]) return; counted[e.id] = 1;
    var t = null; tracks.forEach(function (x) { if (x.id === e.id) t = x; });
    var n = 1, a = t ? t.box[2] * t.box[3] : 0;
    if ($('bgSplit').checked && a) {
      if (sizes.length >= 5 && a > 1.6 * median(sizes)) n = Math.max(2, Math.round(a / median(sizes)));
      else { sizes.push(a); if (sizes.length > 25) sizes.shift(); }
    }
    addBags(n, e.id, e.dir);
  }
  function colourMask(rgba, out, mm) {
    var n = PW * PH, k = models.length;
    for (var i = 0, j = 0; i < n; i++, j += 4) {
      var R = rgba[j], G = rgba[j + 1], B = rgba[j + 2], hit = 0;
      var Y = 0.299 * R + 0.587 * G + 0.114 * B, Cb = -0.1687 * R - 0.3313 * G + 0.5 * B + 128, Cr = 0.5 * R - 0.4187 * G - 0.0813 * B + 128;
      for (var q = 0; q < k; q++) {
        var m = models[q];
        if (Math.abs(Y - m.y) <= m.ty && Math.abs(Cb - m.cb) <= m.tc && Math.abs(Cr - m.cr) <= m.tc) { hit = 1; break; }
      }
      out[i] = hit && (!mm || mm[i]) ? 1 : 0;
    }
  }
  function updateModels() {
    var t = +$('bgTol').value;
    models.forEach(function (m) { m.ty = Math.max(t * 1.4, 2.5 * m.sy); m.tc = Math.max(t * 0.8, 2.5 * m.sc); });
    $('bgModels').innerHTML = models.length ? models.map(function (m, i) {
      return '<span class="swatch" data-i="' + i + '" title="Click to remove" style="background:rgb(' + m.rgb.join(',') + ')"></span>';
    }).join('') : '<span class="note">No bag colours learned yet</span>';
  }
  function teach(a, b) {
    pctx.drawImage(video, 0, 0, PW, PH);
    var d = pctx.getImageData(0, 0, PW, PH).data;
    var x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) * PW)), x1 = Math.min(PW - 1, Math.ceil(Math.max(a[0], b[0]) * PW));
    var y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) * PH)), y1 = Math.min(PH - 1, Math.ceil(Math.max(a[1], b[1]) * PH));
    var n = 0, sR = 0, sG = 0, sB = 0, sY = 0, sY2 = 0, sB1 = 0, sB2 = 0, sR1 = 0, sR2 = 0;
    for (var y = y0; y <= y1; y++) for (var x = x0; x <= x1; x++) {
      var j = (y * PW + x) * 4, R = d[j], G = d[j + 1], B = d[j + 2];
      var Y = 0.299 * R + 0.587 * G + 0.114 * B, Cb = -0.1687 * R - 0.3313 * G + 0.5 * B + 128, Cr = 0.5 * R - 0.4187 * G - 0.0813 * B + 128;
      n++; sR += R; sG += G; sB += B; sY += Y; sY2 += Y * Y; sB1 += Cb; sB2 += Cb * Cb; sR1 += Cr; sR2 += Cr * Cr;
    }
    if (n < 12) { $('bgState').textContent = 'Box too small \u2014 try again'; return; }
    var sd = function (s, s2) { return Math.sqrt(Math.max(0, s2 / n - (s / n) * (s / n))); };
    models.push({ y: sY / n, cb: sB1 / n, cr: sR1 / n, sy: sd(sY, sY2), sc: Math.max(sd(sB1, sB2), sd(sR1, sR2)), rgb: [Math.round(sR / n), Math.round(sG / n), Math.round(sB / n)] });
    if (models.length > 6) models.shift();
    updateModels();
    if ($('bgMethod').value === 'motion') $('bgMethod').value = 'colour';
  }
  function drawMask() {
    var x = mcv.getContext('2d'), img = x.createImageData(PW, PH), m = det.mask;
    for (var i = 0; i < m.length; i++) if (m[i]) { img.data[i * 4] = 56; img.data[i * 4 + 1] = 193; img.data[i * 4 + 2] = 114; img.data[i * 4 + 3] = 150; }
    x.putImageData(img, 0, 0); ctx.drawImage(mcv, 0, 0, cv.width, cv.height);
  }
  function inRoi(d) {
    var x = d.pt[0] / PW, y = d.pt[1] / PH;
    return x >= roi.x0 && x <= roi.x1 && y >= roi.y0 && y <= roi.y1;
  }
  function loop(now) {
    requestAnimationFrame(loop);
    if (!running || video.readyState < 2 || video.paused) return;
    if (now - last < FRAME_MS) return;
    last = now;
    pctx.drawImage(video, 0, 0, PW, PH);
    var rgba = pctx.getImageData(0, 0, PW, PH).data, opts = { threshold: +$('bgThr').value, minArea: +$('bgMin').value };
    var method = $('bgMethod').value, found = [], warming = false;
    if (method === 'motion') { var res = det.process(rgba, opts); found = res.dets; warming = res.warming; }
    else {
      var mm = null;
      if (method === 'both') { var r2 = det.process(rgba, opts); mm = r2.mask.slice(); warming = r2.warming; }
      if (models.length && !warming) {
        colourMask(rgba, det.mask, mm); det._dilate(det.mask, det.dil, 2);
        found = det._components(opts.minArea).filter(function (d) { return d.box[2] * d.box[3] >= opts.minArea * 0.6; });
      }
    }
    maskOn = method !== 'motion' && models.length > 0 && !warming;
    var dets = found.map(function (d) { return { pt: [d.box[0] + d.box[2] / 2, d.box[1] + d.box[3] / 2], box: d.box }; });
    if (roi) dets = dets.filter(inRoi);
    var tracks = trk.update(dets, PH);
    frame++;
    cnt.update(tracks, frame).forEach(function (e) { handle(e, tracks); });
    draw(tracks, warming);
  }

  /* ---- drawing ---- */
  function draw(tracks, warming) {
    var w = cv.width, h = cv.height, k = w / PW, now = performance.now();
    ctx.drawImage(video, 0, 0, w, h);
    if (maskOn && $('bgShow').checked) drawMask();
    if (roi) { ctx.save(); ctx.strokeStyle = '#4dd0ff'; ctx.setLineDash([8, 6]); ctx.lineWidth = 2; ctx.strokeRect(roi.x0 * w, roi.y0 * h, (roi.x1 - roi.x0) * w, (roi.y1 - roi.y0) * h); ctx.restore(); }
    var pts = lineN ? [lineN.a, lineN.b, lineN.inside] : lineClicks;
    if (pts.length >= 2) {
      var ax = pts[0][0] * w, ay = pts[0][1] * h, bx = pts[1][0] * w, by = pts[1][1] * h;
      ctx.strokeStyle = '#ffd866'; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
      if (pts.length === 3) {
        var mx = (ax + bx) / 2, my = (ay + by) / 2, nx = -(by - ay), ny = bx - ax, L = Math.hypot(nx, ny) || 1;
        nx /= L; ny /= L;
        if (nx * (pts[2][0] * w - mx) + ny * (pts[2][1] * h - my) < 0) { nx = -nx; ny = -ny; }
        var ex = mx + nx * 50, ey = my + ny * 50;
        ctx.beginPath(); ctx.moveTo(mx, my); ctx.lineTo(ex, ey); ctx.lineTo(ex - nx * 10 - ny * 7, ey - ny * 10 + nx * 7); ctx.moveTo(ex, ey); ctx.lineTo(ex - nx * 10 + ny * 7, ey - ny * 10 - nx * 7); ctx.stroke();
      }
    }
    pts.forEach(function (p, i) { ctx.fillStyle = i < 2 ? '#ffd866' : '#ff66ff'; ctx.beginPath(); ctx.arc(p[0] * w, p[1] * h, 5, 0, 7); ctx.fill(); });
    ctx.font = 'bold 14px system-ui';
    (tracks || []).forEach(function (t) {
      var hot = now - (flash[t.id] || -9999) < 500;
      ctx.strokeStyle = ctx.fillStyle = hot ? '#38c172' : '#ffb020'; ctx.lineWidth = hot ? 4 : 2;
      ctx.strokeRect(t.box[0] * k, t.box[1] * k, t.box[2] * k, t.box[3] * k);
      ctx.fillText(hot ? '+ counted' : '#' + t.id, t.box[0] * k, t.box[1] * k - 5);
    });
    ctx.font = 'bold 28px system-ui'; ctx.fillStyle = 'rgba(0,0,0,.55)'; ctx.fillRect(10, 36, 150, 44);
    ctx.fillStyle = '#fff'; ctx.fillText('BAGS ' + total, 18, 68);
    if (warming) { ctx.font = '14px system-ui'; ctx.fillStyle = '#fff'; ctx.fillText('Learning the empty scene\u2026', 14, h - 14); }
  }
  function chart() {
    var c = $('bgChart'), x = c.getContext('2d'), w = c.width, h = c.height, base = Math.floor(Date.now() / 60000), vals = [], mx = 1, i;
    for (i = 29; i >= 0; i--) { var v = buckets[base - i] || 0; vals.push(v); if (v > mx) mx = v; }
    x.clearRect(0, 0, w, h);
    x.fillStyle = '#4a9dff'; var bw = w / 30;
    vals.forEach(function (v, j) { var bh = (h - 18) * v / mx; x.fillRect(j * bw + 1, h - 4 - bh, bw - 2, bh); });
    x.fillStyle = '#9aa3b2'; x.font = '10px system-ui'; x.fillText('max ' + mx + '/min \u00b7 last 30 min', 4, 11);
  }
  function ui() {
    var now = performance.now(), rate = 0, tg = +$('bgTarget').value || 0;
    stamps = stamps.filter(function (s) { return now - s.t < 60000; });
    stamps.forEach(function (s) { rate += s.n; });
    $('bgTotal').textContent = total; $('bgBatch').textContent = batch; $('bgRate').textContent = rate;
    $('bgDone').textContent = done; $('bgBack').textContent = back; $('bgTargetV').textContent = tg > 0 ? tg : '\u2014';
    $('bgLog').innerHTML = log.length ? log.slice(-50).reverse().map(function (l) {
      return '<li class="in"><b>+' + l.n + '</b><span>Bag ' + (l.n > 1 ? '#' + (l.no - l.n + 1) + '\u2013#' + l.no + ' (split)' : '#' + l.no) + '</span><span>' + l.time + '</span></li>';
    }).join('') : '<li class="empty">No bags counted yet</li>';
    chart();
  }

  /* ---- source ---- */
  async function fillSel() {
    try {
      var devs = (await navigator.mediaDevices.enumerateDevices()).filter(function (d) { return d.kind === 'videoinput'; });
      $('bgCam').innerHTML = devs.length ? devs.map(function (d, i) { return '<option value="' + d.deviceId + '">' + (d.label || 'Camera ' + (i + 1)) + '</option>'; }).join('') : '<option>No camera found</option>';
    } catch (e) { /* ignore */ }
  }
  function stop() {
    if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
    if (fileUrl) URL.revokeObjectURL(fileUrl);
    stream = null; fileUrl = null; running = false; video.srcObject = null; video.removeAttribute('src');
    setState('Stopped', false);
  }
  function fresh() { det = new Detector(PW, PH); trk = new Tracker(SPD[+$('bgSpd').value], 20); frame = 0; cnt.last.clear(); counted = {}; }
  $('bgStart').onclick = async function () {
    try {
      stop(); ac = ac || new (window.AudioContext || window.webkitAudioContext)();
      var id = $('bgCam').value;
      stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: id ? { exact: id } : undefined, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      video.srcObject = stream; await video.play(); fresh(); running = true;
      $('bgSrc').textContent = 'Camera'; setState('Counting', true); fillSel();
    } catch (e) { setState('Camera error: ' + e.message, false); }
  };
  $('bgStop').onclick = stop;
  $('bgFile').onchange = async function (e) {
    var f = e.target.files[0]; if (!f) return;
    try {
      stop(); fileUrl = URL.createObjectURL(f); video.src = fileUrl; video.loop = false; await video.play(); fresh(); running = true;
      $('bgSrc').textContent = f.name; setState('Counting', true);
    } catch (err) { setState('Cannot play video', false); }
  };
  video.onended = function () { running = false; setState('Video finished', false); };
  window.addEventListener('peguses:leave', function (e) { if (e.detail === 'bags') stop(); });

  /* ---- setup ---- */
  $('bgLine').onclick = function () { mode = 'line'; lineClicks = []; lineN = null; cnt.line = null; $('bgHint').textContent = 'Click: line point 1 \u2192 line point 2 \u2192 a point downstream (the side the bags travel to)'; $('bgHint').hidden = false; };
  $('bgRoi').onclick = function () { mode = 'roi'; roiClicks = []; roi = null; $('bgHint').textContent = 'Click two opposite corners of the belt area (only bags inside are counted)'; $('bgHint').hidden = false; };
  $('bgRoiX').onclick = function () { roi = null; roiClicks = []; };
  cv.onclick = function (e) {
    var r = cv.getBoundingClientRect(), p = [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
    if (mode === 'teach') {
      teachClicks.push(p);
      if (teachClicks.length === 2) { teach(teachClicks[0], p); teachClicks = []; mode = null; $('bgHint').hidden = true; }
    } else if (mode === 'roi') {
      roiClicks.push(p);
      if (roiClicks.length === 2) {
        roi = { x0: Math.min(roiClicks[0][0], p[0]), x1: Math.max(roiClicks[0][0], p[0]), y0: Math.min(roiClicks[0][1], p[1]), y1: Math.max(roiClicks[0][1], p[1]) };
        mode = null; $('bgHint').hidden = true;
      }
    } else if (mode === 'line') {
      lineClicks.push(p);
      if (lineClicks.length === 3) {
        var k = lineClicks; lineN = { a: k[0], b: k[1], inside: k[2] };
        cnt.setLine([k[0][0] * PW, k[0][1] * PH], [k[1][0] * PW, k[1][1] * PH], [k[2][0] * PW, k[2][1] * PH]);
        lineClicks = []; mode = null; $('bgHint').hidden = true;
      }
    }
    if (!running) draw([], false);
  };
  $('bgTeach').onclick = function () {
    if (video.readyState < 2) { $('bgState').textContent = 'Start the camera or load a video first'; return; }
    mode = 'teach'; teachClicks = [];
    $('bgHint').textContent = 'Click two opposite corners of a box inside ONE bag (only the bag, no belt). Repeat for each bag colour.'; $('bgHint').hidden = false;
  };
  $('bgTeachX').onclick = function () { models = []; updateModels(); };
  $('bgModels').onclick = function (e) { var s = e.target.closest('.swatch'); if (s) { models.splice(+s.dataset.i, 1); updateModels(); } };
  $('bgTol').oninput = function () { $('bgTolO').textContent = this.value; updateModels(); };
  updateModels();
  $('bgThr').oninput = function () { $('bgThrO').textContent = this.value; };
  $('bgMin').oninput = function () { $('bgMinO').textContent = this.value; };
  $('bgSpd').oninput = function () { $('bgSpdO').textContent = SPDN[this.value]; trk = new Tracker(SPD[+this.value], 20); counted = {}; };
  $('bgTarget').oninput = ui;
  $('bgReset').onclick = function () {
    total = batch = done = back = 0; log = []; stamps = []; buckets = {}; sizes = []; counted = {}; cnt.reset(); trk = new Tracker(SPD[+$('bgSpd').value], 20); ui();
  };
  $('bgCsv').onclick = function () {
    var rows = ['time,total_after,bags_added,batch_no'];
    log.forEach(function (l) { rows.push(l.time + ',' + l.no + ',' + l.n + ',' + l.batch); });
    window.PegusesShare.show('Bag count log (CSV)', rows.join('\n'));
  };
  setInterval(function () {
    var d = new Date(), p = function (n) { return n < 10 ? '0' + n : n; };
    var t = p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    $('bgClock').textContent = t; $('bgStamp').textContent = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + t;
    ui();
  }, 1000);
  fillSel(); ui(); requestAnimationFrame(loop);
})();
