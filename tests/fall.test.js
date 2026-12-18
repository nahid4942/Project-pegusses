const test = require('node:test');
const assert = require('node:assert');
const M = require('../js/movement-core.js');

/** Body with hips at (hx, hy) and the torso tilted `deg` from vertical. */
function body(hx, hy, deg) {
  const a = deg * Math.PI / 180, sx = hx + 0.2 * Math.sin(a), sy = hy - 0.2 * Math.cos(a);
  const p = Array.from({ length: 33 }, () => [hx, hy, 0]);
  const set = (i, x, y) => { p[i] = [x, y, 0.99]; };
  const ox = 0.05 * Math.cos(a), oy = 0.05 * Math.sin(a);         // across the body
  set(11, sx - ox, sy - oy); set(12, sx + ox, sy + oy);
  set(23, hx - ox, hy - oy); set(24, hx + ox, hy + oy);
  return p;
}

// frames at 15 fps; at(t) gives [hipY, tilt]
function run(seconds, at) {
  const tr = new M.PersonTracker(), fd = new M.FallDetector(), ev = [];
  for (let i = 0; i <= seconds * 15; i++) {
    const t = i / 15, [hy, deg] = at(t);
    ev.push(...fd.update(tr.update([body(0.5, hy, deg)], t), t));
  }
  return ev.map(e => e.type);
}
const ramp = (t, t0, t1, a, b) => (t <= t0 ? a : t >= t1 ? b : a + (b - a) * (t - t0) / (t1 - t0));

test('torso tilt', () => {
  assert.ok(M.torsoTilt(body(0.5, 0.6, 0)) < 1);
  assert.ok(Math.abs(M.torsoTilt(body(0.5, 0.6, 80)) - 80) < 1);
});

test('fast drop to lying that stays down is a fall, getting up recovers', () => {
  const ev = run(10, t => [ramp(t, 2, 2.8, 0.5, 0.75), t < 7 ? ramp(t, 2, 2.8, 0, 85) : ramp(t, 7, 8, 85, 5)]);
  assert.deepStrictEqual(ev, ['fall', 'recovered']);
});

test('bending over (hips stay up) is not a fall', () => {
  assert.deepStrictEqual(run(8, t => [0.5, ramp(t, 2, 2.6, 0, 80)]), []);
});

test('sitting down (hips drop, torso upright) is not a fall', () => {
  assert.deepStrictEqual(run(8, t => [ramp(t, 2, 2.8, 0.5, 0.65), 10]), []);
});

test('slowly lying down (over 4 s) is not a fall', () => {
  assert.deepStrictEqual(run(10, t => [ramp(t, 2, 6, 0.5, 0.75), ramp(t, 2, 6, 0, 85)]), []);
});

test('falling then getting straight back up within the confirm time is not reported', () => {
  assert.deepStrictEqual(run(8, t => [t < 3.5 ? ramp(t, 2, 2.8, 0.5, 0.75) : 0.5, t < 3.5 ? ramp(t, 2, 2.8, 0, 85) : 0]), []);
});

test('a bend past 60 degrees that settles into a 40 degree lean is not a fall', () => {
  assert.deepStrictEqual(run(8, t => [ramp(t, 2, 2.8, 0.5, 0.65), t < 2.8 ? ramp(t, 2, 2.8, 0, 70) : ramp(t, 2.8, 3.2, 70, 40)]), []);
});

test('a fall is still reported when the pose is missed for a few frames', () => {
  const tr = new M.PersonTracker(), fd = new M.FallDetector(), ev = [];
  for (let i = 0; i <= 8 * 15; i++) {
    const t = i / 15, lost = t > 3.5 && t < 3.8;
    const poses = lost ? [] : [body(0.5, ramp(t, 2, 2.8, 0.5, 0.75), ramp(t, 2, 2.8, 0, 85))];
    ev.push(...fd.update(tr.update(poses, t), t));
  }
  assert.deepStrictEqual(ev.map(e => e.type), ['fall']);
});

test('torso upside down (head below hips) reads as past horizontal', () => {
  assert.ok(M.torsoTilt(body(0.5, 0.6, 180)) > 90);
});

test('a pending fall is dropped when the hips go out of view', () => {
  const tr = new M.PersonTracker(), fd = new M.FallDetector(), ev = [];
  for (let i = 0; i <= 8 * 15; i++) {
    const t = i / 15, b = body(0.5, ramp(t, 2, 2.8, 0.5, 0.75), t < 3 ? ramp(t, 2, 2.8, 0, 85) : 55);
    if (t > 3 && t < 4.5) { b[23][2] = 0; b[24][2] = 0; }            // hips hidden, then seen leaning at 55 degrees
    ev.push(...fd.update(tr.update([b], t), t));
  }
  assert.deepStrictEqual(ev, []);
});


test('a fall survives a hips-hidden flicker of a few frames', () => {
  const tr = new M.PersonTracker(), fd = new M.FallDetector(), ev = [];
  for (let i = 0; i <= 8 * 15; i++) {
    const t = i / 15, b = body(0.5, ramp(t, 2, 2.8, 0.5, 0.75), ramp(t, 2, 2.8, 0, 85));
    if (t > 3.5 && t < 3.8) { b[23][2] = 0; b[24][2] = 0; }
    ev.push(...fd.update(tr.update([b], t), t));
  }
  assert.deepStrictEqual(ev.map(e => e.type), ['fall']);
});
