/* Object tracking core: gives each detected object a steady ID across frames.
 * Greedy IoU match within the same class, with a centre-distance fallback for fast movers.
 * Detections: { label, score, box: [x, y, w, h] } in any units; times in seconds. */
(function (root) {
  'use strict';
  function iou(a, b) {
    const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
    const x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
    const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    return i ? i / (a[2] * a[3] + b[2] * b[3] - i) : 0;
  }
  const centre = b => [b[0] + b[2] / 2, b[1] + b[3] / 2];

  class ObjectTracker {
    constructor(opts = {}) {
      this.keepSec = opts.keepSec ?? 2;      // how long a lost object keeps its ID
      this.minIou = opts.minIou ?? 0.2;
      this.trailLen = opts.trailLen ?? 40;
      this.reset();
    }
    reset() { this.tracks = []; this.nextId = {}; this.seen = {}; }
    update(dets, t) {
      const pairs = [];
      this.tracks.forEach((tr, ti) => dets.forEach((d, di) => {
        if (d.label !== tr.label) return;
        let s = iou(tr.box, d.box);
        if (s < this.minIou) {   // no overlap: still match if the centre moved less than one box size
          const [ax, ay] = centre(tr.box), [bx, by] = centre(d.box);
          const dist = Math.hypot(ax - bx, ay - by), size = Math.max(tr.box[2], tr.box[3], d.box[2], d.box[3]);
          s = dist < size ? 0.01 * (1 - dist / size) : 0;
        }
        if (s > 0) pairs.push([s, ti, di]);
      }));
      pairs.sort((a, b) => b[0] - a[0]);
      const usedT = new Set(), usedD = new Set();
      for (const [, ti, di] of pairs) {
        if (usedT.has(ti) || usedD.has(di)) continue;
        usedT.add(ti); usedD.add(di);
        const tr = this.tracks[ti], d = dets[di];
        tr.box = d.box; tr.score = d.score; tr.last = t; tr.lost = false;
        tr.trail.push(centre(d.box)); if (tr.trail.length > this.trailLen) tr.trail.shift();
      }
      dets.forEach((d, di) => {
        if (usedD.has(di)) return;
        const n = this.nextId[d.label] = (this.nextId[d.label] || 0) + 1;
        this.seen[d.label] = n;
        this.tracks.push({ id: `${d.label} ${n}`, label: d.label, box: d.box, score: d.score, first: t, last: t, lost: false, trail: [centre(d.box)] });
      });
      this.tracks = this.tracks.filter(tr => { if (tr.last < t) tr.lost = true; return t - tr.last <= this.keepSec; });
      return this.tracks.filter(tr => !tr.lost);
    }
  }
  const api = { ObjectTracker, iou };
  if (typeof module !== 'undefined') module.exports = api; else root.PegusesObjects = api;
})(this);
