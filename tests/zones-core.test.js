const test = require('node:test');
const assert = require('node:assert');
const { pointInPolygon, ZoneMonitor } = require('../js/zones-core.js');

const box = [[0.2, 0.2], [0.6, 0.2], [0.6, 0.6], [0.2, 0.6]];

test('pointInPolygon', () => {
  assert.ok(pointInPolygon([0.4, 0.4], box));
  assert.ok(!pointInPolygon([0.7, 0.4], box));
  assert.ok(pointInPolygon([0.3, 0.5], [[0.2, 0.2], [0.6, 0.6], [0.2, 0.6]]));   // triangle
});

test('enter, stay, exit gives counts and dwell time', () => {
  const m = new ZoneMonitor({ confirmSec: 0.4, graceSec: 1 });
  m.setZones([{ name: 'Desk', pts: box }]);
  const evs = [];
  for (let t = 0; t <= 10; t += 0.1) {
    const x = t < 2 ? 0.1 : t < 7 ? 0.4 : 0.9;          // outside, inside 2s..7s, outside
    evs.push(...m.update([{ id: 1, pt: [x, 0.4] }], +t.toFixed(1)));
  }
  assert.deepStrictEqual(evs.map(e => e.type), ['enter', 'exit']);
  const s = m.stats(10)[0];
  assert.strictEqual(s.entries, 1); assert.strictEqual(s.exits, 1); assert.strictEqual(s.now, 0);
  assert.ok(Math.abs(s.avgStay - 5) < 0.15, `avgStay ${s.avgStay}`);
});

test('edge flicker and short dropouts do not count as extra visits', () => {
  const m = new ZoneMonitor({ confirmSec: 0.4, graceSec: 1 });
  m.setZones([{ name: 'Desk', pts: box }]);
  let n = 0;
  for (let t = 0; t <= 5; t += 0.1) {
    const flick = Math.round(t * 10) % 2 ? 0.61 : 0.59;      // jitters across the right edge
    const lost = t > 3 && t < 3.6;                            // tracker misses half a second
    n += m.update(lost ? [] : [{ id: 7, pt: [flick, 0.4] }], +t.toFixed(1)).filter(e => e.type === 'enter').length;
  }
  assert.strictEqual(n, 0);
});

test('crowd limit warns once and clears', () => {
  const m = new ZoneMonitor({ confirmSec: 0, graceSec: 0.5 });
  m.setZones([{ name: 'Queue', pts: box, limit: 2 }]);
  const three = [1, 2, 3].map(id => ({ id, pt: [0.3 + id * 0.05, 0.4] }));
  const types = [];
  for (let t = 0; t < 3; t += 0.1) types.push(...m.update(t < 1.5 ? three : three.slice(0, 1), t).map(e => e.type));
  assert.deepStrictEqual(types.filter(x => x === 'crowd' || x === 'clear'), ['crowd', 'clear']);
  assert.strictEqual(m.stats(3)[0].peak, 3);
});

test('person who disappears inside is counted out after the grace time', () => {
  const m = new ZoneMonitor({ confirmSec: 0, graceSec: 1 });
  m.setZones([{ name: 'A', pts: box }]);
  m.update([{ id: 1, pt: [0.4, 0.4] }], 0);
  m.update([{ id: 1, pt: [0.4, 0.4] }], 2);
  assert.strictEqual(m.update([], 2.5).length, 0);
  const ev = m.update([], 3.5);
  assert.strictEqual(ev[0].type, 'exit'); assert.strictEqual(ev[0].stay, 2);
});

test('forget ends visits and clears a crowd warning', () => {
  const m = new ZoneMonitor({ confirmSec: 0 });
  m.setZones([{ name: 'Q', pts: box, limit: 1 }]);
  m.update([{ id: 1, pt: [0.3, 0.3] }, { id: 2, pt: [0.4, 0.4] }], 0);
  const ev = m.forget(1);
  assert.deepStrictEqual(ev.map(e => e.type).sort(), ['clear', 'exit', 'exit']);
  assert.strictEqual(m.stats(1)[0].crowded, false);
});
