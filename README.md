# peguses

**Computer vision that runs in your browser: count people, count bags on a conveyor line, read hand signs, read emotions, log office movement and track everyday objects for ML datasets. No backend, no build step, no uploads.**

peguses is a set of camera tools written in plain HTML, CSS and JavaScript. Video is processed on your device and is never sent to a server.

**Live demo:** https://nahid4942.github.io/Project-pegusses/

The interface is styled like a measuring instrument: light panels around dark camera views, with magenta viewfinder corners marking each live view. Headings and counters use Big Shoulders Display and body text uses Atkinson Hyperlegible, both self-hosted from `fonts/` (SIL Open Font License), so the page makes no font requests.

## Modules

| Module | Route | Needs a model download? |
|---|---|---|
| People counter | `#people` | No (only for the optional poster-attention feature) |
| Bag counter | `#bags` | No |
| Hand signs | `#signs` | Yes, MediaPipe hand landmarker |
| Emotions | `#emotions` | Yes, MediaPipe face landmarker |
| Movement monitor | `#movement` | Yes, MediaPipe pose landmarker |
| Face recognition | `#faces` | Yes, face-api (SSD MobileNet, landmarks, face descriptors) |
| Object tracker | `#objects` | Yes, MediaPipe object detector (EfficientDet-Lite0) |

### Face recognition
Finds people from your own photo database in a live camera or a video, marks them and pulls up their record.

- **Person database:** name, record ID, notes and one or more photos (or "Add from camera"). Adding the same name again adds photos to that person. Stored in this browser's IndexedDB (or the desktop app's), never uploaded. Back up / Restore moves it as one JSON file.
- **Matching:** each face gets a 128-number descriptor and is compared with every stored photo. Known faces get a green box with name and match %, others are boxed as Unknown. Match strictness sets the distance limit (0.6 loose to 0.4 very strict).
- **Matches:** a person counts as a new sighting after being out of view for the set time (30 s default). Each sighting keeps the face as seen, the full view, the time and the video time. Clicking one opens the record with both photos side by side, all sightings, and **Save report (PDF)**. **Export CSV** lists all matches. An event clip is recorded around each match.
- Only enroll people who agreed or where you have a legal basis. A match is a likeness, not proof.
- Code: `js/face-core.js` (matching and sighting rules, tested) and `js/face-recognition.js` (page). The desktop app bundles face-api and its three models, so it works offline.

### 1. People counter
Counts people walking through a doorway or past a line, from a camera or a video file.

- Background subtraction → blob detection → tracking → door-line crossing → **IN / OUT / IN ROOM** counts.
- **Video analysis:** seek, play speed, loop, and **Analyze whole video**, which steps through every frame as fast as the device allows to give a final count.
- **Floor surface:** mark 4 floor corners and enter the real width and depth to get surface activity %, people in the zone and a top-down floor map.
- **Movement heatmap** on the camera view and on the floor map.
- **Poster attention:** uses the MediaPipe face landmarker to estimate who looks at a poster (head direction, eyes, or both) for a minimum time. Supports several posters, calibration, viewing heatmaps, and CSV export.
- **Multiple cameras:** add extra camera tiles, each with its own door line, surface and heatmap, merged into **one feed and one set of counters**.
  - *Same door, different angles:* a crossing seen by two cameras within 2 seconds counts once.
  - *Different doors:* all crossings are added together.
- **People registry:** each newly detected person gets an ID, a thumbnail, first and last seen times and a frame range, with a per-camera filter and CSV export.
- Event log and CSV export. Settings are saved in `localStorage`.

### 2. Bag counter
Counts bags on a conveyor belt or processing line.

- Counting line with a downstream direction, and an optional belt area.
- **Teach bag:** click a bag to learn its colour (up to 6 colours), so belt patterns and bags that stop don't matter.
- Detection modes: motion, learned colour, or learned colour + motion.
- Splits touching bags using the learned typical bag size; optional counting of bags moving backward.
- Belt-speed setting, batch target with an on-screen banner and a beep, bags per minute, per-minute chart, count log and CSV export.

### 3. Hand signs
Reads hand signs with the MediaPipe hand landmarker (1 or 2 hands).

- **Built-in gestures:** OPEN PALM, FIST, POINT, PEACE, THREE, FOUR, THREE (ASL), L SHAPE, I LOVE YOU, ROCK, CALL ME, PINKY, OK, THUMBS UP, THUMBS DOWN, THUMB.
- **Train your own signs** (for example ASL letters or words) with a k-nearest-neighbours classifier. The rejection threshold for each sign is set from how consistent its recordings are. The dataset is saved in `localStorage` and can be exported and imported as JSON.
- **Sign reader:** hold a sign to type it; space, backspace, copy and text-to-speech buttons.
- Reading modes: your signs first then built-in, built-in only, or trained only.

### 4. Emotions
Scores seven expressions (happy, surprised, sad, angry, fearful, disgusted, neutral) from MediaPipe face-landmarker blendshapes using a rule-based model.

- Up to 4 faces, adjustable sensitivity, optional face mesh.
- Live intensity bars, session totals and a timeline with CSV export.

### 5. Movement monitor
Watches an office space with one camera and a microphone and records what each person is doing, as data for analytics and for training ML models.

- Tracks up to 10 people with the MediaPipe pose landmarker. Each person gets a stable ID (`P1`, `P2`, …) and a **tag above their head** showing ID, posture and activity.
- **Posture:** sitting or standing, from thigh angle. When the legs are hidden (behind a desk) the person counts as sitting.
- **Activity:** walking, working, writing or idle, from body speed, wrist movement and head tilt over the last 1.5 s, smoothed with a 2 s majority vote.
- **Microphone:** room sound level (dBFS), share of energy in the speech band and a simple speech flag. No audio is stored, and sound is not tied to a person.
- **Recording:** one CSV row per person every 0.5–5 s, with an ISO timestamp, session ID, video time, frame, labels, confidence, position, bounding box, motion features, audio features and, optionally, all 33 body landmarks (126 columns). Downloads as `movement_<session>_part<n>.csv`, with optional auto-download every 5, 15 or 60 minutes so long sessions don't fill memory. The page warns before closing with rows not downloaded.
- Works on a live camera or a recorded video file (video files have no audio columns). Per-person time in each activity is shown live.
- **Manual labels:** in the People list, pick the right posture or activity for anyone the rules get wrong. The label holds until you set it back to auto, shows a ✎ on the tag, and is saved in the `posture_manual` and `activity_manual` columns at the end of each row, so older columns keep their positions (blank when not set). The rule labels stay in `posture` and `activity`. A label belongs to a person ID, so it is gone if that person leaves view for more than 1.5 s and comes back with a new ID.

- **Session analysis:** below the camera view. Press **Analyse this session** (it also runs when a video ends), or **Open CSV files** to analyse recordings saved earlier, several parts at once. It shows duration, people seen, peak and average people in view, active time and speech share; an activity timeline per person; people in view by activity over time; a heatmap of where people were; and a table per person with time walking, working, writing, idle, sitting and standing, sit-to-stand changes, longest sitting and idle stretches and distance moved. It flags anyone sitting or idle longer than a limit you set, and downloads the table as a summary CSV. Manual labels count over rule labels.

The rule labels are **weak labels**: correct them with manual labels, or check them, before using them as training targets. Tell people in the space that they are being recorded and get their consent.

### 6. Object tracker
Finds everyday objects in a camera or video and follows each one with its own ID.

- MediaPipe object detector with EfficientDet-Lite0, which knows the 80 COCO kinds (person, car, bus, bicycle, backpack, handbag, suitcase, cell phone, laptop, bottle, dog and more).
- Each object gets an ID per kind (`car 1`, `car 2`, `person 1`) and a **trail** of where it went. IDs are matched frame to frame by box overlap within the same kind, and an object keeps its ID while hidden for a time you set (2 s by default).
- **What to track:** everything, people, vehicles, bags, animals, or your own comma-separated list of kinds; plus a minimum confidence.
- Live counts per kind (in view now and seen in total), a list of objects in view with their time in view, and **Export objects (CSV)**: one row per object with first and last seen time, seconds in view and best confidence.
- Small or far-away objects are often missed, and people crossing close together can swap IDs.

## Windows desktop app

The same tools as a desktop app, for Windows. It needs no browser and no internet: MediaPipe and its four models are bundled, the camera works without a permission prompt each time, and CSV downloads go straight to `Documents\peguses` without a save dialog (File → Open saved CSVs folder). Closing the window with unsaved rows asks first.

**Download:** every push builds the installer on GitHub Actions. Open the latest *Windows desktop app* run under the repository's Actions tab and download `peguses-windows`. It holds a setup `.exe`, which adds a desktop and Start menu shortcut, and a portable `.exe` that runs without installing (no shortcut). The app is not code-signed, so Windows SmartScreen shows a warning the first time: choose *More info → Run anyway*.

**Build it yourself** (Node 18+):

```bash
npm install
npm run models      # downloads the MediaPipe models into desktop/vendor
npm start           # runs the app
npm run dist:win    # builds the installer into dist/ (run on Windows)
```

## Run it locally

The camera API needs a secure context, so serve the folder over `localhost`. Opening `index.html` straight from disk may block the camera.

```bash
git clone https://github.com/nahid4942/Project-pegusses.git
```

```bash
cd Project-pegusses
```

```bash
python -m http.server 8000
```

Then open http://localhost:8000. Any static server works (`npx serve`, VS Code Live Server, …).

To publish, host the folder on GitHub Pages or any HTTPS static host. No build step is needed.

**Internet access:** face recognition loads face-api 1.7.15 and its models from jsDelivr. The hand-signs, emotions, movement-monitor, object-tracker and poster-attention features load MediaPipe Tasks Vision 1.2.3 from jsDelivr and the model files from Google Cloud Storage the first time they start. The people counter and the bag counter work offline.

**Browser:** a recent Chrome, Edge, Firefox or Safari with `getUserMedia` and Canvas 2D. A webcam, or a recorded video file, is required.

## Project structure

```
Project-pegusses/
├── index.html              # markup for every page (home + 5 tools)
├── fonts/                  # self-hosted woff2 fonts and their OFL licences
├── css/
│   └── styles.css          # instrument theme, layout and responsive rules
└── js/
    ├── people-counter.js   # Detector, Tracker, LineCounter, Surface + people page, heatmap, poster attention
    ├── signs-core.js       # hand-sign logic: rules, features, k-NN, sign reader (no DOM)
    ├── hand-signs.js       # hand-sign page: camera, MediaPipe, training, typing
    ├── emotions.js         # emotions page: camera, MediaPipe, scoring
    ├── router.js           # hash router and the CSV / copy sheet
    ├── hero.js             # home page animation (door-line counting demo)
    ├── dashboard.js        # dashboard clock and live info strip
    ├── multi-camera.js     # extra cameras and the merged feed
    ├── people-registry.js  # new-person IDs, thumbnails, time frames
    ├── bag-counter.js      # conveyor / processing-line bag counter
    ├── face-core.js        # face matching and sighting rules (no DOM)
    ├── face-recognition.js # face recognition page: person database, camera/video, matches, records
    ├── movement-core.js    # movement monitor logic: person IDs, pose features, activity rules, CSV (no DOM)
    └── movement-monitor.js # movement monitor page: camera, mic, pose model, tags, recording
tests/
└── movement-core.test.js   # Node tests for movement-core.js
```

### How the code fits together

- The CSS and script links in `index.html` end in `?v=3`. Raise that number when you publish changes, so browsers load the new files instead of cached ones.
- The scripts are classic `<script>` tags, loaded in the order shown in `index.html`. Later files use the global classes from `people-counter.js` (`Detector`, `Tracker`, `LineCounter`, `Surface`).
- `router.js` shows one `<section id="view-…">` per hash and fires a `peguses:leave` event when you leave a page, so modules can stop their cameras.
- Modules share small globals: `window.PegusesShare` (the copy/CSV sheet) and `window.PegusesMerge` (the merged multi-camera counters).
- `people-counter.js`, `signs-core.js` and `movement-core.js` also export their logic for Node, so it can be tested without a browser. Run the tests (Node 18+, no install needed) with:

  ```bash
  node --test tests/*.test.js
  ```

## How the counters work

**People:** each frame is downscaled and blurred, compared with a slowly updating background model, cleaned up and split into connected blobs. A perspective-aware size filter removes noise, a tracker follows each blob, and crossing the door line in either direction adds to IN or OUT.

**Bags:** the same detector and tracker are reused, with the bag's centre as the tracked point. In colour mode a pixel counts as a bag pixel if its luma and chroma are close to a taught colour. A bag is counted once, when its track crosses the counting line in the belt direction.

**Hand signs:** 21 hand landmarks are turned into a feature vector that ignores position, size and handedness. Built-in gestures come from which fingers are extended; trained signs come from k-NN over your recorded samples.

## Privacy

- All processing happens in the browser; no video, image or count is sent anywhere.
- Saved settings and trained signs stay in your browser's `localStorage`.
- The only network requests are for the MediaPipe library and model files.

## Limitations

- These are classical computer-vision methods, not trained deep-learning detectors for people or bags.
- The people counter works best with a fixed camera and a steady background; crowds and heavy overlap reduce accuracy.
- Colour-based bag detection can't separate bags from objects of the same colour; use the belt area or colour + motion.
- Strong lighting changes shift colours and the background; re-teach or adjust the sensitivity.
- Emotion scores come from facial muscle movements, not inner feelings.
- Movement-monitor activities come from simple pose rules; working vs writing in particular is a guess from hand and head movement.
- Accuracy depends on camera angle and setup. Test with a recorded clip before relying on the numbers.

## Roadmap ideas

- Poster attention for every camera
- Cross-camera person re-identification
- Optional on-device ML detector for people and bags
- Save and load camera setups (door line, surface, belt area)
- Tie speech to a person (mouth movement)
- Tests for the people-counter and hand-sign logic

## Tech

HTML5, CSS, vanilla JavaScript, Canvas 2D, `getUserMedia`, Web Speech API, [MediaPipe Tasks Vision](https://developers.google.com/mediapipe) 1.2.3.

## Author

Built by **Nahid**, CSE student at BRAC University · [github.com/nahid4942](https://github.com/nahid4942)
