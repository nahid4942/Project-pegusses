const test = require('node:test');
const assert = require('node:assert');
const R = require('../js/reid-core.js');
const M = require('../js/movement-core.js');

// a fake 100x100 image: person boxes painted in solid colours (top half shirt, bottom half trousers)
function image(people) {
  const W = 100, H = 100, d = new Uint8ClampedArray(W * H * 4).fill(128);
  for (const { box, shirt, legs } of people) {
    for (let y = Math.floor(box[1] * H); y < (box[1] + box[3]) * H; y++)
      for (let x = Math.floor(box[0] * W); x < (box[0] + box[2]) * W; x++) {
        const c = y < (box[1] + box[3] / 2) * H ? shirt : legs;
        d.set([...c, 255], (y * W + x) * 4);
      }
  }
  return { d, W, H };
}
const RED = [220, 30, 30], BLUE = [30, 30, 220], BLACK = [10, 10, 10], WHITE = [240, 240, 240];

test('same clothes look alike, different clothes do not', () => {
  const img = image([{ box: [0.1, 0.1, 0.2, 0.6], shirt: RED, legs: BLUE }, { box: [0.6, 0.1, 0.2, 0.6], shirt: WHITE, legs: BLACK },
    { box: [0.35, 0.2, 0.15, 0.5], shirt: RED, legs: BLUE }]);
  const a = R.look(img.d, img.W, img.H, [0.1, 0.1, 0.2, 0.6]), b = R.look(img.d, img.W, img.H, [0.6, 0.1, 0.2, 0.6]);
  const c = R.look(img.d, img.W, img.H, [0.35, 0.2, 0.15, 0.5]);
  assert.ok(R.similarity(a, c) > 0.85, 'same ' + R.similarity(a, c));
  assert.ok(R.similarity(a, b) < 0.2, 'different ' + R.similarity(a, b));
  assert.strictEqual(R.look(img.d, img.W, img.H, [0.5, 0.5, 0.01, 0.01]), null);
});

test('best needs a look-alike within walking distance and a clear winner', () => {
  const v = n => { const x = new Float32Array(4); x[n] = 1; return x; };
  const lost = [{ look: v(0), pos: [0.2, 0.5], t: 10 }, { look: v(1), pos: [0.8, 0.5], t: 10 }];
  assert.strictEqual(R.best(lost, v(0), [0.25, 0.5], 11), 0);
  assert.strictEqual(R.best(lost, v(1), [0.25, 0.5], 11), -1, 'too far for 1 s');
  assert.strictEqual(R.best(lost, v(1), [0.25, 0.5], 18), 1, 'reachable after 8 s');
  assert.strictEqual(R.best(lost, v(2), [0.25, 0.5], 11), -1, 'nobody looks like that');
  const twins = [{ look: v(0), pos: [0.2, 0.5], t: 10 }, { look: v(0), pos: [0.3, 0.5], t: 10 }];
  assert.strictEqual(R.best(twins, v(0), [0.25, 0.5], 11), -1, 'two alike: too unsure');
});

// pose with shoulders at (x, y); look decided by the "colour" the test gives each pose
function pose(x, y) {
  const p = Array.from({ length: 33 }, () => [x, y, 0]);
  const set = (i, px, py) => { p[i] = [px, py, 0.99]; };
  set(11, x - 0.06, y); set(12, x + 0.06, y); set(23, x - 0.05, y + 0.2); set(24, x + 0.05, y + 0.2);
  set(0, x, y - 0.09);
  return p;
}
const look = c => { const x = new Float32Array(4); x[c] = 1; return x; };

test('a person hidden for a few seconds gets their ID back', () => {
  const tr = new M.PersonTracker({ keepSec: 20 });
  const colour = new Map();
  const lookOf = pts => look(colour.get(pts));
  const step = (list, t) => { const ps = list.map(([x, c]) => { const p = pose(x, 0.4); colour.set(p, c); return p; }); return tr.update(ps, t, 1, lookOf); };
  let out;
  for (let t = 0; t < 3; t += 0.1) out = step([[0.2 + t * 0.05, 0], [0.8, 1]], t);
  const ids = out.map(p => p.id).sort();
  for (let t = 3; t < 7; t += 0.1) step([[0.8, 1]], t);         // first person behind a pillar for 4 s
  for (let t = 7; t < 8; t += 0.1) out = step([[0.6, 0], [0.8, 1]], t);
  assert.deepStrictEqual(out.map(p => p.id).sort(), ids);
  assert.strictEqual(out.find(p => p.id === ids[0]).returns, 1);
});

test('someone new in different clothes gets a new ID, and nobody comes back after keepSec', () => {
  const tr = new M.PersonTracker({ keepSec: 5 });
  const colour = new Map();
  const lookOf = pts => look(colour.get(pts));
  const step = (list, t) => { const ps = list.map(([x, c]) => { const p = pose(x, 0.4); colour.set(p, c); return p; }); return tr.update(ps, t, 1, lookOf); };
  for (let t = 0; t < 2; t += 0.1) step([[0.3, 0]], t);
  for (let t = 2; t < 4; t += 0.1) step([], t);
  assert.strictEqual(step([[0.3, 2]], 4)[0].id, 'P2', 'different clothes');
  for (let t = 4.1; t < 12; t += 0.1) step([], t);
  assert.strictEqual(step([[0.3, 0]], 12)[0].id, 'P3', 'gone too long');
});

test('without a look function nothing changes', () => {
  const tr = new M.PersonTracker({ keepSec: 20 });
  for (let t = 0; t < 1; t += 0.1) tr.update([pose(0.3, 0.4)], t);
  for (let t = 1; t < 4; t += 0.1) tr.update([], t);
  assert.strictEqual(tr.update([pose(0.3, 0.4)], 4)[0].id, 'P2');
});
