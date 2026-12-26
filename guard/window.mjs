// This closure also runs inside the two supported Qoder workers. Keep it
// self-contained. Only the host knows its projection, usage anchors and QCS cap.
export function createContextGuard({ project, count, threshold, cap, counter, wireTools }) {
  const targetTokens = 100000;
  const maxTokens = 200000;
  // Keep only numbers alongside live objects. Never put the request view,
  // calibration or any new field on disk or in Qoder's usage records.
  const estimates = new WeakMap();
  const margins = new WeakMap();

  function stop(reason) {
    const error = new Error('[Tokenless] Запрос остановлен, ' + reason + '. Сократите ввод, вывод инструмента или вложения и повторите.');
    error.code = 'TOKENLESS_CONTEXT_LIMIT';
    throw error;
  }

  function budget(resolution) {
    const { model, config } = resolution;
    const window = config?.context?.contextWindow ?? model.limits?.maxContextTokens;
    if (!model.key || !Number.isSafeInteger(window) || window <= 0) stop('Не удалось определить окно модели');
    const base = threshold(model, config?.context?.contextWindow);
    return allowance(Math.min(base, cap(model.key) ?? base));
  }

  function allowance(limit) {
    if (!Number.isSafeInteger(limit) || limit <= 0) stop('Нет доступного бюджета до сжатия');
    // Reserve a quarter of the *lower* limit, including when QCS lowers it.
    return Math.min(maxTokens, Math.floor(limit * 0.75));
  }

  function check(tokens, limit) {
    if (!Number.isSafeInteger(tokens) || tokens < 0) stop('Не удалось проверить измерение запроса');
    if (tokens > limit) stop('Измерение запроса ' + tokens + ' превышает защитный бюджет ' + limit);
  }

  function recount(input, messages) {
    const fresh = count({ ...input, messages: [], normalizedMessages: messages });
    check(fresh.tokens, Number.MAX_SAFE_INTEGER);
    return fresh.tokens;
  }

  // Native text accounting charges 1/4 token per ASCII character. Recount
  // dense code independently. An image is billed here as the host's 3k
  // estimate, never as its base64 transport representation.
  function tokenized(input, messages) {
    if (counter.counterName() !== 'o200k-v1') stop('Не удалось проверить офлайн-словарь');
    const text = counter.countTokens;
    function content(parts) {
      if (typeof parts === 'string') return text(parts);
      let sum = 0;
      for (const block of parts) {
        if (block.type === 'image') sum += 3000;
        else if (block.type === 'text') sum += text(block.text);
        else if (block.type === 'thinking') sum += text(block.thinking);
        else if (block.type === 'redacted_thinking') sum += text(block.data);
        else sum += text(JSON.stringify(block));
      }
      return sum;
    }
    let tokens = content(input.systemPrompt ?? []);
    if (input.tools?.length) tokens += text(JSON.stringify(input.tools));
    for (const message of messages) {
      tokens += content(message.content);
      if (message.toolCalls?.length) tokens += text(JSON.stringify(message.toolCalls));
      if (message.toolCallId) tokens += text(message.toolCallId);
    }
    check(tokens, Number.MAX_SAFE_INTEGER);
    return tokens;
  }

  function measure(input, view, fresh, margin, limit) {
    check(view.tokenCount.tokens, Number.MAX_SAFE_INTEGER);
    const framing = 12 * view.messages.length;
    const native = Math.max(view.tokenCount.tokens, fresh + margin) + framing;
    if (native > limit) return native;
    return Math.max(native, tokenized(input, view.messages) + margin + framing);
  }

  function track(anchor, view) {
    return (...args) => {
      const receipt = anchor(...args);
      estimates.set(receipt, estimates.get(view));
      return receipt;
    };
  }

  function receiptMargin(input, original, fresh) {
    // Trimming invalidates native request hashes. Do not discard a measured
    // excess just because the new projection no longer matches the anchor.
    const delta = Math.max(0, original.tokenCount.tokens - fresh);
    const last = original.history.findLast(row => row.type === 'assistant');
    const anchor = last?.requestTokenAnchor;
    const estimate = estimates.get(anchor);
    if (!estimate || estimate.model !== input.model || last.isApiErrorMessage) return delta;
    const usage = last.message.usage?.input_tokens ||
      (anchor.requestId && anchor.requestId === input.latestUsage?.request_id && input.latestUsage.input_tokens);
    return Number.isSafeInteger(usage) ? Math.max(delta, usage - estimate.tokens) : delta;
  }

  function shorten(text) {
    if (typeof text !== 'string' || text.length <= 768) return text;
    const front = text.slice(0, 448).replace(/[\uD800-\uDBFF]$/, '');
    const tail = text.slice(-192).replace(/^[\uDC00-\uDFFF]/, '');
    return front + '\n[Tokenless показывает только начало и конец вывода инструмента; если деталей не хватает, запросите их по диапазону]\n' + tail;
  }

  function preview(row) {
    if (row.type !== 'user' || !Array.isArray(row.message.content)) return row;
    let changed = false;
    const content = row.message.content.map(block => {
      if (block.type !== 'tool_result') return block;
      if (Array.isArray(block.content)) {
        const parts = block.content.map(part => {
          if (part.type !== 'text') return part;
          const text = shorten(part.text);
          if (text === part.text) return part;
          changed = true;
          return { ...part, text };
        });
        return { ...block, content: parts };
      }
      const text = shorten(block.content);
      if (text === block.content) return block;
      changed = true;
      return { ...block, content: text };
    });
    return changed ? { ...row, message: { ...row.message, content } } : row;
  }

  function isPrompt(row) {
    if (row.type !== 'user' || row.isMeta || row.isVirtual) return false;
    const body = row.message.content;
    return typeof body === 'string' || body.every(block => block.type !== 'tool_result');
  }

  // Qoder models instructions arriving mid-turn and project files as
  // attachments, not user rows. Keep these even across a gap in history.
  const instructions = new Set([
    'environment', 'session_context', 'relevant_memories', 'current_session_memory',
    'queued_command', 'invoked_skills', 'critical_system_reminder', 'goal_state',
    'plan_mode', 'plan_mode_exit', 'plan_mode_reentry', 'plan_file_reference',
    'auto_mode', 'auto_mode_exit', 'mcp_instructions_delta',
  ]);
  function instruction(row) {
    if (row.type === 'attachment') {
      if (instructions.has(row.attachment.type) || row.attachment.projectInstruction === true) return row;
      return;
    }
    if (isPrompt(row)) return row;
    if (row.type !== 'user' || row.isMeta || row.isVirtual) return;
    // A prompt can share a row with results from an older call. Keep the
    // user content, without orphaning any result from the omitted exchange.
    const content = row.message.content.filter(block => block.type !== 'tool_result');
    if (content.length) return { ...row, message: { ...row.message, content } };
  }

  function withInstructions(rows, start) {
    const kept = rows.slice(0, start).map(instruction).filter(Boolean);
    if (start === kept.length) return rows;
    const gap = { type: 'user', isMeta: true, uuid: 'tokenless-window-gap',
      message: { role: 'user', content: '[Tokenless пропустил более ранние фрагменты диалога. Проверьте недостающие ограничения и прогресс, затем продолжайте.]' } };
    return [...kept, gap, ...rows.slice(start)];
  }

  // Only cut *between* exchanges. A parallel batch, a multi-part assistant
  // message and all corresponding results must stay together.
  function boundaries(history) {
    const cuts = [];
    const open = new Set();
    let assistantId;
    for (const [index, row] of history.entries()) {
      const assistant = row.type === 'assistant';
      if (!assistant && row.type !== 'user') continue;
      const firstPart = assistant && (!assistantId || row.message.id !== assistantId);
      if (!open.size && (firstPart || isPrompt(row))) cuts.push(index);
      if (assistant) assistantId = row.message.id;
      const content = row.message.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block.type === 'tool_use') open.add(block.id);
        if (block.type === 'tool_result') open.delete(block.tool_use_id);
      }
    }
    if (!open.size) cuts.push(history.length);
    return cuts;
  }

  function fit(input, resolution) {
    const hardLimit = budget(resolution);
    const target = Math.min(targetTokens, hardLimit);
    const original = project(input);
    const fresh = recount(input, original.messages);
    const margin = receiptMargin(input, original, fresh);
    function accept(view, tokens, limit) {
      if (measure(input, view, tokens, margin, limit) > limit) return;
      estimates.set(view, { tokens, model: input.model });
      margins.set(view, margin);
      return view;
    }
    if (accept(original, fresh, target)) return original;

    // The original projection already separated this iteration's pending
    // messages. Never change them, the fork snapshot, or the saved chat.
    const state = input.state;
    const pinned = state.preProjectedMessages ? state.preProjectedMessageCount ?? 0 : 0;
    const prefix = original.history.slice(0, pinned);
    const rows = original.history.slice(pinned);
    function tryView(selected, limit) {
      const messages = [...prefix, ...selected];
      const view = project({ ...input, state: { ...state, messages, pendingUserMessageUuid: undefined } });
      return accept({ ...view, tokenlessWindow: true }, recount(input, view.messages), limit);
    }
    const cuts = boundaries(rows);
    const pending = input.pendingTurnMessages.some(isPrompt);
    // With no fresh user input the latest assistant/tool exchange is live.
    // Trailing attachments are always live, even on the first round.
    const last = rows.findLastIndex(row => row.type === 'assistant' || row.type === 'user');
    const end = pending ? last + 1 : last;
    const latest = cuts.findLast(index => index <= end) ?? 0;
    const previews = rows.map(preview);
    // Prefer the complete current tool batch, including explicit range reads.
    const recent = previews.slice(0, latest).concat(rows.slice(latest));
    const canPreview = previews.some((row, index) => row !== recent[index]);
    // Spend the reserve only when the live exchange, prompt or fixed prefix
    // cannot fit at the target. Keep all user instructions ahead of optional
    // assistant history. Never fill the reserve with older replies.
    const normal = select(recent, cuts, latest, tryView, target);
    if (normal) return normal;
    if (canPreview) {
      const shortened = select(previews, cuts, latest, tryView, target);
      if (shortened) return shortened;
    }
    const reserve = tryView(withInstructions(previews, latest), hardLimit);
    if (reserve) return reserve;
    stop('После сохранения требований пользователя, ввода раунда и необходимого контекста всё ещё не помещается ' + hardLimit + ' Tokens');
  }

  function select(history, cuts, latest, tryView, limit) {
    const complete = tryView(history, limit);
    if (complete) return complete;
    let best;
    let low = 0;
    let high = cuts.indexOf(latest);
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const start = cuts[mid];
      const candidate = withInstructions(history, start);
      if (candidate === history) {
        low = mid + 1;
        continue;
      }
      const view = tryView(candidate, limit);
      if (view) {
        best = view;
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }
    return best;
  }

  function beforeSend(request, view) {
    // The adapter may convert images or add instructions after projection.
    const { prompt, resolution } = request;
    const system = prompt.messages[0]?.role === 'system';
    const messages = system ? prompt.messages.slice(1) : prompt.messages;
    const content = system ? prompt.messages[0].content : [];
    const systemPrompt = typeof content === 'string' ? [{ type: 'text', text: content }] : [...content];
    // The provider adapter serializes edits and custom context separately
    // from messages. Count a copy, without injecting them a second time.
    const { patches, customContext } = request.qoder;
    if (patches !== undefined || customContext !== undefined) {
      systemPrompt.push({ type: 'text', text: JSON.stringify({ patches, custom_context: customContext }) });
    }
    const input = { model: resolution.model.key, tools: wireTools(request), systemPrompt };
    const wire = { messages, tokenCount: view.tokenCount };
    const limit = budget(resolution);
    const size = measure(input, wire, recount(input, messages), margins.get(view), limit);
    check(size, limit);
  }

  return { fit, track, check, allowance, beforeSend, stop };
}
