'use strict';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const escapeMap = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => escapeMap[ch]);
const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const num = value => fmt.format(Number(value) || 0);
const short = value => compact.format(Number(value) || 0);
const pct = value => Number.isFinite(value) ? value.toFixed(1) + '%' : '—';
const bytes = value => value >= 1048576 ? `${(value / 1048576).toFixed(1)} MB`
  : value >= 1024 ? `${(value / 1024).toFixed(1)} KB` : num(value) + ' B';
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function date(value) {
  const d = new Date(value);
  return value == null || !Number.isFinite(d.getTime()) ? 'неизвестно' : dateFormat.format(d);
}
const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const iconButton = (act, glyph, title, extra = '') => `<button class="icon" data-act="${act}" aria-label="${esc(title)}" title="${esc(title)}" ${extra}>${icon(glyph)}</button>`;
const pill = (label, color = '') => `<span class="pill ${color}">${esc(label)}</span>`;
const empty = (message, action = '') => `<div class="empty">${icon('Inbox')}<span>${esc(message)}</span>${action}</div>`;
const clip = value => `<span class="clip" title="${esc(value)}">${esc(value)}</span>`;
const pre = value => `<pre tabindex="0">${esc(value)}</pre>`;
const windows = { today: 'Сегодня', '7d': 'За 7 дней', all: 'С установки' };
function periodText(stats) {
  const p = stats?.installation;
  if (p?.source === 'history') return 'Область учёта: вся читаемая история (без миграции точки отсчёта 0.0.7)';
  if (!p?.sinceMs) return 'Точка начала учёта не прочитана';
  const source = p.source === 'qoder' ? 'запись установки Qoder' : 'время создания файлов плагина';
  return `Начало учёта: ${new Date(p.sinceMs).toISOString()} (0.0.7 · ${source})`;
}
const rateLabels = {
  credits: 'оценка Credits', partial: 'только известная часть', linked: 'сверяемо по операциям', 'token-reference': 'справочно Tokens',
  tokens: 'оценка Tokens', 'estimated-tokens': 'дооценка Tokens', free: 'без оплаты', 'zero-cost': 'списание 0',
  'no-change': 'нет относимой экономии', empty: 'нет данных об использовании', incomplete: 'неполные записи',
  unresolved: 'нет сопоставимого знаменателя', unallocated: 'нельзя распределить по периодам',
};
function rateText(rate) {
  if (!rate || !Number.isFinite(rate.pct)) return 'ожидает данных';
  const label = rateLabels[rate.basis] || 'оценка';
  if (['unresolved', 'unallocated', 'incomplete'].includes(rate.basis)) return `к расчёту · ${label}`;
  return `${pct(rate.pct)} · ${label}`;
}
const subsetRate = value => Number.isFinite(value) ? pct(value) : 'нет сопоставимых запросов';
const toolPct = r => pct(r.beforeTokens > 0 ? 100 * r.savedTokens / r.beforeTokens : 0);
function creditStatus(s) {
  if (s.rate.basis === 'free') return 'без оплаты';
  return s.spent == null ? 'не передано' : credit(s.spent);
}
function rateCell(rate) {
  const text = rateText(rate);
  const [number, label] = text.split(' · ');
  return `<span class="session-rate" aria-label="доля экономии ${esc(text)}"><b>${esc(number)}</b>${label ? `<small>${esc(label)}</small>` : ''}</span>`;
}
const operations = { 'compress-response': 'Сжатие вывода', 'compress-toon': 'Компактизация структуры', 'compress-schema': 'Сокращение Schema', 'rewrite-command': 'Переписывание команд' };
const tabs = {
  overview: ['Обзор экономии', 'ChartColumn'], compression: ['Сжатие вывода', 'Minimize2'],
  rewrite: ['Переписывание команд', 'Terminal'], redaction: ['Обратимое сокрытие', 'ShieldCheck'],
  memory: ['Локальный кэш', 'Database'], context: ['Контекст', 'Layers'], config: ['Настройки', 'Settings2'],
};
const version = document.documentElement.dataset.version;
const prefKey = 'tokenless.prefs.v1';
const pageSize = 20;
const panelTool = 'get_tokenless_feature_panels';
const panel = $('#panel');
const modal = $('#modal');
const menu = $('#menu');
const pending = new Map();
let sequence = 0;
let requestVersion = 0;
let connected = false;
let closed = false;
let host = {};
let active = 'overview';
let range = 'today';
let unit = 'tokens';
let summary;
let overview;
let config;
let draft;
let dirty = false;
let saving = false;
let configSection = 'general';
let cleaning = false;
let sort = 'recent';
let bucket = '';
let searchTimer, noticeTimer, pollTimer;
let lastSync = 0;
let lastRender = '';
let inView = true;
const queries = { overview: '', memory: '' };
let kind = '';
let offset = 0;
try {
  const prefs = JSON.parse(localStorage.getItem(prefKey));
  if (prefs?.sort === 'saved') sort = 'saved';
  if (prefs?.unit === 'credits') unit = 'credits';
} catch { /* Qoder can disable storage in a sandbox. */ }

function savePreferences() {
  try { localStorage.setItem(prefKey, JSON.stringify({ sort, unit })); } catch { /* Session-only preference. */ }
}

function notice(message) {
  const el = $('#notice');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { el.hidden = true; }, 4000);
}
function alertText(message = '') {
  $('#alert').textContent = message;
  $('#alert').hidden = !message;
}
function post(data) {
  window.parent.postMessage({ jsonrpc: '2.0', ...data }, '*');
}
function request(method, params, timeout = 25000) {
  return new Promise((resolve, reject) => {
    if (closed) return reject(new Error('Панель закрыта'));
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Таймаут ожидания ответа Qoder, обновите и проверьте состояние.'));
    }, timeout);
    pending.set(id, { resolve, reject, timer });
    post({ id, method, params });
  });
}
async function tool(name, args = {}) {
  const response = await request('tools/call', { name, arguments: args });
  if (response?.isError || !response?.structuredContent) {
    throw new Error(response?.content?.[0]?.text || 'Qoder не вернул данные');
  }
  if (response.structuredContent.error) throw new Error(response.structuredContent.error);
  return response.structuredContent;
}
function theme(context) {
  if (context?.theme === 'light' || context?.theme === 'dark') document.documentElement.dataset.theme = context.theme;
}
function teardown() {
  closed = true;
  connected = false;
  requestVersion++;
  clearTimeout(searchTimer);
  clearInterval(pollTimer);
  for (const item of pending.values()) {
    clearTimeout(item.timer);
    item.reject(new Error('Панель закрыта'));
  }
  pending.clear();
}
window.addEventListener('message', event => {
  const msg = event.data;
  if (closed || event.source !== window.parent || !msg || msg.jsonrpc !== '2.0') return;
  if (!msg.method) {
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    clearTimeout(waiter.timer);
    if (msg.error) waiter.reject(new Error(msg.error.message || 'Ошибка запроса Qoder'));
    else waiter.resolve(msg.result);
    return;
  }
  if (msg.method === 'ui/notifications/host-context-changed') theme(msg.params);
  else if (msg.method === 'ui/notifications/tool-cancelled') notice('Вызов отменён');
  else if (msg.method === 'ui/resource-teardown') {
    if (msg.id != null) post({ id: msg.id, result: {} });
    teardown();
  } else if (msg.id != null) {
    if (msg.method === 'ping') post({ id: msg.id, result: {} });
    else post({ id: msg.id, error: { code: -32601, message: 'Method not supported' } });
  }
});

function renderTabs() {
  const nav = $('#tabs');
  if (!nav.children.length) {
    nav.innerHTML = Object.entries(tabs).map(([key, [label, glyph]]) =>
      `<button id="tab-${key}" role="tab" data-tab="${key}" aria-controls="panel">${icon(glyph)}${label}<span hidden></span></button>`).join('');
  }
  for (const button of nav.children) {
    const key = button.dataset.tab;
    button.setAttribute('aria-selected', key === active);
    button.tabIndex = key === active ? 0 : -1;
    const count = summary?.counts?.[key];
    const badge = button.querySelector('span');
    badge.hidden = count == null && !(key === 'config' && dirty);
    badge.textContent = count == null ? 'не сохранено' : short(count);
    badge.title = count == null ? '' : num(count);
  }
}
function revealSelection(container, selected) {
  if (!container || !selected) return;
  const bounds = container.getBoundingClientRect();
  const button = selected.getBoundingClientRect();
  if (button.left < bounds.left) container.scrollLeft -= bounds.left - button.left;
  if (button.right > bounds.right) container.scrollLeft += button.right - bounds.right;
}
function revealControls() {
  revealSelection($('#tabs'), $('#tab-' + active));
  if (active === 'config') revealSelection($('.groups'), $('.groups [aria-pressed="true"]'));
}
function setMenu(open) {
  menu.hidden = !open;
  $('#more').setAttribute('aria-expanded', open);
}
function activate(key) {
  if (!(key in tabs) || active === key) return;
  active = key;
  offset = 0;
  lastRender = '';
  renderTabs();
  revealControls();
  panel.setAttribute('aria-labelledby', 'tab-' + key);
  panel.replaceChildren();
  refresh();
}
$('#tabs').addEventListener('keydown', event => {
  const keys = Object.keys(tabs);
  const index = keys.indexOf(active);
  const next = { ArrowRight: (index + 1) % keys.length, ArrowLeft: (index + keys.length - 1) % keys.length,
    Home: 0, End: keys.length - 1 }[event.key];
  if (next == null) return;
  event.preventDefault();
  activate(keys[next]);
  $('#tab-' + active).focus();
});

function periods() {
  for (const button of $$('[data-window]')) button.setAttribute('aria-pressed', button.dataset.window === range);
  for (const button of $$('[data-unit]')) button.setAttribute('aria-pressed', button.dataset.unit === unit);
}
function updateHealth(status) {
  if (!status) return;
  const el = $('#health');
  const label = { ok: 'норма', warn: 'требует проверки', error: 'ошибка' }[status.status] || 'ожидает проверки';
  el.className = status.status === 'ok' ? 'positive' : 'warn';
  el.innerHTML = `<i class="dot"></i>Hook ${label}`;
  el.title = status.summary || 'Состояние и диагностика';
}
function paused() {
  return document.hidden || !inView || !menu.hidden || modal.open || saving || cleaning ||
    (active === 'config' && dirty) || document.activeElement?.matches('input,textarea,select') ||
    !!panel.querySelector('details[open],[aria-expanded="true"]') || !!window.getSelection()?.toString();
}
function updateSync() {
  if (!lastSync) return;
  const time = new Date(lastSync).toTimeString().slice(0, 8);
  $('#sync').textContent = paused() ? 'Автосинхронизация приостановлена' : `Синхр. в ${time}`;
  $('#sync').title = `Последняя синхронизация ${time} · обновление каждые 15 с`;
}
function dashboardArgs(onlyList) {
  const args = { window: range, sort, limit: pageSize, offset };
  if (bucket) args.bucket = bucket;
  if (queries.overview) args.query = queries.overview;
  if (onlyList && overview?.snapshotMaxId) args.maxId = overview.snapshotMaxId;
  if (onlyList) args.sessionsOnly = true;
  return args;
}
async function getView(onlyList) {
  if (active === 'overview') return tool('get_tokenless_dashboard', dashboardArgs(onlyList));
  if (active === 'config') return (dirty || saving) && config ? config : tool('get_tokenless_config');
  const args = { section: active, window: range, limit: pageSize, offset, includeAccounting: false };
  if (active === 'memory') {
    if (queries.memory) args.query = queries.memory;
    if (kind) args.kind = kind;
  }
  const section = active;
  return (await tool(panelTool, args))[section];
}
function busy(value) {
  panel.setAttribute('aria-busy', value);
  $('#refresh').classList.toggle('loading', value);
}
async function refresh({ onlyList = false, automatic = false } = {}) {
  if (!connected || closed) return;
  clearTimeout(searchTimer);
  searchTimer = null;
  const generation = ++requestVersion;
  onlyList = onlyList && !!summary && !!panel.querySelector('#records');
  busy(true);
  alertText();
  try {
    const [view, stats] = await Promise.all([getView(onlyList), onlyList ? summary :
      tool(panelTool, { section: 'summary', window: range, includeLifetime: true, includeUsage: true, includeCredits: unit === 'credits' })]);
    // A slow search, interval tick or tab load may finish after a newer selection.
    if (generation !== requestVersion || (automatic && paused())) return;
    if (unit === 'credits' && !stats?.credits) throw new Error('Не удалось прочитать использование, обновите и повторите.');
    summary = stats;
    if (!onlyList) {
      renderTabs();
      renderTotals();
      const footer = $('footer');
      footer.hidden = false;
      footer.textContent = `Tokenless ${version}  ·  ${stats.dataDir}`;
      lastSync = Date.now();
    }
    if (active === 'overview') {
      if (onlyList) Object.assign(overview, { sessions: view.sessions, totalSessionCount: view.totalSessionCount,
        hasMoreSessions: view.hasMoreSessions, titleSearchTruncated: view.titleSearchTruncated });
      else overview = view;
      updateHealth(view.hookHealth);
    }
    if (active === 'config') {
      if (!dirty && !saving) loadConfig(view);
      if (panel.childElementCount && (dirty || saving)) return;
    }
    if (offset && offset >= (view.total ?? view.totalBlocks ?? view.totalSessionCount ?? Infinity)) {
      offset = 0;
      return refresh();
    }
    const key = JSON.stringify([active, range, unit, view, stats.accounting, stats.credits, stats.usage, stats.economics, stats.lifetimeEconomics, stats.installation], (k, v) =>
      ['syncedAt', 'checkedAt', 'generatedAt'].includes(k) ? undefined : v);
    if (onlyList) {
      $('#records').innerHTML = active === 'overview' ? sessionRows(overview) : memoryRows(view);
      lastRender = '';
    } else if (!automatic || key !== lastRender) {
      panel.innerHTML = renderers[active](view);
      revealControls();
      lastRender = key;
    }
  } catch (err) {
    if (generation !== requestVersion) return;
    alertText(err.message);
    if (!panel.childElementCount) panel.innerHTML = empty('Ошибка чтения', '<button class="outline" data-act="refresh">Повторить</button>');
  } finally {
    if (generation === requestVersion) {
      busy(false);
      updateSync();
    }
  }
}
function scheduleSearch(value) {
  queries[active] = value;
  offset = 0;
  requestVersion++;
  busy(true);
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => refresh({ onlyList: true }), 230);
}
function autoSync() {
  updateSync();
  if (paused() || !connected || searchTimer || panel.getAttribute('aria-busy') === 'true') return;
  if (Date.now() - lastSync > 1000) refresh({ automatic: true });
}

function meter(value, total) {
  const ratio = Math.min(100, Math.max(0, value * 100 / (total || 1)));
  return `<span class="track"><i style="width:${ratio}%"></i></span>`;
}
function metric(label, value, detail = '', color = '') {
  return `<div class="metric ${color}"><span>${esc(label)}</span><strong>${esc(value)}</strong>${detail}</div>`;
}
const creditFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 });
function credit(value) {
  if (!Number.isFinite(value)) return '—';
  if (value && Math.abs(value) < .000001) return value.toExponential(2);
  return creditFormat.format(value);
}
const knownTokens = value => Number.isFinite(value) ? num(value) : '—';
const savingColor = value => value < 0 ? 'warn' : value > 0 ? 'positive' : '';
const creditBasis = 'Экономия рассчитывается отдельно по официальным запросам и внешнему BYOK. При отсутствии данных по операциям дооценка выполняется только в рамках той же сессии, того же канала и той же модели.';
const creditFormula = 'Оценочный исходный расход = зафиксированный расход + оценочная экономия. Доля экономии = оценочная экономия ÷ оценочный исходный расход.';
const usageBasis = 'Использование = фактические данные (включая неразделённые) + дооценка недостающего. «≈» означает наличие оценки: для ввода приоритетно используется занятость окна, остальное оценивается по видимому локально тексту; невидимый префикс не учитывается. «—» означает отсутствие основания, 0 — явно переданный ноль. После поступления фактического подтверждения соответствующая оценка автоматически заменяется без двойного счёта.';
const comparisonBasis = 'При допущении одинакового вывода для каждого запроса обратно вычисляется ввод до сжатия. Каждое повторное использование истории учитывает разницу и вычитает сопоставимые обращения до сжатия сессии или переключения ветки. Доля оценочной экономии = оценочное чистое уменьшение ÷ оценочный общий исходный объём запросов. При отсутствии связанных оптимизаций показывается распознанная экономия 0%. Разовый пересчёт и стоимость см. в сводной оценке.';
const toolBasis = 'Доля сокращения = уменьшение текста инструментов ÷ объём текста до оптимизации, учитываются только выводы инструментов с записями об оптимизации. Промежуточный результат заменяется итоговой сводкой, один вызов учитывается один раз.';
const readBasis = 'Обращения к памяти учитываются по времени возврата, вычитается только сопоставленный текст. Автоупорядочивание в той же сессии не учитывается отдельно в экономии и обращениях.';
// The same view model feeds summary cards, session rows, drill-down and export.
const orderedSessions = u => u.sessions.slice().sort((a, b) => b.last - a.last || a.sessionId.localeCompare(b.sessionId));
function tokenView(u = {}) {
  const inputEstimate = u.estimatedInputTokens || 0;
  const outputEstimate = u.estimatedOutputTokens || 0;
  const estimated = inputEstimate + outputEstimate;
  const requests = (u.requests || 0) + (u.missingRequests || 0);
  const part = (known, actual, estimate) => estimate ? `≈ ${num(actual + estimate)}` : known ? num(actual) : '—';
  const input = part(u.inputKnown, u.inputTokens, inputEstimate);
  const output = part(u.outputKnown, u.outputTokens, outputEstimate);
  const total = estimated ? `≈ ${num(u.effectiveTokens)}` : u.requests ? num(u.totalTokens) : requests ? 'не передано' : '—';
  const reported = u.requests ? num(u.totalTokens) : '—';
  const split = u.unclassifiedTokens && input === '—' && output === '—' ? 'не разделено' : `${input} / ${output}`;
  const sources = [];
  if (estimated && u.requests) sources.push(`факт ${reported}`);
  if (u.estimatedTokens) sources.push(`окно ${num(u.estimatedTokens)}`);
  if (estimated > (u.estimatedTokens || 0)) sources.push(`офлайн ${num(estimated - (u.estimatedTokens || 0))}`);
  if (u.unclassifiedTokens) sources.push(`не разделено ${num(u.unclassifiedTokens)}`);
  if (u.missingInputs || u.missingOutputs) sources.push(u.effectiveTokens || u.requests ? 'частично отсутствует' : 'нет оцениваемого текста');
  const basis = sources.join(' · ') || (requests ? 'факт' : 'нет данных об использовании');
  return { requests, input, output, split, total, reported, basis, estimated };
}
const toolRate = a => a.originalTokens > 0 ? pct(a.savedRatioPct) : '0.0% · нет оптимизаций';
function coverage(u) {
  const v = tokenView(u);
  const notes = [v.requests ? `${num(v.requests)} запросов` : 'нет записей о запросах'];
  if (v.requests) notes.push(v.basis);
  if (u?.missingRequests) notes.push(`${num(u.missingRequests)} без факт. данных`);
  if (u?.unknownRequests) notes.push(`${num(u.unknownRequests)} невозможно оценить`);
  if (u?.unavailable) notes.push(`${num(u.unavailable)} сессий с неполными записями`);
  return notes.join(' · ');
}
function usageText(u) {
  const v = tokenView(u);
  return `Использование ${v.total} Tokens · ввод / вывод ${v.split} · ${coverage(u)}`;
}
function requestComparison(u) {
  const x = u?.comparison;
  const saved = x?.savedTokens;
  const original = knownTokens(x?.originalTokens);
  const { total: recorded, input, output, requests } = tokenView(u);
  const rows = [
    ['ввод', knownTokens(x?.originalInputTokens), input],
    ['вывод', knownTokens(x?.originalOutputTokens), output],
    ...(u?.unclassifiedTokens ? [['не разделено', '—', num(u.unclassifiedTokens)]] : []),
    ['итого', original, recorded],
  ];
  const trace = requests ? `Запросы с прослеживаемой оптимизацией ${knownTokens(x?.affectedRequests)} / ${num(requests)}` : 'нет прослеживаемых запросов';
  const cache = Number.isFinite(x?.cachedInputTokens) ? `Факт. попадания BYOK ${num(x.cachedInputTokens)} Tokens` : 'ввод и вывод дедуплицируются по запросам';
  const change = saved < 0 ? 'оценочный чистый рост' : 'оценочное чистое уменьшение';
  const amount = Number.isFinite(saved) ? num(Math.abs(saved)) : '—';
  const rate = Number.isFinite(x?.savedRatioPct) ? pct(x.savedRatioPct) : x?.affectedRequests ? 'нет сопоставимого знаменателя' : requests ? '0.0% · нет связанных оптимизаций' : rateText(u?.rate);
  const result = `${change} ${amount} Tokens · доля оценочной экономии ${rate}`;
  const color = savingColor(saved);
  return { rows, trace, cache, change, amount, rate, result, color, original, recorded };
}
function comparisonBar(u) {
  const { original, recorded, trace, change, amount, rate, color } = requestComparison(u);
  return `<div class="request-comparison">
    <div>Оценочный исходный объём запросов → текущее использование<b>${original} → ${recorded}</b></div>
    <div>${change}<b class="${color}">${amount}</b></div>
    <div>Доля оценочной экономии<b class="${color}">${rate}</b></div>
    <span>${trace}</span>
  </div>`;
}
function retrievalText(a, u) {
  const parts = [];
  if (Number.isFinite(u?.foldRetrievedTokens)) {
    const net = a.savedTokens - u.foldRetrievedTokens;
    parts.push(`Обращения к инструментам ${num(u.foldRetrievedTokens)} · текст инструментов${net < 0 ? 'рост' : 'уменьшение'} ${num(Math.abs(net))}`);
  }
  if (Number.isFinite(u?.handoffRetrievedTokens)) parts.push(`Межсессионные обращения ${num(u.handoffRetrievedTokens)}`);
  return parts.length ? parts.join(' · ') + ' Tokens' : 'нет статистики обращений';
}
function unmatchedText(c) {
  if (!c.unmatchedAbsolute) return '';
  return `Есть ${num(c.unmatchedAbsolute)} Tokens изменений без надёжной цены, не пересчитано в Credits.`;
}
function pricingText(c) {
  const basis = { request: `Оценка по запросам ${num(c.pricedRequests)} шт.`, visible: 'оценка по видимому тексту',
    mixed: 'операции + дооценка', session: 'оценка по средней цене сессий того же канала' };
  const scope = c.partial ? ' · только известная часть' : '';
  return (basis[c.pricing] || (c.saved === 0 ? 'чистое изменение ноль' : 'нет подходящей цены')) + scope;
}
function creditTotals(c) {
  return `<div class="totals-row credit-totals">
    ${metric(windows[range] + ' зафиксировано · Credits', credit(c.spent), `<span class="meta">${num(c.allRequests)} запросов · ${num(c.requests)} с квитанцией списания</span>`)}
    ${metric(c.partial ? 'известная часть · оценочный исходный расход' : 'оценочный исходный расход', credit(c.original), `<span class="meta">${num(c.sessions.length)} сессий с использованием</span>`)}
    ${metric('оценочная экономия', credit(c.saved), `<span class="meta">${pricingText(c)}</span>`, c.saved < 0 ? 'increased' : 'saved')}
    ${metric(windows[range] + ' · доля экономии', rateText(c.rate).split(' · ')[0], `<span class="rate-note">${esc(rateLabels[c.rate.basis])}</span>` + (c.savedRatioPct == null ? '' : meter(c.saved, c.original)))}
    ${iconButton('accounting', 'Info', 'Методика расчёта и накопленные детали')}
  </div>`;
}
function tokenTotals(a, u) {
  const pair = a.originalTokens ? `${num(a.originalTokens)} → ${num(a.externalTokens)}` : 'нет записей об оптимизации';
  const v = tokenView(u);
  const bar = (actual, estimate) => {
    const value = (actual || 0) + (estimate || 0);
    return value ? meter(value, u.effectiveTokens) : '';
  };
  return `<div class="totals-row usage-totals">
    ${metric(`${windows[range]} использование · Tokens`, v.total, `<span class="meta">${coverage(u)}</span>`)}
    ${metric('ввод запросов', v.input, bar(u?.inputTokens, u?.estimatedInputTokens))}
    ${metric('вывод запросов', v.output, bar(u?.outputTokens, u?.estimatedOutputTokens))}
    ${metric('Оценочное сокращение текста инструментов', a.originalTokens ? num(a.savedTokens) : '—',
      `<span class="meta">${pair} ${a.originalTokens ? `<span class="rate">${toolRate(a)}</span>` : ''}</span>`, a.savedTokens < 0 ? 'increased' : 'saved')}
    ${iconButton('accounting', 'Info', 'Методика расчёта и накопленные детали')}
  </div>`;
}
// One presentation for the dialog and Markdown. These amounts are a
// separate counterfactual, never an addend to the legacy comparison.
function economicsSummary(e) {
  const change = e.savedTokens < 0 ? 'рост' : 'уменьшение';
  const amount = Number.isFinite(e.savedTokens) ? num(Math.abs(e.savedTokens)) : '—';
  const auto = e.calibratedRequests ? `Ожидается предотвращено сжатий ${num(e.avoided)} раз` : 'нет доступного сравнения с автосжатием';
  return { change, amount, auto };
}
function channelRows(e) {
  const rows = [];
  for (const [id, name] of [['official', 'Qoder официальный (включая неотмеченные)'], ['byok', 'внешний BYOK'], ['unassigned', 'не распределено']]) {
    const c = e.channels[id];
    if (!c.requests && !c.savedTokens && !c.unpricedFallbacks) continue;
    const total = c.input + c.output + (c.unclassifiedTokens || 0);
    const current = c.estimatedVolume ? `≈ ${num(c.volume)}` : c.missingVolume && !c.volume ? '—' : num(c.volume);
    rows.push([`${name} · запросы / текущий объём`, `${num(c.requests)} / ${current}`],
      [`${name} · факт / дооценка Tokens`, `${total || c.reportedRequests ? num(total) : '—'} / ${c.estimatedVolume ? num(c.estimatedVolume) : '—'}`],
      [`${name} · чистое уменьшение Tokens`, knownTokens(c.affected || c.fallbackPriced || c.unpricedFallbacks ? c.savedTokens : null)],
      [`${name} · списано / оценочная экономия Credits`, `${credit(c.spent)} / ${credit(c.savedCredits)}`],
      [`${name} · оценочный исходный расход / доля экономии`, `${credit(c.originalCredits)} / ${rateText(c.rate)}`]);
  }
  return rows;
}
function economicsRows(e) {
  const auto = e.calibratedRequests > 0;
  const { change, amount } = economicsSummary(e);
  const pair = (a, b) => `${knownTokens(a)} / ${knownTokens(b)}`;
  const life = summary.lifetimeEconomics;
  return [
    [`Сводная оценка${change} (Tokens)`, amount],
    ['Использование за период / сводная доля экономии', `${tokenView(summary.usage).total} / ${rateText(e.tokenRate)}`],
    ['Сводный оценочный исходный объём', knownTokens(e.originalTokens)],
    ['Списано / оценочная экономия Credits', `${credit(e.spent)} / ${credit(e.savedCredits)}`],
    ['Оценочный исходный расход за период / доля экономии', `${credit(e.partialPrice ? null : e.originalCredits)} / ${rateText(e.rate)}`],
    ['Только известная часть · оценочный исходный расход / доля экономии', `${credit(e.originalCredits)} / ${subsetRate(e.knownCreditRatioPct)}`],
    ['Покрытие квитанциями списаний / отсутствующие квитанции', `${pct(e.receiptCoveragePct)} / ${num(e.missingReceipts)}`],
    ['Сверяемо по операциям · списано / оценочная экономия', `${credit(e.linkedSpent)} / ${credit(e.linkedSaved)}`],
    ['Сверяемо по операциям · доля экономии', subsetRate(e.linkedRatioPct)],
    ['Покрытие списаний / не включено в операции', `${pct(e.coveragePct)} / ${credit(e.unlinkedSpent)}`],
    ['Накопленное чистое уменьшение Tokens / экономия Credits', `${knownTokens(life?.savedTokens)} / ${credit(life?.savedCredits)} · ${rateText(life?.tokenRate)}`],
    ['Накопленный оценочный исходный расход / доля экономии', `${credit(life?.originalCredits)} / ${rateText(life?.rate)}`],
    ...channelRows(e),
    ['Относимые запросы / всего запросов', pair(e.affected - (e.contextTransfers || 0), e.requests)],
    ...(e.contextTransfers ? [['Продолжения, подтверждённые только по тексту (без цены)', num(e.contextTransfers)]] : []),
    ['Дооценённые или неполные запросы / из них без факт. ввода и данных окна', pair(e.estimated, e.visibleOnly)],
    ['Число продолжений / неполный источник', pair(e.transfers, e.partialTransfers)],
    ['Источник продолжения: диалог / инструменты / доп. текст', `${pair(e.sourceText, e.sourceTools)} / ${num(e.sourceAttachments)}`],
    ['Стоимость карты продолжения (учтена)', num(e.cards)],
    ['Накопительно по операциям: разница продолжений / сокращение инструментов', pair(e.handoffCarry, e.toolCarry)],
    ['Вычтено по операциям: обращения / подсказки Hook', pair(e.readCarry, e.hookCarry)],
    ['Выборка автосжатия / сопоставимые запросы', pair(e.samples, e.calibratedRequests)],
    ['Ожидается предотвращено автосжатий', auto ? `${num(e.avoided)} раз` : '—'],
    ['Предотвращённый ввод сжатия / вывод сводки', auto ? pair(e.compactInput, e.compactOutput) : '—'],
    ['Вычтено: история, которая иначе не отправлялась бы после сжатия сессии', auto ? num(e.baselineReduction) : '—'],
    ['Чистая разница без моделирования автосжатия', knownTokens(e.withoutCompaction)],
    ['Разовый пересчёт: инструменты / продолжение / обращения', `${pair(e.toolFallback, e.handoffFallback)} / ${num(e.readFallback)}`],
    ['Чистая сумма разового пересчёта / затронутые сессии', pair(e.fallback, e.fallbackSessions)],
    ...(e.channels.byok.requests ? [
      ['Попадания в кэш BYOK / учтённый ввод · доля попаданий', e.cacheRows ? `${pair(e.hits, e.cacheInput)} · ${pct(e.hitRatioPct)}` : 'не передано'],
      ['Промахи BYOK / переданные записи', pair(e.cacheRows ? e.misses : null, e.writeRows ? e.writes : null)],
      ...(e.cacheRows ? [
        ['Верхняя граница возможно перестроенного префикса BYOK', e.rebuildRows ? num(e.rebuildBound) : '—'],
        ['Взвешенные единицы BYOK: низ / высок', `${credit(e.cacheUnitsLow)} / ${credit(e.cacheUnits)}`],
        ['Взвешенные Credits BYOK: низ / высок', `${credit(e.weightedCreditsLow)} / ${credit(e.weightedCredits)}`],
        ['Ожидаемое число запросов до окупаемости продолжения BYOK', knownTokens(e.breakeven)],
      ] : []),
    ] : []),
    ['По операциям / средняя по сессии / видимый текст Credits', `${credit(e.directCredits)} / ${credit(e.averageCredits)} / ${credit(e.visibleCredits)}`],
    ['С ценой / недостаточно данных / бесплатные запросы', `${pair(e.priced, e.unpriced)} / ${num(e.exempt)}`],
    ['Неоценённая чистая сумма / абсолют (Tokens)', pair(e.unpricedTokens, e.unpricedAbsolute)],
    ['Отсутствующие или неполные записи сессий', num(e.incomplete)],
  ];
}
function economicsNotes(e) {
  return [
    'Общая доля экономии от списаний = сводная оценочная экономия ÷ (все списания + сводная оценочная экономия). Доля по операциям учитывает только биллинговые запросы, сопоставимые с оптимизацией и полезным использованием, без разовой дооценки. Покрытие считается по сумме списаний.',
    'Карта продолжения, обращения и подсказки уже учтены. При отсутствии связи с запросом разовая дооценка выполняется по проверяемой текстовой разнице. Сводную оценку и прежнее сравнение по операциям складывать нельзя. Отрицательное значение означает рост расхода.',
    'Автосжатие использует подтверждённые выборки того же канала, той же модели и того же окна до данного запроса и вычитает историю, которая не отправлялась бы после сжатия сессии. При отсутствии выборок этот пункт не добавляется.',
    'Для официальных и неотмеченных запросов оценка идёт по списаниям и обработанному объёму. «—» означает недостаток данных; части без переданной цены указываются только в Tokens.',
    ...(e.cacheRows ? ['Взвешиваются только валидные записи кэша внешнего BYOK: обычный ввод и запись 1, попадание 0.1, вывод 4. Веса — не тариф провайдера; скидка на обращения и подсказки не превышает фактических попаданий; для низкой оценки дополнительно вычитается возможная граница перестроения.'] : []),
  ];
}
function economicsBar(e) {
  if (!e) return '';
  const { change, amount, auto } = economicsSummary(e);
  const coverage = e.fallbackSessions ? `включая ${num(e.fallbackSessions)} сессий с разовым пересчётом` : e.contextTransfers ? `включая ${num(e.contextTransfers)} продолжений только по тексту` : `связано ${num(e.affected)} запросов`;
  return `<div class="econ-bar"><div><span>Сводная оценка · ${change}</span><strong class="${savingColor(e.savedTokens)}">${amount} Tokens</strong><small>доля экономии ${rateText(e.tokenRate)}</small></div>
    <div><span>${coverage}</span><span>${auto}</span></div>
    <div><span>${e.partialPrice ? 'частично оценено · ' : ''}экономия Credits</span><strong>${credit(e.savedCredits)}</strong></div>
    <button type="button" class="outline" data-act="accounting">Показать сводные детали</button></div>`;
}
function economicsDetail(e) {
  if (!e) return '';
  return `<h3>Проактивная оптимизация контекста · сводная оценка</h3><table class="request-table econ-table"><tbody>${economicsRows(e).map(([label, value]) =>
    `<tr><th scope="row">${esc(label)}</th><td>${esc(value)}</td></tr>`).join('')}</tbody></table>${economicsNotes(e).map(t => `<p>${esc(t)}</p>`).join('')}`;
}

function renderTotals() {
  const { accounting: a, usage: u } = summary;
  const slim = active !== 'overview';
  const section = $('#totals');
  section.setAttribute('aria-label', unit === 'credits' ? 'Использование Credits и оценочная экономия' : 'Использование запросов, оценочная экономия и сокращение текста инструментов');
  section.classList.toggle('slim', slim);
  let markup = unit === 'credits' ? creditTotals(summary.credits) : tokenTotals(a, u);
  if (!slim) {
    if (unit === 'tokens') markup += comparisonBar(u);
    markup += economicsBar(summary.economics);
    const note = unit === 'credits' ? 'Из оценочной экономии вычтены сопоставимые обращения' : 'Доля сокращения инструментов считается только по оптимизированному тексту';
    markup += `<div class="scope-note"><span>${esc(periodText(summary))} · ${note}</span><span>оценка · ${retrievalText(a, u)}</span></div>`;
  }
  if (section.dataset.snapshot !== markup) {
    section.innerHTML = markup;
    section.dataset.snapshot = markup;
  }
}
const stages = [['compression', 'Сжатие вывода', 'teal'], ['rewrite', 'Сжатие после переписывания', 'blue'], ['fold', 'Свёртка контекста', 'amber']];
function sources(a) {
  const sizes = stages.map(([key]) => Math.max(0, a.breakdown[key].savedTokens));
  const total = sizes.reduce((sum, value) => sum + value, 0);
  const start = sizes[0] * 100 / (total || 1);
  const end = (sizes[0] + sizes[1]) * 100 / (total || 1);
  const rows = stages.map(([key, label, color], i) => `<button class="legend-row" data-tab="${key === 'fold' ? 'context' : key}">
    <i class="swatch ${color}"></i>${label}<b>${num(a.breakdown[key].savedTokens)}</b><span>${total && a.breakdown[key].savedTokens >= 0 ? pct(sizes[i] * 100 / total) : '—'}</span></button>`).join('');
  return `<div class="sources"><h2>Источники сокращения текста инструментов · оценка</h2><div class="source-body">
    <div class="donut" style="--first:${start}%;--second:${end}%" data-empty="${!total}">
      <span><strong>${toolRate(a)}</strong>доля сокращения</span>
    </div><div class="legend">${rows}</div></div>
    <small class="meta">${total === a.savedTokens ? 'Доли рассчитаны по уменьшению на каждом этапе, включая свёртку.' : 'Отрицательное значение означает рост текста; доли считаются только по уменьшениям.'}</small></div>`;
}
function accountingInfo() {
  const { rows, result, trace, cache } = requestComparison(summary.usage);
  const usage = `<p>${esc(periodText(summary))}</p>${economicsDetail(summary.economics)}<h3>${windows[range]} · использование запросов</h3>
    <table class="request-table"><thead><tr><th scope="col">Tokens</th><th scope="col">оценочный исходный объём</th><th scope="col">текущий объём</th></tr></thead>
    <tbody>${rows.map(([item, original, current]) => `<tr><th scope="row">${item}</th><td>${original}</td><td>${current}</td></tr>`).join('')}</tbody></table>
    <p><b>${result}</b></p><p>${trace} · ${cache}</p><p>${coverage(summary.usage)}.${usageBasis}</p><p>${comparisonBasis}</p>
    <h3>Оценка обращений за период</h3><p>${retrievalText(summary.accounting, summary.usage)}</p><p>${readBasis}</p>`;
  if (summary.credits) {
    const c = summary.credits;
    const all = summary.lifetimeCredits;
    showModal('Методика расчёта Credits', `<p>Дедуплицированная сводка по биллинговым запросам из локальных сессий, используются записанные Qoder Credits со скидкой. Каждая сессия считается отдельно. При отсутствии цены указывается «справочно Tokens» и не используется как доля стоимости.</p>
      <h3>С установки · доля экономии ${rateText(all.rate)}</h3><div class="metrics">${metric('Зафиксированный расход', credit(all.spent))}${metric(all.partial ? 'исходный расход известной части' : 'оценочный исходный расход', credit(all.original))}${metric('оценочная экономия', credit(all.saved))}</div>
      <p>${windows[range]} · ${pricingText(c)}.${creditBasis}</p><p>${creditFormula}</p>
      ${usage}
      <h3>${windows[range]} · покрытие данных</h3>
      <div class="line">Биллинговые запросы с оценкой числа токенов<b>${num(c.estimatedRequests)} / ${num(c.requests)}</b></div>
      <div class="line">Бесплатные запросы<b>${num(c.nonBillable)}</b></div>
      <div class="line">Запросы с неполными биллинговыми полями<b>${num(c.unknown)}</b></div>
      <div class="line">Сессии с отсутствующими или частично прочитанными записями<b>${num(c.unavailable)}</b></div>
      <div class="line">Межсессионные продолжения: оценочное чистое уменьшение<b>${num(c.handoffTokens)} Tokens</b></div>
      ${c.unmatchedAbsolute ? `<p class="warn">${unmatchedText(c)}</p>` : ''}`);
    return;
  }
  const data = range === 'all' ? [summary.accounting] : [summary.accounting, summary.lifetime];
  showModal('Методика расчёта и накопленные детали', usage + `<p>${toolBasis}</p>` + data.map(a => `<h3>${windows[a.window]} · оценка текста инструментов · ${toolRate(a)}</h3>
    <div class="metrics">${metric('до оптимизации', num(a.originalTokens))}${metric('после оптимизации', num(a.externalTokens))}${metric('уменьшение', num(a.savedTokens))}</div>
    ${meter(a.savedTokens, a.originalTokens)}
    ${stages.map(([key, label]) => `<div class="line">${label}<b>${num(a.breakdown[key].savedTokens)}</b></div>`).join('')}`).join('') +
    `<p>Тренд и список сессий учитывают только сжатие инструментов. Верхнее сокращение текста инструментов также включает свёртку.</p>
    <p>CCR использует правила оценки иероглифов CJK и другого текста ядра: при обычной свёртке примерно 4 символа считаются за 1 Token. Страницы свёртки оцениваются по блокам независимо. Фактическое использование зависит от токенизации модели, истории сообщений и последующих обращений.</p>`);
}
function trend(d) {
  const rows = d.trend || [];
  const peak = Math.max(1, ...rows.map(x => x.beforeTokens));
  const unit = 10 ** Math.floor(Math.log10(peak));
  const ceiling = Math.ceil(peak / unit) * unit;
  const step = Math.max(1, Math.ceil(rows.length / 8));
  const bins = rows.map((row, i) => {
    const title = `${row.label} · оценочное уменьшение ${num(row.savedTokens)} · доля экономии ${toolPct(row)} · после оптимизации ${num(row.afterTokens)} · ${num(row.calls)} вызовов`;
    const label = i % step === 0 ? row.label : '';
    return `<button class="bin" data-bucket="${esc(row.key)}" aria-pressed="${row.key === bucket}" title="${esc(title)}" aria-label="${esc(title)}">
      <span class="stack"><i class="teal" style="height:${row.savedTokens * 100 / ceiling}%"></i><i class="silver" style="height:${row.afterTokens * 100 / ceiling}%"></i></span>
      <span class="axis">${esc(label)}</span></button>`;
  }).join('');
  return `<div class="trend"><div class="toolbar"><h2>Тренд сжатия инструментов · оценка</h2>
    <span class="key"><i class="swatch teal"></i>уменьшение<i class="swatch silver"></i>после сжатия</span></div>
    ${!rows.some(r => r.calls) ? empty('В текущем периоде нет вызовов инструментов') :
      `<div class="plot"><div class="scale">${[1, .75, .5, .25, 0].map(r => `<span>${short(ceiling * r)}</span>`).join('')}</div>
      <div class="plot-scroll"><div class="bins" style="min-width:${Math.max(220, rows.length * 13)}px">${bins}</div></div></div>`}
    <small class="meta">Тренд и детали сессий содержат только сжатие. Нажмите на столбец, чтобы отфильтровать сессии ниже.</small>
  </div>`;
}
function pager(total) {
  if (total <= pageSize) return '';
  return `<div class="pager">${num(offset + 1)} – ${num(Math.min(offset + pageSize, total))} / ${num(total)}
    ${iconButton('previous', 'ChevronLeft', 'Назад', offset ? '' : 'disabled')}
    ${iconButton('next', 'ChevronRight', 'Вперёд', offset + pageSize < total && offset + pageSize <= 100000 ? '' : 'disabled')}</div>`;
}
function search(placeholder) {
  return `<label class="search">${icon('Search')}<input type="search" id="query" maxlength="128" autocomplete="off" aria-label="${placeholder}" placeholder="${placeholder}" value="${esc(queries[active])}"></label>`;
}
function options(pairs, selected) {
  return pairs.map(([key, label]) => `<option value="${esc(key)}" ${key === selected ? 'selected' : ''}>${esc(label)}</option>`).join('');
}
function jump(row) {
  if (!host.openLinks || !row.canOpenSession || !row.sessionId) return '';
  return iconButton('jump', 'ArrowUpRight', 'Открыть сессию в Qoder', `data-id="${esc(row.sessionId)}"`);
}
function sessionRows(d) {
  if (!d.sessions.length) {
    if (queries.overview || bucket) return empty('Нет подходящих сессий', '<button class="outline" data-act="reset">Сбросить фильтры</button>');
    if (d.hasHistoryRecords && range !== 'all') return empty('В текущем периоде нет сессий', '<button class="outline" data-window="all">Показать с установки</button>');
    return empty('Сессии появятся здесь после первой записи сжатия инструментов.', '<button class="outline" data-act="diagnose">Проверить Hook</button>');
  }
  return `${d.titleSearchTruncated ? '<p class="warn">Сессий много, совпадение по заголовку охватывает только часть сессий.</p>' : ''}
    <div class="session grid-head"><span>Сессия / проект · ${num(d.totalSessionCount)}</span><span>вызовы инструментов</span><span>до сжатия</span><span>после сжатия</span><span>оценочное уменьшение</span><span>доля сокращения</span></div>
    ${d.sessions.map(s => {
      const subtitle = [s.projectName, s.gitBranch, s.timeRangeText].filter(Boolean).join(' · ');
      const title = s.sessionTitle || s.sessionId || 'без идентификатора сессии';
      return `<div class="session-wrap"><div class="session">
        <button class="subject" data-act="session" data-id="${esc(s.sessionKey)}" aria-expanded="false">${icon('ChevronRight')}
          <span>${clip(title)}<small class="meta">${clip(subtitle)}</small></span></button>
        <span title="${esc(Object.entries(s.opCounts).map(([k, v]) => (operations[k] || k) + ' ' + v).join(' · '))}">${num(s.calls)}</span>
        <span>${num(s.beforeTokens)}</span><span>${num(s.afterTokens)}</span><b class="positive">${num(s.savedTokens)}</b>
        <span class="ratio">${s.ratioPct == null ? '' : meter(s.savedTokens, s.beforeTokens)}${toolPct(s)}</span><div>${jump(s)}</div>
      </div><div class="detail" hidden></div></div>`;
    }).join('')}${pager(d.totalSessionCount)}`;
}
function creditOverview(d, c) {
  const titles = new Map(d.sessions.map(s => [s.sessionId, s]));
  const peak = Math.max(0, ...c.trend.map(row => row.spent));
  const step = Math.ceil(c.trend.length / 6);
  const bars = c.trend.map((row, i) => {
    const label = c.window === '7d' ? row.key.slice(5) : row.key;
    const title = `${row.key} · ${creditStatus(row)} Credits · ${row.requests} запросов · доля экономии ${rateText(row.rate)}`;
    return `<div class="bin" role="img" title="${esc(title)}" aria-label="${esc(title)}">
      <span class="stack"><i class="teal" style="height:${peak && row.spent ? row.spent * 100 / peak : 0}%"></i></span>
      <span class="axis">${i % step ? '' : esc(label)}</span></div>`;
  }).join('');
  const chart = bars ? `<div class="plot"><div class="scale">${[1, .75, .5, .25, 0].map(r => `<span>${credit(r * peak)}</span>`).join('')}</div>
    <div class="plot-scroll"><div class="bins" style="min-width:${Math.max(185, c.trend.length * 42)}px">${bars}</div></div></div>`
    : empty(c.spent == null ? 'Нет биллинговых данных. Завершите один диалог и обновите, чтобы увидеть сессии с поддержкой Credits.' : 'В текущем периоде только бесплатные запросы');
  const rows = c.sessions.map(s => {
    const session = titles.get(s.sessionId);
    const name = session?.sessionTitle || s.sessionId;
    return `<div class="credit-row" data-session="${esc(s.sessionId)}">
      <span>${clip(name)}<small>${esc(date(s.last))} · ${num(s.requests)} запросов · ${num(s.receipts)} с квитанцией списания</small></span>
      <span>${creditStatus(s)}</span><span>${credit(s.original)}</span>
      <b class="${savingColor(s.saved)}">${credit(s.saved)}</b>
      ${rateCell(s.rate)}<div>${session ? jump(session) : ''}</div></div>`;
  }).join('');
  return `<div class="charts"><div class="trend"><div class="toolbar"><h2>Тренд расхода</h2><span class="key"><i class="swatch teal"></i>фактические Credits</span></div>${chart}</div>
    <div class="sources credit-scope"><h2>Область учёта</h2>
      <div class="line">Расход с установки<b>${credit(summary.lifetimeCredits.spent)} Credits</b></div>
      <div class="line">Биллинговые запросы с оценочными Tokens<b>${num(c.estimatedRequests)} / ${num(c.requests)}</b></div>
      <div class="line">Использование запросов<b>${tokenView(summary.usage).total} Tokens</b></div>
      <div class="line">Бесплатные запросы<b>${num(c.nonBillable)}</b></div>
      <div class="line">Покрытие квитанциями списаний<b>${pct(c.receiptCoveragePct)}</b></div>
      ${c.partial ? `<small class="warn">доля экономии ${rateText(c.rate)}. Непереданные списания не считаются нулём.</small>` : ''}
      <div class="line">Доля экономии, сверяемая по операциям<b>${subsetRate(c.linkedRatioPct)}</b></div>
      <div class="line">Покрытие списаний<b>${pct(c.coveragePct)}</b></div>
      <div class="line">Списания вне операций<b>${credit(c.unlinkedSpent)} Credits</b></div>
      ${c.unmatchedAbsolute ? `<small class="warn">${unmatchedText(c)}</small>` : ''}
      ${c.unavailable || c.unknown ? `<small class="warn">Суммируются только читаемые записи, ${num(c.unavailable)} сессий с неполными записями, ${num(c.unknown)} запросов без биллинговых полей.</small>` : ''}
      <button data-act="credit-info" class="outline">${icon('Info')}Показать основу оценки</button></div></div>
    <div class="toolbar records-head"><h2>Расход по сессиям · Credits</h2>${host.downloadFile ? iconButton('report', 'Download', 'Экспорт отчёта Markdown') : ''}</div>
    ${rows ? `<div class="credit-row grid-head"><span>Сессия / последний запрос</span><span>фактический расход</span><span>оценочный исходный расход</span><span>оценочная экономия</span><span>доля экономии</span><div></div></div>${rows}` : ''}`;
}
function tokenSessions(d, u) {
  if (!u?.sessions?.length) return '';
  const titles = new Map(d.sessions.map(s => [s.sessionId, s]));
  const rows = orderedSessions(u).map(s => {
    const item = titles.get(s.sessionId);
    const v = tokenView(s);
    return `<div class="credit-row token-row" data-session="${esc(s.sessionId)}">
      <span>${clip(item?.sessionTitle || s.sessionId)}<small>${esc(date(s.last))} · ${num(v.requests)} запросов</small></span>
      <span class="token-amount">${v.total}<small>${v.basis}</small></span>
      <span class="token-split"><span class="split-label">ввод / вывод </span>${v.split}</span>
      <b class="${savingColor(s.savedTokens)}">${num(s.savedTokens)}</b>${rateCell(s.rate)}<div>${item ? jump(item) : ''}</div></div>`;
  }).join('');
  return `<h2 class="records-head">Расход по сессиям · Tokens</h2>
    <small class="usage-key">≈ = с дооценкой · — = нет данных · не разделено = только итог. Экономия Tokens не означает фактическое списание.</small>
    <div class="credit-row token-row grid-head"><span>Сессия / последний запрос</span><span>объём</span><span>ввод / вывод</span><span>оценочная экономия</span><span>доля экономии</span><div></div></div>${rows}`;
}
function overviewView(d) {
  if (summary.credits) return creditOverview(d, summary.credits);
  const filter = d.trend.find(r => r.key === bucket);
  return `<div class="charts">${trend(d)}${sources(summary.accounting)}</div>
    ${tokenSessions(d, summary.usage)}
    <div class="toolbar records-head"><h2>Детали сессий · оценка сжатия инструментов</h2>
    ${filter ? `<button data-act="reset" class="outline">${esc(filter.label)} ${icon('X')}</button>` : ''}
    <div class="filters">${search('Поиск сессий, проектов или веток')}
      <select id="sort" aria-label="Сортировка сессий">${options([['recent', 'недавно активные'], ['saved', 'максимальное уменьшение']], sort)}</select>
      ${host.downloadFile ? iconButton('report', 'Download', 'Экспорт отчёта Markdown') : ''}</div></div>
    <div id="records">${sessionRows(d)}</div>`;
}
async function loadSession(button, beforeId) {
  const detail = button.closest('.session-wrap').querySelector('.detail');
  if (!beforeId && !detail.hidden) {
    button.setAttribute('aria-expanded', false);
    detail.hidden = true;
    detail.replaceChildren();
    return;
  }
  if (!beforeId) {
    detail.hidden = false;
    button.setAttribute('aria-expanded', true);
    const session = overview.sessions.find(s => s.sessionKey === button.dataset.id);
    const measured = summary.usage?.sessions?.find(s => s.sessionId === session?.sessionId);
    detail.innerHTML = `<p class="usage-detail">${windows[range]} · ${usageText(measured)}</p>`;
  }
  const target = document.createElement('div');
  target.textContent = 'Загрузка…';
  detail.querySelector('[data-act="more-items"]')?.remove();
  detail.append(target);
  const args = { sessionId: button.dataset.id, window: range, limit: pageSize };
  if (beforeId) args.beforeId = beforeId;
  if (overview.snapshotMaxId) args.maxId = overview.snapshotMaxId;
  if (queries.overview) args.query = queries.overview;
  if (bucket) args.bucket = bucket;
  try {
    const page = await tool('get_tokenless_session_items', args);
    target.innerHTML = page.items.map(item => `<button class="item" data-act="diff" data-id="${item.id}">
      <span class="meta">${esc(item.timeText)}</span>${pill(operations[item.op] || item.op)}${clip(item.snippet || item.toolUseId)}
      <b>${num(item.savedTokens)} · ${toolPct(item)}</b>${icon('FileDiff')}</button>`).join('') || empty('Больше записей нет');
    if (page.hasMore) target.insertAdjacentHTML('beforeend', `<button data-act="more-items" data-before="${page.nextBeforeId}">${icon('ChevronDown')}Загрузить ещё</button>`);
  } catch (err) { target.textContent = err.message; }
}

function metrics(pairs) {
  return `<div class="metrics">${pairs.map(([name, value]) => metric(name, value)).join('')}</div>`;
}
function heading(title, tail = '') {
  return `<div class="toolbar records-head"><h2>${esc(title)}</h2>${tail}</div>`;
}
function comparison(item) {
  return `<div class="comparison">${['before', 'after'].map((side, i) =>
    `<div><h3>${i ? 'после оптимизации' : 'до оптимизации'} · ≈ ${num(item[side + 'Tokens'])} Tokens ${item[side + 'Truncated'] ? ' (фрагмент)' : ''}</h3>
    ${pre(item[side + 'Text'] ?? 'оригинал очищен')}</div>`).join('')}</div>`;
}
function compressionView(v) {
  const s = v.summary;
  return metrics([['вызовы сжатия', num(s.calls)], ['до сжатия · оценочные Tokens', num(s.beforeTokens)], ['после сжатия · оценочные Tokens', num(s.afterTokens)], ['сэкономлено места', bytes(s.savedBytes)]]) +
    heading('Вывод инструментов', `<div class="chips">${v.byOperation.map(op => pill(`${op.label} · ${num(op.calls)}`)).join('')}</div>`) +
    (v.records.map(r => `<details><summary>${pill(r.label)}${clip(r.snippet || r.toolUseId)}<span class="meta">${date(r.tsMs)}</span>
      <b class="positive">≈ ${num(r.savedTokens)} Tokens · ${toolPct(r)}</b>${icon('ChevronDown')}</summary>
      <div class="detail"><p>${esc(r.sessionId)} · ${esc(r.toolUseId)}</p>${comparison(r)}
      <button data-act="diff" data-id="${r.id}">${icon('FileDiff')}Полное сравнение</button></div></details>`).join('') || empty('В текущем периоде нет записей сжатия')) + pager(v.total);
}
function rewriteView(v) {
  const s = v.summary;
  const states = { applied: ['переписано', 'positive'], pending: ['ожидает подтверждения', 'warn'], unchanged: ['исходная команда', ''] };
  return metrics([['вызовы команд', num(s.totalCalls)], ['переписано', num(s.changedCalls)], ['исходная команда', num(s.unchangedCalls)], ['ожидает подтверждения', num(s.pendingCalls)]]) +
    heading('Записи команд', `<span class="meta">Оценочное уменьшение сжатия вывода ${num(v.outputOptimization.savedTokens)} Tokens · ${toolPct(v.outputOptimization)}</span>`) +
    (v.records.map(r => `<details><summary>${pill(...(states[r.outcome] || [r.outcome]))}${clip(r.command)}
      <span class="meta">${date(r.createdAt)}</span>${icon('ChevronDown')}</summary><div class="detail">
      <span class="meta">${esc(r.sessionId)} · ${esc(r.toolUseId)}</span>
      <h3>Исходная команда</h3>${pre(r.command)}<h3>Результат переписывания</h3>${pre(r.rewrittenCommand)}
      <h3>Фактическое выполнение</h3>${pre(r.executedCommand || 'ожидает подтверждения')}</div></details>`).join('') || empty('В текущем периоде нет записей команд')) + pager(v.total);
}
function redactionView(v) {
  const s = v.summary;
  const flags = [['enabled', 'сокрытие'], ['credentials', 'учётные данные'], ['pii', 'персональные данные'], ['internalIp', 'внутренний IP']];
  return metrics([['локальные сопоставления', num(s.mappingCount)], ['всего срабатываний', num(s.hitsTotal)], ['тип', num(s.kinds)], ['занято хранилищем', bytes(s.dbBytes)]]) +
    heading('Сопоставления сокрытия · всё время', `<div class="chips">${flags.map(([k, label]) => pill(label + (v.settings[k] ? ' вкл' : ' выкл'), v.settings[k] ? 'positive' : '')).join('')}</div>`) +
    `<div class="chips">${v.byKind.map(row => pill(`${row.kind} · ${num(row.count)} записей · ${num(row.hits)} раз`)).join('')}</div>` +
    (v.records.map(r => `<div class="line"><div>${pill(r.kind)} <code>${esc(r.placeholder)}</code>
    <small class="meta">создано ${date(r.createdAt)} · последнее использование ${date(r.lastUsedAt)} · шифротекст ${bytes(r.cipherBytes)}</small></div>
    <b>${num(r.hits)} раз</b></div>`).join('') || empty('В локальном хранилище ещё нет сопоставлений сокрытия')) + pager(v.total);
}
function expandable(id, title, preview, badge, info) {
  return `<div class="expandable"><button class="expand" data-act="expand" data-id="${esc(id)}" aria-expanded="false">
    ${badge}<span>${clip(title)}<small class="meta">${clip(preview)}</small></span><small>${esc(info)}</small>
    ${icon('ChevronDown')}</button><div class="detail" hidden></div></div>`;
}
function memoryRows(v) {
  if (!v.settings.enabled) return empty('Локальный кэш отключён');
  return (v.items.map(r => expandable(r.id, r.title || r.id, r.snippet || r.command,
    pill(r.kind === 'manual' ? 'вручную' : 'авто', r.kind === 'manual' ? 'positive' : ''),
    `${bytes(r.sizeBytes)} · ${date(r.updatedAt)}`)).join('') || empty('Нет подходящих записей кэша')) + pager(v.total);
}
function memoryView(v) {
  const s = v.summary;
  return metrics([['читаемые записи', num(s.total)], ['автоархив', num(s.autoCount)], ['сохранено вручную', num(s.manualCount)], ['занято содержимым', bytes(s.totalBytes)]]) +
    heading('Локальный кэш · всё время', `<div class="filters">${search('Поиск по заголовку, содержимому, команде или тегам')}
      <select id="kind" aria-label="Тип кэша">${options([['', 'все типы'], ['auto', 'автоархив'], ['manual', 'сохранено вручную']], kind)}</select></div>`) +
    `<div id="records">${memoryRows(v)}</div>`;
}
function sourceContent(source) {
  return `<h3>${esc(source.id)} · ${num(source.contentChars ?? source.chars)} символов ${source.truncated ? ' (фрагмент)' : ''}</h3>
    <div class="meta">${esc(source.command || source.toolName)} · ${date(source.createdAt)}</div>${pre(source.content)}`;
}
async function expand(button) {
  const detail = button.nextElementSibling;
  const section = active;
  detail.hidden = !detail.hidden;
  button.setAttribute('aria-expanded', !detail.hidden);
  if (detail.hidden) {
    detail.replaceChildren();
    return;
  }
  const content = document.createElement('div');
  content.textContent = 'Загрузка…';
  detail.replaceChildren(content);
  const field = section === 'memory' ? 'memoryId' : 'blockId';
  try {
    const data = await tool(panelTool, { section, [field]: button.dataset.id, detailOnly: true });
    const item = data[section].expanded;
    if (!item || item.missing) {
      content.textContent = 'Запись устарела, очищена или кэш отключён.';
      return;
    }
    content.innerHTML = section === 'memory' ?
      `<div class="chips">${item.tags.map(t => pill(t)).join('')}${esc(item.sessionId)} · истекает ${date(item.expiresAt)}</div>${sourceContent(item)}` :
      `<h3>${esc(item.blockId)} · ${esc(item.sessionId)}</h3>${pre(item.summary)}
      ${item.children.map(child => `<h3>Дочерний блок · ${esc(child.blockId)}</h3>${pre(child.summary)}`).join('')}
      ${item.missingSources?.length ? `<p class="warn">Часть источников устарела или очищена · ${esc(item.missingSources.join(' / '))}</p>` : ''}
      ${item.invalidSources?.length ? `<p class="warn">Ошибка проверки содержимого источника · ${esc(item.invalidSources.join(' / '))}</p>` : ''}
      ${item.sources.map(sourceContent).join('')}`;
  } catch (err) { content.textContent = err.message; }
}
function contextMetrics(a, summary, cfg) {
  const budget = a?.effectiveBudgetTokens ?? summary.budgetTokens;
  const local = cfg.enabled && budget > 0 && Number.isFinite(a?.contextTokens) ? a.contextTokens / budget : null;
  const ratio = a?.usageRatio;
  const windowUsage = Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : null;
  const percent = value => value == null ? '—' : value === 0 ? '0%' : pct(value * 100);
  const localDetail = cfg.enabled ? `${knownTokens(a?.contextTokens)} / ${num(budget)} Tokens` : '';
  const windowDetail = windowUsage == null ? 'Нет записей о занятости' : 'последний отчёт Qoder';
  return `<div class="metrics context-metrics">
    ${metric('Использование локального бюджета', cfg.enabled ? percent(local) : 'выкл',
      (local == null ? '' : meter(local, 1)) + `<small>${localDetail}</small>`)}
    ${metric('Фактическая занятость окна Qoder', percent(windowUsage),
      (windowUsage == null ? '' : meter(windowUsage, 1)) + `<small>${windowDetail}</small>`)}
    ${metric('отслеживаемых сессий', num(summary.sessions))}${metric('активных блоков свёртки', num(summary.activeBlocks))}
  </div>`;
}

function adaptiveNote(cfg, a) {
  if (!cfg.enabled || cfg.adaptiveFold === false) return 'Динамическое сокращение отключено.';
  const budget = a?.effectiveBudgetTokens ?? Math.min(200000, cfg.budgetTokens);
  const cap = budget < cfg.budgetTokens ? `Локальный бюджет действует как ${num(budget)} Tokens, в настройках указано ${num(cfg.budgetTokens)}.` : '';
  if (!cfg.foldEnabled || !cfg.memoryEnabled || !cfg.archiveCompressedOutput || !cfg.compressionEnabled) {
    return cap + 'Динамическое сокращение не действует: нужно включить общее сжатие, свёртку, локальную память и архивацию вывода.';
  }
  const pressure = Math.ceil(budget * cfg.pressureRatio - 1e-8);
  return cap + 'Динамическое сокращение включено. При достижении локального объёма ' + num(pressure) + ' Tokens или занятости окна Qoder 60% новые результаты инструментов сокращаются сильнее.';
}

function continuationView(cfg, a, high) {
  if (!cfg.enabled || !cfg.sessionFoldEnabled || !cfg.memoryEnabled) {
    return '<p>Межсессионное продолжение отключено: нужно одновременно включить контекст, извлечение истории сессий и локальную память.</p>';
  }
  const prompt = high ? '<b class="warn">Рекомендуется заранее продолжить.</b>' : '';
  const detail = 'После продолжения в новой сессии выдержка заменит полную историю исходной сессии.';
  if (!a?.handoffAvailable || !a.sessionId || !/^[\p{L}\p{N}_.-]{1,128}$/u.test(a.sessionId)) {
    return `<p>${prompt}В новой сессии того же проекта введите первым сообщением «продолжить прошлую», чтобы найти последние доступные записи.${detail}</p>`;
  }
  const command = `Продолжить сессию ${a.sessionId}: продолжить работу`;
  return `<p>${prompt}Скопируйте инструкцию ниже, создайте новую сессию в том же проекте и отправьте её первым сообщением.${detail}</p>
    <textarea id="handoff-command" aria-label="Инструкция продолжения, выделите и скопируйте" readonly rows="2" spellcheck="false">${esc(command)}</textarea>`;
}

function nativeContinuation(cfg, active) {
  if (!cfg.autoClearContext) return 'Отключено. Можно включить в «Настройках»; автоответ может тарифицироваться.';
  if (!cfg.nativeReady) return 'Пока не действует. Включите одновременно бюджет, извлечение истории сессий, локальную память и сокрытие.';
  const work = active?.nativeWork;
  const state = active?.nativeContext;
  // The last request is historical. New work must neither hide that receipt
  // nor inherit the independence of an agent that has since finished.
  let current = '';
  if (work?.tasks || work?.uncertain) {
    current = `Продолжение отложено: ${num(work.agents)} субагентов, ${num(work.tasks)} задач ещё не завершены.` +
      (work.uncertain ? 'Есть несопоставленные задачи, проверьте вручную.' : 'Ожидание завершения задач.');
  } else if (work?.agents) {
    current = `Сейчас есть ${num(work.agents)} субагентов. Проверка выполняется перед каждым продолжением; подтверждённые независимые фоновые агенты не блокируют продолжение основной сессии.`;
  }
  if (!state) return current || 'Включено. При достижении окном 60%, локальной линии давления или более ранней расчётной линии после завершения ответа запрашивается продолжение. Автоответ может тарифицироваться.';
  const reading = (tokens, ratio) => tokens != null ? `${num(tokens)} Tokens` : ratio != null ? pct(100 * ratio) : 'нет сопоставимых показаний';
  const before = reading(state.beforeTokens, state.beforeRatio);
  const phase = {requested: 'запрошено, ожидание сопоставимого подтверждения', lower: 'занятость по новому подтверждению снизилась', notLower: 'новое подтверждение всё ещё на высоком уровне'}[state.phase];
  const after = state.phase === 'requested' ? '' : ' → ' + reading(state.afterTokens, state.afterRatio);
  const hint = state.phase === 'lower' ? 'Снижение не считается сжатием хоста.' : 'Если продолжить нельзя, введите /compact в исходном чате.';
  const background = state.backgroundAtRequest > 0 ? `На момент запроса было ${num(state.backgroundAtRequest)} независимых фоновых агентов.` : '';
  return `Включено · запросов ${num(state.requests)} · ${phase}.${before}${after}.${background}${hint}${current}`;
}

function contextView(v) {
  const { summary: s, active: a, settings: cfg, bili } = v;
  const status = { normal: 'норма', nudge: 'напоминание отправлено', warm: 'предварительное сжатие', pressure: 'высокая нагрузка', emergency: 'рекомендуется продолжить' };
  const gate = cfg.ccrGate;
  const handoff = a?.handoff;
  const high = ['pressure', 'emergency'].includes(a?.health);
  const source = { transcript: 'пересчитано по занятости окна', estimate: 'оценено по записям сессии', usage: 'рассчитано по переданному объёму', usageTokens: 'рассчитано по переданному объёму' }[a?.tokensSource];
  const usage = a ? `<div class="line"><div>${clip(a.sessionId)}<small class="meta">${date(a.updatedAtMs ?? a.updatedAt)} · ${num(a.turnCount)} раундов · сжатий ${num(a.compactionCount)} раз${source ? ' · ' + esc(source) : ''}</small></div>
    ${pill(status[a.health] || a.health, high ? 'warn' : '')}</div>` : '<p class="meta">В текущем периоде нет состояния сессий</p>';
  const nudges = v.nudges.map(n => `<div class="line"><span>${date(n.at)} · ${esc(status[n.level] || n.level)} · ${num(n.tokens)} Tokens
    <small class="meta">рост ${num(n.growth)} · кандидатов ${esc(n.candidateIds.join(', ') || 'нет')}</small></span></div>`).join('');
  return contextMetrics(a, s, cfg) +
    `<div class="context-pair"><section><h2>Последняя сессия с записями</h2>${usage}
      <div class="meta">${adaptiveNote(cfg, a)}</div>
      <h3>Автопродолжение в той же сессии</h3><p>${esc(nativeContinuation(cfg, a))}</p>
      <h3>Межсессионное продолжение</h3>${continuationView(cfg, a, high)}
      ${handoff ? `<p class="meta">В последней сессии продолжено ${num(handoff.messages)} сообщений истории · ${num(handoff.chars)} символов → ${num(handoff.cardChars)} символов выдержки${handoff.clipped ? ' · взято из последних 8 MiB' : ''}</p>` : ''}
      ${nudges ? `<details><summary>Недавние напоминания ${icon('ChevronDown')}</summary>${nudges}</details>` : ''}</section>
      <section><div class="toolbar"><h2>Локальный CCR · billion-context</h2>${iconButton('fold-options', 'Settings2', 'Настройки свёртки')}</div>
      <div class="line"><span>Встроенная модель · длинные журналы Bash</span>${pill(gate || 'включено', gate ? 'warn' : 'positive')}</div>
      <div class="meta">${num(cfg.minChars)} символов · порог CCR ${num(cfg.ccrMinTokens)} Tokens · макс. T${num(cfg.maxTier)}</div>
      <div class="meta">Свёртка длинных результатов Read и Grep · ${cfg.foldReadResults ? 'отмечено' : 'не отмечено'}</div>
      <div class="meta">Сегментное архивирование · ${cfg.segmentLargeResults ? 'отмечено' : 'не отмечено'} · возврат оригинала по запросу · ${cfg.autoRecall ? 'отмечено' : 'не отмечено'}</div>
      <details><summary>Опциональный прокси · ${bili.reachable ? 'онлайн' : bili.probing ? 'проверка' : 'офлайн'} ${icon('ChevronDown')}</summary>
        <p>${esc(bili.url)} ${esc(bili.version)}</p><p>${esc(bili.guidance)}</p></details></section></div>` +
    heading('Записи свёртки', `<span class="meta">Сэкономлено ≈ ${num(s.savedTokens)} Tokens · ${num(s.savedChars)} символов · доля экономии символов ${pct(s.charsBefore > 0 ? 100 * s.savedChars / s.charsBefore : 0)}</span>`) +
    (v.blocks.map(b => expandable(b.blockId, b.title, `${b.blockId} · ${b.summary}`,
      pill(b.ccr ? 'CCR' : 'T' + b.tier, b.active ? 'positive' : ''),
      `${num(b.charsBefore)} → ${num(b.charsAfter)} символов · доля экономии символов ${pct(b.charsBefore > 0 ? 100 * (b.charsBefore - b.charsAfter) / b.charsBefore : 0)} · ${num(b.sourceCount)} источников`)).join('') || empty('В текущем периоде нет записей свёртки')) + pager(v.totalBlocks);
}

// Keep raw field text across group changes. Parse at save time so an incomplete
// number or multi-line JSON edit survives a refresh, validation error or conflict.
const fieldErrors = new Map();
function valuesFor(values) {
  const fields = config.schema.sections.flatMap(section => section.fields);
  return Object.fromEntries(fields.map(f => {
    const value = f.path.split('.').reduce((value, key) => value?.[key], values) ?? f.default;
    if (f.type === 'json') return [f.path, JSON.stringify(value, null, 2)];
    if (f.type === 'stringList') return [f.path, value.join('\n')];
    return [f.path, f.type === 'bool' ? value : String(value)];
  }));
}
let initial;
function loadConfig(view) {
  config = view;
  initial = valuesFor(view.values);
  draft = { ...initial };
  dirty = false;
  fieldErrors.clear();
}
function renderField(f) {
  const value = draft[f.path];
  const err = fieldErrors.get(f.path);
  const attr = `data-path="${esc(f.path)}" aria-label="${esc(f.label)}" aria-invalid="${!!err}" aria-describedby="hint-${esc(f.path)}"`;
  const wide = ['string', 'stringList', 'json'].includes(f.type);
  let input;
  if (f.type === 'bool') input = `<input type="checkbox" role="switch" ${attr} ${value ? 'checked' : ''}>`;
  else if (f.type === 'string') input = `<input type="text" ${attr} maxlength="${f.maxLength || 500}" value="${esc(value)}">`;
  else if (wide) input = `<textarea rows="4" spellcheck="false" ${attr}>${esc(value)}</textarea>`;
  else input = `<input type="number" ${attr} min="${f.min}" max="${f.max}" step="${f.step || 'any'}" value="${esc(value)}">`;
  const defaultText = f.type === 'bool' ? (f.default ? 'вкл' : 'выкл') : Array.isArray(f.default) ? 'пусто' : f.default;
  return `<label class="field ${wide ? 'wide' : ''}"><span><b>${esc(f.label)}</b>
    <small id="hint-${esc(f.path)}">${esc(f.hint)} ${esc(f.effect)}
    <span class="meta">по умолчанию ${esc(defaultText)} ${esc(f.unit)} ${f.min == null ? '' : ` · ${numOrDecimal(f.min)} — ${numOrDecimal(f.max)}`}</span>
    ${err ? `<span class="error">${esc(err)}</span>` : ''}</small></span>${input}</label>`;
}
function numOrDecimal(value) {
  return Number.isInteger(value) ? num(value) : esc(value);
}
function configView() {
  const sections = config.schema.sections;
  const section = sections.find(item => item.id === configSection) || sections[0];
  const overrides = Object.entries(config.envOverrides).filter(([, value]) => value != null);
  const note = [config.exists ? 'локальный файл прочитан' : 'используются значения по умолчанию', config.backupExists ? 'есть резервная копия' : '',
    config.unknownKeys.length ? `сохранено ${config.unknownKeys.length} неизвестных ключей` : ''].filter(Boolean).join(' · ');
  const groupTitle = { general: 'Базовые переключатели', redaction: 'Обратимое сокрытие', memory: 'Локальный кэш', context: 'Бюджет контекста', fold: 'Многоуровневая свёртка' };
  return `<div class="toolbar records-head"><div><h2>Настройки плагина</h2><small class="meta">${esc(config.configPath)} · ${note}</small></div>
    <div class="actions">${iconButton('reload-config', 'RefreshCw', 'Перечитать')}${iconButton('defaults', 'RotateCcw', 'Заполнить значениями по умолчанию')}
      <button class="primary" data-act="save" ${!dirty || config.parseError || saving ? 'disabled' : ''}>${icon('Save')}${saving ? 'Сохранение' : 'Сохранить изменения'}</button></div></div>
    ${config.parseError ? `<p class="error">Ошибка чтения настроек · ${esc(config.parseError)}</p>` : ''}
    ${overrides.length ? `<div class="meta">Приоритет у переменных окружения · ${overrides.map(([key, v]) => esc(`${key} = ${v}`)).join(' · ')}</div>` : ''}
    <div class="config-grid"><div class="groups">${sections.map(s => `<button data-group="${s.id}" aria-pressed="${s.id === section.id}">${esc(groupTitle[s.id] || s.title)}</button>`).join('')}</div>
    <fieldset ${saving || config.parseError ? 'disabled' : ''}><legend>${esc(groupTitle[section.id] || section.title)}</legend>
    ${section.fields.map(renderField).join('')}<small class="meta">Существующая конфигурация перед сохранением копируется в config.json.bak; изменения вступают в силу при следующем вызове Hook.</small></fieldset></div>`;
}
function updateDraft() {
  dirty = Object.keys(draft).some(path => initial[path] !== draft[path]);
  renderTabs();
  if (active === 'config') $('[data-act="save"]').disabled = !dirty || !!config.parseError || saving;
}
function parseChanges() {
  const payload = {};
  for (const section of config.schema.sections) {
    for (const f of section.fields) {
      const value = draft[f.path];
      if (initial[f.path] === value) continue;
      let parsed = value;
      if (f.type === 'int' || f.type === 'float') {
        parsed = Number(value);
        if (value === '' || !Number.isFinite(parsed) || f.type === 'int' && !Number.isInteger(parsed)) {
          fieldErrors.set(f.path, f.type === 'int' ? 'Введите целое число' : 'Введите число');
        }
      } else if (f.type === 'stringList') parsed = value.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
      else if (f.type === 'json') {
        try { parsed = JSON.parse(value); }
        catch { fieldErrors.set(f.path, 'Введите корректный JSON-массив'); }
      }
      const target = f.path.includes('.') ? (payload[section.id] ??= {}) : payload;
      target[f.key] = parsed;
    }
  }
  return payload;
}
async function saveConfig() {
  if (saving || !dirty || config.parseError) return;
  fieldErrors.clear();
  alertText();
  const payload = parseChanges();
  if (!fieldErrors.size) {
    saving = true;
    panel.innerHTML = configView();
    try {
      const result = await tool('save_tokenless_config', { config: payload, expectedRevision: config.revision });
      if (result.ok) {
        loadConfig(result);
        notice(result.backupCreated ? 'Настройки сохранены, старый файл сохранён в резервную копию' : 'Настройки сохранены');
      } else {
        for (const error of result.errors) fieldErrors.set(error.path.replace(/\[.*$/, ''), error.message);
      }
    } catch (error) {
      fieldErrors.set('config.json', error.message);
    } finally {
      saving = false;
      renderTabs();
    }
  }
  if (active !== 'config') return;
  const invalid = config.schema.sections.find(s => s.fields.some(f => fieldErrors.has(f.path)));
  if (invalid) configSection = invalid.id;
  panel.innerHTML = configView();
  revealControls();
  if (fieldErrors.size) {
    alertText([...fieldErrors.values()][0]);
    $('[aria-invalid="true"]')?.focus();
  }
}
async function reloadConfig() {
  if (saving) return;
  if (dirty && !modal.open) {
    showModal('Перечитать настройки', '<p>Повторное чтение отбросит текущий черновик.</p><div class="actions"><button data-act="close">Отмена</button><button data-act="confirm-reload" class="primary">Отбросить черновик и прочитать</button></div>');
    return;
  }
  modal.close();
  const generation = ++requestVersion;
  saving = true;
  busy(true);
  panel.innerHTML = configView();
  try {
    const next = await tool('get_tokenless_config');
    if (generation === requestVersion) {
      loadConfig(next);
      alertText();
      renderTabs();
    }
  } finally {
    saving = false;
    if (active === 'config') panel.innerHTML = configView();
    if (generation === requestVersion) busy(false);
  }
}

function showModal(title, markup) {
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = markup;
  if (!modal.open) modal.showModal();
  $('#modal-body').scrollTop = 0;
}
async function requestModal(title, toolName, args, render) {
  showModal(title, '<p>Загрузка…</p>');
  const placeholder = $('#modal-body p');
  try {
    const value = await tool(toolName, args);
    if (modal.open && placeholder.isConnected) showModal(title, render(value));
  } catch (err) { placeholder.textContent = err.message; }
}
function diagnostics(d) {
  const storage = d.storage;
  return `<p class="meta">Tokenless ${esc(d.pluginVersion)} · ${esc(d.platform)} · ${esc(d.checkedAt)}</p>
    ${metrics([['база статистики', bytes(storage.statsTotalBytes)], ['база восстановления', bytes(storage.stashTotalBytes)], ['записи Qoder', num(storage.qoderRecordCount)]])}
    <p>Последнее сжатие ${esc(d.lastCompressionAt || 'нет')} · ${esc(storage.qoderOldestAt)} — ${esc(storage.qoderNewestAt)}</p>
    ${d.checks.map(item => `<details><summary>${pill(({ ok: 'норма', warn: 'внимание', error: 'ошибка' })[item.status] || item.status, item.status === 'ok' ? 'positive' : 'warn')}
      <span>${esc(item.label)}<small class="meta">${esc(item.summary)}</small></span>${icon('ChevronDown')}</summary>
      ${pre(item.detail || item.summary)}</details>`).join('')}
    <h3>Частые причины пропуска</h3>${d.skipReasons.map(r => `<p>${esc(r.title)}<small class="meta">${esc(r.description)}</small></p>`).join('')}`;
}
function diffView(d) {
  return `<div class="line"><span>${esc(operations[d.op] || d.op)} · ${date(d.timestamp)} · ${esc(d.sessionId)}</span>${jump(d)}</div>
    ${d.commandText ? pre(d.commandText) : ''}${d.contentAvailable ? comparison(d) : empty('Для этой записи нет доступного оригинала')}
    <p>Оценочное уменьшение текста инструментов ${num(d.savedTokens)} Tokens · доля экономии ${toolPct(d)} · ${bytes(d.savedBytes)} · ${num(d.beforeLines)} → ${num(d.afterLines)} строк</p>`;
}
async function exportReport() {
  if (!summary || !host.downloadFile) return;
  const a = summary.accounting;
  const { rows, result: requestResult, trace, cache } = requestComparison(summary.usage);
  const lines = [`# Tokenless · ${windows[range]}`, '', `Время формирования ${summary.generatedAt} · ${periodText(summary)}`, '',
    '## Использование запросов', '', '| Tokens | оценочный исходный объём | текущий объём |', '| --- | ---: | ---: |',
    ...rows.map(([item, original, current]) => `| ${item} | ${original} | ${current} |`), '',
    requestResult, '', `${trace} · ${cache}`, '', coverage(summary.usage), '', usageBasis, '', comparisonBasis, '',
    '| оценка текста инструментов | Tokens |', '| --- | ---: |', `| до оптимизации | ${a.originalTokens} |`,
    `| после оптимизации | ${a.externalTokens} |`, `| уменьшение | ${a.savedTokens} |`,
    ...stages.map(([key, label]) => `| ${label} | ${a.breakdown[key].savedTokens} |`), '',
    `Доля сокращения текста инструментов ${toolRate(a)}, накопленное оценочное уменьшение ${num(summary.lifetime.savedTokens)} Tokens.`, '', toolBasis, '',
    `Оценка обращений за период · ${retrievalText(a, summary.usage)}`, '', readBasis];
  if (summary.usage?.sessions?.length) {
    lines.push('', '## Расход по сессиям (Tokens)', '', '| Сессия | Объём | Ввод | Вывод | Факт | Дооценка | Не разделено | Основание | Оценочная экономия | Доля экономии |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- |');
    for (const row of orderedSessions(summary.usage)) {
      const id = String(row.sessionId).replace(/[^a-zA-Z0-9_-]/g, '_');
      const v = tokenView(row);
      const values = [id, v.total, v.input, v.output, v.reported, v.estimated ? num(v.estimated) : '—',
        row.unclassifiedTokens ? num(row.unclassifiedTokens) : '—', v.basis, num(row.savedTokens), rateText(row.rate)];
      lines.push(`| ${values.join(' | ')} |`);
    }
  }
  if (summary.economics) {
    lines.push('', '## Проактивная оптимизация контекста · сводная оценка', '', '| Показатель | Значение |', '| --- | ---: |',
      ...economicsRows(summary.economics).map(([label, value]) => `| ${label} | ${value} |`), '', ...economicsNotes(summary.economics));
  }
  if (summary.credits) {
    const c = summary.credits;
    lines.splice(4, 0, '| Биллинг | Credits |', '| --- | ---: |', `| Зафиксированный расход | ${credit(c.spent)} |`,
      `| ${c.partial ? 'известная часть · ' : ''}оценочный исходный расход | ${credit(c.original)} |`, `| Оценочная экономия | ${credit(c.saved)} |`,
      `| ${windows[range]} · доля экономии | ${rateText(c.rate)} |`, '',
      `Локальные читаемые записи охватывают ${c.allRequests} запросов, ${c.requests} с квитанциями списаний (из них ${c.estimatedRequests} с дооценкой), ${c.nonBillable} бесплатных.${c.unknown} запросов без биллинговых полей, ${c.unavailable} сессий с неполными записями.`,
      '', pricingText(c) + '.' + creditBasis, '', creditFormula + unmatchedText(c), '');
    if (c.trend.length) {
      lines.push('', '## Тренд использования (Credits)', '', '| Период | Запросы | Списано | Доля экономии |', '| --- | ---: | ---: | --- |',
        ...c.trend.map(r => `| ${r.key} | ${r.requests} | ${creditStatus(r)} | ${rateText(r.rate)} |`));
    }
    if (c.sessions.length) {
      lines.push('', '## Сверка по сессиям (Credits)', '', '| Сессия | Всего запросов | С квитанцией | Списано | Оценочный исходный расход | Оценочная экономия | Доля экономии | Доля по операциям | Списания вне операций |',
        '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
      for (const s of c.sessions) {
        const label = String(s.sessionId || 'без метки').replace(/[^a-zA-Z0-9_-]/g, '_');
        lines.push(`| ${label} | ${s.requests} | ${s.receipts} | ${creditStatus(s)} | ${credit(s.original)} | ${credit(s.saved)} | ${rateText(s.rate)} | ${subsetRate(s.linkedRatioPct)} | ${credit(s.unlinkedSpent)} |`);
      }
    }
  } else if (active === 'overview' && overview) {
    lines.push('', '## Тренд сжатия инструментов и сессии (оценка, без свёртки)', '', '| Период | Вызовы | До сжатия | После сжатия | Уменьшение | Доля экономии |', '| --- | ---: | ---: | ---: | ---: | ---: |',
      ...overview.trend.map(r => `| ${r.label} | ${r.calls} | ${r.beforeTokens} | ${r.afterTokens} | ${r.savedTokens} | ${toolPct(r)} |`),
      '', '## Сессии текущей страницы', '', '| Сессия | Вызовы | Оценочное уменьшение | Доля экономии |', '| --- | ---: | ---: | ---: |');
    for (const row of overview.sessions) {
      const label = (row.sessionTitle || row.sessionId || 'без идентификатора сессии').replace(/[|<>\r\n]/g, ' ');
      lines.push(`| ${label} | ${row.calls} | ${row.savedTokens} | ${toolPct(row)} |`);
    }
  }
  const filename = `tokenless-report-${range}-${new Date().toISOString().slice(0, 10)}.md`;
  const resource = { uri: 'file:///' + filename, mimeType: 'text/markdown', text: lines.join('\n') + '\n' };
  const result = await request('ui/download-file', { contents: [{ type: 'resource', resource }] }, 300000);
  notice(result?.isError ? 'Экспорт отменён' : 'Отчёт экспортирован');
}
const cleanupOptions = [
  ['trim_text:30', 'Очистить исходные тексты для сравнения старше 30 дней, сохранив статистику'], ['trim_text', 'Очистить все исходные тексты для сравнения, сохранив статистику'],
  ['older_than:30', 'Удалить записи старше 30 дней'], ['older_than:90', 'Удалить записи старше 90 дней'], ['all', 'Удалить всю историческую статистику Qoder'],
];
function cleanupDialog() {
  showModal('Очистить локальную статистику', `<p>Обрабатываются только базы статистики локальных Qoder и Qoder CLI. Действие необратимо.</p>
    <select id="cleanup-mode" aria-label="Область очистки">${options(cleanupOptions, 'trim_text:30')}</select>
    <div class="actions"><button data-act="close">Отмена</button><button class="danger" data-act="confirm-clear">${icon('Trash2')}Подтвердить очистку</button></div>`);
}
async function clearStats() {
  if (cleaning) return;
  const [mode, days] = $('#cleanup-mode').value.split(':');
  const args = { mode, confirm: true, window: range };
  if (days) args.olderThanDays = Number(days);
  cleaning = true;
  showModal('Очистить локальную статистику', '<p>Очистка…</p>');
  try {
    const { maintenance: m } = await tool('clear_tokenless_stats', args);
    modal.close();
    offset = 0;
    bucket = '';
    await refresh();
    notice(`Обработано ${num(m.affectedRows)} записей, освобождено ${bytes(m.reclaimedBytes)}`);
  } catch (err) { showModal('Проверьте результат очистки', `<p>${esc(err.message)}</p>`); }
  finally { cleaning = false; }
}
const renderers = {
  overview: overviewView, compression: compressionView, rewrite: rewriteView, redaction: redactionView,
  memory: memoryView, context: contextView, config: configView,
};
const actions = {
  refresh: () => connected ? refresh() : start(),
  more: () => setMenu(menu.hidden),
  diagnose: () => requestModal('Состояние и диагностика', 'get_tokenless_diagnostics', {}, diagnostics),
  accounting: accountingInfo, 'credit-info': accountingInfo, report: exportReport, cleanup: cleanupDialog, 'confirm-clear': clearStats,
  close: () => modal.close(),
  reset() {
    bucket = '';
    queries.overview = '';
    offset = 0;
    return refresh();
  },
  async jump(button) {
    const url = `${overview?.appScheme === 'qoder-cn' ? 'qoder-cn' : 'qoder'}://chat/open?${new URLSearchParams({ sessionId: button.dataset.id })}`;
    const result = await request('ui/open-link', { url });
    if (result?.isError) notice('Не удалось открыть сессию');
  },
  session: button => loadSession(button),
  'more-items': button => loadSession(button.closest('.session-wrap').querySelector('.subject'), Number(button.dataset.before)),
  diff: button => requestModal('Сравнение вывода инструмента', 'get_tokenless_record_diff', { id: Number(button.dataset.id) }, diffView),
  expand,
  previous: () => changePage(-pageSize), next: () => changePage(pageSize),
  'fold-options'() {
    configSection = 'fold';
    activate('config');
  },
  defaults() {
    if (saving || config.parseError) return;
    draft = valuesFor(config.defaults);
    fieldErrors.clear();
    alertText();
    updateDraft();
    panel.innerHTML = configView();
    notice('Подставлены значения по умолчанию, вступят в силу после сохранения');
  },
  save: saveConfig, 'reload-config': reloadConfig, 'confirm-reload': reloadConfig,
};
async function changePage(delta) {
  offset = Math.max(0, offset + delta);
  await refresh({ onlyList: ['overview', 'memory'].includes(active) });
  (panel.querySelector('.records-head') || panel).scrollIntoView({ block: 'start' });
}
document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (button?.dataset.act !== 'more') setMenu(false);
  if (!button || closed || button.disabled || cleaning) return;
  const data = button.dataset;
  if (data.tab) activate(data.tab);
  else if (data.unit && data.unit !== unit) {
    unit = data.unit;
    savePreferences();
    bucket = '';
    queries.overview = '';
    if (active === 'overview') offset = 0;
    periods();
    refresh();
  }
  else if (data.window) {
    range = data.window;
    bucket = '';
    offset = 0;
    periods();
    refresh();
  } else if (data.bucket) {
    bucket = data.bucket === bucket ? '' : data.bucket;
    offset = 0;
    refresh();
  } else if (data.group) {
    configSection = data.group;
    panel.innerHTML = configView();
    revealControls();
    $('[data-group="' + data.group + '"]').focus({ preventScroll: true });
  } else if (data.act && actions[data.act]) {
    Promise.resolve().then(() => actions[data.act](button)).catch(error => alertText(error.message)).finally(updateSync);
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !menu.hidden) {
    setMenu(false);
    $('#more').focus();
  }
});
modal.addEventListener('cancel', event => { if (cleaning) event.preventDefault(); });
modal.addEventListener('close', () => {
  $('#modal-body').replaceChildren();
  updateSync();
});
panel.addEventListener('focusin', event => {
  if (event.target.id === 'handoff-command') event.target.select();
});
panel.addEventListener('input', event => {
  const el = event.target;
  if (el.id === 'query' && !event.isComposing) scheduleSearch(el.value);
  if (el.dataset.path) {
    draft[el.dataset.path] = el.type === 'checkbox' ? el.checked : el.value;
    el.setAttribute('aria-invalid', false);
    fieldErrors.delete(el.dataset.path);
    el.closest('label').querySelector('.error')?.remove();
    updateDraft();
  }
});
panel.addEventListener('compositionend', event => {
  if (event.target.id === 'query') scheduleSearch(event.target.value);
});
panel.addEventListener('change', event => {
  if (event.target.id === 'sort') {
    sort = event.target.value;
    savePreferences();
  } else if (event.target.id === 'kind') kind = event.target.value;
  else return;
  offset = 0;
  refresh({ onlyList: true });
});
async function start() {
  if (closed || connected || $('#refresh').disabled) return;
  $('#refresh').disabled = true;
  try {
    const protocolVersion = '2026-01-26';
    const init = await request('ui/initialize', { protocolVersion, appInfo: { name: 'qoder-tokenless', version },
      appCapabilities: { availableDisplayModes: ['fullscreen'] } }, 10000);
    if (init?.protocolVersion !== protocolVersion) throw new Error('Несовместимая версия протокола Qoder MCP Apps, обновите клиент.');
    theme(init.hostContext);
    host = init.hostCapabilities || {};
    $('#menu [data-act="report"]').hidden = !host.downloadFile;
    connected = true;
    post({ method: 'ui/notifications/initialized', params: {} });
    pollTimer = setInterval(autoSync, 15000);
    await refresh();
  } catch (err) {
    if (closed) return;
    busy(false);
    alertText(err.message);
    panel.innerHTML = empty('Ошибка подключения', '<button data-act="refresh" class="outline">Переподключиться</button>');
  } finally { $('#refresh').disabled = false; }
}
periods();
renderTabs();
document.addEventListener('visibilitychange', autoSync);
window.addEventListener('resize', revealControls);
window.addEventListener('focus', autoSync);
window.addEventListener('pageshow', autoSync);
window.addEventListener('pagehide', event => { if (!event.persisted) teardown(); });
if ('IntersectionObserver' in window) {
  new IntersectionObserver(([entry]) => {
    const wasVisible = inView;
    inView = entry.isIntersecting;
    if (!wasVisible && inView) autoSync();
  }).observe(document.documentElement);
}
start();
