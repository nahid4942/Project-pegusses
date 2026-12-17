// Run: node --test tests/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const A = require('../js/movement-analytics.js');
const M = require('../js/movement-core.js');

// P1 sits idle for 10 s, stands and walks for 5 s; P2 joins at 5 s and works sitting. One sample per second.
function samples() {
  const s = [];
  for (let t = 0; t < 15; t++) {
    const walk = t >= 10;
    s.push({ t, id: 'P1', posture: walk ? 'standing' : 'sitting', activity: walk ? 'walking' : 'idle', x: walk ? 0.2 + (t - 10) * 0.1 : 0.2, y: 0.5, speech: t < 3 ? 1 : 0 });
    if (t >= 5) s.push({ t, id: 'P2', posture: 'sitting', activity: 'working', x: 0.8, y: 0.5, speech: t < 3 ? 1 : 0 });
  }
  return s;
}

test('time per activity, transitions, longest stretches and distance per person', () => {
  const r = A.analyze(samples(), { sitLimit: 8, idleLimit: 100 });
  const p1 = r.people.find(p => p.id === 'P1'), p2 = r.people.find(p => p.id === 'P2');
  assert.strictEqual(r.duration, 15);
  assert.strictEqual(p1.time.idle, 10);
  assert.strictEqual(p1.time.walking, 5);
  assert.strictEqual(p1.sitStand, 1);
  assert.strictEqual(p1.longestSit, 10);
  assert.ok(Math.abs(p1.path - 0.4) < 1e-9);
  assert.ok(Math.abs(p1.active - 5 / 15) < 1e-9);
  assert.strictEqual(p2.time.working, 10);
  assert.strictEqual(p2.active, 1);
  assert.deepStrictEqual(r.alerts.map(a => a.id + a.kind), ['P1sitting', 'P2sitting']);
});

test('occupancy peak, mean, speech share and heatmap', () => {
  const r = A.analyze(samples(), { buckets: 3 });
  assert.strictEqual(r.peak, 2);
  assert.ok(Math.abs(r.meanCount - 25 / 15) < 1e-9);
  assert.deepStrictEqual(r.occupancy.map(o => o.max), [1, 2, 2]);
  assert.ok(Math.abs(r.speechShare - 3 / 15) < 1e-9);
  assert.strictEqual(r.heat.reduce((a, b) => a + b, 0), 25);
});

test('a long gap splits a person into two stretches', () => {
  const s = [0, 1, 2, 30, 31].map(t => ({ t, id: 'P1', posture: 'sitting', activity: 'idle', x: 0.5, y: 0.5 }));
  const p = A.analyze(s).people[0];
  assert.strictEqual(p.seen, 5);
  assert.strictEqual(p.segments.length, 2);
  assert.strictEqual(p.longestIdle, 3);
});

test('reads the monitor\'s own CSV, manual labels win, sessions keep IDs apart', () => {
  const tr = new M.PersonTracker();
  const pts = Array.from({ length: 33 }, () => [0.5, 0.5, 0.99]);
  pts[11] = [0.44, 0.4, 0.99]; pts[12] = [0.56, 0.4, 0.99];
  const p = tr.update([pts], 0)[0];
  p.manual.activity = 'writing';
  const row = (ses, vt) => M.csvRow(p, { now: 1e12, session: ses, source: 'video', videoTime: vt, frame: 1, count: 1, audio: {} }, false);
  const csv = ses => [M.csvHeader(false), row(ses, 0), row(ses, 1)].join('\n');
  const one = A.fromCsv(csv('a'));
  assert.deepStrictEqual(one.map(s => [s.t, s.id, s.activity]), [[0, 'P1', 'writing'], [1, 'P1', 'writing']]);
  assert.deepStrictEqual([...new Set(A.fromCsv([csv('a'), csv('b')]).map(s => s.id))], ['a:P1', 'b:P1']);
  assert.throws(() => A.fromCsv('a,b\n1,2'), /Not a movement monitor CSV/);
});

test('clock times that round below the first sample still land in a bucket', () => {
  const s = [1000.004, 1001.004, 1002.004].map(t => ({ t, id: 'P1', posture: 'sitting', activity: 'idle', x: 0.5, y: 0.5 }));
  assert.strictEqual(A.analyze(s).occupancy[0].max, 1);
});
