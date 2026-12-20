// Stroke engine: pen samples in, a variable-width stroke out. Pure functions, no DOM, so it runs
// in browsers, workers and Node alike.
//
// A stroke is a dense centre line, stored flat as [x, y, w, x, y, w, ...] (w = full width). Its
// outline is the union of round "capsules" between consecutive points; fill it with 'nonzero'.
//
//   const b = begin(settings, scale)   // scale = screen px per unit (1 when units are CSS px)
//   b.add(x, y, pressure, timeMs)       // one input sample; pressure 0..1 (PointerEvent.pressure)
//   b.stable    -> points that never change once emitted (draw them incrementally)
//   b.tail()    -> provisional rest of the stroke, from the last stable point to the pen,
//                  exactly as finish() would produce if the pen lifted now
//   b.finish()  -> the final stroke (== stable minus its last point + tail())
//   path(p)     -> Path2D outline;  toSVGPath(p) -> SVG path data for the same outline
//
// The pen: width follows pressure, is thinned by speed towards a floor, ramps in over the first
// ~240 ms after pen-down, tapers at the end over a length that grows with the final speed, and the
// position is smoothed by a three-stage low-pass ("stabilization"). A tap leaves a round dot.
// The numbers below were fitted to measured ink; pressure 0.24 is the constant value a stylus
// without pressure sensing reports in iPad Safari, and the tables are calibrated around it.
//
// settings (all optional): size (units, width with pressure sensitivity off; default 3.6),
//   pressureSensitivity 0..1 (default 1), stabilization 0..1 (default 0.22).
//   tipSharpness and tipFlatness are accepted for compatibility and have no effect.

// ---------------------------------------------------------------- fitted parameters
// Times in ms, speeds in screen px/s, widths relative to `size` (the pressure-free width).
export const params = {
  // width vs constant pressure with pressure sensitivity = max (g(p) * size)
  pressTab: [[0, 0.44], [0.24, 0.766], [0.25, 0.79], [0.5, 1.30], [0.75, 1.82], [1, 2.16]],
  // speed thinning towards an absolute floor: w = floor*size + (W(p) - floor*size) * s(v)
  floor: 0.322,
  speedTab: [[0, 1.10], [60, 1.04], [150, 1.0], [450, 1.0], [600, 0.955], [750, 0.77], [900, 0.466], [1050, 0.28], [1200, 0.22], [1500, 0.20], [2400, 0.05]],
  // pressure sensitivity 0: plain round pen, mild speed thinning only
  speedTab0: [[0, 1.0], [450, 1.0], [600, 0.972], [900, 0.83], [1500, 0.7]],
  speedWin: 3,          // speed = distance over the last N/60 s of input (3 samples at 60 Hz) / time
  speedTau: 2,          // then low-passed with this time constant (ms)
  // start ramp: width multiplier vs time since pen-down (pressure sensitivity = max)
  rampTab: [[0, 0.245], [30, 0.356], [60, 0.484], [90, 0.62], [120, 0.72], [150, 0.82], [180, 0.93], [210, 0.99], [240, 1]],
  // end taper: multiplier vs (distance from the end / taper length)
  endTab: [[0, 0.22], [0.12, 0.61], [0.3, 0.62], [0.55, 0.92], [0.8, 0.94], [1, 1]],
  endLen: 40,           // taper length = end speed * endLen (ms), at most endCap screen px
  endCap: 70,
  dotW: 0.44,           // a tap (no movement) leaves a round dot of this width * size
  // stabilization = low-pass on the pen position; total time constant (ms) vs setting
  stabTab: [[0, 20], [0.22, 38], [0.43, 55], [1, 80]],
  stabOrder: 3,         // number of cascaded one-pole stages (each tau/order)
  stabSpeed: 0,         // extra smoothing with speed: tau * (1 + stabSpeed * v/1000)
  drain: 0,             // at pen-up, keep filtering towards the last point for this many ms
  spacing: 0.5,         // dense point spacing in screen px
  minW: 0.25,           // never thinner than this (screen px) so small writing stays solid
};
const P = params;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
function tab(T, x) {
  if (x <= T[0][0]) return T[0][1];
  for (let i = 1; i < T.length; i++) if (x <= T[i][0]) { const a = T[i - 1], b = T[i]; return a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]); }
  return T[T.length - 1][1];
}

function cfgOf(s) {
  s = s || {};
  return {
    size: s.size != null ? +s.size : 3.6,
    color: s.color || '#000',
    sharp: clamp(s.tipSharpness != null ? +s.tipSharpness : 1, 0, 1),
    psens: clamp(s.pressureSensitivity != null ? +s.pressureSensitivity : 1, 0, 1),
    flat: clamp(s.tipFlatness != null ? +s.tipFlatness : 0, 0, 1),
    stab: clamp(s.stabilization != null ? +s.stabilization : 0.22, 0, 1),
  };
}

// Width (units) for a sample: pressure p, time since pen-down t, filtered speed v (screen px/s).
function baseWidth(c, p, t, v) {
  const S = c.size, ps = c.psens;
  const Wp = S * (1 + ps * (tab(P.pressTab, p) - 1));
  const fl = P.floor * S;
  const wDyn = Wp > fl ? fl + (Wp - fl) * tab(P.speedTab, v) : Wp * tab(P.speedTab, v);
  const wFlat = S * tab(P.speedTab0, v);
  const w = wFlat + (wDyn - wFlat) * ps;
  const ramp = 1 - ps * (1 - tab(P.rampTab, t));
  return w * ramp;
}
// u = distance from the end / taper length (0 at the tip)
function endFactor(c, u) {
  const k = c.psens;
  if (k <= 0) return 1;
  return 1 - k * (1 - tab(P.endTab, u));
}

function Builder(settings, scale) {
  this.c = cfgOf(settings);
  this.scale = scale || 1;
  this.tau = tab(P.stabTab, this.c.stab);
  this.raw = [];        // {x,y,p,t}
  this.f = [];          // filtered {x,y,p,t,v}
  this.stable = [];     // flat [x,y,w]
  this.dense = [];      // all dense points so far (stable + not yet stable)
  this.nStable = 0;     // number of dense points emitted to `stable`
  this.segDone = 0;     // filtered segments converted to dense points
  this.vf = null; this.done = false;
}
Builder.prototype.add = function (x, y, pressure, time) {
  if (this.done) return;
  const p = pressure > 0 && pressure <= 1 ? pressure : (this.raw.length ? this.raw[this.raw.length - 1].p : 0.5);
  const r = this.raw, last = r[r.length - 1];
  if (last && time <= last.t) time = last.t + 1;
  // The same hardware sample delivered twice (same place, a few ms apart) must not become a
  // second point: two points almost on top of each other make the curve turn sharply there
  // and run straight in between, so fast curves came out as polygons.
  if (last && time - last.t < 9 && Math.hypot(x - last.x, y - last.y) * this.scale < 0.01) { last.p = p; return; }
  r.push({ x, y, p, t: time });
  // speed over a window of samples (screen px/s), low-passed
  let k = r.length - 1; while (k > 0 && time - r[k - 1].t <= P.speedWin * 1000 / 60 + 1) k--;
  const a = r[k], b = r[r.length - 1];
  const vi = r.length > 1 ? Math.hypot(b.x - a.x, b.y - a.y) * this.scale / Math.max(1, b.t - a.t) * 1000 : 0;
  if (this.vf == null) this.vf = vi;
  else { const dt = time - last.t; this.vf += (vi - this.vf) * (1 - Math.exp(-dt / P.speedTau)); }
  // stabilization filter
  const t0 = r[0].t;
  const st = this._filt(x, y, last ? time - last.t : 0);
  const fx = st.x, fy = st.y;
  const fq = this.f[this.f.length - 1];
  if (fq && Math.hypot(fx - fq.x, fy - fq.y) * this.scale < 0.05) { fq.t = time; fq.p = p; fq.v = this.vf; fq.tr = time - t0; return; }
  this.f.push({ x: fx, y: fy, p, t: time, tr: time - t0, v: this.vf });
  this._emit(false);
};
// stabilization filter state update; returns the filtered position
Builder.prototype._filt = function (x, y, dt, peek) {
  let s = this.fs;
  const tauS = this.tau * (1 + P.stabSpeed * Math.min(2, (this.vf || 0) / 1000));
  if (!s || this.tau <= 0) { if (!peek) this.fs = { x1: x, y1: y, x: x, y: y }; return { x, y }; }
  s = Object.assign({}, s);
  if (P.stabOrder === 3) {
    const al = 1 - Math.exp(-dt / (tauS / 3));
    if (s.x2 == null) { s.x2 = s.x; s.y2 = s.y; }
    s.x1 += (x - s.x1) * al; s.y1 += (y - s.y1) * al; s.x2 += (s.x1 - s.x2) * al; s.y2 += (s.y1 - s.y2) * al; s.x += (s.x2 - s.x) * al; s.y += (s.y2 - s.y) * al;
  } else if (P.stabOrder === 2) {
    const al = 1 - Math.exp(-dt / (tauS / 2));
    s.x1 += (x - s.x1) * al; s.y1 += (y - s.y1) * al; s.x += (s.x1 - s.x) * al; s.y += (s.y1 - s.y) * al;
  } else {
    const al = 1 - Math.exp(-dt / tauS);
    s.x += (x - s.x) * al; s.y += (y - s.y) * al; s.x1 = s.x; s.y1 = s.y;
  }
  if (!peek) this.fs = s;
  return { x: s.x, y: s.y };
};
// centripetal Catmull-Rom between p1 and p2
function cr(p0, p1, p2, p3, u) {
  const k = (a, c) => Math.max(1e-4, Math.sqrt(Math.hypot(c.x - a.x, c.y - a.y)));
  const t1 = k(p0, p1), t2 = t1 + k(p1, p2), t3 = t2 + k(p2, p3), t = t1 + (t2 - t1) * u;
  const L = (a, c, ta, tb) => { const w = (t - ta) / (tb - ta); return { x: a.x + (c.x - a.x) * w, y: a.y + (c.y - a.y) * w }; };
  const A1 = L(p0, p1, 0, t1), A2 = L(p1, p2, t1, t2), A3 = L(p2, p3, t2, t3);
  return L(L(A1, A2, 0, t2), L(A2, A3, t1, t3), t1, t2);
}
Builder.prototype._seg = function (pts, i, out) {
  const f = pts, p0 = f[Math.max(0, i - 1)], p1 = f[i], p2 = f[i + 1], p3 = f[Math.min(f.length - 1, i + 2)];
  const n = Math.max(1, Math.ceil(Math.hypot(p2.x - p1.x, p2.y - p1.y) * this.scale / P.spacing));
  for (let j = 1; j <= n; j++) {
    const u = j / n, q = cr(p0, p1, p2, p3, u);
    out.push({ x: q.x, y: q.y, p: p1.p + (p2.p - p1.p) * u, tr: p1.tr + (p2.tr - p1.tr) * u, t: p1.t + (p2.t - p1.t) * u, v: p1.v + (p2.v - p1.v) * u });
  }
};
Builder.prototype._emit = function () {
  const f = this.f;
  if (!this.dense.length && f.length) { const q = f[0]; this.dense.push({ x: q.x, y: q.y, p: q.p, tr: q.tr, t: q.t, v: q.v }); }
  while (this.segDone < f.length - 2) { this._seg(f, this.segDone, this.dense); this.segDone++; }
  // arc length along the dense points
  const D = this.dense;
  for (let i = this.nArc || 0; i < D.length; i++) D[i].s = i ? D[i - 1].s + Math.hypot(D[i].x - D[i - 1].x, D[i].y - D[i - 1].y) : 0;
  this.nArc = D.length;
  // points further from the pen than the longest possible end taper are final
  const lr = this.raw[this.raw.length - 1], le = D[D.length - 1];
  const sEnd = le.s + Math.hypot(lr.x - le.x, lr.y - le.y), hold = P.endCap / this.scale;
  while (this.nStable < D.length - 1 && sEnd - D[this.nStable].s > hold) {
    const d = this.dense[this.nStable];
    this.stable.push(d.x, d.y, this._w(d, 1));
    this.nStable++;
  }
};
Builder.prototype._w = function (d, e) {
  return Math.max(P.minW / this.scale, baseWidth(this.c, d.p, d.tr, d.v) * e);
};
// Provisional rest of the stroke as if the pen lifted now (starts at the last stable point).
Builder.prototype.tail = function () {
  const f = this.f, r = this.raw;
  if (!r.length) return [];
  if (f.length < 2 && Math.hypot(r[r.length - 1].x - r[0].x, r[r.length - 1].y - r[0].y) * this.scale < 0.1) {
    const c = this.c; return [r[0].x, r[0].y, c.size * (1 + c.psens * (P.dotW - 1))];   // a tap: round dot
  }
  const pts = this.dense.slice(Math.max(0, this.nStable - 1));
  // remaining filtered segments + catch-up to the real pen position
  const ext = f.slice(Math.max(0, this.segDone - 1));
  const lr = r[r.length - 1];
  if (P.drain > 0 && this.fs && this.tau > 0) {
    const save = this.fs; let tt = 0;
    while (tt < P.drain) { tt += 1000 / 60; const q = this._filt(lr.x, lr.y, 1000 / 60); const e = ext[ext.length - 1];
      if (Math.hypot(q.x - e.x, q.y - e.y) * this.scale > 0.05) ext.push({ x: q.x, y: q.y, p: lr.p, t: lr.t, tr: lr.t - r[0].t, v: this.vf }); }
    this.fs = save;
  }
  const le = ext[ext.length - 1];
  if (le && Math.hypot(lr.x - le.x, lr.y - le.y) * this.scale > 0.05) ext.push({ x: lr.x, y: lr.y, p: lr.p, t: lr.t, tr: lr.t - r[0].t, v: this.vf });
  const tmp = [];
  for (let i = (this.segDone > 0 ? 1 : 0); i < ext.length - 1; i++) this._seg(ext, i, tmp);
  if (!this.dense.length && ext.length) pts.push(ext[0]);
  for (const q of tmp) pts.push(q);
  const out = [], vEnd = this.vf;
  let sa = pts.length && pts[0].s != null ? pts[0].s : 0;
  const S = [sa];
  for (let i = 1; i < pts.length; i++) S.push(sa = sa + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  const sEnd = S[S.length - 1], len = Math.min(P.endCap, vEnd * P.endLen / 1000) / this.scale;  // taper length, units
  for (let i = 0; i < pts.length; i++) {
    const d = pts[i], idxStable = d === this.dense[this.nStable - 1];
    out.push(d.x, d.y, idxStable ? this.stable[this.stable.length - 1] : this._w(d, endFactor(this.c, len > 0 ? (sEnd - S[i]) / len : 1)));
  }
  return out;
};
Builder.prototype.finish = function () {
  const t = this.tail();
  const out = this.stable.slice(0, Math.max(0, this.stable.length - 3));
  for (let i = 0; i < t.length; i++) out.push(t[i]);
  this.done = true;
  return out;
};

// Start a stroke. settings: { size, pressureSensitivity, stabilization }; scale: screen px per unit.
export function begin(settings, scale) { return new Builder(settings, scale); }

// Run a whole recorded stroke [{x, y, p, t}] through the engine and return the final points.
export function build(samples, settings, scale) {
  const b = new Builder(settings, scale);
  for (const s of samples) b.add(s.x, s.y, s.p != null ? s.p : s.pr, s.t);
  return b.finish();
}

// ---------------------------------------------------------------- outline
const TAU = Math.PI * 2;
function circle(path, x, y, r) { path.moveTo(x + r, y); path.arc(x, y, r, 0, TAU); path.closePath(); }
function capsule(path, x0, y0, r0, x1, y1, r1) {
  const dx = x1 - x0, dy = y1 - y0, d = Math.hypot(dx, dy);
  if (d <= Math.abs(r0 - r1) + 1e-6) { if (r0 > r1) circle(path, x0, y0, r0); else circle(path, x1, y1, r1); return; }
  const th = Math.atan2(dy, dx), ph = Math.acos((r0 - r1) / d);
  path.moveTo(x1 + r1 * Math.cos(th - ph), y1 + r1 * Math.sin(th - ph));
  path.arc(x1, y1, r1, th - ph, th + ph);
  path.arc(x0, y0, r0, th + ph, th - ph + TAU);
  path.closePath();
}
const rad = (w) => Math.max(0.05, w / 2);

// Add the outline of points i0..i1 of p to `out` (anything with moveTo/arc/closePath: a Path2D or
// a CanvasRenderingContext2D). i0 = 0 includes the round start cap; segment k joins points k-1, k.
export function pathRange(p, i0, i1, out) {
  if (i0 <= 0 && p.length >= 3) circle(out, p[0], p[1], rad(p[2]));
  for (let i = Math.max(1, i0); i <= i1; i++) capsule(out, p[i * 3 - 3], p[i * 3 - 2], rad(p[i * 3 - 1]), p[i * 3], p[i * 3 + 1], rad(p[i * 3 + 2]));
  return out;
}

// Path2D (or any object with moveTo/arc/closePath) for a flat [x,y,w] array; fill 'nonzero'.
export function path(p, out) {
  out = out || new Path2D();
  const n = p.length / 3;
  if (n === 1) circle(out, p[0], p[1], rad(p[2]));
  for (let i = 1; i < n; i++) capsule(out, p[i * 3 - 3], p[i * 3 - 2], rad(p[i * 3 - 1]), p[i * 3], p[i * 3 + 1], rad(p[i * 3 + 2]));
  return out;
}

// SVG path data for the same outline as path(): circles and capsules made of arcs, all wound the
// same way, so the default fill-rule (nonzero) gives the stroke. `digits` = decimals (default 2).
export function toSVGPath(p, digits) {
  const m = Math.pow(10, digits == null ? 2 : digits);
  const f = (v) => { const r = Math.round(v * m) / m; return Object.is(r, -0) ? '0' : String(r); };
  const pt = (x, y) => f(x) + ' ' + f(y);
  const out = [];
  const circ = (x, y, r) => {
    out.push('M' + pt(x + r, y) + 'A' + f(r) + ' ' + f(r) + ' 0 1 1 ' + pt(x - r, y) + 'A' + f(r) + ' ' + f(r) + ' 0 1 1 ' + pt(x + r, y) + 'Z');
  };
  const n = p.length / 3;
  if (n === 1) circ(p[0], p[1], rad(p[2]));
  for (let i = 1; i < n; i++) {
    const x0 = p[i * 3 - 3], y0 = p[i * 3 - 2], r0 = rad(p[i * 3 - 1]), x1 = p[i * 3], y1 = p[i * 3 + 1], r1 = rad(p[i * 3 + 2]);
    const dx = x1 - x0, dy = y1 - y0, d = Math.hypot(dx, dy);
    if (d <= Math.abs(r0 - r1) + 1e-6) { if (r0 > r1) circ(x0, y0, r0); else circ(x1, y1, r1); continue; }
    const th = Math.atan2(dy, dx), ph = Math.acos((r0 - r1) / d);
    // end cap: arc of 2*ph around (x1, y1); start cap: the remaining 2*pi - 2*ph around (x0, y0)
    out.push('M' + pt(x1 + r1 * Math.cos(th - ph), y1 + r1 * Math.sin(th - ph)) +
      'A' + f(r1) + ' ' + f(r1) + ' 0 ' + (2 * ph > Math.PI ? 1 : 0) + ' 1 ' + pt(x1 + r1 * Math.cos(th + ph), y1 + r1 * Math.sin(th + ph)) +
      'L' + pt(x0 + r0 * Math.cos(th + ph), y0 + r0 * Math.sin(th + ph)) +
      'A' + f(r0) + ' ' + f(r0) + ' 0 ' + (2 * ph < Math.PI ? 1 : 0) + ' 1 ' + pt(x0 + r0 * Math.cos(th - ph), y0 + r0 * Math.sin(th - ph)) + 'Z');
  }
  return out.join('');
}

// Drop dense points that the capsule outline does not need (Douglas-Peucker on x, y and w/2),
// for compact storage. tol in units (default 0.02: about 45% of the points, visually identical).
export function compact(p, tol) {
  tol = tol == null ? 0.02 : tol;
  const n = p.length / 3; if (n <= 2) return p.slice();
  const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1;
  const st = [[0, n - 1]];
  while (st.length) {
    const [a, b] = st.pop(); if (b <= a + 1) continue;
    const ax = p[a * 3], ay = p[a * 3 + 1], aw = p[a * 3 + 2] / 2, bx = p[b * 3], by = p[b * 3 + 1], bw = p[b * 3 + 2] / 2;
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    let worst = -1, wi = -1;
    for (let i = a + 1; i < b; i++) {
      const x = p[i * 3], y = p[i * 3 + 1], w = p[i * 3 + 2] / 2;
      let u = L2 > 1e-12 ? ((x - ax) * dx + (y - ay) * dy) / L2 : 0; u = u < 0 ? 0 : u > 1 ? 1 : u;
      const e = Math.hypot(x - ax - dx * u, y - ay - dy * u) + Math.abs(w - (aw + (bw - aw) * u));
      if (e > worst) { worst = e; wi = i; }
    }
    if (worst > tol) { keep[wi] = 1; st.push([a, wi], [wi, b]); }
  }
  const out = []; for (let i = 0; i < n; i++) if (keep[i]) out.push(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
  return out;
}
