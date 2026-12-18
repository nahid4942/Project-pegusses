const test = require('node:test');
const assert = require('node:assert');
const { mouthFeatures, SpeechSegmenter, matchPhrase } = require('../js/lip-core.js');

// Fake mouth feature frames: [open, width, ...8 blendshape slots] following a shape over time.
const frame = (open, width = 0.8, pucker = 0) => [open, width, open, 0, pucker, 0, 0, 0, 0, 0];
const say = (fn, sec, fps = 30) => Array.from({ length: Math.round(sec * fps) }, (_, i) => fn(i / fps));
const hello = t => frame(0.3 + 0.25 * Math.sin(t * 9), 0.8);                 // fast open/close
const yes = t => frame(0.3 + 0.2 * Math.sin(t * 4), 0.95 - 0.15 * Math.sin(t * 4));  // slow, wide
const no = t => frame(0.25 + 0.15 * Math.abs(Math.sin(t * 6)), 0.6, 0.6);     // rounded

test('mouthFeatures reads opening relative to mouth width', () => {
  const pts = Array.from({ length: 468 }, () => [0.5, 0.5]);
  pts[61] = [0.4, 0.6]; pts[291] = [0.6, 0.6]; pts[13] = [0.5, 0.58]; pts[14] = [0.5, 0.63];
  pts[234] = [0.3, 0.5]; pts[454] = [0.7, 0.5];
  const f = mouthFeatures(pts, { jawOpen: 0.4 });
  assert.ok(Math.abs(f[0] - 0.5) < 1e-9);  // 0.05 / 0.2 * 2
  assert.ok(Math.abs(f[1] - 1) < 1e-9);    // 0.2 / 0.4 * 2
  assert.strictEqual(f[2], 0.4);
  assert.strictEqual(f.length, 10);
});

test('segmenter finds each utterance with its start and end time', () => {
  const s = new SpeechSegmenter(), out = [];
  const plan = [['quiet', 1], ['talk', 1.5], ['quiet', 1.5], ['talk', 0.8], ['quiet', 1.5]];
  let t = 0;
  plan.forEach(([kind, sec]) => say(x => kind === 'quiet' ? frame(0.05) : hello(x), sec).forEach(f => {
    const u = s.push(t, f); if (u) out.push(u); t += 1 / 30;
  }));
  assert.strictEqual(out.length, 2);
  assert.ok(Math.abs(out[0].start - 1) < 0.5, 'first start ' + out[0].start);
  assert.ok(Math.abs(out[0].end - 2.5) < 0.5, 'first end ' + out[0].end);
  assert.ok(Math.abs(out[1].start - 4) < 0.5, 'second start ' + out[1].start);
  assert.ok(out[1].frames.length > 10);
});

test('a short twitch is not an utterance', () => {
  const s = new SpeechSegmenter(); let t = 0, got = 0;
  [...say(() => frame(0.05), 1), frame(0.3), ...say(() => frame(0.05), 2)].forEach(f => { if (s.push(t, f)) got++; t += 1 / 30; });
  assert.strictEqual(got, 0);
});

test('matchPhrase picks the taught phrase, even said a bit faster, and rejects strangers', () => {
  const phrases = [
    { text: 'hello', samples: [say(hello, 1), say(hello, 1.1)] },
    { text: 'yes', samples: [say(yes, 1.2)] },
    { text: 'no', samples: [say(no, 0.9)] },
  ];
  assert.strictEqual(matchPhrase(say(t => hello(t * 1.15), 0.9), phrases).text, 'hello');
  assert.strictEqual(matchPhrase(say(t => yes(t * 0.9), 1.3), phrases).text, 'yes');
  const r = matchPhrase(say(no, 1), phrases);
  assert.strictEqual(r.text, 'no'); assert.ok(r.confidence > 0.3);
  const odd = matchPhrase(say(t => frame(0.3 + 0.6 * Math.sin(t * 20), 0.3, 1), 1), phrases);
  assert.strictEqual(odd.text, null);
  assert.strictEqual(matchPhrase(say(hello, 1), []).text, null);
});

const { similarity, cropMouth, smoothKeypoints, modelInput, ctcGreedy, MOUTH_REF } = require('../js/lip-core.js');

test('similarity recovers a scale, rotation and shift', () => {
  const ang = 0.3, sc = 1.7, M = p => [sc * (Math.cos(ang) * p[0] - Math.sin(ang) * p[1]) + 10, sc * (Math.sin(ang) * p[0] + Math.cos(ang) * p[1]) - 4];
  const src = [[1, 2], [5, 2], [3, 6], [3, 9]], [a, b, tx, ty] = similarity(src, src.map(M));
  assert.ok(Math.abs(a - sc * Math.cos(ang)) < 1e-9 && Math.abs(b - sc * Math.sin(ang)) < 1e-9);
  assert.ok(Math.abs(tx - 10) < 1e-9 && Math.abs(ty + 4) < 1e-9);
});

test('cropMouth centres the mouth: a face already at the mean-face position crops pixels around its mouth', () => {
  const w = 256, h = 256, gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) gray[y * w + x] = x;   // brightness = x
  const crop = cropMouth(gray, w, h, MOUTH_REF);
  const x0 = Math.round(MOUTH_REF[3][0] - 48) + 4;
  assert.strictEqual(crop[0], x0); assert.strictEqual(crop[87], x0 + 87);
  // Same face at half size and shifted: still the same crop (brightness scaled to match).
  const g2 = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g2[y * w + x] = Math.min(255, Math.round((x - 20) * 2));
  const kp2 = MOUTH_REF.map(p => [p[0] / 2 + 20, p[1] / 2 + 30]);
  const c2 = cropMouth(g2, w, h, kp2);
  assert.ok(Math.abs(c2[44 * 88 + 44] - crop[44 * 88 + 44]) <= 2);
});

test('smoothKeypoints averages the window but keeps the centre position', () => {
  const win = [[[0, 0], [2, 0]], [[1, 1], [3, 1]], [[5, 0], [7, 0]]];
  const s = smoothKeypoints(win, 1);
  assert.deepStrictEqual(s.map(p => p.map(v => +v.toFixed(6))), [[1, 1], [3, 1]]);
});

test('modelInput resamples to 25 fps and normalizes', () => {
  const crops = Array.from({ length: 30 }, (_, i) => ({ t: i / 30, crop: new Uint8Array(7744).fill(i) }));
  const { data, frames } = modelInput(crops, 0, 1);
  assert.strictEqual(frames, 26);
  assert.ok(Math.abs(data[0] - (0 / 255 - 0.421) / 0.165) < 1e-6);
  assert.ok(Math.abs(data[25 * 7744] - (29 / 255 - 0.421) / 0.165) < 1e-6);
});

test('ctcGreedy merges repeats and drops blanks', () => {
  const tokens = ['<blank>', '\u2581HEL', 'LO', '\u2581THERE', '<eos>'], V = 5;
  const seq = [1, 1, 0, 2, 2, 0, 3, 4, 0];
  const lp = new Float32Array(seq.length * V).fill(-10);
  seq.forEach((s, t) => lp[t * V + s] = -0.01);
  const r = ctcGreedy(lp, seq.length, V, tokens);
  assert.strictEqual(r.text, 'HELLO THERE'); assert.ok(r.confidence > 0.98);
});
