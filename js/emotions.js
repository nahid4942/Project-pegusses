/* peguses emotions — camera, MediaPipe FaceLandmarker blendshapes, rule-based emotion scoring.
 * Everything runs in your browser; video is never uploaded.
 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);

  const TASKS_VERSION = '1.2.3';
  const TASKS_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VERSION}`;
  const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

  const EMOTIONS = ['Happy', 'Surprised', 'Sad', 'Angry', 'Fearful', 'Disgusted', 'Neutral'];
  const COLORS = { Happy: '#3fb950', Surprised: '#d29922', Sad: '#2f81f7', Angry: '#f85149', Fearful: '#a371f7', Disgusted: '#8ac926', Neutral: '#8b98a5' };
  const SENS = { 1: ['Very low', 0.45], 2: ['Low', 0.34], 3: ['Medium', 0.25], 4: ['High', 0.18], 5: ['Very high', 0.12] };
  const clamp = x => Math.max(0, Math.min(1, x));

  const video = $('em-video'), canvas = $('em-view'), ctx = canvas.getContext('2d');
  let tracker = null, trackerLoading = false, stream = null, running = false;
  let lastVideoTime = -1, faces = [], lastTs = performance.now();
  let fpsFrames = 0, fpsT = performance.now(), fps = 0;
  let thr = SENS[3][1];
  const smoothers = [0, 1, 2, 3].map(() => ({ s: null, label: 'Neutral' }));
  let primary = null, lastLogged = null, tally = {}, log = [];
  EMOTIONS.forEach(e => tally[e] = 0);

  function setStatus(msg, err = false) {
    const el = $('status'); el.textContent = msg; el.classList.toggle('error', err);
  }

  // ---- scoring: blendshape name -> 0..1 score for each emotion
  function scoreFace(b) {
    const g = n => b[n] || 0;
    const av = n => (g(n + 'Left') + g(n + 'Right')) / 2;
    const smile = av('mouthSmile'), frown = av('mouthFrown'), browDown = av('browDown');
    const browUp = g('browInnerUp'), outerUp = av('browOuterUp'), eyeWide = av('eyeWide');
    const squint = av('eyeSquint'), sneer = av('noseSneer'), upperUp = av('mouthUpperUp');
    const press = av('mouthPress'), stretch = av('mouthStretch'), jaw = g('jawOpen');
    const cheek = av('cheekSquint'), shrug = g('mouthShrugLower'), lowerDown = av('mouthLowerDown');
    const s = {};
    s.Happy = clamp(smile * 1.7 + cheek * 0.3 - frown * 0.5);
    s.Surprised = clamp((0.5 * eyeWide + 0.5 * browUp + 0.3 * outerUp) * (0.5 + jaw * 1.6) - smile * 0.4 - browDown * 0.4);
    s.Sad = clamp(1.4 * frown + 0.6 * browUp + 0.4 * shrug + 0.2 * lowerDown - 1.0 * smile - 0.6 * eyeWide - 0.3 * jaw);
    s.Angry = clamp(1.3 * browDown + 0.5 * squint + 0.4 * press + 0.3 * sneer - 0.9 * smile - 0.4 * browUp);
    s.Fearful = clamp(0.6 * eyeWide + 0.5 * browUp + 0.7 * stretch + 0.2 * jaw - 0.9 * smile - 0.6 * browDown);
    s.Disgusted = clamp(1.4 * sneer + 0.8 * upperUp + 0.3 * browDown - 0.7 * smile);
    return s;
  }

  function classify(i, raw) {
    const sm = smoothers[i];
    if (!sm.s) sm.s = Object.assign({}, raw);
    for (const k in raw) sm.s[k] = sm.s[k] * 0.65 + raw[k] * 0.35;
    let top = 'Neutral', topV = 0;
    for (const k in sm.s) if (sm.s[k] > topV) { top = k; topV = sm.s[k]; }
    const prevV = sm.label !== 'Neutral' ? sm.s[sm.label] || 0 : 0;
    let label = topV >= thr ? top : 'Neutral';
    if (label !== sm.label && sm.label !== 'Neutral' && label !== 'Neutral' && topV < prevV + 0.05 && prevV >= thr) label = sm.label;
    sm.label = label;
    const out = {};
    for (const k in sm.s) out[k] = clamp(sm.s[k] / (thr * 2.5));
    out.Neutral = clamp(1 - topV / (thr * 1.6));
    return { label, levels: out, intensity: label === 'Neutral' ? out.Neutral : out[label] };
  }

  // ---- UI
  function buildList(ul, withNames) {
    ul.innerHTML = '';
    EMOTIONS.forEach(e => {
      const li = document.createElement('li'); li.dataset.e = e;
      const b = document.createElement('b'); b.textContent = e;
      const tr = document.createElement('div'); tr.className = 'track';
      const f = document.createElement('div'); f.className = 'fill'; f.style.background = COLORS[e];
      tr.appendChild(f);
      const v = document.createElement('em'); v.textContent = '0%';
      li.append(b, tr, v); ul.appendChild(li);
    });
  }
  function paintList(ul, vals, topName) {
    ul.querySelectorAll('li').forEach(li => {
      const e = li.dataset.e, v = vals[e] || 0;
      li.querySelector('.fill').style.width = Math.round(v * 100) + '%';
      li.querySelector('em').textContent = Math.round(v * 100) + '%';
      li.classList.toggle('top', e === topName);
    });
  }
  function renderTally() {
    const total = EMOTIONS.reduce((a, e) => a + tally[e], 0) || 1;
    const vals = {};
    EMOTIONS.forEach(e => vals[e] = tally[e] / total);
    const top = EMOTIONS.reduce((a, e) => tally[e] > tally[a] ? e : a, 'Neutral');
    paintList($('em-tally'), vals, total > 1 || tally[top] > 0 ? top : null);
  }
  function renderLog() {
    const ul = $('em-log'); ul.innerHTML = '';
    if (!log.length) { ul.innerHTML = '<li class="empty">No changes yet</li>'; return; }
    log.slice().reverse().slice(0, 60).forEach(r => {
      const li = document.createElement('li');
      const b = document.createElement('b'); b.textContent = r.label; b.style.color = COLORS[r.label];
      const t = document.createElement('span'); t.textContent = r.time;
      li.append(b, t); ul.appendChild(li);
    });
  }
  function renderPrimary() {
    const el = $('em-label');
    if (primary) {
      el.textContent = primary.label; el.style.color = COLORS[primary.label];
      $('em-meta').textContent = `${Math.round(primary.intensity * 100)}% intensity · ${faces.length} face${faces.length === 1 ? '' : 's'}`;
      paintList($('em-bars'), primary.levels, primary.label);
    } else {
      el.textContent = '—'; el.style.color = '';
      $('em-meta').textContent = running ? 'no face detected' : 'camera off';
      paintList($('em-bars'), {}, null);
    }
  }

  // ---- tracking
  async function createTracker(numFaces) {
    if (window.PEGUSES_FACE_FACTORY) return window.PEGUSES_FACE_FACTORY(numFaces);
    const { FilesetResolver, FaceLandmarker } = await import(`${TASKS_BASE}/vision_bundle.mjs`);
    const fileset = await FilesetResolver.forVisionTasks(`${TASKS_BASE}/wasm`);
    const make = delegate => FaceLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: MODEL_URL, delegate },
      runningMode: 'VIDEO', numFaces,
      outputFaceBlendshapes: true,
      minFaceDetectionConfidence: 0.5, minFacePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    });
    let lm;
    try { lm = await make('GPU'); } catch { lm = await make('CPU'); }
    return {
      detect(el, ts) {
        const r = lm.detectForVideo(el, ts);
        return (r.faceLandmarks || []).map((l, i) => {
          const b = {};
          const cats = r.faceBlendshapes && r.faceBlendshapes[i] ? r.faceBlendshapes[i].categories : [];
          cats.forEach(c => b[c.categoryName] = c.score);
          return { pts: l.map(p => [p.x, p.y]), blend: b };
        });
      },
      setNumFaces(n) { return lm.setOptions({ numFaces: n }); },
      close() { lm.close(); },
    };
  }
  async function ensureTracker() {
    if (tracker || trackerLoading) return;
    trackerLoading = true;
    setStatus('Loading face model…');
    try { tracker = await createTracker(+$('em-faces').value); setStatus('Running'); }
    catch (e) { setStatus('Face tracking could not load: ' + e.message + '. Hosted pages can’t download the face model, so use the downloadable version for this module.', true); }
    finally { trackerLoading = false; }
  }

  // ---- camera
  async function listCameras() {
    try {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
      const sel = $('em-cameraSelect'), current = sel.value;
      sel.innerHTML = '';
      devs.forEach((d, i) => { const o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || `Camera ${i + 1}`; sel.appendChild(o); });
      if (current) sel.value = current;
      if (!devs.length) sel.innerHTML = '<option>No camera found</option>';
    } catch { /* ignore */ }
  }
  function stopCamera() {
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    video.srcObject = null;
    running = false; faces = []; primary = null; lastVideoTime = -1;
    smoothers.forEach(s => { s.s = null; s.label = 'Neutral'; });
    $('em-btnCamera').textContent = 'Start camera';
    $('em-hint').classList.remove('hidden');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    renderPrimary(); setStatus('Camera stopped');
  }
  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { setStatus('Camera API unavailable. Open this page from http://localhost or https.', true); return; }
    try {
      const id = $('em-cameraSelect').value;
      stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: id ? { exact: id } : undefined, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      video.srcObject = stream; await video.play(); await listCameras();
      running = true; lastTs = performance.now();
      $('em-btnCamera').textContent = 'Stop camera';
      $('em-hint').classList.add('hidden');
      setStatus('Camera running'); ensureTracker();
    } catch (e) { stopCamera(); setStatus('Could not start the camera: ' + e.message, true); }
  }
  video.addEventListener('loadedmetadata', () => {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return;
    canvas.width = Math.min(vw, 960); canvas.height = Math.round(canvas.width * vh / vw);
  });

  // ---- drawing
  function draw() {
    const w = canvas.width, h = canvas.height, mir = $('em-mirror').checked;
    ctx.save();
    if (mir) { ctx.translate(w, 0); ctx.scale(-1, 1); }
    ctx.drawImage(video, 0, 0, w, h);
    ctx.restore();
    const X = x => (mir ? 1 - x : x) * w, Y = y => y * h;
    faces.forEach((f, i) => {
      const r = f.result; if (!r) return;
      let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
      f.pts.forEach(p => { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; });
      const ax = Math.min(X(x0), X(x1)), bx = Math.max(X(x0), X(x1)), ay = Y(y0), by = Y(y1);
      const col = COLORS[r.label];
      if ($('em-mesh').checked) {
        ctx.fillStyle = 'rgba(255,255,255,0.55)';
        f.pts.forEach(p => ctx.fillRect(X(p[0]) - 1, Y(p[1]) - 1, 2, 2));
      }
      ctx.strokeStyle = col; ctx.lineWidth = 3; ctx.strokeRect(ax, ay, bx - ax, by - ay);
      const text = `${r.label} ${Math.round(r.intensity * 100)}%`;
      ctx.font = 'bold 18px system-ui, sans-serif';
      const tw = ctx.measureText(text).width;
      const tx = Math.max(2, Math.min(w - tw - 12, ax)), ty = Math.max(26, ay - 6);
      ctx.fillStyle = 'rgba(0,0,0,0.72)'; ctx.fillRect(tx, ty - 21, tw + 12, 28);
      ctx.fillStyle = col; ctx.fillText(text, tx + 6, ty);
    });
  }

  function loop() {
    requestAnimationFrame(loop);
    if (!running || video.readyState < 2) return;
    const now = performance.now(), dt = Math.min(0.25, (now - lastTs) / 1000); lastTs = now;
    if (tracker && video.currentTime !== lastVideoTime) {
      lastVideoTime = video.currentTime;
      try {
        faces = tracker.detect(video, now);
        faces.forEach((f, i) => { if (i < 4) f.result = classify(i, scoreFace(f.blend)); });
        for (let i = faces.length; i < 4; i++) { smoothers[i].s = null; smoothers[i].label = 'Neutral'; }
        primary = faces[0] ? faces[0].result : null;
      } catch (e) { faces = []; primary = null; setStatus('Face tracking error: ' + e.message, true); }
      if (primary) {
        tally[primary.label] += dt;
        if (lastLogged !== primary.label) {
          lastLogged = primary.label;
          log.push({ label: primary.label, time: new Date().toLocaleTimeString(), iso: new Date().toISOString(), intensity: primary.intensity });
          if (log.length > 500) log.shift();
          renderLog();
        }
        renderTally();
      }
      renderPrimary();
    }
    draw();
    fpsFrames++;
    if (now - fpsT > 1000) {
      fps = Math.round(fpsFrames * 1000 / (now - fpsT)); fpsFrames = 0; fpsT = now;
      if (tracker && !$('status').classList.contains('error')) setStatus(`Running — ${fps} fps, ${faces.length} face${faces.length === 1 ? '' : 's'}`);
    }
  }

  // ---- controls
  $('em-btnCamera').onclick = () => (stream ? stopCamera() : startCamera());
  $('em-faces').onchange = () => { smoothers.forEach(s => { s.s = null; }); if (tracker && tracker.setNumFaces) tracker.setNumFaces(+$('em-faces').value); };
  $('em-sens').oninput = () => { const v = SENS[$('em-sens').value]; thr = v[1]; $('em-sensOut').textContent = v[0]; };
  $('em-btnReset').onclick = () => { EMOTIONS.forEach(e => tally[e] = 0); log = []; lastLogged = null; renderTally(); renderLog(); };
  $('em-btnExport').onclick = () => {
    if (!log.length) { setStatus('Nothing to export yet.', true); return; }
    const rows = ['time,emotion,intensity_pct'].concat(log.map(r => `${r.iso},${r.label},${Math.round(r.intensity * 100)}`));
    window.PegusesShare.show('Emotion timeline (CSV)', rows.join('\n'));
  };
  window.addEventListener('peguses:leave', e => { if (e.detail === 'emotions' && stream) stopCamera(); });

  buildList($('em-bars')); buildList($('em-tally'));
  renderTally(); renderLog(); renderPrimary(); listCameras(); loop();
})();
