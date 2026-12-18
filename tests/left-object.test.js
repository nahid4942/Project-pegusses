const test = require('node:test');
const assert = require('node:assert');
const { LeftObjectDetector } = require('../js/left-object-core.js');

const W = 80, H = 45;
// frame: grey floor, optional dark bag at (40..45, 30..35), optional "person" patch at px
function frame(bag, px) {
  const g = new Float32Array(W * H).fill(120);
  const box = (x0, y0, w, h, v) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) g[y * W + x] = v; };
  if (bag) box(40, 30, 5, 5, 40);
  if (px !== undefined) box(px, 10, 6, 25, 200);
  return g;
}
const personBox = px => [px / W, 10 / H, 6 / W, 25 / H];

function run(seconds, at, opts) {
  const d = new LeftObjectDetector(W, H, Object.assign({ alertSec: 5 }, opts)), ev = [];
  for (let i = 0; i <= seconds * 10; i++) {
    const t = i / 10, { bag, px } = at(t);
    ev.push(...d.process(frame(bag, px), t, px === undefined ? [] : [personBox(px)]).map(e => ({ ...e, t })));
  }
  return { d, ev };
}

test('a bag left alone raises one alert after the alert time', () => {
  const { ev } = run(15, t => ({ bag: t >= 2 }));
  assert.deepStrictEqual(ev.map(e => e.type), ['unattended']);
  assert.ok(ev[0].t > 7 && ev[0].t < 10, `alert at ${ev[0].t}`);
});

test('a bag with its owner standing next to it does not alert', () => {
  const { ev } = run(15, t => ({ bag: t >= 2, px: 46 }));
  assert.deepStrictEqual(ev, []);
});

test('owner walks away: alert; bag picked up: removed', () => {
  const { ev } = run(25, t => ({ bag: t >= 2 && t < 18, px: t < 6 ? 46 : undefined }));
  assert.deepStrictEqual(ev.map(e => e.type), ['unattended', 'removed']);
  assert.ok(ev[0].t > 10, `alert only after the owner left: ${ev[0].t}`);
});

test('a person standing still is not a bag', () => {
  const { ev } = run(15, t => ({ px: t >= 2 ? 20 : undefined }));
  assert.deepStrictEqual(ev, []);
});

test('a lighting change does not create bags', () => {
  const d = new LeftObjectDetector(W, H, { alertSec: 2 }), ev = [];
  for (let i = 0; i <= 100; i++) { const t = i / 10, g = frame(false); if (t > 2) g.fill(170); ev.push(...d.process(g, t, [])); }
  assert.deepStrictEqual(ev, []);
});

test('absorb stops the alert for an object marked as fine', () => {
  const d = new LeftObjectDetector(W, H, { alertSec: 3 }), ev = [];
  for (let i = 0; i <= 200; i++) {
    const t = i / 10;
    ev.push(...d.process(frame(t >= 1), t, []));
    if (ev.length === 1 && d.objects.length) d.absorb(d.objects[0].id);
  }
  assert.deepStrictEqual(ev.map(e => e.type), ['unattended']);
  assert.strictEqual(d.objects.length, 0);
});

test('a person who was in the first frame and walked off leaves no ghost bag', () => {
  const d = new LeftObjectDetector(W, H, { alertSec: 3 }), ev = [];
  for (let i = 0; i <= 150; i++) {
    const t = i / 10;
    ev.push(...d.process(frame(false, t < 1 ? 20 : undefined), t, []));
  }
  assert.deepStrictEqual(ev, []);
});
