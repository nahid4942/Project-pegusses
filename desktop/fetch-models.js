// Downloads the MediaPipe models into desktop/vendor/models so the desktop app works offline.
// Run before packaging: npm run models
const fs = require('fs'), path = require('path');
const BASE = 'https://storage.googleapis.com/mediapipe-models/';
const MODELS = [
  'pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
  'hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
  'face_landmarker/face_landmarker/float16/1/face_landmarker.task',
  'object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite',
];
(async () => {
  for (const m of MODELS) {
    const out = path.join(__dirname, 'vendor', 'models', m);
    if (fs.existsSync(out)) { console.log('have', m); continue; }
    const r = await fetch(BASE + m);
    if (!r.ok) throw new Error(`${m}: HTTP ${r.status}`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(await r.arrayBuffer()));
    console.log('got', m);
  }
})().catch(e => { console.error(e.message); process.exit(1); });
