# peguses (web app)

Computer vision tools that run in your browser. Video is processed on your device and never uploaded.

| Page | What it does |
|---|---|
| `index.html` | Hub: pick a module |
| `people.html` | People counter: door line, floor surface (4 points), heatmap, top-down floor map |
| `signs.html` | Hand signs: built-in gestures, train your own signs, type by holding a sign, speak the text |

## Run it

Serve the folder (browsers only allow camera access on `localhost` or https):

```bash
cd peguses_web
python -m http.server 8000
```

Open http://localhost:8000. The hand signs page needs an internet connection the first time, because
your browser downloads MediaPipe (pinned to 1.2.3 from jsDelivr) and the hand model (about 8 MB, from Google).

## Hand signs

1. **Start camera.** The hand model loads (a few seconds the first time).
2. Hold a sign. Built-in gestures work immediately: OPEN PALM, FIST, POINT, PEACE, THREE, FOUR, THREE (ASL),
   L SHAPE, I LOVE YOU, ROCK, CALL ME, PINKY, OK, THUMBS UP, THUMBS DOWN.
3. Hold a sign for 1 second (adjustable) to type it. To type the same sign twice, lower your hand or change sign.
4. **Train your own:** type a name (a letter such as A, or a word such as HELLO), press Record, hold the sign
   through the countdown and move your hand slightly while 80 samples are captured. Record each sign from a
   few angles and distances. Signs are saved in your browser (localStorage).
5. **Export / Import** moves your signs between browsers, and the file format is the same as the Python module's
   `signs_dataset.json`, so datasets work in both.

Modes: **Auto** tries your signs first and falls back to the built-in gestures. Your signs show `d=` (distance to
the closest recording). Each sign gets its own rejection threshold calibrated from how consistent your
recordings were, so record varied samples rather than loosening anything.

### Limits
- Reads static hand shapes only; motion signs (ASL J and Z, waving) aren't supported.
- Look-alike signs (ASL M, N, S, T) will be confused unless recorded carefully.
- Hand rotation is not removed, because many signs differ only by orientation: keep a similar orientation.
- Good lighting and a plain background help the tracker most.
- Thumbs up/down and OK assume an upright hand.

## Files

```
index.html  people.html  signs.html     pages
peguses.css  signs.css                  shared styles, hand-signs styles
people.js                               people counter (detector, tracker, surface, UI)
signs-core.js                           hand sign classifier, trainer, typing logic (no DOM, testable)
signs.js                                hand signs page: camera, MediaPipe, training, UI
tests/                                  see below
```

## Adding a module

Add `mymodule.html` (+ `.js`, `.css`), copy the `<header>` block from `signs.html` and add a link in the
`<nav>` of each page, and add a card in `index.html`.

## Tests

```bash
node --test "tests/*.test.js"            # classifier, trainer, typing logic (no dependencies)
npm i jsdom && node tests/signs-ui.smoke.js   # drives signs.html in a simulated browser (about 10 s)
```
The tests use synthetic hand skeletons and a scripted fake tracker, so they need no camera or model.
