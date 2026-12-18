/* Lip reading core: mouth features from face landmarks, a speaking detector that cuts
 * the stream into utterances, and a phrase matcher (dynamic time warping) that compares
 * an utterance with phrases the user taught by saying them on camera.
 * Pure logic, no DOM: landmark points are [x, y] normalized 0..1, time is in seconds.
 */
(function (root) {
  // MediaPipe face mesh indices: inner lips 13/14, mouth corners 61/291, cheeks 234/454.
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const BLENDS = ['jawOpen', 'mouthFunnel', 'mouthPucker', 'mouthClose', 'mouthRollLower', 'mouthRollUpper'];

  function mouthFeatures(pts, blend = {}) {
    const mw = d(pts[61], pts[291]) || 1e-6, fw = d(pts[234], pts[454]) || 1e-6;
    const av = n => ((blend[n + 'Left'] || 0) + (blend[n + 'Right'] || 0)) / 2;
    return [
      d(pts[13], pts[14]) / mw * 2,      // how open
      mw / fw * 2,                      // how wide
      ...BLENDS.map(n => blend[n] || 0),
      av('mouthStretch'), av('mouthSmile'),
    ];
  }

  // Splits a feature stream into utterances: speaking = the mouth opening keeps changing.
  class SpeechSegmenter {
    constructor({ windowSec = 0.4, threshold = 0.06, endSec = 0.6, minSec = 0.3, padSec = 0.15 } = {}) {
      Object.assign(this, { windowSec, threshold, endSec, minSec, padSec });
      this.hist = []; this.cur = null; this.quietSince = null;
    }
    // Returns a finished utterance {start, end, frames} or null.
    push(t, feat) {
      this.hist.push({ t, f: feat });
      const keep = Math.max(this.windowSec, this.padSec) + 0.05;
      while (this.hist.length && this.hist[0].t < t - keep) this.hist.shift();
      const win = this.hist.filter(h => h.t >= t - this.windowSec).map(h => h.f[0]);
      const active = win.length > 1 && Math.max(...win) - Math.min(...win) > this.threshold;
      this.speaking = active || !!this.cur;
      if (!this.cur) {
        if (!active) return null;
        const lead = this.hist.filter(h => h.t >= t - this.padSec);
        this.cur = { start: lead[0].t, first: t, frames: lead.map(h => h.f) };
        this.quietSince = null; this.lastActive = t;
        return null;
      }
      this.cur.frames.push(feat);
      if (active) { this.quietSince = null; this.lastActive = t; return null; }
      if (this.quietSince === null) this.quietSince = t;
      if (t - this.quietSince < this.endSec) return null;
      return this.flush(t);
    }
    // Ends the current utterance (also used when the face is lost or the video stops).
    flush(t) {
      const u = this.cur; this.cur = null; this.quietSince = null; this.speaking = false;
      if (!u) return null;
      // The window stays "active" for windowSec after the last movement, so take that off.
      const lastMove = Math.max(u.first, this.lastActive - this.windowSec);
      const end = Math.min(t, lastMove + this.padSec);
      const n = Math.max(2, Math.round(u.frames.length * (end - u.start) / Math.max(1e-6, t - u.start)));
      u.frames = u.frames.slice(0, n); u.end = end;
      return lastMove - u.first >= this.minSec ? u : null;
    }
  }

  // Each utterance is centred on its own mean so a person's resting mouth shape matters less.
  function normalize(frames) {
    const k = frames[0].length, mean = new Array(k).fill(0);
    frames.forEach(f => f.forEach((v, i) => mean[i] += v / frames.length));
    return frames.map(f => f.map((v, i) => v - mean[i]));
  }

  function dtw(a, b) {
    const n = a.length, m = b.length, INF = 1e9;
    let prev = new Array(m + 1).fill(INF); prev[0] = 0;
    for (let i = 1; i <= n; i++) {
      const cur = new Array(m + 1).fill(INF);
      for (let j = 1; j <= m; j++) {
        let c = 0; for (let k = 0; k < a[i - 1].length; k++) c += (a[i - 1][k] - b[j - 1][k]) ** 2;
        cur[j] = Math.sqrt(c) + Math.min(prev[j], cur[j - 1], prev[j - 1]);
      }
      prev = cur;
    }
    return prev[m] / (n + m);
  }

  // phrases: [{text, samples: [frames, ...]}]. Returns {text, distance, confidence} or {text: null}.
  function matchPhrase(frames, phrases, { maxDistance = 0.12 } = {}) {
    const q = normalize(frames), scored = [];
    phrases.forEach(p => {
      if (!p.samples.length) return;
      const ds = p.samples.map(s => dtw(q, normalize(s))).sort((x, y) => x - y);
      scored.push({ text: p.text, distance: ds[0] });
    });
    if (!scored.length) return { text: null, distance: Infinity, confidence: 0 };
    scored.sort((x, y) => x.distance - y.distance);
    const best = scored[0], second = scored[1] ? scored[1].distance : maxDistance * 1.5;
    if (best.distance > maxDistance) return { text: null, distance: best.distance, confidence: 0 };
    // Confidence: how far the best is from the limit, and from the runner-up.
    const conf = Math.max(0, Math.min(1, (1 - best.distance / maxDistance) * 0.5 + (1 - best.distance / Math.max(second, 1e-6)) * 0.5));
    return { text: best.text, distance: best.distance, confidence: conf, runnerUp: scored[1] ? scored[1].text : null };
  }


  // ---- Lip reading model (Auto-AVSR, LRS3 visual-only) input: 88x88 grey mouth crops at 25 fps.
  // Matches auto_avsr preparation: 4 keypoints (right eye, left eye, nose, mouth centre) are
  // smoothed over +-6 frames, aligned to a mean face (256x256) by a similarity transform, a 96 px
  // patch is cut around the mouth and its centre 88 px kept.
  const MOUTH_REF = [[102.0739, 94.2723], [156.3613, 93.5782], [129.0037, 135.9034], [129.3134, 157.823]];
  const EYE_R = [33, 133, 159, 145, 160, 144, 158, 153], EYE_L = [263, 362, 386, 374, 387, 373, 385, 380];
  const NOSE = [98, 97, 2, 326, 327];
  const MOUTH = [61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291, 375, 321, 405, 314, 17, 84, 181, 91, 146,
    78, 191, 80, 81, 82, 13, 312, 311, 310, 415, 308, 324, 318, 402, 317, 14, 87, 178, 88, 95];

  // Face mesh points (0..1) -> the 4 keypoints in pixels. Face mesh stands in for the
  // means of the 68-point groups the mean face was built from.
  function vsrKeypoints(pts, w, h) {
    const mean = ids => { let x = 0, y = 0; ids.forEach(i => { x += pts[i][0]; y += pts[i][1]; }); return [x / ids.length * w, y / ids.length * h]; };
    return [mean(EYE_R), mean(EYE_L), mean(NOSE), mean(MOUTH)];
  }

  // Window average that keeps the centre frame's position (auto_avsr crop_patch).
  function smoothKeypoints(win, centre) {
    const k = win[0].length, avg = win[0].map(() => [0, 0]);
    win.forEach(f => f.forEach((p, i) => { avg[i][0] += p[0] / win.length; avg[i][1] += p[1] / win.length; }));
    const c = win[centre], mc = [0, 0], ma = [0, 0];
    for (let i = 0; i < k; i++) { mc[0] += c[i][0] / k; mc[1] += c[i][1] / k; ma[0] += avg[i][0] / k; ma[1] += avg[i][1] / k; }
    return avg.map(p => [p[0] + mc[0] - ma[0], p[1] + mc[1] - ma[1]]);
  }

  // Least-squares similarity transform src -> dst: x' = a x - b y + tx, y' = b x + a y + ty.
  function similarity(src, dst) {
    const n = src.length; let sx = 0, sy = 0, dx = 0, dy = 0;
    for (let i = 0; i < n; i++) { sx += src[i][0]; sy += src[i][1]; dx += dst[i][0]; dy += dst[i][1]; }
    sx /= n; sy /= n; dx /= n; dy /= n;
    let num1 = 0, num2 = 0, den = 0;
    for (let i = 0; i < n; i++) {
      const x = src[i][0] - sx, y = src[i][1] - sy, u = dst[i][0] - dx, v = dst[i][1] - dy;
      num1 += x * u + y * v; num2 += x * v - y * u; den += x * x + y * y;
    }
    const a = num1 / (den || 1e-9), b = num2 / (den || 1e-9);
    return [a, b, dx - (a * sx - b * sy), dy - (b * sx + a * sy)];
  }

  // gray: Uint8Array w*h. Returns the 88x88 crop as Uint8Array.
  function cropMouth(gray, w, h, kps) {
    const [a, b, tx, ty] = similarity(kps, MOUTH_REF);
    const m = kps[3], cx = a * m[0] - b * m[1] + tx, cy = b * m[0] + a * m[1] + ty;
    const clip = v => Math.max(0, Math.min(256, v));
    const x0 = Math.round(clip(cx - 48)) + 4, y0 = Math.round(clip(cy - 48)) + 4;
    const det = a * a + b * b || 1e-9, out = new Uint8Array(88 * 88);
    for (let v = 0; v < 88; v++) for (let u = 0; u < 88; u++) {
      const X = x0 + u - tx, Y = y0 + v - ty;            // invert the similarity
      const x = (a * X + b * Y) / det, y = (-b * X + a * Y) / det;
      const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
      if (xi < 0 || yi < 0 || xi + 1 >= w || yi + 1 >= h) continue;   // border stays black, as in warpAffine
      const i = yi * w + xi;
      out[v * 88 + u] = Math.round(gray[i] * (1 - fx) * (1 - fy) + gray[i + 1] * fx * (1 - fy) + gray[i + w] * (1 - fx) * fy + gray[i + w + 1] * fx * fy);
    }
    return out;
  }

  // crops: [{t, crop}] in time order -> Float32Array [T*88*88] at 25 fps, normalized for the model.
  function modelInput(crops, start, end, fps = 25, maxFrames = 500) {
    const frames = [];
    for (let f = 0, j = 0, t = start; t <= end + 1e-9 && frames.length < maxFrames; t = start + ++f / fps) {
      while (j + 1 < crops.length && Math.abs(crops[j + 1].t - t) <= Math.abs(crops[j].t - t)) j++;
      if (crops.length) frames.push(crops[j].crop);
    }
    const data = new Float32Array(frames.length * 88 * 88);
    frames.forEach((c, f) => { for (let i = 0; i < c.length; i++) data[f * 7744 + i] = (c[i] / 255 - 0.421) / 0.165; });
    return { data, frames: frames.length };
  }

  // Greedy CTC: best token per frame, merge repeats, drop blank (0) and <eos> (last).
  function ctcGreedy(logProbs, T, V, tokens) {
    let prev = -1, text = '', sum = 0;
    for (let t = 0; t < T; t++) {
      let best = 0, bv = -Infinity;
      for (let v = 0; v < V; v++) { const x = logProbs[t * V + v]; if (x > bv) { bv = x; best = v; } }
      sum += bv;
      if (best !== prev && best !== 0 && best !== V - 1) text += tokens[best] || '';
      prev = best;
    }
    return { text: text.replace(/\u2581/g, ' ').replace(/\s+/g, ' ').trim(), confidence: T ? Math.exp(sum / T) : 0 };
  }

  const api = { mouthFeatures, SpeechSegmenter, matchPhrase, dtw, normalize, MOUTH_REF, vsrKeypoints, smoothKeypoints, similarity, cropMouth, modelInput, ctcGreedy };
  if (typeof module !== 'undefined') module.exports = api;
  else root.PegusesLips = api;
})(typeof window !== 'undefined' ? window : globalThis);
