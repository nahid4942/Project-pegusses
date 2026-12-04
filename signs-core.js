/* peguses hand signs — core logic (no DOM, no MediaPipe), so it can be tested in Node.
 *
 * A "hand" is { pts: [[x,y,z] x21], handed: 'Left' | 'Right' } using MediaPipe's
 * 21 normalised landmarks. Everything here matches the Python module peguses/hand_signs.py,
 * including the dataset format, so datasets can be exported from one and imported into the other.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PegusesSigns = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const FEATURE_DIMS = 63;

  const CONNECTIONS = [
    [0, 1], [1, 2], [2, 3], [3, 4],
    [0, 5], [5, 6], [6, 7], [7, 8],
    [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16],
    [13, 17], [17, 18], [18, 19], [19, 20],
    [0, 17],
  ];

  // ------------------------------------------------------------------- rules
  const GESTURES = {
    '1,1,1,1,1': 'OPEN PALM',
    '0,0,0,0,0': 'FIST',
    '0,1,0,0,0': 'POINT',
    '0,1,1,0,0': 'PEACE',
    '0,1,1,1,0': 'THREE',
    '0,1,1,1,1': 'FOUR',
    '1,1,1,0,0': 'THREE (ASL)',
    '1,1,0,0,0': 'L SHAPE',
    '1,1,0,0,1': 'I LOVE YOU',
    '0,1,0,0,1': 'ROCK',
    '1,0,0,0,1': 'CALL ME',
    '0,0,0,0,1': 'PINKY',
  };
  const GESTURE_NAMES = [...Object.values(GESTURES), 'OK', 'THUMBS UP', 'THUMBS DOWN', 'THUMB'];

  const d2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  /** [thumb, index, middle, ring, pinky] extended flags, plus palm size.
   *  Uses distances from the wrist, so it works at any hand rotation or distance. */
  function fingerStates(pts) {
    const palm = Math.max(d2(pts[0], pts[9]), 1e-6);
    const thumb = d2(pts[4], pts[5]) > 0.5 * palm && d2(pts[4], pts[17]) > d2(pts[3], pts[17]);
    const states = [thumb ? 1 : 0];
    for (const [tip, pip, mcp] of [[8, 6, 5], [12, 10, 9], [16, 14, 13], [20, 18, 17]]) {
      const wt = d2(pts[0], pts[tip]), wp = d2(pts[0], pts[pip]), wm = d2(pts[0], pts[mcp]);
      states.push(wt > wp * 1.05 && wt > wm * 1.25 ? 1 : 0);
    }
    return { states, palm };
  }

  /** Built-in gestures. Returns { label, conf } with label null when nothing matches. */
  function classifyRules(pts) {
    const { states, palm } = fingerStates(pts);
    if (d2(pts[4], pts[8]) < 0.35 * palm && states[2] && states[3] && states[4]) {
      return { label: 'OK', conf: 1 };
    }
    if (states.join() === '1,0,0,0,0') {                       // thumb only: which way does it point?
      const vx = pts[4][0] - pts[2][0], vy = pts[4][1] - pts[2][1];
      const n = Math.hypot(vx, vy);
      if (n > 0) {
        const ang = vy / n;                                    // image y grows downward
        if (ang < -0.6) return { label: 'THUMBS UP', conf: 1 };
        if (ang > 0.6) return { label: 'THUMBS DOWN', conf: 1 };
      }
      return { label: 'THUMB', conf: 1 };
    }
    const label = GESTURES[states.join()];
    return label ? { label, conf: 1 } : { label: null, conf: 0 };
  }

  // ----------------------------------------------------------------- features
  /** Landmarks -> a vector that ignores hand position, apparent size, and which hand it is
   *  (left hands are mirrored to right). Hand rotation is NOT removed on purpose. */
  function features(pts, handed) {
    const out = new Float32Array(FEATURE_DIMS);
    const wx = pts[0][0], wy = pts[0][1], wz = pts[0][2];
    const flip = handed === 'Left' ? -1 : 1;
    const q = pts.map(p => [flip * (p[0] - wx), p[1] - wy, p[2] - wz]);
    const scale = Math.hypot(q[9][0], q[9][1]) || 1;
    for (let i = 0; i < 21; i++) {
      out[i * 3] = q[i][0] / scale;
      out[i * 3 + 1] = q[i][1] / scale;
      out[i * 3 + 2] = (q[i][2] / scale) * 0.5;              // depth is noisy: down-weight it
    }
    return out;
  }

  function percentile(sortedAsc, q) {                          // linear interpolation (matches numpy)
    const idx = ((sortedAsc.length - 1) * q) / 100;
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo);
  }

  function dist(a, b) {
    let s = 0;
    for (let i = 0; i < FEATURE_DIMS; i++) { const d = a[i] - b[i]; s += d * d; }
    return Math.sqrt(s);
  }

  /** k-nearest-neighbours over recorded samples, with a per-sign rejection threshold
   *  calibrated from how consistent your recordings of that sign are. */
  class KNNClassifier {
    constructor({ k = 5, maxDist = null } = {}) {
      this.k = k; this.maxDist = maxDist;
      this.X = []; this.y = []; this._thr = null;
    }

    add(label, rows) {
      for (const r of rows) {
        if (r.length !== FEATURE_DIMS) throw new Error(`expected ${FEATURE_DIMS} values per sample, got ${r.length}`);
        this.X.push(Float32Array.from(r)); this.y.push(label);
      }
      this._thr = null;
    }

    remove(label) {
      const keep = this.y.map((l, i) => (l !== label ? i : -1)).filter(i => i >= 0);
      const removed = this.y.length - keep.length;
      this.X = keep.map(i => this.X[i]); this.y = keep.map(i => this.y[i]);
      this._thr = null;
      return removed;
    }

    clear() { this.X = []; this.y = []; this._thr = null; }
    get size() { return this.y.length; }

    counts() {
      const c = {};
      for (const l of this.y) c[l] = (c[l] || 0) + 1;
      return c;
    }

    thresholds(factor = 1.6, floor = 0.9, dflt = 1.0) {
      if (this._thr) return this._thr;
      const thr = {};
      for (const label of Object.keys(this.counts())) {
        const rows = this.X.filter((_, i) => this.y[i] === label);
        if (rows.length < 10) { thr[label] = dflt; continue; }
        const nn = rows.map(r => rows.map(o => dist(r, o)).sort((a, b) => a - b)[1]).sort((a, b) => a - b);
        thr[label] = Math.max(floor, factor * percentile(nn, 90));
      }
      return (this._thr = thr);
    }

    /** -> { label | null, conf 0..1, dist } */
    predict(f) {
      if (!this.size) return { label: null, conf: 0, dist: Infinity };
      const d = this.X.map((r, i) => [dist(r, f), i]).sort((a, b) => a[0] - b[0]).slice(0, this.k);
      const nearest = d[0];
      const limit = this.maxDist !== null ? this.maxDist : this.thresholds()[this.y[nearest[1]]];
      if (nearest[0] > limit) return { label: null, conf: 0, dist: nearest[0] };   // unknown sign
      const score = {};
      for (const [dd, i] of d) score[this.y[i]] = (score[this.y[i]] || 0) + 1 / (dd + 1e-3);
      let best = null, total = 0;
      for (const [l, s] of Object.entries(score)) { total += s; if (best === null || s > score[best]) best = l; }
      return { label: best, conf: score[best] / total, dist: nearest[0] };
    }

    /** Same JSON format as the Python module's signs_dataset.json. */
    toJSON() {
      const signs = {};
      for (const label of Object.keys(this.counts()).sort()) {
        signs[label] = this.X.filter((_, i) => this.y[i] === label)
          .map(r => Array.from(r, v => Math.round(v * 1e4) / 1e4));
      }
      return { version: 1, dims: FEATURE_DIMS, signs };
    }

    /** Adds the samples in a dataset object. Returns the number of samples added. */
    fromJSON(obj) {
      if (!obj || typeof obj.signs !== 'object') throw new Error('Not a peguses signs dataset');
      if (obj.dims !== undefined && obj.dims !== FEATURE_DIMS) throw new Error(`Unsupported dataset (dims ${obj.dims})`);
      let n = 0;
      for (const [label, rows] of Object.entries(obj.signs)) { this.add(label, rows); n += rows.length; }
      return n;
    }
  }

  /** Mode: 'auto' (trained signs first, then built-in), 'rules' or 'trained'. */
  function classify(hand, mode, knn) {
    let dst = null;
    if ((mode === 'auto' || mode === 'trained') && knn && knn.size) {
      const r = knn.predict(features(hand.pts, hand.handed));
      dst = r.dist;
      if (r.label !== null) return { label: r.label, conf: r.conf, source: 'trained', dist: r.dist };
      if (mode === 'trained') return { label: null, conf: 0, source: 'trained', dist: dst };
    }
    if (mode === 'auto' || mode === 'rules') {
      const r = classifyRules(hand.pts);
      return { label: r.label, conf: r.conf, source: 'rules', dist: null };
    }
    return { label: null, conf: 0, source: mode, dist: dst };
  }

  // -------------------------------------------------------- smoothing, typing
  /** Majority vote over the last n frames so one bad frame can't flip the label. */
  class Smoother {
    constructor(n = 7, minShare = 0.6) { this.n = n; this.minShare = minShare; this.buf = []; }
    update(label) {
      this.buf.push(label);
      if (this.buf.length > this.n) this.buf.shift();
      const counts = new Map();
      for (const l of this.buf) counts.set(l, (counts.get(l) || 0) + 1);
      let best = null, bestN = 0;
      for (const [l, c] of counts) if (c > bestN) { best = l; bestN = c; }
      const share = bestN / this.buf.length;
      if (best === null || share < this.minShare || this.buf.length < 3) return { label: null, share: 0 };
      return { label: best, share };
    }
    reset() { this.buf = []; }
  }

  /** Hold a sign for `hold` seconds to type it. To type the same sign again, drop your hand
   *  or change sign first. Brief dropouts (< releaseAfter seconds) don't count as a release. */
  class SignReader {
    constructor(hold = 1.0, releaseAfter = 0.4) {
      this.hold = Math.max(hold, 1e-3); this.releaseAfter = releaseAfter;
      this.candidate = null; this.since = 0;
      this.last = null; this.released = true; this.noneSince = null;
    }
    /** -> { committed: label | null, progress: 0..1 } ; `now` in seconds */
    update(label, now) {
      if (label === null) {
        if (this.noneSince === null) this.noneSince = now;
        if (now - this.noneSince >= this.releaseAfter) { this.candidate = null; this.released = true; }
        return { committed: null, progress: 0 };
      }
      this.noneSince = null;
      if (label !== this.candidate) {
        this.candidate = label; this.since = now;
        if (label !== this.last) this.released = true;
        return { committed: null, progress: 0 };
      }
      if (label === this.last && !this.released) return { committed: null, progress: 1 };
      const progress = Math.min(1, (now - this.since) / this.hold);
      if (progress >= 1) { this.last = label; this.released = false; return { committed: label, progress: 1 }; }
      return { committed: null, progress };
    }
  }

  /** Single characters are typed as letters; longer labels are typed as words. */
  function appendToken(text, label) {
    if (label === 'SPACE') return text + ' ';
    if (label.length === 1) return text + label;
    return text + (text && !text.endsWith(' ') ? ' ' : '') + label + ' ';
  }

  return {
    FEATURE_DIMS, CONNECTIONS, GESTURES, GESTURE_NAMES,
    fingerStates, classifyRules, features, classify, percentile,
    KNNClassifier, Smoother, SignReader, appendToken,
  };
});
