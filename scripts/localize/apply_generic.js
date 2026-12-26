const fs = require('fs');
const path = require('path');

// --- lexer (same as extract.js) ---
function scan(src) {
  const chunks = [];
  const n = src.length;
  let i = 0;
  const frames = [];
  const codeMode = () => frames.length === 0 || frames[frames.length - 1].type === 'expr';
  const regexAllowedAfter = /[\(\[\{,;:=!&|?+\-*%^~<>]|^$/;
  function lastSignificant() {
    let k = i - 1;
    while (k >= 0 && /\s/.test(src[k])) k--;
    return k >= 0 ? src[k] : '';
  }
  while (i < n) {
    if (codeMode()) {
      const c = src[i];
      if (c === '/' && src[i + 1] === '/') {
        const j = src.indexOf('\n', i);
        i = j === -1 ? n : j + 1;
        continue;
      }
      if (c === '/' && src[i + 1] === '*') {
        const j = src.indexOf('*/', i + 2);
        i = j === -1 ? n : j + 2;
        continue;
      }
      if (c === '/') {
        const prev = lastSignificant();
        const prevWord = src.slice(Math.max(0, i - 12), i).match(/([A-Za-z_$]+)\s*$/);
        const kw = prevWord ? prevWord[1] : '';
        const allowRegex = prev === '' || regexAllowedAfter.test(prev) || ['return', 'typeof', 'case', 'in', 'of', 'throw', 'else', 'do', 'yield', 'await', 'new', 'delete', 'void'].includes(kw);
        if (allowRegex) {
          i++;
          let inClass = false;
          while (i < n) {
            if (src[i] === '\\') { i += 2; continue; }
            if (src[i] === '[') inClass = true;
            else if (src[i] === ']') inClass = false;
            else if (src[i] === '/' && !inClass) { i++; break; }
            else if (src[i] === '\n') break;
            i++;
          }
          while (i < n && /[a-z]/i.test(src[i])) i++;
          continue;
        }
      }
      if (c === "'" || c === '"') {
        const quote = c;
        const start = i + 1;
        i++;
        while (i < n && src[i] !== quote) {
          if (src[i] === '\\') i += 2; else i++;
        }
        chunks.push({ start, end: i, type: 'string' });
        i++;
        continue;
      }
      if (c === '`') {
        frames.push({ type: 'tpl', quasiStart: i + 1 });
        i++;
        continue;
      }
      const top = frames[frames.length - 1];
      if (top && top.type === 'expr') {
        if (c === '{') { top.depth++; i++; continue; }
        if (c === '}') {
          if (top.depth === 0) {
            frames.pop();
            const tpl = frames[frames.length - 1];
            if (tpl && tpl.type === 'tpl') tpl.quasiStart = i + 1;
            i++;
            continue;
          }
          top.depth--;
          i++;
          continue;
        }
      }
      i++;
      continue;
    }
    const top = frames[frames.length - 1];
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '`') {
      chunks.push({ start: top.quasiStart, end: i, type: 'quasi' });
      frames.pop();
      i++;
      continue;
    }
    if (c === '$' && src[i + 1] === '{') {
      chunks.push({ start: top.quasiStart, end: i, type: 'quasi' });
      frames.push({ type: 'expr', depth: 0 });
      i += 2;
      continue;
    }
    i++;
  }
  return chunks;
}

const file = process.argv[2];
const src = fs.readFileSync(file, 'utf8');
const chunks = require(path.resolve(process.argv[3]));
const tr = require(path.resolve(process.argv[4]));
const map = new Map();
for (const c of chunks) {
  if (typeof tr[c.idx] !== 'string') throw new Error('Missing translation idx ' + c.idx);
  if (map.has(c.raw) && map.get(c.raw) !== tr[c.idx]) throw new Error('Conflicting duplicate raw idx ' + c.idx);
  map.set(c.raw, tr[c.idx]);
}
const cjk = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
const spans = scan(src).filter(ch => cjk.test(src.slice(ch.start, ch.end)));
let missing = new Map();
let replaced = 0;
const edits = [];
for (const ch of spans) {
  const raw = src.slice(ch.start, ch.end);
  if (!map.has(raw)) {
    missing.set(raw, (missing.get(raw) || 0) + 1);
    continue;
  }
  edits.push({ start: ch.start, end: ch.end, text: map.get(raw) });
  replaced++;
}
edits.sort((a, b) => b.start - a.start);
let out = src;
for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
fs.writeFileSync(file, out, 'utf8');
console.log('replaced:', replaced, 'missing unique:', missing.size);
for (const [k, v] of missing) console.log('MISSING x' + v + ':', JSON.stringify(k));
// residual CJK check outside comments/strings? just check whole text
const residualLines = out.split(/\r?\n/).map((l, i) => [i + 1, l]).filter(([, l]) => cjk.test(l));
console.log('lines still containing CJK:', residualLines.length);
for (const [ln, l] of residualLines.slice(0, 20)) console.log(ln + ': ' + l.slice(0, 140));
