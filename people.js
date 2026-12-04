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
      // selective update: foreground pixels barely update so people aren't absorbed instantly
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
  let stream = null, running = false;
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
      video.loop = false;
      video.srcObject = stream;
      await video.play();
      await listCameras();
      setStatus('Camera running');
    } catch (e) {
      setStatus('Could not start camera: ' + e.message, true);
    }
  }

  function loadVideoFile(file) {
    stopStream();
    video.srcObject = null;
    video.src = URL.createObjectURL(file);
    video.loop = true;
    video.play().then(() => setStatus('Playing ' + file.name)).catch(e => setStatus(e.message, true));
  }

  video.addEventListener('loadedmetadata', () => {
    const vw = video.videoWidth, vh = video.videoHeight;
    const cw = Math.min(vw, 960);
    canvas.width = cw; canvas.height = Math.round(cw * vh / vw);
    PW = PROC_W; PH = Math.round(PROC_W * vh / vw);
    procCanvas.width = heatCanvas.width = maskCanvas.width = PW;
    procCanvas.height = heatCanvas.height = maskCanvas.height = PH;
    detector = new Detector(PW, PH);
    tracker = new Tracker();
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
          setStatus("Those 4 corners don't form a convex shape — try again.", true);
          setTimeout(() => setStatus('Running'), 2500);
        } else {
          surfaceNorm = ordered; mode = null;
          resetFloor(); syncSurface(); save();
        }
      }
    }
    updateHint();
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
  $('resetCounts').onclick = () => { counter.reset(); events.length = 0; renderLog(); renderStats(0, null, null); };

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
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([rows.join('\n')], { type: 'text/csv' }));
    a.download = 'people-counter-events.csv';
    a.click();
  };

  function renderLog() {
    const ul = $('log');
    if (!events.length) { ul.innerHTML = '<li class="empty">No events yet</li>'; return; }
    ul.innerHTML = events.slice(-50).reverse().map(e =>
      `<li class="${e.dir.toLowerCase()}"><b>${e.dir}</b><span>person #${e.id}</span><span>${e.time}</span></li>`).join('');
  }

  function renderStats(activity, zone, inZone) {
    $('countIn').textContent = counter.in;
    $('countOut').textContent = counter.out;
    $('countRoom').textContent = Math.max(0, counter.in - counter.out);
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
      ctx.fillText('#' + t.id, x, y - 6);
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
    if (!running || video.readyState < 2 || video.paused && !video.loop && !stream) return;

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
    frameNo++;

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
      const time = new Date().toLocaleTimeString();
      evs.forEach(e => events.push({ ...e, time }));
      renderLog();
    }

    if ($('showHeat').checked) drawHeat();
    if ($('showMask').checked) drawMask(res.mask);
    drawSurface();
    drawLine();
    drawTracks(tracks);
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

  renderLog();
  syncSurface();
  listCameras();
  loop();
}
