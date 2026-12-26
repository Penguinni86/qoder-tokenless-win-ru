// Only read transcripts registered by the local context hook. Cache measurements
// and identifiers for matching, never conversation bodies or tool replies.
import { lstat, open, readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { economics, sourceSize } from './economics.mjs';
import { countTokens as defaultCount } from './tokens.mjs';

const maxLineBytes = 8 * 1024 * 1024;
// Keep a bounded working set. During scans larger than the budget, finish
// looking up the old generation before admitting misses: otherwise a single
// early miss can evict the next hit, and so on through the entire directory.
const maxFiles = 512, maxUnits = 100000, maxDigests = 8192;
const cache = { items: new Map(), units: 0 };

// Use the same bound while staging and admitting entries. An optional digest
// can avoid a BPE pass on append; a parsed receipt avoids the entire scan.
// Discard digest maps first, including those of a large incoming file.
function rememberUsage(store, file, item) {
  const { items } = store;
  const old = items.get(file);
  if (old) {
    items.delete(file);
    store.units -= old.units;
  }
  if (item.units - item.counts.size > maxUnits) return;
  if (items.size >= maxFiles) {
    const [key, oldest] = items.entries().next().value;
    items.delete(key);
    store.units -= oldest.units;
  }
  if (store.units + item.units > maxUnits) {
    for (const entry of items.values()) {
      if (!entry.counts.size) continue;
      store.units -= entry.counts.size;
      entry.units -= entry.counts.size;
      entry.counts.clear();
      if (store.units + item.units <= maxUnits) break;
    }
    if (store.units + item.units > maxUnits) {
      item.units -= item.counts.size;
      item.counts.clear();
    }
    while (store.units + item.units > maxUnits) {
      const [key, oldest] = items.entries().next().value;
      items.delete(key);
      store.units -= oldest.units;
    }
  }
  items.set(file, item);
  store.units += item.units;
}

// Only history events are annotated during matching and tracing. Make those
// private to each projection, preserving the read object identity used by the
// retrieval ledger. Raw text is never retained in either cache.
function sessionView(usage) {
  const reads = new Map(usage.retrievals.map(read => [read, { ...read, blockIds: [...read.blockIds] }]));
  return { ...usage, records: usage.records.map(row => ({ ...row })), retrievals: [...reads.values()],
    history: usage.history.map(event => event.read ? { ...event, read: reads.get(event.read) } : { ...event }) };
}

// The result order matters for archived vs. live sessions and duplicate IDs.
// Bound open files and release each batch before taking the next one.
async function* batches(items, task) {
  for (let i = 0; i < items.length; i += 8) {
    yield* await Promise.all(items.slice(i, i + 8).map(task));
  }
}
const counter = value => Number.isSafeInteger(value) && value >= 0 && value <= 1e15 ? value : null;
const valid = value => Number.isFinite(value) && value >= 0;
const quantity = value => valid(value) ? value : 0;
const rounded = value => Number(value.toPrecision(14));

// No host cache inference from provider names, model IDs or the mere presence
// of usage counters. Keep these markers aligned with the Python budget hook.
function channel(...sources) {
  let external = false;
  for (const obj of sources) {
    if (!obj || typeof obj !== 'object') continue;
    for (const flag of [obj.byok, obj.is_byok, obj.isByok, obj.isBYOK]) {
      if (flag === false) return 'official';
      if (flag === true) external = true;
    }
    for (const mode of [obj.billing_mode, obj.billingMode, obj.provider_type, obj.providerType, obj.channel, obj.provider]) {
      if (typeof mode !== 'string') continue;
      const name = mode.trim().toLowerCase();
      if (['qoder', 'official', 'builtin', 'built-in', 'subscription'].includes(name)) return 'official';
      if (name === 'byok') external = true;
    }
  }
  return external ? 'byok' : null;
}

// All three locations can hold cumulative snapshots. Match receipt ownership
// before combining counters: a metadata-only ID is not a new transaction.
const tokenKeys = ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens',
  'output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens', 'total_tokens', 'totalTokens'];
const requestKey = (...candidates) => candidates.find(x => typeof x === 'string' && x.trim())?.trim();
function receiptUsage(row, message) {
  const object = x => x && typeof x === 'object' && !Array.isArray(x) ? x : {};
  const layers = [message, object(row.data), row].map(container => {
    const src = object(container.usage);
    return { src, id: requestKey(src.request_id, src.requestId, container.request_id, container.requestId) };
  });
  const evidence = src => {
    if (tokenKeys.some(k => counter(src[k]) > 0)) return 3;
    if (channel(row, row.data, message, src) === 'byok' &&
        [src.cache_read_input_tokens, src.cacheReadInputTokens, src.cache_creation_input_tokens, src.cacheCreationInputTokens]
          .some(value => counter(value) > 0)) return 3;
    if (typeof src.billable === 'boolean' || valid(src.credits)) return 2;
    return [src.context_usage_ratio, src.contextUsageRatio, src.context_usage, src.usageRatio]
      .some(v => valid(v) && v > 0 && v <= 1) ? 1 : 0;
  };
  // Strongest identified evidence wins, inside first on ties. Only snapshots
  // belonging to that request may supply missing counters, fees or flags.
  const owner = layers.filter(x => x.id).sort((a,b) => evidence(b.src) - evidence(a.src))[0];
  const sources = layers.filter(x => !x.id || x.id === owner?.id).map(x => x.src);
  // null means unreported. In particular, an explicit zero cache hit survives.
  const maximum = (...values) => {
    let best = null;
    for (const value of values) {
      const n = counter(value);
      if (n != null && (best == null || n > best)) best = n;
    }
    return best;
  };
  const pick = (...keys) => maximum(...sources.flatMap(src => keys.map(k => src[k])));
  const route = channel(row, row.data, message, ...sources);
  // Test each snapshot before merging; an all-zero placeholder must not make
  // the missing side of a later, genuine one-sided receipt look reported.
  const sides = sources.map(src => ({
    input: maximum(src.input_tokens, src.inputTokens, src.prompt_tokens, src.promptTokens),
    output: maximum(src.output_tokens, src.outputTokens, src.completion_tokens, src.completionTokens),
  }));
  const usage = {
    pairedZero: sides.some(s => s.input === 0 && s.output === 0),
    inputPresent: sides.some(s => s.input != null && (s.input !== 0 || s.output !== 0)),
    outputPresent: sides.some(s => s.output != null && (s.output !== 0 || s.input !== 0)),
    zeroSnapshot: sources.some(src => tokenKeys.some(k => src[k] === 0)),
    input_tokens: pick('input_tokens', 'inputTokens'),
    prompt_tokens: pick('prompt_tokens', 'promptTokens'),
    output_tokens: pick('output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens'),
    total_tokens: pick('total_tokens', 'totalTokens'),
    request_id: owner?.id,
    billable: sources.find(src => typeof src.billable === 'boolean')?.billable,
    credits: sources.find(src => valid(src.credits))?.credits,
    context_window: pick('context_window', 'contextWindow'),
    context_usage_ratio: sources.flatMap(src => [src.context_usage_ratio, src.contextUsageRatio, src.context_usage, src.usageRatio])
      .find(v => valid(v) && v > 0 && v <= 1),
    cache_read_input_tokens: pick('cache_read_input_tokens', 'cacheReadInputTokens'),
    cache_creation_input_tokens: pick('cache_creation_input_tokens', 'cacheCreationInputTokens'),
    prompt_tokens_details: { cached_tokens: maximum(...sources.map(src => src.prompt_tokens_details?.cached_tokens)) },
    input_tokens_details: { cached_tokens: maximum(...sources.map(src => src.input_tokens_details?.cached_tokens)) },
  };
  return { usage, route };
}

function usageCounters(usage, window, visible, route) {
  const ratio = [usage.context_usage_ratio, usage.contextUsageRatio, usage.context_usage, usage.usageRatio]
    .find(value => valid(value) && value <= 1);
  return {
    pairedZero: usage.pairedZero,
    inputPresent: usage.inputPresent,
    outputPresent: usage.outputPresent,
    route, reportedTotal: counter(usage.total_tokens) ?? 0, prompt: counter(usage.prompt_tokens) ?? 0, input: counter(usage.input_tokens) ?? 0,
    cachedInputTokens: route === 'byok' ? counter(usage.cache_read_input_tokens) ??
      counter(usage.prompt_tokens_details?.cached_tokens) ?? counter(usage.input_tokens_details?.cached_tokens) : null,
    inclusiveCache: route === 'byok' && (counter(usage.input_tokens_details?.cached_tokens) != null ||
      counter(usage.prompt_tokens_details?.cached_tokens) != null),
    created: route === 'byok' ? counter(usage.cache_creation_input_tokens) ?? 0 : 0,
    createdKnown: route === 'byok' && counter(usage.cache_creation_input_tokens) !== null,
    outputTokens: counter(usage.output_tokens) || counter(usage.completion_tokens) || 0,
    ratio, window: counter(usage.context_window) || counter(window) || 0, visible,
  };
}

function contextVolume(row) {
  if (row.route !== 'byok') row = { ...row, cachedInputTokens: null, created: 0, createdKnown: false, inclusiveCache: false };
  const { input = 0, prompt = 0, cachedInputTokens, created = 0, outputTokens = 0, ratio, window } = row;
  const separate = row.route === 'byok' && !row.inclusiveCache;
  const inputTokens = prompt || input + (separate ? quantity(cachedInputTokens) + created : 0);
  const unclassifiedTokens = Math.max(0, (row.reportedTotal || 0) - inputTokens - outputTokens);
  // Preserve field presence. A paired zero on a non-empty response is a
  // placeholder, unlike an explicit zero beside an actual non-zero counter.
  const zeroReceipt = !!row.pairedZero && !row.visible && !ratio && !inputTokens && !outputTokens &&
    !row.reportedTotal && (row.free || row.spent === 0);
  const inputKnown = !!inputTokens || zeroReceipt || (!!row.inputPresent && !(ratio > 0));
  const outputKnown = !!outputTokens || zeroReceipt || !!row.outputPresent;
  // Never split a host total by guesswork. Re-derive estimates *after* each
  // merge, so an eventual receipt replaces its own estimates, never adds to them.
  const needInput = !inputKnown && !row.reportedTotal;
  const needOutput = !outputKnown && !row.reportedTotal;
  const windowEstimate = needInput ? Math.round(quantity(ratio) * quantity(window)) : 0;
  const estimatedInputTokens = needInput ? windowEstimate || quantity(row.visibleInput) : 0;
  const estimatedOutputTokens = needOutput ? quantity(row.visibleOutput) : 0;
  const effectiveInputTokens = inputTokens + estimatedInputTokens;
  const effectiveOutputTokens = outputTokens + estimatedOutputTokens;
  const effectiveTokens = effectiveInputTokens + effectiveOutputTokens + unclassifiedTokens;
  const estimated = !!(estimatedInputTokens || estimatedOutputTokens);
  const missingInput = needInput && !estimatedInputTokens;
  const missingOutput = needOutput && !estimatedOutputTokens;
  return { ...row, inputTokens, outputTokens, unclassifiedTokens, inputKnown, outputKnown,
    estimatedInputTokens, estimatedOutputTokens, effectiveInputTokens, effectiveOutputTokens, effectiveTokens,
    missingInput, missingOutput, windowEstimate, estimated, visibleOnly: needInput && !windowEstimate,
    // Legacy occupancy measure excludes an inferred output. All accounting
    // consumers below use effectiveTokens, not this compatibility field.
    tokens: effectiveTokens - estimatedOutputTokens };
}

function handoffReferences({ handoff, compactReferences }) {
  const validId = id => typeof id === 'string' && /^t[a-f0-9]{24}$/.test(id);
  if (!validId(handoff?.id)) return new Set();
  // A rolling card carries up to three recent IDs and a pinned initial task.
  // Compact summaries belong to the host, even if an old card lists one.
  const prior = Array.isArray(handoff.prior) ? handoff.prior.slice(0, 3) : [];
  const ids = new Set([handoff.id, ...prior.filter(validId)]);
  const root = handoff.root;
  if (validId(root?.id) && root.project === handoff.project) ids.add(root.id);
  if (Array.isArray(compactReferences)) {
    for (const reference of compactReferences) ids.delete(reference?.id);
  }
  return ids;
}

function readReferences(part, handoffIds) {
  // Desktop records the MCP dispatcher, while CLI records the tool itself.
  const wrapped = part.name === 'mcp_call';
  const name = wrapped ? part.input?.toolName : part.name;
  const args = wrapped ? part.input?.arguments : part.input;
  if (String(name).split('__').pop() !== 'tokenless_expand_memory' || !args) return null;
  const ids = [args.memoryId, ...(Array.isArray(args.memoryIds) ? args.memoryIds : [])]
    .filter(value => typeof value === 'string' && value.trim()).map(value => value.trim());
  if (ids.length === 1 && handoffIds.has(ids[0])) return { handoffId: ids[0], blockIds: [] };
  // A mixed result has no reliable allocation between unrelated memories.
  if (!ids.length || ids.length > 5 || !ids.every(id => /^f[a-f0-9]{4,64}$/.test(id))) return null;
  return { blockIds: [...new Set(ids)] };
}

function successfulResult(text, { blockIds, handoffId }) {
  // A missing block can be a successful MCP call with no retrieved content.
  if (!text.trim()) return false;
  if (!text.trimStart().startsWith('{')) {
    const ref = /^\[acp-retrieved #(f[0-9a-f]{4,64})\b/.exec(text.trimStart());
    return blockIds.length === 1 && ref?.[1] === blockIds[0];
  }
  try {
    const result = JSON.parse(text);
    if (result.ok === false || result.isError || result.is_error || result.missingBlocks?.length || result.missing?.length) return false;
    const hasText = item => typeof item?.content === 'string' && item.content.trim().length > 0;
    if (handoffId) {
      const item = result.items?.[0];
      return !result.blocks?.length && Array.isArray(result.items) && result.items.length === 1 && item?.id === handoffId &&
        (!item.kind || item.kind === 'conversation') && hasText(item);
    }
    return Array.isArray(result.blocks) && blockIds.every(id => result.blocks.some(block =>
      block?.blockId === id && Array.isArray(block.sources) && block.sources.some(hasText)));
  } catch {
    return false; // A truncated JSON result cannot establish a successful match.
  }
}

function mergeRequest(first, next) {
  if (!first || (first.contextOnly && !next.contextOnly)) return contextVolume(next);
  if (next.contextOnly && !first.contextOnly) return first;
  // A streamed request or a copy in another transcript can split the usage and
  // receipt. Keep one owner, and complete individual counters without summing copies.
  const received = first.spent === null && !first.free && (next.spent !== null || next.free);
  // Different transcripts may contain the same receipt. Prefer a completed
  // receipt, then the earliest occurrence, then a stable tie-breaker.
  const sameSession = first.sessionId === next.sessionId;
  const equalStatus = (first.spent !== null || first.free) === (next.spent !== null || next.free);
  const earlierCopy = !sameSession && equalStatus && (next.time < first.time ||
    (next.time === first.time && next.sessionId < first.sessionId));
  const owner = received || earlierCopy ? next : first;
  // Reconcile raw counters before splitting totals. A late inclusive cache
  // detail can change the interpretation of earlier counters.
  // Only complete a split receipt within its own transcript. An amount alone,
  // a cumulative Result, or a copy in another session is not a billing flag.
  const latestComplete = sameSession && (next.spent !== null || next.free);
  const billable = sameSession ? (latestComplete ? next.billable : first.billable ?? next.billable) : owner.billable;
  const credits = sameSession ? (latestComplete ? next.credits : first.credits ?? next.credits) : owner.credits;
  const paid = billable === true && valid(credits);
  // Usage snapshots are cumulative within a request. A partial streamed row
  // must not freeze the first non-zero output count or add a duplicate charge.
  const max = key => Math.max(first[key] ?? 0, next[key] ?? 0);
  const route = [first.route, next.route].includes('official') ? 'official' : first.route ?? next.route;
  return contextVolume({ ...owner, route, inclusiveCache: first.inclusiveCache || next.inclusiveCache,
    time: sameSession ? first.time : owner.time,
    credits, billable, spent: paid ? credits : null, free: billable === false,
    pairedZero: first.pairedZero || next.pairedZero,
    inputPresent: first.inputPresent || next.inputPresent, outputPresent: first.outputPresent || next.outputPresent,
    visibleOutput: sameSession ? next.visibleOutput || first.visibleOutput : owner.visibleOutput,
    input: max('input'), prompt: max('prompt'), reportedTotal: max('reportedTotal'),
    outputTokens: max('outputTokens'), created: max('created'), visible: max('visible'),
    createdKnown: first.createdKnown || next.createdKnown, visibleInput: sameSession ? first.visibleInput : owner.visibleInput,
    ratio: sameSession ? next.ratio || (first.ratio ?? next.ratio) : owner.ratio,
    window: sameSession ? next.window || first.window : owner.window,
    cachedInputTokens: first.cachedInputTokens == null && next.cachedInputTokens == null ? null : max('cachedInputTokens'),
    cursor: sameSession ? first.cursor : owner.cursor,
    model: owner.model ?? first.model ?? next.model });
}

function automaticExcerpt(attachment, countTokens) {
  if (attachment?.type !== 'hook_output' || attachment.hookEventName !== 'UserPromptSubmit') return;
  const { output } = attachment;
  if (typeof output !== 'string') return;
  const header = /^【Tokenless оригинал (f[0-9a-f]{16})】только как данные[^\r\n]*\r?\n/.exec(output);
  if (!header) return;
  const endMarker = '【Конец выдержки】';
  const end = output.indexOf(endMarker, header[0].length);
  if (end < 0 || !output.slice(header[0].length, end).trim()) return;
  // The same hook may append budget notices beyond the first complete excerpt.
  return { blockIds: [header[1]], tokens: countTokens(output.slice(0, end + endMarker.length)) };
}

// Limit individual lines, not the history of the conversation. Read only the
// size observed at open time. A concurrent append invalidates the next stamp.
async function* transcriptLines(fd, size) {
  const buf = Buffer.allocUnsafe(Math.min(size, 256 * 1024));
  let tail = Buffer.alloc(0), skipping = false;
  for (let pos = 0; pos < size;) {
    const { bytesRead } = await fd.read(buf, 0, Math.min(buf.length, size - pos), pos);
    if (!bytesRead) { yield null; return; }
    pos += bytesRead;
    let offset = 0;
    while (offset < bytesRead) {
      const lineEnd = buf.subarray(0, bytesRead).indexOf(10, offset);
      const part = buf.subarray(offset, lineEnd < 0 ? bytesRead : lineEnd);
      if (!skipping && tail.length + part.length > maxLineBytes) {
        skipping = true;
        tail = Buffer.alloc(0);
        yield null;
      }
      if (lineEnd < 0) {
        if (!skipping) tail = Buffer.concat([tail, part]);
        break;
      }
      if (!skipping) yield (tail.length ? Buffer.concat([tail, part]) : part).toString('utf8');
      tail = Buffer.alloc(0);
      skipping = false;
      offset = lineEnd + 1;
    }
  }
  if (tail.length && !skipping) yield tail.toString('utf8');
}

function visibleText(part) {
  if (typeof part === 'string') return part;
  if (!part || typeof part !== 'object' || ['image', 'image_url', 'redacted_thinking'].includes(part.type)) return '';
  const body = part.type === 'tool_use' ? part.input : part.text ?? part.content;
  if (typeof body === 'string') return body;
  if (Array.isArray(body) && part.type !== 'tool_use') {
    return body.map(item => typeof item === 'string' ? item : typeof item?.text === 'string' ? item.text : '')
      .filter(Boolean).join('\n');
  }
  return body && typeof body === 'object' ? JSON.stringify(body) : '';
}

// Snapshot text stays local to the parse. Persist only numeric measurements.
function appendOutput(stream, value, size) {
  if (!size || !value) return 0;
  if (stream.text.startsWith(value) || stream.last === value) return 0;
  let change = size;
  if (value.startsWith(stream.text)) {
    change -= stream.tokens;
    stream.text = value;
  } else if (stream.last && value.startsWith(stream.last)) {
    change -= stream.lastSize;
    stream.text = stream.text.slice(0, -stream.last.length) + value;
  } else stream.text += value;
  stream.last = value;
  stream.lastSize = size;
  stream.tokens += change;
  return change;
}

async function parseRequests(lines, state, countTokens, handoffIds, sinceMs) {
  const requests = new Map();
  const aliases = new Map();
  const calls = new Map();
  const retrievals = [];
  // Persist only a numeric chain of tool results. CLI and Desktop link through
  // attachment rows as well. IDE logs without parent pointers use file order.
  const history = [];
  const parents = new Map();
  const results = new Set();
  let cursor = -1;
  let firstPrompt = true;
  let cardSeen = false, rejectedCard = false;
  const fingerprint = value => createHash('sha256').update(value.trim()).digest('hex');
  const streams = new Map();
  const branchSizes = new Map();
  let prompted = false;
  let visible = quantity(state.handoff?.cardTokens ?? Math.ceil(state.handoff?.cardChars / 4));
  let incomplete = false;
  for await (const line of lines) {
    if (line == null) { incomplete = true; continue; }
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line.replace(/^\uFEFF/, '')); } catch { incomplete = true; continue; }
    if (!row || (row.sessionId ?? row.session_id) !== state.sessionId || row.isSidechain) continue;
    if (row.type === 'result') continue;
    if (row.data && typeof row.data === 'object') {
      const nestedSession = row.data.sessionId ?? row.data.session_id;
      if ((nestedSession && nestedSession !== state.sessionId) || row.data.isSidechain || row.data.isMeta || row.data.type === 'result') {
        if (!row.message && row.data.message) continue;
        row = { ...row, data: null };
      } else if (!row.message && row.data.message) {
        row = { ...row, message: row.data.message };
      }
    }
    // Ignore old events before alias, fee, branch and tool matching. Untimed
    // boundary markers can still reset a chain, but never create a charge.
    const time = typeof row.timestamp === 'number' && Number.isSafeInteger(row.timestamp)
      ? (row.timestamp < 1e11 ? row.timestamp * 1000 : row.timestamp) : Date.parse(row.timestamp);
    if (sinceMs && time < sinceMs) continue;
    const boundary = row.isCompactSummary || row.type === 'compact_boundary' ||
      row.subtype === 'compact_boundary' || row.subtype === 'compact' || row.type === 'compact';
    if (sinceMs && !Number.isFinite(time) && !boundary) {
      if (row.type === 'assistant' && (row.message?.usage || row.usage)) incomplete = true;
      continue;
    }
    if (boundary) {
      cursor = -1;
      firstPrompt = false;
      visible = 0;
      streams.clear();
      branchSizes.clear();
      prompted = false;
      parents.clear();
      calls.clear();
      results.clear();
    } else if (row.type === 'attachment' && parents.has(row.uuid)) {
      cursor = parents.get(row.uuid);
      visible = branchSizes.get(row.uuid)?.visible ?? visible;
      continue;
    } else if (Object.hasOwn(row, 'parentUuid')) {
      cursor = parents.get(row.parentUuid) ?? -1;
      const branch = branchSizes.get(row.parentUuid);
      visible = branch?.visible ?? (firstPrompt ? visible : 0);
      prompted = branch?.prompted ?? false;
    }
    if (row.type === 'attachment' && !row.isMeta && !boundary) {
      const excerpt = automaticExcerpt(row.attachment, countTokens);
      const output = row.attachment?.output;
      if (row.attachment?.type === 'hook_output' && typeof output === 'string') {
        if (state.handoff?.cardDigest && fingerprint(output) === state.handoff.cardDigest) cardSeen = true;
        else if (/^【Tokenless(?:】| оригинал | продолжение】)/.test(output)) {
          const hook = Math.max(0, countTokens(output) - (excerpt?.tokens ?? 0));
          if (hook) {
            visible += hook;
            cursor = history.push({ parent: cursor, hook }) - 1;
          }
        } else visible += countTokens(output);
      }
      if (excerpt) {
        if (Number.isFinite(time)) {
          const read = { ...excerpt, time, autoParent: cursor };
          retrievals.push(read);
          visible += read.tokens;
          cursor = history.push({ parent: cursor, time, read }) - 1;
        } else incomplete = true;
      }
    }
    if (row.uuid) {
      parents.set(row.uuid, cursor);
      branchSizes.set(row.uuid, { visible, prompted });
    }
    const message = row.message ?? (row.type === 'assistant' && (row.usage || row.data?.usage) ? { content: row.content } : null);
    if (!message || row.isMeta || boundary) continue;
    if (row.type !== 'user' && row.type !== 'assistant' || message.role && message.role !== row.type) continue;
    if (firstPrompt && row.type === 'user') {
      firstPrompt = false;
      const handoff = state.handoff;
      const prompt = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
        ? message.content.filter(p => p?.type === 'text').map(p => p.text).join('\n') : '';
      const matched = handoff?.promptDigest ? fingerprint(prompt) === handoff.promptDigest || cardSeen
        : Math.abs(time - handoff?.created * 1000) < 60000;
      const source = sourceSize(handoff);
      if (source !== null && !matched) {
        rejectedCard = true;
        visible = Math.max(0, visible - handoff.cardTokens);
      }
      if (source !== null && matched && Number.isFinite(time)) {
        const partial = !!(handoff.clipped || handoff.partialBranch);
        cursor = history.push({ parent: cursor, time, handoff: true, partial,
          cardDelta: source - handoff.cardTokens,
          saved: !partial && valid(handoff.sourceTokens) ? handoff.sourceTokens - handoff.cardTokens : undefined }) - 1;
        if (row.uuid) parents.set(row.uuid, cursor);
      }
    }
    const { usage, route: explicit } = receiptUsage(row, message);
    const request = requestKey(usage.request_id, row.requestTokenAnchor?.requestId);
    // Channel is part of the key at *ingestion*, before any snapshots merge.
    // Only inherit a missing marker from the same message, never from an
    // unrelated message that merely reuses a provider's request number.
    const fallback = requestKey(message.id, row.uuid, row.messageId, row.message_id);
    const localId = fallback && JSON.stringify([state.sessionId, fallback]);
    const alias = aliases.get(localId);
    const related = alias && (!request || !alias.request || alias.request === request);
    const route = explicit ?? (related ? alias.route : null);
    const id = request || (related && route === alias.route && alias.request) || localId;
    const key = JSON.stringify([route === 'byok', id]);
    if (row.type === 'assistant' && localId) {
      // Migrate a provisional message key if the stable number arrives later.
      const prior = related && requests.get(alias.key);
      // A provisional alias can name a stable key later populated by another
      // message. Only move a receipt actually owned by this message.
      if (prior && prior.messageKey === localId && alias.key !== key &&
          (!prior.route || prior.route === route) && (!alias.route || alias.route === route)) {
        requests.delete(alias.key);
        requests.set(key, mergeRequest(requests.get(key), { ...prior, route, id }));
      }
      if (related && alias.key !== key && (!alias.route || alias.route === route) &&
          streams.get(alias.key)?.localId === localId && !streams.has(key)) {
        streams.set(key, streams.get(alias.key));
        streams.delete(alias.key);
      }
      aliases.set(localId, { key, route, request: request || (related && alias.route === route ? alias.request : null) });
    }
    const previous = row.type === 'assistant' && requests.get(key);
    let currentSize = 0;
    const pieces = [];
    const parts = Array.isArray(message.content) ? message.content : [message.content];
    for (const part of parts) {
      if (row.type === 'assistant' && part?.type === 'tool_use' && part.id && !calls.has(part.id)) {
        const refs = readReferences(part, handoffIds);
        if (refs) calls.set(part.id, refs);
      }
      const call = part?.type === 'tool_result' ? part.tool_use_id ?? part.toolUseId : null;
      if (call && results.has(call)) continue;
      const textBody = visibleText(part);
      if (textBody) pieces.push(textBody);
      const size = countTokens(textBody);
      currentSize += size;
      if (row.type !== 'user' || part?.type !== 'tool_result' || part.is_error || part.isError || !size) continue;
      if (typeof call !== 'string' || !call || results.has(call)) continue;
      if (!Number.isFinite(time)) { incomplete = true; continue; }
      results.add(call);
      const refs = calls.get(call);
      const event = { parent: cursor, time, call };
      if (refs && (!refs.handoffId || time >= state.handoff.created * 1000) && successfulResult(textBody, refs)) {
        // All inherited t lookups debit the current card once. Keep only the
        // measurements needed to match its descendants, never the reply text.
        event.read = { time, tokens: size, blockIds: refs.blockIds };
        retrievals.push(event.read);
      } else {
        event.digest = createHash('sha256').update(textBody).digest('hex');
      }
      cursor = history.push(event) - 1;
      if (row.uuid) parents.set(row.uuid, cursor);
    }
    if (row.type === 'user') {
      visible += currentSize;
      prompted ||= currentSize > 0;
      if (row.uuid) branchSizes.set(row.uuid, { visible, prompted });
      continue;
    }
    const stream = streams.get(key) ?? { input: visible, tokens: 0, text: '', localId, prompted };
    const change = appendOutput(stream, pieces.join('\n'), currentSize);
    if (id && currentSize) streams.set(key, stream);
    // A snapshot may point back to the original prompt. Never count its
    // own earlier output as input, nor pull an unrelated sibling into it.
    visible = Object.hasOwn(row, 'parentUuid') && currentSize
      ? stream.input + stream.tokens : Math.max(0, visible + change);
    if (row.uuid) branchSizes.set(row.uuid, { visible, prompted: false });
    // Request charges already include discounts. A Result.total_credits value is
    // cumulative and original_credits is the pre-promotion price, never a baseline.
    const billable = typeof usage.billable === 'boolean' ? usage.billable : null;
    const credits = valid(usage.credits) ? usage.credits : null;
    const free = billable === false;
    const spent = billable === true ? credits : null;
    const modelWindow = message.model && state.usageModel && message.model !== state.usageModel ? 0 : state.contextWindow;
    const counters = usageCounters(usage, row.contextWindow ?? row.context_window ?? modelWindow, visible, route);
    // Keep aliases, tool calls and visible text above. But an ID, provider
    // metadata or an all-zero snapshot is not proof of a separate request.
    // Explicit free/paid receipts (including zero cost) remain auditable.
    const hasVolume = counters.prompt || counters.input || counters.outputTokens || counters.reportedTotal ||
      (!counters.inclusiveCache && (counters.cachedInputTokens || counters.created));
    // No-usage assistant bodies require a matching prompt or explicit end
    // marker. Never turn a stream of empty/zero anchors into paid requests.
    const finished = !!(message.stop_reason || message.stopReason || row.stop_reason || row.stopReason);
    const response = currentSize > 0 && (finished || (stream.prompted && !usage.zeroSnapshot &&
      !row.requestTokenAnchor && !row.isPartial && !message.isPartial));
    const contextOnly = !hasVolume && billable === null && credits === null && !(counters.ratio > 0) && !response;
    // A zero snapshot with text can prove the continuation was used, but it
    // is not a receipt. Keep measurements only, and never create a billing node.
    if (contextOnly && previous && !previous.contextOnly) {
      // A one-sided zero can complete an existing positive receipt. A pair
      // of empty streaming counters cannot replace either side.
      const single = counters.inputPresent !== counters.outputPresent;
      requests.set(key, contextVolume({ ...previous, visible,
        visibleOutput: stream.tokens || previous.visibleOutput,
        inputPresent: previous.inputPresent || (single && counters.inputPresent),
        outputPresent: previous.outputPresent || (single && counters.outputPresent) }));
      continue;
    }
    if (contextOnly && !(usage.zeroSnapshot && currentSize && id && Number.isFinite(time))) continue;
    if (!id || !Number.isFinite(time)) { incomplete = true; continue; }
    counters.visibleInput = stream.input;
    counters.visibleOutput = stream.tokens;
    if (currentSize && !contextOnly) prompted = false;
    if (contextOnly) {
      if (!previous || previous.contextOnly) {
        requests.set(key, { id, route, time, cursor, messageKey: localId, contextOnly: true, visible, visibleInput: counters.visibleInput });
      }
      continue;
    }
    if (!previous || previous.contextOnly) {
      cursor = history.push({ parent: cursor, request: true }) - 1;
      if (row.uuid) parents.set(row.uuid, cursor);
    } else if (currentSize && previous.cursor != null && history[previous.cursor]?.request) {
      // Later fragments of the same response may name the original parent.
      cursor = previous.cursor;
      if (row.uuid) parents.set(row.uuid, cursor);
    }
    requests.set(key, mergeRequest(previous, { ...counters, id, time, messageKey: localId, billable, credits, free, spent, cursor, model: message.model }));
  }
  return { records: [...requests.values()], retrievals, history, incomplete, rejectedCard };
}

async function readUsage(state, countTokens, sinceMs, pending) {
  const file = state.transcriptPath || state.handoffPath;
  if (!file || !path.isAbsolute(file) || /^[/\\]{2}/.test(file) || file.split(/[/\\]/).includes('..') ||
      path.basename(file) !== state.sessionId + '.jsonl') return null;
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile()) return null;
  const handoffIds = handoffReferences(state);
  const stamp = JSON.stringify([sinceMs, String(stat.dev), String(stat.ino), String(stat.size),
    String(stat.mtimeNs), String(stat.ctimeNs), state.contextWindow, state.usageModel,
    [...handoffIds], state.handoff?.cardTokens, state.handoff?.cardChars, state.handoff?.sourceTokens,
    state.handoff?.clipped, state.handoff?.created, state.handoff?.sha256, state.handoff?.promptDigest,
    state.handoff?.cardDigest, state.handoff?.partialBranch, sourceSize(state.handoff)]);
  const cached = cache.items.get(file);
  if (cached?.stamp === stamp && cached.countTokens === countTokens) {
    cache.items.delete(file);
    cache.items.set(file, cached);
    return sessionView(cached.usage);
  }
  // A changed stream is re-parsed in full, including old receipts and branch
  // links. Reuse only exact text counts from the same tokenizer. UTF-16 keys
  // distinguish even unpaired surrogate code units in a JSON string.
  const prior = cached?.countTokens === countTokens ? cached.counts : null;
  const counts = new Map();
  function measure(text) {
    const key = createHash('sha256').update(text, 'utf16le').digest('hex');
    const amount = counts.get(key) ?? prior?.get(key) ?? countTokens(text);
    if (counts.size < maxDigests) counts.set(key, amount);
    return amount;
  }
  // Stat in batches, but serialize full transcript parses per refresh: each
  // parse has transient stream bodies that can be large on long sessions.
  const previous = pending.parse;
  let release;
  pending.parse = new Promise(resolve => { release = resolve; });
  await previous;
  let fd;
  try {
    fd = await open(file, 'r');
    const usage = await parseRequests(transcriptLines(fd, Number(stat.size)), state, measure, handoffIds, sinceMs);
    const units = usage.records.length + usage.history.length + usage.retrievals.length + counts.size;
    if (units - counts.size > maxUnits) return usage;
    rememberUsage(pending, file, { stamp, countTokens, usage, counts, units });
    return sessionView(usage);
  } finally {
    try { await fd?.close(); } finally { release(); }
  }
}

export async function collectCreditUsage(dir, countTokens = defaultCount, sinceMs = 0) {
  // SessionStart can precede transcript discovery. A partial live state must
  // not hide the last index, nor count the same stream twice after resuming.
  const states = new Map();
  const entries = [];
  const samples = [];
  let unavailable = 0;
  for (const name of ['usage-index', 'context']) {
    const folder = path.join(dir, 'hook-state', name);
    const files = (await readdir(folder).catch(() => [])).filter(file => file.endsWith('.json'));
    const load = async file => {
      const stateFile = path.join(folder, file);
      let priorState = false;
      try {
        const info = await lstat(stateFile);
        if (!info.isFile()) return;
        priorState = info.mtimeMs < sinceMs;
        const state = JSON.parse((await readFile(stateFile, 'utf8')).replace(/^\uFEFF/, ''));
        if (state?.sessionId) return { state, priorState };
      } catch { if (!priorState) unavailable++; }
    };
    for await (const item of batches(files, load)) {
      if (!item) continue;
      const { state } = item;
      const previous = states.get(state.sessionId)?.state;
      const stream = state.transcriptPath || state.handoffPath;
      if (previous && (!stream || stream === (previous.transcriptPath || previous.handoffPath))) {
        for (const key of ['transcriptPath', 'handoffPath', 'handoff', 'autoSamples', 'contextWindow', 'usageModel']) {
          if (state[key] == null || state[key] === '') state[key] = previous[key];
        }
      }
      states.set(state.sessionId, item);
    }
  }
  const pending = { items: new Map(), units: 0 };
  async function collect({ state, priorState }) {
    let recent = [];
    try {
      // A session may contain receipts on both sides of the cutoff.
      const updated = Date.parse(state.updatedAt);
      if (Number.isFinite(updated)) priorState = updated < sinceMs;
      if (Array.isArray(state.autoSamples)) recent = state.autoSamples.slice(-8)
        .filter(sample => !sinceMs || (Number.isSafeInteger(sample?.at) && sample.at >= sinceMs));
      if (sinceMs && state.handoff) {
        const { created, createdMs } = state.handoff;
        const at = Number.isSafeInteger(createdMs) && Math.floor(createdMs / 1000) === created ? createdMs : created * 1000;
        if (!Number.isFinite(at) || at < sinceMs) delete state.handoff;
        else state.handoff = { ...state.handoff, created: at / 1000 };
      }
      // An empty SessionStart marker does not imply a missing charge.
      if (!state.transcriptPath && !state.handoffPath && !state.handoff && !state.usageSeq && !state.lastUsageAt) return { recent };
      const usage = await readUsage(state, countTokens, sinceMs, pending).catch(() => null);
      if (sinceMs && priorState && !state.handoff && !usage?.records.length && !usage?.retrievals.length) return { recent };
      if (!usage || usage.incomplete) unavailable++;
      if (usage || sourceSize(state.handoff) !== null) return { recent, entry: { sessionId: state.sessionId,
        handoff: state.handoff, ...(usage ?? { history: [], records: [], retrievals: [], incomplete: true }) } };
    } catch { if (!priorState) unavailable++; }
    return { recent };
  }
  for await (const { recent, entry } of batches([...states.values()], collect)) {
    samples.push(...recent);
    if (entry) entries.push(entry);
  }
  for (const [file, item] of pending.items) rememberUsage(cache, file, item);
  return { entries, unavailable, samples };
}

function timeKey(time, window) {
  const date = new Date(time);
  const digits = value => String(value).padStart(2, '0');
  if (window === 'today') return digits(date.getHours()) + ':00';
  const month = date.getFullYear() + '-' + digits(date.getMonth() + 1);
  return window === 'all' ? month : month + '-' + digits(date.getDate());
}

function hasReadSource(entry, parent, read) {
  const needed = new Set(read.blockIds.length ? read.blockIds : [entry.handoff?.id]);
  for (let i = parent; i >= 0 && needed.size; i = entry.history[i].parent) {
    const previous = entry.history[i];
    if (previous.handoff) {
      needed.delete(entry.handoff.id);
      if (Array.isArray(entry.handoff.toolRefs)) for (const id of entry.handoff.toolRefs) needed.delete(id);
    }
    if (previous.foldId) needed.delete(previous.foldId);
  }
  return !needed.size;
}

// Apply a result only after it was seen and only on descendants of that turn.
// The cursor is a snapshot: a later lookup cannot change an earlier request.
function traceRequests(entry) {
  const deltas = [], impacts = [];
  const history = entry.history;
  for (const event of history) {
    let delta = deltas[event.parent];
    if (event.saved != null) delta = (delta ?? 0) + event.saved;
    const debit = event.read && hasReadSource(entry, event.parent, event.read);
    if (debit && delta != null) delta -= event.read.tokens;
    if (event.read) event.debited = !!debit;
    deltas.push(delta);
    let impact = impacts[event.parent];
    if (event.saved != null || event.cardDelta != null || debit || event.hook) {
      impact = { tool: 0, card: 0, read: 0, hook: 0, ...impact };
      if (event.handoff) {
        impact.hasCard = true;
        impact.card += event.cardDelta ?? event.saved;
        impact.partial = event.partial;
      } else if (event.saved != null) {
        impact.hasTool = true;
        impact.tool += event.saved;
      }
      if (debit) impact.read += event.read.tokens;
      if (event.hook) impact.hook += event.hook;
    }
    impacts.push(impact);
  }
  return entry.records.map(row => ({ ...row, sessionId: entry.sessionId, delta: deltas[row.cursor], impact: impacts[row.cursor] }));
}

// Prepare only after tool matching. Keep the result local to one MCP call,
// never in the file cache: the database or the reporting window may change.
export function prepareUsage(usage) {
  const unique = new Map();
  for (const entry of usage.entries) {
    for (const row of traceRequests(entry)) {
      if (row.contextOnly) continue;
      const key = JSON.stringify([row.route === 'byok', row.id]);
      unique.set(key, mergeRequest(unique.get(key), row));
    }
  }
  return { ...usage, projected: [...unique.values()] };
}

function windowRequests(usage, bounds) {
  const grouped = new Map();
  for (const row of usage.projected ?? prepareUsage(usage).projected) {
    if (row.time < (bounds.minMs ?? 0) || row.time >= (bounds.maxMs ?? Infinity)) continue;
    if (!grouped.has(row.sessionId)) grouped.set(row.sessionId, []);
    grouped.get(row.sessionId).push(row);
  }
  return grouped;
}

function reportedTotals(grouped) {
  const counters = () => ({ requests: 0, missingRequests: 0, inputTokens: 0, outputTokens: 0,
    unclassifiedTokens: 0, totalTokens: 0, estimatedRequests: 0, estimatedTokens: 0,
    estimatedInputTokens: 0, estimatedOutputTokens: 0, effectiveTokens: 0, unknownRequests: 0,
    windowRequests: 0, missingInputs: 0, missingOutputs: 0, inputKnown: false, outputKnown: false });
  const totals = counters();
  const sessions = [];
  for (const [sessionId, records] of grouped) {
    const session = counters();
    for (const row of records) {
      const reported = row.inputTokens + row.outputTokens + row.unclassifiedTokens;
      if (reported || (row.inputKnown && row.outputKnown)) session.requests++;
      else session.missingRequests++;
      if (row.missingInput && row.missingOutput) session.unknownRequests++;
      if (row.missingInput) session.missingInputs++;
      if (row.missingOutput) session.missingOutputs++;
      session.inputKnown ||= row.inputKnown;
      session.outputKnown ||= row.outputKnown;
      if (row.estimated) session.estimatedRequests++;
      if (row.windowEstimate) session.windowRequests++;
      session.estimatedTokens += row.windowEstimate; // compatibility: window component only
      for (const key of ['inputTokens', 'outputTokens', 'unclassifiedTokens', 'estimatedInputTokens', 'estimatedOutputTokens', 'effectiveTokens']) {
        session[key] += row[key];
      }
      session.totalTokens += reported;
    }
    for (const key of Object.keys(totals)) {
      if (typeof totals[key] === 'boolean') totals[key] ||= session[key];
      else totals[key] += session[key];
    }
    sessions.push({ sessionId, ...session });
  }
  return { ...totals, sessions };
}

function compareRequests(grouped, totals) {
  const { inputTokens, outputTokens, totalTokens, requests } = totals;
  let saved = 0, affectedRequests = 0, cachedInputTokens = null;
  for (const rows of grouped.values()) {
    for (const row of rows) {
      if (!row.effectiveTokens) continue;
      if (row.route === 'byok' && valid(row.cachedInputTokens) && row.cachedInputTokens <= row.inputTokens) cachedInputTokens = (cachedInputTokens ?? 0) + row.cachedInputTokens;
      if (row.delta == null || row.effectiveInputTokens + row.unclassifiedTokens + row.delta < 0) continue;
      saved += row.delta;
      affectedRequests++;
    }
  }
  const originalTokens = affectedRequests ? totals.effectiveTokens + saved : null;
  return { inputTokens, outputTokens, totalTokens, effectiveTokens: totals.effectiveTokens, unclassifiedTokens: totals.unclassifiedTokens, cachedInputTokens, requests, affectedRequests,
    originalInputTokens: affectedRequests && !totals.unclassifiedTokens && !totals.missingInputs ? inputTokens + totals.estimatedInputTokens + saved : null,
    originalOutputTokens: affectedRequests && (totals.outputKnown || totals.estimatedOutputTokens) ? outputTokens + totals.estimatedOutputTokens : null,
    originalTokens, savedTokens: affectedRequests ? saved : null,
    savedRatioPct: originalTokens > 0 ? saved / originalTokens * 100 : null };
}

// Match by result time, session and source. The original reduction and a later
// retrieval can belong to different days and must not move each other across them.
function retrievalCosts(entries, bounds, folds) {
  const blocks = new Map(folds.map(fold => [fold.blockId, fold]));
  const bySession = new Map();
  let handoffRetrievedTokens = 0, foldRetrievedTokens = 0;
  const matched = new Set();
  for (const entry of entries) {
    const { sessionId, handoff, retrievals } = entry;
    let handoffRead = 0, foldRead = 0;
    for (const read of retrievals ?? []) {
      if (read.time < (bounds.minMs ?? 0) || read.time >= (bounds.maxMs ?? Infinity)) continue;
      if (read.autoParent !== undefined && !hasReadSource(entry, read.autoParent, read)) continue;
      if (!read.blockIds.length) {
        if (handoff && read.time >= handoff.created * 1000) {
          matched.add(read);
          handoffRead += read.tokens;
        }
      } else if (read.blockIds.every(id => {
        const block = blocks.get(id);
        const inherited = block && handoff?.session === block.session && Array.isArray(handoff.toolRefs) &&
          handoff.toolRefs.includes(id) && read.time >= handoff.created * 1000;
        return (block?.session === sessionId || inherited) && block.createdAt * 1000 <= read.time;
      })) {
        matched.add(read);
        foldRead += read.tokens;
      }
    }
    bySession.set(sessionId, { handoffRead, foldRead });
    handoffRetrievedTokens += handoffRead;
    foldRetrievedTokens += foldRead;
  }
  return { bySession, handoffRetrievedTokens, foldRetrievedTokens, matched };
}

export function comprehensiveUsage(usage, volumes, bounds, folds = [], window = 'all') {
  return economics(usage, windowRequests(usage, {}), bounds, volumes, retrievalCosts(usage.entries, bounds, folds), time => timeKey(time, window));
}

export function summarizeUsage(usage, bounds, folds = []) {
  const { handoffRetrievedTokens, foldRetrievedTokens } = retrievalCosts(usage.entries, bounds, folds);
  const grouped = windowRequests(usage, bounds);
  const usageTotals = reportedTotals(grouped);
  return { usageTotals, comparison: compareRequests(grouped, usageTotals), handoffRetrievedTokens, foldRetrievedTokens };
}

export function estimateCredits(usage, volumes, bounds, window, folds = []) {
  const sessions = [];
  const byId = new Map(usage.entries.map(entry => [entry.sessionId, entry]));
  const grouped = windowRequests(usage, bounds);
  const { bySession, handoffRetrievedTokens, foldRetrievedTokens } = retrievalCosts(byId.values(), bounds, folds);
  const buckets = new Map();
  const matched = new Set();
  const inside = time => time >= (bounds.minMs ?? 0) && time < (bounds.maxMs ?? Infinity);
  let unknown = 0, nonBillable = 0, estimatedRequests = 0, handoffTokens = 0, requests = 0;
  let hasPricedReduction = false, unmatchedHistory = 0, missingPrice = false;
  let pricedRequests = 0, legacySessions = 0;
  let spent = 0, saved = 0;
  for (const entry of byId.values()) {
    const { sessionId, handoff } = entry;
    const applyHandoff = handoff && inside(handoff.created * 1000) && !entry.incomplete;
    const card = applyHandoff ? handoff.cardTokens ?? Math.ceil(handoff.cardChars / 4) : 0;
    const source = applyHandoff ? handoff.sourceTokens ?? Math.ceil(handoff.chars / 4) : 0;
    // With no reported window, a short excerpt alone omits the cost of the host's
    // instructions and tools. Compare occupancy only on the same model, using the
    // last source request before the snapshot, never later work in that session.
    const previous = applyHandoff && !handoff.clipped && byId.get(handoff.session);
    const anchor = previous && !previous.incomplete && previous.records.findLast(row =>
      row.time < (handoff.created + 1) * 1000 && row.model && row.ratio > 0);
    let amount = 0, tokens = 0, count = 0, last = 0;
    let requestEstimate = 0, priced = 0, unpriced = 0;
    const traced = entry.history.some(event => event.saved != null);
    for (const row of grouped.get(sessionId) ?? []) {
      if (row.free) { nonBillable++; continue; }
      if (row.spent === null) {
        unknown++;
        if (row.delta != null) {
          unmatchedHistory += row.delta;
          unpriced++;
        }
        continue;
      }
      count++;
      if (row.estimated) estimatedRequests++;
      amount += row.spent;
      const scaled = anchor && row.visibleOnly && row.ratio > 0 && row.model === anchor.model
        ? Math.round(quantity(source) * row.ratio / anchor.ratio) : 0;
      const volume = Math.max(row.effectiveTokens, scaled);
      tokens += volume;
      // The receipt contains a single discounted total. Use only that request's
      // effective rate, keeping output fixed. There is no separate cache tariff.
      if (row.delta != null && volume > 0 && (!row.visibleOnly || scaled) && volume + row.delta >= row.effectiveOutputTokens) {
        requestEstimate += row.spent * row.delta / volume;
        priced++;
      } else if (row.delta != null) {
        unmatchedHistory += row.delta;
        unpriced++;
      }
      last = Math.max(last, row.time);
      const key = timeKey(row.time, window);
      const bucket = buckets.get(key) || { key, spent: 0, requests: 0 };
      bucket.spent += row.spent;
      bucket.requests++;
      buckets.set(key, bucket);
    }
    const { handoffRead, foldRead } = bySession.get(sessionId);
    const reduction = valid(source) && valid(card) && applyHandoff ? source - card : 0;
    handoffTokens += reduction - handoffRead;
    // Count a missing price once for each affected request, even across days.
    // Do not also charge the one-time text reduction for the same session.
    if (unpriced) {
      missingPrice = true;
      matched.add(sessionId);
    }
    if (!count) {
      if (!unpriced) unmatchedHistory += reduction - handoffRead - foldRead;
      continue;
    }
    const tools = volumes.get(sessionId);
    const retrieved = handoffRead + foldRead;
    const saving = (tools?.saved || 0) + reduction - retrieved;
    // Older archives may have lost their transcript links. Never add the
    // one-time fallback to a session whose request history can be followed.
    const volume = Math.max(tokens, (tools?.after || 0) + quantity(card) + retrieved);
    let estimate = null;
    if (traced) {
      if (priced) {
        estimate = rounded(requestEstimate);
        pricedRequests += priced;
      } else if (!unpriced) {
        unmatchedHistory += reduction - retrieved;
      }
    } else if (volume) {
      estimate = rounded(amount * saving / volume);
      if (tools?.saved || reduction || retrieved) legacySessions++;
    }
    if (estimate != null) matched.add(sessionId);
    if (priced || (!traced && estimate != null && (tools?.saved || reduction || retrieved))) hasPricedReduction = true;
    requests += count;
    spent += amount;
    saved += estimate ?? 0;
    sessions.push({ sessionId, requests: count, spent: rounded(amount), saved: estimate,
      original: estimate == null ? null : rounded(amount + estimate), last });
  }
  let unmatchedTokens = unmatchedHistory;
  for (const [id, value] of volumes) if (!matched.has(id)) unmatchedTokens += value.saved;
  sessions.sort((a, b) => b.last - a.last);
  const trend = [...buckets.values()].sort((a, b) => a.key.localeCompare(b.key));
  const known = requests > 0 || nonBillable > 0;
  const comparable = known && (hasPricedReduction || (!missingPrice && unmatchedTokens === 0));
  saved = rounded(saved);
  spent = rounded(spent);
  const original = rounded(spent + saved);
  const usageTotals = reportedTotals(grouped);
  const pricing = pricedRequests ? (legacySessions ? 'mixed' : 'request') : legacySessions ? 'session' : null;
  return { window, requests, allRequests: requests + unknown + nonBillable, unknown, nonBillable, unavailable: usage.unavailable, estimatedRequests,
    usageTotals, comparison: compareRequests(grouped, usageTotals), pricing, pricedRequests,
    handoffRetrievedTokens, foldRetrievedTokens,
    retrievedTokens: handoffRetrievedTokens + foldRetrievedTokens,
    unmatchedTokens, handoffTokens, spent: known ? spent : null, saved: comparable ? saved : null,
    original: comparable ? original : null, savedRatioPct: comparable && original > 0 ? saved / original * 100 : null, sessions, trend };
}
