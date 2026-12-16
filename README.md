# peguses

**Computer vision in the browser — count people, count bags on a conveyor line, read hand signs and read emotions. No backend, no uploads.**

peguses is a small toolkit of camera-based tools that run entirely in your browser with plain HTML, CSS and JavaScript. Video is processed on your device and is never sent to a server.

**Live demo:** https://nahid4942.github.io/Project-pegusses/

The interface is a dark "control-room" dashboard: an event feed on the left, the live view in the centre, and the controls and maps around it.

## Modules

### 1. People counter (`#people`)
Counts people walking through a doorway or past a line using a camera or a video file.

- Background subtraction → blob detection → tracking → door-line crossing → **IN / OUT / IN ROOM** counts
- **Floor surface**: mark 4 floor corners, enter the real width and depth, and get surface activity %, people in zone and a top-down floor map
- **Movement heatmap** over the camera view and on the floor map
- **Poster attention**: estimate who looks at a poster using the MediaPipe face landmarker; export poster views and heatmaps as CSV
- **Multiple cameras**: add extra camera tiles, each with its own door line, surface and heatmap, merged into **one feed and one set of counters**
  - *Same door, different angles*: a crossing seen by two cameras within a short window counts once
  - *Different doors*: all crossings are added together
- **People registry**: every newly detected person gets an ID, a thumbnail, first / last seen time and a frame range, with a per-camera filter and CSV export
- Event log and CSV export

### 2. Bag counter (`#bags`)
Counts bags on a conveyor belt or processing line.

- Counting line with a downstream direction arrow, optional belt area
- **Teach bag**: click a bag to teach its colour, so belt patterns and bags that stop don't matter (up to 6 colours)
- Detection modes: motion, learned colour, or learned colour + motion
- Splits touching bags using a learned typical bag size
- Batch target with an on-screen banner and beep, bags per minute, per-minute chart, count log, CSV export

### 3. Hand signs (`#signs`)
Reads hand signs with the MediaPipe hand landmarker.

- Built-in gestures (open palm, fist, point, peace, rock, call me, …)
- Train your own signs in the browser with a k-NN classifier (dataset saved in `localStorage`)
- Sign reader that types a letter after you hold a sign
- Dataset format matches the Python version of peguses, so datasets can move between the two

### 4. Emotions (`#emotions`)
Scores seven emotions (happy, surprised, sad, angry, fearful, disgusted, neutral) from MediaPipe face-landmarker blendshapes using a rule-based model, with an adjustable sensitivity.

## Run it

The camera API needs a secure context, so open the project through `localhost` (opening `index.html` directly from the file system may block the camera).

```bash
git clone <your-repo-url>
cd peguses
python -m http.server 8000
# open http://localhost:8000
```

Any static server works (`npx serve`, VS Code Live Server, …). To publish, host the folder on GitHub Pages or any HTTPS static host.

The hand-signs, emotions and poster-attention features download the MediaPipe Tasks Vision library from jsDelivr and the model files from Google Cloud Storage, so they need an internet connection the first time. The people counter and the bag counter do not need any model.

## Project structure

```
peguses/
├── index.html              # markup for all pages
├── css/
│   └── styles.css          # dark dashboard theme and layout
└── js/
    ├── people-counter.js   # detector, tracker, line counter, surface, heatmap, poster attention
    ├── signs-core.js       # hand-sign logic (no DOM, testable in Node)
    ├── hand-signs.js       # hand-sign page: camera, MediaPipe, training, typing
    ├── emotions.js         # emotions page: camera, MediaPipe, scoring
    ├── router.js           # hash router and CSV / copy sheet
    ├── dashboard.js        # dashboard layout wiring and live info strip
    ├── multi-camera.js     # extra cameras and merged feed
    ├── people-registry.js  # new-person IDs, thumbnails, time frames
    └── bag-counter.js      # conveyor / processing-line bag counter
```

Scripts are plain classic scripts loaded in the order shown in `index.html`; later files use classes and functions defined by `people-counter.js`.

## How the counters work

**People:** each frame is downscaled and blurred, compared with a slowly updating background model, cleaned up, and split into connected blobs. A perspective-aware size filter removes noise, a tracker follows each blob, and a crossing of the door line in either direction adds to IN or OUT.

**Bags:** the same detector and tracker are reused, with the bag's centre as the tracked point. In colour mode a pixel is a bag pixel if its luma and chroma are close to a taught bag colour. A bag is counted once when its track crosses the counting line in the belt direction.

## Limitations

- These are classical computer-vision methods, not trained deep-learning detectors for people or bags.
- The people counter works best with a fixed camera and a steady background; crowds and heavy overlap reduce accuracy.
- Colour-based bag detection can't separate bags from objects of the same colour; use the belt area or colour + motion.
- Strong lighting changes can shift colours and background; re-teach or adjust sensitivity.
- Accuracy depends on camera angle and setup. Test with a recorded clip before relying on the numbers.

## Roadmap ideas

- Poster attention for every camera
- Cross-camera person re-identification
- Optional on-device ML detector for people and bags
- Save and load camera setups (door line, surface, belt area)

## Tech

HTML5, CSS, vanilla JavaScript, Canvas 2D, `getUserMedia`, [MediaPipe Tasks Vision](https://developers.google.com/mediapipe) 1.2.3.

## Author

Built by **Nahid** — CSE student at BRAC University · [github.com/nahid4942](https://github.com/nahid4942)
