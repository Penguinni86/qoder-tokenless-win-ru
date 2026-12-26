// Offline estimate of ordinary tool text, not Qoder's billed usage. Counting
// rules and data format are shared with hooks/shared/token_count.py.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

export function legacyCount(text) {
  const cjk = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g)?.length ?? 0;
  return cjk + Math.ceil((text.length - cjk) / 4);
}

// The protected worker embeds the same counter and verified vocabulary. Keep
// this factory independent of filesystem paths and module-level bindings.
export function makeTokenCounter(readBytes, hash, fallback) {
  const sha256 = '59e4fa4efef0f94f47315ffc52e3ee0e6d5bce817b97fc53f49fd544b82f3372';
  const chunk = 4096;
  let ranks;
  function vocabulary() {
    if (ranks !== undefined) return ranks;
    ranks = null;
    try {
      const raw = readBytes();
      if (hash('sha256').update(raw).digest('hex') === sha256) {
        const table = new Map();
        // latin1 is a 1:1 byte view; no Unicode normalization, even for partial bytes.
        for (const key of raw.toString('latin1').split('\xff')) table.set(key, table.size);
        ranks = table;
      }
    } catch { /* older or incomplete installations retain the old estimator */ }
    return ranks;
  }

  const upper = String.raw`[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]`;
  const lower = String.raw`[\p{Ll}\p{Lm}\p{Lo}\p{M}]`;
  const pieces = new RegExp([
    String.raw`[^\r\n\p{L}\p{N}]?(?:${upper}*${lower}+|${upper}+${lower}*)(?:'(?:[sSſ]|[dD]|[mM]|[tT]|[lL][lL]|[vV][eE]|[rR][eE]))?`,
    String.raw`\p{N}{1,3}| ?[^\p{White_Space}\p{L}\p{N}]+[\r\n/]*`,
    String.raw`\p{White_Space}*[\r\n]+|\p{White_Space}+(?!\P{White_Space})|\p{White_Space}+`,
  ].join('|'), 'gu');

  function mergeCount(bytes, table) {
    const n = bytes.length;
    if (n === 1 || table.has(bytes)) return 1;
    // The min-heap orders possible merges by rank then position. The two
    // adjacent links are the only candidates affected by each merge.
    const right = new Uint16Array(n), left = new Int16Array(n), heap = [];
    for (let i = 0; i < n; i++) { right[i] = i + 1; left[i] = i - 1; }
    function offer(i) {
      if (i < 0 || right[i] === n) return;
      const rank = table.get(bytes.slice(i, right[right[i]]));
      if (rank === undefined) return;
      const value = rank * chunk + i;
      let at = heap.length;
      while (at && heap[(at - 1) >> 1] > value) {
        heap[at] = heap[(at - 1) >> 1];
        at = (at - 1) >> 1;
      }
      heap[at] = value;
    }
    for (let i = 0; i < n - 1; i++) offer(i);
    let count = n;
    while (heap.length) {
      const value = heap[0], last = heap.pop();
      if (heap.length) {
        let at = 0;
        while (2 * at + 1 < heap.length) {
          let child = 2 * at + 1;
          if (child + 1 < heap.length && heap[child + 1] < heap[child]) child++;
          if (last <= heap[child]) break;
          heap[at] = heap[child];
          at = child;
        }
        heap[at] = last;
      }
      const i = value % chunk, mid = right[i];
      if (mid === n) continue;
      const end = right[mid];
      if (table.get(bytes.slice(i, end)) !== Math.floor(value / chunk)) continue;
      right[i] = end;
      right[mid] = n;
      if (end < n) left[end] = i;
      count--;
      offer(left[i]);
      offer(i);
    }
    return count;
  }

  function countTokens(text) {
    if (!text) return 0;
    const table = vocabulary();
    if (!table) return fallback(text);
    const cache = new Map(); // transient; do not cache transcripts or replies
    let total = 0;
    for (const [piece] of text.matchAll(pieces)) {
      const raw = Buffer.from(piece).toString('latin1');
      for (let start = 0; start < raw.length; start += chunk) {
        const part = raw.slice(start, start + chunk);
        let amount = cache.get(part);
        if (amount === undefined) {
          amount = mergeCount(part, table);
          if (cache.size < 2048) cache.set(part, amount);
        }
        total += amount;
      }
    }
    return total;
  }

  return { countTokens, counterName: () => vocabulary() ? 'o200k-v1' : 'legacy-v1' };
}

export const { countTokens, counterName } = makeTokenCounter(
  () => readFileSync(new URL('./o200k.bin', import.meta.url)), createHash, legacyCount,
);
