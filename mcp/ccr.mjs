// The Qoder host supplies one completed result per hook. Keep the durable reference in
// Tokenless's SQLite store so retention, cleanup and paging also apply to CCR originals.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  applyRetrieve, createContentStore, defaultConfig,
  storeLargeResults, storeOriginal,
} from './vendor/acp-kernel/dist/index.js';

import { countTokens } from './tokens.mjs';

export function project({ ref, tool, call, text, minTokens, measuredTokens }) {
  const message = {
    id: `result:${ref}`, role: 'tool', contentType: 'tool-result',
    toolName: tool, toolCallId: call, text,
  };
  const config = defaultConfig(100000, {
    ccr: { enabled: true, toolName: 'tokenless_expand_memory', minToolTokens: minTokens },
  });
  const { store, storedCount } = storeLargeResults({
    messages: [message], config, store: createContentStore(),
    // Only the private hook bridge supplies a count for this exact payload.
    countTokens: value => value === text && Number.isSafeInteger(measuredTokens) && measuredTokens > 0
      ? measuredTokens : countTokens(value),
    state: { messageRefs: { byRaw: { [message.id]: ref }, byRef: { [ref]: message.id } } },
  });
  if (!storedCount) return null;
  const { tokens, kind, head, hash } = store.byRef[ref];
  // The kernel slices by UTF-16 units. Omit a split surrogate at the ellipsis.
  return { tokens, kind, head: head.replace(/[\uD800-\uDBFF](?=…$)/u, ''), hash };
}

// Apply the kernel's data framing to exactly the requested window. The normal MCP
// structured result still carries the unmodified slice for clients reassembling text.
export function renderRetrieval(block) {
  const source = block.sources[0];
  const ref = block.blockId;
  const store = storeOriginal(createContentStore(), {
    ref, rawId: source.id, text: source.content, kind: block.metadata?.kind || 'tool output',
    tokens: countTokens(source.content), head: '',
  });
  const result = applyRetrieve({ store, ref });
  const next = source.truncated ? `\noffset=${source.offset} nextOffset=${source.nextOffset} / ${source.chars} chars` : '';
  return result.toolResultText + next;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const request = JSON.parse(readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify(project(request)));
}
