// Writing surface: Penfeel.attach(element, options) turns any element into a pad.
//
// What makes it feel right (each point is there for a reason, keep them together):
//  - Pointer Events with getCoalescedEvents(), and pointerrawupdate where the browser has it, so
//    every hardware sample reaches the engine; samples seen by both events are taken once.
//  - The first ink is drawn inside the pointerdown handler, not one frame later.
//  - Live drawing is incremental: points the engine marks stable are filled once on the `live`
//    canvas; the provisional tail (engine tail(), tapered as if the pen lifted now) is redrawn on
//    its own canvas each frame, so lifting the pen changes nothing on screen.
//  - Ordinary 2D contexts. Low-latency ("desynchronized") contexts are opt-in (`lowLatency: true`):
//    Chromium can show them black, always on Android and as a flicker while drawing on some
//    desktop GPUs. Safari ignores the hint either way.
//  - Canvases sized to the element at devicePixelRatio (capped at 3 and at ~14 M pixels, under the
//    iOS canvas limit), re-rendered on resize.
//  - touch-action: none plus a non-passive touchmove that calls preventDefault: without it iPadOS
//    Scribble and system gestures can claim a stylus stroke and cancel it mid-word.
//  - No text selection, callouts or overscroll on the pad.
//  - Palm rejection: once a pen has been seen, a finger does not draw (fingerDraws 'auto'); a
//    very large contact, or a touch that lands while the pen is down or within 700 ms of pen
//    activity, never draws.
//  - A stylus without pressure sensing (constant pressure, or 0) gets the engine's calibrated
//    constant 0.24; mouse and finger use the same value, so every input writes alike.
//  - A stylus that does sense pressure is recognised by its pressure values changing. Its
//    pressure is read relative to that stylus's own average and scaled down (pressureResponse),
//    because the engine already shapes the line from time and speed; raw pressure on top of
//    that makes the line swing too far. pad.stylus says which kind was recognised.

import { NAME, VERSION } from './name.js';
import { begin, compact, path, pathRange, toSVGPath } from './brush.js';

export const SIZES = [3.6, 5.4, 8];
export const defaults = {
  color: '#000000',
  size: 5.4,                 // CSS px; see SIZES
  stabilization: 0.22,       // 0..1
  pressureSensitivity: 1,    // 0..1
  pressureResponse: 0.35,    // 0..1: how much a pressure-sensing stylus changes the width; 0 ignores it
  fingerDraws: 'auto',       // 'auto': until a pen is seen; true; false
  background: null,          // CSS colour behind the ink (and in exports), or null for transparent
  lowLatency: false,         // true: ask for desynchronized canvases (can flicker black in Chromium)
};

const FALLBACK_PRESSURE = 0.24;   // pressure for mouse, finger and pens that report none
const PEN_VARIES = 0.05;          // a pen whose pressure spans more than this senses pressure
const PEN_CONSTANT_AFTER = 40;    // samples without variation before a pen is called constant
const PEN_P_MIN = 0.1, PEN_P_MAX = 0.5;   // effective pressure range for a pressure-sensing pen
const PEN_GRACE = 700;            // ms: a touch this soon after pen activity is a resting palm
const PALM_SIZE = 120;            // CSS px: only a clearly huge contact is a palm by size
const MAX_DPR = 3;
const PIXEL_BUDGET = 14e6;        // per canvas; iOS Safari caps a canvas at ~16.7 M pixels
const COMPACT_TOL = 0.02;         // CSS px, see compact()

const HAS_RAW = typeof window !== 'undefined' && 'onpointerrawupdate' in window;

function makeCtx(c, wantLowLatency) {
  let ctx = null;
  // Low-latency ("desynchronized") canvases can turn black in Chromium: always on Android, and as
  // a flicker while drawing on some desktop GPUs. So they are off unless asked for, and never
  // used on Android. Safari ignores the hint, so this costs the iPad nothing.
  const lowLatency = !!wantLowLatency && !/Android/i.test(navigator.userAgent);
  try { ctx = c.getContext('2d', lowLatency ? { desynchronized: true } : undefined); } catch (_) { /* ignore */ }
  return ctx || c.getContext('2d');
}

const round2 = (v) => Math.round(v * 100) / 100;
const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function cleanStroke(s) {
  if (!s || !Array.isArray(s.points) || s.points.length < 3) return null;
  const n = Math.floor(s.points.length / 3) * 3, pts = new Array(n);
  for (let i = 0; i < n; i++) { const v = +s.points[i]; if (!isFinite(v)) return null; pts[i] = v; }
  return { color: String(s.color || '#000000'), size: +s.size || 0, points: pts };
}
const copyStroke = (s) => ({ color: s.color, size: s.size, points: s.points.slice() });

function bounds(p) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, wm = 0;
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i], y = p[i + 1], w = p[i + 2];
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; if (w > wm) wm = w;
  }
  return [x0, y0, x1, y1, wm];
}

export function attach(element, options) {
  if (!element || !element.appendChild) throw new TypeError(NAME + '.attach: an element is required');
  const opts = Object.assign({}, defaults, options || {});
  const el = element;

  // ---------------------------------------------------------------- DOM
  const STYLE_KEYS = ['position', 'touchAction', 'userSelect', 'webkitUserSelect', 'webkitTouchCallout',
    'webkitTapHighlightColor', 'overscrollBehavior', 'backgroundColor'];
  const savedStyle = {};
  for (const k of STYLE_KEYS) savedStyle[k] = el.style[k];
  if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
  Object.assign(el.style, { touchAction: 'none', userSelect: 'none', webkitUserSelect: 'none', webkitTouchCallout: 'none',
    webkitTapHighlightColor: 'transparent', overscrollBehavior: 'none' });
  if (opts.background) el.style.backgroundColor = opts.background;

  const mk = (role) => {
    const c = document.createElement('canvas');
    c.className = NAME + '-' + role;
    c.setAttribute('aria-hidden', 'true');
    Object.assign(c.style, { position: 'absolute', left: '0', top: '0', display: 'block', pointerEvents: 'none' });
    el.appendChild(c);
    return c;
  };
  const inkC = mk('ink'), liveC = mk('live'), tailC = mk('tail');
  const ink = makeCtx(inkC, opts.lowLatency), live = makeCtx(liveC, opts.lowLatency), tail = makeCtx(tailC, opts.lowLatency);
  const geo = { W: 1, H: 1, res: 1, left: 0, top: 0 };

  // ---------------------------------------------------------------- state
  let strokes = [];
  let undoStack = [], redoStack = [];       // entries: { add: stroke } | { clear: strokes[] }
  let active = null, rafId = 0, lastTailBox = null, lastSampleT = -1;
  let penSeen = false, lastPenTime = -1e9, destroyed = false;
  const touches = new Set();
  const listeners = { stroke: new Set(), change: new Set(), stylus: new Set() };
  // What is writing: 'unknown', 'mouse', 'touch', 'pen' (not yet told apart), 'pen-pressure'
  // (pressure values change) or 'pen-constant' (a constant value, or none).
  let stylus = 'unknown';
  let penN = 0, penMin = 1, penMax = 0, penBase = 0;

  function emit(type, detail) {
    for (const fn of [...listeners[type]]) { try { fn(detail); } catch (err) { setTimeout(() => { throw err; }); } }
  }
  const changed = (reason) => emit('change', { reason, count: strokes.length });

  // ---------------------------------------------------------------- sizing
  function measure() {
    const r = el.getBoundingClientRect();
    geo.left = r.left + el.clientLeft; geo.top = r.top + el.clientTop;
  }
  function resize() {
    if (destroyed) return;
    const W = Math.max(1, Math.round(el.clientWidth)), H = Math.max(1, Math.round(el.clientHeight));
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const res = Math.min(dpr, Math.sqrt(PIXEL_BUDGET / (W * H)));
    if (W === geo.W && H === geo.H && res === geo.res && inkC.width) return;
    Object.assign(geo, { W, H, res });
    for (const c of [inkC, liveC, tailC]) {
      c.width = Math.round(W * res); c.height = Math.round(H * res);
      c.style.width = W + 'px'; c.style.height = H + 'px';
    }
    for (const ctx of [ink, live, tail]) ctx.setTransform(res, 0, 0, res, 0, 0);
    lastTailBox = null;
    renderInk();
    if (active) { active.drawn = 0; active.box = null; drawLive(); }   // resizing cleared the live canvas
  }
  function wipe(ctx) {
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.restore();
  }
  function renderInk() {
    wipe(ink);
    for (const s of strokes) drawStroke(ink, s);
  }
  function drawStroke(ctx, s) {
    ctx.fillStyle = s.color;
    ctx.fill(path(s.points), 'nonzero');
  }

  // ---------------------------------------------------------------- live stroke
  const schedule = () => { if (!rafId && !destroyed) rafId = requestAnimationFrame(frame); };
  function frame() {
    rafId = 0;
    drawLive();
    if (active) schedule();
  }
  function growBox(a, x0, y0, x1, y1) {
    const B = a.box;
    if (!B) a.box = [x0, y0, x1, y1];
    else { if (x0 < B[0]) B[0] = x0; if (y0 < B[1]) B[1] = y0; if (x1 > B[2]) B[2] = x1; if (y1 > B[3]) B[3] = y1; }
  }
  // Fill only the capsules for stable points added since the last frame (they never change).
  function drawNewSegments() {
    const a = active, p = a.gb.stable, n = p.length / 3;
    if (!n || a.drawn >= n) return;
    live.beginPath();
    pathRange(p, a.drawn === 0 ? 0 : a.drawn, n - 1, live);
    live.fillStyle = a.color;
    live.fill('nonzero');
    const b = bounds(p.slice(Math.max(0, a.drawn - 1) * 3, n * 3)), pad = b[4] + 2;
    growBox(a, b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad);
    a.drawn = n;
  }
  // The provisional rest of the stroke, ending at the pen and tapered as on lift.
  function drawTail() {
    if (lastTailBox) {
      const [x0, y0, x1, y1] = lastTailBox;
      tail.clearRect(x0, y0, x1 - x0, y1 - y0);
      lastTailBox = null;
    }
    if (!active) return;
    const flat = active.gb.tail();
    if (!flat.length) return;
    tail.beginPath();
    pathRange(flat, 0, flat.length / 3 - 1, tail);
    tail.fillStyle = active.color;
    tail.fill('nonzero');
    const b = bounds(flat), pad = b[4] + 2;
    lastTailBox = [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad];
  }
  function drawLive() {
    if (active) drawNewSegments();
    drawTail();
  }

  const toLocal = (e) => ({ x: e.clientX - geo.left, y: e.clientY - geo.top });
  function setStylus(kind) {
    if (kind === stylus) return;
    stylus = kind;
    emit('stylus', { kind });
  }
  function pressureOf(e) {
    if (e.pointerType !== 'pen') return FALLBACK_PRESSURE;
    const p = e.pressure;
    if (!(p > 0)) return FALLBACK_PRESSURE;
    penN++;
    if (p < penMin) penMin = p;
    if (p > penMax) penMax = p;
    // The stylus's own average pressure: a plain mean at first, then a slow moving average.
    penBase += (p - penBase) * Math.max(1 / penN, 0.01);
    if (penMax - penMin > PEN_VARIES) setStylus('pen-pressure');
    else if (penN >= PEN_CONSTANT_AFTER && stylus !== 'pen-pressure') setStylus('pen-constant');
    if (stylus !== 'pen-pressure') return FALLBACK_PRESSURE;
    const g = Math.max(0, Math.min(1, +opts.pressureResponse)), d = p - penBase;
    // Lighter than average counts for less: the start and end of a stroke are already tapered.
    const v = FALLBACK_PRESSURE + d * (d < 0 ? g * 0.6 : g);
    return Math.max(PEN_P_MIN, Math.min(PEN_P_MAX, v));
  }

  function startStroke(e) {
    measure();                                      // the page may have scrolled since last time
    active = {
      id: e.pointerId, type: e.pointerType, color: opts.color, size: opts.size, drawn: 0, box: null, n: 0,
      gb: begin({ size: opts.size, stabilization: opts.stabilization, pressureSensitivity: opts.pressureSensitivity }, 1),
    };
    if (e.pointerType !== 'pen') setStylus(e.pointerType === 'touch' ? 'touch' : 'mouse');
    else if (stylus !== 'pen-pressure' && stylus !== 'pen-constant') setStylus('pen');
    lastSampleT = e.timeStamp;
    addSample(e);
    drawLive();                                     // first ink now, from the handler
    schedule();
  }
  function addSample(e) {
    const p = toLocal(e);
    active.gb.add(p.x, p.y, pressureOf(e), e.timeStamp);
    active.n++;
  }
  // From pointermove and pointerrawupdate: every coalesced sample, once.
  function sampleEvent(e) {
    const list = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
    const evs = list.length ? list : [e];
    for (const ce of evs) {
      if (ce.timeStamp <= lastSampleT) continue;    // already taken (pointerrawupdate and pointermove carry the same samples)
      lastSampleT = ce.timeStamp;
      addSample(ce);
    }
  }
  function endStroke(commit) {
    const a = active;
    active = null;
    if (!a) return;
    let s = null;
    if (commit && a.n) {
      const p = compact(a.gb.finish(), COMPACT_TOL);
      for (let i = 0; i < p.length; i++) p[i] = round2(p[i]);
      s = { color: a.color, size: a.size, points: p };
      strokes.push(s);
      undoStack.push({ add: s }); redoStack = [];
      drawStroke(ink, s);
    }
    // Commit and clear in the same task: ink gains the stroke as live and tail lose it.
    if (a.box) { const B = a.box; live.clearRect(B[0], B[1], B[2] - B[0], B[3] - B[1]); }
    drawTail();
    if (s) { emit('stroke', copyStroke(s)); changed('stroke'); }
  }

  // ---------------------------------------------------------------- input
  const fingerMayDraw = () => opts.fingerDraws === true || (opts.fingerDraws === 'auto' && !penSeen);

  function onDown(e) {
    if (e.pointerType === 'mouse' && e.button > 0) return;
    e.preventDefault();
    if (e.pointerType === 'pen') {
      lastPenTime = e.timeStamp; penSeen = true;
      if (active && active.type === 'touch') endStroke(false);   // the palm got there first
    } else if (e.pointerType === 'touch') {
      const palm = Math.max(e.width || 0, e.height || 0) > PALM_SIZE || (active && active.type === 'pen') ||
        e.timeStamp - lastPenTime < PEN_GRACE;
      if (palm) return;
      touches.add(e.pointerId);
      if (touches.size >= 2) { if (active && active.type === 'touch') endStroke(false); return; }   // a gesture
      if (!fingerMayDraw()) return;
    }
    if (active) return;
    try { el.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    startStroke(e);
  }
  function onMove(e) {
    if (e.pointerType === 'pen') lastPenTime = e.timeStamp;
    if (!active || e.pointerId !== active.id) return;
    sampleEvent(e);
    schedule();
  }
  function onRaw(e) {
    if (!active || e.pointerId !== active.id) return;
    sampleEvent(e);
    schedule();
  }
  function onUp(e) {
    if (e.pointerType === 'pen') lastPenTime = e.timeStamp;
    if (e.pointerType === 'touch') touches.delete(e.pointerId);
    // A cancelled pen stroke keeps what was drawn (Safari cancels for system gestures);
    // a cancelled mouse or finger stroke is dropped.
    if (active && e.pointerId === active.id) endStroke(e.type === 'pointerup' || active.type === 'pen');
  }
  function onLost(e) { if (active && e.pointerId === active.id) endStroke(true); }
  // iPadOS Scribble and system gestures can claim a stylus stroke and cancel it; a non-passive
  // touchmove that prevents the default keeps the stroke on the pad.
  function onTouchMove(e) { if (e.cancelable) e.preventDefault(); }
  function onWinResize() { resize(); }

  const L = [
    ['pointerdown', onDown, { passive: false }],
    ['pointermove', onMove, { passive: true }],
    ['pointerup', onUp, false],
    ['pointercancel', onUp, false],
    ['lostpointercapture', onLost, false],
    ['touchmove', onTouchMove, { passive: false }],
  ];
  if (HAS_RAW) L.push(['pointerrawupdate', onRaw, { passive: true }]);
  for (const [t, fn, o] of L) el.addEventListener(t, fn, o);
  window.addEventListener('resize', onWinResize);     // also catches devicePixelRatio changes
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => resize()) : null;
  if (ro) ro.observe(el);
  resize();

  // ---------------------------------------------------------------- export
  function toSVG(o) {
    o = o || {};
    const bg = o.background !== undefined ? o.background : opts.background;
    const W = geo.W, H = geo.H;
    let s = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">';
    if (bg) s += '<rect width="100%" height="100%" fill="' + escAttr(bg) + '"/>';
    for (const st of strokes) s += '<path fill="' + escAttr(st.color) + '" d="' + toSVGPath(st.points) + '"/>';
    return s + '</svg>';
  }
  function toPNG(o) {
    o = o || {};
    const bg = o.background !== undefined ? o.background : opts.background;
    const sc = o.scale || Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(geo.W * sc)); c.height = Math.max(1, Math.round(geo.H * sc));
    const ctx = c.getContext('2d');
    if (bg) { ctx.fillStyle = bg; ctx.fillRect(0, 0, c.width, c.height); }
    ctx.setTransform(sc, 0, 0, sc, 0, 0);
    for (const st of strokes) drawStroke(ctx, st);
    if (o.blob) return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png'));
    return c.toDataURL('image/png');
  }

  // ---------------------------------------------------------------- public object
  const pad = {
    version: VERSION,
    element: el,
    get color() { return opts.color; },
    get size() { return opts.size; },
    get penSeen() { return penSeen; },
    get stylus() { return stylus; },
    setColor(c) { opts.color = String(c); return pad; },
    setSize(s) { if (+s > 0) opts.size = +s; return pad; },
    undo() {
      if (active) endStroke(false);                 // a stroke in progress is dropped
      const op = undoStack.pop(); if (!op) return false;
      if (op.add) { const i = strokes.lastIndexOf(op.add); if (i >= 0) strokes.splice(i, 1); } else strokes = op.clear.slice();
      redoStack.push(op); renderInk(); changed('undo');
      return true;
    },
    redo() {
      if (active) endStroke(false);
      const op = redoStack.pop(); if (!op) return false;
      if (op.add) strokes.push(op.add); else strokes = [];
      undoStack.push(op); renderInk(); changed('redo');
      return true;
    },
    get canUndo() { return undoStack.length > 0; },
    get canRedo() { return redoStack.length > 0; },
    clear() {
      if (active) endStroke(false);
      if (!strokes.length) return pad;
      undoStack.push({ clear: strokes.slice() }); redoStack = [];
      strokes = []; renderInk(); changed('clear');
      return pad;
    },
    getStrokes() { return strokes.map(copyStroke); },
    load(list) {
      if (active) endStroke(false);
      strokes = (Array.isArray(list) ? list : []).map(cleanStroke).filter(Boolean);
      undoStack = []; redoStack = [];
      renderInk(); changed('load');
      return pad;
    },
    toSVG,
    toPNG,
    resize() { measure(); resize(); return pad; },
    on(type, fn) { if (listeners[type] && typeof fn === 'function') listeners[type].add(fn); return () => pad.off(type, fn); },
    off(type, fn) { if (listeners[type]) listeners[type].delete(fn); return pad; },
    destroy() {
      if (destroyed) return;
      if (active) endStroke(false);
      destroyed = true;
      if (rafId) cancelAnimationFrame(rafId); rafId = 0;
      for (const [t, fn, o] of L) el.removeEventListener(t, fn, o);
      window.removeEventListener('resize', onWinResize);
      if (ro) ro.disconnect();
      for (const c of [inkC, liveC, tailC]) c.remove();
      for (const k of STYLE_KEYS) el.style[k] = savedStyle[k];
      listeners.stroke.clear(); listeners.change.clear();
    },
  };
  return pad;
}
