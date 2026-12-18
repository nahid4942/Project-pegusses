/* Room People Counter — runs fully in the browser, no video leaves your device.
 *
 * Pipeline: camera frame -> downscale -> grayscale/blur -> background subtraction
 *           -> dilate -> connected components -> perspective-aware size filter
 *           -> tracker (feet point) -> door-line crossing -> IN / OUT counts
 * Also builds a movement heatmap and a "surface activity" percentage.
 */

// ------------------------------------------------------------------ geometry
function side(p, a, b) {
  return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
}

// Half-open test: a point landing exactly on the line is counted once.
function segmentsIntersect(p1, p2, q1, q2) {
  const d1 = side(p1, q1, q2), d2 = side(p2, q1, q2);
  const d3 = side(q1, p1, p2), d4 = side(q2, p1, p2);
  const opp1 = (d1 < 0 && d2 >= 0) || (d2 < 0 && d1 >= 0);
  const opp2 = (d3 < 0 && d4 >= 0) || (d4 < 0 && d3 >= 0);
  return opp1 && opp2;
}

// ------------------------------------------------------------------ detector
class Detector {
  constructor(w, h) {
    this.w = w; this.h = h;
    this.n = w * h;
    this.gray = new Float32Array(this.n);
    this.blur = new Float32Array(this.n);
    this.bg = new Float32Array(this.n);
    this.mask = new Uint8Array(this.n);
    this.dil = new Uint8Array(this.n);
    this.tmp = new Uint8Array(this.n);
    this.seen = new Uint8Array(this.n);
    this.stack = new Int32Array(this.n);
    this.frames = 0;
    this.warmup = 25;
  }

  process(rgba, { threshold = 25, minArea = 140 } = {}) {
    const { w, h, n, gray, blur, bg, mask } = this;

    for (let i = 0, j = 0; i < n; i++, j += 4) {
      gray[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
    }
    // 3x3 box blur to suppress sensor noise
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let s = 0, c = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy; if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx; if (xx < 0 || xx >= w) continue;
            s += gray[yy * w + xx]; c++;
          }
        }
        blur[y * w + x] = s / c;
      }
    }

    if (this.frames === 0) bg.set(blur);
    const fast = this.frames < this.warmup;

    let fg = 0;
    for (let i = 0; i < n; i++) {
      const isFg = Math.abs(blur[i] - bg[i]) > threshold;
      mask[i] = isFg ? 1 : 0;
      if (isFg) fg++;
      // selective update: foreground pixels barely update so people aren’t absorbed instantly
      const rate = fast ? 0.2 : (isFg ? 0.002 : 0.03);
      bg[i] += rate * (blur[i] - bg[i]);
    }
    this.frames++;

    // Sudden global change (auto-exposure, lights) -> relearn the background
    if (!fast && fg / n > 0.5) {
      bg.set(blur);
      mask.fill(0);
      return { dets: [], activity: 0, mask, warming: true };
    }
    const activity = (100 * fg) / n;
    if (fast) return { dets: [], activity: 0, mask, warming: true };

    this._dilate(mask, this.dil, 2);
    const dets = this._components(minArea);
    return { dets, activity, mask, warming: false };
  }

  _dilate(src, dst, r) {
    const { w, h, tmp } = this;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let v = 0;
        for (let k = -r; k <= r && !v; k++) {
          const xx = x + k;
          if (xx >= 0 && xx < w && src[y * w + xx]) v = 1;
        }
        tmp[y * w + x] = v;
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let v = 0;
        for (let k = -r; k <= r && !v; k++) {
          const yy = y + k;
          if (yy >= 0 && yy < h && tmp[yy * w + x]) v = 1;
        }
        dst[y * w + x] = v;
      }
    }
  }

  _components(minArea) {
    const { w, h, dil, seen, stack } = this;
    seen.fill(0);
    const dets = [];
    for (let start = 0; start < this.n; start++) {
      if (!dil[start] || seen[start]) continue;
      let sp = 0, count = 0;
      let minx = w, maxx = 0, miny = h, maxy = 0;
      stack[sp++] = start; seen[start] = 1;
      while (sp) {
        const p = stack[--sp];
        const x = p % w, y = (p / w) | 0;
        count++;
        if (x < minx) minx = x; if (x > maxx) maxx = x;
        if (y < miny) miny = y; if (y > maxy) maxy = y;
        if (x > 0 && dil[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack[sp++] = p - 1; }
        if (x < w - 1 && dil[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack[sp++] = p + 1; }
        if (y > 0 && dil[p - w] && !seen[p - w]) { seen[p - w] = 1; stack[sp++] = p - w; }
        if (y < h - 1 && dil[p + w] && !seen[p + w]) { seen[p + w] = 1; stack[sp++] = p + w; }
      }
      // Perspective compensation for an angled camera: blobs near the top of the
      // frame (far away) are allowed to be smaller than blobs near the bottom.
      const need = minArea * (0.25 + 0.75 * Math.pow(maxy / h, 2));
      if (count < need) continue;
      dets.push({
        pt: [(minx + maxx) / 2, maxy],               // feet point
        box: [minx, miny, maxx - minx + 1, maxy - miny + 1],
      });
    }
    return dets;
  }
}

// ------------------------------------------------------------------- tracker
class Tracker {
  constructor(maxDist = 22, maxMissed = 20) {
    this.tracks = new Map();
    this.nextId = 0;
    this.maxDist = maxDist;
    this.maxMissed = maxMissed;
  }

  update(dets, frameH) {
    const usedT = new Set(), usedD = new Set(), pairs = [];
    for (const [id, t] of this.tracks) {
      const scale = 0.5 + 0.5 * (t.pt[1] / frameH); // closer to camera = moves more pixels
      dets.forEach((d, j) => {
        const dist = Math.hypot(t.pt[0] - d.pt[0], t.pt[1] - d.pt[1]);
        if (dist < this.maxDist * scale + 6) pairs.push([dist, id, j]);
      });
    }
    pairs.sort((a, b) => a[0] - b[0]);
    for (const [, id, j] of pairs) {
      if (usedT.has(id) || usedD.has(j)) continue;
      const t = this.tracks.get(id);
      t.prev = t.pt; t.pt = dets[j].pt; t.box = dets[j].box;
      t.missed = 0; t.hits++;
      t.trail.push(t.pt); if (t.trail.length > 30) t.trail.shift();
      usedT.add(id); usedD.add(j);
    }
    for (const [id, t] of [...this.tracks]) {
      if (!usedT.has(id)) {
        t.missed++;
        if (t.missed > this.maxMissed) this.tracks.delete(id);
      }
    }
    dets.forEach((d, j) => {
      if (usedD.has(j)) return;
      this.tracks.set(this.nextId, {
        id: this.nextId, pt: d.pt, prev: d.pt, box: d.box, missed: 0, hits: 1, trail: [d.pt],
      });
      this.nextId++;
    });
    return [...this.tracks.values()].filter(t => t.missed === 0);
  }
}

// -------------------------------------------------------------- line counter
class LineCounter {
  constructor() { this.line = null; this.last = new Map(); this.in = 0; this.out = 0; }
  setLine(a, b, inside) { this.line = { a, b, inside }; }
  reset() { this.in = 0; this.out = 0; this.last.clear(); }

  update(tracks, frame) {
    const events = [];
    if (!this.line) return events;
    const { a, b, inside } = this.line;
    for (const t of tracks) {
      if (t.hits < 3) continue;                                  // ignore flicker
      if (frame - (this.last.get(t.id) ?? -999) < 30) continue;  // debounce per person
      if (!segmentsIntersect(t.prev, t.pt, a, b)) continue;
      const sc = side(t.pt, a, b), sp = side(t.prev, a, b), si = side(inside, a, b);
      const entering = sc !== 0 ? sc * si > 0 : sp * si < 0;
      if (entering) this.in++; else this.out++;
      this.last.set(t.id, frame);
      events.push({ dir: entering ? 'IN' : 'OUT', id: t.id });
    }
    return events;
  }
}

// ------------------------------------------------------------------- surface
/* A 4-corner floor area drawn on an angled camera view. A homography maps the
 * quad to a real-world rectangle (widthM x depthM), which gives:
 *   - perspective-correct activity (a far patch of floor counts as much as a near one)
 *   - real-world active area in m²
 *   - top-down floor positions for people
 * Corner order after Surface.order(): top-left, top-right, bottom-right, bottom-left
 * (top = far from camera). Width = far edge, depth = left edge.
 */
class Surface {
  constructor(pts, widthM = 4, depthM = 3) {
    this.pts = pts; this.widthM = widthM; this.depthM = depthM;
    this.cells = new Uint8Array(Surface.GRID * Surface.GRID);
    this.valid = this._build();
  }

  static order(pts) {
    const s = [...pts].sort((p, q) => p[1] - q[1]);
    const top = s.slice(0, 2).sort((p, q) => p[0] - q[0]);
    const bot = s.slice(2).sort((p, q) => p[0] - q[0]);
    return [top[0], top[1], bot[1], bot[0]];
  }

  _build() {
    const [p0, p1, p2, p3] = this.pts;
    const cr = (a, b, c) => (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    const cs = [cr(p0, p1, p2), cr(p1, p2, p3), cr(p2, p3, p0), cr(p3, p0, p1)];
    this.sign = cs.every(c => c > 1e-6) ? 1 : cs.every(c => c < -1e-6) ? -1 : 0;
    if (!this.sign) return false;                       // not convex / degenerate

    const [x0, y0] = p0, [x1, y1] = p1, [x2, y2] = p2, [x3, y3] = p3;
    const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
    const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
    const det = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(det) < 1e-9) return false;
    const g = (dx3 * dy2 - dx2 * dy3) / det;
    const h = (dx1 * dy3 - dx3 * dy1) / det;
    const a = x1 - x0 + g * x1, b = x3 - x0 + h * x3, c = x0;
    const d = y1 - y0 + g * y1, e = y3 - y0 + h * y3, f = y0;
    this.m = { a, b, c, d, e, f, g, h };

    // inverse of [[a b c],[d e f],[g h 1]] via adjugate
    const A = e - f * h, B = f * g - d, C = d * h - e * g;
    const D = c * h - b, E = a - c * g, F = b * g - a * h;
    const Gc = b * f - c * e, H = c * d - a * f, I = a * e - b * d;
    const dt = a * A + b * B + c * C;
    if (Math.abs(dt) < 1e-12) return false;
    this.inv = [[A / dt, D / dt, Gc / dt], [B / dt, E / dt, H / dt], [C / dt, F / dt, I / dt]];
    return true;
  }

  toImage(u, v) {
    const { a, b, c, d, e, f, g, h } = this.m;
    const den = g * u + h * v + 1;
    return [(a * u + b * v + c) / den, (d * u + e * v + f) / den];
  }

  toFloor(p) {
    const r = this.inv;
    const w = r[2][0] * p[0] + r[2][1] * p[1] + r[2][2];
    return [(r[0][0] * p[0] + r[0][1] * p[1] + r[0][2]) / w,
            (r[1][0] * p[0] + r[1][1] * p[1] + r[1][2]) / w];
  }

  // point-in-convex-quad in image space (robust near the horizon)
  inside(p) {
    if (!this.valid) return false;
    for (let i = 0; i < 4; i++) {
      const a = this.pts[i], b = this.pts[(i + 1) % 4];
      if (side(p, a, b) * this.sign < 0) return false;
    }
    return true;
  }

  // Sample a regular grid over the real-world rectangle and look up the motion mask.
  measure(mask, w, h) {
    const G = Surface.GRID, cells = this.cells;
    let active = 0;
    for (let j = 0; j < G; j++) {
      const v = (j + 0.5) / G;
      for (let i = 0; i < G; i++) {
        const [x, y] = this.toImage((i + 0.5) / G, v);
        const xi = Math.round(x), yi = Math.round(y);
        const on = xi >= 0 && xi < w && yi >= 0 && yi < h && mask[yi * w + xi] ? 1 : 0;
        cells[j * G + i] = on; active += on;
      }
    }
    return { frac: active / (G * G), cells };
  }
}
Surface.GRID = 48;

if (typeof module !== 'undefined') module.exports = { Detector, Tracker, LineCounter, Surface, side, segmentsIntersect };

// ====================================================================== UI
if (typeof document !== 'undefined') {
  const PROC_W = 160;
  const G = Surface.GRID;
  const $ = id => document.getElementById(id);
  const video = $('video'), canvas = $('view'), ctx = canvas.getContext('2d');
  const procCanvas = document.createElement('canvas');
  const pctx = procCanvas.getContext('2d', { willReadFrequently: true });
  const heatCanvas = document.createElement('canvas');
  const hctx = heatCanvas.getContext('2d');
  const maskCanvas = document.createElement('canvas');
  const mctx = maskCanvas.getContext('2d');

  let detector, tracker = new Tracker(), counter = new LineCounter();
  let PW = PROC_W, PH = 90;
  let heat = null, heatMax = 1;
  let floorHeat = new Float32Array(G * G), floorMax = 1;
  let stream = null, running = false, clips = null, lastTracks = [], lastMask = null;
  let isFile = false, analyzing = false, fileUrl = null, fileName = '', seeking = false;
  let frameNo = 0, lastFpsT = performance.now(), fpsFrames = 0, fps = 0;
  let mode = null;                 // null | 'line' | 'surface' (what the next clicks do)
  let lineClicks = [], surfClicks = [];
  let lineNorm = null;             // {a,b,inside} normalized 0..1
  let surfaceNorm = null;          // 4 ordered corners, normalized 0..1
  let surface = null;              // Surface in processing coords
  let drag = null, dragBackup = null;
  const events = [];

  // ---- settings persistence -------------------------------------------
  const saved = (() => { try { return JSON.parse(localStorage.getItem('pc-settings')) || {}; } catch { return {}; } })();
  function save() {
    try {
      localStorage.setItem('pc-settings', JSON.stringify({
        thr: $('thr').value, minArea: $('minArea').value, showHeat: $('showHeat').checked,
        showMask: $('showMask').checked, mirror: $('mirror').checked,
        ignoreOutside: $('ignoreOutside').checked, surfW: $('surfW').value, surfD: $('surfD').value,
        line: lineNorm, surface: surfaceNorm,
      }));
    } catch { /* storage may be unavailable */ }
  }
  if (saved.thr) $('thr').value = saved.thr;
  if (saved.minArea) $('minArea').value = saved.minArea;
  if (saved.showHeat !== undefined) $('showHeat').checked = saved.showHeat;
  if (saved.showMask !== undefined) $('showMask').checked = saved.showMask;
  if (saved.mirror !== undefined) $('mirror').checked = saved.mirror;
  if (saved.ignoreOutside !== undefined) $('ignoreOutside').checked = saved.ignoreOutside;
  if (saved.surfW) $('surfW').value = saved.surfW;
  if (saved.surfD) $('surfD').value = saved.surfD;
  if (saved.line) lineNorm = saved.line;
  if (Array.isArray(saved.surface) && saved.surface.length === 4) surfaceNorm = saved.surface;
  mode = lineNorm ? null : 'line';
  $('thrOut').textContent = $('thr').value;
  $('minOut').textContent = $('minArea').value;

  function setStatus(msg, err = false) {
    const s = $('status'); s.textContent = msg; s.classList.toggle('error', err);
  }

  // ---- source handling -------------------------------------------------
  async function listCameras() {
    try {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
      const sel = $('cameraSelect');
      sel.innerHTML = '';
      devs.forEach((d, i) => {
        const o = document.createElement('option');
        o.value = d.deviceId; o.textContent = d.label || `Camera ${i + 1}`;
        sel.appendChild(o);
      });
      if (!devs.length) sel.innerHTML = '<option>No camera found</option>';
    } catch { /* ignore */ }
  }

  function stopStream() {
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    if (clips) clips.stop();
  }

  async function startCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus('Camera API unavailable. Serve this page over http://localhost or https.', true);
      return;
    }
    try {
      stopStream();
      const id = $('cameraSelect').value;
      stream = await navigator.mediaDevices.getUserMedia({
        video: { deviceId: id ? { exact: id } : undefined, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      isFile = false; analyzing = false; $('videoCard').hidden = true;
      attnReset();
      video.loop = false; video.playbackRate = 1;
      video.srcObject = stream;
      await video.play();
      await listCameras();
      setStatus('Camera running');
    } catch (e) {
      setStatus('Could not start camera: ' + e.message, true);
    }
  }

  function loadVideoFile(file, autoplay = true) {
    stopStream();
    analyzing = false;
    video.srcObject = null;
    if (fileUrl) URL.revokeObjectURL(fileUrl);
    fileUrl = URL.createObjectURL(file);
    isFile = true; fileName = file.name;
    counter.reset(); events.length = 0; frameNo = 0; if (window.PegusesMerge) PegusesMerge.reset();
    renderLog(); renderStats(0, null, null);
    attnReset(); znReset();
    video.src = fileUrl;
    video.loop = $('vc-loop').checked;
    video.playbackRate = +$('vc-speed').value;
    $('videoCard').hidden = false;
    $('vc-analyze').textContent = 'Analyze whole video';
    $('vc-prog').style.width = '0%';
    if (autoplay) video.play().then(() => setStatus('Playing ' + file.name)).catch(e => setStatus(e.message, true));
  }

  // ---- video file controls ----------------------------------------------
  const fmtTime = s => {
    s = Math.max(0, s || 0);
    return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
  };

  function updateVideoUI() {
    if (!isFile) return;
    const d = isFinite(video.duration) ? video.duration : 0;
    if (!seeking && !analyzing) $('vc-seek').value = d ? Math.round(video.currentTime / d * 1000) : 0;
    $('vc-time').textContent = fmtTime(video.currentTime) + ' / ' + fmtTime(d);
    $('vc-play').textContent = video.ended ? 'Replay' : (video.paused ? 'Play' : 'Pause');
  }

  function freshTracking() {
    tracker = new Tracker();
    counter.last.clear();
    attnDropTracks();
    znForget();
  }

  function resetAnalysis() {
    counter.reset(); events.length = 0; frameNo = 0; if (window.PegusesMerge) PegusesMerge.reset();
    tracker = new Tracker(); detector = new Detector(PW, PH);
    if (heat) { heat.fill(0); heatMax = 1; }
    resetFloor();
    renderLog(); renderStats(0, null, null);
    attnReset(); znReset();
  }

  // redraw the paused frame with the door line / surface (no counting)
  function repaintStatic() {
    if (!isFile || analyzing || video.readyState < 2) return;
    drawFrame(ctx, canvas.width, canvas.height);
    drawSurface();
    drawLine();
    znDraw();
    attnDrawZone();
  }

  async function analyzeVideo() {
    if (analyzing) { analyzing = false; return; }          // second press = stop
    const dur = video.duration;
    if (!isFile || !dur || !isFinite(dur) || !running) { setStatus('Load a video file first.', true); return null; }
    const step = 1 / +$('vc-rate').value;
    video.pause();
    video.loop = false;
    resetAnalysis();
    analyzing = true;
    $('vc-analyze').textContent = 'Stop analysis';
    const seekTo = t => new Promise(res => {
      if (Math.abs(video.currentTime - t) < 1e-3 && video.readyState >= 2) { res(); return; }
      let done = false;
      const fin = () => { if (done) return; done = true; video.removeEventListener('seeked', fin); res(); };
      video.addEventListener('seeked', fin);
      setTimeout(fin, 3000);                                // safety net if a seek never reports back
      video.currentTime = t;
    });
    const t0 = performance.now();
    let t = 0, n = 0;
    try {
      while (analyzing && t < dur) {
        await seekTo(Math.min(t, Math.max(0, dur - 0.001)));
        if (video.readyState >= 2) processFrame();
        n++; t += step;
        $('vc-prog').style.width = Math.min(100, t / dur * 100).toFixed(1) + '%';
        $('vc-time').textContent = fmtTime(Math.min(t, dur)) + ' / ' + fmtTime(dur);
        $('vc-seek').value = Math.round(Math.min(1, t / dur) * 1000);
        setStatus(`Analyzing ${fileName} — ${Math.min(100, Math.round(t / dur * 100))}% · IN ${counter.in} · OUT ${counter.out}`);
      }
    } catch (e) {
      setStatus('Analysis failed: ' + e.message, true);
    }
    const finished = t >= dur;
    analyzing = false;
    $('vc-analyze').textContent = 'Analyze whole video';
    if (finished) $('vc-prog').style.width = '100%';
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    setStatus(finished
      ? `Analysis complete (${n} frames in ${secs}s) — IN ${counter.in}, OUT ${counter.out}, still in room ${Math.max(0, counter.in - counter.out)}${attnSummary()}`
      : `Analysis stopped at ${fmtTime(video.currentTime)} — IN ${counter.in}, OUT ${counter.out}`);
    updateVideoUI();
    return { finished, frames: n };
  }

  // ---- folder analysis: Analyze each video in turn, one summary row per file
  const VIDEO_EXT = /\.(mp4|webm|mov|mkv|avi|m4v|ogv|3gp)$/i;
  let batch = null;
  async function runBatch(list) {
    const files = [...list].filter(f => f.type.startsWith('video/') || VIDEO_EXT.test(f.name))
      .sort((a, b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name, undefined, { numeric: true }));
    if (!files.length) { setStatus('No video files in that folder.', true); return; }
    if (batch && batch.running) { setStatus('A folder is already being analysed.', true); return; }
    batch = { rows: [], stop: false, running: true, started: new Date() };
    $('batchCard').hidden = false; $('bt-stop').hidden = false; renderBatch();
    for (let i = 0; i < files.length && !batch.stop; i++) {
      const f = files[i], name = f.webkitRelativePath || f.name;
      $('bt-now').textContent = `Video ${i + 1} of ${files.length}: ${name}`;
      const opened = await new Promise(res => {
        const on = e => { video.removeEventListener('loadedmetadata', on); video.removeEventListener('error', on); res(e.type === 'loadedmetadata'); };
        video.addEventListener('loadedmetadata', on); video.addEventListener('error', on);
        loadVideoFile(f, false);
      });
      const r = opened ? await analyzeVideo() : null;
      batch.rows.push(r ? { file: name, dur: video.duration, frames: r.frames, done: r.finished, in: counter.in, out: counter.out, zones: zm.stats(znNow()) }
        : { file: name, error: 'could not open' });
      renderBatch();
    }
    batch.running = false; $('bt-stop').hidden = true;
    $('bt-now').textContent = `${batch.stop ? 'Stopped after' : 'Done:'} ${batch.rows.length} of ${files.length} videos`;
    if (batch.rows.length) downloadBatch();
  }
  function renderBatch() {
    $('bt-list').innerHTML = batch.rows.slice().reverse().map(r => r.error
      ? `<li class="out"><b>${esc(r.file)}</b><span>${r.error}</span></li>`
      : `<li class="in"><b>${esc(r.file)}</b><span>${fmtTime(r.dur)} · IN ${r.in} · OUT ${r.out}${r.done ? '' : ' · stopped early'}</span></li>`).join('')
      || '<li class="empty">Starting…</li>';
  }
  function batchRows() {
    const zones = znDefs.map(z => z.name);
    const head = ['file', 'duration_s', 'frames_analysed', 'finished', 'in', 'out', 'still_inside', 'error']
      .concat(...zones.map(z => ['entries', 'exits', 'peak', 'avg_stay_s'].map(k => `${z} ${k}`)));
    return [head, ...batch.rows.map(r => {
      if (r.error) return [r.file, '', '', '', '', '', '', r.error].concat(zones.flatMap(() => ['', '', '', '']));
      const zs = zones.flatMap(n => { const s = r.zones.find(x => x.name === n); return s ? [s.entries, s.exits, s.peak, +s.avgStay.toFixed(1)] : ['', '', '', '']; });
      return [r.file, +r.dur.toFixed(1), r.frames, r.done ? 'yes' : 'no', r.in, r.out, Math.max(0, r.in - r.out), ''].concat(zs);
    })];
  }
  const batchCsv = () => batchRows().map(r => r.map(c => csvCell(String(c))).join(',')).join('\n');
  function downloadBatch() {
    const d = batch.started, pad = x => String(x).padStart(2, '0');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([batchCsv()], { type: 'text/csv' }));
    a.download = `peguses-folder-summary_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
  $('batchInput').onchange = e => { const fs = [...e.target.files]; e.target.value = ''; runBatch(fs); };
  $('bt-stop').onclick = () => { if (batch) { batch.stop = true; analyzing = false; } };
  $('bt-csv').onclick = () => { if (batch && batch.rows.length) downloadBatch(); else setStatus('No videos analysed yet.', true); };

  ['timeupdate', 'play', 'pause', 'ended', 'durationchange'].forEach(ev => video.addEventListener(ev, updateVideoUI));
  video.addEventListener('ended', () => {
    if (isFile && !analyzing) setStatus(`Finished ${fileName} — IN ${counter.in}, OUT ${counter.out}, still in room ${Math.max(0, counter.in - counter.out)}`);
  });
  video.addEventListener('seeked', () => { if (isFile && !analyzing && video.paused) repaintStatic(); });

  $('vc-play').onclick = () => {
    if (!isFile) return;
    if (video.ended) { video.currentTime = 0; resetAnalysis(); }
    if (video.paused) video.play(); else video.pause();
  };
  $('vc-restart').onclick = () => {
    if (!isFile) return;
    analyzing = false;
    video.currentTime = 0;
    resetAnalysis();
    video.play();
  };
  $('vc-speed').onchange = () => { video.playbackRate = +$('vc-speed').value; };
  $('vc-loop').onchange = () => { video.loop = $('vc-loop').checked; };
  $('vc-seek').oninput = () => {
    if (!isFile || analyzing || !isFinite(video.duration)) return;
    seeking = true;
    video.currentTime = +$('vc-seek').value / 1000 * video.duration;
    freshTracking();                                        // a jump would otherwise look like people teleporting across the door line
  };
  $('vc-seek').onchange = () => { seeking = false; };
  $('vc-analyze').onclick = analyzeVideo;

  video.addEventListener('loadedmetadata', () => {
    const vw = video.videoWidth, vh = video.videoHeight;
    const cw = Math.min(vw, 960);
    canvas.width = cw; canvas.height = Math.round(cw * vh / vw);
    PW = PROC_W; PH = Math.round(PROC_W * vh / vw);
    procCanvas.width = heatCanvas.width = maskCanvas.width = PW;
    procCanvas.height = heatCanvas.height = maskCanvas.height = PH;
    detector = new Detector(PW, PH);
    tracker = new Tracker();
    znForget();
    heat = new Float32Array(PW * PH); heatMax = 1;
    syncLine();
    syncSurface();
    running = true;
  });

  // ---- door line ---------------------------------------------------------
  function syncLine() {
    if (lineNorm) {
      counter.setLine(
        [lineNorm.a[0] * PW, lineNorm.a[1] * PH],
        [lineNorm.b[0] * PW, lineNorm.b[1] * PH],
        [lineNorm.inside[0] * PW, lineNorm.inside[1] * PH]);
    }
    updateHint();
  }

  // ---- floor surface -----------------------------------------------------
  function surfaceDims() { return [+$('surfW').value || 4, +$('surfD').value || 3]; }

  function resetFloor() { floorHeat.fill(0); floorMax = 1; }

  function sizeFloorMap() {
    const [W, D] = surfaceDims();
    const c = $('floorMap');
    c.width = 300;
    c.height = Math.max(100, Math.min(420, Math.round(300 * D / W)));
  }

  function syncSurface() {
    const [W, D] = surfaceDims();
    if (surfaceNorm) {
      surface = new Surface(surfaceNorm.map(p => [p[0] * PW, p[1] * PH]), W, D);
      if (!surface.valid && drag === null) { surface = null; surfaceNorm = null; }
    } else surface = null;
    $('areaInfo').textContent = surface
      ? `Total area: ${(W * D).toFixed(1)} m². Width = far edge, depth = left edge. Drag a corner to adjust.`
      : 'Click the 4 corners of a floor area (a square or rectangle seen at an angle), then enter its real width and depth.';
    sizeFloorMap();
    updateHint();
  }

  // ---- hints and clicks --------------------------------------------------
  function updateHint() {
    const h = $('hint');
    if (!mode) { h.classList.add('hidden'); return; }
    h.classList.remove('hidden');
    if (mode === 'line') {
      h.textContent = ['Click door point 1', 'Click door point 2', 'Click a point INSIDE the room'][lineClicks.length]
        + ` (${lineClicks.length + 1}/3)`;
    } else if (mode === 'poly') {
      h.textContent = znClicks.length < 3 ? `Click zone corner ${znClicks.length + 1} (at least 3)`
        : 'Click the next corner, or click the first corner to close the zone';
    } else if (mode === 'zone') {
      h.textContent = `Click corner ${zoneClicks.length + 1}/2 of the viewing area (where customers stand to see the poster)`;
    } else {
      h.textContent = `Click floor corner ${surfClicks.length + 1}/4 — any order, around the area`;
    }
  }

  function normPos(e) {
    const r = canvas.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
  }

  canvas.addEventListener('click', e => {
    if (!mode) return;
    const p = normPos(e);
    if (mode === 'zone') { attnZoneClick(p); updateHint(); repaintStatic(); return; }
    if (mode === 'poly') { znClick(p); updateHint(); repaintStatic(); return; }
    if (mode === 'line') {
      lineClicks.push(p);
      if (lineClicks.length === 3) {
        lineNorm = { a: lineClicks[0], b: lineClicks[1], inside: lineClicks[2] };
        lineClicks = []; mode = null;
        syncLine(); save();
      }
    } else {
      surfClicks.push(p);
      if (surfClicks.length === 4) {
        const ordered = Surface.order(surfClicks);
        const test = new Surface(ordered.map(q => [q[0] * PW, q[1] * PH]));
        surfClicks = [];
        if (!test.valid) {
          setStatus("Those 4 corners don’t form a convex shape — try again.", true);
          setTimeout(() => setStatus('Running'), 2500);
        } else {
          surfaceNorm = ordered; mode = null;
          resetFloor(); syncSurface(); save();
        }
      }
    }
    updateHint();
    repaintStatic();
  });

  // drag a surface corner to adjust it
  canvas.addEventListener('pointerdown', e => {
    if (mode || !surfaceNorm) return;
    const r = canvas.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    let best = -1, bd = 16;
    surfaceNorm.forEach((p, i) => {
      const d = Math.hypot(p[0] * r.width - mx, p[1] * r.height - my);
      if (d < bd) { bd = d; best = i; }
    });
    if (best >= 0) {
      drag = best;
      dragBackup = surfaceNorm.map(p => [...p]);
      canvas.setPointerCapture(e.pointerId);
    }
  });
  canvas.addEventListener('pointermove', e => {
    if (drag === null) return;
    const p = normPos(e);
    surfaceNorm[drag] = [Math.min(1, Math.max(0, p[0])), Math.min(1, Math.max(0, p[1]))];
    syncSurface();
  });
  const endDrag = () => {
    if (drag === null) return;
    drag = null;
    const ordered = Surface.order(surfaceNorm);
    const test = new Surface(ordered.map(q => [q[0] * PW, q[1] * PH]));
    surfaceNorm = test.valid ? ordered : dragBackup;
    dragBackup = null;
    resetFloor(); syncSurface(); save();
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  // ---- controls ----------------------------------------------------------
  $('startCam').onclick = startCamera;
  $('fileInput').onchange = e => e.target.files[0] && loadVideoFile(e.target.files[0]);
  $('thr').oninput = () => { $('thrOut').textContent = $('thr').value; save(); };
  $('minArea').oninput = () => { $('minOut').textContent = $('minArea').value; save(); };
  ['showHeat', 'showMask', 'mirror', 'ignoreOutside'].forEach(id => $(id).onchange = save);
  $('resetHeat').onclick = () => { if (heat) { heat.fill(0); heatMax = 1; } resetFloor(); };
  $('resetCounts').onclick = () => { counter.reset(); events.length = 0; if (window.PegusesMerge) PegusesMerge.reset(); renderLog(); renderStats(0, null, null); attnReset(); znReset(); };

  $('redrawLine').onclick = () => {
    lineNorm = null; lineClicks = []; counter.line = null; mode = 'line'; updateHint(); save();
  };
  $('drawSurface').onclick = () => {
    surfaceNorm = null; surface = null; surfClicks = []; mode = 'surface';
    syncSurface(); save();
  };
  $('clearSurface').onclick = () => {
    surfaceNorm = null; surface = null; surfClicks = [];
    if (mode === 'surface') mode = null;
    resetFloor(); syncSurface(); save();
  };
  ['surfW', 'surfD'].forEach(id => $(id).onchange = () => { resetFloor(); syncSurface(); save(); });

  $('exportCsv').onclick = () => {
    const rows = ['time,direction,track_id', ...events.map(e => `${e.time},${e.dir},${e.id}`)];
    window.PegusesShare.show('Events (CSV)', rows.join('\n'));
  };

  function renderLog() {
    if (window.PegusesMerge) return PegusesMerge.render();
    const ul = $('log');
    if (!events.length) { ul.innerHTML = '<li class="empty">No events yet</li>'; return; }
    ul.innerHTML = events.slice(-50).reverse().map(e =>
      `<li class="${e.dir.toLowerCase()}"><b>${e.dir}</b><span>person #${e.id}</span><span>${e.time}</span></li>`).join('');
  }

  function renderStats(activity, zone, inZone) {
    const T = window.PegusesMerge ? PegusesMerge.totals() : { in: counter.in, out: counter.out };
    $('countIn').textContent = T.in;
    $('countOut').textContent = T.out;
    $('countRoom').textContent = Math.max(0, T.in - T.out);
    $('activity').textContent = activity.toFixed(1) + '%';
    $('countZone').textContent = inZone === null ? '—' : inZone;
    if (zone && surface) {
      $('activeArea').textContent = `${(zone.frac * surface.widthM * surface.depthM).toFixed(2)} m² of ${(surface.widthM * surface.depthM).toFixed(1)} m²`;
    } else $('activeArea').textContent = '—';
  }

  // ---- drawing -----------------------------------------------------------
  function jet(t) {
    const c = v => Math.max(0, Math.min(1, v));
    return [255 * c(1.5 - Math.abs(4 * t - 3)), 255 * c(1.5 - Math.abs(4 * t - 2)), 255 * c(1.5 - Math.abs(4 * t - 1))];
  }

  function quadPath(pts) {
    ctx.beginPath();
    pts.forEach((p, i) => {
      const x = p[0] * canvas.width, y = p[1] * canvas.height;
      if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    });
    ctx.closePath();
  }

  function drawHeat() {
    const img = hctx.createImageData(PW, PH);
    for (let i = 0; i < heat.length; i++) {
      const t = Math.min(1, heat[i] / heatMax);
      if (t < 0.04) continue;
      const [r, g, b] = jet(t);
      img.data[i * 4] = r; img.data[i * 4 + 1] = g; img.data[i * 4 + 2] = b;
      img.data[i * 4 + 3] = Math.min(255, t * 280);
    }
    hctx.putImageData(img, 0, 0);
    ctx.save();
    if (surfaceNorm && surface) { quadPath(surfaceNorm); ctx.clip(); }   // heat only on the floor surface
    ctx.globalAlpha = 0.55;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(heatCanvas, 0, 0, canvas.width, canvas.height);
    ctx.restore();
  }

  function drawMask(mask) {
    const img = mctx.createImageData(PW, PH);
    for (let i = 0; i < mask.length; i++) {
      if (mask[i]) { img.data[i * 4] = 255; img.data[i * 4 + 3] = 140; }
    }
    mctx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(maskCanvas, 0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
  }

  function drawSurface() {
    const pts = surfaceNorm || surfClicks;
    if (!pts.length) return;
    const P = p => [p[0] * canvas.width, p[1] * canvas.height];
    if (surfaceNorm) {
      // dim everything outside the surface
      ctx.save();
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      ctx.beginPath();
      ctx.rect(0, 0, canvas.width, canvas.height);
      pts.forEach((p, i) => { const [x, y] = P(p); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
      ctx.closePath();
      ctx.fill('evenodd');
      ctx.restore();
      quadPath(pts);
      ctx.fillStyle = 'rgba(77,208,255,0.08)'; ctx.fill();
    }
    ctx.strokeStyle = '#4dd0ff'; ctx.lineWidth = 2.5;
    ctx.beginPath();
    pts.forEach((p, i) => { const [x, y] = P(p); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
    if (surfaceNorm) ctx.closePath();
    ctx.stroke();
    pts.forEach(p => {
      const [x, y] = P(p);
      ctx.fillStyle = '#4dd0ff'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
      ctx.fillRect(x - 6, y - 6, 12, 12); ctx.strokeRect(x - 6, y - 6, 12, 12);
    });
    if (surfaceNorm && surface) {
      const [x, y] = P(pts[0]);
      ctx.fillStyle = '#4dd0ff'; ctx.font = 'bold 14px system-ui';
      ctx.fillText(`${surface.widthM} × ${surface.depthM} m`, x + 10, y - 10);
    }
  }

  function drawLine() {
    const pts = lineNorm ? [lineNorm.a, lineNorm.b, lineNorm.inside] : lineClicks;
    const P = p => [p[0] * canvas.width, p[1] * canvas.height];
    pts.forEach((p, i) => {
      const [x, y] = P(p);
      ctx.fillStyle = i < 2 ? '#ffd866' : '#ff66ff';
      ctx.beginPath(); ctx.arc(x, y, 6, 0, 7); ctx.fill();
    });
    if (pts.length >= 2) {
      const [ax, ay] = P(pts[0]), [bx, by] = P(pts[1]);
      ctx.strokeStyle = '#ffd866'; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
      if (lineNorm) {
        // arrow showing which direction counts as IN
        const mx = (ax + bx) / 2, my = (ay + by) / 2;
        let nx = -(by - ay), ny = bx - ax;
        const len = Math.hypot(nx, ny) || 1; nx /= len; ny /= len;
        const [ix, iy] = P(lineNorm.inside);
        if (nx * (ix - mx) + ny * (iy - my) < 0) { nx = -nx; ny = -ny; }
        const ex = mx + nx * 40, ey = my + ny * 40;
        ctx.strokeStyle = '#3fb950'; ctx.fillStyle = '#3fb950'; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(mx, my); ctx.lineTo(ex, ey); ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(ex + nx * 8, ey + ny * 8);
        ctx.lineTo(ex - ny * 7, ey + nx * 7);
        ctx.lineTo(ex + ny * 7, ey - nx * 7);
        ctx.fill();
        ctx.font = 'bold 14px system-ui'; ctx.fillText('IN', ex + nx * 12 - 8, ey + ny * 12 + 5);
      }
    }
  }

  function drawTracks(tracks) {
    const k = canvas.width / PW;
    ctx.lineWidth = 2; ctx.font = 'bold 14px system-ui';
    for (const t of tracks) {
      const [x, y, w, h] = t.box.map(v => v * k);
      ctx.strokeStyle = '#3fb950';
      ctx.strokeRect(x, y, w, h);
      ctx.fillStyle = '#3fb950';
      ctx.fillText(window.PegusesPeople ? PegusesPeople.label(1, t.id) : '#' + t.id, x, y - 6);
      ctx.strokeStyle = '#4dd0ff';
      ctx.beginPath();
      t.trail.forEach((p, i) => i ? ctx.lineTo(p[0] * k, p[1] * k) : ctx.moveTo(p[0] * k, p[1] * k));
      ctx.stroke();
      ctx.fillStyle = '#f85149';
      ctx.beginPath(); ctx.arc(t.pt[0] * k, t.pt[1] * k, 5, 0, 7); ctx.fill();
    }
  }

  // top-down view of the surface: accumulated heat + where people stand right now
  function drawFloorMap(tracks) {
    const c = $('floorMap'), f = c.getContext('2d');
    const cw = c.width, ch = c.height;
    f.fillStyle = '#0b0f14'; f.fillRect(0, 0, cw, ch);
    if (!surface || !surface.valid) {
      f.fillStyle = '#8b98a5'; f.font = '13px system-ui'; f.textAlign = 'center';
      f.fillText('Draw a surface to see the floor map', cw / 2, ch / 2);
      f.textAlign = 'start';
      return;
    }
    const cellW = cw / G, cellH = ch / G;
    for (let j = 0; j < G; j++) {
      for (let i = 0; i < G; i++) {
        const t = Math.min(1, floorHeat[j * G + i] / floorMax);
        if (t < 0.04) continue;
        const [r, g, b] = jet(t);
        f.fillStyle = `rgba(${r | 0},${g | 0},${b | 0},${Math.min(1, t * 1.4)})`;
        f.fillRect(i * cellW, j * cellH, cellW + 0.5, cellH + 0.5);
      }
    }
    f.strokeStyle = 'rgba(255,255,255,0.14)'; f.lineWidth = 1;
    for (let m = 1; m < surface.widthM; m++) {
      const x = (m / surface.widthM) * cw; f.beginPath(); f.moveTo(x, 0); f.lineTo(x, ch); f.stroke();
    }
    for (let m = 1; m < surface.depthM; m++) {
      const y = (m / surface.depthM) * ch; f.beginPath(); f.moveTo(0, y); f.lineTo(cw, y); f.stroke();
    }
    f.strokeStyle = '#4dd0ff'; f.lineWidth = 2; f.strokeRect(1, 1, cw - 2, ch - 2);
    f.fillStyle = '#8b98a5'; f.font = '11px system-ui';
    f.fillText('far', 6, 14); f.fillText('near', 6, ch - 6);
    f.fillText('1 m grid', cw - 52, ch - 6);
    f.font = 'bold 12px system-ui';
    for (const t of tracks) {
      const [u, v] = surface.toFloor(t.pt);
      if (u < -0.05 || u > 1.05 || v < -0.05 || v > 1.05) continue;
      const x = u * cw, y = v * ch;
      f.fillStyle = '#3fb950'; f.strokeStyle = '#fff'; f.lineWidth = 1.5;
      f.beginPath(); f.arc(x, y, 6, 0, 7); f.fill(); f.stroke();
      f.fillStyle = '#fff'; f.fillText('#' + t.id, x + 9, y + 4);
    }
  }

  // ---- main loop ---------------------------------------------------------
  function drawFrame(c, w, h) {
    c.save();
    if ($('mirror').checked) { c.translate(w, 0); c.scale(-1, 1); }
    c.drawImage(video, 0, 0, w, h);
    c.restore();
  }

  function loop() {
    requestAnimationFrame(loop);
    if (running && !analyzing && clips) clips.tick();   // keeps ticking while paused so a clip can finish
    if (!running || analyzing || video.readyState < 2 || (video.paused && !stream)) return;
    processFrame();
  }

  // one analysis step: draw, detect, track, count. Used by live playback and by Analyze.
  function processFrame() {
    drawFrame(ctx, canvas.width, canvas.height);
    drawFrame(pctx, PW, PH);
    const rgba = pctx.getImageData(0, 0, PW, PH).data;

    const res = detector.process(rgba, {
      threshold: +$('thr').value, minArea: +$('minArea').value,
    });
    const hasSurface = !!(surface && surface.valid);
    let dets = res.dets;
    if (hasSurface && $('ignoreOutside').checked) dets = dets.filter(d => surface.inside(d.pt));
    const tracks = tracker.update(dets, PH);
    lastTracks = tracks; lastMask = res.mask;
    frameNo++;
    if (window.PegusesPeople) PegusesPeople.update(1, tracks, frameNo, canvas, isFile ? fmtTime(video.currentTime) : new Date().toLocaleTimeString());

    for (let i = 0; i < heat.length; i++) {
      heat[i] = heat[i] * 0.998 + res.mask[i];
      if (heat[i] > heatMax) heatMax = heat[i];
    }

    // perspective-corrected activity over the real-world surface
    let zone = null, inZone = null;
    if (hasSurface && !res.warming) {
      zone = surface.measure(res.mask, PW, PH);
      for (let k = 0; k < floorHeat.length; k++) {
        floorHeat[k] = floorHeat[k] * 0.998 + zone.cells[k];
        if (floorHeat[k] > floorMax) floorMax = floorHeat[k];
      }
    }
    if (hasSurface) inZone = tracks.filter(t => surface.inside(t.pt)).length;

    const evs = counter.update(tracks, frameNo);
    if (evs.length) {
      const time = isFile ? fmtTime(video.currentTime) : new Date().toLocaleTimeString();   // video time for files
      evs.forEach(e => { events.push({ ...e, time }); if (window.PegusesMerge) PegusesMerge.add(1, e.dir, time); });
      renderLog();
    }

    if ($('showHeat').checked) drawHeat();
    if ($('showMask').checked) drawMask(res.mask);
    drawSurface();
    drawLine();
    znTick(tracks);
    znDraw();
    drawTracks(tracks);
    attnTick();
    drawFloorMap(tracks);
    renderStats(zone ? zone.frac * 100 : res.activity, zone, inZone);

    fpsFrames++;
    const now = performance.now();
    if (now - lastFpsT > 1000) {
      fps = Math.round(fpsFrames * 1000 / (now - lastFpsT));
      fpsFrames = 0; lastFpsT = now;
      if (!$('status').classList.contains('error')) {
        setStatus(`${res.warming ? 'Learning background… ' : 'Running — '}${fps} fps, ${tracks.length} tracked`);
      }
    }
  }

  // ---- poster attention: head + eye tracking inside a viewing area -----------
  // A face model runs on the viewing area only (cropped, so faces are large enough).
  // Head direction comes from the model's face transform; eye direction from its eye-look scores.
  // Each poster has its own target direction. A person "looks at" the poster whose direction
  // their head and/or eyes match best, within the tolerances, and a look that lasts long enough is a view.
  // Heatmaps accumulate where people's faces were while they looked (or passed without looking).
  const AT_KEY = 'peguses-attention-v2', AT_OLD_KEY = 'peguses-attention';
  const AT_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3';
  const AT_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
  const fCanvas = document.createElement('canvas'), fctx = fCanvas.getContext('2d');
  const PCOL = ['#3fb950', '#2f81f7', '#f0883e', '#a371f7', '#db61a2', '#d29922'];
  const HW = 40, HH = 24;                                  // heatmap grid over the video frame
  const ZERO = { yaw: 0, pitch: 0, eyeX: 0, eyeY: 0 };
  const KER = [1, 2, 1, 2, 4, 2, 1, 2, 1];
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let faceLM = null, faceLoading = false, faceTsLast = 0, faceTsOff = 0, lastFaceRun = 0;
  let zone = null;                  // {x,y,w,h} in raw video coordinates, 0..1
  let zoneClicks = [];
  let posters = [], nextPosterId = 1, selPoster = 1;
  let aTracks = [], aNextId = 1, aLog = [], calibrating = false;
  const aStat = { passers: 0, viewers: 0, views: 0 };
  let heatLook = new Float32Array(HW * HH), heatAway = new Float32Array(HW * HH), heatP = {};

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const mediaTime = () => (isFile ? video.currentTime : performance.now() / 1000);
  const zeroStat = () => ({ viewers: 0, views: 0, lookTotal: 0 });
  const curPoster = () => posters.find(p => p.id === selPoster) || posters[0];
  const pColor = p => PCOL[Math.max(0, posters.indexOf(p)) % PCOL.length];
  const heatFor = p => heatP[p.id] || (heatP[p.id] = new Float32Array(HW * HH));
  function newPoster(name, mode) {
    return { id: nextPosterId++, name: name || `Poster ${posters.length + 1}`, mode: mode || 'camera', target: mode === 'calib' ? null : { ...ZERO }, stat: zeroStat() };
  }
  const posterTarget = p => (p.mode === 'calib' ? p.target : ZERO);   // null = not calibrated yet

  function atStatus(msg, kind = '') {
    const el = $('at-status'); el.textContent = msg; el.className = 'note ' + kind;
  }
  function atSave() {
    try {
      localStorage.setItem(AT_KEY, JSON.stringify({
        zone, sel: selPoster,
        posters: posters.map(p => ({ id: p.id, name: p.name, mode: p.mode, target: p.target })),
        what: $('at-what').value, head: $('at-head').value, eye: $('at-eye').value, min: $('at-min').value,
        heat: $('at-heat').value,
      }));
    } catch { /* storage can be unavailable */ }
  }
  let savedHeat = 'off';
  function atLoad() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(AT_KEY) || 'null'); } catch { /* ignore */ }
    if (!s) {                                              // carry over the single-poster setup from the first version
      try {
        const o = JSON.parse(localStorage.getItem(AT_OLD_KEY) || 'null');
        if (o) s = { zone: o.zone, what: o.what, head: o.head, eye: o.eye, min: o.min, sel: 1, posters: [{ id: 1, name: 'Poster 1', mode: o.dir || 'camera', target: o.target || { ...ZERO } }] };
      } catch { /* ignore */ }
    }
    if (s) {
      zone = s.zone || null;
      if (Array.isArray(s.posters)) posters = s.posters.slice(0, 6).map(p => ({ id: p.id, name: String(p.name || 'Poster').slice(0, 30), mode: p.mode === 'calib' ? 'calib' : 'camera', target: p.target || (p.mode === 'calib' ? null : { ...ZERO }), stat: zeroStat() }));
      selPoster = s.sel;
      if (s.what) $('at-what').value = s.what;
      if (s.head) $('at-head').value = s.head;
      if (s.eye) $('at-eye').value = s.eye;
      if (s.min) $('at-min').value = s.min;
      if (s.heat) savedHeat = s.heat;
    }
    if (!posters.length) posters.push(newPoster());
    nextPosterId = Math.max(...posters.map(p => p.id)) + 1;
    if (!posters.some(p => p.id === selPoster)) selPoster = posters[0].id;
  }
  function atSliders() {
    $('at-headOut').textContent = $('at-head').value;
    $('at-eyeOut').textContent = (+$('at-eye').value / 100).toFixed(2);
    $('at-minOut').textContent = (+$('at-min').value / 10).toFixed(1);
  }
  function syncPosterUI(heatValue) {
    const sel = $('at-poster'); sel.innerHTML = '';
    posters.forEach(p => { const o = document.createElement('option'); o.value = p.id; o.textContent = p.name; sel.appendChild(o); });
    sel.value = String(curPoster().id);
    $('at-name').value = curPoster().name;
    $('at-dir').value = curPoster().mode;
    const hs = $('at-heat'), prev = heatValue !== undefined ? heatValue : hs.value;
    hs.innerHTML = '';
    const add = (v, t) => { const o = document.createElement('option'); o.value = v; o.textContent = t; hs.appendChild(o); };
    add('off', 'Off');
    add('look', 'Where people look (all posters)');
    add('away', 'Where people pass without looking');
    posters.forEach(p => add('p:' + p.id, 'Looking at: ' + p.name));
    hs.value = [...hs.options].some(o => o.value === prev) ? prev : 'off';
  }

  // the face model needs strictly increasing timestamps, even after seeks or restarts
  function faceTs() {
    let t = (isFile ? video.currentTime * 1000 : performance.now()) + faceTsOff;
    if (t <= faceTsLast) { faceTsOff += faceTsLast - t + 1; t = faceTsLast + 1; }
    faceTsLast = t;
    return t;
  }

  async function ensureFace() {
    if (faceLM || faceLoading) return;
    faceLoading = true;
    atStatus('Loading face model\u2026');
    try {
      const { FilesetResolver, FaceLandmarker } = await import(`${AT_BASE}/vision_bundle.mjs`);
      const fileset = await FilesetResolver.forVisionTasks(`${AT_BASE}/wasm`);
      const make = delegate => FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: AT_MODEL, delegate },
        runningMode: 'VIDEO', numFaces: 4,
        outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true,
        minFaceDetectionConfidence: 0.4, minFacePresenceConfidence: 0.4, minTrackingConfidence: 0.4,
      });
      try { faceLM = await make('GPU'); } catch { faceLM = await make('CPU'); }
      atStatus('Face model ready.', 'ok');
    } catch (e) {
      atStatus('Face tracking could not load: ' + e.message + '. Hosted pages can\u2019t download the face model, so use the downloadable version for this feature.', 'error');
      $('at-on').checked = false;
    } finally { faceLoading = false; }
  }

  // one detection pass on the viewing area; positions are returned in raw video coordinates (0..1)
  function attnDetect() {
    if (!faceLM || video.readyState < 2 || !video.videoWidth) return [];
    const vw = video.videoWidth, vh = video.videoHeight;
    const z = zone || { x: 0, y: 0, w: 1, h: 1 };
    const sx = z.x * vw, sy = z.y * vh, sw = Math.max(32, z.w * vw), sh = Math.max(32, z.h * vh);
    const sc = Math.min(1, 960 / Math.max(sw, sh));
    const cw = Math.max(32, Math.round(sw * sc)), ch = Math.max(32, Math.round(sh * sc));
    if (fCanvas.width !== cw || fCanvas.height !== ch) { fCanvas.width = cw; fCanvas.height = ch; }
    fctx.drawImage(video, sx, sy, sw, sh, 0, 0, cw, ch);
    let r;
    try { r = faceLM.detectForVideo(fCanvas, faceTs()); } catch { return []; }
    const out = [];
    (r.faceLandmarks || []).forEach((lm, i) => {
      const b = {};
      const cats = r.faceBlendshapes && r.faceBlendshapes[i] ? r.faceBlendshapes[i].categories : [];
      cats.forEach(c => { b[c.categoryName] = c.score; });
      let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
      lm.forEach(p => { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; });
      const fx = u => z.x + u * z.w, fy = v => z.y + v * z.h;
      // head direction = where the face's forward axis points (third column of the column-major transform)
      const m = r.facialTransformationMatrixes && r.facialTransformationMatrixes[i];
      let yaw = 0, pitch = 0, hasPose = false;
      if (m && m.data && m.data.length >= 11) {
        const ax = m.data[8], ay = m.data[9], az = m.data[10];
        yaw = Math.atan2(ax, az) * 180 / Math.PI;
        pitch = Math.atan2(ay, Math.hypot(ax, az)) * 180 / Math.PI;
        hasPose = true;
      }
      const g = n => b[n] || 0;
      out.push({
        cx: fx(lm[1].x), cy: fy(lm[1].y),
        box: [fx(x0), fy(y0), fx(x1), fy(y1)],
        size: fy(y1) - fy(y0),
        yaw, pitch, hasPose,
        eyeX: (g('eyeLookOutLeft') + g('eyeLookInRight') - g('eyeLookInLeft') - g('eyeLookOutRight')) / 2,
        eyeY: (g('eyeLookUpLeft') + g('eyeLookUpRight') - g('eyeLookDownLeft') - g('eyeLookDownRight')) / 2,
        blink: (g('eyeBlinkLeft') + g('eyeBlinkRight')) / 2,
      });
    });
    return out;
  }

  function retire(t) {
    posters.forEach(p => { const s = t.ps[p.id]; if (s) p.stat.lookTotal += s.viewTime; });
  }
  function splat(arr, cx, cy, w) {
    const gx = Math.min(HW - 1, Math.max(0, Math.floor(cx * HW))), gy = Math.min(HH - 1, Math.max(0, Math.floor(cy * HH)));
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const x = gx + dx, y = gy + dy;
      if (x < 0 || y < 0 || x >= HW || y >= HH) continue;
      arr[y * HW + x] += w * KER[(dy + 1) * 3 + dx + 1] / 16;
    }
  }
  const pstate = (t, p) => t.ps[p.id] || (t.ps[p.id] = { sess: null, gap: 0, counted: false, viewTime: 0 });

  function attnUpdate(faces, mt) {
    const hTol = +$('at-head').value, eTol = +$('at-eye').value / 100;
    const minLook = +$('at-min').value / 10, what = $('at-what').value;
    const asp = (video.videoWidth / video.videoHeight) || 1.78;
    const stamp = isFile ? fmtTime(mt) : new Date().toLocaleTimeString();

    // match faces to existing people, nearest first
    const pairs = [];
    faces.forEach((f, fi) => aTracks.forEach((t, ti) => {
      const d = Math.hypot((f.cx - t.cx) * asp, f.cy - t.cy) / Math.max(f.size, t.size, 0.02);
      if (d < 1.2) pairs.push([d, fi, ti]);
    }));
    pairs.sort((a, b) => a[0] - b[0]);
    const fMap = new Map(), tUsed = new Set();
    pairs.forEach(([, fi, ti]) => { if (!fMap.has(fi) && !tUsed.has(ti)) { fMap.set(fi, ti); tUsed.add(ti); } });

    faces.forEach((f, fi) => {
      let t;
      if (fMap.has(fi)) t = aTracks[fMap.get(fi)];
      else {
        t = { id: aNextId++, hits: 0, lastMt: mt, seen: mt, counted: false, ps: {}, lookAt: null, gapAny: 0,
              yaw: f.yaw, pitch: f.pitch, eyeX: f.eyeX, eyeY: f.eyeY, cx: f.cx, cy: f.cy, size: f.size, box: f.box };
        aTracks.push(t);
      }
      const dt = Math.max(0, Math.min(0.5, mt - t.lastMt));
      t.lastMt = mt; t.seen = mt; t.hits++;
      t.cx = f.cx; t.cy = f.cy; t.size = f.size; t.box = f.box;
      const a = t.hits === 1 ? 1 : 0.5;
      t.yaw += (f.yaw - t.yaw) * a; t.pitch += (f.pitch - t.pitch) * a;
      t.eyeX += (f.eyeX - t.eyeX) * a; t.eyeY += (f.eyeY - t.eyeY) * a;
      if (t.hits === 3) aStat.passers++;                 // seen on 3 passes: a real person, not a flicker

      // which poster, if any, do the head and eyes point at? (closest match wins when several fit)
      let active = null, known = false;                   // known = false: no data this pass (eyes closed mid-blink)
      if (f.blink <= 0.5) {
        known = true;
        let best = Infinity;
        posters.forEach(p => {
          const T = posterTarget(p);
          if (!T) return;                                 // not calibrated yet
          const dh = !f.hasPose ? 0 : Math.max(Math.abs(t.yaw - T.yaw) / hTol, Math.abs(t.pitch - T.pitch) / (hTol * 1.2));
          const de = Math.max(Math.abs(t.eyeX - T.eyeX) / eTol, Math.abs(t.eyeY - T.eyeY) / (eTol * 1.3));
          const d = what === 'head' ? dh : what === 'eyes' ? de : Math.max(dh, de);
          if (d <= 1 && d < best) { best = d; active = p; }
        });
      }
      if (!known) return;

      posters.forEach(p => {
        const s = pstate(t, p);
        if (p === active) {
          if (!s.sess) s.sess = { len: 0, counted: false, entry: null };
          s.sess.len += dt; s.gap = 0;
          if (s.sess.counted) s.viewTime += dt;
          else if (s.sess.len >= minLook && t.hits >= 3) {
            s.sess.counted = true; s.viewTime += s.sess.len;
            p.stat.views++; aStat.views++;
            if (!s.counted) { s.counted = true; p.stat.viewers++; }
            if (!t.counted) { t.counted = true; aStat.viewers++; }
            s.sess.entry = { id: t.id, poster: p.name, time: stamp, dur: s.sess.len };
            aLog.push(s.sess.entry);
          }
          if (s.sess.entry) s.sess.entry.dur = s.sess.len;
        } else {
          s.gap += dt;
          if (s.gap > 0.4) s.sess = null;
        }
      });
      if (active) { t.lookAt = active.id; t.gapAny = 0; }
      else { t.gapAny += dt; if (t.gapAny > 0.4) t.lookAt = null; }

      if (t.hits >= 3 && dt > 0) {                        // heatmaps: dwell time at the face position
        if (active) { splat(heatLook, f.cx, f.cy, dt); splat(heatFor(active), f.cx, f.cy, dt); }
        else splat(heatAway, f.cx, f.cy, dt);
      }
    });

    // people not seen this pass: looking stops, and they are retired after a short while
    aTracks.forEach(t => {
      if (t.seen === mt) return;
      const dt = Math.max(0, Math.min(0.5, mt - t.lastMt)); t.lastMt = mt;
      posters.forEach(p => { const s = pstate(t, p); s.gap += dt; if (s.gap > 0.4) s.sess = null; });
      t.gapAny += dt; if (t.gapAny > 0.4) t.lookAt = null;
    });
    aTracks = aTracks.filter(t => { if (mt - t.seen > 1.5) { retire(t); return false; } return true; });

    const big = faces.slice().sort((p, q) => q.size - p.size)[0];
    $('at-readout').textContent = big
      ? `Largest face \u2014 head yaw ${big.yaw.toFixed(0)}\u00b0, pitch ${big.pitch.toFixed(0)}\u00b0 \u00b7 eyes ${big.eyeX.toFixed(2)}, ${big.eyeY.toFixed(2)}`
      : 'No face in the viewing area';
  }

  function renderAttn() {
    const mt = mediaTime(), live = t => mt - t.seen < 0.6;
    const liveTime = p => aTracks.reduce((s, t) => s + ((t.ps[p.id] && t.ps[p.id].viewTime) || 0), 0);
    let total = 0;
    posters.forEach(p => { total += p.stat.lookTotal + liveTime(p); });
    $('at-viewers').textContent = aStat.viewers;
    $('at-passers').textContent = aStat.passers;
    $('at-views').textContent = aStat.views;
    $('at-rate').textContent = (aStat.passers ? Math.round(aStat.viewers / aStat.passers * 100) : 0) + '%';
    $('at-avg').textContent = (aStat.views ? total / aStat.views : 0).toFixed(1) + 's';
    $('at-now').textContent = aTracks.filter(t => t.lookAt !== null && live(t)).length;

    $('at-posters').innerHTML = posters.map(p => {
      const tp = p.stat.lookTotal + liveTime(p);
      const now = aTracks.filter(t => t.lookAt === p.id && live(t)).length;
      const avg = p.stat.views ? tp / p.stat.views : 0;
      const rate = aStat.passers ? Math.round(p.stat.viewers / aStat.passers * 100) : 0;
      const note = p.mode === 'calib' && !p.target ? ' \u00b7 needs calibration' : '';
      return `<li><b style=\"color:${pColor(p)}\">${esc(p.name)}</b><span>${p.stat.viewers} viewers \u00b7 ${p.stat.views} views \u00b7 ${avg.toFixed(1)} s avg \u00b7 ${rate}%${now ? ' \u00b7 ' + now + ' now' : ''}${note}</span></li>`;
    }).join('');

    const ul = $('at-log');
    if (!aLog.length) { ul.innerHTML = '<li class=\"empty\">No views yet</li>'; return; }
    ul.innerHTML = aLog.slice(-50).reverse().map(e =>
      `<li class=\"in\"><b>VIEW</b><span>#${e.id} \u2192 ${esc(e.poster)} \u00b7 ${e.dur.toFixed(1)} s</span><span>${e.time}</span></li>`).join('');
  }

  function attnSummary() {
    if (!$('at-on').checked) return '';
    const per = posters.length > 1 ? ' (' + posters.map(p => `${p.name}: ${p.stat.viewers}`).join(', ') + ')' : '';
    return ` \u00b7 poster viewers ${aStat.viewers} of ${aStat.passers} passers-by${per}`;
  }

  function attnReset() {
    aTracks = []; aNextId = 1; aLog = [];
    aStat.passers = 0; aStat.viewers = 0; aStat.views = 0;
    posters.forEach(p => { p.stat = zeroStat(); });
    heatLook.fill(0); heatAway.fill(0); heatP = {};
    renderAttn();
  }
  function attnDropTracks() { aTracks.forEach(retire); aTracks = []; }

  // ---- viewing area + overlays ----
  function attnZoneClick(p) {
    const m = $('mirror').checked;
    zoneClicks.push(m ? [1 - p[0], p[1]] : p);            // stored in raw video coordinates
    if (zoneClicks.length < 2) return;
    const [a, b] = zoneClicks;
    zoneClicks = []; mode = null;
    const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]), w = Math.abs(a[0] - b[0]), h = Math.abs(a[1] - b[1]);
    if (w < 0.04 || h < 0.04) { atStatus('That area is too small \u2014 try again.', 'error'); return; }
    zone = { x, y, w, h };
    attnDropTracks(); atSave();
    atStatus('Viewing area set. Faces are analysed inside it only.', 'ok');
  }

  function activeHeat() {
    const v = $('at-heat').value;
    if (v === 'off') return null;
    if (v === 'look') return { g: heatLook, label: 'where people look' };
    if (v === 'away') return { g: heatAway, label: 'passing without looking' };
    const p = posters.find(q => 'p:' + q.id === v);
    return p ? { g: heatFor(p), label: 'looking at ' + p.name } : null;
  }

  function attnDrawHeat() {
    const h = activeHeat();
    if (!h) return;
    let max = 0;
    for (let i = 0; i < h.g.length; i++) if (h.g[i] > max) max = h.g[i];
    const W = canvas.width, H = canvas.height, m = $('mirror').checked;
    if (max > 0.05) {
      for (let gy = 0; gy < HH; gy++) {
        for (let gx = 0; gx < HW; gx++) {
          const v = h.g[gy * HW + gx];
          if (v < max * 0.04) continue;
          const n = v / max;
          ctx.fillStyle = `hsla(${Math.round((1 - n) * 210)}, 100%, 50%, ${(0.12 + 0.5 * n).toFixed(2)})`;
          const xa = (m ? 1 - gx / HW : gx / HW) * W, xb = (m ? 1 - (gx + 1) / HW : (gx + 1) / HW) * W;
          ctx.fillRect(Math.min(xa, xb), gy / HH * H, Math.abs(xb - xa) + 1, H / HH + 1);
        }
      }
    }
    const txt = `Heatmap: ${h.label} \u00b7 peak ${max.toFixed(1)} s`;
    ctx.font = 'bold 13px system-ui';
    const tw = ctx.measureText(txt).width;
    ctx.fillStyle = 'rgba(0,0,0,0.7)'; ctx.fillRect(8, H - 30, tw + 14, 22);
    ctx.fillStyle = '#fff'; ctx.fillText(txt, 15, H - 14);
  }

  function attnDrawZone() {
    attnDrawHeat();
    const W = canvas.width, H = canvas.height, m = $('mirror').checked;
    const X = x => (m ? 1 - x : x) * W;
    if (zoneClicks.length) {
      ctx.fillStyle = '#ff9f1c';
      ctx.beginPath(); ctx.arc(X(zoneClicks[0][0]), zoneClicks[0][1] * H, 6, 0, 7); ctx.fill();
    }
    if (!zone) return;
    const xa = X(zone.x), xb = X(zone.x + zone.w);
    const x = Math.min(xa, xb), w = Math.abs(xb - xa), y = zone.y * H, h = zone.h * H;
    ctx.save();
    ctx.strokeStyle = '#ff9f1c'; ctx.lineWidth = 2.5; ctx.setLineDash([8, 6]);
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
    ctx.fillStyle = '#ff9f1c'; ctx.font = 'bold 14px system-ui';
    ctx.fillText('Viewing area', x + 6, y + 18);
  }

  function attnDrawFaces() {
    const W = canvas.width, H = canvas.height, m = $('mirror').checked, mt = mediaTime();
    const X = x => (m ? 1 - x : x) * W;
    ctx.font = 'bold 14px system-ui'; ctx.lineWidth = 2.5;
    aTracks.forEach(t => {
      if (t.hits < 2 || mt - t.seen > 0.6) return;
      const xa = X(t.box[0]), xb = X(t.box[2]);
      const x = Math.min(xa, xb), w = Math.abs(xb - xa), y = t.box[1] * H, h = (t.box[3] - t.box[1]) * H;
      const p = t.lookAt !== null ? posters.find(q => q.id === t.lookAt) : null;
      const s = p ? t.ps[p.id] : null;
      const col = p ? pColor(p) : '#8b98a5';
      const len = s && s.sess ? s.sess.len.toFixed(1) + 's' : '';
      const text = p
        ? (s && s.sess && s.sess.counted ? `VIEWER #${t.id} \u2192 ${p.name} ${len}` : `looking at ${p.name} ${len}`)
        : `#${t.id} away`;
      ctx.strokeStyle = col; ctx.strokeRect(x, y, w, h);
      const tw = ctx.measureText(text).width;
      const ty = Math.max(18, y - 6);
      ctx.fillStyle = 'rgba(0,0,0,0.7)'; ctx.fillRect(x, ty - 15, tw + 10, 20);
      ctx.fillStyle = col; ctx.fillText(text, x + 5, ty);
    });
  }

  // called once per processed video frame
  function attnTick() {
    attnDrawZone();
    if (!$('at-on').checked) return;
    if (!faceLM) { ensureFace(); return; }
    const now = performance.now();
    if (!calibrating && (analyzing || now - lastFaceRun >= 100)) {
      lastFaceRun = now;
      attnUpdate(attnDetect(), mediaTime());
      renderAttn();
    }
    attnDrawFaces();
  }

  // ---- calibration: capture where the head and eyes point when looking at the selected poster ----
  const median = a => { const s = a.slice().sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
  async function calibrate() {
    if (calibrating) return;
    if (!running) { atStatus('Start the camera or load a video first.', 'error'); return; }
    const p = curPoster();
    $('at-on').checked = true;
    await ensureFace();
    if (!faceLM) return;
    calibrating = true;
    try {
      if (!isFile || !video.paused) {
        for (let s = 3; s > 0; s--) { atStatus(`Look at ${p.name}\u2026 ${s}`, 'ok'); await sleep(1000); }
      }
      atStatus(`Capturing\u2026 keep looking at ${p.name}`, 'ok');
      const samples = [], t0 = performance.now();
      while (performance.now() - t0 < 4000 && (performance.now() - t0 < 1500 || samples.length < 3)) {
        const fs = attnDetect().sort((a, b) => b.size - a.size);
        if (fs[0] && fs[0].blink < 0.5) samples.push(fs[0]);
        await sleep(100);
      }
      if (samples.length < 3) { atStatus('No face found in the viewing area \u2014 try again.', 'error'); return; }
      p.target = {
        yaw: median(samples.map(s => s.yaw)), pitch: median(samples.map(s => s.pitch)),
        eyeX: median(samples.map(s => s.eyeX)), eyeY: median(samples.map(s => s.eyeY)),
      };
      p.mode = 'calib';
      if (curPoster() === p) $('at-dir').value = 'calib';
      atSave(); renderAttn();
      atStatus(`${p.name} calibrated from ${samples.length} samples: head ${p.target.yaw.toFixed(0)}\u00b0/${p.target.pitch.toFixed(0)}\u00b0, eyes ${p.target.eyeX.toFixed(2)}/${p.target.eyeY.toFixed(2)}.`, 'ok');
    } finally { calibrating = false; }
  }

  // ---- attention controls ----
  atLoad(); syncPosterUI(savedHeat); atSliders();
  $('at-on').onchange = () => {
    if ($('at-on').checked) { if (!faceLM) ensureFace(); }
    else { attnDropTracks(); $('at-readout').textContent = ''; }
  };
  $('at-draw').onclick = () => { zone = null; zoneClicks = []; mode = 'zone'; updateHint(); };
  $('at-clear').onclick = () => {
    zone = null; zoneClicks = []; if (mode === 'zone') mode = null;
    attnDropTracks(); updateHint(); atSave(); repaintStatic();
  };
  $('at-poster').onchange = () => {
    selPoster = +$('at-poster').value;
    $('at-name').value = curPoster().name; $('at-dir').value = curPoster().mode;
    atSave();
  };
  $('at-name').oninput = () => {
    const p = curPoster();
    p.name = ($('at-name').value.trim() || 'Poster').slice(0, 30);
    const opt = [...$('at-poster').options].find(o => +o.value === p.id); if (opt) opt.textContent = p.name;
    const ho = [...$('at-heat').options].find(o => o.value === 'p:' + p.id); if (ho) ho.textContent = 'Looking at: ' + p.name;
    atSave(); renderAttn();
  };
  $('at-add').onclick = () => {
    if (posters.length >= 6) { atStatus('Up to 6 posters.', 'error'); return; }
    const p = newPoster(undefined, 'calib');
    posters.push(p); selPoster = p.id;
    syncPosterUI(); atSave(); renderAttn();
    atStatus(`${p.name} added. Rename it, then press Calibrate while looking at that poster.`, 'ok');
  };
  $('at-remove').onclick = () => {
    if (posters.length <= 1) { atStatus('Keep at least one poster.', 'error'); return; }
    const p = curPoster();
    posters = posters.filter(q => q !== p); delete heatP[p.id];
    aTracks.forEach(t => { delete t.ps[p.id]; if (t.lookAt === p.id) t.lookAt = null; });
    selPoster = posters[0].id;
    syncPosterUI(); atSave(); renderAttn();
  };
  $('at-dir').onchange = () => { const p = curPoster(); p.mode = $('at-dir').value; atSave(); renderAttn(); };
  $('at-what').onchange = atSave;
  $('at-heat').onchange = () => { atSave(); repaintStatic(); };
  $('at-calib').onclick = calibrate;
  ['at-head', 'at-eye', 'at-min'].forEach(id => { $(id).oninput = () => { atSliders(); atSave(); }; });
  $('at-reset').onclick = attnReset;
  $('at-export').onclick = () => {
    if (!aLog.length) { atStatus('Nothing to export yet.', 'error'); return; }
    const q = s => '\"' + String(s).replace(/\"/g, '\"\"') + '\"';
    const rows = ['time,poster,person_id,look_seconds', ...aLog.map(e => `${e.time},${q(e.poster)},${e.id},${e.dur.toFixed(1)}`)];
    window.PegusesShare.show('Poster views (CSV)', rows.join('\n'));
  };
  $('at-exportHeat').onclick = () => {
    const h = activeHeat();
    if (!h) { atStatus('Choose a heatmap layer first.', 'error'); return; }
    const rows = ['x_pct,y_pct,seconds'];
    for (let gy = 0; gy < HH; gy++) for (let gx = 0; gx < HW; gx++) {
      const v = h.g[gy * HW + gx];
      if (v > 0.05) rows.push(`${((gx + 0.5) / HW * 100).toFixed(1)},${((gy + 0.5) / HH * 100).toFixed(1)},${v.toFixed(2)}`);
    }
    if (rows.length === 1) { atStatus('That heatmap is empty so far.', 'error'); return; }
    window.PegusesShare.show('Heatmap: ' + h.label + ' (x/y as % of the video frame)', rows.join('\n'));
  };
  renderAttn();

  // ---- zones: entries, exits, dwell time and crowd limit per drawn area ------
  const zm = new PegusesZones.ZoneMonitor();
  let znDefs = (() => { try { return JSON.parse(localStorage.getItem('pc-zones')) || []; } catch { return []; } })();
  let znClicks = [];
  const znEvents = [];
  const znNow = () => (isFile ? video.currentTime : performance.now() / 1000);
  const znStamp = () => (isFile ? fmtTime(video.currentTime) : new Date().toLocaleTimeString());
  const fmtDur = s => (Math.round(s * 10) < 600 ? s.toFixed(1) + ' s' : (r => Math.floor(r / 60) + ' min ' + (r % 60) + ' s')(Math.round(s)));
  const csvCell = s => (/[",\n]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : s);
  let lastZnRender = 0, lastZnTick = 0;

  function znSave() {
    try { localStorage.setItem('pc-zones', JSON.stringify(znDefs)); } catch { /* storage may be unavailable */ }
    zm.setZones(znDefs);
    znRender();
  }

  function znFinish() {
    if (znClicks.length < 3) return;
    let name = $('zn-name').value.trim() || `Zone ${znDefs.length + 1}`;
    while (znDefs.some(z => z.name === name)) name += ' (2)';
    znDefs.push({ name, pts: znClicks, limit: Math.max(0, Math.floor(+$('zn-limit').value || 0)) });
    znClicks = []; mode = null; $('zn-name').value = ''; $('zn-finish').hidden = true;
    znSave(); updateHint(); repaintStatic();
  }

  function znClick(p) {
    if (znClicks.length >= 3) {
      const [fx, fy] = znClicks[0];
      if (Math.hypot((p[0] - fx) * canvas.width, (p[1] - fy) * canvas.height) < 14) { znFinish(); return; }
    }
    znClicks.push(p);
    $('zn-finish').hidden = znClicks.length < 3;
  }

  let beepCtx = null;
  function beep() {
    if (!$('zn-sound').checked) return;
    try {
      beepCtx = beepCtx || new (window.AudioContext || window.webkitAudioContext)();
      beepCtx.resume().catch(() => {});   // starts suspended when made outside a click
      const o = beepCtx.createOscillator(), g = beepCtx.createGain();
      o.frequency.value = 880; g.gain.value = 0.15;
      o.connect(g); g.connect(beepCtx.destination);
      o.start(); o.stop(beepCtx.currentTime + 0.35);
    } catch { /* no audio */ }
  }

  function znHandle(evs) {
    if (!evs.length) return;
    const time = znStamp();
    for (const e of evs) {
      const who = e.id === undefined ? '' : (window.PegusesPeople ? PegusesPeople.label(1, e.id) : '#' + e.id);
      znEvents.push({ time, zone: e.zone, type: e.type, who, stay: e.stay, count: e.count, limit: e.limit });
      if (znEvents.length > 20000) znEvents.splice(0, 5000);   // shortcut: oldest events drop after 20k; export regularly on long runs
      if (e.type === 'crowd') {
        beep();
        if (clips && !analyzing) clips.trigger(`Crowd ${e.zone}`);
        $('evtTitle').textContent = `${e.zone}: ${e.count} people, limit ${e.limit}`;
        $('evtTitle').parentNode.className = 'evt-head out';
      } else if (e.type === 'clear') {
        $('evtTitle').textContent = `${e.zone}: back under limit (${e.count} of ${e.limit})`;
        $('evtTitle').parentNode.className = 'evt-head in';
      }
    }
    znRenderLog();
  }

  function znTick(tracks) {
    if (!znDefs.length) return;
    const t = znNow();
    if (t < lastZnTick) znForget();                          // looped video: close visits at the wrap
    lastZnTick = t;
    znHandle(zm.update(tracks.map(tr => ({ id: tr.id, pt: [tr.pt[0] / PW, tr.pt[1] / PH] })), t));
    if (t - lastZnRender > 0.5 || t < lastZnRender) { lastZnRender = t; znRender(); }
  }

  const ZN_TEXT = { enter: 'Entered', exit: 'Exited', crowd: 'Over limit', clear: 'Back under limit' };
  function znRenderLog() {
    const ul = $('zn-log');
    if (!znEvents.length) { ul.innerHTML = '<li class="empty">No zone events yet</li>'; return; }
    ul.innerHTML = znEvents.slice(-50).reverse().map(e => {
      const cls = e.type === 'enter' ? 'in' : e.type === 'crowd' ? 'out' : '';
      const what = e.type === 'exit' ? `${e.who}, stayed ${fmtDur(e.stay)}`
        : e.type === 'crowd' || e.type === 'clear' ? `${e.count} people` : e.who;
      return `<li class="${cls}"><b>${ZN_TEXT[e.type]}</b><span>${esc(e.zone)} · ${esc(what)}</span><span>${e.time}</span></li>`;
    }).join('');
  }

  function znRender() {
    const ul = $('zn-table');
    if (!znDefs.length) { ul.innerHTML = '<li class="empty">No zones yet. Press Draw zone.</li>'; return; }
    ul.innerHTML = zm.stats(znNow()).map((s, i) => `<li${s.crowded ? ' class="over"' : ''}>` +
      `<div><b>${esc(s.name)}</b> <span>${s.now} inside${s.crowded ? ' · OVER LIMIT' : ''}</span>` +
      `<label>limit <input data-zl="${i}" type="number" min="0" step="1" value="${s.limit}" aria-label="Crowd limit for ${esc(s.name)}"></label>` +
      `<button class="small" data-zx="${i}" aria-label="Remove ${esc(s.name)}">✕</button></div>` +
      `<span>In ${s.entries} · Out ${s.exits} · avg stay ${s.exits ? fmtDur(s.avgStay) : '—'} · longest ${s.maxStay > 0 ? fmtDur(s.maxStay) : '—'}</span></li>`).join('');
  }

  function znReset() { zm.reset(); znEvents.length = 0; lastZnRender = 0; lastZnTick = 0; znRenderLog(); znRender(); }
  function znForget() { znHandle(zm.forget(znNow())); }

  function znDraw() {
    const st = zm.stats(znNow());
    const P = p => [p[0] * canvas.width, p[1] * canvas.height];
    ctx.font = 'bold 14px system-ui'; ctx.lineWidth = 2.5;
    znDefs.forEach((z, i) => {
      const s = st[i], col = s && s.crowded ? '#f85149' : '#c58cff';
      ctx.strokeStyle = col; ctx.fillStyle = s && s.crowded ? 'rgba(248,81,73,0.18)' : 'rgba(197,140,255,0.10)';
      ctx.beginPath(); z.pts.forEach((p, k) => { const [x, y] = P(p); if (k) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
      ctx.closePath(); ctx.fill(); ctx.stroke();
      const [lx, ly] = P(z.pts.reduce((a, p) => (p[1] < a[1] ? p : a)));
      const label = `${z.name}: ${s ? s.now : 0}${z.limit ? ' / ' + z.limit : ''}${s && s.crowded ? '  OVER LIMIT' : ''}`;
      ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(lx - 2, ly - 20, ctx.measureText(label).width + 8, 18);
      ctx.fillStyle = col; ctx.fillText(label, lx + 2, ly - 6);
    });
    if (znClicks.length) {
      ctx.strokeStyle = '#c58cff'; ctx.fillStyle = '#c58cff';
      ctx.beginPath(); znClicks.forEach((p, k) => { const [x, y] = P(p); if (k) ctx.lineTo(x, y); else ctx.moveTo(x, y); }); ctx.stroke();
      znClicks.forEach(p => { const [x, y] = P(p); ctx.beginPath(); ctx.arc(x, y, 5, 0, 7); ctx.fill(); });
    }
  }

  $('zn-draw').onclick = () => { znClicks = []; mode = 'poly'; $('zn-finish').hidden = true; updateHint(); repaintStatic(); };
  $('zn-finish').onclick = znFinish;
  $('zn-table').addEventListener('change', e => {
    const i = e.target.dataset.zl;
    if (i === undefined) return;
    znDefs[i].limit = Math.max(0, Math.floor(+e.target.value || 0));
    znSave();
  });
  $('zn-table').addEventListener('click', e => {
    const i = e.target.dataset.zx;
    if (i === undefined) return;
    znDefs.splice(+i, 1);
    znSave(); repaintStatic();
  });
  $('zn-export').onclick = () => {
    const rows = ['time,zone,event,person,stay_seconds,people_in_zone,limit',
      ...znEvents.map(e => [e.time, csvCell(e.zone), e.type, csvCell(e.who), e.stay === undefined ? '' : e.stay.toFixed(1),
        e.count ?? '', e.limit ?? ''].join(','))];
    window.PegusesShare.show('Zone events (CSV)', rows.join('\n'));
  };
  $('zn-summary').onclick = () => {
    const rows = ['zone,people_now,crowd_limit,entries,exits,peak,avg_stay_seconds,longest_stay_seconds,total_person_seconds',
      ...zm.stats(znNow()).map(s => [csvCell(s.name), s.now, s.limit, s.entries, s.exits, s.peak,
        s.avgStay.toFixed(1), s.maxStay.toFixed(1), s.totalStay.toFixed(1)].join(','))];
    window.PegusesShare.show('Zone summary (CSV)', rows.join('\n'));
  };
  // ---- reports (js/report-export.js): one PDF page or one Excel workbook with everything above
  function reportData() {
    const T = window.PegusesMerge ? PegusesMerge.totals() : { in: counter.in, out: counter.out };
    const evs = window.PegusesMerge ? PegusesMerge.list().map(m => [m.time, m.dir, m.cams.map(c => 'Cam ' + c).join(' + ')])
      : events.map(e => [e.time, e.dir, 'Cam 1']);
    const zs = zm.stats(znNow());
    return {
      kv: [['Source', isFile ? fileName : stream ? 'Live camera' : 'None'], ['In', T.in], ['Out', T.out], ['Still inside', Math.max(0, T.in - T.out)],
        ['Cameras', window.PegusesMerge ? PegusesMerge.cameras() : 1], ['Zones', zs.length],
        ['Crowd alerts', znEvents.filter(e => e.type === 'crowd').length], ['Poster viewers', $('at-on').checked ? `${aStat.viewers} of ${aStat.passers}` : 'off']],
      events: [['Time', 'Direction', 'Seen by'], ...evs],
      zones: [['Zone', 'Inside now', 'Crowd limit', 'Entries', 'Exits', 'Peak', 'Average stay (s)', 'Longest stay (s)'],
        ...zs.map(s => [s.name, s.now, s.limit || '', s.entries, s.exits, s.peak, +s.avgStay.toFixed(1), +s.maxStay.toFixed(1)])],
      zoneEvents: [['Time', 'Zone', 'Event', 'Person', 'Stay (s)', 'People', 'Limit'],
        ...znEvents.map(e => [e.time, e.zone, e.type, e.who, e.stay === undefined ? '' : +e.stay.toFixed(1), e.count === undefined ? '' : e.count, e.limit || ''])],
      folder: batch && batch.rows.length ? batchRows() : null,
    };
  }
  const last200 = rows => (rows.length > 201 ? [rows[0], ...rows.slice(-200)] : rows);
  $('pc-reportPdf').onclick = async () => {
    const d = reportData();
    try {
      const where = await window.PegusesReport.pdf('peguses-people-report', 'People counter report', [
        { heading: 'Summary', kv: d.kv },
        { heading: 'View', image: running && canvas.width ? clips.snapshot().toDataURL('image/jpeg', 0.85) : null },
        { heading: 'Zones', table: d.zones },
        { heading: 'Door events', table: last200(d.events), note: d.events.length > 201 ? `Last 200 of ${d.events.length - 1}; the Excel report has all.` : '' },
        { heading: 'Zone events', table: last200(d.zoneEvents), note: d.zoneEvents.length > 201 ? `Last 200 of ${d.zoneEvents.length - 1}; the Excel report has all.` : '' },
      ].concat(d.folder ? [{ heading: 'Folder analysis', table: d.folder }] : []));
      setStatus(where ? 'Report saved to ' + where : 'Choose “Save as PDF” in the print window.');
    } catch (e) { setStatus('Could not make the PDF: ' + e.message, true); }
  };
  $('pc-reportXlsx').onclick = () => {
    const d = reportData();
    const file = window.PegusesReport.excel('peguses-people-report', [{ name: 'Summary', rows: [['Measure', 'Value'], ...d.kv] },
      { name: 'Door events', rows: d.events }, { name: 'Zones', rows: d.zones }, { name: 'Zone events', rows: d.zoneEvents }]
      .concat(d.folder ? [{ name: 'Folder analysis', rows: d.folder }] : []));
    setStatus('Excel report downloaded: ' + file);
  };

  zm.setZones(znDefs);
  znRender();
  // heads for face blur: people are seen only as moving shapes here, so blur a band along the top
  // edge of each shape, column by column. That finds every head in a group walking together too.
  function headBands() {
    if (!lastMask) return [];
    const k = canvas.width / PW, out = [], STEP = 3;
    for (const t of lastTracks) {
      const [bx, by, bw, bh] = t.box.map(Math.round), hh = Math.max(3, Math.min(bh, bw * 1.5) * 0.3);
      if (bh > bw * 1.3) out.push([(bx - 1) * k, (by - hh * 0.3) * k, (bw + 2) * k, hh * 1.3 * k]);   // one person: top of the box
      for (let x = Math.max(0, bx); x < Math.min(PW, bx + bw); x += STEP) {
        let top = -1;
        for (let y = Math.max(0, by); y < Math.min(PH, by + bh) && top < 0; y++)
          for (let dx = 0; dx < STEP && x + dx < PW; dx++) if (lastMask[y * PW + x + dx]) { top = y; break; }
        if (top >= 0) out.push([(x - 1) * k, (top - hh * 0.3) * k, (STEP + 2) * k, hh * 1.3 * k]);
      }
    }
    return out;
  }
  clips = window.PegusesClips.attach({ canvas, ul: $('pc-clips'), player: $('pc-clipPlayer'), auto: $('pc-clipAuto'), on: $('pc-clipOn'), name: 'people',
    blur: $('pc-blur'), heads: headBands });

  window.addEventListener('peguses:leave', e => {
    if (e.detail === 'people') { analyzing = false; stopStream(); video.pause(); video.srcObject = null; running = false; isFile = false; $('videoCard').hidden = true; }
  });
  renderLog();
  syncSurface();
  listCameras();
  loop();
}
