// Correct-ish JS lexer to extract CJK-containing string literals and template quasi chunks.
const fs = require('fs');

function scan(src) {
  const chunks = [];
  const n = src.length;
  let i = 0;
  const frames = []; // {type:'tpl', quasiStart} | {type:'expr', depth}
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
          // scan regex literal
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
    // template text mode (top frame is tpl)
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
const chunks = scan(src);
const cjk = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
const map = new Map();
let cjkCount = 0;
for (const ch of chunks) {
  const raw = src.slice(ch.start, ch.end);
  if (!cjk.test(raw)) continue;
  cjkCount++;
  if (!map.has(raw)) map.set(raw, 0);
  map.set(raw, map.get(raw) + 1);
}
const out = [...map.entries()].map(([raw, count], idx) => ({ idx, count, raw }));
fs.writeFileSync(process.argv[3], JSON.stringify(out, null, 1), 'utf8');
console.log('total chunks:', chunks.length, 'cjk chunks:', cjkCount, 'unique:', out.length);
