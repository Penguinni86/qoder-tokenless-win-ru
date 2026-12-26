// A price is derived only from billed receipts in the same session. Never
// infer a tariff or an external provider from the mere presence of a cache field.
const round = n => Number(n.toPrecision(13));
const paid = r => !r.free && Number.isFinite(r.spent) && r.spent >= 0;
export const routeOf = r => r.route === 'byok' ? 'byok' : 'official';
export const measuredInput = r => r.inputTokens || r.windowEstimate || 0;
const output = row => row.effectiveOutputTokens ?? row.outputTokens ?? 0;
const remainder = row => row.unclassifiedTokens || 0;
export const hasCache = r => routeOf(r) === 'byok' && r.inputTokens > 0 &&
  Number.isSafeInteger(r.cachedInputTokens) && r.cachedInputTokens >= 0 && r.cachedInputTokens <= r.inputTokens &&
  r.cachedInputTokens + (r.created || 0) <= r.inputTokens;

// Scenario weights, not a tariff. Split ordinary/hit costs for material that
// was really sent. A request with H hits can never discount more than H of
// the observed lookups and overhead. Unsent prefix is modelled at read weight
// if the receipt shows reuse; fresh automatic compaction is separate.
export function weightedDelta(row, net, compIn, compOut) {
  const base = net - compIn - compOut;
  if (!hasCache(row)) return { high: net, low: net, volume: measuredInput(row) + output(row) + remainder(row) };
  const { cachedInputTokens: hits, inputTokens: input, impact } = row;
  const actual = (impact?.read ?? 0) + (impact?.hook ?? 0) + Math.max(0, -(impact?.card ?? 0)) + Math.max(0, -(impact?.tool ?? 0));
  const cost = Math.min(input, Math.max(actual, -base));
  const gain = base + cost;
  const value = gain * (gain > 0 && hits ? .1 : 1) - cost + compIn + 4 * compOut;
  return { high: value + .9 * Math.min(hits, cost), low: value + .9 * Math.max(0, cost - (input - hits)),
    volume: input - .9 * hits + 4 * output(row) + remainder(row) };
}
function ledger() {
  return { requests: 0, input: 0, output: 0, unclassifiedTokens: 0, volume: 0, estimatedVolume: 0, missingVolume: 0, reportedRequests: 0, receipts: 0, missingReceipts: 0, spent: 0, allocationGap: 0, savedTokens: 0, affected: 0,
    priced: 0, unpriced: 0, exempt: 0, direct: 0, visiblePriced: 0, averagePriced: 0,
    fallbackPriced: 0, unpricedFallbacks: 0, unpricedTokens: 0, unpricedAbsolute: 0,
    directCredits: 0, averageCredits: 0, visibleCredits: 0, savedCredits: 0,
    weightedRequests: 0, weightedCredits: 0, rebuildCredits: 0, rebuildPriced: 0 };
}
function finish(l, incomplete = false) {
  const methods = [l.direct && 'request', l.visiblePriced && 'visible', l.averagePriced && 'session'].filter(Boolean);
  const savings = methods.length ? round(l.savedCredits) : null;
  const spent = l.receipts ? round(l.spent) : null;
  const original = spent != null && savings != null && spent + savings >= 0 ? round(spent + savings) : null;
  // Only changes on paid requests with usable input data belong to this
  // comparison. Session-only estimates have no identifiable denominator.
  const linkedSpent = spent == null ? null : round(l.linkedSpent ?? 0);
  const linkedSaved = l.linkedCount ? round(l.linkedSaved) : null;
  const linkedOriginal = linkedSaved != null ? round(linkedSpent + linkedSaved) : null;
  const knownCreditRatioPct = original > 0 ? round(savings * 100 / original) : null;
  const expected = l.receipts + l.missingReceipts;
  const partialPrice = !!(l.missingReceipts || l.unpriced || l.unpricedFallbacks || incomplete);
  return { ...l, spent, savedCredits: savings, originalCredits: original,
    receiptCoveragePct: expected ? round(100 * l.receipts / expected) : null,
    knownCreditRatioPct, creditRatioPct: partialPrice ? null : knownCreditRatioPct,
    linkedSpent, linkedSaved, linkedOriginal, linkedCount: l.linkedCount ?? 0,
    unlinkedSpent: spent == null ? null : round(Math.max(0, l.spent - (l.linkedSpent ?? 0))),
    coveragePct: spent > 0 ? round(linkedSpent * 100 / spent) : null,
    linkedRatioPct: linkedOriginal > 0 ? round(linkedSaved * 100 / linkedOriginal) : null,
    pricing: methods.length > 1 ? 'mixed' : methods[0] || null,
    partialPrice, directCredits: l.direct ? round(l.directCredits) : null,
    averageCredits: l.averagePriced ? round(l.averageCredits) : null,
    visibleCredits: l.visiblePriced ? round(l.visibleCredits) : null,
    weightedCredits: l.weightedRequests ? round(l.weightedCredits) : null,
    rebuildCredits: l.rebuildPriced ? round(l.rebuildCredits) : null,
    weightedCreditsLow: l.weightedRequests ? round(l.weightedCredits - l.allocationGap - l.rebuildCredits) : null };
}
// A presentation rate always carries its denominator. Monetary fields remain
// nullable: missing receipts are never counted as a zero-price transaction.
function ratesFor(bill, volume, net, incomplete = false) {
  const ratio = (pct, basis) => ({ pct: round(pct), basis });
  const original = volume + (net ?? 0);
  const activity = bill.requests || bill.affected || bill.unpricedFallbacks || bill.fallbackPriced;
  const none = ratio(0, !activity ? (incomplete ? 'incomplete' : 'empty') : net ? 'unresolved' : 'no-change');
  const tokenRate = volume > 0 && original > 0 && net != null && (net || bill.affected || bill.fallbackPriced || bill.unpricedFallbacks)
    ? ratio(net * 100 / original, incomplete || bill.fallbackPriced || bill.unpricedFallbacks ? 'estimated-tokens' : 'tokens')
    : none;
  let rate;
  if (Number.isFinite(bill.creditRatioPct)) rate = ratio(bill.creditRatioPct, 'credits');
  else if (Number.isFinite(bill.knownCreditRatioPct)) rate = ratio(bill.knownCreditRatioPct, 'partial');
  else if (Number.isFinite(bill.linkedRatioPct)) rate = ratio(bill.linkedRatioPct, 'linked');
  else if (bill.requests && !bill.receipts && !bill.missingReceipts) rate = ratio(0, 'free');
  else if (bill.receipts && !bill.missingReceipts && bill.spent === 0 && bill.savedCredits === 0) rate = ratio(0, 'zero-cost');
  else if (!net && !bill.affected && !bill.unpricedFallbacks && !bill.fallbackPriced) rate = none;
  else if (tokenRate.basis === 'tokens' || tokenRate.basis === 'estimated-tokens') rate = ratio(tokenRate.pct, 'token-reference');
  else rate = none;
  return { rate, tokenRate };
}

export function createPricing(incomplete = false, bucketKey) {
  const all = ledger(), routes = { official: ledger(), byok: ledger(), unassigned: ledger() };
  const sessions = [];
  const buckets = new Map();
  function bucket(row) {
    const key = bucketKey?.(row.time);
    if (key == null) return null;
    if (!buckets.has(key)) buckets.set(key, ledger());
    return buckets.get(key);
  }
  function project(scope, missing, volume, net) {
    const bill = finish(scope, missing);
    return { ...bill, ...ratesFor(bill, volume ?? scope.volume ?? 0, net === undefined ? scope.savedTokens : net, missing || !!scope.approximate) };
  }
  function session(sessionId, rows, complete) {
    const local = ledger(), rates = new Map();
    const key = r => JSON.stringify([routeOf(r), r.model || '']);
    const names = new Set(rows.map(key));
    let last = 0;
    const times = new Set();
    for (const row of rows) {
      const measured = measuredInput(row);
      last = Math.max(last, row.time);
      const point = bucket(row);
      if (point) times.add(point);
      for (const scope of [local, all, routes[routeOf(row)], point]) {
        if (!scope) continue;
        scope.volume += row.effectiveTokens;
        scope.estimatedVolume += row.estimatedInputTokens + row.estimatedOutputTokens;
        if (row.missingInput || row.missingOutput) scope.missingVolume++;
        if (row.reportedTotal || row.inputKnown || row.outputKnown) scope.reportedRequests++;
        if (row.estimated || row.missingInput || row.missingOutput) scope.approximate = true;
        scope.requests++;
        scope.input += row.inputTokens || 0;
        scope.output += row.outputTokens || 0;
        scope.unclassifiedTokens += remainder(row);
        if (paid(row)) { scope.receipts++; scope.spent += row.spent; }
        else if (!row.free) scope.missingReceipts++;
      }
      if (!paid(row) || !(measured || row.reportedTotal)) continue;
      const rate = rates.get(key(row)) ?? { amount: 0, tokens: 0 };
      rate.amount += row.spent;
      rate.tokens += measured + output(row) + remainder(row);
      rates.set(key(row), rate);
    }
    // A request belongs to exactly one time bucket. A standalone estimate
    // with multiple possible buckets cannot be split without evidence.
    let point = null;
    function post(route, net, kind, value, fallback, weighted = false, penalty = null, receipt = null, gap = 0) {
      if (fallback) {
        point = times.size === 1 ? times.values().next().value : null;
        if (!point && net) for (const bin of times) bin.unallocated = true;
      }
      for (const scope of [local, all, routes[route], point]) {
        if (!scope) continue;
        scope.savedTokens += net;
        if (!fallback) scope.affected++;
        if (kind === 'free') { scope.exempt++; continue; }
        if (!Number.isFinite(value)) {
          scope.unpricedTokens += net;
          scope.unpricedAbsolute += Math.abs(net);
          if (fallback) scope.unpricedFallbacks++; else scope.unpriced++;
          continue;
        }
        if (fallback) scope.fallbackPriced++; else scope.priced++;
        if (kind === 'request') { scope.direct++; scope.directCredits += value; }
        else if (kind === 'visible') { scope.visiblePriced++; scope.visibleCredits += value; }
        else { scope.averagePriced++; scope.averageCredits += value; }
        scope.savedCredits += value;
        if (receipt != null && !fallback && kind === 'request') {
          scope.linkedSpent = (scope.linkedSpent ?? 0) + receipt;
          scope.linkedSaved = (scope.linkedSaved ?? 0) + value;
          scope.linkedCount = (scope.linkedCount ?? 0) + 1;
        }
        if (weighted) {
          scope.weightedRequests++;
          scope.weightedCredits += value;
          scope.allocationGap += gap;
          if (penalty != null) { scope.rebuildPriced++; scope.rebuildCredits += penalty; }
        }
      }
    }
    function request(row, net, compIn, compOut, rebuilt) {
      point = bucket(row);
      const route = routeOf(row);
      if (row.free) return post(route, net, 'free', null, false);
      if (!paid(row)) return post(route, net, null, null, false);
      if (row.spent === 0) return post(route, net, 'request', 0, false, false, null, 0);
      // A reported total gives a valid price denominator, but not a cache
      // breakdown or a context-window reading.
      const input = measuredInput(row) + remainder(row);
      if (!input && !row.reportedTotal) {
        const peer = rates.get(key(row));
        if (peer) return post(route, net, 'session', net * peer.amount / peer.tokens, false);
        const visible = row.estimatedInputTokens;
        if (row.billable === true && complete && !row.impact.partial && visible > 0 && net >= -visible) {
          return post(route, net, 'visible', row.spent * net / (visible + output(row)), false);
        }
        return post(route, net, null, null, false);
      }
      if (net < -input) return post(route, net, null, null, false);
      const b = weightedDelta(row, net, compIn, compOut);
      const rate = row.spent / b.volume;
      post(route, net, 'request', b.high * rate, false, hasCache(row),
        rebuilt == null ? null : .9 * rebuilt * rate, row.spent, (b.high - b.low) * rate);
    }
    function fallback(net) {
      // An unidentified event in a mixed session cannot inherit either price.
      const only = names.size === 1 ? rows[0] : null;
      const route = only ? routeOf(only) : 'unassigned';
      const rate = only && rates.get(key(only));
      const value = rate ? net * rate.amount / rate.tokens : null;
      post(route, net, 'session', value, true);
    }
    function close() {
      const bill = project(local, !complete);
      if (local.requests) sessions.push({ sessionId, requests: local.requests, receipts: local.receipts, last,
        missingReceipts: local.missingReceipts, spent: bill.spent, savedTokens: local.savedTokens,
        rate: bill.rate, tokenRate: bill.tokenRate, saved: bill.savedCredits,
        original: bill.originalCredits, pricing: bill.pricing, creditRatioPct: bill.creditRatioPct,
        knownCreditRatioPct: bill.knownCreditRatioPct, linkedRatioPct: bill.linkedRatioPct,
        linkedSpent: bill.linkedSpent, unlinkedSpent: bill.unlinkedSpent, partial: bill.partialPrice, unpricedTokens: bill.unpricedTokens });
    }
    function unpricedTransfer(net) { post('unassigned', net, null, null, true); }
    return { request, fallback, close, unpricedTransfer };
  }
  return { session, totals(volume, net) {
    const { requests, input, output, affected, savedTokens, ...amounts } = project(all, incomplete, volume, net);
    const creditTrend = [...buckets].sort(([a], [b]) => a.localeCompare(b)).map(([key, scope]) => {
      const bill = project(scope, incomplete || !!scope.unallocated);
      return { key, spent: bill.spent, requests: bill.requests, receipts: bill.receipts, saved: bill.savedCredits,
        rate: scope.unallocated && !scope.affected ? { pct: 0, basis: 'unallocated' } : bill.rate, tokenRate: bill.tokenRate };
    });
    return { ...amounts, creditSessions: sessions, creditTrend, channels: Object.fromEntries(
      Object.entries(routes).map(([name, value]) => [name, project(value, incomplete)])) };
  } };
}

// Preserve the receipt totals and the old attributable comparison. All other
// Credits consumers (including lifetime and session rows) share one projection.
export function creditView(base, ledger) {
  const sessions = ledger.creditSessions.slice().sort((a, b) => (b.spent ?? -1) - (a.spent ?? -1) || b.last - a.last);
  return { ...base, sessions, trend: ledger.creditTrend, rate: ledger.rate, saved: ledger.savedCredits, original: ledger.originalCredits,
    savedRatioPct: ledger.creditRatioPct, pricing: ledger.pricing, pricedRequests: ledger.priced,
    receiptCoveragePct: ledger.receiptCoveragePct, missingReceipts: ledger.missingReceipts,
    knownCreditRatioPct: ledger.knownCreditRatioPct,
    linkedRatioPct: ledger.linkedRatioPct, linkedSpent: ledger.linkedSpent, unlinkedSpent: ledger.unlinkedSpent,
    linkedSaved: ledger.linkedSaved, coveragePct: ledger.coveragePct,
    partial: ledger.partialPrice, unmatchedTokens: ledger.unpricedTokens, unmatchedAbsolute: ledger.unpricedAbsolute };
}
