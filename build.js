// Builds dist/ from src/ with no dependencies:  node build.js        (write dist/)
//                                                node build.js --check (exit 1 if dist/ is stale)
// src/*.js are ES modules. The build drops their import lines and `export` keywords, joins them
// in one scope and wraps the result as:
//   dist/<name>.js      classic script (IIFE), sets the global <Name>; also module.exports under CommonJS
//   dist/<name>.mjs     ES module (named exports + default export)
//   dist/<name>.min.js  the classic script with comments and whitespace removed (no renaming)
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = dirname(fileURLToPath(import.meta.url));
const SOURCES = ['name.js', 'brush.js', 'pad.js'];

export function build() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const nameSrc = readFileSync(join(ROOT, 'src/name.js'), 'utf8');
  const NAME = /NAME = '([^']+)'/.exec(nameSrc)[1], VERSION = /VERSION = '([^']+)'/.exec(nameSrc)[1];
  if (NAME !== pkg.name) throw new Error(`src/name.js NAME '${NAME}' != package.json name '${pkg.name}'`);
  if (VERSION !== pkg.version) throw new Error(`src/name.js VERSION '${VERSION}' != package.json version '${pkg.version}'`);
  const GLOBAL = NAME.replace(/(^|[-_])(\w)/g, (_, __, c) => c.toUpperCase());

  const names = [];
  let body = '';
  for (const f of SOURCES) {
    let src = readFileSync(join(ROOT, 'src', f), 'utf8').replace(/\r\n/g, '\n');
    src = src.replace(/^import [^;]+;\n/gm, '');
    src = src.replace(/^export (const|function|let) ([\w$]+)/gm, (_, kw, id) => { names.push(id); return kw + ' ' + id; });
    if (/^\s*export\b/m.test(src)) throw new Error(`unsupported export form in src/${f}`);
    body += `// ---- src/${f}\n` + src.trim() + '\n\n';
  }
  body = body.trimEnd() + '\n';
  const api = names.join(', ');
  const banner = `/*! ${NAME} ${VERSION} | MIT License | dependency-free handwriting ink for the web */\n`;
  const indent = (s) => s.split('\n').map((l) => (l ? '  ' + l : l)).join('\n');

  const mjs = banner + body + `\nexport { ${api} };\nexport default { ${api} };\n`;
  const iife = banner + `(function (root) {\n  'use strict';\n\n` + indent(body) +
    `\n  const API = { ${api} };\n` +
    `  if (typeof module === 'object' && module && module.exports) module.exports = API;\n` +
    `  if (root) root.${GLOBAL} = API;\n` +
    `})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);\n`;
  const min = banner + minify(iife.slice(banner.length));
  return { [`dist/${NAME}.js`]: iife, [`dist/${NAME}.mjs`]: mjs, [`dist/${NAME}.min.js`]: min };
}

// Comment and whitespace removal for this code base. Strings, template literals (without ${}) and
// regex literals are copied untouched; newlines are kept so automatic semicolon insertion and
// line-based error messages behave as in the source.
export function minify(src) {
  const out = [];
  let i = 0, line = '', lastSig = '';
  const isId = (c) => /[\w$]/.test(c);
  const regexOK = () => lastSig === '' || /[(,=:[!&|?{};+\-*%<>~^]$/.test(lastSig) || /\b(return|typeof|case|do|else|in|of)$/.test(lastSig);
  const push = (tok) => {
    if (line.endsWith(' ')) {
      const before = line[line.length - 2];
      const keep = before && ((isId(before) && isId(tok[0])) || (before === '+' && tok[0] === '+') || (before === '-' && tok[0] === '-'));
      if (!keep) line = line.slice(0, -1);
    }
    line += tok;
    lastSig = line.trimEnd();
  };
  while (i < src.length) {
    const c = src[i], d = src[i + 1];
    if (c === '\n') { if (line.trim()) out.push(line.trim()); line = ''; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { if (line && !line.endsWith(' ')) line += ' '; i++; continue; }
    if (c === '/' && d === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); if (e < 0) throw new Error('unclosed comment'); i = e + 2; if (line && !line.endsWith(' ')) line += ' '; continue; }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) { if (src[j] === '\\') j++; if (c === '`' && src[j] === '$' && src[j + 1] === '{') throw new Error('template expressions are not supported'); if (c !== '`' && src[j] === '\n') throw new Error('unterminated string'); j++; }
      push(src.slice(i, j + 1)); i = j + 1; continue;
    }
    if (c === '/' && regexOK()) {
      let j = i + 1, cls = false;
      while (j < src.length) { const ch = src[j]; if (ch === '\\') { j += 2; continue; } if (ch === '[') cls = true; else if (ch === ']') cls = false; else if (ch === '/' && !cls) break; else if (ch === '\n') throw new Error('bad regex at ' + i); j++; }
      j++; while (j < src.length && /[a-z]/.test(src[j])) j++;
      push(src.slice(i, j)); i = j; continue;
    }
    if (isId(c)) { let j = i; while (j < src.length && isId(src[j])) j++; push(src.slice(i, j)); i = j; continue; }
    push(c); i++;
  }
  if (line.trim()) out.push(line.trim());
  return out.join('\n') + '\n';
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const files = build();
  const check = process.argv.includes('--check');
  let stale = 0;
  if (!check) mkdirSync(join(ROOT, 'dist'), { recursive: true });
  for (const [f, text] of Object.entries(files)) {
    const p = join(ROOT, f);
    if (check) {
      const same = existsSync(p) && readFileSync(p, 'utf8') === text;
      if (!same) stale++;
      console.log((same ? 'ok     ' : 'STALE  ') + f);
    } else {
      writeFileSync(p, text);
      console.log(`wrote  ${f}  ${Buffer.byteLength(text)} bytes`);
    }
  }
  if (stale) { console.error(`${stale} file(s) differ from the sources: run node build.js`); process.exit(1); }
}
