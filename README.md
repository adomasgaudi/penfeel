# A fast brush

A handwriting brush for the browser. A bit faster, a bit like a fountain pen, and it fixes the flat line you get from a stylus with no pressure sensing.

Try it: https://adomasgaudi.github.io/penfeel/

- **Works in the browser on iPad, Android phones and desktop.** iPad with a pencil, Android phone with a Samsung stylus, desktop with a mouse.
- **Works with or without pressure sensing.** Without it, the width of the line comes from time and speed. With it, the brush recognises the stylus and uses its pressure lightly.
- **One JavaScript file, no dependencies.** MIT licence. The code and the file names still use the working name `penfeel`.

## Ask your coding agent to add it

Paste this into Claude Code, Cursor or another coding agent:

```
Add handwriting to my app with the brush at https://github.com/adomasgaudi/penfeel. Read its README first.
```

## For agents: how to add it

1. Copy `dist/penfeel.min.js` into the project (or `dist/penfeel.mjs` for an ES module). There is nothing to install.
2. Give an element a size and attach the pad to it:

```html
<div id="pad" style="height: 400px"></div>
<script src="penfeel.min.js"></script>
<script>
  const pad = Penfeel.attach(document.getElementById('pad'), { color: '#000', size: 5.4 });
</script>
```

```js
import { attach } from './penfeel.mjs';
const pad = attach(document.querySelector('#pad'));
```

3. Use the pad:

| Call | What it does |
|---|---|
| `pad.setColor(c)`, `pad.setSize(n)` | Colour and size of the next strokes. Sizes that suit writing: 3.6, 5.4, 8 |
| `pad.undo()`, `pad.redo()`, `pad.clear()` | Edit history |
| `pad.getStrokes()`, `pad.load(strokes)` | Save and restore, as plain JSON |
| `pad.toSVG()`, `pad.toPNG()` | Export |
| `pad.on('stroke', fn)`, `pad.on('change', fn)` | Hear about new ink |
| `pad.stylus`, `pad.on('stylus', fn)` | What is writing: `'pen-pressure'`, `'pen-constant'`, `'pen'`, `'mouse'`, `'touch'` or `'unknown'` |
| `pad.destroy()` | Remove the pad |

Leave the defaults (`stabilization: 0.22`, `pressureSensitivity: 1`, `pressureResponse: 0.35`) unless asked: they are what makes it write the way it does. `pressureResponse` (0 to 1) is how much a pressure-sensing stylus changes the width.

To draw strokes on your own canvas instead of using the pad, use the engine: `Penfeel.begin(settings, scale)`, `.add(x, y, pressure, timeMs)`, `.finish()`, then `ctx.fill(Penfeel.path(points))`.

Every option, the engine functions, the stroke format and browser notes are in [docs/API.md](docs/API.md). A full page to copy from is [demo/index.html](demo/index.html).

## Development

```
node build.js      # writes dist/
node test/run.js   # tests
```

## Licence

MIT, see [LICENSE](LICENSE).
