/* peguses movement monitor core: person IDs, pose features, activity rules and CSV rows.
 * No DOM, so it runs in Node for tests. Input is MediaPipe Pose landmarks (33 points,
 * x / y normalised 0..1, visibility 0..1). Labels are rule-based "weak labels" for ML datasets.
 */
(function () {
  'use strict';

  const ACTIVITIES = ['walking', 'working', 'writing', 'idle'];
  const POSTURES = ['sitting', 'standing'];
  const L = { nose: 0, lEar: 7, rEar: 8, lSh: 11, rSh: 12, lWr: 15, rWr: 16, lHip: 23, rHip: 24, lKnee: 25, rKnee: 26 };
  const VIS = 0.5;               // landmark visibility needed to use it
  const WINDOW = 1.5;            // seconds of history used for motion features
  const SMOOTH = 2.0;            // seconds of labels used for the majority vote

  // the model also guesses points outside the picture (legs below the frame): never trust those
const seen = p => p && (p[2] === undefined || p[2] >= VIS) && p[0] >= 0 && p[0] <= 1 && p[1] >= 0 && p[1] <= 1;
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  /** Body anchor (shoulder centre) and scale (torso length, or shoulder width when hips are hidden). */
  function anchor(pts) {
    const sh = mid(pts[L.lSh], pts[L.rSh]);
    const shW = dist(pts[L.lSh], pts[L.rSh]);
    const hipsSeen = seen(pts[L.lHip]) && seen(pts[L.rHip]);
    const torso = hipsSeen ? dist(sh, mid(pts[L.lHip], pts[L.rHip])) : 0;
    return { c: sh, scale: Math.max(torso, shW * 1.6, 1e-3) };
  }

  function bbox(pts) {
    let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
    for (const p of pts) {
      if (!seen(p)) continue;
      x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]);
    }
    return x1 > x0 ? [x0, y0, x1 - x0, y1 - y0] : [0, 0, 0, 0];
  }

  /** How vertical the thighs are: ~1 standing, ~0 sitting. null when knees are hidden (e.g. behind a desk). */
  function thighVertical(pts) {
    const v = [];
    for (const [h, k] of [[L.lHip, L.lKnee], [L.rHip, L.rKnee]]) {
      if (!seen(pts[h]) || !seen(pts[k])) continue;
      const len = dist(pts[h], pts[k]);
      if (len > 1e-3) v.push(Math.abs(pts[k][1] - pts[h][1]) / len);
    }
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  }

  /** Head tilted down: nose below the ear line, in shoulder widths (positive = down). */
  function headDown(pts) {
    const ears = [L.lEar, L.rEar].filter(i => seen(pts[i]));
    if (!ears.length || !seen(pts[L.nose])) return null;
    const earY = ears.reduce((a, i) => a + pts[i][1], 0) / ears.length;
    return (pts[L.nose][1] - earY) / Math.max(dist(pts[L.lSh], pts[L.rSh]), 1e-3);
  }

  /** RMS spread of points around their mean, divided by scale. null with < 3 points. */
  function spread(arr, scale) {
    const p = arr.filter(Boolean);
    if (p.length < 3) return null;
    const mx = p.reduce((a, q) => a + q[0], 0) / p.length, my = p.reduce((a, q) => a + q[1], 0) / p.length;
    return Math.sqrt(p.reduce((a, q) => a + (q[0] - mx) ** 2 + (q[1] - my) ** 2, 0) / p.length) / scale;
  }

  /** Motion and posture features for one person from their recent history. */
  function features(person) {
    const h = person.hist, last = h[h.length - 1], first = h[0];
    const scale = h.reduce((a, s) => a + s.scale, 0) / h.length;
    const dt = Math.max(last.t - first.t, 1e-3);
    const pts = last.pts;
    const wr = (i, s) => (seen(s.pts[i]) ? s.pts[i] : null);
    const handL = spread(h.map(s => wr(L.lWr, s)), scale), handR = spread(h.map(s => wr(L.rWr, s)), scale);
    // wrists below the shoulders = hands in the working area (desk, keyboard, paper)
    const shY = last.c[1];
    const handsLow = [L.lWr, L.rWr].some(i => seen(pts[i]) && pts[i][1] > shY);
    return {
      speed: h.length > 2 && dt > 0.4 ? dist(first.c, last.c) / scale / dt : 0,
      handL, handR,
      head: spread(h.map(s => (seen(s.pts[L.nose]) ? s.pts[L.nose] : null)), scale),
      headDown: headDown(pts),
      thigh: thighVertical(pts),
      handsLow,
      scale,
    };
  }

  /** Rule-based labels. sens 0.5..2 scales all thresholds (higher = more sensitive to motion). */
  function classify(f, sens = 1) {
    const k = 1 / sens;
    const walking = f.speed > 0.45 * k;
    let posture;
    if (walking) posture = 'standing';
    else if (f.thigh !== null) posture = f.thigh > 0.65 ? 'standing' : 'sitting';
    else posture = 'sitting';                             // legs hidden: usually behind a desk
    if (walking) return { posture, activity: 'walking' };
    const hands = [f.handL, f.handR].filter(v => v !== null);
    const hi = hands.length ? Math.max(...hands) : 0;
    const lo = hands.length === 2 ? Math.min(...hands) : 0;
    const still = 0.025 * k;
    if (hi < still) return { posture, activity: 'idle' };
    // writing: one hand moving in small strokes, the other steady, head looking down at the hands
    const oneHand = lo < hi * 0.45;
    if (oneHand && hi < 0.15 * k && f.handsLow && f.headDown !== null && f.headDown > 0.05) return { posture, activity: 'writing' };
    return { posture, activity: f.handsLow ? 'working' : 'idle' };
  }

  /** Matches poses to stable person IDs (P1, P2, …) and keeps per-person history and labels. */
  class PersonTracker {
    // keepSec: how long someone out of view keeps their ID for when they come back (needs lookOf)
    constructor({ maxGap = 1.5, keepSec = 0 } = {}) { this.people = new Map(); this.next = 1; this.maxGap = maxGap; this.keepSec = keepSec; this.lost = []; }
    reset() { this.people.clear(); this.next = 1; this.lost = []; }

    /** poses: array of 33-landmark arrays [x, y, visibility]. t in seconds. Returns visible people.
     * lookOf(pts): optional clothing colour signature (js/reid-core.js) used to give IDs back. */
    update(poses, t, sens = 1, lookOf = null) {
      const R = lookOf && this.keepSec > 0 ? (typeof module !== 'undefined' && module.exports ? require('./reid-core.js') : window.PegusesReid) : null;
      const dets = poses.filter(p => seen(p[L.lSh]) && seen(p[L.rSh])).map(pts => Object.assign({ pts }, anchor(pts)));
      const pairs = [];
      for (const [id, p] of this.people) {
        const prev = p.hist[p.hist.length - 1];
        dets.forEach((d, j) => {
          const dd = dist(prev.c, d.c);
          if (dd < Math.max(prev.scale, d.scale) * 1.2) pairs.push([dd, id, j]);
        });
      }
      pairs.sort((a, b) => a[0] - b[0]);
      const usedP = new Set(), usedD = new Set();
      for (const [, id, j] of pairs) {
        if (usedP.has(id) || usedD.has(j)) continue;
        usedP.add(id); usedD.add(j);
        const p = this.people.get(id);
        if (R) { const v = lookOf(dets[j].pts); if (v) p.look = R.blend(p.look, v); }
        this._push(p, dets[j], t, sens);
      }
      dets.forEach((d, j) => {
        if (usedD.has(j)) return;
        let p = null, v = null;
        if (R && (v = lookOf(d.pts))) {
          // someone who just left view, or left a while ago, who looks the same and could have walked here
          const cands = [...this.people.values()].filter(q => !usedP.has(q.id) && q.look && q.lastT < t)
            .map(q => ({ p: q, look: q.look, pos: q.hist[q.hist.length - 1].c, t: q.lastT })).concat(this.lost);
          const i = R.best(cands, v, d.c, t);
          if (i >= 0) {
            p = cands[i].p; usedP.add(p.id);
            this.lost = this.lost.filter(l => l.p !== p);
            p.hist = []; p.labels = []; p.lastT = t; this.people.set(p.id, p);   // no motion measured across the gap
            p.returns = (p.returns || 0) + 1; p.look = R.blend(p.look, v);
          }
        }
        if (!p) {
          // manual: labels a person sets by hand (ground truth); '' means not set, so the rule label stands
          p = { id: 'P' + this.next++, firstSeen: t, hist: [], labels: [], time: {}, lastT: t, manual: { posture: '', activity: '' }, look: v };
          ACTIVITIES.concat(POSTURES).forEach(a => { p.time[a] = 0; });
          this.people.set(p.id, p);
        }
        this._push(p, d, t, sens);
      });
      for (const [id, p] of this.people) {
        if (t - p.lastT <= this.maxGap) continue;
        this.people.delete(id);
        if (R && p.look) this.lost.push({ p, look: p.look, pos: p.hist[p.hist.length - 1].c, t: p.lastT });
      }
      this.lost = this.lost.filter(l => t - l.t <= this.keepSec && t >= l.t);
      return [...this.people.values()].filter(p => p.lastT === t);
    }

    _push(p, d, t, sens) {
      const dt = Math.min(t - p.lastT, 0.5);
      p.hist.push({ t, c: d.c, scale: d.scale, pts: d.pts });
      while (p.hist.length > 2 && t - p.hist[0].t > WINDOW) p.hist.shift();
      p.f = features(p);
      p.raw = classify(p.f, sens);
      p.labels.push({ t, a: p.raw.activity, s: p.raw.posture });
      while (p.labels.length > 1 && t - p.labels[0].t > SMOOTH) p.labels.shift();
      const vote = key => {
        const n = {};
        p.labels.forEach(l => { n[l[key]] = (n[l[key]] || 0) + 1; });
        const top = Object.keys(n).reduce((a, b) => (n[b] > n[a] ? b : a));
        return [top, n[top] / p.labels.length];
      };
      const [activity, conf] = vote('a'), [posture] = vote('s');
      if (p.activity) { p.time[p.activity] += dt; p.time[p.posture] += dt; }
      p.activity = activity; p.posture = posture; p.conf = conf; p.pts = d.pts; p.box = bbox(d.pts); p.lastT = t;
    }
  }

  /** Head box [x, y, w, h] in pixels of a W x H picture, from the face points, or above the
   * shoulders when the face is hidden (for blurring faces). null when neither is in view. */
  function headBox(pts, W, H) {
    const px = p => [p[0] * W, p[1] * H];
    const face = pts.slice(0, 11).filter(seen).map(px);
    const shW = seen(pts[L.lSh]) && seen(pts[L.rSh]) ? dist(px(pts[L.lSh]), px(pts[L.rSh])) : 0;
    if (face.length) {
      const xs = face.map(p => p[0]), ys = face.map(p => p[1]);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
      const s = Math.max((Math.max(...xs) - Math.min(...xs)) * 1.8, shW * 0.8, 12);
      return [cx - s / 2, cy - s * 0.6, s, s * 1.25];
    }
    if (!shW) return null;
    const m = mid(px(pts[L.lSh]), px(pts[L.rSh]));
    return [m[0] - shW * 0.5, m[1] - shW * 1.2, shW, shW * 1.2];
  }

  // ------------------------------------------------------------------ falls
  /** Torso angle from vertical in degrees (0 upright, 90 lying). null when shoulders or hips are hidden. */
  function torsoTilt(pts) {
    if (![L.lSh, L.rSh, L.lHip, L.rHip].every(i => seen(pts[i]))) return null;
    const s = mid(pts[L.lSh], pts[L.rSh]), h = mid(pts[L.lHip], pts[L.rHip]);
    return Math.atan2(Math.abs(s[0] - h[0]), h[1] - s[1]) * 180 / Math.PI;   // over 90 = head below hips
  }

  /** A fall: upright, then within dropSec the torso is near horizontal and the hips dropped by
   * half a torso length (bending over keeps the hips up), then the person stays down for confirmSec.
   * shortcut: needs hips in view (a fall behind a desk is missed); a trained model would catch more. */
  class FallDetector {
    constructor({ dropSec = 1.5, confirmSec = 2, upTilt = 35, downTilt = 60, stayTilt = 50, forgetSec = 3 } = {}) {
      Object.assign(this, { dropSec, confirmSec, upTilt, downTilt, stayTilt, forgetSec });
      this.state = new Map();
    }
    reset() { this.state.clear(); }

    /** people: tracker output. Returns [{type:'fall'|'recovered', id, t}] and sets p.fallen. */
    update(people, t) {
      const events = [];
      for (const p of people) {
        let s = this.state.get(p.id);
        if (!s) this.state.set(p.id, s = { hist: [], cand: null, fallen: false, upSince: null });
        s.lastT = t;
        const tilt = torsoTilt(p.pts);
        const hipY = tilt === null ? null : (p.pts[L.lHip][1] + p.pts[L.rHip][1]) / 2;
        const torso = p.hist[p.hist.length - 1].scale;
        s.hist.push({ t, tilt, hipY });
        while (s.hist.length > 1 && t - s.hist[0].t > this.dropSec) s.hist.shift();
        // hips hidden: a short gap keeps a pending fall, a longer one drops it (no evidence they stayed down)
        if (tilt === null) { if (s.cand !== null && t - s.seenT > 0.5) s.cand = null; s.upSince = null; p.fallen = s.fallen; continue; }
        s.seenT = t;

        if (s.fallen) {
          if (tilt < this.upTilt) {
            if (s.upSince === null) s.upSince = t;
            else if (t - s.upSince >= 1) { s.fallen = false; s.upSince = null; events.push({ type: 'recovered', id: p.id, t }); }
          } else s.upSince = null;
        } else if (s.cand !== null) {
          if (tilt < this.stayTilt) s.cand = null;                     // back up or only leaning: a bend, not a fall
          else if (t - s.cand >= this.confirmSec) { s.fallen = true; s.cand = null; events.push({ type: 'fall', id: p.id, t }); }
        } else if (tilt > this.downTilt) {
          const up = s.hist.find(h => h.tilt !== null && h.tilt < this.upTilt);
          if (up && hipY - up.hipY > 0.5 * torso) s.cand = t;
        }
        p.fallen = s.fallen;
      }
      // a person missed for a few frames keeps their state; the tracker gives anyone gone longer a new id
      for (const [id, s] of [...this.state]) if (t - s.lastT > this.forgetSec) this.state.delete(id);
      return events;
    }
  }

  // ------------------------------------------------------------------ CSV
  const r4 = v => (v === null || v === undefined || Number.isNaN(v) ? '' : Math.round(v * 1e4) / 1e4);
  const BASE_COLS = ['timestamp_iso', 'unix_ms', 'session_id', 'source', 'video_time_s', 'frame', 'person_id',
    'posture', 'activity', 'confidence', 'people_in_view', 'center_x', 'center_y', 'bbox_x', 'bbox_y', 'bbox_w', 'bbox_h',
    'speed', 'hand_motion_left', 'hand_motion_right', 'head_motion', 'head_down', 'thigh_vertical', 'hands_low',
    'audio_db', 'audio_voice_ratio', 'audio_speech'];
  const LM_COLS = [];
  for (let i = 0; i < 33; i++) LM_COLS.push(`lm${i}_x`, `lm${i}_y`, `lm${i}_v`);

  // manual labels go last so every older column keeps its position
  const MANUAL_COLS = ['posture_manual', 'activity_manual'];
  function csvHeader(withLandmarks) { return (withLandmarks ? BASE_COLS.concat(LM_COLS) : BASE_COLS).concat(MANUAL_COLS).join(','); }

  /** One CSV line. ctx: { now (ms), session, source, videoTime, frame, count, audio: { db, voice, speech } } */
  function csvRow(p, ctx, withLandmarks) {
    const f = p.f, a = ctx.audio || {};
    const c = p.hist[p.hist.length - 1].c;
    const v = [new Date(ctx.now).toISOString(), Math.round(ctx.now), ctx.session, ctx.source, r4(ctx.videoTime), ctx.frame, p.id,
      p.posture, p.activity, r4(p.conf), ctx.count, r4(c[0]), r4(c[1])].concat(p.box.map(r4),
      [r4(f.speed), r4(f.handL), r4(f.handR), r4(f.head), r4(f.headDown), r4(f.thigh), f.handsLow ? 1 : 0,
        r4(a.db), r4(a.voice), a.speech === undefined ? '' : a.speech ? 1 : 0]);
    if (withLandmarks) p.pts.forEach(q => v.push(r4(q[0]), r4(q[1]), r4(q[2])));
    v.push(p.manual.posture, p.manual.activity);
    return v.join(',');
  }

  const api = { seen, ACTIVITIES, POSTURES, L, features, classify, thighVertical, headDown, spread, anchor, bbox, headBox, PersonTracker, FallDetector, torsoTilt, csvHeader, csvRow, BASE_COLS, LM_COLS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else window.MovementCore = api;
})();
