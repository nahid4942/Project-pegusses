const test = require('node:test');
const assert = require('node:assert');
const { ClipCore } = require('../js/clip-recorder.js');

function setup(opts = {}) {
  const recs = [], clips = [];
  const core = new ClipCore({ pre: 5, post: 5, ...opts,
    make: () => { const r = { started: false, stopped: false, start() { this.started = true; }, stop(done) { this.stopped = true; if (done) done('blob' + recs.indexOf(this)); } }; recs.push(r); return r; },
    onClip: (blob, info) => clips.push({ blob, info }) });
  const run = (a, b) => { for (let t = a; t <= b + 1e-9; t += 0.5) core.tick(t); };
  return { core, recs, clips, run };
}

test('keeps at most a few rolling recorders and drops old ones unsaved', () => {
  const { core, recs, clips, run } = setup();
  run(0, 60);
  assert.ok(core.segs.length <= 3, `running ${core.segs.length}`);
  assert.ok(recs.filter(r => r.stopped).length >= recs.length - 3);
  assert.strictEqual(clips.length, 0);
});

test('an alert saves a clip with lead-in and stops post seconds later', () => {
  const { core, clips, run } = setup();
  run(0, 30);
  core.trigger(30, 'Fall P1');
  run(30.5, 34.5);
  assert.strictEqual(clips.length, 0);
  run(35, 36);
  assert.strictEqual(clips.length, 1);
  const i = clips[0].info;
  assert.deepStrictEqual(i.labels, ['Fall P1']);
  assert.ok(i.lead >= 5 && i.lead <= 10.5, `lead ${i.lead}`);
  assert.ok(i.duration >= i.lead + 5);
});

test('alerts close together share one clip, capped at maxLen', () => {
  const { core, clips, run } = setup({ maxLen: 20 });
  run(0, 20);
  core.trigger(20, 'A'); run(20.5, 23);
  core.trigger(23, 'B'); run(23.5, 26);
  core.trigger(26, 'B'); run(26.5, 50);
  assert.strictEqual(clips.length, 1);
  assert.deepStrictEqual(clips[0].info.labels, ['A', 'B']);
  assert.ok(clips[0].info.duration <= 20.5, `duration ${clips[0].info.duration}`);
});

test('a later alert after the clip ended gets its own clip; stop saves claimed ones', () => {
  const { core, clips, run } = setup();
  run(0, 20); core.trigger(20, 'A'); run(20.5, 40);
  core.trigger(40, 'B'); run(40.5, 42);
  core.stop(42);
  assert.deepStrictEqual(clips.map(c => c.info.labels[0]), ['A', 'B']);
  assert.strictEqual(core.segs.length, 0);
});
