// Run: node --test tests/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const M = require('../js/movement-core.js');

/** Synthetic pose: shoulders at (x, y), torso 0.2 tall. opts move wrists / nose / knees. */
function pose(x, y, o = {}) {
  const p = Array.from({ length: 33 }, () => [x, y, 0]);
  const set = (i, px, py) => { p[i] = [px, py, 0.99]; };
  set(11, x - 0.06, y); set(12, x + 0.06, y);                 // shoulders
  set(23, x - 0.05, y + 0.2); set(24, x + 0.05, y + 0.2);     // hips
  set(7, x - 0.03, y - 0.08); set(8, x + 0.03, y - 0.08);     // ears
  set(0, x, y - 0.08 + (o.headDown ? 0.03 : -0.01));          // nose
  set(15, x - 0.05 + (o.lw || [0, 0])[0], y + 0.12 + (o.lw || [0, 0])[1]); // wrists (below shoulders)
  set(16, x + 0.05 + (o.rw || [0, 0])[0], y + 0.12 + (o.rw || [0, 0])[1]);
  if (o.sitting) { set(25, x - 0.05 + 0.15, y + 0.22); set(26, x + 0.05 + 0.15, y + 0.22); }
  if (o.standing) { set(25, x - 0.05, y + 0.38); set(26, x + 0.05, y + 0.38); }
  return p;
}

function run(frames, make, sens = 1) {
  const tr = new M.PersonTracker();
  let out;
  for (let i = 0; i < frames; i++) out = tr.update([make(i, i / 15)], i / 15, sens);
  return { tr, p: out[0] };
}
const wiggle = (i, a) => [Math.sin(i * 1.7) * a, Math.cos(i * 2.3) * a];

test('still person is idle and sitting when legs are hidden', () => {
  const { p } = run(45, () => pose(0.5, 0.4));
  assert.strictEqual(p.activity, 'idle');
  assert.strictEqual(p.posture, 'sitting');
  assert.strictEqual(p.id, 'P1');
});

test('person moving across the room is walking and standing', () => {
  const { p } = run(45, (i, t) => pose(0.2 + t * 0.2, 0.4, { standing: true }));
  assert.strictEqual(p.activity, 'walking');
  assert.strictEqual(p.posture, 'standing');
});

test('both hands moving low is working (typing)', () => {
  const { p } = run(45, i => pose(0.5, 0.4, { lw: wiggle(i, 0.02), rw: wiggle(i + 1, 0.02), sitting: true }));
  assert.strictEqual(p.activity, 'working');
  assert.strictEqual(p.posture, 'sitting');
});

test('one hand moving with head down is writing', () => {
  const { p } = run(45, i => pose(0.5, 0.4, { rw: wiggle(i, 0.02), headDown: true }));
  assert.strictEqual(p.activity, 'writing');
});

test('standing still with legs visible is idle + standing', () => {
  const { p } = run(45, () => pose(0.5, 0.3, { standing: true }));
  assert.deepStrictEqual([p.activity, p.posture], ['idle', 'standing']);
});

test('two people keep separate IDs, and a lost person is dropped after the gap', () => {
  const tr = new M.PersonTracker({ maxGap: 1 });
  for (let i = 0; i < 10; i++) tr.update([pose(0.25, 0.4), pose(0.75, 0.4)], i / 10);
  const ids = tr.update([pose(0.75, 0.4), pose(0.25, 0.4)], 1).map(p => p.id).sort();
  assert.deepStrictEqual(ids, ['P1', 'P2']);
  tr.update([pose(0.25, 0.4)], 2.5);
  assert.deepStrictEqual([...tr.people.keys()], ['P1']);
});

test('time per activity accumulates', () => {
  const { p } = run(46, () => pose(0.5, 0.4));
  assert.ok(Math.abs(p.time.idle - 3) < 0.1, String(p.time.idle));
});

test('CSV row matches the header width, with and without landmarks', () => {
  const { p } = run(20, () => pose(0.5, 0.4));
  const ctx = { now: Date.UTC(2026, 0, 1), session: 's1', source: 'camera', videoTime: null, frame: 7, count: 1, audio: { db: -40, voice: 0.6, speech: true } };
  for (const lm of [false, true]) {
    const h = M.csvHeader(lm).split(','), r = M.csvRow(p, ctx, lm).split(',');
    assert.strictEqual(r.length, h.length);
    assert.strictEqual(r[0], '2026-01-01T00:00:00.000Z');
    assert.strictEqual(r[h.indexOf('audio_speech')], '1');
  }
});

test('manual labels go in their own CSV columns and leave the rule labels alone', () => {
  const { p } = run(20, () => pose(0.5, 0.4));
  const ctx = { now: 0, session: 's1', source: 'camera', videoTime: null, frame: 1, count: 1 };
  const col = (r, name) => r.split(',')[M.csvHeader(false).split(',').indexOf(name)];
  assert.deepStrictEqual(M.csvHeader(true).split(',').slice(0, -2), M.BASE_COLS.concat(M.LM_COLS));  // old columns keep their positions
  assert.strictEqual(col(M.csvRow(p, ctx, false), 'activity_manual'), '');
  p.manual.activity = 'writing';
  const r = M.csvRow(p, ctx, false);
  assert.deepStrictEqual([col(r, 'activity'), col(r, 'activity_manual'), col(r, 'posture_manual')], ['idle', 'writing', '']);
});

test('head box covers the face, or sits above the shoulders when the face is hidden', () => {
  const p = pose(0.5, 0.5);                                   // nose and ears seen
  const [x, y, w, h] = M.headBox(p, 1000, 1000);
  assert.ok(x < 470 && x + w > 530 && y < 400 && y + h > 430, `box ${[x, y, w, h]}`);   // ears at x 470..530, y 420
  const hidden = p.map((q, i) => (i <= 10 ? [q[0], q[1], 0] : q));
  const [hx, hy, hw, hh] = M.headBox(hidden, 1000, 1000);
  assert.ok(hy + hh <= 500 && hx <= 440 && hx + hw >= 560, `above shoulders ${[hx, hy, hw, hh]}`);
  assert.strictEqual(M.headBox(Array.from({ length: 33 }, () => [0.5, 0.5, 0]), 1000, 1000), null);
});
