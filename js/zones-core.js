/* Zones: named areas drawn on the video. For each zone it keeps who is inside now,
 * entries, exits, time spent (dwell) and a crowd-limit warning.
 * Pure logic, no DOM: points are normalized 0..1, time is in seconds.
 */
(function (root) {
  function pointInPolygon(p, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > p[1]) !== (yj > p[1]) && p[0] < (xj - xi) * (p[1] - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  class ZoneMonitor {
    // confirmSec: a side change must hold this long (stops flicker on the edge).
    // graceSec: a person unseen this long has left (bridges a few missed frames).
    constructor({ confirmSec = 0.4, graceSec = 1.5 } = {}) {
      this.confirmSec = confirmSec; this.graceSec = graceSec;
      this.zones = [];
    }

    setZones(defs) {
      const old = new Map(this.zones.map(z => [z.name, z]));
      this.zones = defs.map(d => {
        const z = old.get(d.name);
        if (z && JSON.stringify(z.pts) === JSON.stringify(d.pts)) { z.limit = d.limit || 0; return z; }
        return this._fresh(d);
      });
    }

    _fresh(d) {
      return { name: d.name, pts: d.pts, limit: d.limit || 0, here: new Map(), pending: new Map(),
        entries: 0, exits: 0, dwellTotal: 0, dwellMax: 0, peak: 0, crowded: false };
    }

    reset() { this.zones = this.zones.map(z => this._fresh(z)); }

    // tracker restarted (ids reused): end every open visit at time t
    forget(t) {
      const events = [];
      for (const z of this.zones) {
        for (const [id, h] of [...z.here]) this._exit(z, id, h.last ?? t, events);
        z.pending.clear();
        if (z.crowded) { z.crowded = false; events.push({ type: 'clear', zone: z.name, count: 0, limit: z.limit, t }); }
      }
      return events;
    }

    // tracks: [{id, pt:[x,y] normalized}] seen this frame. Returns events.
    update(tracks, t) {
      const events = [];
      for (const z of this.zones) {
        const seen = new Set();
        for (const tr of tracks) {
          seen.add(tr.id);
          const isIn = pointInPolygon(tr.pt, z.pts);
          const h = z.here.get(tr.id);
          if (h) h.last = t;
          if (isIn === !!h) { z.pending.delete(tr.id); continue; }
          const since = z.pending.get(tr.id);
          if (since === undefined) { z.pending.set(tr.id, t); if (this.confirmSec > 0) continue; }
          else if (t - since < this.confirmSec) continue;
          z.pending.delete(tr.id);
          if (isIn) {
            z.here.set(tr.id, { since: since ?? t, last: t });
            z.entries++;
            events.push({ type: 'enter', zone: z.name, id: tr.id, t: since ?? t });   // same crossing time as exits
          } else this._exit(z, tr.id, since ?? t, events);
        }
        for (const [id, h] of [...z.here]) {
          if (!seen.has(id) && t - h.last > this.graceSec) this._exit(z, id, h.last, events);
        }
        for (const id of [...z.pending.keys()]) if (!seen.has(id)) z.pending.delete(id);

        const n = z.here.size;
        if (n > z.peak) z.peak = n;
        const over = z.limit > 0 && n > z.limit;
        if (over !== z.crowded) {
          z.crowded = over;
          events.push({ type: over ? 'crowd' : 'clear', zone: z.name, count: n, limit: z.limit, t });
        }
      }
      return events;
    }

    _exit(z, id, t, events) {
      const h = z.here.get(id);
      z.here.delete(id);
      const stay = Math.max(0, t - h.since);
      z.exits++; z.dwellTotal += stay; if (stay > z.dwellMax) z.dwellMax = stay;
      events.push({ type: 'exit', zone: z.name, id, t, stay });
    }

    stats(t) {
      return this.zones.map(z => ({
        name: z.name, limit: z.limit, now: z.here.size, entries: z.entries, exits: z.exits, peak: z.peak,
        crowded: z.crowded,
        avgStay: z.exits ? z.dwellTotal / z.exits : 0,
        maxStay: Math.max(z.dwellMax, ...[...z.here.values()].map(h => t - h.since)),
        // total person-seconds, including people still inside
        totalStay: z.dwellTotal + [...z.here.values()].reduce((s, h) => s + (t - h.since), 0),
      }));
    }
  }

  const api = { pointInPolygon, ZoneMonitor };
  if (typeof module !== 'undefined') module.exports = api;
  else root.PegusesZones = api;
})(typeof window !== 'undefined' ? window : globalThis);
