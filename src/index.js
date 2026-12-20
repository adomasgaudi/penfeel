// Entry point for using the sources directly as ES modules (no build). dist/ holds the same API.
export { NAME, VERSION } from './name.js';
export { params, begin, build, pathRange, path, toSVGPath, compact } from './brush.js';
export { SIZES, defaults, attach } from './pad.js';
