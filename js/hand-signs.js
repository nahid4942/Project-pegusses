/* peguses hand signs — page logic: camera, MediaPipe hand tracking, training, typing.
 * Classification lives in signs-core.js. Everything runs in your browser; video is never uploaded.
 */
(function () {
  'use strict';
  const S = window.PegusesSigns;
  const $ = id => document.getElementById(id);

  // MediaPipe Tasks Vision (pinned) and the hand model, both fetched by your browser.
  const TASKS_VERSION = '1.2.3';
  const TASKS_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VERSION}`;
  const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

  const COUNTDOWN_S = 3;      // seconds before recording starts
  const SAMPLES = 80;         // samples captured per recording
  const STORAGE_KEY = 'peguses-signs-dataset';

  const video = $('sg-video'), canvas = $('sg-view'), ctx = canvas.getContext('2d');

  let tracker = null, trackerLoading = false;
  let stream = null, running = false;
  let lastVideoTime = -1, hands = [];
  let rec = null;             // { label, replace, state: 'count'|'capture', until, rows, skip }
  let fpsFrames = 0, fpsT = performance.now(), fps = 0;
  let primary = null;         // latest smoothed result for the first hand

  const knn = new S.KNNClassifier();
  const smoothers = [new S.Smoother(), new S.Smoother()];
  const reader = new S.SignReader(+$('hold').value);

  // ------------------------------------------------------------------ helpers
  function setStatus(msg, err = false) {
    const el = $('status'); el.textContent = msg; el.classList.toggle('error', err);
  }
  function setTrainStatus(msg, kind = '') {
    const el = $('trainStatus'); el.textContent = msg; el.className = 'note ' + kind;
  }
  const nowSec = () => performance.now() / 1000;

  // ------------------------------------------------------------------ dataset
  function saveDataset() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(knn.toJSON())); }
    catch { setTrainStatus('Could not save in this browser — use Export to keep your signs.', 'error'); }
  }
  function loadDataset() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) knn.fromJSON(JSON.parse(raw));
    } catch { /* ignore a missing or corrupt dataset */ }
  }

  function renderSignList() {
    const ul = $('signList');
    const counts = knn.counts();
    const labels = Object.keys(counts).sort();
    ul.innerHTML = '';
    if (!labels.length) {
      ul.innerHTML = '<li class="empty">No trained signs yet</li>';
      return;
    }
    for (const label of labels) {
      const li = document.createElement('li');
      const name = document.createElement('b'); name.textContent = label;
      const n = document.createElement('span'); n.textContent = `${counts[label]} samples`;
      const del = document.createElement('button'); del.textContent = 'Delete';
      del.onclick = () => { knn.remove(label); saveDataset(); renderSignList(); };
      li.append(name, n, del);
      ul.appendChild(li);
    }
  }

  // ---------------------------------------------------------- hand tracking
  /** Loads MediaPipe's HandLandmarker. Tests can supply window.PEGUSES_TRACKER_FACTORY instead. */
  async function createTracker(numHands) {
    if (window.PEGUSES_TRACKER_FACTORY) return window.PEGUSES_TRACKER_FACTORY(numHands);
    const { FilesetResolver, HandLandmarker } = await import(`${TASKS_BASE}/vision_bundle.mjs`);
    const fileset = await FilesetResolver.forVisionTasks(`${TASKS_BASE}/wasm`);
    const make = delegate => HandLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: MODEL_URL, delegate },
      runningMode: 'VIDEO',
      numHands,
      minHandDetectionConfidence: 0.6,
      minHandPresenceConfidence: 0.6,
      minTrackingConfidence: 0.5,
    });
    let lm;
    try { lm = await make('GPU'); } catch { lm = await make('CPU'); }
    return {
      detect(el, ts) {
        const r = lm.detectForVideo(el, ts);
        const hd = r.handedness || r.handednesses || [];
        return r.landmarks.map((l, i) => ({
          pts: l.map(p => [p.x, p.y, p.z]),
          handed: hd[i] && hd[i][0] ? hd[i][0].categoryName : 'Right',
        }));
      },
      setNumHands(n) { return lm.setOptions({ numHands: n }); },
      close() { lm.close(); },
    };
  }

  async function ensureTracker() {
    if (tracker || trackerLoading) return;
    trackerLoading = true;
    setStatus('Loading hand model…');
    try {
      tracker = await createTracker(+$('hands').value);
      setStatus('Running');
    } catch (e) {
      setStatus('Hand tracking could not load: ' + e.message + '. Hosted pages can’t download the hand model, so use the downloadable version for this module.', true);
    } finally { trackerLoading = false; }
  }

  // ------------------------------------------------------------------ camera
  async function listCameras() {
    try {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
      const sel = $('sg-cameraSelect');
      const current = sel.value;
      sel.innerHTML = '';
      devs.forEach((d, i) => {
        const o = document.createElement('option');
        o.value = d.deviceId; o.textContent = d.label || `Camera ${i + 1}`;
        sel.appendChild(o);
      });
      if (current) sel.value = current;
      if (!devs.length) sel.innerHTML = '<option>No camera found</option>';
    } catch { /* ignore */ }
  }

  function stopCamera() {
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    video.srcObject = null;
    running = false; hands = []; primary = null; lastResults = []; lastProg = 0;
    rec = null; lastVideoTime = -1;
    $('btnCamera').textContent = 'Start camera';
    $('sg-hint').classList.remove('hidden');
    setStatus('Camera stopped');
  }

  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setStatus('Camera API unavailable. Open this page from http://localhost or https.', true);
      return;
    }
    try {
      const id = $('sg-cameraSelect').value;
      stream = await navigator.mediaDevices.getUserMedia({
        video: { deviceId: id ? { exact: id } : undefined, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      video.srcObject = stream;
      await video.play();
      await listCameras();
      running = true;
      $('btnCamera').textContent = 'Stop camera';
      $('sg-hint').classList.add('hidden');
      setStatus('Camera running');
      ensureTracker();
    } catch (e) {
      stopCamera();
      setStatus('Could not start the camera: ' + e.message, true);
    }
  }

  video.addEventListener('loadedmetadata', () => {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return;
    canvas.width = Math.min(vw, 960);
    canvas.height = Math.round(canvas.width * vh / vw);
  });

  // ---------------------------------------------------------------- recording
  function startRecording() {
    const raw = $('trainLabel').value.trim();
    if (!raw) { setTrainStatus('Type a name for the sign first.', 'error'); return; }
    if (!running || !tracker) { setTrainStatus('Start the camera and wait for the hand model to load.', 'error'); return; }
    const label = raw.length === 1 ? raw.toUpperCase() : raw;
    rec = { label, replace: $('trainReplace').checked, state: 'count', until: nowSec() + COUNTDOWN_S, rows: [], skip: false };
  }

  function finishRecording() {
    if (rec.replace) knn.remove(rec.label);
    knn.add(rec.label, rec.rows);
    saveDataset(); renderSignList();
    setTrainStatus(`Saved ${rec.rows.length} samples for “${rec.label}”.`, 'ok');
    rec = null;
  }

  function updateRecording(detected) {
    if (!rec) return;
    if (rec.state === 'count') {
      const left = rec.until - nowSec();
      setTrainStatus(`Get ready: “${rec.label}” … ${Math.max(1, Math.ceil(left))}`, 'recording');
      if (left <= 0) rec.state = 'capture';
      return;
    }
    if (!detected) return;                       // capture only advances on new video frames
    if (hands[0]) {
      rec.skip = !rec.skip;                      // every second frame: more variety per sample
      if (!rec.skip) rec.rows.push(Array.from(S.features(hands[0].pts, hands[0].handed)));
    }
    setTrainStatus(`Recording “${rec.label}”: ${rec.rows.length}/${SAMPLES} — move the hand slightly`, 'recording');
    if (rec.rows.length >= SAMPLES) finishRecording();
  }

  // ------------------------------------------------------------------ drawing
  function drawFrame() {
    const w = canvas.width, h = canvas.height;
    ctx.save();
    if ($('sg-mirror').checked) { ctx.translate(w, 0); ctx.scale(-1, 1); }
    ctx.drawImage(video, 0, 0, w, h);
    ctx.restore();
  }

  function tag(text, x, y, color = '#ffd866') {
    ctx.font = 'bold 18px system-ui, sans-serif';
    const w = ctx.measureText(text).width;
    const px = Math.max(4, Math.min(canvas.width - w - 12, x));
    const py = Math.max(24, Math.min(canvas.height - 8, y));
    ctx.fillStyle = 'rgba(0,0,0,0.7)'; ctx.fillRect(px - 4, py - 20, w + 8, 26);
    ctx.fillStyle = color; ctx.fillText(text, px, py);
  }

  function drawHands(results) {
    const w = canvas.width, h = canvas.height, mir = $('sg-mirror').checked;
    const X = x => (mir ? 1 - x : x) * w, Y = y => y * h;
    for (const r of results) {
      const p = r.hand.pts;
      if ($('showLandmarks').checked) {
        ctx.strokeStyle = '#3fb950'; ctx.lineWidth = 2;
        for (const [a, b] of S.CONNECTIONS) {
          ctx.beginPath(); ctx.moveTo(X(p[a][0]), Y(p[a][1])); ctx.lineTo(X(p[b][0]), Y(p[b][1])); ctx.stroke();
        }
        p.forEach((q, i) => {
          ctx.fillStyle = '#f85149';
          ctx.beginPath(); ctx.arc(X(q[0]), Y(q[1]), [4, 8, 12, 16, 20].includes(i) ? 5 : 3, 0, 7); ctx.fill();
        });
      }
      const text = r.label ? `${r.label} (${Math.round(r.c.conf * r.share * 100)}%)` : '…';
      tag(text, X(p[0][0]), Y(p[0][1]) + 34, r.label ? '#ffd866' : '#8b98a5');
    }
  }

  function renderSign(prog) {
    const el = $('signLabel');
    if (primary && primary.label) {
      el.textContent = primary.label; el.classList.remove('none');
      const parts = [primary.c.source === 'trained' ? 'your sign' : 'built-in'];
      if (primary.c.dist !== null && primary.c.source === 'trained') parts.push('d=' + primary.c.dist.toFixed(2));
      parts.push(Math.round(primary.c.conf * primary.share * 100) + '%');
      $('signMeta').textContent = parts.join(' · ');
    } else {
      el.textContent = '—'; el.classList.add('none');
      $('signMeta').textContent = hands.length ? 'unrecognised sign' : 'no hand detected';
    }
    const fill = $('holdFill');
    fill.style.width = Math.round(prog * 100) + '%';
    fill.classList.toggle('done', prog >= 1);
  }

  // --------------------------------------------------------------- main loop
  function loop() {
    requestAnimationFrame(loop);
    if (!running || video.readyState < 2) return;

    drawFrame();

    let detected = false;
    if (tracker && video.currentTime !== lastVideoTime) {
      lastVideoTime = video.currentTime;
      try { hands = tracker.detect(video, performance.now()); detected = true; }
      catch (e) { hands = []; setStatus('Hand tracking error: ' + e.message, true); }
    }

    const mode = $('mode').value;
    const max = +$('hands').value;
    const results = [];
    if (detected) {
      hands.slice(0, max).forEach((hand, i) => {
        const c = S.classify(hand, mode, knn);
        const sm = smoothers[i].update(c.label);
        results.push({ hand, c, label: sm.label, share: sm.share });
      });
      for (let i = hands.length; i < smoothers.length; i++) smoothers[i].reset();
      primary = results[0] || null;
      lastResults = results;
    }

    updateRecording(detected);

    let prog = 0;
    if (detected) {
      const r = reader.update(primary && !rec ? primary.label : null, nowSec());   // no typing while recording
      prog = r.progress;
      if (r.committed) {
        const t = $('typed');
        t.value = S.appendToken(t.value, r.committed);
        t.scrollTop = t.scrollHeight;
      }
      lastProg = prog;
    }

    drawHands(lastResults);
    renderSign(detected ? prog : lastProg);

    fpsFrames++;
    const now = performance.now();
    if (now - fpsT > 1000) {
      fps = Math.round(fpsFrames * 1000 / (now - fpsT)); fpsFrames = 0; fpsT = now;
      if (tracker && !$('status').classList.contains('error') && !rec) {
        setStatus(`Running — ${fps} fps, ${hands.length} hand${hands.length === 1 ? '' : 's'}`);
      }
    }
  }
  let lastResults = [], lastProg = 0;

  // ----------------------------------------------------------------- controls
  $('btnCamera').onclick = () => (stream ? stopCamera() : startCamera());
  $('hold').oninput = () => { $('holdOut').textContent = (+$('hold').value).toFixed(1); reader.hold = Math.max(+$('hold').value, 1e-3); };
  $('hands').onchange = () => {
    smoothers.forEach(s => s.reset());
    if (tracker && tracker.setNumHands) tracker.setNumHands(+$('hands').value);
  };
  $('mode').onchange = () => smoothers.forEach(s => s.reset());

  $('btnSpace').onclick = () => { $('typed').value += ' '; };
  $('btnBack').onclick = () => { $('typed').value = $('typed').value.slice(0, -1); };
  $('btnClear').onclick = () => { $('typed').value = ''; };
  $('btnCopy').onclick = async () => {
    try { await navigator.clipboard.writeText($('typed').value); setStatus('Copied to clipboard'); }
    catch { $('typed').select(); setStatus('Press Ctrl+C to copy the selected text'); }
  };
  $('btnSpeak').onclick = () => {
    const text = $('typed').value.trim();
    if (!text) return;
    if (!('speechSynthesis' in window)) { setStatus('Speech is not supported in this browser', true); return; }
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
  };

  $('btnRecord').onclick = startRecording;
  $('btnCancel').onclick = () => { if (rec) { rec = null; setTrainStatus('Recording cancelled.'); } };

  $('btnExport').onclick = () => {
    if (!knn.size) { setTrainStatus('Nothing to export yet.', 'error'); return; }
    window.PegusesShare.show('Trained signs (JSON)', JSON.stringify(knn.toJSON()));
  };
  $('fileImport').onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const n = knn.fromJSON(JSON.parse(await file.text()));
      saveDataset(); renderSignList();
      setTrainStatus(`Imported ${n} samples.`, 'ok');
    } catch (err) { setTrainStatus('Import failed: ' + err.message, 'error'); }
    e.target.value = '';
  };
  $('btnClearAll').onclick = () => {
    if (!knn.size) return;
    const bt = $('btnClearAll');
    if (bt.dataset.arm !== '1') {
      bt.dataset.arm = '1'; bt.textContent = 'Click again to confirm';
      setTimeout(() => { bt.dataset.arm = ''; bt.textContent = 'Delete all'; }, 3000);
      return;
    }
    bt.dataset.arm = ''; bt.textContent = 'Delete all';
    knn.clear(); saveDataset(); renderSignList();
  };

  window.addEventListener('peguses:leave', e => { if (e.detail === 'signs' && stream) stopCamera(); });

  // -------------------------------------------------------------------- start
  $('gestureList').textContent = S.GESTURE_NAMES.join(' · ');
  loadDataset();
  renderSignList();
  listCameras();
  loop();
})();
