import { createPricing, hasCache, measuredInput, routeOf, weightedDelta } from './pricing.mjs';

// Alternative request path, independent of the host's measured totals. All
// token quantities are signed differences, never a proxy for a cache tariff.
const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e15;
const inside = (time, bounds) => Number.isFinite(time) && time >= (bounds.minMs ?? 0) && time < (bounds.maxMs ?? Infinity);
const round = value => Number(value.toPrecision(13));
const percent = (n, d) => d > 0 ? n * 100 / d : null;

export function sourceSize(card) {
  if (!card?.sha256 || !count(card.cardTokens) || !card.cardTokens) return null;
  const v = card.volume;
  if (v && [v.text, v.tools, v.attachments, v.total].every(count) && v.total === v.text + v.tools + v.attachments) return v.total;
  return count(card.sourceTokens) ? card.sourceTokens : null;
}

// A host summary is a sample only after PreCompact(auto) + confirmed compact.
// Select a median actual pair, never a future observation or a global threshold.
function calibration(samples, row) {
  if (!row.model || !row.window) return null;
  const eligible = samples.filter(x => x.at < row.time && x.window === row.window && x.model === row.model && routeOf(x) === routeOf(row));
  return eligible[Math.floor(eligible.length / 2)] ?? null;
}

// Project the unoptimized branch until the first observed boundary. Each
// synthetic compression replaces S with sigma in *all* of its descendants.
// Replay before filtering dates, so midnight doesn't cause a second charge.
export function economics(usage, grouped, bounds, volumes, reads, bucketKey) {
  const samples = (usage.samples ?? []).filter(x => x && count(x.at) && count(x.before) && count(x.window) &&
    count(x.summary) && x.model && x.summary > 0 && x.summary < x.before && x.before <= x.window && x.at < (bounds.maxMs ?? Infinity))
    .sort((a, b) => a.before - b.before || a.at - b.at);
  const result = {
    requests: 0, affected: 0, contextTransfers: 0, estimated: 0, visibleOnly: 0, incomplete: usage.unavailable,
    sourceText: 0, sourceTools: 0, sourceAttachments: 0, cards: 0, transfers: 0, partialTransfers: 0,
    handoffCarry: 0, toolCarry: 0, readCarry: 0, hookCarry: 0, baselineReduction: 0,
    toolFallback: 0, handoffFallback: 0, readFallback: 0, fallbackSessions: 0,
    samples: samples.length, calibratedRequests: 0, avoided: 0, compactInput: 0, compactOutput: 0,
    cacheInput: 0, hits: 0, writes: 0, cacheRows: 0, writeRows: 0, rebuildBound: 0, rebuildRows: 0,
    attributedTokens: 0, processingTokens: 0,
  };
  const pricing = createPricing(!!usage.unavailable, bucketKey);
  let units = 0, lowUnits = 0, weighted = 0, transferNet = 0, transferRows = 0;
  const entries = new Map(usage.entries.map(item => [item.sessionId, item]));
  const ids = new Set([...entries.keys(), ...volumes.keys(), ...grouped.keys()]);
  for (const id of ids) {
    const entry = entries.get(id);
    const h = entry?.handoff;
    const source = sourceSize(h);
    const card = source !== null && !entry.rejectedCard && inside(h.created * 1000, bounds);
    const partial = h?.clipped || h?.partialBranch;
    if (card) {
      result.transfers++;
      if (partial) result.partialTransfers++;
      result.sourceText += h.volume?.total === source ? h.volume.text : source;
      result.sourceTools += h.volume?.total === source ? h.volume.tools : 0;
      result.sourceAttachments += h.volume?.total === source ? h.volume.attachments : 0;
      result.cards += h.cardTokens;
    }
    const rows = grouped.get(id) ?? [];
    const bill = pricing.session(id, rows.filter(r => inside(r.time, bounds)), !entry?.incomplete);
    const history = entry?.history ?? [];
    const offsets = new Map();
    let hadHandoff = false, charged = false, cursor = -1;
    // Reconcile unique events with the one-time ledger, never subtract
    // the full per-request carry (it includes previous calls and days).
    const tool = volumes.get(id);
    let usedTools = 0, usedReads = 0, nativeScale = false;
    const used = new Set(), linkedFolds = new Set();
    function markCarried(index) {
      while (index >= 0 && !used.has(index)) {
        const node = history[index];
        used.add(index);
        if (node.handoff) hadHandoff = true;
        else if (node.saved != null) {
          // A fold can be delivered in a different period. Its request carry
          // still applies, but consume a one-time entry only in its own ledger.
          // `before` describes the measurement scale, not ledger membership:
          // it is null for multiple matching operations and absent for none.
          if (node.foldId && tool?.standalone?.has(node.call)) {
            linkedFolds.add(node.call);
          } else if (node.foldId && tool?.pairedFolds?.has(node.call)) {
            usedTools += node.saved;
            if (node.before != null) nativeScale = true;
          } else if (tool?.nativeRows && node.nativeId != null) {
            // The archive may predate this window. Carry includes the whole
            // chain, but only the exact native retry is booked here.
            usedTools += tool.nativeRows.get(node.nativeId) ?? 0;
          } else if (!tool?.pairedFolds && inside(node.time, bounds)) {
            // Legacy callers supply aggregate amounts without row identities.
            usedTools += node.saved;
            if (!node.foldId || node.before != null) nativeScale = true;
          }
        }
        if (node.read && node.debited && reads.matched.has(node.read)) usedReads += node.read.tokens;
        index = node.parent;
      }
    }
    // Nodes are append-only; a sibling inherits the offset of its own parent.
    function advance(index) {
      while (cursor < index) {
        const node = history[++cursor];
        offsets.set(cursor, offsets.get(node.parent) ?? 0);
      }
    }
    for (const row of rows) {
      if (row.time >= (bounds.maxMs ?? Infinity)) continue;
      const include = inside(row.time, bounds);
      const impact = row.impact;
      const measured = measuredInput(row);
      const input = row.effectiveInputTokens;
      const volume = row.effectiveTokens;
      if (include) {
        result.requests++;
        result.processingTokens += volume;
        if (row.estimated || row.missingInput || row.missingOutput) result.estimated++;
        if (row.visibleOnly) result.visibleOnly++;
        if (hasCache(row)) {
          result.cacheRows++;
          result.cacheInput += row.inputTokens;
          result.hits += row.cachedInputTokens;
        }
        if (routeOf(row) === 'byok' && row.createdKnown && row.created <= row.inputTokens) {
          result.writeRows++;
          result.writes += row.created;
        }
      }
      if (!impact) continue;
      const carried = impact.tool + impact.card - impact.read - impact.hook;
      markCarried(row.cursor);
      advance(row.cursor);
      let offset = offsets.get(row.cursor) ?? 0;
      const compatible = !impact.hasCard || ((!h?.sourceRoute || h.sourceRoute === routeOf(row)) && (!h?.sourceModel || h.sourceModel === row.model) &&
        (!h?.sourceWindow || h.sourceWindow === row.window));
      const sample = measured && compatible && !impact.partial && !entry.incomplete ? calibration(samples, row) : null;
      let compactInput = 0, compactOutput = 0;
      if (sample && input < sample.before && input + carried - offset >= sample.before) {
        // A single request can cross more than one threshold in a huge log.
        // One compression per actual request is the conservative upper limit.
        compactInput = sample.before;
        compactOutput = sample.summary;
        offset += compactInput - compactOutput;
        offsets.set(row.cursor, offset);
      }
      const firstTransfer = impact.hasCard && !charged;
      charged ||= impact.hasCard;
      if (!include) continue;
      let rebuilt = null;
      if (firstTransfer && hasCache(row) && h?.session && row.model && compatible) {
        const prior = grouped.get(h.session)?.findLast(r => r.time < (h.created + 1) * 1000 && r.model === row.model &&
          hasCache(r));
        if (prior && row.cachedInputTokens <= row.inputTokens) {
          // Only an upper bound: the common prefix itself isn't recorded.
          const shared = Math.min(prior.cachedInputTokens, Math.max(0, row.inputTokens - (row.visibleInput || h.cardTokens)));
          rebuilt = Math.max(0, shared - row.cachedInputTokens);
          result.rebuildBound += rebuilt;
          result.rebuildRows++;
        }
      }
      result.affected++;
      result.toolCarry += impact.tool;
      result.handoffCarry += impact.card;
      result.readCarry += impact.read;
      result.hookCarry += impact.hook;
      if (sample) result.calibratedRequests++;
      if (compactInput) result.avoided++;
      result.compactInput += compactInput;
      result.compactOutput += compactOutput;
      // Never project a negative input. Keep signed increases (e.g. reads
      // exceeding the saved text), including when input counters are absent.
      const correction = Math.min(offset, Math.max(0, input + carried));
      result.baselineReduction += correction;
      const net = carried - correction + compactInput + compactOutput;
      result.attributedTokens += net;
      if (hasCache(row)) {
        const readWeight = row.cachedInputTokens > 0 ? .1 : 1;
        weighted++;
        const range = weightedDelta(row, net, compactInput, compactOutput);
        units += range.high;
        lowUnits += range.low;
        if (impact.hasCard) { transferNet += readWeight * (impact.card - impact.read); transferRows++; }
      }
      bill.request(row, net, compactInput, compactOutput, rebuilt);
    }
    const retrieval = reads.bySession.get(id);
    // Reconcile standalone results by identity, not by the sign of the
    // session total. Subtract them from the aggregate before reconciling
    // older native rows, whose estimates may use a different token scale.
    let aggregate = tool?.saved ?? 0, unlinked = 0;
    for (const [call, delta] of tool?.standalone ?? []) {
      aggregate -= delta;
      if (!linkedFolds.has(call)) unlinked += delta;
    }
    const remainder = tool ? aggregate - usedTools : 0;
    const fallbackTool = unlinked + (nativeScale && aggregate >= 0 ? Math.max(0, remainder) : remainder);
    // No receipt survived, but a zero-token assistant snapshot on the
    // handoff branch still proves use of the card. Apply the pinned text
    // difference once, not once per snapshot. Never impute a request price.
    let linkedCard = false;
    if (card && !hadHandoff && entry.records.some(row => row.contextOnly)) {
      const onBranch = [];
      for (const event of history) onBranch.push(event.handoff || onBranch[event.parent]);
      linkedCard = entry.records.some(row => row.contextOnly && onBranch[row.cursor] && inside(row.time, bounds));
      if (linkedCard) {
        const delta = source - h.cardTokens;
        result.contextTransfers++;
        result.affected++;
        result.handoffCarry += delta;
        result.attributedTokens += delta;
        bill.unpricedTransfer(delta);
      }
    }
    const fallbackCard = !hadHandoff && card && !linkedCard;
    const readOnly = Math.max(0, (retrieval?.foldRead ?? 0) + (retrieval?.handoffRead ?? 0) - usedReads);
    if (fallbackTool || fallbackCard || readOnly) {
      result.fallbackSessions++;
      result.toolFallback += fallbackTool;
      if (fallbackCard) result.handoffFallback += source - h.cardTokens;
      result.readFallback += readOnly;
      bill.fallback(fallbackTool + (fallbackCard ? source - h.cardTokens : 0) - readOnly);
    }
    bill.close();
  }
  const fallback = result.toolFallback + result.handoffFallback - result.readFallback;
  const known = result.affected || result.fallbackSessions;
  const net = known ? result.attributedTokens + fallback : null;
  // Cache attribution is a sensitivity calculation, not another token debit.
  // As in acp-kernel, w=1, r=.1, q=4. No local card generation is billed.
  const costs = pricing.totals(result.processingTokens, net);
  const penalty = .9 * result.rebuildBound;
  const original = result.affected && !result.contextTransfers && !result.fallbackSessions && !result.visibleOnly && !result.incomplete && !result.partialTransfers && result.processingTokens + net > 0
    ? result.processingTokens + net : null;
  return { ...result, fallback, savedTokens: net, originalTokens: original, savedRatioPct: percent(net, original),
    withoutCompaction: known ? net + result.baselineReduction - result.compactInput - result.compactOutput : null,
    ...costs, partialPrice: costs.partialPrice || !!result.incomplete,
    misses: result.cacheInput - result.hits, hitRatioPct: percent(result.hits, result.cacheInput),
    cacheUnits: weighted ? round(units) : null,
    cacheUnitsLow: weighted ? round(lowUnits - penalty) : null,
    breakeven: result.rebuildRows && transferNet > 0
      ? Math.ceil(penalty * transferRows / transferNet) : null };
}
