/* peguses movement analysis: turns per-person samples (live, or rows from saved CSVs) into a session report:
 * time per activity and posture, sit/stand changes, longest sitting and idle stretches, distance moved,
 * occupancy over time, activity mix over time and a position heatmap. No DOM, so it runs in Node for tests.
 * Sample: { t (s), id, posture, activity, x, y (0..1), speech (1/0/null) }. Manual labels should already win.
 */
(function () {
  'use strict';

  const ACTIVE = ['walking', 'working', 'writing'];
  const median = a => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };

  /** Merge consecutive samples with the same value of key into [start, end, value] runs (gaps split runs). */
  function runs(list, key, gap, step) {
    const out = [];
    list.forEach((s, i) => {
      const end = i + 1 < list.length && list[i + 1].t - s.t <= gap ? list[i + 1].t : s.t + step;
      const last = out[out.length - 1];
      if (last && last[2] === s[key] && last[1] >= s.t - 1e-9) last[1] = end;
      else out.push([s.t, end, s[key]]);
    });
    return out;
  }

  /**
   * opts: { buckets = 60, gridW = 32, gridH = 18, sitLimit = 1800, idleLimit = 600 } (limits in seconds)
   * Returns { start, end, duration, step, people: [...], occupancy, mix, heat, speechShare, alerts, totals }.
   */
  function analyze(samples, opts = {}) {
    let { buckets = 60 } = opts;
    const { gridW = 32, gridH = 18, sitLimit = 1800, idleLimit = 600 } = opts;
    const S = samples.filter(s => Number.isFinite(s.t) && s.id).sort((a, b) => a.t - b.t);
    if (!S.length) return null;
    const times = [...new Set(S.map(s => Math.round(s.t * 100) / 100))];
    const step = Math.max(median(times.slice(1).map((t, i) => t - times[i])) || 1, 0.05);
    const gap = Math.max(step * 3, 2);                  // a longer pause means the person left the view
    const start = S[0].t, end = S[S.length - 1].t + step, duration = end - start;
    buckets = Math.max(1, Math.min(buckets, Math.round(duration / step)));   // no emptier buckets than samples

    const byId = new Map();
    S.forEach(s => { if (!byId.has(s.id)) byId.set(s.id, []); byId.get(s.id).push(s); });

    const totals = {}, alerts = [];
    const people = [...byId].map(([id, list]) => {
      const time = {};
      let seen = 0, path = 0, sitStand = 0, standSit = 0;
      list.forEach((s, i) => {
        const n = list[i + 1], dt = n && n.t - s.t <= gap ? n.t - s.t : step;
        seen += dt;
        time[s.activity] = (time[s.activity] || 0) + dt;
        time[s.posture] = (time[s.posture] || 0) + dt;
        totals[s.activity] = (totals[s.activity] || 0) + dt;
        if (n && n.t - s.t <= gap) {
          if (Number.isFinite(s.x) && Number.isFinite(n.x)) path += Math.hypot(n.x - s.x, n.y - s.y);
          if (s.posture === 'sitting' && n.posture === 'standing') sitStand++;
          if (s.posture === 'standing' && n.posture === 'sitting') standSit++;
        }
      });
      const activity = runs(list, 'activity', gap, step), posture = runs(list, 'posture', gap, step);
      const longest = (rs, v) => rs.filter(r => r[2] === v).reduce((m, r) => Math.max(m, r[1] - r[0]), 0);
      const p = {
        id, first: list[0].t, last: list[list.length - 1].t + step, seen, time, path,
        active: ACTIVE.reduce((a, k) => a + (time[k] || 0), 0) / (seen || 1),
        sitStand, standSit, longestSit: longest(posture, 'sitting'), longestIdle: longest(activity, 'idle'),
        segments: activity,
      };
      if (p.longestSit >= sitLimit) alerts.push({ id, kind: 'sitting', seconds: p.longestSit });
      if (p.longestIdle >= idleLimit) alerts.push({ id, kind: 'idle', seconds: p.longestIdle });
      return p;
    }).sort((a, b) => a.first - b.first);

    // occupancy and activity mix per time bucket; heatmap of where people were
    const bw = duration / buckets, bucket = t => Math.max(0, Math.min(buckets - 1, Math.floor((t - start) / bw)));
    const occupancy = Array.from({ length: buckets }, () => ({ sum: 0, n: 0, max: 0 }));
    const mix = Array.from({ length: buckets }, () => ({}));
    const heat = new Array(gridW * gridH).fill(0);
    const perTime = new Map();
    let speechN = 0, speechYes = 0;
    S.forEach(s => {
      const k = Math.round(s.t * 100) / 100;
      if (!perTime.has(k)) { perTime.set(k, 0); if (s.speech === 0 || s.speech === 1) { speechN++; speechYes += s.speech; } }
      perTime.set(k, perTime.get(k) + 1);
      const b = bucket(s.t);
      mix[b][s.activity] = (mix[b][s.activity] || 0) + step;
      if (Number.isFinite(s.x) && Number.isFinite(s.y)) {
        const gx = Math.min(gridW - 1, Math.max(0, Math.floor(s.x * gridW))), gy = Math.min(gridH - 1, Math.max(0, Math.floor(s.y * gridH)));
        heat[gy * gridW + gx]++;
      }
    });
    perTime.forEach((n, t) => {
      const o = occupancy[bucket(t)];   // t is rounded, so it can sit just before start
      o.sum += n; o.n++; o.max = Math.max(o.max, n);
    });
    const counts = [...perTime.values()];
    return {
      start, end, duration, step, people, totals, alerts,
      occupancy: occupancy.map(o => ({ mean: o.n ? o.sum / o.n : 0, max: o.max })),
      peak: Math.max(...counts), meanCount: counts.reduce((a, b) => a + b, 0) / counts.length,
      mix, heat, gridW, gridH, bucketSeconds: bw,
      speechShare: speechN ? speechYes / speechN : null,
    };
  }

  /** Samples from one or more movement-monitor CSV texts. Video rows use video time, camera rows clock time. */
  function fromCsv(texts) {
    const out = [], sessions = new Set();
    [].concat(texts).forEach(text => {
      // shortcut: plain comma split; our own CSVs never quote fields. Use a CSV library for other files.
      const lines = text.split(/\r?\n/).filter(Boolean);
      if (lines.length < 2) return;
      const h = lines[0].split(','), col = n => h.indexOf(n);
      const c = { iso: col('timestamp_iso'), ms: col('unix_ms'), ses: col('session_id'), src: col('source'), vt: col('video_time_s'), id: col('person_id'),
        po: col('posture'), ac: col('activity'), pm: col('posture_manual'), am: col('activity_manual'), x: col('center_x'), y: col('center_y'), sp: col('audio_speech') };
      if (c.id < 0 || c.ac < 0 || (c.ms < 0 && c.iso < 0)) throw new Error('Not a movement monitor CSV (needs person_id, activity and a timestamp)');
      lines.slice(1).forEach(line => {
        const v = line.split(','), num = i => (i >= 0 && v[i] !== '' && v[i] !== undefined ? +v[i] : NaN);
        const vt = num(c.vt), ms = c.ms >= 0 ? num(c.ms) : Date.parse(v[c.iso]);
        const session = c.ses >= 0 ? v[c.ses] : '';
        sessions.add(session);
        out.push({
          t: v[c.src] === 'video' && Number.isFinite(vt) ? vt : ms / 1000,
          session, rawId: v[c.id],
          posture: (c.pm >= 0 && v[c.pm]) || v[c.po], activity: (c.am >= 0 && v[c.am]) || v[c.ac],
          x: num(c.x), y: num(c.y), speech: Number.isFinite(num(c.sp)) ? num(c.sp) : null,
        });
      });
    });
    // P1 in two recording sessions is not the same person
    out.forEach(s => { s.id = sessions.size > 1 ? `${s.session}:${s.rawId}` : s.rawId; });
    return out;
  }

  const api = { analyze, fromCsv, runs, ACTIVE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else window.MovementAnalytics = api;
})();
