const test = require('node:test');
const assert = require('node:assert');
const { ObjectTracker } = require('../js/object-tracker-core.js');

const det = (label, x, y, w = 50, h = 50) => ({ label, score: 0.9, box: [x, y, w, h] });

test('keeps the same ID while an object moves', () => {
  const t = new ObjectTracker();
  let ids;
  for (let i = 0; i < 10; i++) ids = t.update([det('car', i * 20, 0), det('car', 400, i * 10)], i / 10).map(x => x.id);
  assert.deepStrictEqual(ids.sort(), ['car 1', 'car 2']);
  assert.strictEqual(t.seen.car, 2);
  assert.strictEqual(t.tracks[0].trail.length, 10);
});

test('does not mix classes, numbers each class on its own', () => {
  const t = new ObjectTracker();
  const out = t.update([det('person', 0, 0), det('cup', 5, 5)], 0);
  assert.deepStrictEqual(out.map(x => x.id).sort(), ['cup 1', 'person 1']);
});

test('fast mover without overlap keeps its ID', () => {
  const t = new ObjectTracker();
  t.update([det('dog', 0, 0)], 0);
  assert.strictEqual(t.update([det('dog', 40, 0)], 0.1)[0].id, 'dog 1');   // moved 40 of 50 px: IoU under 0.2
});

test('a missed frame keeps the ID; a long absence gives a new one', () => {
  const t = new ObjectTracker({ keepSec: 1 });
  t.update([det('bag', 0, 0)], 0);
  assert.strictEqual(t.update([], 0.5).length, 0);
  assert.strictEqual(t.update([det('bag', 5, 0)], 0.8)[0].id, 'bag 1');
  t.update([], 1); t.update([], 3);
  assert.strictEqual(t.update([det('bag', 5, 0)], 3.1)[0].id, 'bag 2');
});
