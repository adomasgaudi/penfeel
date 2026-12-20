# Changelog

## 0.1.2

- Fix: fast curves could come out as straight-sided polygons. The pad took the newest sample twice (once from `pointerrawupdate`, once from `pointermove`), and two points on top of each other break the curve fit. The pad no longer takes it twice, and the engine ignores a repeated sample.

## 0.1.1

- Fix: the pad could flicker black while drawing in desktop Chromium. Low-latency canvases are now off unless `lowLatency: true` is passed.

## 0.1.0

- First version: stroke engine (`src/brush.js`), writing surface `attach()` (`src/pad.js`), dist builds (IIFE, ES module, minified IIFE), demo page and tests.
