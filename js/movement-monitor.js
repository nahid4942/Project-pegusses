/* peguses movement monitor — camera + mic, MediaPipe PoseLandmarker, per-person activity tags,
 * timestamped CSV rows for analytics and ML training. Video and audio never leave the browser.
 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const M = window.MovementCore;

  const TASKS_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3';
  const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';
  const COLORS = { walking: '#2f81f7', working: '#3fb950', writing: '#d29922', idle: '#8b98a5' };
  const SENS = { 1: ['Very low', 0.5], 2: ['Low', 0.7], 3: ['Medium', 1], 4: ['High', 1.4], 5: ['Very high', 2] };
  const BONES = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28], [7, 0], [0, 8]];

  const video = $('mv-video'), canvas = $('mv-view'), ctx = canvas.getContext('2d');
  const tracker = new M.PersonTracker({ keepSec: +$('mv-keep').value || 0 });
  const falls = new M.FallDetector();
  const fallLog = [];
  let pose = null, poseLoading = null, stream = null, fileUrl = null, running = false, source = 'camera';
  let lastVideoTime = -1, people = [], frame = 0, sens = 1;
  let audio = null, aSum = { pow: 0, voice: 0, n: 0 }, lastAudio = {};
  let log = [];   // every sample since the source started, for session analysis
  const LOG_MAX = 500000;
  let recording = false, rows = [], header = '', session = '', part = 1, lastSample = 0, lastSave = 0, uiT = 0;

  function setStatus(msg, err = false) { const el = $('status'); el.textContent = msg; el.classList.toggle('error', err); }
  const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

  // ---- pose model
  // one shared load: every caller waits for the same download
  function ensurePose() {
    if (!pose && !poseLoading) poseLoading = loadPose().finally(() => { poseLoading = null; });
    return poseLoading;
  }
  async function loadPose() {
    setStatus('Loading pose model…');
    try {
      const { FilesetResolver, PoseLandmarker } = await import(`${TASKS_BASE}/vision_bundle.mjs`);
      const fileset = await FilesetResolver.forVisionTasks(`${TASKS_BASE}/wasm`);
      const make = delegate => PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MODEL_URL, delegate }, runningMode: 'VIDEO', numPoses: +$('mv-max').value,
        minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
      });
      try { pose = await make('GPU'); } catch { pose = await make('CPU'); }
      setStatus('Running');
    } catch (e) {
      setStatus('Pose tracking could not load: ' + e.message + '. Hosted pages can’t always download the model, so use the downloadable version for this module.', true);
    }
  }

  // ---- microphone: level (dBFS) and share of energy in the speech band (300–3400 Hz)
  function startAudio(s) {
    try {
      const ac = new (window.AudioContext || window.webkitAudioContext)();
      const an = ac.createAnalyser(); an.fftSize = 2048;
      ac.createMediaStreamSource(s).connect(an);           // not connected to the speakers: no feedback
      audio = { ac, an, td: new Float32Array(an.fftSize), fd: new Float32Array(an.frequencyBinCount) };
    } catch (e) { audio = null; setStatus('Microphone could not start: ' + e.message, true); }
  }
  function readAudio() {
    if (!audio) return;
    const { an, td, fd, ac } = audio;
    an.getFloatTimeDomainData(td);
    let p = 0; for (let i = 0; i < td.length; i++) p += td[i] * td[i];
    an.getFloatFrequencyData(fd);
    const hz = ac.sampleRate / an.fftSize; let all = 0, voice = 0;
    for (let i = Math.ceil(80 / hz); i < Math.min(fd.length, 8000 / hz); i++) {
      const e = Math.pow(10, fd[i] / 10); all += e; if (i * hz >= 300 && i * hz <= 3400) voice += e;
    }
    aSum.pow += p / td.length; aSum.voice += all > 0 ? voice / all : 0; aSum.n++;
  }
  function takeAudio() {
    if (!audio || !aSum.n) return {};
    const db = 10 * Math.log10(aSum.pow / aSum.n + 1e-12), voice = aSum.voice / aSum.n;
    aSum = { pow: 0, voice: 0, n: 0 };
    // shortcut: fixed thresholds, not a trained voice-activity detector; ML can use db + voice directly
    return { db, voice, speech: db > -50 && voice > 0.6 };
  }
  function stopAudio() { if (audio) { audio.ac.close(); audio = null; } aSum = { pow: 0, voice: 0, n: 0 }; lastAudio = {}; }

  // ---- sources
  async function listCameras() {
    try {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
      const sel = $('mv-cameraSelect'), cur = sel.value;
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
    stopAudio(); tracker.reset(); falls.reset(); leftObj = null; clips.stop();
    running = false; people = []; lastVideoTime = -1;
    $('mv-btnCamera').textContent = 'Start camera';
    $('mv-tag').className = 'tag'; $('mv-tag').textContent = 'OFFLINE';
    $('mv-hint').classList.remove('hidden');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    renderUI(true);
  }
  function started(src) {
    source = src; running = true; log = []; fallLog.length = 0; $('mv-falls').innerHTML = '<li class="empty">No falls detected</li>';
    bagLog.length = 0; renderBags();
    $('mv-tag').className = 'tag on'; $('mv-tag').textContent = src === 'camera' ? 'LIVE' : 'VIDEO';
    $('mv-hint').classList.add('hidden');
    ensurePose();
  }
  async function startCamera() {
    unlockAudio();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { setStatus('Camera API unavailable. Open this page from http://localhost or https.', true); return; }
    stopSource();
    const id = $('mv-cameraSelect').value, wantMic = $('mv-mic').checked;
    const vid = { deviceId: id ? { exact: id } : undefined, width: { ideal: 1280 }, height: { ideal: 720 } };
    try {
      try { stream = await navigator.mediaDevices.getUserMedia({ video: vid, audio: wantMic }); }
      catch (e) { if (!wantMic) throw e; stream = await navigator.mediaDevices.getUserMedia({ video: vid }); setStatus('Microphone unavailable, recording without sound levels', true); }
      video.srcObject = stream; await video.play(); await listCameras();
      if (stream.getAudioTracks().length) startAudio(stream);
      $('mv-btnCamera').textContent = 'Stop camera';
      started('camera');
    } catch (e) { stopSource(); setStatus('Could not start the camera: ' + e.message, true); }
  }
  async function loadFile(f) {
    if (!f) return;
    unlockAudio();
    stopSource();
    try {
      const url = fileUrl = URL.createObjectURL(f); video.src = url; video.loop = false;
      await ensurePose();                 // hold the video until the model is ready, so no frames go unanalysed
      if (fileUrl !== url) return;  // stopped or replaced while the model loaded
      await video.play();
      $('mv-btnCamera').textContent = 'Stop video';
      started('video');
    } catch (e) { stopSource(); setStatus('Could not play the video: ' + e.message, true); }
  }
  video.addEventListener('loadedmetadata', () => {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (vw && vh) { canvas.width = Math.min(vw, 960); canvas.height = Math.round(canvas.width * vh / vw); }
  });
  video.addEventListener('ended', () => {
    if (source !== 'video') return;
    setStatus('Video finished. Download the CSV to keep the data.');
    window.dispatchEvent(new CustomEvent('peguses:movement-ended'));
  });

  // ---- recording
  function csvText() { return header + '\n' + rows.join('\n') + '\n'; }
  function download() {
    if (!rows.length) { setStatus('Nothing recorded yet.', true); return false; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csvText()], { type: 'text/csv' }));
    a.download = `movement_${session}_part${part}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    rows = []; part++; lastSave = performance.now();
    renderUI(true); return true;
  }
  function toggleRecord() {
    recording = !recording;
    if (recording) {
      if (!rows.length) { session = stamp(); part = 1; header = M.csvHeader($('mv-landmarks').checked); }
      lastSample = 0; lastSave = performance.now();
    }
    $('mv-btnRecord').textContent = recording ? 'Stop recording' : 'Start recording';
    $('mv-landmarks').disabled = recording || rows.length > 0;    // a file keeps one set of columns
    renderUI(true);
  }
  function sample(now) {
    const iv = +$('mv-interval').value * 1000;
    if (now - lastSample < iv) return;
    lastSample = now;
    lastAudio = takeAudio();
    const t = source === 'video' ? video.currentTime : Date.now() / 1000;
    if (log.length < LOG_MAX) people.forEach(p => {
      const l = shown(p), c = p.hist[p.hist.length - 1].c;
      log.push({ t, id: p.id, posture: l.posture, activity: l.activity, x: c[0], y: c[1], speech: lastAudio.speech === undefined ? null : lastAudio.speech ? 1 : 0 });
    });
    if (!recording) return;
    const c = { now: Date.now(), session, source, videoTime: source === 'video' ? video.currentTime : null, frame, count: people.length, audio: lastAudio };
    const lm = header === M.csvHeader(true);
    people.forEach(p => rows.push(M.csvRow(p, c, lm)));
    const auto = +$('mv-autosave').value;
    if (auto && now - lastSave > auto * 60000) download();
  }
  window.addEventListener('beforeunload', e => { if (rows.length) { e.preventDefault(); e.returnValue = ''; } });

  // ---- UI
  const fmt = s => (s < 60 ? Math.round(s) + 's' : Math.floor(s / 60) + 'm ' + Math.round(s % 60) + 's');
  function renderUI(force) {
    const now = performance.now();
    if (!force && now - uiT < 500) return;
    uiT = now;
    $('mv-count').textContent = people.length;
    $('mv-rows').textContent = rows.length;
    $('mv-db').textContent = lastAudio.db !== undefined ? Math.round(lastAudio.db) + ' dB' : '—';
    $('mv-speech').textContent = lastAudio.speech === undefined ? '—' : lastAudio.speech ? 'Yes' : 'No';
    const kb = Math.round(rows.reduce((a, r) => a + r.length + 1, 0) / 1024);
    $('mv-recInfo').textContent = recording ? `Recording session ${session}, part ${part}: ${rows.length} rows (${kb} KB) in memory.`
      : rows.length ? `Paused. ${rows.length} rows (${kb} KB) not yet downloaded.` : 'Not recording.';
    const ul = $('mv-people');
    if (!people.length) { ul.innerHTML = `<li class="empty">${running ? 'No one in view' : 'Camera off'}</li>`; return; }
    // update rows in place: rebuilding them would close a label menu while someone is picking from it
    const ids = new Set(people.map(p => p.id));
    [...ul.children].forEach(li => { if (!ids.has(li.dataset.id)) li.remove(); });
    people.forEach(p => {
      const li = ul.querySelector(`li[data-id="${p.id}"]`) || ul.appendChild(personRow(p));
      const l = shown(p), b = li.querySelector('b');
      b.textContent = l.text; b.style.color = COLORS[l.activity];
      li.querySelector('span').textContent = M.ACTIVITIES.filter(a => p.time[a] >= 1).map(a => `${a} ${fmt(p.time[a])}`).join(', ');
    });
  }
  // a manual label wins over the rule label on screen; the CSV keeps both
  function shown(p) {
    const m = p.manual, posture = m.posture || p.posture, activity = m.activity || p.activity;
    return { posture, activity, text: `${p.id} · ${posture} · ${activity}${m.posture || m.activity ? ' ✎' : ''}` };
  }
  function personRow(p) {
    const id = p.id, li = document.createElement('li'); li.dataset.id = id;
    const row = document.createElement('div'); row.className = 'row';
    [['posture', M.POSTURES], ['activity', M.ACTIVITIES]].forEach(([key, opts]) => {
      const sel = document.createElement('select');
      sel.setAttribute('aria-label', `${id} ${key} label`);
      sel.innerHTML = `<option value="">${key}: auto</option>` + opts.map(o => `<option value="${o}">${o}</option>`).join('');
      sel.value = p.manual[key];                          // a person back in view keeps their label
      sel.onchange = () => { const p = tracker.people.get(id); if (p) p.manual[key] = sel.value; renderUI(true); };
      row.appendChild(sel);
    });
    li.append(document.createElement('b'), document.createElement('span'), row);
    return li;
  }

  // ---- fall alerts
  const FALL_COLOR = '#f85149';
  let alarmCtx = null;
  // browsers only let sound start from a click, so make the alarm's audio ready when a source is picked
  function unlockAudio() {
    try { alarmCtx = alarmCtx || new (window.AudioContext || window.webkitAudioContext)(); alarmCtx.resume().catch(() => {}); } catch { /* no audio */ }
  }
  function alarm(force) {
    if (!force && !$('mv-fallSound').checked) return;
    try {
      alarmCtx = alarmCtx || new (window.AudioContext || window.webkitAudioContext)();
      alarmCtx.resume().catch(() => {});   // starts suspended when made outside a click
      for (let i = 0; i < 3; i++) {                        // three short high beeps
        const o = alarmCtx.createOscillator(), g = alarmCtx.createGain(), at = alarmCtx.currentTime + i * 0.45;
        o.frequency.value = 1000; g.gain.value = 0.2;
        o.connect(g); g.connect(alarmCtx.destination); o.start(at); o.stop(at + 0.3);
      }
    } catch { /* no audio */ }
  }
  const clock = () => (source === 'video' ? fmt(video.currentTime) : new Date().toLocaleTimeString());
  function onFalls(evs) {
    if (!evs.length) return;
    evs.forEach(e => {
      fallLog.push({ time: clock(), iso: new Date().toISOString(), source, videoTime: source === 'video' ? video.currentTime : null, id: e.id, type: e.type });
      if (e.type === 'fall') { alarm(); clips.trigger(`Fall ${e.id}`); setStatus(`Fall detected: ${e.id} at ${clock()}`, true); }
    });
    $('mv-falls').innerHTML = fallLog.slice(-30).reverse().map(f =>
      `<li class="${f.type === 'fall' ? 'out' : 'in'}"><b>${f.type === 'fall' ? 'Fall' : 'Got up'}</b><span>${f.id}</span><span>${f.time}</span></li>`).join('');
  }
  $('mv-fallExport').onclick = () => {
    if (!fallLog.length) { setStatus('No falls to export yet.', true); return; }
    const rows = ['timestamp_iso,source,video_time_s,person_id,event',
      ...fallLog.map(f => [f.iso, f.source, f.videoTime === null ? '' : f.videoTime.toFixed(2), f.id, f.type].join(','))];
    window.PegusesShare.show('Falls (CSV)', rows.join('\n'));
  };

  // ---- event clips: a short video around each fall or bag alert (js/clip-recorder.js)
  const clips = window.PegusesClips.attach({ canvas, ul: $('mv-clips'), player: $('mv-clipPlayer'), auto: $('mv-clipAuto'), on: $('mv-clipOn'), name: 'movement',
    blur: $('mv-blur'), heads: () => people.map(p => {
      const b = M.headBox(p.pts, canvas.width, canvas.height);
      return b && $('mv-mirror').checked ? [canvas.width - b[0] - b[2], b[1], b[2], b[3]] : b;
    }).filter(Boolean) });

  // ---- unattended bags: still new objects with nobody near (js/left-object-core.js)
  const BAG_W = 160;
  const bagCv = document.createElement('canvas'), bagCtx = bagCv.getContext('2d', { willReadFrequently: true });
  let leftObj = null, bagGray = null, bagRender = 0;
  const bagLog = [];
  function bagTick(t) {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return;
    const bh = Math.round(BAG_W * vh / vw);
    if (!leftObj || leftObj.h !== bh) {
      bagCv.width = BAG_W; bagCv.height = bh; bagGray = new Float32Array(BAG_W * bh);
      leftObj = new window.PegusesLeftObject.LeftObjectDetector(BAG_W, bh);
    }
    leftObj.alertSec = Math.max(5, +$('mv-bagSec').value || 30);
    bagCtx.drawImage(video, 0, 0, BAG_W, bh);
    const d = bagCtx.getImageData(0, 0, BAG_W, bh).data;
    for (let i = 0, j = 0; i < bagGray.length; i++, j += 4) bagGray[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
    const evs = leftObj.process(bagGray, t, people.map(p => p.box));
    evs.forEach(e => {
      bagLog.push({ time: clock(), iso: new Date().toISOString(), source, videoTime: source === 'video' ? video.currentTime : null, id: e.id, type: e.type });
      if (e.type === 'unattended') {
        if ($('mv-bagSound').checked) alarm(true);
        clips.trigger(`Bag ${e.id}`);
        setStatus(`Unattended bag ${e.id} at ${clock()}`, true);
      }
    });
    if (evs.length || performance.now() - bagRender > 1000) renderBags();
  }
  const BAG_TEXT = { unattended: 'Left alone', attended: 'Someone back', removed: 'Taken away', fine: 'Marked fine' };
  function renderBags() {
    bagRender = performance.now();
    const ul = $('mv-bags'), live = leftObj ? leftObj.objects.filter(o => o.alerted) : [];
    const rows = live.map(o => `<li class="out"><b>${o.id} alone</b><span>${fmt(leftObj.lastT - o.aloneSince)}</span><button class="small" data-bag="${o.id}">It’s fine</button></li>`)
      .concat(bagLog.slice(-30).reverse().map(b => `<li class="${b.type === 'unattended' ? 'out' : 'in'}"><b>${BAG_TEXT[b.type]}</b><span>${b.id}</span><span>${b.time}</span></li>`));
    ul.innerHTML = rows.length ? rows.join('') : '<li class="empty">No unattended bags</li>';
  }
  $('mv-bags').addEventListener('click', e => {
    const id = e.target.dataset && e.target.dataset.bag;
    if (!id || !leftObj) return;
    leftObj.absorb(id);
    bagLog.push({ time: clock(), iso: new Date().toISOString(), source, videoTime: source === 'video' ? video.currentTime : null, id, type: 'fine' });
    renderBags();
  });
  $('mv-bagExport').onclick = () => {
    if (!bagLog.length) { setStatus('No bag alerts to export yet.', true); return; }
    const rows = ['timestamp_iso,source,video_time_s,object_id,event',
      ...bagLog.map(b => [b.iso, b.source, b.videoTime === null ? '' : b.videoTime.toFixed(2), b.id, b.type].join(','))];
    window.PegusesShare.show('Unattended bag alerts (CSV)', rows.join('\n'));
  };
  function drawBags(X, Y, mir) {
    if (!leftObj) return;
    ctx.font = 'bold 14px system-ui, sans-serif'; ctx.lineWidth = 3;
    leftObj.objects.forEach(o => {
      if (!o.id) return;                                   // not alone long enough to show yet
      const [bx, by, bw, bh] = o.box, x0 = Math.min(X(bx), X(bx + bw)), w = Math.abs(X(bx + bw) - X(bx));
      const col = o.alerted ? '#f85149' : '#d29922';
      ctx.strokeStyle = col; ctx.setLineDash(o.alerted ? [] : [6, 4]);
      ctx.strokeRect(x0, Y(by), w, Y(by + bh) - Y(by)); ctx.setLineDash([]);
      const label = o.alerted ? `${o.id} UNATTENDED` : `${o.id} alone ${fmt(leftObj.lastT - o.aloneSince)}`;
      ctx.fillStyle = 'rgba(0,0,0,0.7)'; ctx.fillRect(x0, Y(by) - 20, ctx.measureText(label).width + 8, 18);
      ctx.fillStyle = col; ctx.fillText(label, x0 + 4, Y(by) - 6);
    });
  }

  // clothing colours from shoulders to knees (js/reid-core.js), so people who come back keep their ID
  const TORSO = [[0.05, 0.5], [0.55, 1]];
  function clothes(q) {
    const L = M.L;
    if (![L.lSh, L.rSh, L.lHip, L.rHip].every(i => M.seen(q[i]))) return null;
    const xs = [q[L.lSh][0], q[L.rSh][0], q[L.lHip][0], q[L.rHip][0]];
    const top = Math.min(q[L.lSh][1], q[L.rSh][1]), hip = (q[L.lHip][1] + q[L.rHip][1]) / 2;
    const knees = [q[L.lKnee], q[L.rKnee]].filter(M.seen);
    const bottom = knees.length ? Math.max(...knees.map(k => k[1])) : hip + (hip - top) * 0.9;
    const x0 = Math.min(...xs), x1 = Math.max(...xs);
    return window.PegusesReid.lookIn(video, [x0, top, x1 - x0, Math.min(1, bottom) - top], TORSO);
  }

  // ---- drawing
  function draw() {
    const w = canvas.width, h = canvas.height, mir = $('mv-mirror').checked;
    ctx.save();
    if (mir) { ctx.translate(w, 0); ctx.scale(-1, 1); }
    ctx.drawImage(video, 0, 0, w, h);
    ctx.restore();
    const X = x => (mir ? 1 - x : x) * w, Y = y => y * h;
    drawBags(X, Y, mir);
    people.forEach(p => {
      const l = shown(p), col = p.fallen ? FALL_COLOR : COLORS[l.activity], q = p.pts;
      if ($('mv-skeleton').checked) {
        ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.beginPath();
        BONES.forEach(([a, b]) => { if (q[a][2] > 0.5 && q[b][2] > 0.5) { ctx.moveTo(X(q[a][0]), Y(q[a][1])); ctx.lineTo(X(q[b][0]), Y(q[b][1])); } });
        ctx.stroke();
      }
      // tag above the head: nose minus one shoulder width
      const shW = Math.abs(X(q[11][0]) - X(q[12][0]));
      const head = M.seen(q[0]) ? q[0] : [(q[11][0] + q[12][0]) / 2, (q[11][1] + q[12][1]) / 2 - 0.1];
      const hx = X(head[0]), hy = Y(head[1]) - Math.max(shW, 30) * 0.9;
      const text = p.fallen ? `${p.id} · FALL` : l.text;
      ctx.font = 'bold 16px system-ui, sans-serif';
      const tw = ctx.measureText(text).width + 14;
      const tx = Math.max(2, Math.min(w - tw - 2, hx - tw / 2)), ty = Math.max(4, hy - 28);
      ctx.fillStyle = 'rgba(0,0,0,0.75)'; ctx.fillRect(tx, ty, tw, 26);
      ctx.fillStyle = col; ctx.fillRect(tx, ty + 23, tw, 3);
      ctx.beginPath(); ctx.moveTo(hx - 6, ty + 26); ctx.lineTo(hx + 6, ty + 26); ctx.lineTo(hx, ty + 33); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.fillText(text, tx + 7, ty + 18);
    });
  }

  function loop() {
    requestAnimationFrame(loop);
    if (!running || video.readyState < 2) return;
    clips.tick();
    const now = performance.now();
    readAudio();
    if (pose && video.currentTime !== lastVideoTime) {
      lastVideoTime = video.currentTime; frame++;
      try {
        const r = pose.detectForVideo(video, now);
        const poses = (r.landmarks || []).map(l => l.map(p => [p.x, p.y, p.visibility === undefined ? 1 : p.visibility]));
        // video files use their own clock so fast or paused playback keeps motion speeds right
        const t = source === 'video' ? video.currentTime : now / 1000;
        people = tracker.update(poses, t, sens, clothes);
        if ($('mv-fallOn').checked) onFalls(falls.update(people, t));
        else { falls.reset(); people.forEach(p => { p.fallen = false; }); }   // nothing carried over to when it's back on
        if ($('mv-bagOn').checked) bagTick(t); else leftObj = null;
      } catch (e) { people = []; setStatus('Pose tracking error: ' + e.message, true); }
    }
    if (source === 'camera' || !video.paused) sample(now);   // no rows for a paused or finished video
    draw();
    renderUI(false);
  }

  // ---- controls
  $('mv-btnCamera').onclick = () => (running ? stopSource() : startCamera());
  $('mv-file').onchange = e => { loadFile(e.target.files[0]); e.target.value = ''; };
  $('mv-btnRecord').onclick = toggleRecord;
  $('mv-btnDownload').onclick = download;
  $('mv-btnClear').onclick = () => {
    if (rows.length && !confirm(`Delete ${rows.length} recorded rows that were not downloaded?`)) return;
    rows = []; if (!recording) $('mv-landmarks').disabled = false;
    renderUI(true);
  };
  $('mv-keep').onchange = () => { tracker.keepSec = Math.max(0, +$('mv-keep').value || 0); };
  $('mv-max').onchange = () => { if (pose) pose.setOptions({ numPoses: +$('mv-max').value }); };
  $('mv-sens').oninput = () => { const v = SENS[$('mv-sens').value]; sens = v[1]; $('mv-sensOut').textContent = v[0]; };
  window.addEventListener('peguses:leave', e => { if (e.detail === 'movement' && running) stopSource(); });

  // for the session analysis panel (movement-report.js)
  window.MovementMonitor = { samples: () => log, view: canvas, exportView: () => clips.snapshot(), colors: COLORS, mirrored: () => $('mv-mirror').checked, falls: () => fallLog, bags: () => bagLog };

  renderUI(true); listCameras(); loop();
})();
