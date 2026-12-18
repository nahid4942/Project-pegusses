const test = require('node:test'), assert = require('node:assert');
const { distance, match, similarity, Sightings } = require('../js/face-core.js');

const vec = (x) => Array.from({ length: 128 }, (_, i) => (i === 0 ? x : 0));

test('distance is euclidean', () => {
  assert.strictEqual(distance(vec(0), vec(0.3)), 0.3);
});

test('match picks the closest person under the threshold', () => {
  const people = [{ id: 1, descriptors: [vec(0.5)] }, { id: 2, descriptors: [vec(0.9), vec(0.15)] }];
  assert.strictEqual(match(vec(0.1), people, 0.5).person.id, 2);
  assert.strictEqual(match(vec(0.45), people, 0.5).person.id, 1);
  assert.strictEqual(match(vec(-0.6), people, 0.5), null);
  assert.strictEqual(match(vec(0), [], 0.5), null);
});

test('similarity maps distance to a percent', () => {
  assert.strictEqual(similarity(0), 100);
  assert.strictEqual(similarity(0.4), 60);
  assert.strictEqual(similarity(1.3), 0);
});

test('a person seen again within the gap is the same sighting', () => {
  const s = new Sightings(30);
  assert.ok(s.seen('a', 0));
  assert.ok(!s.seen('a', 10));
  assert.ok(!s.seen('a', 35));      // gap counts from the last time seen
  assert.ok(s.seen('a', 70));
  assert.ok(s.seen('b', 70));
  assert.ok(s.seen('a', 5));        // video went back
});
