# Reference

Everything the brush can do. The short version is in the [README](../README.md).

## API

### `attach(element, options)` returns a pad

The element can be any block element with a size; the pad fills it with three canvases and follows its size.

| Option | Default | Meaning |
|---|---|---|
| `color` | `'#000000'` | CSS colour of new strokes |
| `size` | `5.4` | Pen size in CSS px (width with pressure sensitivity off). `SIZES` = `[3.6, 5.4, 8]` |
| `stabilization` | `0.22` | 0..1. Smoothing of the pen position: more is smoother and trails further behind the pen |
| `pressureSensitivity` | `1` | 0..1. 0 gives an even round pen with mild speed thinning |
| `pressureResponse` | `0.35` | 0..1. How much a pressure-sensing stylus changes the width. 0 ignores its pressure |
| `fingerDraws` | `'auto'` | `'auto'`: a finger draws until a pen has been used on the pad. `true`: a finger always draws. `false`: never |
| `background` | `null` | CSS colour behind the ink, also used by `toSVG()` and `toPNG()`. `null` leaves the element's own background |
| `lowLatency` | `false` | `true` asks for low-latency (`desynchronized`) canvases outside Android. Can flicker black in Chromium on some GPUs |

| Method / property | Description |
|---|---|
| `setColor(color)` | Colour for the next strokes |
| `setSize(size)` | Size for the next strokes |
| `undo()` / `redo()` | Undo or redo the last stroke or clear. Return `false` when there is nothing to do |
| `canUndo` / `canRedo` | Booleans |
| `clear()` | Remove all strokes (undoable) |
| `getStrokes()` | A copy of all strokes, as plain JSON (see below) |
| `load(strokes)` | Replace all strokes; resets undo history |
| `toSVG(opts?)` | SVG document as a string. `opts.background` overrides the background |
| `toPNG(opts?)` | PNG data URL. `{ blob: true }` returns a `Promise<Blob>` instead. `opts.scale` (default: device pixel ratio), `opts.background` |
| `on(type, fn)` / `off(type, fn)` | Listen to events; `on` returns a function that removes the listener |
| `resize()` | Re-measure the element (normally automatic through `ResizeObserver`) |
| `destroy()` | Remove the canvases and every listener, and restore the element's inline styles |
| `stylus` | What is writing: `'pen-pressure'` (pressure values change), `'pen-constant'` (a constant value or none), `'pen'` (not yet told apart), `'mouse'`, `'touch'` or `'unknown'` |
| `color`, `size`, `penSeen`, `element`, `version` | Read-only state |

| Event | Payload |
|---|---|
| `stroke` | The finished stroke `{ color, size, points }` |
| `stylus` | `{ kind }` when the kind of input changes (see `stylus` above) |
| `change` | `{ reason, count }` with reason `'stroke'`, `'undo'`, `'redo'`, `'clear'` or `'load'` |

### Engine (`src/brush.js`, also in every dist file)

| Function | Description |
|---|---|
| `begin(settings, scale)` | Start a stroke. `settings`: `{ size, pressureSensitivity, stabilization }`. `scale`: screen px per unit (1 when units are CSS px; it sets the speed and spacing the pen sees) |
| `b.add(x, y, pressure, timeMs)` | Add one sample |
| `b.stable` | Points that never change once emitted; draw them incrementally |
| `b.tail()` | The rest of the stroke, from the last stable point to the pen, exactly as `finish()` would give it now |
| `b.finish()` | The final points |
| `build(samples, settings, scale)` | `begin` + `add` for each `{x, y, p, t}` + `finish` |
| `path(points, out?)` | `Path2D` outline (or adds to `out`, anything with `moveTo`/`arc`/`closePath`). Fill with `'nonzero'` |
| `pathRange(points, i0, i1, out)` | Outline of points `i0..i1` only, for incremental drawing |
| `toSVGPath(points, digits = 2)` | SVG path data for the same outline |
| `compact(points, tol = 0.02)` | Remove points the outline does not need |
| `params` | The fitted parameter tables |

## How the pen behaves

Each stroke is a dense centre line with a width at every point, drawn as the filled union of round capsules between neighbouring points, so it has round ends and no seams.

- **Pressure.** Width follows reported pressure through a fitted curve. With the default `pressureSensitivity: 1` and pressure 0.24 the body of a slow stroke is about 0.77 x `size`.
- **Speed thinning.** Width falls with pen speed above about 450 px/s, towards a floor of about a third of `size`; very slow strokes are slightly wider.
- **Start ramp.** Width grows from about a quarter to full over the first 240 ms after pen-down, independent of speed. A pen that rests before moving has used up the ramp.
- **End taper.** The last part of the stroke narrows to the tip. The taper length grows with the speed at lift-off (up to 70 px), so a quick flick ends in a fine point and a slow stop ends nearly blunt.
- **Stabilization.** The position goes through a three-stage low-pass filter whose time constant is 20 to 80 ms depending on `stabilization` (38 ms at the default 0.22). The tail always reaches the actual pen position, so the ink does not lag behind at the end.
- **Taps.** A tap without movement leaves a round dot.
- **Live equals final.** While writing, the pad draws the stable part once and redraws only the provisional tail each frame, using the same computation as the final stroke. Lifting the pen does not change what is on screen.

### Styluses that report no pressure

Many inexpensive styluses, and some browsers, report a constant pressure (on iPad Safari a common value is 0.24) or none at all. Pens driven mainly by pressure then draw a line of even width. Here the character of the line comes from time and speed (start ramp, speed thinning, end taper) and the pressure curve is calibrated so that the constant value 0.24 gives a normal writing width. Mouse, finger, and pens that report pressure 0 are given the same 0.24, so every input writes alike.

### Styluses that sense pressure

The browser does not name the stylus, so the pad recognises one by its values: when a pen's pressure spans more than 0.05 it is a pressure-sensing stylus (`pad.stylus === 'pen-pressure'`); after 40 samples without variation it is a constant one. Raw pressure on top of the time and speed shaping makes the line swing too far, so the pad reads pressure relative to that stylus's own average, scales it by `pressureResponse` (lighter-than-average pressure counts 0.6 times as much, since stroke ends are already tapered) and keeps the result between 0.1 and 0.5. Different styluses report different ranges; reading against the average evens them out.

## Browser notes

- **iPad Safari.** The pad sets `touch-action: none` and cancels `touchmove`, which stops Scribble and system gestures from taking a stylus stroke and cancelling it mid-word. A cancelled pen stroke is kept, a cancelled finger stroke is dropped. The pad may receive only about 60 samples per second there; the engine measures speed over a 50 ms window, so it works at that rate. With `fingerDraws: 'auto'`, the palm can draw until the first pen contact; set `fingerDraws: false` in apps that know a stylus is used.
- **Android Chrome and Firefox.** Coalesced events and `pointerrawupdate` are used when available.
- **Low-latency canvases.** Off by default. Chromium can show `desynchronized` canvases black: always on Android, and as a flicker while drawing on some desktop GPUs. `lowLatency: true` turns them on outside Android; Safari ignores the hint.
- **Desktop.** Mouse and pen tablets work through the same Pointer Events path; only the primary mouse button draws.
- **Palm rejection.** Once a pen has been seen, a finger does not draw (with `'auto'`). Independently of that option, a contact larger than 120 px, or a touch that starts while the pen is down or within 700 ms of pen activity, never draws, and a second finger cancels a finger stroke.
- **Canvas size.** Canvases use the device pixel ratio (at most 3) and stay under about 14 million pixels each, below the iOS limit.

Used for handwriting on an iPad in the browser with a stylus that has no pressure sensing, and tested in desktop Chromium with simulated pen, mouse and touch input. Android has not been tested by this project with automated checks.

## Stroke data

`getStrokes()`, `load()` and the `stroke` event use plain JSON:

```json
{ "color": "#0b0b0c", "size": 5.4, "points": [120.5, 80.25, 1.07, 121.4, 80.9, 1.18] }
```

`points` is flat: `x, y, w` for each point, in CSS px relative to the top-left of the pad element; `w` is the full width at that point. Values are rounded to 2 decimals and points the outline does not need are removed (`compact`). `size` is the pen size the stroke was written with; the outline needs only `points`. To draw a stroke elsewhere: `ctx.fillStyle = s.color; ctx.fill(path(s.points))`, or `<path fill="..." d="${toSVGPath(s.points)}"/>`.

## Development

```
node build.js          # writes dist/penfeel.js (IIFE), dist/penfeel.mjs (ES module), dist/penfeel.min.js
node build.js --check  # fails if dist/ is out of date
node test/run.js       # engine, SVG and dist tests
```

No dependencies and no build tools are needed. `dist/penfeel.min.js` only has comments and whitespace removed.

## Licence

MIT, see [LICENSE](../LICENSE).
