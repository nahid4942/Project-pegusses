/* Keeping a person's ID when they drop out of view for a while (behind a pole, out of frame, missed
 * by the detector). Each person gets a clothing colour signature: a colour histogram of the upper
 * and lower body. Someone new who looks the same and shows up near where a lost person was last
 * seen gets that person's ID back. Pure logic, no DOM.
 */
(function (root) {
  const PARTS = [[0.15, 0.5], [0.5, 0.92]];   // upper body, legs: fractions of the box height

  /** Colour signature of box [x, y, w, h] (0..1) in an RGBA image W x H. null if too small.
   * parts: the two bands (fractions of the box height) to take colours from. */
  function look(rgba, W, H, box, parts = PARTS) {
    const v = new Float32Array(128);
    const x0 = Math.max(0, Math.floor((box[0] + box[2] * 0.2) * W)), x1 = Math.min(W, Math.ceil((box[0] + box[2] * 0.8) * W));
    for (let k = 0; k < 2; k++) {
      const y0 = Math.max(0, Math.floor((box[1] + box[3] * parts[k][0]) * H)), y1 = Math.min(H, Math.ceil((box[1] + box[3] * parts[k][1]) * H));
      let n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        // soft bins: each channel splits between its two nearest of 4 levels, so a colour on a
        // bin edge doesn't flip between bins from frame to frame
        const i = (y * W + x) * 4, lo = [], wt = [];
        for (let c = 0; c < 3; c++) {
          const f = Math.min(3, Math.max(0, rgba[i + c] / 64 - 0.5)), b0 = Math.min(2, Math.floor(f));
          lo.push(b0); wt.push(f - b0);
        }
        for (let m = 0; m < 8; m++) {
          let w = 1, b = 0;
          for (let c = 0; c < 3; c++) { const up = (m >> c) & 1; w *= up ? wt[c] : 1 - wt[c]; b = b * 4 + lo[c] + up; }
          v[k * 64 + b] += w;
        }
        n++;
      }
      if (n < 12) return null;                              // too few pixels to say anything
      for (let b = 0; b < 64; b++) v[k * 64 + b] /= 2 * n;
    }
    return v;
  }

  /** 0..1, 1 = same colours (histogram intersection). */
  function similarity(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += Math.min(a[i], b[i]);
    return s;
  }

  /** Slowly follow lighting and pose changes. */
  function blend(old, cur, k = 0.1) {
    if (!old) return cur;
    for (let i = 0; i < old.length; i++) old[i] += (cur[i] - old[i]) * k;
    return old;
  }

  /** Pick the lost person a newcomer most likely is. lost: [{look, pos:[x,y], t}], pos 0..1.
   * Must look alike (minSim), be clearly better than the next best (margin), and be within
   * walking distance of where they were last seen. Returns an index or -1. */
  function best(lost, cur, pos, t, { minSim = 0.72, margin = 0.04, reach = 0.2, speed = 0.08 } = {}) {
    let bi = -1, bs = 0, second = 0;
    lost.forEach((c, i) => {
      if (!c.look || Math.hypot(c.pos[0] - pos[0], c.pos[1] - pos[1]) > reach + speed * Math.max(0, t - c.t)) return;
      const s = similarity(c.look, cur);
      if (s > bs) { second = bs; bs = s; bi = i; } else if (s > second) second = s;
    });
    return bs >= minSim && bs - second >= margin ? bi : -1;
  }

  /** Browser: signature of box (0..1) in a video or canvas. The box is scaled to 24x48 first,
   * which averages away noise and makes far and near people comparable. */
  let cv = null, cx = null;
  function lookIn(src, box, parts) {
    const sw = src.videoWidth || src.width, sh = src.videoHeight || src.height;
    if (!sw || !sh || box[2] <= 0 || box[3] <= 0) return null;
    if (!cv) { cv = document.createElement('canvas'); cv.width = 24; cv.height = 48; cx = cv.getContext('2d', { willReadFrequently: true }); }
    try {
      cx.drawImage(src, box[0] * sw, box[1] * sh, box[2] * sw, box[3] * sh, 0, 0, 24, 48);
      return look(cx.getImageData(0, 0, 24, 48).data, 24, 48, [0, 0, 1, 1], parts);
    } catch { return null; }
  }

  const api = { look, lookIn, similarity, blend, best };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PegusesReid = api;
})(typeof window !== 'undefined' ? window : globalThis);
