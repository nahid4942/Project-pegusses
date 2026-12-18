/* Unattended object detection. Two background models: a short one (adapts in ~1 s) and a long one
 * (~30 s, frozen where something new is standing still). A pixel that matches the short model but not
 * the long one belongs to something that arrived and stopped. Blobs of those pixels are objects; an
 * object with no person near it for alertSec raises an alert. Pure logic, no DOM: gray frames in,
 * boxes normalised 0..1, time in seconds.
 */
(function (root) {
  class LeftObjectDetector {
    constructor(w, h, { tauShort = 1, tauLong = 30, thresh = 22, minFrac = 0.0008, maxFrac = 0.04, alertSec = 30, lostSec = 2 } = {}) {
      Object.assign(this, { w, h, tauShort, tauLong, thresh, minFrac, maxFrac, alertSec, lostSec });
      this.n = w * h;
      this.bgS = null; this.bgL = null;
      this.mask = new Uint8Array(this.n);
      this.conf = new Uint8Array(this.n);   // 1 once a later frame agreed with the long background here
      this.objects = []; this.nextId = 1; this.lastT = null;
    }

    reset() { this.bgS = null; this.bgL = null; this.objects = []; this.nextId = 1; this.lastT = null; }

    /** "It's fine": make the object part of the scene so it stops alerting. */
    absorb(id) {
      const o = this.objects.find(x => x.id === id);
      if (!o) return;
      const { w, h } = this, x0 = Math.floor(o.box[0] * w), y0 = Math.floor(o.box[1] * h);
      const x1 = Math.ceil((o.box[0] + o.box[2]) * w), y1 = Math.ceil((o.box[1] + o.box[3]) * h);
      for (let y = Math.max(0, y0 - 1); y < Math.min(h, y1 + 1); y++) for (let x = Math.max(0, x0 - 1); x < Math.min(w, x1 + 1); x++) this.bgL[y * w + x] = this.bgS[y * w + x];
      this.objects.splice(this.objects.indexOf(o), 1);
    }

    /** gray: Float32Array/array of w*h; people: [[x,y,w,h]] normalised boxes. Returns events. */
    process(gray, t, people = []) {
      if (!this.bgS || this.lastT === null || t < this.lastT) {
        this.bgS = Float32Array.from(gray); this.bgL = Float32Array.from(gray); this.lastT = t; this.conf.fill(0);
        return [];
      }
      const dt = Math.min(t - this.lastT, 1); this.lastT = t;
      const aS = 1 - Math.exp(-dt / this.tauShort), aL = 1 - Math.exp(-dt / this.tauLong);
      const { bgS, bgL, mask, thresh } = this;
      // camera auto-exposure shifts the whole frame: compare against the long model shifted by the same amount
      let sumG = 0, sumL = 0;
      for (let i = 0; i < this.n; i++) { sumG += gray[i]; sumL += bgL[i]; }
      const shift = (sumG - sumL) / this.n;
      let on = 0;
      for (let i = 0; i < this.n; i++) {
        const g = gray[i];
        const dl = Math.abs(g - bgL[i] - shift);
        if (dl < thresh) this.conf[i] = 1;
        const st = dl > thresh && Math.abs(g - bgS[i]) < thresh * 0.6 ? 1 : 0;
        mask[i] = st; on += st;
        bgS[i] += aS * (g - bgS[i]);
        if (!st) bgL[i] += aL * (g - bgL[i]);
      }
      if (on > this.n * 0.3) { bgL.set(bgS); mask.fill(0); this.conf.fill(1); }   // lights changed or camera moved: relearn
      return this._track(this._blobs().filter(bx => !this._notObject(bx, gray)).map(bx => bx.box), t, people);
    }

    /* Not a new object:
     * - a ghost, the hole left where something stood when the long background was learned (e.g. a
     *   person in the first frame who walked off): no later frame ever matched the long background
     *   there. Ghosts are absorbed into the long background.
     * - a shadow or light patch: no clearly new edge along the outline. Skipped (not absorbed), so a
     *   real object that is only partly found yet can still qualify on a later frame. */
    _notObject(b, gray) {
      const { w, bgL, bgS, mask, conf } = this;
      let ok = 0, eCur = 0, eBg = 0;
      for (const i of b.px) {
        ok += conf[i];
        const x = i % w;
        if (x < 1 || x >= w - 1 || i < w || i >= this.n - w) continue;
        if (mask[i - 1] && mask[i + 1] && mask[i - w] && mask[i + w]) continue;    // inside, not on the outline
        eCur += Math.abs(gray[i + 1] - gray[i - 1]) + Math.abs(gray[i + w] - gray[i - w]);
        eBg += Math.abs(bgL[i + 1] - bgL[i - 1]) + Math.abs(bgL[i + w] - bgL[i - w]);
      }
      if (ok < b.px.length * 0.5) { for (const i of b.px) { bgL[i] = bgS[i]; conf[i] = 1; } return true; }
      return eCur <= eBg * 1.15;
    }

    _blobs() {
      const { w, h, mask } = this, seen = new Uint8Array(this.n), out = [], stack = [];
      const minA = this.minFrac * this.n, maxA = this.maxFrac * this.n;
      for (let s = 0; s < this.n; s++) {
        if (!mask[s] || seen[s]) continue;
        let x0 = w, y0 = h, x1 = 0, y1 = 0, a = 0;
        const px = [];
        seen[s] = 1; stack.push(s);
        while (stack.length) {
          const i = stack.pop(), x = i % w, y = (i - x) / w;
          a++; px.push(i); if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy, j = ny * w + nx;
            if (nx >= 0 && nx < w && ny >= 0 && ny < h && mask[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
          }
        }
        // sparse scatter over a big box is noise, not one solid object
        if (a >= minA && a <= maxA && a >= 0.3 * (x1 + 1 - x0) * (y1 + 1 - y0)) out.push({ box: [x0 / w, y0 / h, (x1 + 1 - x0) / w, (y1 + 1 - y0) / h], px });
      }
      return out;
    }

    _track(blobs, t, people) {
      const events = [];
      const inside = (b, p) => {                       // share of blob b covered by box p
        const ix = Math.max(0, Math.min(b[0] + b[2], p[0] + p[2]) - Math.max(b[0], p[0]));
        const iy = Math.max(0, Math.min(b[1] + b[3], p[1] + p[3]) - Math.max(b[1], p[1]));
        return (ix * iy) / Math.max(b[2] * b[3], 1e-9);
      };
      // a still person also shows up as a new still blob: skip blobs that are mostly a person
      blobs = blobs.filter(b => !people.some(p => inside(b, p) > 0.5));
      const used = new Set();
      for (const o of this.objects) {
        const cx = o.box[0] + o.box[2] / 2, cy = o.box[1] + o.box[3] / 2;
        let best = -1, bd = Math.max(o.box[2], o.box[3]);
        blobs.forEach((b, j) => {
          if (used.has(j)) return;
          const d = Math.hypot(b[0] + b[2] / 2 - cx, b[1] + b[3] / 2 - cy);
          if (d < bd) { bd = d; best = j; }
        });
        if (best >= 0) { used.add(best); o.box = blobs[best]; o.lastT = t; }
      }
      blobs.forEach((b, j) => {
        if (!used.has(j)) this.objects.push({ id: null, box: b, firstT: t, lastT: t, aloneSince: null, alerted: false });
      });
      for (const o of [...this.objects]) {
        if (t - o.lastT > this.lostSec) {
          this.objects.splice(this.objects.indexOf(o), 1);
          if (o.alerted) events.push({ type: 'removed', id: o.id, t });
          continue;
        }
        const cx = o.box[0] + o.box[2] / 2, cy = o.box[1] + o.box[3] / 2;
        // near = inside a person's box grown by half its height on every side
        const near = people.some(p => { const m = p[3] * 0.5; return cx > p[0] - m && cx < p[0] + p[2] + m && cy > p[1] - m && cy < p[1] + p[3] + m; });
        if (near) {
          o.aloneSince = null;
          if (o.alerted) { o.alerted = false; events.push({ type: 'attended', id: o.id, t }); }
        } else {
          if (o.aloneSince === null) o.aloneSince = t;
          if (!o.id && t - o.aloneSince >= Math.min(3, this.alertSec)) o.id = 'B' + this.nextId++;   // numbered once worth showing
          if (!o.alerted && t - o.aloneSince >= this.alertSec) { o.alerted = true; events.push({ type: 'unattended', id: o.id, t, box: o.box }); }
        }
      }
      return events;
    }
  }

  if (typeof module !== 'undefined') module.exports = { LeftObjectDetector };
  else root.PegusesLeftObject = { LeftObjectDetector };
})(typeof window !== 'undefined' ? window : globalThis);
