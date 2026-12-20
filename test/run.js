// Tests, no dependencies:  node test/run.js
//
// 1. The engine is checked point for point against the original engine it was extracted from,
//    when that file is available (PENFEEL_ORIGINAL=path), and always
//    against recorded fingerprints of the original's output in test/fixtures/reference.json.
//    `node test/run.js --write-fixtures` re-records them (needs the original file).
// 2. Live drawing: stable + tail() at the last sample equals finish(); stable points never change.
// 3. toSVGPath() output is well-formed and describes the same circles/capsules as path().
// 4. dist/ is what `node build.js` produces, and every dist flavour computes the same strokes.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import * as brush from '../src/brush.js';
import { build as buildDist } from '../build.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const FIXTURES = join(HERE, 'fixtures', 'reference.json');
const ORIGINAL = process.env.PENFEEL_ORIGINAL || resolve(ROOT, '.original-engine.js');   // optional: the engine this library was extracted from
const WRITE = process.argv.includes('--write-fixtures');

let passed = 0, failed = 0;
const stats = { cases: 0, compared: 0, steps: 0, svgPaths: 0 };
function ok(cond, msg) { if (cond) passed++; else { failed++; console.log('  FAIL ' + msg); } }
function section(t) { console.log('\n' + t); }
const sameArr = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
const sha = (arr) => createHash('sha256').update(Buffer.from(new Float64Array(arr).buffer)).digest('hex');

// ---------------------------------------------------------------- synthetic input
// Deterministic sample sequences {x, y, p, t} (CSS px, pressure, ms).
function lcg(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
const SEQUENCES = {
  // a quick 1200 px/s line at 60 Hz (the iPad Safari event rate without coalescing)
  fastLine: () => Array.from({ length: 25 }, (_, i) => ({ x: 100 + i * 19.2, y: 100 + i * 5.8, p: 0.24, t: 1000 + i * 1000 / 60 })),
  // a slow quarter circle at ~120 px/s, 120 Hz
  slowCurve: () => Array.from({ length: 90 }, (_, i) => { const a = i / 89 * Math.PI / 2; return { x: 300 + 80 * Math.cos(a), y: 300 - 80 * Math.sin(a), p: 0.24, t: 50 + i * 1000 / 120 }; }),
  // a tap: one sample
  tap: () => [{ x: 40, y: 50, p: 0.24, t: 0 }],
  // a held tap: the pen rests without moving
  hold: () => Array.from({ length: 12 }, (_, i) => ({ x: 40, y: 50, p: 0.24, t: i * 16 })),
  // a zig-zag at 240 Hz with timing jitter and one repeated timestamp
  zigzag: () => { const r = lcg(7); return Array.from({ length: 160 }, (_, i) => ({ x: 50 + i * 2.5, y: 200 + ((i % 20) < 10 ? (i % 10) * 6 : 60 - (i % 10) * 6), p: 0.24, t: 2000 + i * 1000 / 240 + (i === 40 ? -1000 / 240 : r() * 0.8) })); },
  // handwriting-like loops with real pressure changes and a pause
  loops: () => { const r = lcg(42), out = []; let t = 0; for (let i = 0; i < 140; i++) { t += i === 70 ? 180 : 1000 / 60 + r() * 2; out.push({ x: 120 + i * 1.6 + 14 * Math.cos(i / 5), y: 400 + 22 * Math.sin(i / 5), p: 0.15 + 0.6 * (0.5 + 0.5 * Math.sin(i / 9)), t }); } return out; },
  // a stylus or mouse that reports pressure 0 (engine falls back to the previous / 0.5)
  zeroPressure: () => Array.from({ length: 30 }, (_, i) => ({ x: 10 + i * 4, y: 10 + (i * i) / 15, p: 0, t: i * 8 })),
};
const SETTINGS = {
  owner: [{ size: 5.4, stabilization: 0.22, pressureSensitivity: 1 }, 1],
  small: [{ size: 3.6, stabilization: 0.22, pressureSensitivity: 1 }, 1],
  noStabNoPressure: [{ size: 3.6, stabilization: 0, pressureSensitivity: 0 }, 1],
  heavy: [{ size: 8, stabilization: 1, pressureSensitivity: 0.5 }, 1],
  zoomedOut: [{ size: 5.4, stabilization: 0.22, pressureSensitivity: 1 }, 0.68],
  zoomedIn: [{ size: 5.4, stabilization: 0.43, pressureSensitivity: 1 }, 2],
};

// Feed samples one by one; record stable/tail after each, then finish.
function run(engine, samples, settings, scale) {
  const b = engine.begin(settings, scale), steps = [];
  for (const s of samples) { b.add(s.x, s.y, s.p, s.t); steps.push({ stable: b.stable.slice(), tail: b.tail() }); }
  const finish = b.finish();
  return { steps, finish, compact: engine.compact(finish, 0.02) };
}
// Records the moveTo/arc/closePath calls path() makes.
function recorder() { const ops = []; return { ops, moveTo: (...a) => ops.push(['M', ...a]), arc: (...a) => ops.push(['A', ...a]), closePath: () => ops.push(['Z']) }; }

// ---------------------------------------------------------------- 1. equality with the original
let original = null;
if (existsSync(ORIGINAL)) {
  const sandbox = { module: { exports: {} }, Math, Object, Uint8Array };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readFileSync(ORIGINAL, 'utf8'), sandbox, { filename: ORIGINAL });
  original = sandbox.module.exports;
}
const fixtures = existsSync(FIXTURES) ? JSON.parse(readFileSync(FIXTURES, 'utf8')) : null;
const record = {};

section('1. engine output vs the original engine' + (original ? ' (' + ORIGINAL + ')' : ' (original not found: fingerprints only)'));
for (const [sn, seq] of Object.entries(SEQUENCES)) {
  for (const [cn, [settings, scale]] of Object.entries(SETTINGS)) {
    const key = sn + '/' + cn, samples = seq();
    const mine = run(brush, samples, settings, scale);
    stats.cases++;
    if (original) {
      const theirs = run(original, samples, settings, scale);
      let stepsOK = true;
      for (let i = 0; i < samples.length; i++) {
        if (!sameArr(mine.steps[i].stable, theirs.steps[i].stable) || !sameArr(mine.steps[i].tail, theirs.steps[i].tail)) { stepsOK = false; break; }
        stats.steps++;
      }
      ok(stepsOK, key + ': stable/tail after every sample');
      ok(sameArr(mine.finish, theirs.finish), key + ': finish() identical');
      ok(sameArr(mine.compact, theirs.compact), key + ': compact() identical');
      const r1 = recorder(), r2 = recorder();
      brush.path(mine.finish, r1); original.path(theirs.finish, r2);
      ok(JSON.stringify(r1.ops) === JSON.stringify(r2.ops), key + ': path() outline calls identical');
      stats.compared += mine.finish.length / 3;
    }
    record[key] = { points: mine.finish.length / 3, finish: sha(mine.finish), compactPoints: mine.compact.length / 3, compact: sha(mine.compact) };
    if (fixtures && !WRITE) {
      const f = fixtures.cases[key];
      ok(f && f.finish === record[key].finish && f.compact === record[key].compact, key + ': matches recorded fingerprint');
    }
  }
}
if (WRITE) {
  if (!original) { console.error('--write-fixtures needs the original engine file'); process.exit(1); }
  writeFileSync(FIXTURES, JSON.stringify({ note: 'sha256 of Float64 finish()/compact() output of the original engine for test/run.js inputs', cases: record }, null, 1) + '\n');
  console.log('  wrote ' + FIXTURES);
}
ok(original || fixtures, 'either the original engine or the recorded fingerprints are available');

// ---------------------------------------------------------------- 2. live drawing invariants
section('2. live drawing: stable + tail() == finish(), stable never changes');
for (const [sn, seq] of Object.entries(SEQUENCES)) {
  for (const [cn, [settings, scale]] of Object.entries(SETTINGS)) {
    const samples = seq(), b = brush.begin(settings, scale);
    let prefixOK = true, prev = [], startOK = true;
    for (const s of samples) {
      b.add(s.x, s.y, s.p, s.t);
      for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], b.stable[i])) { prefixOK = false; break; }
      prev = b.stable.slice();
      const t = b.tail(), st = b.stable;
      if (st.length && !(t[0] === st[st.length - 3] && t[1] === st[st.length - 2] && t[2] === st[st.length - 1])) startOK = false;
    }
    const live = b.stable.slice(0, Math.max(0, b.stable.length - 3)).concat(b.tail());
    const fin = b.finish();
    ok(sameArr(live, fin), `${sn}/${cn}: stable + tail() at the last sample equals finish() (${fin.length / 3} points)`);
    ok(prefixOK, `${sn}/${cn}: stable points never change once emitted`);
    ok(startOK, `${sn}/${cn}: tail() starts at the last stable point`);
    ok(fin.every(Number.isFinite), `${sn}/${cn}: all values finite`);
  }
}

// ---------------------------------------------------------------- 3. SVG path
section('3. toSVGPath() is well-formed and matches path()');
const N = '-?\\d+(?:\\.\\d+)?';
const ARC = `A${N} ${N} 0 [01] 1 ${N} ${N}`;
const CIRCLE = `M${N} ${N}${ARC}${ARC}Z`, CAPSULE = `M${N} ${N}${ARC}L${N} ${N}${ARC}Z`;
const SUB = new RegExp(`(${CIRCLE}|${CAPSULE})`, 'g');
const WHOLE = new RegExp(`^(?:${CIRCLE}|${CAPSULE})+$`);
for (const [sn, seq] of Object.entries(SEQUENCES)) {
  const p = brush.build(seq(), SETTINGS.owner[0], 1);
  for (const pts of [p, brush.compact(p)]) {
    const d = brush.toSVGPath(pts), rec = recorder();
    brush.path(pts, rec);
    const subs = rec.ops.filter((o) => o[0] === 'M').length;
    ok(WHOLE.test(d), `${sn}: path data matches the grammar (${d.length} chars)`);
    ok((d.match(SUB) || []).length === subs, `${sn}: one SVG subpath per outline subpath (${subs})`);
    ok(!/NaN|Infinity|e[+-]/.test(d), `${sn}: no NaN, Infinity or exponent notation`);
    // every arc end point lies on its circle (within the 2-decimal rounding)
    let onCircle = true;
    for (const m of d.matchAll(new RegExp(`M(${N}) (${N})A(${N}) ${N} 0 [01] 1 (${N}) (${N})`, 'g'))) {
      const [x0, y0, r, x1, y1] = m.slice(1).map(Number);
      if (!(r > 0) || Math.abs(Math.hypot(x1 - x0, y1 - y0)) > 2 * r + 0.02) onCircle = false;
    }
    ok(onCircle, `${sn}: arc chords no longer than the diameter`);
    stats.svgPaths++;
  }
}
ok(brush.toSVGPath([]) === '', 'empty stroke gives empty path data');
ok(/^M10\.5 5A0\.5 0\.5 0 1 1 9\.5 5A0\.5 0\.5 0 1 1 10\.5 5Z$/.test(brush.toSVGPath([10, 5, 1])), 'single point gives a circle');

// ---------------------------------------------------------------- 4. dist
section('4. dist/ is up to date and equivalent to src/');
const files = buildDist();
for (const [f, text] of Object.entries(files)) {
  const p = join(ROOT, f);
  ok(existsSync(p) && readFileSync(p, 'utf8') === text, `${f} is what node build.js produces`);
}
const NAME = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).name;
const GLOBAL = NAME.replace(/(^|[-_])(\w)/g, (_, __, c) => c.toUpperCase());
const flavours = {};
for (const f of [`dist/${NAME}.js`, `dist/${NAME}.min.js`]) {
  const sb = {}; sb.globalThis = sb;
  vm.runInNewContext(readFileSync(join(ROOT, f), 'utf8'), sb, { filename: f });
  flavours[f] = sb[GLOBAL];
}
flavours[`dist/${NAME}.mjs`] = (await import(pathToFileURL(join(ROOT, `dist/${NAME}.mjs`)).href)).default;
for (const [f, api] of Object.entries(flavours)) {
  ok(api && typeof api.attach === 'function' && typeof api.begin === 'function', `${f} exposes attach() and begin()`);
  let same = true;
  for (const seq of Object.values(SEQUENCES)) {
    const a = brush.build(seq(), SETTINGS.owner[0], 1), b = api.build(seq(), SETTINGS.owner[0], 1);
    if (!sameArr(a, b) || brush.toSVGPath(a) !== api.toSVGPath(b)) same = false;
  }
  ok(same, `${f} computes the same strokes and SVG as src/`);
}

// ---------------------------------------------------------------- summary
// 5. A sample delivered twice (same place, a moment later) changes nothing: it used to turn
//    fast curves into straight-sided polygons.
{
  const circ = (dup) => { const o = []; for (let t = 0; t <= 0.5; t += 1 / 60) { const a = 2 * Math.PI * 3 * t, q = { x: 200 + 70 * Math.cos(a), y: 200 + 70 * Math.sin(a), p: 0.24, t: t * 1000 }; o.push(q); if (dup) o.push({ ...q, t: q.t + dup }); } return o; };
  const set = { size: 5.4, pressureSensitivity: 1, stabilization: 0.22 }, clean = brush.build(circ(0), set, 1);
  for (const d of [1, 4]) { const got = brush.build(circ(d), set, 1); ok(got.length === clean.length && got.every((v, i) => Math.abs(v - clean[i]) < 1e-9), `repeated samples ${d} ms later give the same stroke`); }
}

console.log(`\n${passed} passed, ${failed} failed` +
  `  |  ${stats.cases} engine cases, ${stats.steps} per-sample stable/tail comparisons, ${stats.compared} final points compared with the original, ${stats.svgPaths} SVG paths checked`);
process.exit(failed ? 1 : 0);
