/* peguses face recognition: a local person database (photos + records) matched against a live
 * camera or a video. Faces come from face-api (SSD MobileNet detector, 68-point landmarks, 128-number
 * descriptors); matching and sighting rules are in face-core.js. Everything stays on this device.
 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const F = window.PegusesFaces;
  const FA_BASE = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15';
  const STRICT = { 1: ['Loose', 0.6], 2: ['Relaxed', 0.55], 3: ['Normal', 0.5], 4: ['Strict', 0.45], 5: ['Very strict', 0.4] };

  const video = $('fr-video'), canvas = $('fr-view'), ctx = canvas.getContext('2d');
  let api = null, loading = null, stream = null, running = false, source = 'camera', busy = false, lastRun = 0;
  let people = [], faces = [], sightings = [], open = new Map(), seen = new F.Sightings(30), threshold = STRICT[3][1];
  let shown = null, n = 0;   // record panel: { personId, sightingN }

  function setStatus(msg, err = false) { const s = $('status'); s.textContent = msg; s.classList.toggle('error', err); }
  function el(tag, props, kids) {
    const e = document.createElement(tag);
    Object.assign(e, props || {});
    (kids || []).forEach(k => k && e.append(k));
    return e;
  }
  function download(text, file, type) {
    const a = el('a', { href: URL.createObjectURL(new Blob([text], { type })), download: file });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
  const stamp = () => new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');

  // ---- models
  function ensureModels() {
    if (api) return Promise.resolve(api);
    if (loading) return loading;
    setStatus('Loading face recognition models…');
    loading = (async () => {
      const fa = window.PEGUSES_FACEAPI || await import(`${FA_BASE}/dist/face-api.esm.js`);
      await fa.tf.ready();
      const m = `${FA_BASE}/model`;
      await Promise.all([fa.nets.ssdMobilenetv1.loadFromUri(m), fa.nets.faceLandmark68Net.loadFromUri(m), fa.nets.faceRecognitionNet.loadFromUri(m)]);
      api = fa; setStatus('Face recognition ready');
      return fa;
    })().catch(e => {
      loading = null;
      setStatus('Face recognition could not load: ' + e.message + '. Hosted pages may block the model download; the desktop app works offline.', true);
      throw e;
    });
    return loading;
  }
  // [{ box: {x, y, width, height}, descriptor }] in the source's own pixels
  async function describe(src) {
    const fa = await ensureModels();
    const r = await fa.detectAllFaces(src, new fa.SsdMobilenetv1Options({ minConfidence: 0.5 })).withFaceLandmarks().withFaceDescriptors();
    return r.map(f => ({ box: f.detection.box, descriptor: Array.from(f.descriptor) }));
  }
  // face crop with some margin, at most `max` px, as a JPEG data URL
  function crop(src, box, max, srcW, srcH) {
    const m = box.width * 0.5, x = Math.max(0, box.x - m), y = Math.max(0, box.y - m * 1.2);
    const w = Math.min(srcW - x, box.width + 2 * m), h = Math.min(srcH - y, box.height + 2.4 * m);
    const k = Math.min(1, max / Math.max(w, h)), c = el('canvas', { width: Math.round(w * k), height: Math.round(h * k) });
    c.getContext('2d').drawImage(src, x, y, w, h, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85);
  }
  const largest = list => list.reduce((a, f) => (!a || f.box.width * f.box.height > a.box.width * a.box.height ? f : a), null);

  // ---- database (IndexedDB, this device only)
  const idb = new Promise((res, rej) => {
    const r = indexedDB.open('peguses-faces', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('people', { keyPath: 'id' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  async function store(mode, fn) {
    const db = await idb;
    return new Promise((res, rej) => {
      const tx = db.transaction('people', mode), req = fn(tx.objectStore('people'));
      tx.oncomplete = () => res(req && req.result); tx.onerror = () => rej(tx.error);
    });
  }
  async function reload() { people = await store('readonly', s => s.getAll()); renderPeople(); }
  const save = p => store('readwrite', s => s.put(p));

  // Adds photos to the person with this name, or creates them. faces: [{ photo, descriptor }]
  async function enroll(found) {
    const name = $('fr-name').value.trim();
    let p = people.find(x => x.name.toLowerCase() === name.toLowerCase());
    if (!p) p = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, ref: '', notes: '', photo: found[0].photo, descriptors: [], added: new Date().toISOString() };
    if ($('fr-ref').value.trim()) p.ref = $('fr-ref').value.trim();
    if ($('fr-notes').value.trim()) p.notes = $('fr-notes').value.trim();
    p.descriptors = p.descriptors.concat(found.map(f => f.descriptor)).slice(-20);
    await save(p); await reload();
    $('fr-name').value = $('fr-ref').value = $('fr-notes').value = ''; $('fr-photos').value = '';
    $('fr-photoNote').textContent = `${p.name}: ${p.descriptors.length} photo${p.descriptors.length === 1 ? '' : 's'} in the database.`;
  }
  $('fr-photos').onchange = () => {
    const k = $('fr-photos').files.length;
    $('fr-photoNote').textContent = k ? `${k} photo${k === 1 ? '' : 's'} chosen.` : 'One clear, front-facing photo works; two or three angles match better.';
  };
  $('fr-add').onclick = async () => {
    const files = Array.from($('fr-photos').files);
    if (!$('fr-name').value.trim()) { setStatus('Type the person’s name first.', true); return; }
    if (!files.length) { setStatus('Choose at least one photo of the person.', true); return; }
    setStatus('Reading photos…');
    const found = [], missed = [];
    try {
      for (const file of files) {
        const bmp = await createImageBitmap(file), img = el('canvas', { width: bmp.width, height: bmp.height });   // face-api takes canvases, not bitmaps
        img.getContext('2d').drawImage(bmp, 0, 0); bmp.close();
        const f = largest(await describe(img));
        if (f) found.push({ descriptor: f.descriptor, photo: crop(img, f.box, 320, img.width, img.height) }); else missed.push(file.name);
      }
    } catch (e) { setStatus('Could not read the photos: ' + e.message, true); return; }
    if (!found.length) { setStatus('No face found in ' + missed.join(', ') + '. Use a clear, front-facing photo.', true); return; }
    await enroll(found);
    setStatus(missed.length ? `Added. No face found in ${missed.join(', ')}.` : 'Added to the database.', !!missed.length);
  };
  $('fr-snap').onclick = async () => {
    if (!$('fr-name').value.trim()) { setStatus('Type the person’s name first.', true); return; }
    if (!running || video.readyState < 2) { setStatus('Start the camera or a video first, with the person facing it.', true); return; }
    const f = largest(await describe(video));
    if (!f) { setStatus('No face in view right now.', true); return; }
    await enroll([{ descriptor: f.descriptor, photo: crop(video, f.box, 320, video.videoWidth, video.videoHeight) }]);
    setStatus('Added the face in view to the database.');
  };

  function renderPeople() {
    const ul = $('fr-people'); ul.innerHTML = '';
    $('fr-dbCount').textContent = people.length;
    if (!people.length) { ul.append(el('li', { className: 'empty', textContent: 'Nobody added yet' })); return; }
    people.slice().sort((a, b) => a.name.localeCompare(b.name)).forEach(p => {
      const count = sightings.filter(s => s.personId === p.id).length;
      const li = el('li', {}, [el('img', { src: p.photo, alt: '' }),
        el('div', {}, [el('b', { textContent: p.name }), el('span', { textContent: (p.ref ? p.ref + ' · ' : '') + `seen ${count}×` })])]);
      li.onclick = () => showRecord(p.id);
      ul.append(li);
    });
  }

  // backup / restore: the whole database as one JSON file
  $('fr-backup').onclick = () => {
    if (!people.length) { setStatus('The database is empty.', true); return; }
    download(JSON.stringify({ app: 'peguses-faces', version: 1, people }), `peguses-face-database_${stamp()}.json`, 'application/json');
  };
  const validPerson = p => p && typeof p.id === 'string' && typeof p.name === 'string' && p.name.trim() &&
    typeof p.photo === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(p.photo) && Array.isArray(p.descriptors) && p.descriptors.length &&
    p.descriptors.every(d => Array.isArray(d) && d.length === 128 && d.every(Number.isFinite));
  $('fr-restore').onchange = async e => {
    const file = e.target.files[0]; e.target.value = '';
    if (!file) return;
    try {
      const data = JSON.parse(await file.text()), list = (data && data.people) || [];
      const ok = list.filter(validPerson);
      for (const p of ok) await save({ id: p.id, name: p.name.slice(0, 80), ref: String(p.ref || '').slice(0, 80), notes: String(p.notes || '').slice(0, 4000), photo: p.photo, descriptors: p.descriptors, added: String(p.added || '') });
      await reload();
      setStatus(`Restored ${ok.length} ${ok.length === 1 ? 'person' : 'people'}` + (ok.length < list.length ? `, skipped ${list.length - ok.length} damaged entries.` : '.'), ok.length < list.length);
    } catch (err) { setStatus('That file is not a peguses face database: ' + err.message, true); }
  };

  // ---- record panel
  function showRecord(personId, sightingN) {
    const p = people.find(x => x.id === personId);
    if (!p) { $('fr-record').hidden = true; shown = null; return; }
    const mine = sightings.filter(s => s.personId === personId);
    const s = mine.find(x => x.n === sightingN) || mine[mine.length - 1];
    shown = { personId, sightingN: s && s.n };
    $('fr-recName').textContent = p.name;
    $('fr-recPhoto').src = p.photo;
    $('fr-recSeen').src = s ? s.snap : p.photo;
    $('fr-recSeenCap').textContent = s ? `Seen ${s.time} · ${s.similarity}% match · ${s.source}` : 'Not seen yet this session';
    const dl = $('fr-recFields'); dl.innerHTML = '';
    [['Record ID', p.ref || '—'], ['Photos', p.descriptors.length], ['Times seen', mine.length],
      ['Last seen', mine.length ? mine[mine.length - 1].time : '—'], ['Added', p.added ? new Date(p.added).toLocaleDateString() : '—'], ['Notes', p.notes || '—']]
      .forEach(([k, v]) => dl.append(el('div', { className: k === 'Notes' ? 'wide' : '' }, [el('dt', { textContent: k }), el('dd', { textContent: String(v) })])));
    const ul = $('fr-recSightings'); ul.innerHTML = '';
    if (!mine.length) ul.append(el('li', { className: 'empty', textContent: 'No sightings this session' }));
    mine.slice().reverse().forEach(x => {
      const li = el('li', { className: x === s ? 'in' : '' }, [el('b', { textContent: `${x.similarity}%` }), el('span', { textContent: `${x.time} · ${x.source}${x.videoTime !== null ? ' @ ' + x.videoTime.toFixed(1) + ' s' : ''}` })]);
      li.onclick = () => showRecord(personId, x.n);
      ul.append(li);
    });
    $('fr-record').hidden = false;
  }
  $('fr-recClose').onclick = () => { $('fr-record').hidden = true; shown = null; };
  $('fr-recDelete').onclick = async () => {
    if (!shown) return;
    const p = people.find(x => x.id === shown.personId);
    if (!p || !window.confirm(`Delete ${p.name} and their photos from the database?`)) return;
    await store('readwrite', s => s.delete(p.id));
    $('fr-record').hidden = true; shown = null; await reload();
    setStatus(`${p.name} deleted from the database.`);
  };
  $('fr-recPdf').onclick = async () => {
    const p = shown && people.find(x => x.id === shown.personId);
    if (!p) return;
    const mine = sightings.filter(s => s.personId === p.id), s = mine.find(x => x.n === shown.sightingN);
    try {
      const where = await window.PegusesReport.pdf('peguses-face-report_' + p.name.replace(/[^\w-]+/g, '-').slice(0, 30), 'Face recognition report: ' + p.name, [
        { heading: 'Person', kv: [['Name', p.name], ['Record ID', p.ref || '—'], ['Times seen', mine.length], ['Best match', mine.length ? Math.max(...mine.map(x => x.similarity)) + '%' : '—']] },
        { heading: 'Record notes', note: p.notes || 'None' },
        { heading: 'Database photo', image: p.photo },
        s ? { heading: `Seen ${s.time} (${s.similarity}% match, ${s.source})`, image: s.snap } : null,
        s && s.view ? { heading: 'Full view at that moment', image: s.view } : null,
        { heading: 'Sightings', table: [['Time', 'Source', 'Video time (s)', 'Match %', 'Last seen']].concat(
          mine.map(x => [x.iso, x.source, x.videoTime === null ? '' : x.videoTime.toFixed(1), x.similarity, x.lastTime])) },
        { heading: 'Note', note: 'A match is a likeness score from a face recognition model, not proof of identity. Check it before acting on it.' },
      ].filter(Boolean));
      setStatus(where ? 'Report saved to ' + where : 'Choose “Save as PDF” in the print window.');
    } catch (e) { setStatus('Could not make the PDF: ' + e.message, true); }
  };

  // ---- matches
  function renderSightings() {
    const ul = $('fr-sightings'); ul.innerHTML = '';
    $('fr-count').textContent = sightings.length;
    if (!sightings.length) { ul.append(el('li', { className: 'empty', textContent: 'No matches yet' })); return; }
    sightings.slice().reverse().slice(0, 100).forEach(s => {
      const p = people.find(x => x.id === s.personId);
      const li = el('li', { className: 'match' }, [el('img', { src: s.snap, alt: 'Seen' }), el('img', { src: p ? p.photo : s.snap, alt: 'Database photo' }),
        el('div', {}, [el('b', { textContent: s.name }), el('span', { textContent: `${s.similarity}% · ${s.time} · ${s.source}` })])]);
      li.onclick = () => showRecord(s.personId, s.n);
      ul.append(li);
    });
  }
  function onFaces(list) {
    const t = source === 'camera' ? performance.now() / 1000 : video.currentTime, now = new Date();
    seen.gap = Math.max(5, +$('fr-gap').value || 30);
    faces = list.map(f => {
      const m = F.match(f.descriptor, people, threshold);
      return { box: f.box, person: m && m.person, similarity: m ? F.similarity(m.distance) : 0 };
    });
    // one person can't be two faces at once: keep their best face only
    faces.sort((a, b) => b.similarity - a.similarity).forEach((f, i) => { if (f.person && faces.findIndex(g => g.person === f.person) !== i) f.person = null; });
    let added = false;
    for (const f of faces) {
      if (!f.person) continue;
      const fresh = seen.seen(f.person.id, t);
      let s = open.get(f.person.id);
      if (fresh || !s) {
        s = { n: ++n, personId: f.person.id, name: f.person.name, similarity: f.similarity, source, videoTime: source === 'camera' ? null : video.currentTime,
          time: now.toLocaleTimeString(), iso: now.toISOString(), lastTime: now.toLocaleTimeString(),
          snap: crop(video, f.box, 240, video.videoWidth, video.videoHeight), view: null };
        draw(); s.view = canvas.toDataURL('image/jpeg', 0.7);
        sightings.push(s); open.set(f.person.id, s); added = true;
        if (sightings.length > 300) sightings.shift();
        clips.trigger(f.person.name);
      } else {
        s.lastTime = now.toLocaleTimeString();
        if (f.similarity > s.similarity + 3) { s.similarity = f.similarity; s.snap = crop(video, f.box, 240, video.videoWidth, video.videoHeight); }
      }
    }
    $('fr-known').textContent = faces.filter(f => f.person).length;
    $('fr-unknown').textContent = faces.filter(f => !f.person).length;
    if (added) { renderSightings(); renderPeople(); setStatus('Match: ' + faces.filter(f => f.person).map(f => f.person.name).join(', ')); }
    if (added && shown) showRecord(shown.personId, shown.sightingN);
  }
  $('fr-export').onclick = () => {
    if (!sightings.length) { setStatus('No matches to export yet.', true); return; }
    const q = v => /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
    const ref = id => (people.find(p => p.id === id) || {}).ref || '';
    const rows = ['time_iso,source,video_time_s,name,record_id,match_pct'].concat(sightings.map(s =>
      [s.iso, q(s.source), s.videoTime === null ? '' : s.videoTime.toFixed(2), q(s.name), q(ref(s.personId)), s.similarity].join(',')));
    download(rows.join('\n'), `peguses-face-matches_${stamp()}.csv`, 'text/csv');
  };
  $('fr-clear').onclick = () => { sightings = []; open.clear(); seen.reset(); renderSightings(); renderPeople(); if (shown) showRecord(shown.personId); };

  // ---- drawing
  function draw() {
    const w = canvas.width, h = canvas.height, k = w / (video.videoWidth || w);
    ctx.drawImage(video, 0, 0, w, h);
    ctx.lineWidth = 3; ctx.font = 'bold 17px system-ui, sans-serif';
    for (const f of faces) {
      if (!f.person && !$('fr-showUnknown').checked) continue;
      const x = f.box.x * k, y = f.box.y * k, bw = f.box.width * k, bh = f.box.height * k;
      const col = f.person ? '#3fb950' : '#8b98a5', text = f.person ? `${f.person.name} ${f.similarity}%` : 'Unknown';
      ctx.strokeStyle = col; ctx.strokeRect(x, y, bw, bh);
      const tw = ctx.measureText(text).width, ty = y > 30 ? y - 6 : y + bh + 22;
      ctx.fillStyle = 'rgba(0,0,0,0.72)'; ctx.fillRect(x, ty - 20, tw + 12, 27);
      ctx.fillStyle = col; ctx.fillText(text, x + 6, ty);
    }
  }
  function loop() {
    requestAnimationFrame(loop);
    if (!running || video.readyState < 2) return;
    draw();
    clips.tick();
    const now = performance.now();
    if (api && !busy && !video.paused && now - lastRun > 150) {
      busy = true; lastRun = now;
      describe(video).then(onFaces, e => setStatus('Face recognition error: ' + e.message, true)).finally(() => { busy = false; });
    }
  }

  // ---- sources
  async function listCameras() {
    try {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
      const sel = $('fr-cameraSelect'), current = sel.value;
      sel.innerHTML = '';
      devs.forEach((d, i) => sel.append(el('option', { value: d.deviceId, textContent: d.label || `Camera ${i + 1}` })));
      if (current) sel.value = current;
      if (!devs.length) sel.append(el('option', { textContent: 'No camera found' }));
    } catch { /* no camera API */ }
  }
  function stop(msg) {
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    if (video.src) { URL.revokeObjectURL(video.src); video.removeAttribute('src'); }
    video.srcObject = null; video.load();
    running = false; faces = []; open.clear(); clips.stop();
    $('fr-btnCamera').textContent = 'Start camera';
    $('fr-hint').classList.remove('hidden');
    $('fr-known').textContent = $('fr-unknown').textContent = '0';
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (msg) setStatus(msg);
  }
  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { setStatus('Camera API unavailable. Open this page from http://localhost or https.', true); return; }
    stop();
    try {
      const id = $('fr-cameraSelect').value;
      stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: id ? { exact: id } : undefined, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      video.srcObject = stream; await video.play(); await listCameras();
      source = 'camera'; seen.reset(); running = true;
      $('fr-btnCamera').textContent = 'Stop camera'; $('fr-hint').classList.add('hidden');
      if (!people.length) setStatus('Camera running. Add people to the database to recognise them.');
      ensureModels().catch(() => {});
    } catch (e) { stop(); setStatus('Could not start the camera: ' + e.message, true); }
  }
  async function loadFile(file) {
    if (!file) return;
    stop();
    video.src = URL.createObjectURL(file); video.loop = false;
    source = file.name.slice(0, 60); seen.reset(); running = true;
    $('fr-hint').classList.add('hidden');
    try { await ensureModels(); await video.play(); setStatus('Playing ' + source); }   // wait for the models so no faces are missed
    catch (e) { /* status already says why */ }
  }
  video.addEventListener('loadedmetadata', () => {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (vw && vh) { canvas.width = Math.min(vw, 960); canvas.height = Math.round(canvas.width * vh / vw); }
  });
  video.addEventListener('ended', () => { clips.stop(); setStatus(`Video finished: ${sightings.filter(s => s.source === source).length} matches.`); });
  $('fr-btnCamera').onclick = () => (stream ? stop('Camera stopped') : startCamera());
  $('fr-file').onchange = e => { loadFile(e.target.files[0]); e.target.value = ''; };
  $('fr-strict').oninput = () => { const v = STRICT[$('fr-strict').value]; threshold = v[1]; $('fr-strictOut').textContent = v[0]; };
  window.addEventListener('peguses:leave', e => { if (e.detail === 'faces' && running) stop('Stopped'); });

  const clips = window.PegusesClips.attach({ canvas, ul: $('fr-clips'), player: $('fr-clipPlayer'), auto: $('fr-clipAuto'), on: $('fr-clipOn'), name: 'faces' });
  reload().catch(e => setStatus('The face database could not open: ' + e.message, true));
  renderSightings(); listCameras(); loop();
})();
