# Changelog

## 0.1.1

- Fix: the pad could flicker black while drawing in desktop Chromium. Low-latency canvases are now off unless `lowLatency: true` is passed.

## 0.1.0

- First version: stroke engine (`src/brush.js`), writing surface `attach()` (`src/pad.js`), dist builds (IIFE, ES module, minified IIFE), demo page and tests.
