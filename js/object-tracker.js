/* peguses object tracker — MediaPipe ObjectDetector (EfficientDet-Lite0, 80 everyday classes)
 * plus ObjectTracker IDs and trails. Video never leaves the browser. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const TASKS_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3';
  const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite';
  const GROUPS = {
    people: ['person'],
    vehicles: ['bicycle', 'car', 'motorcycle', 'bus', 'truck', 'train', 'boat', 'airplane'],
    bags: ['backpack', 'handbag', 'suitcase'],
    animals: ['bird', 'cat', 'dog', 'horse', 'sheep', 'cow', 'elephant', 'bear', 'zebra', 'giraffe'],
  };
  const video = $('ob-video'), canvas = $('ob-view'), ctx = canvas.getContext('2d');
  const tracker = new window.PegusesObjects.ObjectTracker({ keepSec: +$('ob-keep').value });
  let det = null, loading = null, stream = null, fileUrl = null, running = false, source = 'camera';
  let lastVideoTime = -1, live = [], history = new Map(), uiT = 0;

  function setStatus(msg, err = false) { const el = $('status'); el.textContent = msg; el.classList.toggle('error', err); }
  const colour = label => `hsl(${[...label].reduce((h, c) => h * 31 + c.charCodeAt(0), 7) % 360} 80% 55%)`;

  function ensureModel() {
    if (!det && !loading) loading = loadModel().finally(() => { loading = null; });
    return loading;
  }
  async function loadModel() {
    setStatus('Loading object model…');
    try {
      const { FilesetResolver, ObjectDetector } = await import(`${TASKS_BASE}/vision_bundle.mjs`);
      const fileset = await FilesetResolver.forVisionTasks(`${TASKS_BASE}/wasm`);
      const make = delegate => ObjectDetector.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MODEL_URL, delegate }, runningMode: 'VIDEO', scoreThreshold: 0.3, maxResults: 20,
      });
      try { det = await make('GPU'); } catch { det = await make('CPU'); }
      setStatus('Tracking objects');
    } catch (e) {
      setStatus('Object model could not load: ' + e.message + '. Hosted pages can’t always download the model, so use the desktop app for this module.', true);
    }
  }

  async function listCameras() {
    try {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
      const sel = $('ob-cameraSelect'), cur = sel.value;
      sel.innerHTML = '';
      devs.forEach((d, i) => { const o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || `Camera ${i + 1}`; sel.appendChild(o); });
      if (cur) sel.value = cur;
      if (!devs.length) sel.innerHTML = '<option>No camera found</option>';
    } catch { /* ignore */ }
  }
  function stopSource() {
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    if (fileUrl) { URL.revokeObjectURL(fileUrl); fileUrl = null; }
    video.pause(); video.srcObject = null; video.removeAttribute('src');
    running = false; live = []; lastVideoTime = -1; tracker.reset();
    $('ob-btnCamera').textContent = 'Start camera';
    $('ob-tag').className = 'tag'; $('ob-tag').textContent = 'OFFLINE';
    $('ob-hint').classList.remove('hidden');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    renderUI();
  }
  function started(src) {
    source = src; running = true; history = new Map();
    $('ob-tag').className = 'tag on'; $('ob-tag').textContent = src === 'camera' ? 'LIVE' : 'VIDEO';
    $('ob-hint').classList.add('hidden');
    ensureModel();
  }
  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { setStatus('Camera API unavailable. Open this page from http://localhost or https.', true); return; }
    stopSource();
    const id = $('ob-cameraSelect').value;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: id ? { exact: id } : undefined, width: { ideal: 1280 }, height: { ideal: 720 } } });
      video.srcObject = stream; await video.play(); await listCameras();
      $('ob-btnCamera').textContent = 'Stop camera';
      started('camera');
    } catch (e) { stopSource(); setStatus('Could not start the camera: ' + e.message, true); }
  }
  async function loadFile(f) {
    if (!f) return;
    stopSource();
    try {
      const url = fileUrl = URL.createObjectURL(f); video.src = url; video.loop = false;
      await ensureModel();                // hold the video until the model is ready
      if (fileUrl !== url) return;
      await video.play();
      $('ob-btnCamera').textContent = 'Stop video';
      started('video');
    } catch (e) { stopSource(); setStatus('Could not play the video: ' + e.message, true); }
  }
  video.addEventListener('loadedmetadata', () => {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (vw && vh) { canvas.width = Math.min(vw, 960); canvas.height = Math.round(canvas.width * vh / vw); }
  });
  video.addEventListener('ended', () => { if (source === 'video') setStatus('Video finished. Export the CSV to keep the list of objects.'); });

  function wanted() {
    const g = $('ob-what').value;
    if (g === 'all') return () => true;
    if (g === 'custom') {
      const set = new Set($('ob-custom').value.toLowerCase().split(',').map(s => s.trim()).filter(Boolean));
      return l => set.has(l);
    }
    return l => GROUPS[g].includes(l);
  }

  function detect(now) {
    const sx = canvas.width / video.videoWidth, sy = canvas.height / video.videoHeight;
    const minScore = +$('ob-conf').value / 100, ok = wanted();
    const r = det.detectForVideo(video, now);
    const dets = (r.detections || []).map(d => {
      const c = d.categories[0], b = d.boundingBox;
      return { label: c.categoryName, score: c.score, box: [b.originX * sx, b.originY * sy, b.width * sx, b.height * sy] };
    }).filter(d => d.score >= minScore && ok(d.label));
    const t = source === 'video' ? video.currentTime : now / 1000;
    live = tracker.update(dets, t);
    const wall = new Date();
    live.forEach(o => {
      const h = history.get(o.id);
      if (h) { h.last = t; h.lastAt = wall; h.best = Math.max(h.best, o.score); }
      else history.set(o.id, { id: o.id, label: o.label, first: t, last: t, firstAt: wall, lastAt: wall, best: o.score });
    });
  }

  function draw() {
    const w = canvas.width, h = canvas.height, mir = $('ob-mirror').checked;
    ctx.save();
    if (mir) { ctx.translate(w, 0); ctx.scale(-1, 1); }
    ctx.drawImage(video, 0, 0, w, h);
    ctx.restore();
    const X = x => (mir ? w - x : x);
    ctx.lineWidth = 2; ctx.font = '600 14px system-ui, sans-serif';
    live.forEach(o => {
      const c = colour(o.label), [x, y, bw, bh] = o.box, bx = mir ? w - x - bw : x;
      ctx.strokeStyle = c; ctx.strokeRect(bx, y, bw, bh);
      if ($('ob-trails').checked && o.trail.length > 1) {
        ctx.beginPath(); o.trail.forEach(([px, py], i) => (i ? ctx.lineTo(X(px), py) : ctx.moveTo(X(px), py))); ctx.stroke();
      }
      const txt = `${o.id} · ${Math.round(o.score * 100)}%`, tw = ctx.measureText(txt).width + 8, ty = y > 20 ? y - 20 : y;
      ctx.fillStyle = c; ctx.fillRect(bx, ty, tw, 20);
      ctx.fillStyle = '#000'; ctx.fillText(txt, bx + 4, ty + 15);
    });
  }

  function renderUI() {
    $('ob-now').textContent = live.length;
    $('ob-total').textContent = history.size;
    const byClass = {};
    history.forEach(hh => { (byClass[hh.label] = byClass[hh.label] || { now: 0, seen: 0 }).seen++; });
    live.forEach(o => { byClass[o.label].now++; });
    const rows = Object.entries(byClass).sort((a, b) => b[1].seen - a[1].seen);
    const cl = $('ob-classes'); cl.textContent = '';
    if (!rows.length) cl.innerHTML = '<li class="empty">Nothing tracked yet</li>';
    rows.forEach(([label, v]) => {
      const li = document.createElement('li');
      li.textContent = `${label}: ${v.now} in view, ${v.seen} seen`;
      li.style.borderLeft = `4px solid ${colour(label)}`; li.style.paddingLeft = '8px';
      cl.appendChild(li);
    });
    const ol = $('ob-list'); ol.textContent = '';
    if (!live.length) ol.innerHTML = '<li class="empty">No objects in view</li>';
    live.forEach(o => {
      const li = document.createElement('li');
      li.textContent = `${o.id} · in view ${Math.round(o.last - o.first)} s`;
      ol.appendChild(li);
    });
  }

  function exportCsv() {
    if (!history.size) { setStatus('Nothing tracked yet.', true); return; }
    const lines = ['id,label,first_seen,last_seen,seconds_in_view,best_confidence'];
    history.forEach(h => lines.push([h.id, h.label, h.firstAt.toISOString(), h.lastAt.toISOString(), (h.last - h.first).toFixed(1), h.best.toFixed(2)].join(',')));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\n') + '\n'], { type: 'text/csv' }));
    a.download = `objects_${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  function loop() {
    requestAnimationFrame(loop);
    if (!running || video.readyState < 2) return;
    const now = performance.now();
    if (det && video.currentTime !== lastVideoTime) {
      lastVideoTime = video.currentTime;
      try { detect(now); } catch (e) { live = []; setStatus('Object tracking error: ' + e.message, true); }
    }
    draw();
    if (now - uiT > 500) { uiT = now; renderUI(); }
  }

  $('ob-btnCamera').onclick = () => (running ? stopSource() : startCamera());
  $('ob-file').onchange = e => { loadFile(e.target.files[0]); e.target.value = ''; };
  $('ob-export').onclick = exportCsv;
  $('ob-what').onchange = () => { $('ob-customRow').hidden = $('ob-what').value !== 'custom'; };
  $('ob-conf').oninput = () => { $('ob-confOut').textContent = $('ob-conf').value + '%'; };
  $('ob-keep').onchange = () => { tracker.keepSec = Math.max(0, +$('ob-keep').value || 0); };
  window.addEventListener('peguses:leave', e => { if (e.detail === 'objects' && running) stopSource(); });

  renderUI(); listCameras(); loop();
})();
