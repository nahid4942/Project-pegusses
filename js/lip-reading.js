/* peguses lip reading — tracks lips with MediaPipe FaceLandmarker and cuts speech into
 * utterances. Each utterance is read by the Auto-AVSR lip reading model (onnxruntime-web),
 * or matched against phrases you taught it. No audio is used.
 * Everything runs on your device; video is never uploaded.
 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const L = window.PegusesLips;

  const TASKS_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3';
  const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
  const STORE = 'peguses-lip-phrases';
  // Outer lip ring in the face mesh, for drawing.
  const LIPS = [61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291, 375, 321, 405, 314, 17, 84, 181, 91, 146];
  const MAX_FACES = 4;
  const ORT_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/';
  const HF = 'https://huggingface.co/eschmechel/auto-avsr-lrs3-vsr-int8-onnx/resolve/main/';
  const MODEL_FILES = {   // sha256 from the model card, checked after download
    model: { name: 'lipread_ctc.int8.onnx', sha: 'da02d72ee472eb3d7d50f7dd309bfe81973acb4cac8bb770dd86aa97872f195b' },
    tokens: { name: 'tokens.json', sha: '97f0f20cfebadaf51f7cdb9e7a26835fa0fbd6a956701434e899a4f9934d979c' },
  };
  const CACHE = 'peguses-lip-model-v1', HALF = 6;   // HALF: keypoint smoothing reaches 6 frames each way

  const video = $('lr-video'), canvas = $('lr-view'), ctx = canvas.getContext('2d');
  let tracker = null, trackerLoading = false, stream = null, fileUrl = null, running = false, lastVideoTime = -1;
  let faces = [], teach = null;               // teach: index of the phrase whose next utterance becomes a sample
  let phrases = load(), transcript = [];
  const segs = Array.from({ length: MAX_FACES }, () => new L.SpeechSegmenter());
  let vsr = null, vsrLoading = false, queue = Promise.resolve(), pending = 0, pausedForModel = false;
  let frameBuf = [];                                   // last 13 frames: {t, gray, w, h, kps[face]}
  const crops = Array.from({ length: MAX_FACES }, () => []);   // per face: [{t, crop}], last 25 s
  const grab = document.createElement('canvas'), gctx = grab.getContext('2d', { willReadFrequently: true });
  const useModel = () => $('lr-mode').value === 'model';

  function load() { try { return JSON.parse(localStorage.getItem(STORE)) || []; } catch { return []; } }
  function save() { try { localStorage.setItem(STORE, JSON.stringify(phrases)); } catch { setStatus('Could not save phrases in this browser.', true); } }
  function setStatus(msg, err = false) { const el = $('status'); el.textContent = msg; el.classList.toggle('error', err); }
  const isFile = () => !!fileUrl;
  const fmtSec = s => { const m = Math.floor(s / 60), r = (s - m * 60).toFixed(1); return `${m}:${r.padStart(4, '0')}`; };

  // ---- phrases
  function renderPhrases() {
    const ul = $('lr-phrases'); ul.innerHTML = '';
    if (!phrases.length) { ul.innerHTML = '<li class="empty">No phrases yet. Add one, press Teach, then say it.</li>'; return; }
    phrases.forEach((p, i) => {
      const li = document.createElement('li');
      const b = document.createElement('b'); b.textContent = p.text;
      const n = document.createElement('span'); n.textContent = `${p.samples.length} sample${p.samples.length === 1 ? '' : 's'}`;
      const t = document.createElement('button'); t.className = 'small' + (teach === i ? ' primary' : '');
      t.textContent = teach === i ? 'Say it now…' : 'Teach';
      t.addEventListener('click', () => { teach = teach === i ? null : i; renderPhrases(); });
      const x = document.createElement('button'); x.className = 'small'; x.textContent = 'Delete';
      x.addEventListener('click', () => { phrases.splice(i, 1); if (teach !== null) teach = null; save(); renderPhrases(); });
      li.append(b, n, t, x); ul.appendChild(li);
    });
  }
  $('lr-add').addEventListener('submit', e => {
    e.preventDefault();
    const text = $('lr-newPhrase').value.trim();
    if (!text) return;
    if (phrases.some(p => p.text.toLowerCase() === text.toLowerCase())) { setStatus('That phrase is already in the list.', true); return; }
    phrases.push({ text, samples: [] }); teach = phrases.length - 1;
    $('lr-newPhrase').value = ''; save(); renderPhrases();
  });

  // ---- transcript
  function renderTranscript() {
    const ul = $('lr-log'); ul.innerHTML = '';
    if (!transcript.length) { ul.innerHTML = '<li class="empty">Nothing read yet</li>'; }
    transcript.slice().reverse().slice(0, 100).forEach(r => {
      const li = document.createElement('li');
      const b = document.createElement('b'); b.textContent = r.pending ? 'reading…' : r.text || '(not recognised)';
      if (!r.text) b.className = 'muted';
      const s = document.createElement('span');
      s.textContent = `${r.when} · face ${r.face} · ${r.text ? Math.round(r.confidence * 100) + '%' : ''}`;
      li.append(b, s); ul.appendChild(li);
    });
    $('lr-said').textContent = transcript.filter(r => r.text).slice(-6).map(r => r.text).join(' · ') || '—';
  }

  function onUtterance(face, u) {
    if (teach !== null && phrases[teach] && !useModel()) {
      if (face !== 1) return;               // only the first face teaches, so other people don't
      phrases[teach].samples.push(u.frames.map(f => f.map(v => +v.toFixed(4))));
      setStatus(`Saved a sample of “${phrases[teach].text}”. Say it 2–3 more times for better matching.`);
      if (phrases[teach].samples.length >= 3) teach = null;
      save(); renderPhrases(); return;
    }
    const m = useModel() ? { text: null, confidence: 0 } : L.matchPhrase(u.frames, phrases, { maxDistance: +$('lr-strict').value });
    const now = new Date();
    const r = {
      face, text: m.text, confidence: m.confidence, duration: u.end - u.start,
      iso: isFile() ? '' : new Date(now.getTime() - (performance.now() / 1000 - u.start) * 1000).toISOString(),
      videoStart: isFile() ? u.start : null, videoEnd: isFile() ? u.end : null,
    };
    r.when = isFile() ? `${fmtSec(u.start)}–${fmtSec(u.end)}` : new Date(r.iso).toLocaleTimeString();
    if (useModel()) {
      if (!vsr) { setStatus('Speech seen, but the lip reading model is not loaded yet.', true); return; }
      const input = L.modelInput(crops[face - 1].filter(c => c.t >= u.start - 0.05 && c.t <= u.end + 0.05), u.start, u.end);
      if (input.frames < 8) return;
      r.pending = true; transcript.push(r); renderTranscript();
      read(r, input);
      return;
    }
    if (!r.text && !$('lr-keepUnknown').checked) return;
    transcript.push(r); if (transcript.length > 2000) transcript.shift();
    renderTranscript();
  }

  // ---- lip reading model
  function read(r, input) {
    pending++;
    // A file pauses while the model reads, so no frames are skipped; the camera keeps going.
    if (isFile() && !video.paused) { video.pause(); pausedForModel = true; }
    queue = queue.then(async () => {
      try {
        const out = await vsr.session.run({ video: new vsr.ort.Tensor('float32', input.data, [1, 1, input.frames, 88, 88]) });
        const lp = out.log_probs, [T, V] = lp.dims;
        const g = L.ctcGreedy(lp.data, T, V, vsr.tokens);
        r.text = g.text || null; r.confidence = g.confidence;
      } catch (e) { r.text = null; setStatus('Lip reading failed: ' + e.message, true); }
      r.pending = false; pending--;
      if (!r.text && !$('lr-keepUnknown').checked && transcript.includes(r)) transcript.splice(transcript.indexOf(r), 1);
      if (transcript.length > 2000) transcript.shift();
      renderTranscript();
      if (pausedForModel && !pending) { pausedForModel = false; if (running && isFile() && !video.ended) video.play().catch(() => {}); }
    });
  }
  async function sha256(buf) {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
    return Array.from(h, b => b.toString(16).padStart(2, '0')).join('');
  }
  // Downloads with progress, checks the hash and keeps the file in the browser cache.
  async function fetchModelFile(f, label) {
    const url = HF + f.name, cache = window.caches ? await caches.open(CACHE) : null;   // no cache on plain http
    let res = cache && await cache.match(url);
    if (!res) {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${f.name}: HTTP ${r.status}`);
      const total = +r.headers.get('content-length') || 0, reader = r.body.getReader(), parts = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        parts.push(value); got += value.length;
        $('lr-modelState').textContent = `Downloading ${label}… ${Math.round(got / 1048576)} MB${total ? ' of ' + Math.round(total / 1048576) + ' MB' : ''}`;
      }
      const buf = await new Blob(parts).arrayBuffer();
      if (await sha256(buf) !== f.sha) throw new Error(f.name + ' did not match the expected file, so it was not used.');
      if (cache) await cache.put(url, new Response(buf));
      return buf;
    }
    return res.arrayBuffer();
  }
  async function startModel(modelBuf, tokensBuf) {
    $('lr-modelState').textContent = 'Starting the model…';
    const ort = await import(ORT_BASE + 'ort.wasm.min.mjs');
    ort.env.wasm.wasmPaths = ORT_BASE;
    const session = await ort.InferenceSession.create(new Uint8Array(modelBuf), { executionProviders: ['wasm'] });
    const tokens = JSON.parse(new TextDecoder().decode(tokensBuf));
    if (!Array.isArray(tokens) || tokens.length < 100) throw new Error('tokens.json is not a token list.');
    vsr = { ort, session, tokens };
    $('lr-modelState').textContent = 'Model ready. Reads each utterance about a second after it ends.';
    $('lr-modelGet').hidden = true;
  }
  async function loadModel(fromFiles) {
    if (vsr || vsrLoading) return;
    vsrLoading = true; $('lr-modelGet').disabled = true;
    try {
      let m, t;
      if (fromFiles) {
        const pick = n => fromFiles.find(f => f.name === n);
        if (!pick(MODEL_FILES.model.name) || !pick(MODEL_FILES.tokens.name)) throw new Error(`choose both ${MODEL_FILES.model.name} and ${MODEL_FILES.tokens.name}.`);
        [m, t] = await Promise.all([pick(MODEL_FILES.model.name).arrayBuffer(), pick(MODEL_FILES.tokens.name).arrayBuffer()]);
        $('lr-modelState').textContent = 'Checking the files…';
        if (await sha256(m) !== MODEL_FILES.model.sha || await sha256(t) !== MODEL_FILES.tokens.sha) throw new Error('these are not the expected model files.');
      } else {
        t = await fetchModelFile(MODEL_FILES.tokens, 'word list');
        m = await fetchModelFile(MODEL_FILES.model, 'lip reading model');
      }
      await startModel(m, t);
    } catch (e) { $('lr-modelState').textContent = 'Could not load the model: ' + e.message; }
    finally { vsrLoading = false; $('lr-modelGet').disabled = false; }
  }
  // Loads the model at start if it was downloaded before.
  async function loadCached() {
    try {
      const cache = await caches.open(CACHE);
      if (await cache.match(HF + MODEL_FILES.model.name) && await cache.match(HF + MODEL_FILES.tokens.name)) loadModel();
    } catch { /* no cache storage here */ }
  }

  // Keeps the last 13 frames; the middle one is cropped once its +-6 neighbours are known.
  function collectCrops(t, faces) {
    const w = Math.min(video.videoWidth, 1280), h = Math.round(w * video.videoHeight / video.videoWidth);
    if (grab.width !== w || grab.height !== h) { grab.width = w; grab.height = h; }
    gctx.drawImage(video, 0, 0, w, h);
    const px = gctx.getImageData(0, 0, w, h).data, gray = new Uint8Array(w * h);
    for (let i = 0; i < gray.length; i++) gray[i] = (px[i * 4] * 299 + px[i * 4 + 1] * 587 + px[i * 4 + 2] * 114) / 1000;
    frameBuf.push({ t, gray, w, h, kps: faces.map(f => L.vsrKeypoints(f.pts, w, h)) });
    if (frameBuf.length > 2 * HALF + 1) frameBuf.shift();
    if (frameBuf.length < 2 * HALF + 1) return;
    const c = frameBuf[HALF];
    c.kps.forEach((kp, i) => {
      const win = frameBuf.map(f => f.kps[i]).filter(Boolean);
      const at = frameBuf.slice(0, HALF).filter(f => f.kps[i]).length;
      crops[i].push({ t: c.t, crop: L.cropMouth(c.gray, c.w, c.h, L.smoothKeypoints(win, at)) });
      while (crops[i].length && crops[i][0].t < c.t - 25) crops[i].shift();
    });
  }

  // ---- tracking (same face model as the Emotions page)
  async function createTracker() {
    if (window.PEGUSES_FACE_FACTORY) return window.PEGUSES_FACE_FACTORY(MAX_FACES);
    const { FilesetResolver, FaceLandmarker } = await import(`${TASKS_BASE}/vision_bundle.mjs`);
    const fileset = await FilesetResolver.forVisionTasks(`${TASKS_BASE}/wasm`);
    const make = delegate => FaceLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: MODEL_URL, delegate }, runningMode: 'VIDEO', numFaces: MAX_FACES,
      outputFaceBlendshapes: true, minFaceDetectionConfidence: 0.5, minFacePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    });
    let lm;
    try { lm = await make('GPU'); } catch { lm = await make('CPU'); }
    return {
      detect(el, ts) {
        const r = lm.detectForVideo(el, ts);
        return (r.faceLandmarks || []).map((l, i) => {
          const b = {};
          ((r.faceBlendshapes && r.faceBlendshapes[i]) ? r.faceBlendshapes[i].categories : []).forEach(c => b[c.categoryName] = c.score);
          return { pts: l.map(p => [p.x, p.y]), blend: b };
        });
      },
      close() { lm.close(); },
    };
  }
  async function ensureTracker() {
    if (tracker || trackerLoading) return;
    trackerLoading = true; setStatus('Loading face model…');
    try { tracker = await createTracker(); setStatus('Running'); }
    catch (e) { setStatus('Face tracking could not load: ' + e.message + '. Hosted pages can’t always download the face model; the desktop app has it built in.', true); }
    finally { trackerLoading = false; }
  }

  // ---- sources
  async function listCameras() {
    try {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
      const sel = $('lr-cameraSelect'), current = sel.value; sel.innerHTML = '';
      devs.forEach((d, i) => { const o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || `Camera ${i + 1}`; sel.appendChild(o); });
      if (current) sel.value = current;
      if (!devs.length) sel.innerHTML = '<option>No camera found</option>';
    } catch { /* ignore */ }
  }
  function endAll(t) { segs.forEach((s, i) => { const u = s.flush(t); if (u) onUtterance(i + 1, u); }); }
  function stop() {
    endAll(isFile() ? video.currentTime : performance.now() / 1000);
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    video.pause(); video.srcObject = null;
    if (fileUrl) { URL.revokeObjectURL(fileUrl); fileUrl = null; video.removeAttribute('src'); video.load(); }
    running = false; faces = []; lastVideoTime = -1; frameBuf = []; crops.forEach(c => c.length = 0);
    $('lr-btnCamera').textContent = 'Start camera';
    $('lr-hint').classList.remove('hidden');
    ctx.clearRect(0, 0, canvas.width, canvas.height); setStatus('Stopped');
  }
  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { setStatus('Camera API unavailable. Open this page from http://localhost or https.', true); return; }
    try {
      const id = $('lr-cameraSelect').value;
      stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: id ? { exact: id } : undefined, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      video.srcObject = stream; await video.play(); await listCameras();
      running = true; $('lr-btnCamera').textContent = 'Stop camera'; $('lr-hint').classList.add('hidden');
      setStatus('Camera running'); ensureTracker();
    } catch (e) { stop(); setStatus('Could not start the camera: ' + e.message, true); }
  }
  async function startFile(file) {
    if (running) stop();
    fileUrl = URL.createObjectURL(file); video.src = fileUrl; video.muted = true;  // lips only, never the sound
    $('lr-hint').classList.add('hidden'); $('lr-mirror').checked = false;
    await ensureTracker();
    if (!tracker) return;
    running = true; $('lr-btnCamera').textContent = 'Stop video';
    try { await video.play(); setStatus('Reading lips in ' + file.name); } catch (e) { setStatus('Could not play that video: ' + e.message, true); }
  }
  video.addEventListener('ended', () => { if (isFile()) { endAll(video.currentTime); running = false; $('lr-btnCamera').textContent = 'Start camera'; setStatus('Video finished. Export the transcript to keep it.'); } });
  video.addEventListener('loadedmetadata', () => {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (vw && vh) { canvas.width = Math.min(vw, 960); canvas.height = Math.round(canvas.width * vh / vw); }
  });

  // ---- loop
  function draw() {
    const w = canvas.width, h = canvas.height, mir = $('lr-mirror').checked;
    ctx.save(); if (mir) { ctx.translate(w, 0); ctx.scale(-1, 1); }
    ctx.drawImage(video, 0, 0, w, h); ctx.restore();
    const X = x => (mir ? 1 - x : x) * w, Y = y => y * h;
    faces.forEach((f, i) => {
      const talking = segs[i] && segs[i].speaking, col = talking ? '#3fb950' : '#8b98a5';
      ctx.beginPath();
      LIPS.forEach((k, j) => { const p = f.pts[k]; j ? ctx.lineTo(X(p[0]), Y(p[1])) : ctx.moveTo(X(p[0]), Y(p[1])); });
      ctx.closePath(); ctx.strokeStyle = col; ctx.lineWidth = 2.5; ctx.stroke();
      const p = f.pts[152], text = `Face ${i + 1}${talking ? ' · speaking' : ''}${teach !== null && i === 0 ? ' · teaching' : ''}`;
      ctx.font = 'bold 16px system-ui, sans-serif';
      const tw = ctx.measureText(text).width, tx = Math.max(2, Math.min(w - tw - 12, X(p[0]) - tw / 2)), ty = Math.min(h - 6, Y(p[1]) + 26);
      ctx.fillStyle = 'rgba(0,0,0,0.72)'; ctx.fillRect(tx, ty - 19, tw + 12, 26);
      ctx.fillStyle = col; ctx.fillText(text, tx + 6, ty);
    });
  }
  function loop() {
    requestAnimationFrame(loop);
    if (!running || video.readyState < 2) return;
    if (tracker && video.currentTime !== lastVideoTime) {
      lastVideoTime = video.currentTime;
      const t = isFile() ? video.currentTime : performance.now() / 1000;
      try {
        // Faces are kept in left-to-right order so "face 1" stays the same person while they don't swap places.
        faces = tracker.detect(video, performance.now()).sort((a, b) => a.pts[1][0] - b.pts[1][0]).slice(0, MAX_FACES);
      } catch (e) { faces = []; setStatus('Face tracking error: ' + e.message, true); }
      if (useModel() && (vsr || vsrLoading)) collectCrops(t, faces);
      faces.forEach((f, i) => { const u = segs[i].push(t, L.mouthFeatures(f.pts, f.blend)); if (u) onUtterance(i + 1, u); });
      for (let i = faces.length; i < MAX_FACES; i++) { const u = segs[i].flush(t); if (u) onUtterance(i + 1, u); }
      $('lr-faces').textContent = faces.length;
      $('lr-speaking').textContent = segs.filter(s => s.speaking).length;
    }
    draw();
  }

  // ---- controls
  $('lr-btnCamera').addEventListener('click', () => { if (running) return stop(); if (fileUrl) stop(); startCamera(); });
  $('lr-file').addEventListener('change', e => { const f = e.target.files[0]; if (f) startFile(f); e.target.value = ''; });
  $('lr-btnClear').addEventListener('click', () => { transcript = []; renderTranscript(); });
  $('lr-btnExport').addEventListener('click', () => {
    if (!transcript.length) { setStatus('Nothing to export yet.', true); return; }
    const q = s => `"${String(s).replace(/"/g, '""')}"`;
    const rows = ['time,video_start_s,video_end_s,duration_s,face,guess,confidence_pct'].concat(transcript.map(r =>
      [r.iso, r.videoStart === null ? '' : r.videoStart.toFixed(2), r.videoEnd === null ? '' : r.videoEnd.toFixed(2),
        r.duration.toFixed(2), r.face, q(r.text || ''), r.text ? Math.round(r.confidence * 100) : ''].join(',')));
    window.PegusesShare.show('Lip reading transcript (CSV)', rows.join('\n'));
  });
  window.addEventListener('peguses:leave', e => { if (e.detail === 'lips' && running) stop(); });

  function showMode() { $('lr-modelBox').hidden = !useModel(); $('lr-phraseCard').hidden = $('lr-strictBox').hidden = useModel(); }
  $('lr-mode').addEventListener('change', showMode);
  $('lr-modelGet').addEventListener('click', () => loadModel());
  $('lr-modelFiles').addEventListener('change', e => { loadModel(Array.from(e.target.files)); e.target.value = ''; });

  showMode(); loadCached(); renderPhrases(); renderTranscript(); listCameras(); loop();
})();
