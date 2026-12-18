/* Face recognition core: matches a 128-number face descriptor against the person database and
 * decides when a match counts as a new sighting. Pure (tested in Node); face-recognition.js is the page.
 */
(function (root) {
  function distance(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; }
    return Math.sqrt(s);
  }
  // people: [{ id, descriptors: [[128 numbers], ...] }]. Returns the closest person under threshold, or null.
  function match(desc, people, threshold) {
    let best = null;
    for (const p of people) for (const d of p.descriptors) {
      const dist = distance(desc, d);
      if (dist < threshold && (!best || dist < best.distance)) best = { person: p, distance: dist };
    }
    return best;
  }
  // 0.0 distance = 100 %, 0.6 (the usual same-person limit) = 40 %
  const similarity = dist => Math.max(0, Math.round((1 - dist) * 100));

  // A person seen again within `gap` seconds is the same sighting; later it is a new one.
  class Sightings {
    constructor(gap = 30) { this.gap = gap; this.last = new Map(); }
    seen(id, t) {
      const prev = this.last.get(id);
      this.last.set(id, t);
      return prev === undefined || t - prev > this.gap || t < prev;   // t < prev: video seeked back
    }
    reset() { this.last.clear(); }
  }

  const api = { distance, match, similarity, Sightings };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PegusesFaces = api;
})(typeof window !== 'undefined' ? window : globalThis);
