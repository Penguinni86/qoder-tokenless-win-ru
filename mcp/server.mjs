import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { accessSync, constants as fsConstants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isReadableFile, locatePython } from "./python-runtime.mjs";
import { collectCreditUsage, prepareUsage, estimateCredits, summarizeUsage, comprehensiveUsage } from "./credits.mjs";
import { creditView } from './pricing.mjs';
import { statisticsOrigin } from './install-period.mjs';
import { countTokens, legacyCount, counterName } from "./tokens.mjs";

// Hosts with no shell-style substitution can pass through literal placeholders.
// Accept only the empty defaults declared in .mcp.json as unset.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("TOKENLESS_") && process.env[key] === "${" + key + ":-}") {
    delete process.env[key];
  }
}

const RESOURCE_URI = "ui://tokenless/dashboard.html";
const PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const QODER_AGENT_IDS = ["qoder-cli", "qoder"];
const QODER_AGENT_FILTER = `agent_id IN (${QODER_AGENT_IDS.map(() => "?").join(", ")})`;
// Leading '+' prevents SQLite from choosing idx_stats_agent_id when a narrower timestamp/session index applies.
const QODER_AGENT_FILTER_UNINDEXED = `+agent_id IN (${QODER_AGENT_IDS.map(() => "?").join(", ")})`;
const UNASSIGNED_SESSION_KEY = "__unassigned__";
const UNASSIGNED_SESSION_LABEL = "Без идентификатора сессии";
const OP_LABELS = {
  "compress-response": "Сжатие вывода",
  "rewrite-command": "Переписывание команд",
  "compress-toon": "Уплотнение структуры",
  "compress-schema": "Сокращение Schema",
};
const REQUIRED_STATS_COLS = [
  "id",
  "timestamp",
  "operation",
  "agent_id",
  "before_chars",
  "before_tokens",
  "after_chars",
  "after_tokens",
];
const MAX_DIFF_CHARS = 200_000;
const MAX_LINE_BYTES = 256 * 1024;
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const QODER_DB_BUSY_TIMEOUT_MS = 150;
const MAX_META_SEARCH_SESSIONS = 1000;
const MAX_QODER_META_CACHE_ROWS = 10_000;
const MAX_QODER_META_CACHE_CHARS = 2_000_000;
const DEFAULT_QODER_META_CACHE_IDLE_TTL_MS = 5 * 60 * 1000;
const STORAGE_WARN_THRESHOLD_BYTES = 100 * 1024 * 1024;
const MAX_CLEAR_OLDER_THAN_DAYS = 3650;

let qoderSessionMetaCache = null;
let qoderSessionMetaCacheTimer = null;

function resolveQoderMetaCacheIdleTtlMs() {
  const raw = process.env.QODER_META_CACHE_IDLE_TTL_MS;
  if (raw !== undefined && String(raw).trim() !== "") {
    const parsed = Number(String(raw).trim());
    if (Number.isInteger(parsed) && parsed >= 10 && parsed <= 86_400_000) {
      return parsed;
    }
  }
  return DEFAULT_QODER_META_CACHE_IDLE_TTL_MS;
}

function clearQoderSessionMetaCache() {
  if (qoderSessionMetaCacheTimer !== null) {
    clearTimeout(qoderSessionMetaCacheTimer);
    qoderSessionMetaCacheTimer = null;
  }
  qoderSessionMetaCache = null;
}

function touchQoderSessionMetaCacheIdleTimer() {
  if (qoderSessionMetaCacheTimer !== null) {
    clearTimeout(qoderSessionMetaCacheTimer);
    qoderSessionMetaCacheTimer = null;
  }
  if (!qoderSessionMetaCache) return;
  const ttlMs = resolveQoderMetaCacheIdleTtlMs();
  qoderSessionMetaCache.lastAccessAt = Date.now();
  qoderSessionMetaCacheTimer = setTimeout(() => {
    qoderSessionMetaCacheTimer = null;
    qoderSessionMetaCache = null;
  }, ttlMs);
  qoderSessionMetaCacheTimer.unref?.();
}

function readVersion() {
  try {
    const manifestPath = new URL("../.qoder-plugin/plugin.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback when running directly from plugin-src before staging.
  }
  return "0.1.0";
}

function pngDataUrl(relPath) {
  const bytes = readFileSync(new URL(relPath, import.meta.url));
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

const SERVER_VERSION = readVersion();
// MCP registration and memory retrieval remain available even when the
// statistics directory cannot be written. Never guess another start date.
let origin;
function period() {
  return origin ??= statisticsOrigin(resolveDataDir());
}

// Old archives contain seconds. Only use a row in the boundary second if
// there is a matching millisecond timestamp. Keep created_at indexable.
function createdSince(ms, params) {
  const second = Math.floor(ms / 1000);
  params.push(second);
  if (ms % 1000 === 0) return "created_at >= ?";
  params.push(second, ms, (second + 1) * 1000);
  return `(created_at >= ? AND (created_at > ? OR CASE WHEN json_valid(metadata)
    THEN json_type(metadata, '$.createdAtMs') = 'integer'
      AND json_extract(metadata, '$.createdAtMs') >= ? AND json_extract(metadata, '$.createdAtMs') < ?
    ELSE 0 END))`;
}
const APP_SCHEME = /Qoder\s*CN|QoderCN/i.test(
  `${process.env.QODER_NODE_RUNTIME || ""} ${process.execPath || ""}`
)
  ? "qoder-cn"
  : "qoder";

async function loadDashboardHtml() {
  const readAsset = file => readFile(new URL(file, import.meta.url), "utf8");
  const [template, css, icons, script] = await Promise.all([
    readAsset("./dashboard.html"), readAsset("./dashboard.css"),
    readAsset("./icons.svg"), readAsset("./dashboard.js"),
  ]);
  // Qoder reads a single MCP resource, with no filesystem or network access in its iframe.
  return template
    .replace("__PLUGIN_VERSION__", () => SERVER_VERSION)
    .replace("/* dashboard.css */", () => css)
    .replace("<!-- icons.svg -->", () => icons)
    .replace("/* dashboard.js */", () => script);
}

const dashboardHtml = await loadDashboardHtml();

const iconLightUrl = pngDataUrl("../assets/icon-light.png");
const iconDarkUrl = pngDataUrl("../assets/icon-dark.png");

const emptySchema = { type: "object", properties: {}, additionalProperties: false };
const dashboardSchema = {
  type: "object",
  properties: {
    window: { type: "string", enum: ["today", "7d", "all"] },
    bucket: { type: "string", maxLength: 64 },
    query: { type: "string", maxLength: 128 },
    sort: { type: "string", enum: ["recent", "saved"] },
    limit: { type: "integer", minimum: 1, maximum: 100 },
    offset: { type: "integer", minimum: 0, maximum: 100_000 },
    maxId: { type: "integer", minimum: 1 },
    sessionsOnly: { type: "boolean" },
  },
  additionalProperties: false,
};
const sessionItemsSchema = {
  type: "object",
  properties: {
    sessionId: { type: "string", minLength: 1, maxLength: 256 },
    window: { type: "string", enum: ["today", "7d", "all"] },
    bucket: { type: "string", maxLength: 64 },
    query: { type: "string", maxLength: 128 },
    limit: { type: "integer", minimum: 1, maximum: 100 },
    beforeId: { type: "integer", minimum: 1 },
    maxId: { type: "integer", minimum: 1 },
  },
  required: ["sessionId"],
  additionalProperties: false,
};
const diffSchema = {
  type: "object",
  properties: {
    id: { type: "integer", minimum: 1 },
  },
  required: ["id"],
  additionalProperties: false,
};
const clearSchema = {
  type: "object",
  properties: {
    confirm: { type: "boolean", const: true },
    mode: { type: "string", enum: ["all", "older_than", "trim_text"] },
    olderThanDays: { type: "integer", minimum: 1, maximum: MAX_CLEAR_OLDER_THAN_DAYS },
    window: { type: "string", enum: ["today", "7d", "all"] },
  },
  required: ["confirm"],
  additionalProperties: false,
};
const featurePanelsSchema = {
  type: "object",
  properties: {
    section: { type: "string", enum: ["all", "summary", "compression", "rewrite", "redaction", "memory", "context"] },
    includeAccounting: { type: "boolean" },
    includeLifetime: { type: "boolean" },
    includeCredits: { type: "boolean" },
    includeUsage: { type: "boolean" },
    detailOnly: { type: "boolean" },
    window: { type: "string", enum: ["today", "7d", "all"] },
    query: { type: "string", maxLength: 128 },
    kind: { type: "string", enum: ["auto", "manual"] },
    limit: { type: "integer", minimum: 1, maximum: 100 },
    offset: { type: "integer", minimum: 0, maximum: 100_000 },
    memoryId: { type: "string", maxLength: 128 },
    blockId: { type: "string", maxLength: 128 },
  },
  additionalProperties: false,
};

const tools = [
  {
    name: "open_tokenless_global",
    title: "Tokenless",
    description: "Открывает общую панель Tokenless и читает локальный снимок статистики за период по умолчанию.",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    icons: [
      { src: iconLightUrl, mimeType: "image/png", sizes: ["40x40"], theme: "light" },
      { src: iconDarkUrl, mimeType: "image/png", sizes: ["40x40"], theme: "dark" },
    ],
    _meta: {
      ui: { resourceUri: RESOURCE_URI, visibility: ["app"] },
      "qoder/ui": { entrypoints: [{ type: "global" }] },
    },
  },
  {
    name: "get_tokenless_dashboard",
    title: "Refresh Tokenless stats",
    description: "Постранично читает агрегированную статистику Qoder и сводные заголовки сессий с фильтрами по периоду, корзинам времени, ключевому слову (включая сводки сессий, имя каталога проекта и ветку) и сортировке.",
    inputSchema: dashboardSchema,
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  {
    name: "get_tokenless_session_items",
    title: "Load session records",
    description: "Ленивая подгрузка по курсору session_id детализированных вызовов сжатия с высокой экономией внутри одной сессии.",
    inputSchema: sessionItemsSchema,
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  {
    name: "get_tokenless_record_diff",
    title: "Read record diff",
    description: "Читает по требованию по ID записи исходное сравнение текста до и после оптимизации для одного вызова.",
    inputSchema: diffSchema,
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  {
    name: "get_tokenless_diagnostics",
    title: "Runtime diagnostics",
    description:
      "Read-only самопроверка окружения плагина Tokenless (встроенный бинарник, Python 3.10+, конфигурация хуков, бюджет контекста, локальный CCR, опциональный bili-прокси, переключатели сжатия и локальные базы данных).",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  {
    name: "get_tokenless_feature_panels",
    title: "Tokenless feature panels",
    description:
      "Read-only чтение данных панелей сжатого вывода инструментов, переписывания команд, обратимого маскирования учётных и персональных данных, локального кэша с поиском и свёртки контекста (поиск по ключевым словам, разворачивание записей и блоков свёртки, статус бюджета контекста).",
    inputSchema: featurePanelsSchema,
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  {
    name: "get_tokenless_config",
    title: "Read Tokenless config",
    description:
      "Читает текущую конфигурацию ~/.tokenless/config.json, значения по умолчанию, описания полей, диапазоны валидации, состояние файла конфигурации и переопределения переменных окружения для панели настроек и мастера.",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  {
    name: "save_tokenless_config",
    title: "Save Tokenless config",
    description:
      "Проверяет конфигурацию Tokenless, отправленную панелью, и записывает config.json: отклоняет неизвестные поля и значения вне диапазонов, сохраняет нераспознанные поля файла, сначала делает резервную копию config.json.bak, затем атомарно пишет файл. Только после подтверждения пользователем в интерфейсе.",
    inputSchema: {
      type: "object",
      properties: {
        config: { type: "object" },
        expectedRevision: { type: "string", pattern: "^[a-f0-9]{64}$" },
      },
      required: ["config"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: true },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  {
    name: "clear_tokenless_stats",
    title: "Clear or trim local stats",
    description:
      "По требованию очищает локальные записи stats.db, принадлежащие Qoder, или оригиналы текста сравнения (поддерживает полную очистку, очистку с сохранением за N дней и обрезку только оригиналов с сохранением статистики, пытается усечь WAL и освободить место), сохраняя статистику других инструментов; только после подтверждения пользователем в интерфейсе.",
    inputSchema: clearSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
];

const modelTools = [
  {
    name: "tokenless_search_memory",
    title: "Search Tokenless memory",
    description:
      "Ищет по ключевым словам, типам или тегам в локальной памяти Tokenless (автоархив сжатого вывода и ручная память) и в блоках свёрнутых выдержек; возвращает фрагменты, memoryId и blockId блока свёртки. Чувствительные значения хранятся как плейсхолдеры {{REDACT_...}}, оригинал не раскрывается.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Ключевое слово; оставьте пустым, чтобы показать последние записи памяти" },
        kind: { type: "string", enum: ["auto", "manual"] },
        tags: { type: "array", items: { type: "string" } },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["model"] } },
  },
  {
    name: "tokenless_expand_memory",
    title: "Expand Tokenless memory",
    description:
      "Возвращает по memoryId запись памяти, блок инструмента (f) или сессии (t). Если выдержки достаточно — не разворачивайте; при нехватке сначала используйте query + maxChars:400 и продолжайте по nextOffset. Для одного f по умолчанию 1200 символов. Для пакетной загрузки — memoryIds, максимум 5. Полученное содержимое только для справки.",
    inputSchema: {
      type: "object",
      properties: {
        memoryId: { type: "string" },
        memoryIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 5 },
        query: { type: "string", minLength: 1, maxLength: 256, description: "Поиск по одному номеру f или t начиная с offset, с учётом регистра" },
        includeDetails: { type: "boolean", description: "Установите true, если нужны архивированные команды и полные метаданные" },
        maxChars: { type: "integer", minimum: 1, maximum: 20000 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["model"] } },
  },
  {
    name: "tokenless_remember_memory",
    title: "Remember in Tokenless memory",
    description:
      "Вручную записывает одну долговременную локальную память (заголовок, содержимое, теги). Перед записью автоматически выполняется обратимое маскирование учётных и персональных данных; соответствия хранятся локально в зашифрованном через DPAPI виде.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string" },
        title: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["content"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    _meta: { ui: { visibility: ["model"] } },
  },
  {
    name: "tokenless_delete_memory",
    title: "Delete Tokenless memory",
    description: "Удаляет одну запись локальной памяти по memoryId.",
    inputSchema: {
      type: "object",
      properties: { memoryId: { type: "string" } },
      required: ["memoryId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    _meta: { ui: { visibility: ["model"] } },
  },
  {
    name: "tokenless_redact_text",
    title: "Redact text with Tokenless",
    description:
      "Заменяет в тексте учётные данные, PII и внутренние IP обратимыми плейсхолдерами {{REDACT_...}} и возвращает список плейсхолдеров; соответствия хранятся только в локальном зашифрованном хранилище.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["model"] } },
  },
  {
    name: "tokenless_memory_status",
    title: "Tokenless memory status",
    description:
      "Read-only просмотр состояния локального хранилища соответствий маскирования и памяти (число записей, объём, статистика блоков свёртки, политика хранения и действующие настройки контекста и свёртки).",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["model"] } },
  },
  {
    name: "tokenless_context_status",
    title: "Tokenless context status",
    description:
      "Показывает бюджет текущей сессии, оценку контекста, напоминания и кандидатов на сжатие. При includeBlocks=true возвращает список блоков свёртки.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", maxLength: 128 },
        includeBlocks: { type: "boolean" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["model"] } },
  },
  {
    name: "tokenless_compress_memory",
    title: "Fold Tokenless memory with your summary",
    description:
      "Управляемая моделью свёртка: сжимает 1–10 локальных записей памяти (memoryId начинается с m) в созданный вами блок выдержки (blockId начинается с f). Исходные записи сохраняются, родословную можно развернуть через tokenless_expand_memory по блоку; чувствительные значения в выдержке и теме сначала маскируются.",
    inputSchema: {
      type: "object",
      properties: {
        memoryIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10 },
        summary: { type: "string", minLength: 1, maxLength: 8000 },
        topic: { type: "string", maxLength: 160 },
        tier: { type: "integer", minimum: 1, maximum: 2 },
      },
      required: ["memoryIds", "summary"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    _meta: { ui: { visibility: ["model"] } },
  },
];

function hasParentSegment(targetPath) {
  return targetPath.split(/[\\/]/).includes("..");
}

function validateSafeAbsolutePath(rawPath, label) {
  if (!rawPath || typeof rawPath !== "string") {
    throw new Error(`${label} must not be empty`);
  }
  if (!path.isAbsolute(rawPath) || hasParentSegment(rawPath)) {
    throw new Error(`${label} must be a canonical absolute path without '..'`);
  }
  const normalized = path.normalize(rawPath);
  if (normalized === path.parse(normalized).root) {
    throw new Error(`${label} must not be the filesystem root`);
  }
  return normalized;
}

function resolveDataDir() {
  const configured = process.env.TOKENLESS_DATA_DIR;
  if (configured) {
    return validateSafeAbsolutePath(configured, "TOKENLESS_DATA_DIR");
  }
  const home = os.userInfo().homedir || os.homedir();
  const safeHome = validateSafeAbsolutePath(home, "Home directory");
  return path.join(safeHome, ".tokenless");
}

function resolveStatsDbPath() {
  for (const key of ["TOKENLESS_STATS_DB", "DSH_TOKENLESS_STATS_DB"]) {
    const val = process.env[key];
    if (val && val.trim()) {
      return validateSafeAbsolutePath(val.trim(), key);
    }
  }
  return path.join(resolveDataDir(), "stats.db");
}

function resolveStashDbPath() {
  const val = process.env.TOKENLESS_STASH_DB;
  if (val && val.trim()) {
    return validateSafeAbsolutePath(val.trim(), "TOKENLESS_STASH_DB");
  }
  return path.join(resolveDataDir(), "stash.db");
}

function inspectSqliteFileBytes(basePath) {
  if (!basePath) {
    return {
      exists: false,
      dbBytes: 0,
      walBytes: 0,
      shmBytes: 0,
      journalBytes: 0,
      totalBytes: 0,
    };
  }
  const readSize = targetPath => {
    try {
      const st = statSync(targetPath, { throwIfNoEntry: false });
      return st && st.isFile() ? Number(st.size) || 0 : 0;
    } catch {
      return 0;
    }
  };
  let exists = false;
  try {
    const st = statSync(basePath, { throwIfNoEntry: false });
    exists = Boolean(st && st.isFile());
  } catch {
    exists = false;
  }
  const dbBytes = exists ? readSize(basePath) : 0;
  const walBytes = readSize(`${basePath}-wal`);
  const shmBytes = readSize(`${basePath}-shm`);
  const journalBytes = readSize(`${basePath}-journal`);
  return {
    exists,
    dbBytes,
    walBytes,
    shmBytes,
    journalBytes,
    totalBytes: dbBytes + walBytes + shmBytes + journalBytes,
  };
}

function formatDiagBytes(bytes) {
  const b = Number(bytes || 0);
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

function buildOlderThanSqlClause(cols, cutoffMs) {
  if (cols.has("timestamp_ns")) {
    return {
      clause:
        "((timestamp_ns IS NOT NULL AND timestamp_ns < ?) OR (timestamp_ns IS NULL AND unixepoch(timestamp, 'subsec') IS NOT NULL AND unixepoch(timestamp, 'subsec') < ?))",
      params: [msToNsBigInt(cutoffMs), cutoffMs / 1000],
    };
  }
  return {
    clause: "(unixepoch(timestamp, 'subsec') IS NOT NULL AND unixepoch(timestamp, 'subsec') < ?)",
    params: [cutoffMs / 1000],
  };
}

function resolveQoderMainDbTarget() {
  if (Object.prototype.hasOwnProperty.call(process.env, "QODER_MAIN_DB_PATH")) {
    const raw = String(process.env.QODER_MAIN_DB_PATH ?? "").trim();
    if (!raw) {
      return { path: null, exists: false, explicitlyDisabled: true, invalidConfig: false };
    }
    if (!path.isAbsolute(raw) || hasParentSegment(raw)) {
      return { path: null, exists: false, explicitlyDisabled: false, invalidConfig: true };
    }
    const normalized = path.normalize(raw);
    if (normalized === path.parse(normalized).root) {
      return { path: null, exists: false, explicitlyDisabled: false, invalidConfig: true };
    }
    return {
      path: normalized,
      exists: existsSync(normalized),
      explicitlyDisabled: false,
      invalidConfig: false,
    };
  }

  try {
    const home = os.userInfo().homedir || os.homedir();
    if (!home || !path.isAbsolute(home) || hasParentSegment(home)) {
      return { path: null, exists: false, explicitlyDisabled: false, invalidConfig: false };
    }
    const safeHome = path.normalize(home);
    if (safeHome === path.parse(safeHome).root) {
      return { path: null, exists: false, explicitlyDisabled: false, invalidConfig: false };
    }

    let base = null;
    let candidates = [];
    if (process.platform === "darwin") {
      base = path.join(safeHome, "Library", "Application Support");
      candidates =
        APP_SCHEME === "qoder-cn"
          ? [
              "com.qoder.cn.stable",
              "com.qoder.app.cn.stable",
              "com.qoder.app.stable",
              "com.qoder.app.beta",
              "com.qoder.app.insider",
              "com.qoder.app.insiders",
              "Qoder CN",
              "Qoder",
            ]
          : [
              "com.qoder.app.stable",
              "com.qoder.app.beta",
              "com.qoder.app.insider",
              "com.qoder.app.insiders",
              "com.qoder.cn.stable",
              "com.qoder.app.cn.stable",
              "Qoder",
              "Qoder CN",
            ];
    } else if (process.platform === "linux") {
      const xdgConfig = process.env.XDG_CONFIG_HOME;
      base =
        xdgConfig && path.isAbsolute(xdgConfig) && !hasParentSegment(xdgConfig)
          ? path.normalize(xdgConfig)
          : path.join(safeHome, ".config");
      candidates = ["com.qoder.app.stable", "Qoder"];
    } else if (process.platform === "win32" && process.env.APPDATA) {
      const appData = process.env.APPDATA;
      if (path.isAbsolute(appData) && !hasParentSegment(appData)) {
        base = path.normalize(appData);
        candidates = ["com.qoder.app.stable", "Qoder"];
      }
    }

    if (!base) {
      return { path: null, exists: false, explicitlyDisabled: false, invalidConfig: false };
    }
    for (const dir of candidates) {
      const candidate = path.join(base, dir, "main.sqlite");
      if (existsSync(candidate)) {
        return { path: candidate, exists: true, explicitlyDisabled: false, invalidConfig: false };
      }
    }
  } catch {
    return { path: null, exists: false, explicitlyDisabled: false, invalidConfig: false };
  }
  return { path: null, exists: false, explicitlyDisabled: false, invalidConfig: false };
}

function resolveQoderMainDbPath() {
  const target = resolveQoderMainDbTarget();
  return target.exists ? target.path : null;
}

function normalizeSessionTitle(raw) {
  if (typeof raw !== "string") return null;
  const normalized = raw.replace(/\s+/g, " ").trim();
  return normalized || null;
}

function normalizeSessionCwd(raw) {
  if (typeof raw !== "string") return null;
  const normalized = raw.replace(/[\r\n]+/g, " ").trim();
  return normalized || null;
}

function extractProjectName(cwd) {
  if (!cwd || typeof cwd !== "string") return null;
  const trimmed = cwd.trim();
  if (!trimmed) return null;
  const withoutTrailing = trimmed.replace(/[\\/]+$/, "");
  if (!withoutTrailing) {
    return trimmed.startsWith("\\") ? "\\" : "/";
  }
  if (/^[a-zA-Z]:$/.test(withoutTrailing)) {
    return `${withoutTrailing}\\`;
  }
  const sepIdx = Math.max(withoutTrailing.lastIndexOf("/"), withoutTrailing.lastIndexOf("\\"));
  const base = (sepIdx >= 0 ? withoutTrailing.slice(sepIdx + 1) : withoutTrailing).trim();
  return base || null;
}

function normalizeGitBranch(raw) {
  if (typeof raw !== "string") return null;
  const normalized = raw.replace(/\s+/g, " ").trim();
  return normalized || null;
}

function cwdMatchesQuery(cwd, projectName, normQLower) {
  if (!normQLower) return false;
  if (projectName && projectName.toLowerCase().includes(normQLower)) {
    return true;
  }
  return Boolean(cwd && /[^\\/][\\/][^\\/]/.test(normQLower) && cwd.toLowerCase().includes(normQLower));
}

function sessionMetaMatchesQuery(meta, queryStr) {
  if (!meta || typeof meta !== "object") return false;
  const normQ = typeof queryStr === "string" ? queryStr.replace(/\s+/g, " ").trim().toLowerCase() : "";
  if (!normQ) return false;
  if (meta.title && meta.title.toLowerCase().includes(normQ)) return true;
  if (cwdMatchesQuery(meta.cwd, meta.projectName, normQ)) return true;
  if (meta.gitBranch && meta.gitBranch.toLowerCase().includes(normQ)) return true;
  return false;
}

function statSignaturePart(targetPath, requiredFile = false) {
  try {
    const st = statSync(targetPath, { bigint: true, throwIfNoEntry: false });
    if (!st) {
      return requiredFile ? null : "absent";
    }
    if (requiredFile && !st.isFile()) {
      return null;
    }
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}

function getQoderMainDbSignature(dbPath) {
  if (!dbPath) return null;
  const dbPart = statSignaturePart(dbPath, true);
  if (!dbPart) return null;
  const walPart = statSignaturePart(`${dbPath}-wal`, false);
  if (!walPart) return null;
  const journalPart = statSignaturePart(`${dbPath}-journal`, false);
  if (!journalPart) return null;
  return `${dbPath}|d:${dbPart}|w:${walPart}|j:${journalPart}`;
}

function withQoderChatSessionsDb(fallback, fn, explicitDbPath = undefined) {
  const dbPath = explicitDbPath !== undefined ? explicitDbPath : resolveQoderMainDbPath();
  if (!dbPath) return fallback;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${QODER_DB_BUSY_TIMEOUT_MS};`);
    const tbl = db
      .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'chat_sessions'")
      .get();
    if (!tbl || Number(tbl.c) === 0) return fallback;
    const cols = new Set(db.prepare("PRAGMA table_info(chat_sessions)").all().map(r => String(r.name)));
    const hasTitle = cols.has("title");
    const hasCwd = cols.has("cwd");
    const hasGitBranch = cols.has("git_branch");
    if (!cols.has("session_id") || (!hasTitle && !hasCwd && !hasGitBranch)) {
      return fallback;
    }
    return fn(db, {
      hasTitle,
      hasCwd,
      hasGitBranch,
      hasUpdatedAt: cols.has("updated_at"),
    });
  } catch {
    return fallback;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function getQoderSessionMetaCache() {
  const dbPath = resolveQoderMainDbPath();
  if (!dbPath) {
    clearQoderSessionMetaCache();
    return { dbPath: null, cache: null };
  }
  const sigBefore = getQoderMainDbSignature(dbPath);
  if (!sigBefore) {
    clearQoderSessionMetaCache();
    return { dbPath: null, cache: null };
  }
  const ttlMs = resolveQoderMetaCacheIdleTtlMs();
  if (qoderSessionMetaCache && Date.now() - qoderSessionMetaCache.lastAccessAt >= ttlMs) {
    clearQoderSessionMetaCache();
  }
  if (qoderSessionMetaCache && qoderSessionMetaCache.signature === sigBefore) {
    touchQoderSessionMetaCacheIdleTimer();
    return { dbPath, cache: qoderSessionMetaCache };
  }

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${QODER_DB_BUSY_TIMEOUT_MS};`);
    const tbl = db
      .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'chat_sessions'")
      .get();
    if (!tbl || Number(tbl.c) === 0) {
      qoderSessionMetaCache = {
        signature: sigBefore,
        status: "ready",
        byId: new Map(),
        orderedEntries: [],
        lastAccessAt: Date.now(),
      };
      touchQoderSessionMetaCacheIdleTimer();
      return { dbPath, cache: qoderSessionMetaCache };
    }
    const cols = new Set(db.prepare("PRAGMA table_info(chat_sessions)").all().map(r => String(r.name)));
    const hasTitle = cols.has("title");
    const hasCwd = cols.has("cwd");
    const hasGitBranch = cols.has("git_branch");
    if (!cols.has("session_id") || (!hasTitle && !hasCwd && !hasGitBranch)) {
      qoderSessionMetaCache = {
        signature: sigBefore,
        status: "ready",
        byId: new Map(),
        orderedEntries: [],
        lastAccessAt: Date.now(),
      };
      touchQoderSessionMetaCacheIdleTimer();
      return { dbPath, cache: qoderSessionMetaCache };
    }
    const hasUpdatedAt = cols.has("updated_at");
    const selectCols = [
      "session_id",
      hasTitle ? "title" : "NULL AS title",
      hasCwd ? "cwd" : "NULL AS cwd",
      hasGitBranch ? "git_branch" : "NULL AS git_branch",
    ].join(", ");
    const orderSql = hasUpdatedAt ? "ORDER BY updated_at DESC" : "";
    const stmt = db.prepare(`SELECT ${selectCols} FROM chat_sessions ${orderSql} LIMIT ?`);
    const byId = new Map();
    const orderedEntries = [];
    let rowCount = 0;
    let totalChars = 0;
    let overflowed = false;

    for (const row of stmt.iterate(MAX_QODER_META_CACHE_ROWS + 1)) {
      rowCount += 1;
      if (rowCount > MAX_QODER_META_CACHE_ROWS) {
        overflowed = true;
        break;
      }
      const sid = typeof row.session_id === "string" ? row.session_id.trim() : "";
      const title = normalizeSessionTitle(row.title);
      const cwd = normalizeSessionCwd(row.cwd);
      const projectName = extractProjectName(cwd);
      const gitBranch = normalizeGitBranch(row.git_branch);
      if (!sid || (!title && !cwd && !gitBranch) || byId.has(sid)) {
        continue;
      }
      totalChars +=
        sid.length +
        (title ? title.length * 2 : 0) +
        (cwd ? cwd.length * 2 : 0) +
        (projectName ? projectName.length * 2 : 0) +
        (gitBranch ? gitBranch.length * 2 : 0);
      if (totalChars > MAX_QODER_META_CACHE_CHARS) {
        overflowed = true;
        break;
      }
      byId.set(sid, { title, cwd, projectName, gitBranch });
      orderedEntries.push({
        sid,
        titleLower: title ? title.toLowerCase() : null,
        cwdLower: cwd ? cwd.toLowerCase() : null,
        projectNameLower: projectName ? projectName.toLowerCase() : null,
        gitBranchLower: gitBranch ? gitBranch.toLowerCase() : null,
      });
    }

    if (overflowed) {
      qoderSessionMetaCache = {
        signature: sigBefore,
        status: "overflow",
        byId: null,
        orderedEntries: null,
        lastAccessAt: Date.now(),
      };
      touchQoderSessionMetaCacheIdleTimer();
      return { dbPath, cache: qoderSessionMetaCache };
    }
    qoderSessionMetaCache = {
      signature: sigBefore,
      status: "ready",
      byId,
      orderedEntries,
      lastAccessAt: Date.now(),
    };
    touchQoderSessionMetaCacheIdleTimer();
    return { dbPath, cache: qoderSessionMetaCache };
  } catch {
    clearQoderSessionMetaCache();
    return { dbPath, cache: null };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function lookupQoderSessionMetaDirect(dbPath, uniqueIds) {
  return withQoderChatSessionsDb(
    new Map(),
    (db, { hasTitle, hasCwd, hasGitBranch }) => {
      const selectCols = [
        "session_id",
        hasTitle ? "title" : "NULL AS title",
        hasCwd ? "cwd" : "NULL AS cwd",
        hasGitBranch ? "git_branch" : "NULL AS git_branch",
      ].join(", ");
      const map = new Map();
      for (let i = 0; i < uniqueIds.length; i += 500) {
        const chunk = uniqueIds.slice(i, i + 500);
        const rows = db
          .prepare(
            `SELECT ${selectCols} FROM chat_sessions WHERE session_id IN (${chunk
              .map(() => "?")
              .join(", ")})`
          )
          .all(...chunk);
        for (const row of rows) {
          const sid = typeof row.session_id === "string" ? row.session_id.trim() : "";
          const title = normalizeSessionTitle(row.title);
          const cwd = normalizeSessionCwd(row.cwd);
          const projectName = extractProjectName(cwd);
          const gitBranch = normalizeGitBranch(row.git_branch);
          if (sid && (title || cwd || gitBranch)) {
            map.set(sid, { title, cwd, projectName, gitBranch });
          }
        }
      }
      return map;
    },
    dbPath
  );
}

function lookupQoderSessionMeta(sessionIds) {
  const uniqueIds = [];
  const seen = new Set();
  for (const id of sessionIds || []) {
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    if (
      !trimmed ||
      trimmed === UNASSIGNED_SESSION_KEY ||
      trimmed === UNASSIGNED_SESSION_LABEL ||
      seen.has(trimmed)
    ) {
      continue;
    }
    seen.add(trimmed);
    uniqueIds.push(trimmed);
  }
  if (uniqueIds.length === 0) return new Map();

  const { dbPath, cache } = getQoderSessionMetaCache();
  if (!cache) return new Map();
  if (cache.status === "overflow") {
    return lookupQoderSessionMetaDirect(dbPath, uniqueIds);
  }
  const map = new Map();
  for (const sid of uniqueIds) {
    const meta = cache.byId.get(sid);
    if (meta) {
      map.set(sid, meta);
    }
  }
  return map;
}

function searchQoderSessionIdsByMetaDirect(dbPath, normQ) {
  return withQoderChatSessionsDb(
    { ids: [], truncated: false },
    (db, { hasTitle, hasCwd, hasGitBranch, hasUpdatedAt }) => {
      const normQLower = normQ.toLowerCase();
      const pattern = `%${escapeLikePattern(normQ)}%`;
      const conditions = [];
      const params = [];

      if (hasTitle) {
        conditions.push("(title IS NOT NULL AND TRIM(title) != '' AND title LIKE ? ESCAPE '\\')");
        params.push(pattern);
      }
      if (hasCwd) {
        db.function("match_session_cwd", { deterministic: true }, (rawCwd, queryLower) => {
          const normCwd = normalizeSessionCwd(rawCwd);
          return cwdMatchesQuery(normCwd, extractProjectName(normCwd), String(queryLower || "")) ? 1 : 0;
        });
        conditions.push(
          "(cwd IS NOT NULL AND TRIM(cwd) != '' AND cwd LIKE ? ESCAPE '\\' AND match_session_cwd(cwd, ?) = 1)"
        );
        params.push(pattern, normQLower);
      }
      if (hasGitBranch) {
        conditions.push(
          "(git_branch IS NOT NULL AND TRIM(git_branch) != '' AND git_branch LIKE ? ESCAPE '\\')"
        );
        params.push(pattern);
      }
      if (conditions.length === 0) return { ids: [], truncated: false };

      const orderSql = hasUpdatedAt ? "ORDER BY updated_at DESC" : "";
      const rows = db
        .prepare(
          `
        SELECT session_id
        FROM chat_sessions
        WHERE ${conditions.join(" OR ")}
        ${orderSql}
        LIMIT ?
      `
        )
        .all(...params, MAX_META_SEARCH_SESSIONS + 1);
      const ids = [];
      const seen = new Set();
      let truncated = false;
      for (const row of rows) {
        const sid = typeof row.session_id === "string" ? row.session_id.trim() : "";
        if (!sid || seen.has(sid)) continue;
        if (ids.length >= MAX_META_SEARCH_SESSIONS) {
          truncated = true;
          break;
        }
        seen.add(sid);
        ids.push(sid);
      }
      return { ids, truncated };
    },
    dbPath
  );
}

function searchQoderSessionIdsByMeta(queryStr) {
  const normQ = typeof queryStr === "string" ? queryStr.replace(/\s+/g, " ").trim() : "";
  if (!normQ) return { ids: [], truncated: false };

  const { dbPath, cache } = getQoderSessionMetaCache();
  if (!cache) return { ids: [], truncated: false };
  if (cache.status === "overflow") {
    return searchQoderSessionIdsByMetaDirect(dbPath, normQ);
  }

  const normQLower = normQ.toLowerCase();
  const hasPathSep = /[^\\/][\\/][^\\/]/.test(normQLower);
  const ids = [];
  let truncated = false;
  for (const entry of cache.orderedEntries) {
    const matched =
      (entry.titleLower !== null && entry.titleLower.includes(normQLower)) ||
      (entry.projectNameLower !== null && entry.projectNameLower.includes(normQLower)) ||
      (hasPathSep && entry.cwdLower !== null && entry.cwdLower.includes(normQLower)) ||
      (entry.gitBranchLower !== null && entry.gitBranchLower.includes(normQLower));
    if (!matched) continue;
    if (ids.length >= MAX_META_SEARCH_SESSIONS) {
      truncated = true;
      break;
    }
    ids.push(entry.sid);
  }
  return { ids, truncated };
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatYmd(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatYm(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}`;
}

function formatMd(date) {
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatSyncedAt(date) {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function formatItemTime(date, now) {
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  return sameDay ? hm : `${formatMd(date)} ${hm}`;
}

function formatTimeRangeFromMs(minMs, maxMs, now) {
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) return "";
  const earliest = formatItemTime(new Date(minMs), now);
  const latest = formatItemTime(new Date(maxMs), now);
  return earliest === latest ? latest : `${earliest} – ${latest}`;
}

function getMondayStart(date) {
  const dow = (date.getDay() + 6) % 7;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - dow, 0, 0, 0, 0);
}

function addLocalDays(date, days) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 0, 0, 0, 0);
}

function formatWeekLabel(monStart, curWeekKey) {
  const key = formatYmd(monStart);
  if (key === curWeekKey) return "На этой неделе";
  const sunEnd = addLocalDays(monStart, 6);
  const startMonth = monStart.getMonth() + 1;
  const endMonth = sunEnd.getMonth() + 1;
  if (startMonth === endMonth) {
    return `${pad2(startMonth)}/${pad2(monStart.getDate())}-${pad2(sunEnd.getDate())}`;
  }
  return `${pad2(startMonth)}/${pad2(monStart.getDate())}-${pad2(endMonth)}/${pad2(sunEnd.getDate())}`;
}

function parseYmdStrict(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) {
    return null;
  }
  return dt;
}

function parseYmStrict(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return new Date(year, month - 1, 1, 0, 0, 0, 0);
}

function extractSnippet(text) {
  if (typeof text !== "string" || !text.trim()) {
    return "(без предпросмотра текста)";
  }
  const lines = text.split(/\r?\n/);
  let firstLine = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) {
      firstLine = trimmed;
      break;
    }
  }
  if (!firstLine) return "(без предпросмотра текста)";
  const collapsed = firstLine.replace(/\s+/g, " ");
  if (collapsed.length <= 120) return collapsed;
  return `${collapsed.slice(0, 117)}...`;
}

function countLines(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  let newlines = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) newlines += 1;
  }
  return text.charCodeAt(text.length - 1) === 10 ? newlines : newlines + 1;
}

function sqlLineCountExpr(expr) {
  return `CASE WHEN ${expr} IS NULL OR LENGTH(${expr}) = 0 THEN 0 WHEN SUBSTR(${expr}, LENGTH(${expr}), 1) = char(10) THEN LENGTH(${expr}) - LENGTH(REPLACE(${expr}, char(10), '')) ELSE LENGTH(${expr}) - LENGTH(REPLACE(${expr}, char(10), '')) + 1 END`;
}

function msToNsBigInt(ms) {
  return BigInt(Math.trunc(ms)) * 1_000_000n;
}

function computeWindowBounds(windowKey, now) {
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const todayEndMs = addLocalDays(todayStart, 1).getTime();
  const minMs =
    windowKey === "today"
      ? todayStart.getTime()
      : windowKey === "7d"
        ? addLocalDays(todayStart, -6).getTime()
        : null;
  return { minMs: Math.max(period().sinceMs, minMs ?? 0), maxMs: todayEndMs };
}

function resolveAllGranularity(minTsMs, now) {
  if (!Number.isFinite(minTsMs)) return "week";
  const curWeek = getMondayStart(now);
  const oldest12Week = addLocalDays(curWeek, -11 * 7);
  const minWeek = getMondayStart(new Date(minTsMs));
  return minWeek.getTime() < oldest12Week.getTime() ? "month" : "week";
}

function resolveBucketBounds(windowKey, bucketKey, now, allGranularity) {
  if (windowKey === "today") {
    const m = /^(\d{2}):00$/.exec(bucketKey);
    if (!m) throw new Error(`Invalid today bucket: ${bucketKey}`);
    const hour = Number(m[1]);
    if (hour < 0 || hour > 23) throw new Error(`Invalid hour bucket: ${bucketKey}`);
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 0, 0, 0);
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour + 1, 0, 0, 0);
    return { minMs: start.getTime(), maxMs: end.getTime() };
  }

  if (windowKey === "7d") {
    const dt = parseYmdStrict(bucketKey);
    if (!dt) throw new Error(`Invalid 7d bucket: ${bucketKey}`);
    return { minMs: dt.getTime(), maxMs: addLocalDays(dt, 1).getTime() };
  }

  // "all"
  if (bucketKey === "earlier") {
    if (allGranularity === "month") {
      const oldest12Month = new Date(now.getFullYear(), now.getMonth() - 11, 1, 0, 0, 0, 0);
      return { minMs: null, maxMs: oldest12Month.getTime() };
    }
    const oldest12Week = addLocalDays(getMondayStart(now), -11 * 7);
    return { minMs: null, maxMs: oldest12Week.getTime() };
  }

  if (bucketKey.startsWith("week:")) {
    const mon = parseYmdStrict(bucketKey.slice(5));
    if (!mon) throw new Error(`Invalid week bucket: ${bucketKey}`);
    return { minMs: mon.getTime(), maxMs: addLocalDays(mon, 7).getTime() };
  }

  const monDate = parseYmStrict(bucketKey);
  if (monDate) {
    const nextMonth = new Date(monDate.getFullYear(), monDate.getMonth() + 1, 1, 0, 0, 0, 0);
    return { minMs: monDate.getTime(), maxMs: nextMonth.getTime() };
  }

  throw new Error(`Invalid bucket key: ${bucketKey}`);
}

function intersectBounds(baseBounds, bucketBounds) {
  if (!bucketBounds) return baseBounds;
  let minMs = baseBounds.minMs;
  if (bucketBounds.minMs !== null) {
    minMs = minMs === null ? bucketBounds.minMs : Math.max(minMs, bucketBounds.minMs);
  }
  const maxMs = Math.min(baseBounds.maxMs, bucketBounds.maxMs);
  return { minMs, maxMs };
}

function buildTrendSlotsFromAggRows(windowKey, granularity, aggRows, minTsMs, now) {
  if (windowKey === "today") {
    const curHour = now.getHours();
    const byHour = new Map();
    let minHour = null;
    let maxHour = null;

    for (const row of aggRows) {
      const key = String(row.bucket_key || "");
      const m = /^(\d{2}):00$/.exec(key);
      if (!m) continue;
      const h = Number(m[1]);
      if (minHour === null || h < minHour) minHour = h;
      if (maxHour === null || h > maxHour) maxHour = h;
      const beforeTokens = Number(row.before_tokens) || 0;
      const afterTokens = Number(row.after_tokens) || 0;
      byHour.set(key, {
        key,
        label: key,
        beforeTokens,
        afterTokens,
        savedTokens: Math.max(0, beforeTokens - afterTokens),
        calls: Number(row.calls) || 0,
      });
    }

    const endH = Math.max(curHour, maxHour ?? curHour);
    const defaultStart = Math.max(0, endH - 7);
    const startH = minHour !== null ? Math.min(defaultStart, minHour) : defaultStart;
    const slots = [];
    for (let h = startH; h <= endH; h += 1) {
      const key = `${pad2(h)}:00`;
      slots.push(
        byHour.get(key) || { key, label: key, beforeTokens: 0, afterTokens: 0, savedTokens: 0, calls: 0 }
      );
    }
    return slots;
  }

  if (windowKey === "7d") {
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const byDay = new Map();
    const slots = [];
    for (let offset = -6; offset <= 0; offset += 1) {
      const d = addLocalDays(todayStart, offset);
      const key = formatYmd(d);
      const bucket = {
        key,
        label: formatMd(d),
        beforeTokens: 0,
        afterTokens: 0,
        savedTokens: 0,
        calls: 0,
      };
      byDay.set(key, bucket);
      slots.push(bucket);
    }
    for (const row of aggRows) {
      const key = String(row.bucket_key || "");
      const b = byDay.get(key);
      if (!b) continue;
      const beforeTokens = Number(row.before_tokens) || 0;
      const afterTokens = Number(row.after_tokens) || 0;
      b.beforeTokens += beforeTokens;
      b.afterTokens += afterTokens;
      b.savedTokens += Math.max(0, beforeTokens - afterTokens);
      b.calls += Number(row.calls) || 0;
    }
    return slots;
  }

  if (granularity === "month") {
    const curMonthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    const oldest12Month = new Date(now.getFullYear(), now.getMonth() - 11, 1, 0, 0, 0, 0);
    const minD = minTsMs !== null ? new Date(minTsMs) : curMonthStart;
    const minMonthStart = new Date(minD.getFullYear(), minD.getMonth(), 1, 0, 0, 0, 0);
    const hasOlder = minMonthStart.getTime() < oldest12Month.getTime();
    const startMonth = hasOlder ? oldest12Month : minMonthStart;
    const startMonthMs = startMonth.getTime();

    const byMonth = new Map();
    const slots = [];
    if (hasOlder) {
      const earlier = {
        key: "earlier",
        label: "Раньше",
        beforeTokens: 0,
        afterTokens: 0,
        savedTokens: 0,
        calls: 0,
      };
      byMonth.set("earlier", earlier);
      slots.push(earlier);
    }

    for (
      let cursor = new Date(startMonth.getFullYear(), startMonth.getMonth(), 1, 0, 0, 0, 0);
      cursor.getTime() <= curMonthStart.getTime();
      cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1, 0, 0, 0, 0)
    ) {
      const key = formatYm(cursor);
      const bucket = {
        key,
        label: key,
        beforeTokens: 0,
        afterTokens: 0,
        savedTokens: 0,
        calls: 0,
      };
      byMonth.set(key, bucket);
      slots.push(bucket);
    }

    for (const row of aggRows) {
      const ym = String(row.bucket_key || "");
      const parsed = parseYmStrict(ym);
      if (!parsed) continue;
      const targetKey = hasOlder && parsed.getTime() < startMonthMs ? "earlier" : ym;
      const b = byMonth.get(targetKey);
      if (!b) continue;
      const beforeTokens = Number(row.before_tokens) || 0;
      const afterTokens = Number(row.after_tokens) || 0;
      b.beforeTokens += beforeTokens;
      b.afterTokens += afterTokens;
      b.savedTokens += Math.max(0, beforeTokens - afterTokens);
      b.calls += Number(row.calls) || 0;
    }
    return slots;
  }

  // "all" weekly granularity (span <= 12 weeks)
  const curWeek = getMondayStart(now);
  const curWeekYmd = formatYmd(curWeek);
  const minWeek = minTsMs !== null ? getMondayStart(new Date(minTsMs)) : addLocalDays(curWeek, -3 * 7);
  const byWeek = new Map();
  const slots = [];

  for (let w = minWeek; w.getTime() <= curWeek.getTime(); w = addLocalDays(w, 7)) {
    const ymd = formatYmd(w);
    const key = `week:${ymd}`;
    const bucket = {
      key,
      label: formatWeekLabel(w, curWeekYmd),
      beforeTokens: 0,
      afterTokens: 0,
      savedTokens: 0,
      calls: 0,
    };
    byWeek.set(key, bucket);
    slots.push(bucket);
  }

  for (const row of aggRows) {
    const dt = parseYmdStrict(String(row.bucket_key || ""));
    if (!dt) continue;
    const key = `week:${formatYmd(getMondayStart(dt))}`;
    const b = byWeek.get(key);
    if (!b) continue;
    const beforeTokens = Number(row.before_tokens) || 0;
    const afterTokens = Number(row.after_tokens) || 0;
    b.beforeTokens += beforeTokens;
    b.afterTokens += afterTokens;
    b.savedTokens += Math.max(0, beforeTokens - afterTokens);
    b.calls += Number(row.calls) || 0;
  }
  return slots;
}

function emptyDashboard(opts, now, { dbExists, titleSearchTruncated = false, hookHealth = null }) {
  const { windowKey, sort, bucket, query, limit, offset } = opts;
  const granularity = windowKey === "today" ? "hour" : windowKey === "7d" ? "day" : "week";
  const slots = buildTrendSlotsFromAggRows(windowKey, granularity, [], null, now);
  return {
    window: windowKey,
    trendGranularity: granularity,
    sort,
    bucket: bucket || null,
    query: query || "",
    offset,
    limit,
    dbExists,
    hasHistoryRecords: false,
    hookHealth: opts.sessionsOnly ? null : hookHealth,
    titleSearchTruncated: Boolean(titleSearchTruncated),
    syncedAt: formatSyncedAt(now),
    appScheme: APP_SCHEME,
    snapshotMaxId: null,
    sessionsOnly: Boolean(opts.sessionsOnly),
    summary: opts.sessionsOnly
      ? null
      : {
          calls: 0,
          beforeBytes: 0,
          afterBytes: 0,
          savedBytes: 0,
          beforeTokens: 0,
          afterTokens: 0,
          savedTokens: 0,
          ratioPct: 0,
          windowsSaved: 0,
        },
    trend: opts.sessionsOnly ? null : slots,
    sessions: [],
    totalSessionCount: 0,
    hasMoreSessions: false,
  };
}

function openStatsReadOnly(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 500;");
  // Match SQL snippet filtering to extractSnippet() normalization & 400-char prefix.
  db.function("match_snippet_head", { deterministic: true }, (rawHead, normQuery) => {
    if (typeof rawHead !== "string" || !rawHead || typeof normQuery !== "string" || !normQuery) {
      return 0;
    }
    if (extractSnippet(rawHead).toLowerCase().includes(normQuery)) return 1;
    return rawHead.replace(/\s+/g, " ").trim().toLowerCase().includes(normQuery) ? 1 : 0;
  });
  const emptyIndexes = { hasInstantIndex: false, hasSessionIndex: false };
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'stats'")
    .get();
  if (!row || Number(row.c) === 0) {
    return { db, cols: null, indexes: emptyIndexes };
  }
  const infoRows = db.prepare("PRAGMA table_info(stats)").all();
  const cols = new Set(infoRows.map(r => String(r.name)));
  for (const req of REQUIRED_STATS_COLS) {
    if (!cols.has(req)) {
      throw new Error(`Unsupported stats.db schema: missing column '${req}'`);
    }
  }
  let hasInstantIndex = false;
  let hasSessionIndex = false;
  for (const idx of db.prepare("PRAGMA index_list(stats)").all()) {
    const idxName = String(idx.name || "");
    if (!idxName) continue;
    const safeName = idxName.replace(/"/g, '""');
    const colsInfo = db.prepare(`PRAGMA index_info("${safeName}")`).all();
    const lead = colsInfo.find(c => Number(c.seqno) === 0);
    if (lead) {
      const colName = String(lead.name || "");
      if (colName === "timestamp_ns") hasInstantIndex = true;
      if (colName === "session_id") hasSessionIndex = true;
    }
  }
  return { db, cols, indexes: { hasInstantIndex, hasSessionIndex } };
}

function withReadSnapshot(db, fn) {
  db.exec("BEGIN DEFERRED;");
  let inTx = true;
  try {
    const result = fn();
    db.exec("COMMIT;");
    inTx = false;
    return result;
  } finally {
    if (inTx) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback errors on cleanup.
      }
    }
  }
}

function escapeLikePattern(text) {
  return text.replace(/[\\%_]/g, ch => `\\${ch}`);
}

function sqlSnippetSourceExpr(cols) {
  const hasBeforeOut = cols.has("before_output");
  const hasBeforeText = cols.has("before_text");
  if (hasBeforeOut && hasBeforeText) {
    return "COALESCE(NULLIF(before_text, ''), before_output, '')";
  }
  if (hasBeforeText) return "COALESCE(before_text, '')";
  if (hasBeforeOut) return "COALESCE(before_output, '')";
  return null;
}

function sqlTsMsExpr(cols) {
  const txtMs = "CAST(ROUND(unixepoch(timestamp, 'subsec') * 1000) AS INTEGER)";
  return cols.has("timestamp_ns")
    ? `COALESCE(CAST(timestamp_ns / 1000000 AS INTEGER), ${txtMs})`
    : txtMs;
}

function sqlTsSecExpr(cols) {
  return cols.has("timestamp_ns")
    ? "COALESCE(timestamp_ns / 1000000000, unixepoch(timestamp))"
    : "unixepoch(timestamp)";
}

function sqlActiveQoderFilters(cols) {
  return {
    modeCond: cols.has("mode")
      ? "AND (mode IS NULL OR LOWER(mode) NOT IN ('dry-run', 'dryrun'))"
      : "",
    validTsCond: cols.has("timestamp_ns")
      ? "(timestamp_ns IS NOT NULL OR unixepoch(timestamp, 'subsec') IS NOT NULL)"
      : "unixepoch(timestamp, 'subsec') IS NOT NULL",
  };
}

function buildQueryPredicate(cols, trimmedQuery, params, metaMatchedSessionIds = []) {
  if (!trimmedQuery) return null;
  const pattern = `%${escapeLikePattern(trimmedQuery)}%`;
  const parts = [];

  if (cols.has("session_id")) {
    parts.push("COALESCE(session_id, '') LIKE ? ESCAPE '\\'");
    params.push(pattern);
    if (Array.isArray(metaMatchedSessionIds) && metaMatchedSessionIds.length > 0) {
      parts.push(`session_id IN (${metaMatchedSessionIds.map(() => "?").join(", ")})`);
      params.push(...metaMatchedSessionIds);
    }
  }
  parts.push("operation LIKE ? ESCAPE '\\'");
  params.push(pattern);

  const normQ = trimmedQuery.replace(/\s+/g, " ").toLowerCase();
  const matchedOps = Object.entries(OP_LABELS)
    .filter(([, label]) => label.toLowerCase().includes(normQ))
    .map(([op]) => op);
  if (matchedOps.length > 0) {
    parts.push(`operation IN (${matchedOps.map(() => "?").join(", ")})`);
    params.push(...matchedOps);
  }

  const snippetExpr = sqlSnippetSourceExpr(cols);
  if (snippetExpr) {
    const subExpr = `SUBSTR(${snippetExpr}, 1, 400)`;
    // Pre-filter in SQLite C engine using non-ellipsis ASCII tokens before invoking JS UDF.
    const asciiTokens = [
      ...new Set(
        normQ
          .split(" ")
          .filter(t => t.length > 0 && /^[\x21-\x7e]+$/.test(t) && !t.includes("..."))
      ),
    ]
      .sort((a, b) => b.length - a.length)
      .slice(0, 4);
    if (asciiTokens.length > 0) {
      const checks = asciiTokens.map(() => `${subExpr} LIKE ? ESCAPE '\\'`);
      for (const tok of asciiTokens) {
        params.push(`%${escapeLikePattern(tok)}%`);
      }
      checks.push(`match_snippet_head(${subExpr}, ?) = 1`);
      params.push(normQ);
      parts.push(`(${checks.join(" AND ")})`);
    } else {
      parts.push(`match_snippet_head(${subExpr}, ?) = 1`);
      params.push(normQ);
    }
  }

  return `(${parts.join(" OR ")})`;
}

function buildSqlWhereAndParams(
  cols,
  bounds,
  queryStr,
  extraPredicates = [],
  extraParams = [],
  { suppressAgentIndex = false, metaMatchedSessionIds = [] } = {}
) {
  const clauses = [suppressAgentIndex ? QODER_AGENT_FILTER_UNINDEXED : QODER_AGENT_FILTER];
  const params = [...QODER_AGENT_IDS];

  if (cols.has("mode")) {
    clauses.push("(mode IS NULL OR LOWER(mode) NOT IN ('dry-run', 'dryrun'))");
  }
  clauses.push("before_tokens > after_tokens");

  if (cols.has("timestamp_ns")) {
    // Include embedded RTK rows that insert timestamp without backfilling timestamp_ns yet.
    // Omit redundant timestamp_ns IS NOT NULL when >= bound already implies it so MULTI-INDEX OR fires.
    const nsBranch = bounds.minMs !== null ? [] : ["timestamp_ns IS NOT NULL"];
    const nsParams = [];
    const txtBranch = ["timestamp_ns IS NULL", "unixepoch(timestamp, 'subsec') IS NOT NULL"];
    const txtParams = [];

    if (bounds.minMs !== null) {
      nsBranch.push("timestamp_ns >= ?");
      nsParams.push(msToNsBigInt(bounds.minMs));
      txtBranch.push("unixepoch(timestamp, 'subsec') >= ?");
      txtParams.push(bounds.minMs / 1000);
    }
    if (bounds.maxMs !== null) {
      nsBranch.push("timestamp_ns < ?");
      nsParams.push(msToNsBigInt(bounds.maxMs));
      txtBranch.push("unixepoch(timestamp, 'subsec') < ?");
      txtParams.push(bounds.maxMs / 1000);
    }

    clauses.push(`((${nsBranch.join(" AND ")}) OR (${txtBranch.join(" AND ")}))`);
    params.push(...nsParams, ...txtParams);
  } else {
    clauses.push("unixepoch(timestamp, 'subsec') IS NOT NULL");
    if (bounds.minMs !== null) {
      clauses.push("unixepoch(timestamp, 'subsec') >= ?");
      params.push(bounds.minMs / 1000);
    }
    if (bounds.maxMs !== null) {
      clauses.push("unixepoch(timestamp, 'subsec') < ?");
      params.push(bounds.maxMs / 1000);
    }
  }

  const qClause = buildQueryPredicate(cols, queryStr, params, metaMatchedSessionIds);
  if (qClause) clauses.push(qClause);

  for (const pred of extraPredicates) clauses.push(pred);
  for (const val of extraParams) params.push(val);

  return { whereSql: clauses.join(" AND "), params };
}

function queryDashboardSql(db, cols, indexes, opts, now, metaSearch = { ids: [], truncated: false }) {
  return withReadSnapshot(db, () => {
    const metaMatchedSessionIds = Array.isArray(metaSearch?.ids) ? metaSearch.ids : [];
    const titleSearchTruncated = Boolean(metaSearch?.truncated);
    const { windowKey, bucket, query, sort, limit, offset, maxId, sessionsOnly } = opts;
    let snapshotMaxId = Number.isInteger(maxId) && maxId >= 1 ? maxId : null;
    if (snapshotMaxId === null) {
      const maxRow = db.prepare("SELECT MAX(id) AS max_id FROM stats").get();
      snapshotMaxId = maxRow?.max_id != null ? Number(maxRow.max_id) : null;
    }
    const idPred = snapshotMaxId !== null ? ["id <= ?"] : [];
    const idParam = snapshotMaxId !== null ? [snapshotMaxId] : [];
    const tsMsExpr = sqlTsMsExpr(cols);
    const tsSecExpr = sqlTsSecExpr(cols);
    const windowBounds = computeWindowBounds(windowKey, now);

    let summary = null;
    let trend = null;
    let granularity = windowKey === "today" ? "hour" : windowKey === "7d" ? "day" : "week";

    if (sessionsOnly) {
      if (windowKey === "all" && bucket === "earlier") {
        const heroWhere = buildSqlWhereAndParams(cols, windowBounds, "", idPred, idParam);
        const minRow = db
          .prepare(`SELECT MIN(${tsMsExpr}) AS min_ts_ms FROM stats WHERE ${heroWhere.whereSql}`)
          .get(...heroWhere.params);
        granularity = resolveAllGranularity(
          minRow?.min_ts_ms != null ? Number(minRow.min_ts_ms) : null,
          now
        );
      }
    } else {
      // Single-pass scan for Hero totals + Trend buckets (idx_stats_instant for today/7d).
      const heroQuery = buildSqlWhereAndParams(cols, windowBounds, "", idPred, idParam, {
        suppressAgentIndex: windowBounds.minMs !== null && indexes.hasInstantIndex,
      });
      const sqlFmt = windowKey === "today" ? "%H:00" : "%Y-%m-%d";
      const aggRows = db
        .prepare(
          `
        SELECT
          strftime('${sqlFmt}', ${tsSecExpr}, 'unixepoch', 'localtime') AS bucket_key,
          COUNT(*) AS calls,
          COALESCE(SUM(before_chars), 0) AS before_bytes,
          COALESCE(SUM(after_chars), 0) AS after_bytes,
          COALESCE(SUM(before_tokens), 0) AS before_tokens,
          COALESCE(SUM(after_tokens), 0) AS after_tokens,
          MIN(${tsMsExpr}) AS min_ts_ms
        FROM stats
        WHERE ${heroQuery.whereSql}
        GROUP BY bucket_key
      `
        )
        .all(...heroQuery.params);

      let calls = 0;
      let beforeBytes = 0;
      let afterBytes = 0;
      let beforeTokens = 0;
      let afterTokens = 0;
      let minTsMs = null;

      for (const row of aggRows) {
        const c = Number(row.calls) || 0;
        if (c <= 0) continue;
        calls += c;
        beforeBytes += Number(row.before_bytes) || 0;
        afterBytes += Number(row.after_bytes) || 0;
        beforeTokens += Number(row.before_tokens) || 0;
        afterTokens += Number(row.after_tokens) || 0;
        if (row.min_ts_ms != null) {
          const m = Number(row.min_ts_ms);
          if (Number.isFinite(m) && (minTsMs === null || m < minTsMs)) {
            minTsMs = m;
          }
        }
      }

      const savedBytes = Math.max(0, beforeBytes - afterBytes);
      const savedTokens = Math.max(0, beforeTokens - afterTokens);
      const ratioPct = beforeTokens > 0 ? (savedTokens / beforeTokens) * 100 : 0;

      if (windowKey === "all") {
        granularity = resolveAllGranularity(calls > 0 ? minTsMs : null, now);
      }

      let trendInputRows = aggRows;
      if (windowKey === "all" && granularity === "month") {
        const byMonth = new Map();
        for (const row of aggRows) {
          const ym = String(row.bucket_key || "").slice(0, 7);
          if (!ym) continue;
          let entry = byMonth.get(ym);
          if (!entry) {
            entry = { bucket_key: ym, calls: 0, before_tokens: 0, after_tokens: 0 };
            byMonth.set(ym, entry);
          }
          entry.calls += Number(row.calls) || 0;
          entry.before_tokens += Number(row.before_tokens) || 0;
          entry.after_tokens += Number(row.after_tokens) || 0;
        }
        trendInputRows = Array.from(byMonth.values());
      }

      trend = buildTrendSlotsFromAggRows(
        windowKey,
        granularity,
        trendInputRows,
        calls > 0 ? minTsMs : null,
        now
      );
      summary = {
        calls,
        beforeBytes,
        afterBytes,
        savedBytes,
        beforeTokens,
        afterTokens,
        savedTokens,
        ratioPct,
        windowsSaved: savedTokens / 128_000,
      };
    }

    let hasHistoryRecords = null;
    if (!sessionsOnly) {
      if (summary.calls > 0) {
        hasHistoryRecords = true;
      } else if (windowKey === "all" || snapshotMaxId === null) {
        hasHistoryRecords = false;
      } else {
        const history = buildSqlWhereAndParams(cols, computeWindowBounds("all", now), "", idPred, idParam);
        hasHistoryRecords = !!db.prepare(`SELECT 1 AS hit FROM stats WHERE ${history.whereSql} LIMIT 1`)
          .get(...history.params);
      }
    }

    // Filtered, sorted, paginated session summary headers (zero items returned)
    const bucketBounds = bucket ? resolveBucketBounds(windowKey, bucket, now, granularity) : null;
    const effectiveBounds = intersectBounds(windowBounds, bucketBounds);

    let sessions = [];
    let totalSessionCount = 0;

    if (effectiveBounds.minMs === null || effectiveBounds.minMs < effectiveBounds.maxMs) {
      const sessKeyExpr = cols.has("session_id")
        ? `COALESCE(NULLIF(session_id, ''), '${UNASSIGNED_SESSION_KEY}')`
        : `'${UNASSIGNED_SESSION_KEY}'`;
      const sessWhere = buildSqlWhereAndParams(cols, effectiveBounds, query, idPred, idParam, {
        suppressAgentIndex: effectiveBounds.minMs !== null && indexes.hasInstantIndex,
        metaMatchedSessionIds,
      });
      const orderClause =
        sort === "saved"
          ? "ORDER BY saved_tokens DESC, max_ts_ms DESC, max_id DESC"
          : "ORDER BY max_ts_ms DESC, max_id DESC";

      const pageRows = db
        .prepare(
          `
        WITH grouped AS (
          SELECT
            ${sessKeyExpr} AS session_key,
            COUNT(*) AS calls,
            COALESCE(SUM(before_chars), 0) AS before_bytes,
            COALESCE(SUM(after_chars), 0) AS after_bytes,
            COALESCE(SUM(before_tokens), 0) AS before_tokens,
            COALESCE(SUM(after_tokens), 0) AS after_tokens,
            COALESCE(SUM(before_tokens - after_tokens), 0) AS saved_tokens,
            MIN(${tsMsExpr}) AS min_ts_ms,
            MAX(${tsMsExpr}) AS max_ts_ms,
            MAX(id) AS max_id
          FROM stats
          WHERE ${sessWhere.whereSql}
          GROUP BY session_key
          HAVING saved_tokens > 0
        )
        SELECT
          session_key,
          calls,
          before_bytes,
          after_bytes,
          before_tokens,
          after_tokens,
          saved_tokens,
          min_ts_ms,
          max_ts_ms,
          COUNT(*) OVER() AS total_sessions
        FROM grouped
        ${orderClause}
        LIMIT ? OFFSET ?
      `
        )
        .all(...sessWhere.params, limit, offset);

      if (pageRows.length > 0) {
        totalSessionCount = Number(pageRows[0].total_sessions) || 0;
        const keys = pageRows.map(r => String(r.session_key));
        let opWhere;
        if (cols.has("session_id")) {
          const realKeys = keys.filter(k => k !== UNASSIGNED_SESSION_KEY);
          const hasUnassigned = realKeys.length !== keys.length;
          const sessConds = [];
          const sessParams = [];
          if (realKeys.length > 0) {
            sessConds.push(`session_id IN (${realKeys.map(() => "?").join(", ")})`);
            sessParams.push(...realKeys);
          }
          if (hasUnassigned) {
            sessConds.push("(session_id IS NULL OR session_id = '')");
          }
          const sessPred = sessConds.length === 1 ? sessConds[0] : `(${sessConds.join(" OR ")})`;
          const metaMatchedSet =
            Array.isArray(metaMatchedSessionIds) && metaMatchedSessionIds.length > 0
              ? new Set(metaMatchedSessionIds)
              : null;
          const pageMetaMatched = metaMatchedSet ? realKeys.filter(k => metaMatchedSet.has(k)) : [];
          opWhere = buildSqlWhereAndParams(
            cols,
            effectiveBounds,
            query,
            [...idPred, sessPred],
            [...idParam, ...sessParams],
            { suppressAgentIndex: indexes.hasSessionIndex, metaMatchedSessionIds: pageMetaMatched }
          );
        } else {
          opWhere = sessWhere;
        }
        const opRows = db
          .prepare(
            `
          SELECT
            ${sessKeyExpr} AS session_key,
            operation,
            COUNT(*) AS cnt
          FROM stats
          WHERE ${opWhere.whereSql}
          GROUP BY session_key, operation
        `
          )
          .all(...opWhere.params);

        const opMap = new Map();
        for (const opRow of opRows) {
          const sk = String(opRow.session_key);
          if (!opMap.has(sk)) opMap.set(sk, {});
          opMap.get(sk)[String(opRow.operation)] = Number(opRow.cnt) || 0;
        }

        sessions = pageRows.map(r => {
          const sk = String(r.session_key);
          const displayId = sk === UNASSIGNED_SESSION_KEY ? UNASSIGNED_SESSION_LABEL : sk;
          const sBeforeTokens = Number(r.before_tokens) || 0;
          const sAfterTokens = Number(r.after_tokens) || 0;
          const sSavedTokens = Math.max(0, Number(r.saved_tokens) || 0);
          const sBeforeBytes = Number(r.before_bytes) || 0;
          const sAfterBytes = Number(r.after_bytes) || 0;

          return {
            sessionKey: sk,
            sessionId: displayId,
            sessionTitle: null,
            cwd: null,
            projectName: null,
            gitBranch: null,
            canOpenSession: sk !== UNASSIGNED_SESSION_KEY && SESSION_ID_RE.test(sk),
            timeRangeText: formatTimeRangeFromMs(Number(r.min_ts_ms), Number(r.max_ts_ms), now),
            calls: Number(r.calls) || 0,
            beforeBytes: sBeforeBytes,
            afterBytes: sAfterBytes,
            savedBytes: Math.max(0, sBeforeBytes - sAfterBytes),
            beforeTokens: sBeforeTokens,
            afterTokens: sAfterTokens,
            savedTokens: sSavedTokens,
            ratioPct: sBeforeTokens > 0 ? (sSavedTokens / sBeforeTokens) * 100 : 0,
            opCounts: opMap.get(sk) || {},
          };
        });
      } else if (offset > 0) {
        const cntRow = db
          .prepare(
            `
          SELECT COUNT(*) AS c FROM (
            SELECT ${sessKeyExpr} AS session_key, COALESCE(SUM(before_tokens - after_tokens), 0) AS saved_tokens
            FROM stats
            WHERE ${sessWhere.whereSql}
            GROUP BY session_key
            HAVING saved_tokens > 0
          )
        `
          )
          .get(...sessWhere.params);
        totalSessionCount = Number(cntRow?.c) || 0;
      }
    }

    return {
      window: windowKey,
      trendGranularity: granularity,
      sort,
      bucket: bucket || null,
      query,
      offset,
      limit,
      snapshotMaxId,
      sessionsOnly: Boolean(sessionsOnly),
      dbExists: true,
      hasHistoryRecords,
      titleSearchTruncated,
      syncedAt: formatSyncedAt(now),
      appScheme: APP_SCHEME,
      summary,
      trend,
      sessions,
      totalSessionCount,
      hasMoreSessions: offset + sessions.length < totalSessionCount,
    };
  });
}

async function queryDashboard(rawOpts = {}) {
  const opts = {
    windowKey: rawOpts.window ?? "today",
    bucket: typeof rawOpts.bucket === "string" && rawOpts.bucket.trim() ? rawOpts.bucket.trim() : null,
    query: typeof rawOpts.query === "string" ? rawOpts.query.trim() : "",
    sort: rawOpts.sort ?? "recent",
    limit: rawOpts.limit ?? 20,
    offset: rawOpts.offset ?? 0,
    maxId: rawOpts.maxId ?? null,
    sessionsOnly: Boolean(rawOpts.sessionsOnly),
  };
  const now = new Date();
  const hookHealth = opts.sessionsOnly ? null : (await inspectHookHealth()).hookHealth;
  const dbPath = resolveStatsDbPath();
  if (!existsSync(dbPath)) {
    return emptyDashboard(opts, now, { dbExists: false, hookHealth });
  }

  const metaSearch = opts.query ? searchQoderSessionIdsByMeta(opts.query) : { ids: [], truncated: false };

  let db = null;
  let result = null;
  try {
    const opened = openStatsReadOnly(dbPath);
    db = opened.db;
    const cols = opened.cols;
    if (!cols) {
      result = emptyDashboard(opts, now, {
        dbExists: true,
        titleSearchTruncated: metaSearch.truncated,
        hookHealth,
      });
    } else {
      result = queryDashboardSql(db, cols, opened.indexes, opts, now, metaSearch);
      result.hookHealth = hookHealth;
    }
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  if (result && result.sessions.length > 0) {
    const metaMap = lookupQoderSessionMeta(result.sessions.map(s => s.sessionKey));
    if (metaMap.size > 0) {
      for (const session of result.sessions) {
        const meta = metaMap.get(session.sessionKey);
        if (meta) {
          session.sessionTitle = meta.title;
          session.cwd = meta.cwd;
          session.projectName = meta.projectName;
          session.gitBranch = meta.gitBranch;
        }
      }
    }
  }

  return result;
}

function querySessionItems(rawArgs) {
  const sessionId = rawArgs.sessionId;
  const windowKey = rawArgs.window ?? "today";
  const bucket = typeof rawArgs.bucket === "string" && rawArgs.bucket.trim() ? rawArgs.bucket.trim() : null;
  const queryStr = typeof rawArgs.query === "string" ? rawArgs.query.trim() : "";
  const limit = rawArgs.limit ?? 20;
  const beforeId = Number.isInteger(rawArgs.beforeId) && rawArgs.beforeId >= 1 ? rawArgs.beforeId : null;
  const maxId = Number.isInteger(rawArgs.maxId) && rawArgs.maxId >= 1 ? rawArgs.maxId : null;

  const dbPath = resolveStatsDbPath();
  if (!existsSync(dbPath)) {
    return { sessionId, items: [], hasMore: false, nextBeforeId: null };
  }

  const isUnassigned = sessionId === UNASSIGNED_SESSION_KEY || sessionId === UNASSIGNED_SESSION_LABEL;
  let metaMatchedThisSession = false;
  if (queryStr && !isUnassigned) {
    const metaMap = lookupQoderSessionMeta([sessionId]);
    const meta = metaMap.get(sessionId);
    if (meta && sessionMetaMatchesQuery(meta, queryStr)) {
      metaMatchedThisSession = true;
    }
  }

  const now = new Date();
  let db = null;
  try {
    const opened = openStatsReadOnly(dbPath);
    db = opened.db;
    const cols = opened.cols;
    if (!cols) {
      return { sessionId, items: [], hasMore: false, nextBeforeId: null };
    }
    if (!cols.has("session_id") && !isUnassigned) {
      return { sessionId, items: [], hasMore: false, nextBeforeId: null };
    }

    return withReadSnapshot(db, () => {
      const tsMsExpr = sqlTsMsExpr(cols);
      const windowBounds = computeWindowBounds(windowKey, now);
      let allGranularity = "week";
      if (windowKey === "all" && bucket === "earlier") {
        const heroWhere = buildSqlWhereAndParams(cols, windowBounds, "");
        const minRow = db
          .prepare(`SELECT MIN(${tsMsExpr}) AS min_ts_ms FROM stats WHERE ${heroWhere.whereSql}`)
          .get(...heroWhere.params);
        allGranularity = resolveAllGranularity(
          minRow?.min_ts_ms != null ? Number(minRow.min_ts_ms) : null,
          now
        );
      }

      const bucketBounds = bucket ? resolveBucketBounds(windowKey, bucket, now, allGranularity) : null;
      const effectiveBounds = intersectBounds(windowBounds, bucketBounds);
      if (effectiveBounds.minMs !== null && effectiveBounds.minMs >= effectiveBounds.maxMs) {
        return { sessionId, items: [], hasMore: false, nextBeforeId: null };
      }

      const extraPredicates = [];
      const extraParams = [];
      if (cols.has("session_id")) {
        if (isUnassigned) {
          extraPredicates.push("(session_id IS NULL OR session_id = '')");
        } else {
          extraPredicates.push("session_id = ?");
          extraParams.push(sessionId);
        }
      }
      if (beforeId !== null && maxId !== null) {
        if (beforeId <= maxId) {
          extraPredicates.push("id < ?");
          extraParams.push(beforeId);
        } else {
          extraPredicates.push("id <= ?");
          extraParams.push(maxId);
        }
      } else if (beforeId !== null) {
        extraPredicates.push("id < ?");
        extraParams.push(beforeId);
      } else if (maxId !== null) {
        extraPredicates.push("id <= ?");
        extraParams.push(maxId);
      }

      const hasBeforeOut = cols.has("before_output") && cols.has("after_output");
      const hasTexts = cols.has("before_text") && cols.has("after_text");
      const beforeContentExpr = hasBeforeOut && hasTexts
        ? `CASE WHEN operation = 'rewrite-command' AND before_output IS NOT NULL AND after_output IS NOT NULL THEN before_output ELSE before_text END`
        : hasTexts
          ? "before_text"
          : "NULL";
      const afterContentExpr = hasBeforeOut && hasTexts
        ? `CASE WHEN operation = 'rewrite-command' AND before_output IS NOT NULL AND after_output IS NOT NULL THEN after_output ELSE after_text END`
        : hasTexts
          ? "after_text"
          : "NULL";
      const snippetSourceExpr = sqlSnippetSourceExpr(cols) || "''";
      const effectiveQueryStr = metaMatchedThisSession && cols.has("session_id") ? "" : queryStr;

      const whereQuery = buildSqlWhereAndParams(
        cols,
        effectiveBounds,
        effectiveQueryStr,
        extraPredicates,
        extraParams,
        { suppressAgentIndex: cols.has("session_id") && opened.indexes.hasSessionIndex }
      );

      const colOrNull = name => (cols.has(name) ? name : "NULL");
      const rows = db
        .prepare(
          `
        SELECT
          id,
          timestamp,
          ${tsMsExpr} AS ts_ms,
          operation,
          ${colOrNull("tool_use_id")} AS tool_use_id,
          before_chars,
          before_tokens,
          after_chars,
          after_tokens,
          ${sqlLineCountExpr(beforeContentExpr)} AS before_lines,
          ${sqlLineCountExpr(afterContentExpr)} AS after_lines,
          SUBSTR(${snippetSourceExpr}, 1, 400) AS snippet_head
        FROM stats
        WHERE ${whereQuery.whereSql}
        ORDER BY id DESC
        LIMIT ?
      `
        )
        .all(...whereQuery.params, limit + 1);

      const hasMore = rows.length > limit;
      const kept = hasMore ? rows.slice(0, limit) : rows;
      const items = kept.map(row => {
        const tsMs = row.ts_ms != null ? Number(row.ts_ms) : Date.parse(String(row.timestamp || ""));
        const d = Number.isFinite(tsMs) ? new Date(tsMs) : now;
        const beforeTokens = Number(row.before_tokens) || 0;
        const afterTokens = Number(row.after_tokens) || 0;
        return {
          id: Number(row.id),
          timestamp: String(row.timestamp),
          timeText: formatItemTime(d, now),
          op: String(row.operation),
          toolUseId: typeof row.tool_use_id === "string" ? row.tool_use_id : null,
          beforeBytes: Number(row.before_chars) || 0,
          afterBytes: Number(row.after_chars) || 0,
          beforeTokens,
          afterTokens,
          savedTokens: Math.max(0, beforeTokens - afterTokens),
          beforeLines: Number(row.before_lines) || 0,
          afterLines: Number(row.after_lines) || 0,
          snippet: extractSnippet(row.snippet_head),
        };
      });

      const nextBeforeId = hasMore && items.length > 0 ? items[items.length - 1].id : null;
      return { sessionId, items, hasMore, nextBeforeId };
    });
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function truncateText(text, limit) {
  const clipped = clipFeatureText(text, limit);
  return { value: clipped.text, truncated: clipped.truncated };
}

function queryRecordDiff(recordId) {
  const dbPath = resolveStatsDbPath();
  if (!existsSync(dbPath)) {
    throw new Error("stats.db не найден: запись отсутствует или уже очищена.");
  }

  let db = null;
  let rawSid = null;
  let diffResult = null;
  try {
    const opened = openStatsReadOnly(dbPath);
    db = opened.db;
    const cols = opened.cols;
    if (!cols) {
      throw new Error("В stats.db ещё нет таблицы stats.");
    }

    const colOrNull = name => (cols.has(name) ? name : `NULL AS ${name}`);
    const row = db
      .prepare(
        `
      SELECT
        id,
        timestamp,
        operation,
        ${colOrNull("session_id")},
        ${colOrNull("tool_use_id")},
        before_chars,
        before_tokens,
        after_chars,
        after_tokens,
        ${colOrNull("before_text")},
        ${colOrNull("after_text")},
        ${colOrNull("before_output")},
        ${colOrNull("after_output")}
      FROM stats
      WHERE id = ? AND ${QODER_AGENT_FILTER} AND ${sqlTsMsExpr(cols)} >= ?
    `
      )
      .get(recordId, ...QODER_AGENT_IDS, period().sinceMs);

    if (!row) {
      throw new Error(`Запись не найдена #${recordId}.`);
    }

    const op = String(row.operation);
    const hasOutputPair =
      op === "rewrite-command" &&
      typeof row.before_output === "string" &&
      typeof row.after_output === "string";

    const rawBefore = hasOutputPair
      ? row.before_output
      : typeof row.before_text === "string"
        ? row.before_text
        : null;
    const rawAfter = hasOutputPair
      ? row.after_output
      : typeof row.after_text === "string"
        ? row.after_text
        : null;

    const beforeBytes = Number(row.before_chars) || 0;
    const afterBytes = Number(row.after_chars) || 0;
    const beforeTokens = Number(row.before_tokens) || 0;
    const afterTokens = Number(row.after_tokens) || 0;
    const savedTokens = Math.max(0, beforeTokens - afterTokens);
    const ratioPct = beforeTokens > 0 ? (savedTokens / beforeTokens) * 100 : 0;

    rawSid =
      typeof row.session_id === "string" && row.session_id.trim()
        ? row.session_id.trim()
        : null;

    const truncBefore = truncateText(rawBefore, MAX_DIFF_CHARS);
    const truncAfter = truncateText(rawAfter, MAX_DIFF_CHARS);
    const snippetSource =
      typeof row.before_text === "string" && row.before_text.trim()
        ? row.before_text
        : rawBefore;

    diffResult = {
      id: Number(row.id),
      timestamp: String(row.timestamp),
      op,
      sessionId: rawSid || UNASSIGNED_SESSION_LABEL,
      sessionTitle: null,
      cwd: null,
      projectName: null,
      gitBranch: null,
      canOpenSession: Boolean(rawSid && SESSION_ID_RE.test(rawSid)),
      toolUseId: typeof row.tool_use_id === "string" ? row.tool_use_id : null,
      beforeBytes,
      afterBytes,
      savedBytes: Math.max(0, beforeBytes - afterBytes),
      beforeTokens,
      afterTokens,
      savedTokens,
      ratioPct,
      beforeLines: countLines(rawBefore || ""),
      afterLines: countLines(rawAfter || ""),
      snippet: extractSnippet(snippetSource),
      commandText:
        hasOutputPair && typeof row.before_text === "string" && row.before_text.trim()
          ? row.before_text.trim()
          : null,
      beforeText: truncBefore.value,
      afterText: truncAfter.value,
      beforeTruncated: truncBefore.truncated,
      afterTruncated: truncAfter.truncated,
      contentAvailable: rawBefore !== null && rawAfter !== null,
      appScheme: APP_SCHEME,
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  if (diffResult && rawSid) {
    const metaMap = lookupQoderSessionMeta([rawSid]);
    const meta = metaMap.get(rawSid);
    if (meta) {
      diffResult.sessionTitle = meta.title;
      diffResult.cwd = meta.cwd;
      diffResult.projectName = meta.projectName;
      diffResult.gitBranch = meta.gitBranch;
    }
  }
  return diffResult;
}

const FEATURE_SECTIONS = featurePanelsSchema.properties.section.enum;
const COMPRESSION_OPERATIONS = ["compress-response", "compress-toon", "compress-schema"];
const FEATURE_TEXT_LIMIT = 1600;
const FEATURE_SNIPPET_LIMIT = 140;
const MEMORY_CONTENT_HEAD_LIMIT = 3000;
const MEMORY_EXPAND_LIMIT = 20000;

function openSqliteReadOnlySafe(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return null;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 500;");
    return db;
  } catch {
    return null;
  }
}

function sqliteHasTable(db, name) {
  try {
    const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    return Boolean(row);
  } catch {
    return false;
  }
}

function clipFeatureText(text, limit = FEATURE_TEXT_LIMIT) {
  if (typeof text !== "string") return { text: null, chars: 0, truncated: false };
  // Python's offsets count code points. Only supplementary characters occupy two JS units.
  let end = limit;
  let chars = text.length;
  for (const pair of text.matchAll(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g)) {
    if (pair.index < end) end++;
    chars--;
  }
  return { text: text.slice(0, end), chars, truncated: chars > limit };
}

function normalizeFeatureSnippet(text, limit = FEATURE_SNIPPET_LIMIT) {
  if (typeof text !== "string" || !text.trim()) return "";
  const one = text.replace(/\s+/g, " ").trim();
  if (one.length <= limit) return one;
  const prefix = clipFeatureText(one, limit - 1);
  return prefix.chars <= limit ? one : `${prefix.text}…`;
}

function readFeatureConfig() {
  try {
    const cfgPath = path.join(resolveDataDir(), "config.json");
    if (existsSync(cfgPath)) {
      const parsed = JSON.parse(readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    }
  } catch {
    // Ignore unreadable or malformed config.
  }
  return {};
}

function queryCompressionPanel(opts, now) {
  const windowKey = opts.window;
  const bounds = computeWindowBounds(windowKey, now);
  const dbPath = resolveStatsDbPath();
  const result = {
    window: windowKey,
    dbExists: existsSync(dbPath),
    summary: { calls: 0, beforeBytes: 0, afterBytes: 0, savedBytes: 0, beforeTokens: 0, afterTokens: 0, savedTokens: 0, ratioPct: 0 },
    byOperation: [],
    records: [],
    total: 0,
    offset: opts.offset,
    limit: opts.limit,
  };
  if (!existsSync(dbPath)) return result;
  let opened = null;
  try {
    try {
      opened = openStatsReadOnly(dbPath);
    } catch {
      return result;
    }
    const db = opened.db;
    const cols = opened.cols;
    if (!cols) return result;
    const tsMsExpr = sqlTsMsExpr(cols);
    const baseWhere = buildSqlWhereAndParams(cols, bounds, "", [], []);
    const opPlaceholders = COMPRESSION_OPERATIONS.map(() => "?").join(", ");
    const whereSql = `${baseWhere.whereSql} AND operation IN (${opPlaceholders})`;
    const params = [...baseWhere.params, ...COMPRESSION_OPERATIONS];

    const agg = db
      .prepare(
        `SELECT COUNT(*) AS calls,
                COALESCE(SUM(before_chars), 0) AS before_bytes,
                COALESCE(SUM(after_chars), 0) AS after_bytes,
                COALESCE(SUM(before_tokens), 0) AS before_tokens,
                COALESCE(SUM(after_tokens), 0) AS after_tokens
         FROM stats WHERE ${whereSql}`
      )
      .get(...params);
    const calls = Number(agg?.calls) || 0;
    const beforeTokens = Number(agg?.before_tokens) || 0;
    const afterTokens = Number(agg?.after_tokens) || 0;
    const beforeBytes = Number(agg?.before_bytes) || 0;
    const afterBytes = Number(agg?.after_bytes) || 0;
    const savedTokens = Math.max(0, beforeTokens - afterTokens);
    const savedBytes = Math.max(0, beforeBytes - afterBytes);
    result.summary = {
      calls,
      beforeBytes,
      afterBytes,
      savedBytes,
      beforeTokens,
      afterTokens,
      savedTokens,
      ratioPct: beforeTokens > 0 ? (savedTokens / beforeTokens) * 100 : 0,
    };
    result.total = calls;

    result.byOperation = db
      .prepare(
        `SELECT operation, COUNT(*) AS calls,
                COALESCE(SUM(before_tokens), 0) AS before_tokens,
                COALESCE(SUM(after_tokens), 0) AS after_tokens
         FROM stats WHERE ${whereSql} GROUP BY operation ORDER BY calls DESC, operation ASC`
      )
      .all(...params)
      .map(row => {
        const b = Number(row.before_tokens) || 0;
        const a = Number(row.after_tokens) || 0;
        return {
          operation: String(row.operation),
          label: OP_LABELS[String(row.operation)] || String(row.operation),
          calls: Number(row.calls) || 0,
          beforeTokens: b,
          afterTokens: a,
          savedTokens: Math.max(0, b - a),
        };
      });

    const beforeExpr =
      cols.has("before_text") && cols.has("before_output")
        ? "COALESCE(NULLIF(before_text, ''), before_output)"
        : cols.has("before_text")
          ? "before_text"
          : cols.has("before_output")
            ? "before_output"
            : "NULL";
    const afterExpr =
      cols.has("after_text") && cols.has("after_output")
        ? "COALESCE(NULLIF(after_text, ''), after_output)"
        : cols.has("after_text")
          ? "after_text"
          : cols.has("after_output")
            ? "after_output"
            : "NULL";
    const rows = db
      .prepare(
        `SELECT id, timestamp, ${tsMsExpr} AS ts_ms, operation,
                ${cols.has("session_id") ? "session_id" : "NULL AS session_id"},
                ${cols.has("tool_use_id") ? "tool_use_id" : "NULL AS tool_use_id"},
                before_chars, after_chars, before_tokens, after_tokens,
                ${beforeExpr} AS before_payload, ${afterExpr} AS after_payload
         FROM stats WHERE ${whereSql}
         ORDER BY id DESC LIMIT ? OFFSET ?`
      )
      .all(...params, opts.limit, opts.offset);
    result.records = rows.map(row => {
      const bTok = Number(row.before_tokens) || 0;
      const aTok = Number(row.after_tokens) || 0;
      const saved = Math.max(0, bTok - aTok);
      const before = clipFeatureText(typeof row.before_payload === "string" ? row.before_payload : null);
      const after = clipFeatureText(typeof row.after_payload === "string" ? row.after_payload : null);
      const snippetSource = (typeof row.before_payload === "string" && row.before_payload) || (typeof row.after_payload === "string" ? row.after_payload : "");
      return {
        id: Number(row.id),
        timestamp: String(row.timestamp),
        tsMs: row.ts_ms != null ? Number(row.ts_ms) : null,
        operation: String(row.operation),
        label: OP_LABELS[String(row.operation)] || String(row.operation),
        sessionId: typeof row.session_id === "string" && row.session_id.trim() ? row.session_id.trim() : null,
        toolUseId: typeof row.tool_use_id === "string" && row.tool_use_id.trim() ? row.tool_use_id.trim() : null,
        beforeChars: Number(row.before_chars) || 0,
        afterChars: Number(row.after_chars) || 0,
        beforeTokens: bTok,
        afterTokens: aTok,
        savedTokens: saved,
        ratioPct: bTok > 0 ? (saved / bTok) * 100 : 0,
        snippet: normalizeFeatureSnippet(snippetSource),
        beforeText: before.text,
        afterText: after.text,
        beforeTruncated: before.truncated,
        afterTruncated: after.truncated,
      };
    });
  } catch {
    // Keep graceful empty result on malformed or locked databases.
  } finally {
    if (opened) {
      try {
        opened.db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
  return result;
}

function conciseRewrittenCommand(executedCommand, originalCommand) {
  if (typeof executedCommand !== "string" || !executedCommand) return "";
  const match = executedCommand.match(/tokenless(?:\.exe)?['"]?\s+rtk\s+(.+)$/i);
  const tail = match ? `tokenless rtk ${match[1]}` : executedCommand;
  if (tail === originalCommand) return tail;
  return tail;
}

function queryRewriteOutputStats(opts, now) {
  const dbPath = resolveStatsDbPath();
  const out = { calls: 0, beforeTokens: 0, afterTokens: 0, savedTokens: 0 };
  if (!existsSync(dbPath)) return out;
  let opened = null;
  try {
    opened = openStatsReadOnly(dbPath);
    const cols = opened.cols;
    if (!cols) return out;
    const baseWhere = buildSqlWhereAndParams(cols, computeWindowBounds(opts.window, now), "", [], []);
    const row = opened.db
      .prepare(
        `SELECT COUNT(*) AS calls, COALESCE(SUM(before_tokens), 0) AS before_tokens, COALESCE(SUM(after_tokens), 0) AS after_tokens
         FROM stats WHERE ${baseWhere.whereSql} AND operation = ?`
      )
      .get(...baseWhere.params, "rewrite-command");
    const beforeTokens = Number(row?.before_tokens) || 0;
    const afterTokens = Number(row?.after_tokens) || 0;
    return {
      calls: Number(row?.calls) || 0,
      beforeTokens,
      afterTokens,
      savedTokens: Math.max(0, beforeTokens - afterTokens),
    };
  } catch {
    return out;
  } finally {
    if (opened) {
      try {
        opened.db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function queryRewritePanel(opts, now) {
  const windowKey = opts.window;
  const bounds = computeWindowBounds(windowKey, now);
  const minSec = bounds.minMs !== null ? Math.ceil(bounds.minMs / 1000) : null;
  const maxSec = bounds.maxMs !== null ? Math.ceil(bounds.maxMs / 1000) : null;
  const dbPath = path.join(resolveDataDir(), "rtk-outcomes.db");
  const result = {
    window: windowKey,
    dbExists: existsSync(dbPath),
    summary: { totalCalls: 0, changedCalls: 0, unchangedCalls: 0, pendingCalls: 0, sessions: 0 },
    outputOptimization: queryRewriteOutputStats(opts, now),
    records: [],
    total: 0,
    offset: opts.offset,
    limit: opts.limit,
  };
  const db = openSqliteReadOnlySafe(dbPath);
  if (!db) return result;
  try {
    if (!sqliteHasTable(db, "calls")) return result;
    const hasOutcomes = sqliteHasTable(db, "outcomes");
    const conds = ["c.agent IN (?, ?)"];
    const params = [...QODER_AGENT_IDS];
    if (minSec !== null) {
      conds.push("c.created >= ?");
      params.push(minSec);
    }
    if (maxSec !== null) {
      conds.push("c.created < ?");
      params.push(maxSec);
    }
    const whereSql = conds.join(" AND ");
    const changedExpr = hasOutcomes
      ? "(SELECT COUNT(*) FROM outcomes o WHERE o.run = c.run AND o.changed = 1)"
      : "0";
    const outcomeExpr = hasOutcomes ? "(SELECT COUNT(*) FROM outcomes o WHERE o.run = c.run)" : "0";

    const base = db
      .prepare(
        `SELECT COUNT(*) AS total, COUNT(DISTINCT c.session) AS sessions,
                COALESCE(SUM(CASE WHEN ${changedExpr} > 0 THEN 1 ELSE 0 END), 0) AS changed,
                COALESCE(SUM(CASE WHEN ${outcomeExpr} = 0 THEN 1 ELSE 0 END), 0) AS pending
         FROM calls c WHERE ${whereSql}`
      )
      .get(...params);
    const total = Number(base?.total) || 0;
    const changed = Number(base?.changed) || 0;
    const pending = Number(base?.pending) || 0;
    result.total = total;
    result.summary = {
      totalCalls: total,
      changedCalls: changed,
      unchangedCalls: Math.max(0, total - changed - pending),
      pendingCalls: pending,
      sessions: Number(base?.sessions) || 0,
    };

    const rows = db
      .prepare(
        `SELECT c.agent, c.session, c.tool, c.run, c.expected, c.command, c.executed_command, c.created,
                ${outcomeExpr} AS outcome_count, ${changedExpr} AS changed_count
         FROM calls c WHERE ${whereSql}
         ORDER BY c.created DESC, c.run DESC LIMIT ? OFFSET ?`
      )
      .all(...params, opts.limit, opts.offset);
    result.records = rows.map(row => {
      const outcomeCount = Number(row.outcome_count) || 0;
      const changedCount = Number(row.changed_count) || 0;
      const outcome = outcomeCount === 0 ? "pending" : changedCount > 0 ? "applied" : "unchanged";
      const original = typeof row.command === "string" ? row.command : "";
      const executed = typeof row.executed_command === "string" ? row.executed_command : "";
      return {
        run: String(row.run),
        agent: String(row.agent),
        sessionId: typeof row.session === "string" && row.session.trim() ? row.session.trim() : null,
        toolUseId: typeof row.tool === "string" && row.tool.trim() ? row.tool.trim() : null,
        command: original,
        rewrittenCommand: conciseRewrittenCommand(executed, original),
        executedCommand: executed,
        expected: Number(row.expected) || 0,
        outcomeCount,
        changedCount,
        outcome,
        createdAt: Number(row.created) * 1000,
      };
    });
  } catch {
    // Keep graceful empty result.
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
  }
  return result;
}

function queryRedactionPanel(opts) {
  const dataDir = resolveDataDir();
  const dbPath = path.join(dataDir, "redact.db");
  const rcfg = opts.config.redaction ?? {};
  const boolSetting = (key, fallback) => (typeof rcfg[key] === "boolean" ? rcfg[key] : fallback);
  const result = {
    dbExists: existsSync(dbPath),
    keyExists: existsSync(path.join(dataDir, "redact-key.bin")),
    settings: {
      enabled: boolSetting("enabled", true),
      credentials: boolSetting("credentials", true),
      pii: boolSetting("pii", true),
      internalIp: boolSetting("internalIp", true),
      maxMappings: typeof rcfg.maxMappings === "number" ? rcfg.maxMappings : 5000,
    },
    summary: { mappingCount: 0, hitsTotal: 0, kinds: 0, dbBytes: 0 },
    byKind: [],
    records: [],
    total: 0,
    offset: opts.offset,
    limit: opts.limit,
  };
  try {
    result.summary.dbBytes = statSync(dbPath).size;
  } catch {
    // Missing file.
  }
  const db = openSqliteReadOnlySafe(dbPath);
  if (!db) return result;
  try {
    if (!sqliteHasTable(db, "redactions")) return result;
    const agg = db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(hits), 0) AS hits, COUNT(DISTINCT kind) AS kinds FROM redactions")
      .get();
    result.summary.mappingCount = Number(agg?.n) || 0;
    result.summary.hitsTotal = Number(agg?.hits) || 0;
    result.summary.kinds = Number(agg?.kinds) || 0;
    result.total = result.summary.mappingCount;
    result.byKind = db
      .prepare("SELECT kind, COUNT(*) AS count, COALESCE(SUM(hits), 0) AS hits FROM redactions GROUP BY kind ORDER BY count DESC, kind ASC")
      .all()
      .map(row => ({ kind: String(row.kind), count: Number(row.count) || 0, hits: Number(row.hits) || 0 }));
    const rows = db
      .prepare(
        `SELECT placeholder, kind, created_at, last_used_at, hits, LENGTH(cipher) AS cipher_bytes
         FROM redactions ORDER BY last_used_at DESC, created_at DESC LIMIT ? OFFSET ?`
      )
      .all(opts.limit, opts.offset);
    result.records = rows.map(row => ({
      placeholder: String(row.placeholder),
      kind: String(row.kind),
      createdAt: Number(row.created_at) * 1000,
      lastUsedAt: Number(row.last_used_at) * 1000,
      hits: Number(row.hits) || 0,
      cipherBytes: Number(row.cipher_bytes) || 0,
    }));
  } catch {
    // Keep graceful empty result.
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
  }
  return result;
}

function safeParseTags(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(x => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function buildMemorySnippet(content, terms, width = 220) {
  if (typeof content !== "string" || !content.trim()) return "";
  const lower = content.toLowerCase();
  let hitIndex = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (hitIndex === -1 || idx < hitIndex)) hitIndex = idx;
  }
  if (hitIndex === -1) return normalizeFeatureSnippet(content, width);
  let start = Math.max(0, hitIndex - Math.floor(width / 3));
  if (start && /[\uDC00-\uDFFF]/.test(content[start])) start--;
  const prefix = clipFeatureText(content.slice(start, start + width * 2), width).text;
  const slice = prefix.replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${slice}${start + prefix.length < content.length ? "…" : ""}`;
}

function expandMemory(db, id, nowSec) {
  if (!db) return { id, missing: true };
  const row = db.prepare(`SELECT kind, title, content, tags, source, session_id, tool_name, command,
    created_at, updated_at, expires_at, size_bytes FROM entries WHERE id = ? AND expires_at > ?`).get(id, nowSec);
  if (!row) return { id, missing: true };
  const content = String(row.content || "");
  const clipped = clipFeatureText(content, MEMORY_EXPAND_LIMIT);
  return {
    id, kind: String(row.kind), title: String(row.title || ""), content: clipped.text,
    truncated: clipped.truncated, contentChars: clipped.chars, tags: safeParseTags(row.tags),
    source: String(row.source || ""), sessionId: String(row.session_id || ""),
    toolName: String(row.tool_name || ""), command: String(row.command || ""),
    createdAt: Number(row.created_at) * 1000, updatedAt: Number(row.updated_at) * 1000,
    expiresAt: Number(row.expires_at) * 1000, sizeBytes: Number(row.size_bytes) || 0,
  };
}

function queryMemoryPanel(opts, now) {
  const dataDir = resolveDataDir();
  const dbPath = path.join(dataDir, "memory.db");
  const mcfg = opts.config.memory ?? {};
  const result = {
    dbExists: existsSync(dbPath),
    dbBytes: 0,
    settings: {
      enabled: typeof mcfg.enabled === "boolean" ? mcfg.enabled : true,
      archiveCompressedOutput: typeof mcfg.archiveCompressedOutput === "boolean" ? mcfg.archiveCompressedOutput : true,
      retentionDays: typeof mcfg.retentionDays === "number" ? mcfg.retentionDays : 30,
      manualRetentionDays: typeof mcfg.manualRetentionDays === "number" ? mcfg.manualRetentionDays : 180,
      maxEntries: typeof mcfg.maxEntries === "number" ? mcfg.maxEntries : 2000,
    },
    summary: { total: 0, autoCount: 0, manualCount: 0, totalBytes: 0 },
    query: opts.query,
    kind: opts.kind,
    items: [],
    total: 0,
    offset: opts.offset,
    limit: opts.limit,
    expanded: opts.memoryId ? { id: opts.memoryId, missing: true } : null,
  };
  if (!result.settings.enabled) return result;
  try {
    result.dbBytes = statSync(dbPath).size;
  } catch {
    // Missing file.
  }
  const db = openSqliteReadOnlySafe(dbPath);
  if (!db) return result;
  try {
    if (!sqliteHasTable(db, "entries")) return result;
    const nowSec = Math.floor(now.getTime() / 1000);
    const liveWhere = "expires_at > ?";
    const agg = db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN kind = 'auto' THEN 1 ELSE 0 END), 0) AS auto_count,
                COALESCE(SUM(CASE WHEN kind = 'manual' THEN 1 ELSE 0 END), 0) AS manual_count,
                COALESCE(SUM(size_bytes), 0) AS total_bytes
         FROM entries WHERE ${liveWhere}`
      )
      .get(nowSec);
    result.summary = {
      total: Number(agg?.total) || 0,
      autoCount: Number(agg?.auto_count) || 0,
      manualCount: Number(agg?.manual_count) || 0,
      totalBytes: Number(agg?.total_bytes) || 0,
    };

    const terms = opts.query.split(/\s+/).map(t => t.trim()).filter(Boolean).slice(0, 6);
    const conds = [liveWhere];
    const params = [nowSec];
    if (opts.kind) {
      conds.push("kind = ?");
      params.push(opts.kind);
    }
    for (const term of terms) {
      const like = `%${escapeLikePattern(term)}%`;
      conds.push("(title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR command LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')");
      params.push(like, like, like, like);
    }
    const whereSql = conds.join(" AND ");
    result.total = conds.length === 1 ? result.summary.total
      : Number(db.prepare(`SELECT COUNT(*) AS c FROM entries WHERE ${whereSql}`).get(...params).c);
    const rows = db
      .prepare(
        `SELECT id, kind, title, substr(content, 1, ${MEMORY_CONTENT_HEAD_LIMIT}) AS content_head,
                tags, source, session_id, tool_name, command, created_at, updated_at, expires_at, size_bytes
         FROM entries WHERE ${whereSql}
         ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
      )
      .all(...params, opts.limit, opts.offset);
    result.items = rows.map(row => ({
      id: String(row.id),
      kind: String(row.kind),
      title: String(row.title || ""),
      snippet: buildMemorySnippet(String(row.content_head || ""), terms),
      tags: safeParseTags(row.tags),
      source: String(row.source || ""),
      sessionId: String(row.session_id || ""),
      toolName: String(row.tool_name || ""),
      command: String(row.command || ""),
      createdAt: Number(row.created_at) * 1000,
      updatedAt: Number(row.updated_at) * 1000,
      expiresAt: Number(row.expires_at) * 1000,
      sizeBytes: Number(row.size_bytes) || 0,
    }));

    if (opts.memoryId) result.expanded = expandMemory(db, opts.memoryId, nowSec);
  } catch {
    // Keep graceful empty result.
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
  }
  return result;
}

const CONTEXT_DEFAULTS = {
  enabled: true,
  budgetTokens: 100000,
  lowerBoundRatio: 0.45,
  nudgeGrowthTokens: 25000,
  minBenefitTokens: 5000,
  cooldownTurns: 3,
  pressureRatio: 0.75,
  emergencyRatio: 0.95,
  injectPhilosophyOnStart: true,
  philosophyMaxChars: 600,
  stateMaxSessions: 50,
  biliUrl: "http://127.0.0.1:8787",
};
const FOLD_DEFAULTS = {
  enabled: true,
  minChars: 1600,
  chunkChars: 4000,
  maxDigestChars: 2400,
  maxTier: 2,
  minSavingsRatio: 0.15,
};

function resolveContextSettings(config) {
  const ctx = config && typeof config.context === "object" && config.context && !Array.isArray(config.context) ? config.context : {};
  const fold = config && typeof config.fold === "object" && config.fold && !Array.isArray(config.fold) ? config.fold : {};
  const num = (value, fallback, min, max) =>
    typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
  const bool = (value, fallback) => (typeof value === "boolean" ? value : fallback);
  const envBili = typeof process.env.TOKENLESS_BILI_URL === "string" ? process.env.TOKENLESS_BILI_URL.trim() : "";
  const configuredBili = typeof ctx.biliUrl === "string" && /^https?:\/\//i.test(ctx.biliUrl.trim()) ? ctx.biliUrl.trim() : CONTEXT_DEFAULTS.biliUrl;
  return {
    enabled: bool(ctx.enabled, CONTEXT_DEFAULTS.enabled),
    adaptiveFold: bool(ctx.adaptiveFold, true),
    autoClearContext: ctx.autoClearContext === true,
    nativeReady: ctx.autoClearContext === true && [config.memory, config.redaction].every(section =>
      section === undefined || (section !== null && typeof section === 'object' && !Array.isArray(section))) &&
      [ctx.enabled, ctx.sessionFoldEnabled, config.memory?.enabled, config.redaction?.enabled]
        .every(value => value === undefined || value === true),
    autoRecall: bool(ctx.autoRecall, true),
    sessionFoldEnabled: bool(ctx.sessionFoldEnabled, true),
    memoryEnabled: config.memory?.enabled !== false,
    maxContentChars: num(config.memory?.maxContentChars, 20000, 256, 500000),
    budgetTokens: num(ctx.budgetTokens, CONTEXT_DEFAULTS.budgetTokens, 10000, 2000000),
    lowerBoundRatio: num(ctx.lowerBoundRatio, CONTEXT_DEFAULTS.lowerBoundRatio, 0.05, 1),
    nudgeGrowthTokens: num(ctx.nudgeGrowthTokens, CONTEXT_DEFAULTS.nudgeGrowthTokens, 1000, 1000000),
    minBenefitTokens: num(ctx.minBenefitTokens, CONTEXT_DEFAULTS.minBenefitTokens, 100, 500000),
    cooldownTurns: num(ctx.cooldownTurns, CONTEXT_DEFAULTS.cooldownTurns, 0, 100),
    pressureRatio: num(ctx.pressureRatio, CONTEXT_DEFAULTS.pressureRatio, 0.05, 1),
    emergencyRatio: num(ctx.emergencyRatio, CONTEXT_DEFAULTS.emergencyRatio, 0.05, 1),
    injectPhilosophyOnStart: bool(ctx.injectPhilosophyOnStart, CONTEXT_DEFAULTS.injectPhilosophyOnStart),
    philosophyMaxChars: num(ctx.philosophyMaxChars, CONTEXT_DEFAULTS.philosophyMaxChars, 120, 4000),
    stateMaxSessions: num(ctx.stateMaxSessions, CONTEXT_DEFAULTS.stateMaxSessions, 1, 500),
    biliUrl: (envBili || configuredBili).replace(/\/+$/, ""),
    foldEnabled: bool(fold.enabled, FOLD_DEFAULTS.enabled),
    ccrEnabled: bool(fold.ccrEnabled, true),
    foldReadResults: bool(fold.foldReadResults, true),
    segmentLargeResults: bool(fold.segmentLargeResults, true),
    ccrMinTokens: num(fold.ccrMinTokens, 1000, 500, 200000),
    compressionEnabled: parseEnvBool(process.env.TOKENLESS_COMPRESSION_ENABLED) ?? bool(config.compression_enabled, true),
    archiveCompressedOutput: config.memory?.archiveCompressedOutput !== false,
    minChars: num(fold.minChars, FOLD_DEFAULTS.minChars, 500, 200000),
    chunkChars: num(fold.chunkChars, FOLD_DEFAULTS.chunkChars, 500, 50000),
    maxDigestChars: num(fold.maxDigestChars, FOLD_DEFAULTS.maxDigestChars, 300, 20000),
    maxTier: num(fold.maxTier, FOLD_DEFAULTS.maxTier, 1, 3),
    minSavingsRatio: num(fold.minSavingsRatio, FOLD_DEFAULTS.minSavingsRatio, 0, 0.9),
  };
}

const biliProbe = { probedAt: 0, probing: false, reachable: false, health: null, error: null };

function probeBiliAsync(settings, force = false) {
  if (biliProbe.probing) return;
  const now = Date.now();
  if (!force && now - biliProbe.probedAt < 15000) return;
  if (typeof fetch !== "function" || typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function") return;
  biliProbe.probing = true;
  const url = `${settings.biliUrl}/__bili/health`;
  fetch(url, { signal: AbortSignal.timeout(700), headers: { accept: "application/json" } })
    .then(async (response) => {
      let parsed = null;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      biliProbe.reachable = Boolean(response.ok);
      biliProbe.health = response.ok && parsed && typeof parsed === "object" ? parsed : null;
      biliProbe.error = response.ok ? null : `HTTP ${response.status}`;
    })
    .catch((error) => {
      biliProbe.reachable = false;
      biliProbe.health = null;
      biliProbe.error = String((error && error.message) || error).slice(0, 160);
    })
    .finally(() => {
      biliProbe.probing = false;
      biliProbe.probedAt = Date.now();
    });
}

function queryBiliStatus(settings) {
  probeBiliAsync(settings);
  const candidates = ["D:/tools/billion-context", "D:/tools/bili.cmd"];
  const installPaths = candidates.filter((item) => existsSync(item));
  const health = biliProbe.health && typeof biliProbe.health === "object" ? biliProbe.health : null;
  const version = health && typeof health.version === "string" ? health.version : null;
  return {
    detected: installPaths.length > 0,
    reachable: Boolean(biliProbe.reachable),
    probing: Boolean(biliProbe.probing),
    url: settings.biliUrl,
    version,
    installPaths,
    checkedAt: biliProbe.probedAt ? new Date(biliProbe.probedAt).toISOString() : null,
    guidance:
      "Состояние прокси-моста только для справки для пользовательских моделей. Встроенные модели обрабатывают вывод Bash через локальный PostToolUse и могут использовать CCR независимо.",
  };
}

function parseJsonList(raw) {
  try {
    const value = JSON.parse(typeof raw === "string" ? raw || "[]" : "[]");
    return Array.isArray(value) ? value.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

function expandContextBlock(db, blockId, nowSec) {
  if (!db || typeof blockId !== "string" || !/^f[A-Za-z0-9_-]{4,48}$/.test(blockId)) {
    return { blockId, missing: true };
  }
  const row = db.prepare("SELECT * FROM fold_blocks WHERE block_id = ?").get(blockId);
  if (!row) return { blockId, missing: true };
  const directMemoryIds = parseJsonList(row.direct_memory_ids);
  const effectiveIds = parseJsonList(row.effective_ids);
  const directBlockIds = parseJsonList(row.direct_block_ids);
  const children = [];
  for (const childId of directBlockIds) {
    const child = db.prepare("SELECT block_id, tier, topic, summary, created_at FROM fold_blocks WHERE block_id = ?").get(childId);
    if (!child) continue;
    children.push({
      blockId: String(child.block_id),
      tier: Number(child.tier) || 1,
      topic: String(child.topic || ""),
      summary: normalizeFeatureSnippet(String(child.summary || ""), 400),
      createdAt: Number(child.created_at) * 1000,
    });
  }
  const sources = [];
  const missing = new Set(directMemoryIds);
  const invalidSources = [];
  const metadata = foldMetadata(row);
  const sourceRows = db.prepare(`SELECT s.memory_id, s.role, e.id, e.kind, e.title, e.content, e.tool_name, e.command,
    e.created_at, e.size_bytes FROM fold_sources s LEFT JOIN entries e ON e.id = s.memory_id AND e.expires_at > ?
    WHERE s.block_id = ? ORDER BY s.memory_id`).all(nowSec, blockId);
  let entries = sourceRows;
  if (sourceRows.some(entry => entry.role === "segment") || (metadata && Object.hasOwn(metadata, "segmentCount"))) {
    // Segment IDs need not sort in the order they were written. Authenticate
    // the complete text before exposing even a clipped preview in the app.
    const count = metadata?.segmentCount;
    const byId = new Map(sourceRows.filter(entry => entry.id).map(entry => [entry.id, entry]));
    const ordered = directMemoryIds.map(id => byId.get(id));
    entries = [];
    missing.clear();
    if (!Number.isInteger(count) || count < 2 || count > 16 || directMemoryIds.length !== count ||
        new Set(directMemoryIds).size !== count || effectiveIds.length !== count ||
        directMemoryIds.some((id, index) => id !== effectiveIds[index])) {
      invalidSources.push(...(directMemoryIds.length ? directMemoryIds : [blockId]));
    } else if (ordered.some(entry => !entry)) {
      for (const id of directMemoryIds) if (!byId.has(id)) missing.add(id);
    } else {
      const content = ordered.map(entry => entry.content).join("");
      if (byId.size !== count || ordered.some(entry => typeof entry.content !== "string") ||
          clipFeatureText(content, 0).chars !== Number(row.chars_before) ||
          createHash("sha256").update(content).digest("hex") !== metadata.hash) {
        invalidSources.push(...directMemoryIds);
      } else {
        entries = [{ ...ordered[0], content, size_bytes: Buffer.byteLength(content) }];
      }
    }
  }
  for (const entry of entries) {
    if (!entry.id) {
      missing.add(entry.memory_id);
      continue;
    }
    missing.delete(entry.id);
    const content = entry.content;
    const verifyHash = metadata?.engine === "acp-kernel" ||
      (metadata?.origin === "post_tool" && Object.hasOwn(metadata, "hash"));
    if (typeof content !== "string" || (verifyHash && !metadata.segmentCount &&
        createHash("sha256").update(content).digest("hex") !== metadata.hash)) {
      invalidSources.push(entry.id);
      continue;
    }
    const clipped = clipFeatureText(content, MEMORY_EXPAND_LIMIT);
    sources.push({
      id: String(entry.id),
      kind: String(entry.kind || ""),
      title: String(entry.title || ""),
      content: clipped.text,
      truncated: clipped.truncated,
      chars: clipped.chars,
      sizeBytes: Number(entry.size_bytes) || 0,
      toolName: String(entry.tool_name || ""),
      command: String(entry.command || ""),
      createdAt: Number(entry.created_at) * 1000,
    });
  }
  const summary = String(row.summary || "");
  return {
    blockId: String(row.block_id),
    tier: Number(row.tier) || 1,
    topic: String(row.topic || ""),
    summary,
    summaryChars: Array.from(summary).length,
    directMemoryIds,
    directBlockIds,
    effectiveIds,
    sessionId: String(row.session_id || ""),
    toolName: String(row.tool_name || ""),
    command: String(row.command || ""),
    charsBefore: Number(row.chars_before) || 0,
    charsAfter: Number(row.chars_after) || 0,
    createdAt: Number(row.created_at) * 1000,
    active: Boolean(row.active),
    children,
    sources,
    missingSources: [...missing],
    invalidSources,
  };
}

async function queryContextPanel(opts, now) {
  const dataDir = resolveDataDir();
  const dbPath = path.join(dataDir, "memory.db");
  const stateDir = path.join(dataDir, "hook-state", "context");
  const settings = resolveContextSettings(opts.config);
  const ccr = await checkLocalCcr(settings);
  settings.ccrGate = ccr.status === "ok" ? ccrGate(settings) : ccr.summary;
  const bounds = computeWindowBounds(opts.window, now);
  const result = {
    window: opts.window,
    dbExists: existsSync(dbPath),
    stateDirExists: existsSync(stateDir),
    settings,
    summary: {
      budgetTokens: settings.budgetTokens,
      sessions: 0,
      blocks: 0,
      activeBlocks: 0,
      charsBefore: 0,
      charsAfter: 0,
      savedChars: 0,
      savedTokens: 0,
      byTier: [],
    },
    active: null,
    sessions: [],
    blocks: [],
    totalBlocks: 0,
    offset: opts.offset,
    limit: opts.limit,
    nudges: [],
    expanded: null,
    bili: queryBiliStatus(settings),
  };

  let stateEntries = [];
  if (existsSync(stateDir)) {
    try {
      for (const name of readdirSync(stateDir)) {
        if (!name.endsWith(".json")) continue;
        const full = path.join(stateDir, name);
        try {
          const parsed = JSON.parse(readFileSync(full, "utf8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
          const mtimeMs = statSync(full).mtimeMs;
          const updatedAtMs = Date.parse(typeof parsed.updatedAt === "string" ? parsed.updatedAt : "") || mtimeMs;
          if (bounds.minMs !== null && updatedAtMs < bounds.minMs) continue;
          if (bounds.maxMs !== null && updatedAtMs >= bounds.maxMs) continue;
          stateEntries.push({ st: parsed, mtimeMs, updatedAtMs });
        } catch {
          // Ignore malformed state files.
        }
      }
    } catch {
      stateEntries = [];
    }
  }
  stateEntries.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  result.sessions = stateEntries.slice(0, 10).map((entry) => {
    const st = entry.st;
    const nc = st.nativeContext;
    const nativeContext = ['requested', 'lower', 'notLower'].includes(nc?.phase) ? {
      phase: nc.phase,
      requests: Number.isSafeInteger(nc.requests) ? nc.requests : 0,
      backgroundAtRequest: Number.isSafeInteger(nc.backgroundAtRequest) && nc.backgroundAtRequest >= 0
        ? nc.backgroundAtRequest : null,
      beforeTokens: Number.isSafeInteger(nc.beforeTokens) ? nc.beforeTokens : null,
      afterTokens: Number.isSafeInteger(nc.afterTokens) ? nc.afterTokens : null,
      beforeRatio: Number.isFinite(nc.beforeRatio) ? nc.beforeRatio : null,
      afterRatio: Number.isFinite(nc.afterRatio) ? nc.afterRatio : null,
    } : null;
    const tokens = Number(st.contextTokens) || 0;
    const ratio = Number.isFinite(st.usageRatio) && st.usageRatio >= 0 && st.usageRatio <= 1 ? st.usageRatio : null;
    const adaptive = settings.enabled && settings.adaptiveFold;
    const budget = adaptive ? Math.min(200000, settings.budgetTokens) : settings.budgetTokens;
    const windowLoad = adaptive ? ratio ?? 0 : 0;
    let health = "normal";
    if (tokens / budget >= settings.emergencyRatio || windowLoad >= 0.75) health = "emergency";
    else if (tokens / budget >= settings.pressureRatio || windowLoad >= 0.60) health = "pressure";
    else if (adaptive && (tokens / budget >= settings.lowerBoundRatio || windowLoad >= 0.40)) health = "warm";
    else if ((Number(st.nudgeCount) || 0) > 0) health = "nudge";
    const nudges = Array.isArray(st.nudges)
      ? st.nudges.slice(-10).map((item) => ({
          at: typeof item?.at === "string" ? item.at : null,
          level: typeof item?.level === "string" ? item.level : "nudge",
          tokens: Number(item?.tokens) || 0,
          growth: Number(item?.growth) || 0,
          benefit: Number(item?.benefit) || 0,
          candidateIds: Array.isArray(item?.candidateIds) ? item.candidateIds.filter((id) => typeof id === "string").slice(0, 5) : [],
          budgetTokens: Number(item?.budgetTokens) || settings.budgetTokens,
        }))
      : [];
    return {
      sessionId: String(st.sessionId || ""),
      nativeContext,
      nativeWork: st.nativeWork ? {
        agents: Array.isArray(st.nativeWork.agents) ? st.nativeWork.agents.length : 0,
        tasks: Array.isArray(st.nativeWork.tasks) ? st.nativeWork.tasks.length : 0,
        uncertain: st.nativeWork.uncertain === true,
      } : null,
      handoffAvailable: Boolean(settings.enabled && settings.sessionFoldEnabled && settings.memoryEnabled
        && st.handoffProject && typeof st.handoffPath === "string" && path.isAbsolute(st.handoffPath)
        && path.basename(st.handoffPath) === st.sessionId + ".jsonl" && isReadableFile(st.handoffPath)),
      effectiveBudgetTokens: budget,
      handoff: st.handoff && typeof st.handoff === "object" ? {
        messages: Number(st.handoff.messages) || 0,
        chars: Number(st.handoff.chars) || 0,
        cardChars: Number(st.handoff.cardChars) || 0,
        clipped: st.handoff.clipped === true,
      } : null,
      contextTokens: tokens,
      contextWindow: Number(st.contextWindow) || null,
      usageRatio: ratio,
      tokensSource: String(st.tokensSource || ""),
      budgetTokens: settings.budgetTokens,
      health,
      turnCount: Number(st.turnCount) || 0,
      nudgeCount: Number(st.nudgeCount) || 0,
      compactionCount: Number(st.compactionCount) || 0,
      baselineTokens: st.baselineTokens ?? null,
      nudges,
      updatedAt: typeof st.updatedAt === "string" ? st.updatedAt : null,
      updatedAtMs: entry.updatedAtMs,
    };
  });
  result.active = result.sessions[0] || null;
  result.nudges = result.active ? result.active.nudges : [];
  result.summary.sessions = stateEntries.length;
  if (!settings.memoryEnabled) return result;

  const db = openSqliteReadOnlySafe(dbPath);
  if (!db) return result;
  try {
    if (!sqliteHasTable(db, "fold_blocks")) return result;
    const conds = [];
    const params = [];
    if (bounds.minMs !== null) {
      conds.push(createdSince(bounds.minMs, params));
    }
    if (bounds.maxMs !== null) {
      conds.push("created_at < ?");
      params.push(Math.ceil(bounds.maxMs / 1000));
    }
    const whereSql = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const agg = db
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(active), 0) AS active_count,
                COALESCE(SUM(chars_before), 0) AS chars_before, COALESCE(SUM(chars_after), 0) AS chars_after
         FROM fold_blocks ${whereSql}`
      )
      .get(...params);
    const blocksCount = Number(agg?.total) || 0;
    const charsBefore = Number(agg?.chars_before) || 0;
    const charsAfter = Number(agg?.chars_after) || 0;
    const savedChars = Math.max(0, charsBefore - charsAfter);
    result.totalBlocks = blocksCount;
    result.summary = {
      ...result.summary,
      blocks: blocksCount,
      activeBlocks: Number(agg?.active_count) || 0,
      charsBefore,
      charsAfter,
      savedChars,
      savedTokens: opts.folds.reduce((sum, block) => sum + block.savedTokens, 0),
    };
    result.summary.byTier = db
      .prepare(`SELECT tier, COUNT(*) AS count FROM fold_blocks ${whereSql} GROUP BY tier ORDER BY tier`)
      .all(...params)
      .map((row) => ({ tier: Number(row.tier) || 1, count: Number(row.count) || 0 }));
    const rows = db
      .prepare(
        `SELECT b.*, (SELECT COUNT(*) FROM fold_sources s WHERE s.block_id = b.block_id) AS source_count
         FROM fold_blocks b ${whereSql ? whereSql.replace(/created_at/g, "b.created_at") : ""}
         ORDER BY b.created_at DESC, b.block_id DESC LIMIT ? OFFSET ?`
      )
      .all(...params, opts.limit, opts.offset);
    result.blocks = rows.map((row) => {
      const estimate = foldEstimates(row, opts);
      const summary = typeof row.summary === "string" ? row.summary : "";
      const before = Number(row.chars_before) || 0;
      const after = Number(row.chars_after) || 0;
      const saved = Math.max(0, before - after);
      return {
        blockId: String(row.block_id),
        tier: Number(row.tier) || 1,
        topic: String(row.topic || ""),
        title: String(row.topic || row.command || row.block_id),
        sessionId: String(row.session_id || ""),
        toolName: String(row.tool_name || ""),
        command: String(row.command || ""),
        ccr: estimate.ccr,
        summary: normalizeFeatureSnippet(summary, 240),
        summaryChars: Array.from(summary).length,
        sourceCount: Number(row.source_count) || 0,
        directMemoryIds: parseJsonList(row.direct_memory_ids),
        directBlockIds: parseJsonList(row.direct_block_ids),
        charsBefore: before,
        charsAfter: after,
        savedChars: saved,
        savedTokens: estimate.savedTokens,
        createdAt: Number(row.created_at) * 1000,
        active: Boolean(row.active),
      };
    });
    if (opts.blockId) {
      result.expanded = expandContextBlock(db, opts.blockId, Math.floor(now.getTime() / 1000));
    }
  } catch {
    // Keep graceful partial result.
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
  }
  return result;
}

function foldMetadata(row) {
  try {
    return JSON.parse(row.metadata || "{}");
  } catch {
    // Older blocks may have only character counts.
    return null;
  }
}

function foldEstimates(row, opts) {
  const before = Math.max(0, Number(row.chars_before) || 0);
  const after = Math.max(0, Number(row.chars_after) || 0);
  const meta = foldMetadata(row);
  const call = typeof meta?.toolUseId === "string" ? meta.toolUseId.trim() : "";
  const ccr = meta?.engine === "acp-kernel" && Number.isSafeInteger(meta.tokens) && meta.tokens > 0;
  // Both sides of a fold must use the same scale. Don't re-tokenize old
  // summaries using today's vocabulary against an old kernel estimate.
  const measured = (meta?.counter === "o200k-v1" || meta?.counter === "legacy-v1") &&
    Number.isSafeInteger(meta.tokens) && meta.tokens > 0 && meta.tokens <= before * 4 &&
    Number.isSafeInteger(meta.summaryTokens) && meta.summaryTokens > 0 && meta.summaryTokens <= after * 4;
  const legacy = ccr && !meta.counter;
  const summaryTokens = measured ? meta.summaryTokens : legacy ? legacyCount(row.summary || "") : Math.round(after / 4);
  const savedTokens = measured || legacy ? meta.tokens - summaryTokens : Math.round((before - after) / 4);
  return { call, session: String(row.session_id ?? "").trim(), before, after, ccr, summaryTokens, savedTokens };
}

function accountingFolds(opts, bounds) {
  if (opts.config.memory?.enabled === false) return [];
  const db = openSqliteReadOnlySafe(path.join(resolveDataDir(), "memory.db"));
  if (!db) return [];
  try {
    if (!sqliteHasTable(db, "fold_blocks")) return [];
    const clauses = [];
    const params = [];
    if (bounds.minMs !== null) {
      clauses.push(createdSince(bounds.minMs, params));
    }
    if (bounds.maxMs !== null) {
      clauses.push("created_at < ?");
      params.push(Math.ceil(bounds.maxMs / 1000));
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db.prepare(`SELECT session_id, chars_before, chars_after, metadata,
      CASE WHEN instr(metadata, 'acp-kernel') THEN summary END AS summary
      FROM fold_blocks ${where} ORDER BY created_at, rowid`).all(...params);
    // Only a hook result actually replaces text. Model-created memory notes
    // remain browsable, but don't establish a reduction in the host transcript.
    const unique = new Map();
    for (const row of rows) {
      if (foldMetadata(row)?.origin === "model") continue;
      const item = foldEstimates(row, opts);
      const key = item.session && item.call ? JSON.stringify([item.session, item.call]) : Symbol();
      unique.set(key, item);
    }
    return [...unique.values()];
  } finally {
    db.close();
  }
}

// The interval applies to requests, not the time the tool ran. A result from
// yesterday can still occupy today's input. Keep matching local to each request
// for the panel so that clearing a database also invalidates cached matches.
// A native retry may mint a different retrieval handle. Only the last result
// per identified call/operation reached the host. RTK can have many independent
// ordinals, and unkeyed legacy rows must never collapse into a single call.
function accountedRows(cols, whereSql) {
  if (!cols.has("session_id") || !cols.has("tool_use_id")) return `stats WHERE ${whereSql}`;
  return `stats WHERE id IN (SELECT MAX(id) FROM stats WHERE ${whereSql}
    GROUP BY operation, TRIM(session_id), TRIM(tool_use_id), CASE WHEN operation = 'rewrite-command'
      OR COALESCE(TRIM(session_id), '') = '' OR COALESCE(TRIM(tool_use_id), '') = '' THEN id END)`;
}

// Match a bounded, already-archived measurement with the exact native output.
// The stats database stays read-only. Missing/deleted history uses its original pair.
function nativeMeasurements(opts) {
  if (opts.nativeCosts) return opts.nativeCosts;
  const costs = opts.nativeCosts = new Map();
  if (opts.config.memory?.enabled === false) return costs;
  const db = openSqliteReadOnlySafe(path.join(resolveDataDir(), "memory.db"));
  if (!db) return costs;
  try {
    if (!sqliteHasTable(db, "entries")) return costs;
    const nativeParams = [];
    const nativeSince = createdSince(period().sinceMs, nativeParams);
    for (const row of db.prepare(`SELECT session_id, metadata FROM entries WHERE kind='auto'
        AND instr(metadata, 'nativeCost') AND ${nativeSince} AND expires_at > ?`).iterate(...nativeParams, Math.floor(Date.now() / 1000))) {
      const meta = foldMetadata(row);
      const c = meta?.nativeCost;
      if (c?.counter !== "o200k-v1" || !meta.toolUseId || !row.session_id || !c.hash ||
          !Number.isSafeInteger(c.input) || !Number.isSafeInteger(c.output) ||
          c.input <= 0 || c.output <= 0 || c.input > c.bytesIn || c.output > c.bytesOut) continue;
      costs.set(JSON.stringify([row.session_id, meta.toolUseId, c.hash]), c);
    }
  } catch { costs.clear(); } finally { db.close(); }
  return costs;
}

function measuredNativeRow(costs, row) {
  if (!costs.size || !row.after_text || row.operation === "rewrite-command") return false;
  const hash = createHash("sha256").update(row.after_text).digest("hex");
  const cost = costs.get(JSON.stringify([row.session_id, row.tool_use_id, hash]));
  if (!cost || cost.bytesIn !== row.before_chars || cost.bytesOut !== row.after_chars) return false;
  row.before_tokens = cost.input;
  row.after_tokens = cost.output;
  return true;
}

// Match requests and build both ledgers from the same generation of native
// rows. Do not keep a read transaction open across an await or rendering.
function withAccountingStats(read) {
  const file = resolveStatsDbPath();
  if (!existsSync(file)) return read({ cols: null });
  const stats = openStatsReadOnly(file);
  try {
    return withReadSnapshot(stats.db, () => read(stats));
  } finally {
    stats.db.close();
  }
}

function matchToolResults(opts, usage, stats) {
  const bySession = new Map();
  const calls = new Set();
  for (const entry of usage.entries) {
    const events = new Map();
    for (const event of entry.history) {
      if (!event.digest) continue;
      events.set(event.call, event);
      calls.add(event.call);
    }
    if (events.size) bySession.set(entry.sessionId, events);
  }
  if (!calls.size) return;
  const digest = text => createHash("sha256").update(text).digest("hex");
  const sessions = JSON.stringify([...bySession.keys()]);
  const { cols } = stats;
  if (cols?.has("session_id") && cols.has("tool_use_id")) {
    const { whereSql, params } = buildSqlWhereAndParams(cols, { minMs: period().sinceMs, maxMs: null }, "");
    const costs = nativeMeasurements(opts);
    const sql = stats.db.prepare(`SELECT CAST(id AS TEXT) AS native_id, TRIM(tool_use_id) AS ledger_call,
      session_id, tool_use_id, operation, before_tokens, after_tokens, before_chars, after_chars,
      ${cols.has("after_text") ? "after_text" : "NULL AS after_text"} FROM ${accountedRows(cols, whereSql)}
      AND operation IN ('compress-response', 'compress-toon')
      AND session_id IN (SELECT value FROM json_each(?))
      AND tool_use_id IN (SELECT value FROM json_each(?))`);
    for (const row of sql.iterate(...params, sessions, JSON.stringify([...calls]))) {
      // Match the exact host ID; only the ledger index uses SQLite TRIM.
      const event = bySession.get(row.session_id)?.get(row.tool_use_id);
      if (!event) continue;
      if (event.before !== undefined) {
        event.before = null;
        delete event.nativeId;
        delete event.saved;
        continue;
      }
      measuredNativeRow(costs, row);
      (opts.nativeCalls ??= new Set()).add(row.ledger_call);
      event.nativeId = row.native_id;
      event.before = row.before_tokens;
      if (row.after_text && digest(row.after_text) === event.digest) {
        event.saved = row.before_tokens - row.after_tokens;
      }
    }
  }
  if (opts.config.memory?.enabled === false) return;
  const db = openSqliteReadOnlySafe(path.join(resolveDataDir(), "memory.db"));
  if (!db) return;
  try {
    if (!sqliteHasTable(db, "fold_blocks")) return;
    const args = [sessions];
    const since = createdSince(period().sinceMs, args);
    const sql = db.prepare(`SELECT block_id, session_id, chars_before, chars_after, metadata, summary
      FROM fold_blocks WHERE session_id IN (SELECT value FROM json_each(?)) AND ${since}`);
    for (const row of sql.iterate(...args)) {
      const fold = foldEstimates(row, opts);
      const event = bySession.get(fold.session)?.get(fold.call);
      if (!event || !row.summary || digest(row.summary) !== event.digest) continue;
      event.foldId = row.block_id;
      event.saved = event.before != null ? event.before - fold.summaryTokens : fold.savedTokens;
    }
  } finally { db.close(); }
}

// A successful retrieval may reference a block from a different day. Read only
// the IDs that were returned, including older blocks outside this chart window.
function retrievedFolds(opts, usage) {
  if (opts.config.memory?.enabled === false) return [];
  const ids = new Set(usage.entries.flatMap(entry => entry.retrievals.flatMap(read => read.blockIds)));
  if (!ids.size) return [];
  const db = openSqliteReadOnlySafe(path.join(resolveDataDir(), "memory.db"));
  if (!db) return [];
  try {
    if (!sqliteHasTable(db, "fold_blocks")) return [];
    const args = [];
    const since = createdSince(period().sinceMs, args);
    const lookup = db.prepare(`SELECT block_id AS blockId, session_id AS session, created_at AS createdAt
      FROM fold_blocks WHERE block_id = ? AND ${since}`);
    return [...ids].map(id => lookup.get(id, ...args)).filter(Boolean);
  } finally {
    db.close();
  }
}

function accountingStats(opts, bounds, folds, breakdown, { db, cols }) {
  const matches = new Map();
  if (cols) {
    const base = buildSqlWhereAndParams(cols, bounds, "");
    const ops = [...COMPRESSION_OPERATIONS, "rewrite-command"];
    const perSession = opts.bySession && cols.has("session_id");
    const key = perSession ? "TRIM(COALESCE(session_id, ''))" : "''";
    const source = accountedRows(cols, base.whereSql);
    const rows = db.prepare(`SELECT operation, ${key} AS session_key, COUNT(*) AS calls, SUM(before_tokens) AS before_tokens,
      SUM(after_tokens) AS after_tokens FROM ${source}
      AND operation IN (${ops.map(() => "?").join(", ")}) GROUP BY operation${perSession ? ", 2" : ""}`).all(...base.params, ...ops);
    for (const row of rows) {
      const group = row.operation === "rewrite-command" ? breakdown.rewrite : breakdown.compression;
      group.calls += row.calls;
      group.beforeTokens += row.before_tokens;
      group.afterTokens += row.after_tokens;
      group.savedTokens = group.beforeTokens - group.afterTokens;
      if (opts.bySession) addSessionVolume(opts.bySession, row.session_key, row.before_tokens - row.after_tokens, row.after_tokens);
    }
    // Adjust the aggregate only for calls that have a complete paired measurement.
    if (!cols.has("tool_use_id")) return matches;
    const costs = nativeMeasurements(opts);
    const calls = new Set(folds.map(fold => fold.call).filter(Boolean));
    // A retry in this window may reuse an archive outside it.
    for (const call of opts.nativeCalls ?? []) calls.add(call);
    for (const key of costs.keys()) calls.add(JSON.parse(key)[1]);
    if (!calls.size) return matches;
    const session = cols.has("session_id") ? "TRIM(COALESCE(session_id, ''))" : "''";
    const compressed = db.prepare(`SELECT TRIM(tool_use_id) AS call, ${session} AS session_key, CAST(id AS TEXT) AS native_id,
      ${cols.has("session_id") ? "session_id" : "NULL AS session_id"}, tool_use_id, operation,
      before_chars, after_chars, before_tokens, after_tokens,
      ${cols.has("after_text") && costs.size ? "after_text" : "NULL AS after_text"} FROM ${source}
      AND operation IN (${COMPRESSION_OPERATIONS.map(() => "?").join(", ")})
      AND TRIM(tool_use_id) IN (SELECT value FROM json_each(?))`);
    for (const row of compressed.iterate(...base.params, ...COMPRESSION_OPERATIONS, JSON.stringify([...calls]))) {
      const before = row.before_tokens, after = row.after_tokens;
      if (measuredNativeRow(costs, row)) {
        const group = breakdown.compression;
        group.beforeTokens += row.before_tokens - before;
        group.afterTokens += row.after_tokens - after;
        group.savedTokens = group.beforeTokens - group.afterTokens;
        group.measuredCalls = (group.measuredCalls || 0) + 1;
        if (opts.bySession) addSessionVolume(opts.bySession, row.session_key,
          row.before_tokens - before - row.after_tokens + after, row.after_tokens - after);
      }
      if (perSession && opts.nativeCalls?.has(row.call)) {
        opts.bySession.get(row.session_key).nativeRows.set(row.native_id, row.before_tokens - row.after_tokens);
      }
      if (!matches.has(row.call)) matches.set(row.call, new Map());
      const sessions = matches.get(row.call);
      const match = sessions.get(row.session_key) ?? { session_key: row.session_key, after_tokens: 0 };
      match.after_tokens += row.after_tokens;
      sessions.set(row.session_key, match);
    }
  }
  return matches;
}

function addSessionVolume(sessions, key, saved, after) {
  // Each index belongs to this reporting window, not the entire transcript.
  const item = sessions.get(key) || { saved: 0, after: 0, standalone: new Map(), pairedFolds: new Set(), nativeRows: new Map() };
  item.saved += saved;
  item.after += after;
  sessions.set(key, item);
  return item;
}

function queryTokenAccounting(opts, now, stats) {
  const breakdown = {
    compression: { calls: 0, beforeTokens: 0, afterTokens: 0, savedTokens: 0 },
    rewrite: { calls: 0, beforeTokens: 0, afterTokens: 0, savedTokens: 0 },
    fold: { blocks: 0, charsBefore: 0, charsAfter: 0, savedChars: 0, savedTokens: 0, matchedCalls: 0, standaloneBlocks: 0 },
  };
  const { compression, rewrite, fold } = breakdown;
  const bounds = computeWindowBounds(opts.window, now);
  const folds = opts.folds;
  const matches = accountingStats(opts, bounds, folds, breakdown, stats);
  const replacements = new Map();
  const callCounts = new Map();
  for (const { call } of folds) callCounts.set(call, (callCounts.get(call) || 0) + 1);
  let external = compression.afterTokens + rewrite.afterTokens;
  for (const block of folds) {
    const sessions = matches.get(block.call);
    let row = sessions?.get(block.session);
    // Legacy rows may lack a session. Never collapse several distinct sessions into one.
    if (!row && sessions?.size === 1 && callCounts.get(block.call) === 1) {
      row = block.session ? sessions.get("") : sessions.values().next().value;
    }
    if (row) {
      replacements.set(row, (replacements.get(row) ?? 0) + block.summaryTokens);
      // Several operations can share one result. Record its identity once
      // where the replacement is booked; never infer it from delivery time.
      if (opts.bySession && block.call && block.session && block.session === row.session_key) {
        opts.bySession.get(row.session_key).pairedFolds.add(block.call);
      }
    } else {
      fold.standaloneBlocks++;
      fold.savedTokens += block.savedTokens;
      external += block.summaryTokens;
      if (opts.bySession) {
        const item = addSessionVolume(opts.bySession, block.session, block.savedTokens, block.summaryTokens);
        // accountingFolds already selected one block per session and call.
        // Keep signed standalone deltas separate from native-scale estimates.
        if (block.session && block.call) item.standalone.set(block.call, block.savedTokens);
      }
    }
    fold.blocks++;
    fold.charsBefore += block.before;
    fold.charsAfter += block.after;
  }
  // The native output is the input to the second stage. Keep its original count even
  // if the native tokenizer and CCR estimate a different size for that intermediate text.
  for (const [row, summary] of replacements) {
    fold.savedTokens += row.after_tokens - summary;
    external += summary - row.after_tokens;
    if (opts.bySession) addSessionVolume(opts.bySession, row.session_key, row.after_tokens - summary, summary - row.after_tokens);
  }
  fold.matchedCalls = replacements.size;
  fold.savedChars = Math.max(0, fold.charsBefore - fold.charsAfter);
  const savedTokens = compression.savedTokens + rewrite.savedTokens + fold.savedTokens;
  const externalTokens = Math.max(0, Math.round(external));
  const originalTokens = savedTokens + externalTokens;
  return { window: opts.window, savedTokens, externalTokens, originalTokens,
    savedRatioPct: originalTokens ? savedTokens / originalTokens * 100 : 0, breakdown };
}

function queryPanelCounts(opts, now, accounting) {
  const { minMs, maxMs } = computeWindowBounds(opts.window, now);
  const dir = resolveDataDir();
  function count(file, table, where, ...params) {
    const db = openSqliteReadOnlySafe(path.join(dir, file));
    if (!db) return 0;
    try {
      if (!sqliteHasTable(db, table)) return 0;
      return db.prepare(`SELECT COUNT(*) AS total FROM ${table} ${where}`).get(...params).total;
    } finally {
      db.close();
    }
  }
  const memoryEnabled = opts.config.memory?.enabled !== false;
  return {
    compression: accounting.breakdown.compression.calls,
    rewrite: count("rtk-outcomes.db", "calls", "WHERE agent IN (?, ?) AND created >= ? AND created < ?",
      ...QODER_AGENT_IDS, minMs === null ? Number.MIN_SAFE_INTEGER : Math.ceil(minMs / 1000),
      maxMs === null ? Number.MAX_SAFE_INTEGER : Math.ceil(maxMs / 1000)),
    redaction: count("redact.db", "redactions", ""),
    memory: memoryEnabled ? count("memory.db", "entries", "WHERE expires_at > ?", Math.floor(now.getTime() / 1000)) : 0,
    context: accounting.breakdown.fold.blocks,
  };
}

function queryPanelDetail(opts, now) {
  const db = opts.config.memory?.enabled === false ? null : openSqliteReadOnlySafe(path.join(resolveDataDir(), "memory.db"));
  try {
    const nowSec = Math.floor(now.getTime() / 1000);
    return opts.section === "memory" ? expandMemory(db, opts.memoryId, nowSec) : expandContextBlock(db, opts.blockId, nowSec);
  } finally {
    db?.close();
  }
}


async function queryFeaturePanels(rawArgs = {}) {
  const section = rawArgs.section ?? "all";
  const windowKey = rawArgs.window ?? "all";
  const opts = {
    section,
    config: readFeatureConfig(),
    window: windowKey,
    query: typeof rawArgs.query === "string" ? rawArgs.query.trim() : "",
    kind: rawArgs.kind ?? null,
    limit: rawArgs.limit ?? 20,
    offset: rawArgs.offset ?? 0,
    memoryId: typeof rawArgs.memoryId === "string" && rawArgs.memoryId.trim() ? rawArgs.memoryId.trim() : null,
    blockId: typeof rawArgs.blockId === "string" && rawArgs.blockId.trim() ? rawArgs.blockId.trim() : null,
  };
  const now = new Date();
  const result = { generatedAt: now.toISOString(), section, window: windowKey, dataDir: resolveDataDir() };
  try {
    if (rawArgs.detailOnly) {
      result[section] = { expanded: queryPanelDetail(opts, now) };
      return result;
    }
    if (section !== "memory" && section !== "redaction" || rawArgs.includeUsage || rawArgs.includeCredits) result.installation = period();
    const accounting = section === "summary" || rawArgs.includeAccounting !== false || rawArgs.includeCredits || rawArgs.includeUsage;
    if (rawArgs.includeCredits || rawArgs.includeUsage) opts.bySession = new Map();
    const context = section === "all" || section === "context" || opts.blockId;
    if (context || accounting || rawArgs.includeLifetime || rawArgs.includeUsage) {
      opts.countTokens = countTokens;
      result.textCounter = counterName();
    }
    const bounds = computeWindowBounds(windowKey, now);
    let usage = rawArgs.includeCredits || rawArgs.includeUsage
      ? await collectCreditUsage(result.dataDir, opts.countTokens, result.installation.sinceMs) : null;
    if (context || accounting) opts.folds = accountingFolds(opts, bounds);
    const separateLifetime = rawArgs.includeLifetime && (windowKey !== "all" || !accounting);
    const lifetime = separateLifetime ? { ...opts, window: "all", bySession: usage ? new Map() : undefined,
      folds: accountingFolds(opts, computeWindowBounds("all", now)) } : opts;
    if (accounting || rawArgs.includeLifetime) {
      withAccountingStats(stats => {
        if (usage) matchToolResults(opts, usage, stats);
        if (accounting) result.accounting = queryTokenAccounting(opts, now, stats);
        if (separateLifetime) {
          lifetime.nativeCalls = opts.nativeCalls;
          lifetime.nativeCosts = opts.nativeCosts;
          result.lifetime = queryTokenAccounting(lifetime, now, stats);
        } else if (rawArgs.includeLifetime) result.lifetime = result.accounting;
      });
    }
    if (usage) usage = prepareUsage(usage);
    const references = usage ? retrievedFolds(opts, usage) : [];
    function projection(key, interval, volumes) {
      const ledger = comprehensiveUsage(usage, volumes, interval, references, key);
      const credits = rawArgs.includeCredits
        ? creditView(estimateCredits(usage, volumes, interval, key, references), ledger) : null;
      const { creditSessions, creditTrend, ...economics } = ledger;
      return { economics, credits, creditSessions };
    }
    let current;
    if (usage) {
      current = projection(windowKey, bounds, opts.bySession);
      result.economics = current.economics;
      if (current.credits) result.credits = current.credits;
    }
    if (rawArgs.includeUsage) {
      const totals = result.credits ?? summarizeUsage(usage, bounds, references);
      const rates = new Map(current.creditSessions.map(x => [x.sessionId, x]));
      const sessions = totals.usageTotals.sessions.map(row => {
        const bill = rates.get(row.sessionId);
        return { ...row, rate: bill.tokenRate, savedTokens: bill.savedTokens, last: bill.last };
      });
      result.usage = { ...totals.usageTotals, sessions, rate: result.economics.tokenRate,
        comparison: totals.comparison, unavailable: usage.unavailable,
        foldRetrievedTokens: totals.foldRetrievedTokens, handoffRetrievedTokens: totals.handoffRetrievedTokens };
    }
    if (rawArgs.includeLifetime && usage) {
      const all = separateLifetime ? projection("all", computeWindowBounds("all", now), lifetime.bySession) : result;
      result.lifetimeEconomics = all.economics;
      if (all.credits) {
        const { sessions, trend, ...lifetimeCredits } = all.credits;
        result.lifetimeCredits = lifetimeCredits;
      }
    }
    if (section === "summary") result.counts = queryPanelCounts(opts, now, result.accounting);
    if (section === "all" || section === "compression") result.compression = queryCompressionPanel(opts, now);
    if (section === "all" || section === "rewrite") result.rewrite = queryRewritePanel(opts, now);
    if (section === "all" || section === "redaction") result.redaction = queryRedactionPanel(opts);
    if (section === "all" || section === "memory" || opts.memoryId) result.memory = queryMemoryPanel(opts, now);
    if (context) result.context = await queryContextPanel(opts, now);
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  }
  return result;
}

function validateFeaturePanelsArgs(args) {
  if (!hasOnlyKeys(args, Object.keys(featurePanelsSchema.properties))) {
    return "Unknown argument in get_tokenless_feature_panels.";
  }
  if (args.section !== undefined && !FEATURE_SECTIONS.includes(args.section)) {
    return "Invalid section argument; expected all, summary, compression, rewrite, redaction, memory or context.";
  }
  for (const key of ["includeAccounting", "includeLifetime", "includeCredits", "includeUsage", "detailOnly"]) {
    if (args[key] !== undefined && typeof args[key] !== "boolean") return `Invalid ${key} argument.`;
  }
  if (args.detailOnly && !(args.section === "memory" && args.memoryId?.trim?.() || args.section === "context" && args.blockId?.trim?.())) {
    return "detailOnly requires a memory or context section and a matching ID.";
  }
  if (args.window !== undefined && !["today", "7d", "all"].includes(args.window)) {
    return "Invalid window argument; expected today, 7d, or all.";
  }
  if (args.query !== undefined && (typeof args.query !== "string" || args.query.length > 128)) {
    return "Invalid query argument.";
  }
  if (args.kind !== undefined && !["auto", "manual"].includes(args.kind)) {
    return "Invalid kind argument; expected auto or manual.";
  }
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) {
    return "Invalid limit argument; expected integer 1..100.";
  }
  if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0 || args.offset > 100_000)) {
    return "Invalid offset argument; expected integer 0..100000.";
  }
  if (args.memoryId !== undefined && (typeof args.memoryId !== "string" || args.memoryId.length > 128)) {
    return "Invalid memoryId argument.";
  }
  if (args.blockId !== undefined && (typeof args.blockId !== "string" || args.blockId.length > 128)) {
    return "Invalid blockId argument.";
  }
  return null;
}

function featurePanelsTextSummary(payload) {
  if (payload.error) return payload.error;
  if (payload.counts) return `Tokenless: ${payload.accounting.savedTokens} saved tokens.`;
  if (payload.memory && !payload.memory.summary || payload.context && !payload.context.summary) return "Tokenless detail.";
  const parts = [];
  if (payload.compression) {
    parts.push(`compression=${payload.compression.summary.calls} calls`);
  }
  if (payload.rewrite) {
    parts.push(`rewrite=${payload.rewrite.summary.totalCalls} calls`);
  }
  if (payload.redaction) {
    parts.push(`redaction=${payload.redaction.summary.mappingCount} mappings`);
  }
  if (payload.memory) {
    parts.push(`memory=${payload.memory.summary.total} entries${payload.memory.expanded ? " (expanded)" : ""}`);
  }
  if (payload.context) {
    parts.push(`context=${payload.context.summary.blocks} blocks${payload.context.expanded ? " (expanded)" : ""}`);
  }
  return `Tokenless feature panels: ${parts.join(", ") || "no sections"}.`;
}

function tableExists(db, name) {
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return Boolean(row && Number(row.c) > 0);
}

function tableColumns(db, name) {
  return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map(row => String(row.name)));
}

function formatDiagDateTime(date) {
  return `${formatYmd(date)} ${formatSyncedAt(date)}`;
}

function resolvePluginRoot() {
  const raw = process.env.QODER_PLUGIN_ROOT;
  if (typeof raw === "string" && raw.trim()) {
    try {
      return { path: validateSafeAbsolutePath(raw.trim(), "QODER_PLUGIN_ROOT"), error: null };
    } catch (error) {
      return {
        path: null,
        error: error instanceof Error ? error.message : "Недопустимый путь QODER_PLUGIN_ROOT",
      };
    }
  }
  return { path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), error: null };
}


function parseEnvBool(raw) {
  const value = raw?.trim().toLowerCase();
  return value ? ["1", "true", "yes"].includes(value) : null;
}

function inspectRuntimeConfig() {
  let configPath = null;
  let configExists = false;
  let parseError = null;
  let fileCompression = true;
  let fileStats = true;

  try {
    configPath = path.join(resolveDataDir(), "config.json");
    if (existsSync(configPath)) {
      configExists = true;
      try {
        const parsed = JSON.parse(readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          parseError = "config.json не является JSON-объектом";
        } else {
          if (typeof parsed.compression_enabled === "boolean") {
            fileCompression = parsed.compression_enabled;
          }
          if (typeof parsed.stats_enabled === "boolean") {
            fileStats = parsed.stats_enabled;
          }
        }
      } catch (error) {
        parseError = error instanceof Error ? error.message : String(error);
      }
    }
  } catch (error) {
    parseError = error instanceof Error ? error.message : String(error);
  }

  const compressionEnv = parseEnvBool(process.env.TOKENLESS_COMPRESSION_ENABLED);
  const statsEnv = parseEnvBool(process.env.TOKENLESS_STATS_ENABLED);
  return {
    compressionEnabled: compressionEnv !== null ? compressionEnv : fileCompression,
    statsEnabled: statsEnv !== null ? statsEnv : fileStats,
    compressionSource: compressionEnv !== null ? "env" : configExists ? "file" : "default",
    statsSource: statsEnv !== null ? "env" : configExists ? "file" : "default",
    configPath,
    configExists,
    parseError,
  };
}

const executeFile = promisify(execFile);
let pythonProbe;
let pythonCache;

function probePython3Runtime(force = false) {
  if (pythonProbe) return pythonProbe;
  if (!force && pythonCache?.expires > Date.now() && isReadableFile(pythonCache.runtime.path)) {
    return pythonCache.runtime;
  }
  pythonProbe = locatePython().then(runtime => {
    pythonCache = runtime.path ? { runtime, expires: Date.now() + 60_000 } : null;
    return runtime;
  }).finally(() => { pythonProbe = null; });
  return pythonProbe;
}

function maxFoldChars(settings) {
  return settings.segmentLargeResults ? Math.min(500000, 16 * settings.maxContentChars) : settings.maxContentChars;
}

function ccrGate(settings) {
  if (!settings.compressionEnabled) return "Общее сжатие отключено";
  if (!settings.foldEnabled) return "Свёртка отключена";
  if (!settings.memoryEnabled) return "Кэш отключён";
  if (!settings.archiveCompressedOutput) return "Архив отключён";
  if (!settings.ccrEnabled) return "CCR отключён";
  if (maxFoldChars(settings) < settings.minChars || maxFoldChars(settings) * 4 < settings.ccrMinTokens) {
    return "Лимит архива ниже порога свёртки или CCR";
  }
  return "";
}

async function checkLocalCcr(settings) {
  const check = {
    id: "ccrKernel", label: "Локальный CCR · acp-kernel", status: "ok",
    summary: ccrGate(settings),
    detail: `${settings.foldReadResults ? "Bash, Read, Grep" : "Bash"} · ${settings.minChars} символов · ${settings.ccrMinTokens} токенов · лимит архива ${maxFoldChars(settings)} символов`,
  };
  if (check.summary) {
    if (check.summary.includes("Лимит архива")) check.status = "warn";
    return check;
  }
  try {
    const { project, renderRetrieval } = await import("./ccr.mjs");
    const text = "тестовый вывод\n".repeat(200);
    const ref = "f0000diag";
    const entry = project({ ref, tool: "Bash", call: "self-check", text, minTokens: 500 });
    const restored = renderRetrieval({ blockId: ref, sources: [{ id: "m0000diag", content: text }] });
    if (!entry || !restored.includes(text)) throw new Error("CCR round trip failed");
    if (counterName() === "legacy-v1") {
      check.status = "warn";
      check.summary = "Список слов отсутствует или не прошёл проверку, используется старая оценка";
    } else {
      check.summary = "Самопроверка индекса и извлечения ядра пройдена";
    }
  } catch {
    check.status = "warn";
    check.summary = "Самопроверка ядра не пройдена, используется многоуровневая выдержка";
    check.detail = "Проверьте целостность файлов mcp/ccr.mjs и mcp/vendor/acp-kernel.";
  }
  return check;
}

async function inspectHookHealth(force = false) {
  const pluginRootRes = resolvePluginRoot();
  const checks = [];

  const contextSettings = resolveContextSettings(readFeatureConfig());

  // 1. Bundled tokenless binary
  if (pluginRootRes.error || !pluginRootRes.path) {
    checks.push({
      id: "binary",
      label: "встроенный бинарник tokenless",
      status: "error",
      summary: "Недопустимый путь корня плагина",
      detail: pluginRootRes.error || "Не удалось разобрать корень плагина",
    });
  } else {
    const binaryName = process.platform === "win32" ? "tokenless.exe" : "tokenless";
    const binaryPath = path.join(pluginRootRes.path, "bin", binaryName);
    let binaryOk = false;
    let binaryExists = false;
    let binaryErr = "";
    try {
      binaryExists = existsSync(binaryPath);
      if (binaryExists && statSync(binaryPath).isFile()) {
        accessSync(binaryPath, fsConstants.X_OK);
        binaryOk = true;
      }
    } catch (error) {
      binaryErr = error instanceof Error ? error.message : String(error);
    }
    if (binaryOk) {
      checks.push({
        id: "binary",
        label: "встроенный бинарник tokenless",
        status: "ok",
        summary: "Готов (существует и исполняется)",
        detail: binaryPath,
      });
    } else if (!binaryExists) {
      checks.push({
        id: "binary",
        label: "встроенный бинарник tokenless",
        status: "error",
        summary: "Встроенный бинарник tokenless не найден",
        detail: binaryPath,
      });
    } else {
      checks.push({
        id: "binary",
        label: "встроенный бинарник tokenless",
        status: "error",
        summary: "Встроенный tokenless не имеет прав на выполнение или не является обычным файлом",
        detail: binaryErr ? `${binaryPath}: ${binaryErr}` : binaryPath,
      });
    }
  }

  // 2. Python 3 runtime: actually execute candidates in hook lookup order
  const pythonRuntime = await probePython3Runtime(force);
  checks.push(
    pythonRuntime.path
      ? {
          id: "python3",
          label: "Среда выполнения Python 3.10+",
          status: "ok",
          summary: `Обнаружен доступный Python ${pythonRuntime.version} (${pythonRuntime.label})`,
          detail: pythonRuntime.path,
        }
      : {
          id: "python3",
          label: "Среда выполнения Python 3.10+",
          status: "error",
          summary: "Не обнаружена доступная версия Python 3.10 или выше (3.x)",
          detail: `Проверены TOKENLESS_PYTHON / python3 / python / py -3 и локальные каталоги установки:${pythonRuntime.failures.join(";")}`,
        }
  );

  // 3. Hook configuration and scripts
  if (process.platform !== "win32") {
    checks.push({
      id: "hooks",
      label: "Конфигурация хуков и цепочка скриптов",
      status: "warn",
      summary: `Текущая платформа (${process.platform}) не поддерживается`,
      detail: "Этот пакет поставляет бинарники Windows x64; хуки вызывают Python из Node.js.",
    });
  } else if (pluginRootRes.error || !pluginRootRes.path) {
    checks.push({
      id: "hooks",
      label: "Конфигурация хуков и цепочка скриптов",
      status: "error",
      summary: "Недопустим корень плагина, невозможно проверить файлы хуков",
      detail: pluginRootRes.error || "Не удалось разобрать корень плагина",
    });
  } else {
    const requiredRelPaths = [
      path.join("hooks", "hooks.json"),
      path.join("hooks", "run-hook.sh"),
      path.join("hooks", "run-hook.mjs"),
      path.join("mcp", "python-runtime.mjs"),
      path.join("mcp", "credits.mjs"),
      path.join("mcp", "economics.mjs"),
      path.join("mcp", "pricing.mjs"),
      path.join("mcp", "install-period.mjs"),
      path.join("mcp", "tokens.mjs"),
      path.join("mcp", "o200k.bin"),
      path.join("mcp", "ccr.mjs"),
      "hook_adapter.py",
      path.join("hooks", "shared", "rewrite_hook.py"),
      path.join("hooks", "shared", "compress_response_hook.py"),
      path.join("hooks", "shared", "launch_hook.py"),
      path.join("hooks", "shared", "hook_entry.py"),
      path.join("hooks", "shared", "hook_runtime.py"),
      path.join("hooks", "shared", "hook_utils.py"),
      path.join("hooks", "shared", "result_utils.py"),
      path.join("hooks", "shared", "tool_categories.json"),
      path.join("hooks", "shared", "upstream_qoder_adapter.py"),
      path.join("hooks", "shared", "plugin_config.py"),
      path.join("hooks", "shared", "redact.py"),
      path.join("hooks", "shared", "memory_store.py"),
      path.join("hooks", "shared", "memory_cli.py"),
      path.join("hooks", "shared", "fold.py"),
      path.join("hooks", "shared", "token_count.py"),
      path.join("hooks", "shared", "context_budget.py"),
      path.join("hooks", "shared", "session_handoff.py"),
      path.join("hooks", "shared", "context_hook.py"),
    ];
    const missing = [];
    for (const rel of requiredRelPaths) {
      if (!isReadableFile(path.join(pluginRootRes.path, rel))) {
        missing.push(rel);
      }
    }
    const hooksJsonPath = path.join(pluginRootRes.path, "hooks", "hooks.json");
    let hooksJsonError = "";
    let contextHooksOk = false;
    let contextHooksDetail = "";
    if (!missing.includes(path.join("hooks", "hooks.json"))) {
      try {
        const parsed = JSON.parse(readFileSync(hooksJsonPath, "utf8"));
        const hasHook = (event, script) => {
          const groups = parsed?.hooks?.[event];
          return Array.isArray(groups) && groups.some(group =>
            Array.isArray(group?.hooks) && group.hooks.some(hook => {
              if (hook?.type !== "command" || typeof hook.command !== "string") return false;
              if (!Array.isArray(hook.args)) return hook.command.split(/[\s"']+/).includes(script);
              return hook.args.some(arg => typeof arg === "string" && path.basename(arg) === script);
            })
          );
        };
        const toolHooks = { PreToolUse: "rewrite_hook.py", PostToolUse: "compress_response_hook.py" };
        const miswired = Object.entries(toolHooks).filter(([event, script]) => !hasHook(event, script));
        if (miswired.length) {
          hooksJsonError = "В hooks.json отсутствует корректная конфигурация скрипта:" + miswired.map(pair => pair.join(" → ")).join(", ");
        }
        const missingEvents = ["SessionStart", "UserPromptSubmit", "PreCompact"].filter(
          event => !hasHook(event, "context_hook.py")
        );
        if (missingEvents.length === 0) {
          contextHooksOk = true;
        } else {
          contextHooksDetail = `В hooks.json отсутствует ${missingEvents.join(", ")} подключение context_hook.py для `;
        }
      } catch (error) {
        hooksJsonError = `Не удалось разобрать hooks.json: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    if (missing.length > 0 || hooksJsonError) {
      const detailParts = [];
      if (missing.length > 0) detailParts.push(`Отсутствует или недоступен для чтения:${missing.join(", ")}`);
      if (hooksJsonError) detailParts.push(hooksJsonError);
      checks.push({
        id: "hooks",
        label: "Конфигурация хуков и цепочка скриптов",
        status: "error",
        summary: "Конфигурация хуков или файлы скриптов неполны",
        detail: detailParts.join(";"),
      });
    } else {
      checks.push({
        id: "hooks",
        label: "Конфигурация хуков и цепочка скриптов",
        status: "ok",
        summary: "Конфигурации и скрипты PreToolUse / PostToolUse доступны для чтения",
        detail: hooksJsonPath,
      });
      checks.push({
        id: "contextHooks",
        label: "Хук бюджета контекста",
        status: contextHooksOk ? "ok" : "warn",
        summary: contextHooksOk
          ? `Напоминания о бюджете${contextSettings.enabled ? "включено" : "отключено"} (${contextSettings.budgetTokens} токенов) · свёртка${contextSettings.foldEnabled ? "включено" : "отключено"}`
          : "Хук управления контекстом подключён не полностью",
        detail: contextHooksOk ? hooksJsonPath : contextHooksDetail,
      });
    }
  }
  if (force) checks.push(await checkLocalCcr(contextSettings));

  // 4. Runtime config (compression_enabled / stats_enabled)
  const runtimeCfg = inspectRuntimeConfig();
  if (!runtimeCfg.compressionEnabled || !runtimeCfg.statsEnabled) {
    let summary = "Включён dry-run (compression_enabled = false)";
    if (!runtimeCfg.compressionEnabled && !runtimeCfg.statsEnabled) {
      summary = "Включён dry-run и отключена запись статистики";
    } else if (!runtimeCfg.statsEnabled) {
      summary = "Отключена запись статистики (stats_enabled = false)";
    }
    const detailParts = [];
    if (!runtimeCfg.compressionEnabled) {
      detailParts.push(
        `Источник переключателя сжатия:${runtimeCfg.compressionSource === "env" ? "переменная окружения" : "config.json"}`
      );
    }
    if (!runtimeCfg.statsEnabled) {
      detailParts.push(
        `Источник переключателя статистики:${runtimeCfg.statsSource === "env" ? "переменная окружения" : "config.json"}`
      );
    }
    if (runtimeCfg.configPath) detailParts.push(runtimeCfg.configPath);
    checks.push({
      id: "runtimeConfig",
      label: "Переключатели сжатия и статистики",
      status: "warn",
      summary,
      detail: detailParts.join(" · "),
    });
  } else if (runtimeCfg.parseError) {
    checks.push({
      id: "runtimeConfig",
      label: "Переключатели сжатия и статистики",
      status: "warn",
      summary: "Ошибка чтения конфигурации; сейчас считается, что всё включено по умолчанию",
      detail: runtimeCfg.configPath
        ? `${runtimeCfg.configPath}: ${runtimeCfg.parseError}`
        : runtimeCfg.parseError,
    });
  } else {
    checks.push({
      id: "runtimeConfig",
      label: "Переключатели сжатия и статистики",
      status: "ok",
      summary: "Сжатие и статистика включены",
      detail: runtimeCfg.configExists
        ? runtimeCfg.configPath
        : runtimeCfg.configPath
          ? `Не найден ${runtimeCfg.configPath}, используется конфигурация «включено по умолчанию»`
          : "Используется конфигурация «включено по умолчанию»",
    });
  }

  const biliDiag = queryBiliStatus(contextSettings);
  checks.push({
    id: "biliBridge",
    label: "Мост прокси billion-context (опционально · только чтение)",
    status: "ok",
    summary: biliDiag.detected
      ? biliDiag.reachable
        ? "Локальная установка обнаружена, прокси доступен"
        : "Локальная установка обнаружена, прокси сейчас не запущен"
      : "Локальный billion-context не обнаружен (опциональная возможность)",
    detail: biliDiag.guidance,
  });

  const firstError = checks.find(c => c.status === "error") || null;
  const firstWarn = checks.find(c => c.status === "warn") || null;
  const issue = firstError || firstWarn;
  return {
    checks,
    hookHealth: {
      status: firstError ? "error" : firstWarn ? "warn" : "ok",
      issueId: issue ? issue.id : null,
      issueLabel: issue ? issue.label : null,
      summary: issue ? issue.summary : "Самопроверка встроенного CLI и хуков пройдена",
      detail: issue ? issue.detail : "",
      compressionEnabled: runtimeCfg.compressionEnabled,
      statsEnabled: runtimeCfg.statsEnabled,
    },
  };
}

async function collectDiagnostics() {
  const now = new Date();
  const checkedAt = formatDiagDateTime(now);
  const { checks } = await inspectHookHealth(true);

  // 5. Local stats.db readability, latest active compression time, and storage inventory (bounded O(log N) / O(1))
  let lastCompressionAt = null;
  let lastCompressionIso = null;
  let hasActiveRecords = false;
  let hasDryRunRecords = false;
  let statsDbPath = null;
  let statsPathError = "";
  let qoderRecordCount = 0;
  let qoderTextRows = 0;
  let qoderOldestAt = null;
  let qoderNewestAt = null;
  let otherAgentRecordCount = 0;
  try {
    statsDbPath = resolveStatsDbPath();
  } catch (error) {
    statsPathError = error instanceof Error ? error.message : String(error);
  }
  const statsSizes = inspectSqliteFileBytes(statsDbPath);
  let stashDbPath = null;
  try {
    stashDbPath = resolveStashDbPath();
  } catch {
    stashDbPath = null;
  }
  const stashSizes = inspectSqliteFileBytes(stashDbPath);

  if (statsPathError || !statsDbPath) {
    checks.push({
      id: "statsDb",
      label: "Локальная база статистики (stats.db)",
      status: "error",
      summary: "Недопустимый путь stats.db",
      detail: statsPathError || "Не удалось разобрать путь к базе статистики",
    });
  } else if (!existsSync(statsDbPath)) {
    checks.push({
      id: "statsDb",
      label: "Локальная база статистики (stats.db)",
      status: "warn",
      summary: "stats.db ещё не создан; будет создан автоматически после первого срабатывания сжатия",
      detail: statsDbPath,
    });
  } else {
    let db = null;
    try {
      const opened = openStatsReadOnly(statsDbPath);
      db = opened.db;
      const cols = opened.cols;
      if (!cols) {
        checks.push({
          id: "statsDb",
          label: "Локальная база статистики (stats.db)",
          status: "warn",
          summary: "stats.db существует, но таблицы stats ещё нет",
          detail: statsDbPath,
        });
      } else {
        withReadSnapshot(db, () => {
          const tsMsExpr = sqlTsMsExpr(cols);
          const { modeCond, validTsCond } = sqlActiveQoderFilters(cols);
          const latestStmt = db.prepare(`
            SELECT id, timestamp, ${tsMsExpr} AS ts_ms
            FROM stats
            WHERE agent_id = ? ${modeCond} AND before_tokens > after_tokens AND ${validTsCond}
            ORDER BY id DESC
            LIMIT 1
          `);

          let bestRow = null;
          let bestTsMs = -Infinity;
          let bestId = -1;
          for (const agentId of QODER_AGENT_IDS) {
            const row = latestStmt.get(agentId);
            if (!row) continue;
            const tsMs = row.ts_ms != null ? Number(row.ts_ms) : Date.parse(String(row.timestamp || ""));
            const rowId = Number(row.id) || 0;
            const sortableTs = Number.isFinite(tsMs) ? tsMs : -Infinity;
            if (!bestRow || sortableTs > bestTsMs || (sortableTs === bestTsMs && rowId > bestId)) {
              bestRow = row;
              bestTsMs = sortableTs;
              bestId = rowId;
            }
          }

          if (bestRow) {
            hasActiveRecords = true;
            lastCompressionIso = String(bestRow.timestamp);
            lastCompressionAt = Number.isFinite(bestTsMs)
              ? formatDiagDateTime(new Date(bestTsMs))
              : lastCompressionIso;
          }

          if (cols.has("mode")) {
            const dryStmt = db.prepare(`
              SELECT 1 AS hit
              FROM (
                SELECT mode
                FROM stats
                WHERE agent_id = ?
                ORDER BY id DESC
                LIMIT 50
              )
              WHERE LOWER(mode) IN ('dry-run', 'dryrun')
              LIMIT 1
            `);
            for (const agentId of QODER_AGENT_IDS) {
              if (dryStmt.get(agentId)) {
                hasDryRunRecords = true;
                break;
              }
            }
          }

          const textCols = ["before_text", "after_text", "before_output", "after_output"].filter(c =>
            cols.has(c)
          );
          const hasTextSql =
            textCols.length > 0
              ? textCols.map(c => `(${c} IS NOT NULL AND LENGTH(${c}) > 0)`).join(" OR ")
              : "0";
          const spanStmt = db.prepare(`
            SELECT
              COUNT(*) AS cnt,
              MIN(CASE WHEN ${validTsCond} THEN ${tsMsExpr} END) AS min_ts_ms,
              MAX(CASE WHEN ${validTsCond} THEN ${tsMsExpr} END) AS max_ts_ms,
              SUM(CASE WHEN ${hasTextSql} THEN 1 ELSE 0 END) AS text_rows
            FROM stats
            WHERE agent_id = ?
          `);
          let minSpanMs = null;
          let maxSpanMs = null;
          for (const agentId of QODER_AGENT_IDS) {
            const row = spanStmt.get(agentId);
            if (!row) continue;
            qoderRecordCount += Number(row.cnt) || 0;
            qoderTextRows += Number(row.text_rows) || 0;
            if (row.min_ts_ms != null) {
              const m = Number(row.min_ts_ms);
              if (Number.isFinite(m) && (minSpanMs === null || m < minSpanMs)) minSpanMs = m;
            }
            if (row.max_ts_ms != null) {
              const m = Number(row.max_ts_ms);
              if (Number.isFinite(m) && (maxSpanMs === null || m > maxSpanMs)) maxSpanMs = m;
            }
          }
          if (minSpanMs !== null) qoderOldestAt = formatYmd(new Date(minSpanMs));
          if (maxSpanMs !== null) qoderNewestAt = formatYmd(new Date(maxSpanMs));
          const totalRow = db.prepare("SELECT COUNT(*) AS c FROM stats").get();
          otherAgentRecordCount = Math.max(0, (Number(totalRow?.c) || 0) - qoderRecordCount);
        });

        checks.push({
          id: "statsDb",
          label: "Локальная база статистики (stats.db)",
          status: "ok",
          summary: hasActiveRecords
            ? `Читается · последнее результативное сжатие ${lastCompressionAt}`
            : hasDryRunRecords
              ? "Читается · результативных записей экономии пока нет (недавно были записи dry-run)"
              : "Читается · записей экономии Qoder пока нет",
          detail: statsDbPath,
        });
      }
    } catch (error) {
      checks.push({
        id: "statsDb",
        label: "Локальная база статистики (stats.db)",
        status: "error",
        summary: "stats.db не открывается или структура не поддерживается",
        detail: `${statsDbPath}: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // Ignore close errors.
        }
      }
    }
  }

  const storage = {
    statsDbPath,
    statsDbExists: statsSizes.exists,
    statsDbBytes: statsSizes.dbBytes,
    statsWalBytes: statsSizes.walBytes,
    statsTotalBytes: statsSizes.totalBytes,
    stashDbPath,
    stashDbExists: stashSizes.exists,
    stashDbBytes: stashSizes.dbBytes,
    stashWalBytes: stashSizes.walBytes,
    stashTotalBytes: stashSizes.totalBytes,
    totalBytes: statsSizes.totalBytes + stashSizes.totalBytes,
    qoderRecordCount,
    qoderTextRows,
    qoderOldestAt,
    qoderNewestAt,
    otherAgentRecordCount,
  };

  // 6. Local storage usage visibility (stats.db + stash.db)
  const storageStatus = storage.totalBytes >= STORAGE_WARN_THRESHOLD_BYTES ? "warn" : "ok";
  let storageSummary = "Файл локальной базы ещё не создан";
  if (storage.totalBytes > 0) {
    storageSummary = `Всего ${formatDiagBytes(storage.totalBytes)} (stats.db ${formatDiagBytes(
      storage.statsTotalBytes
    )}${
      storage.stashTotalBytes > 0 ? ` · stash.db ${formatDiagBytes(storage.stashTotalBytes)}` : ""
    })`;
    if (storageStatus === "warn") {
      storageSummary += " · рекомендуется очистить при необходимости";
    }
  }
  const storageDetailParts = [];
  if (storage.statsTotalBytes > 0) {
    let statsPart = `Основная БД stats.db ${formatDiagBytes(storage.statsDbBytes)} / WAL ${formatDiagBytes(
      storage.statsWalBytes
    )}`;
    if (storage.qoderRecordCount > 0) {
      const span =
        storage.qoderOldestAt && storage.qoderNewestAt
          ? `, диапазон ${storage.qoderOldestAt} ~ ${storage.qoderNewestAt}`
          : "";
      statsPart += ` (Qoder ${storage.qoderRecordCount} записей, с оригиналами ${storage.qoderTextRows} записей${span})`;
    }
    if (storage.otherAgentRecordCount > 0) {
      statsPart += `, плюс другие инструменты ${storage.otherAgentRecordCount} записей`;
    }
    storageDetailParts.push(statsPart);
  }
  if (storage.stashTotalBytes > 0) {
    storageDetailParts.push(
      `stash.db ${formatDiagBytes(storage.stashDbBytes)} / WAL ${formatDiagBytes(
        storage.stashWalBytes
      )} (встроенный TTL 1 час и вытеснение после 10 000 записей)`
    );
  } else if (stashDbPath) {
    storageDetailParts.push("stash.db ещё не создан (встроенный TTL 1 час и вытеснение после 10 000 записей)");
  }
  checks.push({
    id: "storage",
    label: "Объём локального хранилища",
    status: storageStatus,
    summary: storageSummary,
    detail: storageDetailParts.join(";"),
  });

  // 6. Qoder main.sqlite readability
  const mainTarget = resolveQoderMainDbTarget();
  if (mainTarget.invalidConfig) {
    checks.push({
      id: "qoderMainDb",
      label: "База сессий Qoder (main.sqlite)",
      status: "warn",
      summary: "Недопустимая настройка QODER_MAIN_DB_PATH; связь с метаданными пропущена",
      detail: String(process.env.QODER_MAIN_DB_PATH || ""),
    });
  } else if (mainTarget.explicitlyDisabled) {
    checks.push({
      id: "qoderMainDb",
      label: "База сессий Qoder (main.sqlite)",
      status: "warn",
      summary: "Связь с основной БД Qoder отключена (показывается только session_id)",
      detail: "В текущем окружении QODER_MAIN_DB_PATH пуст; это не влияет на сжатие и статистику",
    });
  } else if (!mainTarget.exists || !mainTarget.path) {
    checks.push({
      id: "qoderMainDb",
      label: "База сессий Qoder (main.sqlite)",
      status: "warn",
      summary: "Qoder main.sqlite не обнаружена (не влияет на сжатие и статистику)",
      detail: "Влияет только на отображение сводок сессий, каталога проекта и названия ветки",
    });
  } else {
    let qdb = null;
    try {
      qdb = new DatabaseSync(mainTarget.path, { readOnly: true });
      qdb.exec(`PRAGMA busy_timeout = ${QODER_DB_BUSY_TIMEOUT_MS};`);
      if (!tableExists(qdb, "chat_sessions")) {
        checks.push({
          id: "qoderMainDb",
          label: "База сессий Qoder (main.sqlite)",
          status: "warn",
          summary: "В main.sqlite отсутствует таблица chat_sessions",
          detail: mainTarget.path,
        });
      } else {
        const cols = tableColumns(qdb, "chat_sessions");
        const metaCols = ["title", "cwd", "git_branch"].filter(c => cols.has(c));
        if (!cols.has("session_id") || metaCols.length === 0) {
          checks.push({
            id: "qoderMainDb",
            label: "База сессий Qoder (main.sqlite)",
            status: "warn",
            summary: "В таблице chat_sessions отсутствуют необходимые поля",
            detail: mainTarget.path,
          });
        } else {
          checks.push({
            id: "qoderMainDb",
            label: "База сессий Qoder (main.sqlite)",
            status: "ok",
            summary: `Читается (распознано ${metaCols.join(" / ")})`,
            detail: mainTarget.path,
          });
        }
      }
    } catch (error) {
      checks.push({
        id: "qoderMainDb",
        label: "База сессий Qoder (main.sqlite)",
        status: "error",
        summary: "main.sqlite не открывается или повреждена",
        detail: `${mainTarget.path}: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      if (qdb) {
        try {
          qdb.close();
        } catch {
          // Ignore close errors.
        }
      }
    }
  }

  let overallStatus = "ok";
  if (checks.some(c => c.status === "error")) {
    overallStatus = "error";
  } else if (checks.some(c => c.status === "warn")) {
    overallStatus = "warn";
  }

  const skipReasons = [
    {
      title: "Удалённые сессии SSH / контейнера не вызывают локальные хуки",
      description: "Когда инструменты выполняются на удалённом хосте, локальный плагин не может сжать их вывод.",
    },
    {
      title: "Вызовы ниже минимального порога сжатия или с нулевой чистой экономией игнорируются",
      description: "Вывод короче ~200 символов, пустой ls каталога или вызовы без чистой экономии после сжатия не попадают в список экономии.",
    },
    {
      title: "Включён dry-run или отключена запись статистики",
      description: "Если config.json или переменные окружения задают compression_enabled = false или stats_enabled = false, панель не учитывает активную экономию.",
    },
    {
      title: "Сейчас выбран период «Сегодня»",
      description: "Если сегодня ещё не было вызовов с срабатыванием сжатия, переключитесь на «За 7 дней» или «Всего», чтобы увидеть прошлые записи.",
    },
  ];

  return {
    checkedAt,
    overallStatus,
    pluginVersion: SERVER_VERSION,
    platform: process.platform,
    lastCompressionAt,
    lastCompressionIso,
    hasActiveRecords,
    hasDryRunRecords,
    storage,
    checks,
    skipReasons,
  };
}

async function clearStats(rawArgs = {}) {
  const mode = rawArgs.mode ?? "all";
  const olderThanDays = rawArgs.olderThanDays ?? null;
  const windowKey = rawArgs.window ?? "today";
  const dbPath = resolveStatsDbPath();
  if (!existsSync(dbPath)) {
    const snapshot = await queryDashboard({ window: windowKey });
    return {
      ...snapshot,
      cleared: true,
      maintenance: {
        mode,
        olderThanDays,
        affectedRows: 0,
        walCheckpointed: false,
        vacuumed: false,
        reclaimStatus: "skipped",
        sizeBeforeBytes: 0,
        sizeAfterBytes: 0,
        reclaimedBytes: 0,
      },
    };
  }

  const sizeBefore = inspectSqliteFileBytes(dbPath);
  const cutoffMs = olderThanDays !== null ? Date.now() - olderThanDays * 86_400_000 : null;
  let affectedRows = 0;
  let walCheckpointed = false;
  let vacuumed = false;
  let reclaimStatus = "skipped";

  const db = new DatabaseSync(dbPath);
  let inTx = false;
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    if (tableExists(db, "stats")) {
      const statsCols = tableColumns(db, "stats");
      if (!statsCols.has("agent_id")) {
        throw new Error("Unsupported stats.db schema: missing column 'agent_id'");
      }
      db.exec("BEGIN IMMEDIATE;");
      inTx = true;
      if (mode === "all") {
        if (tableExists(db, "compression_artifacts")) {
          db.prepare(
            `DELETE FROM compression_artifacts WHERE stats_id IN (SELECT id FROM stats WHERE ${QODER_AGENT_FILTER})`
          ).run(...QODER_AGENT_IDS);
        }
        if (tableExists(db, "retrieve_events") && tableColumns(db, "retrieve_events").has("agent_id")) {
          db.prepare(`DELETE FROM retrieve_events WHERE ${QODER_AGENT_FILTER}`).run(
            ...QODER_AGENT_IDS
          );
        }
        const statsRes = db.prepare(`DELETE FROM stats WHERE ${QODER_AGENT_FILTER}`).run(
          ...QODER_AGENT_IDS
        );
        affectedRows = Number(statsRes?.changes || 0);
      } else if (mode === "older_than") {
        const { clause: olderClause, params: olderParams } = buildOlderThanSqlClause(
          statsCols,
          cutoffMs
        );
        if (tableExists(db, "compression_artifacts")) {
          db.prepare(
            `DELETE FROM compression_artifacts WHERE stats_id IN (SELECT id FROM stats WHERE ${QODER_AGENT_FILTER} AND ${olderClause})`
          ).run(...QODER_AGENT_IDS, ...olderParams);
        }
        if (tableExists(db, "retrieve_events")) {
          const retCols = tableColumns(db, "retrieve_events");
          if (retCols.has("agent_id") && retCols.has("timestamp")) {
            db.prepare(
              `DELETE FROM retrieve_events WHERE ${QODER_AGENT_FILTER} AND unixepoch(timestamp, 'subsec') IS NOT NULL AND unixepoch(timestamp, 'subsec') < ?`
            ).run(...QODER_AGENT_IDS, cutoffMs / 1000);
          }
        }
        const statsRes = db
          .prepare(`DELETE FROM stats WHERE ${QODER_AGENT_FILTER} AND ${olderClause}`)
          .run(...QODER_AGENT_IDS, ...olderParams);
        affectedRows = Number(statsRes?.changes || 0);
      } else if (mode === "trim_text") {
        const textCols = ["before_text", "after_text", "before_output", "after_output"].filter(c =>
          statsCols.has(c)
        );
        if (textCols.length > 0) {
          const setSql = textCols.map(c => `${c} = NULL`).join(", ");
          const hasTextSql = textCols.map(c => `${c} IS NOT NULL`).join(" OR ");
          if (cutoffMs !== null) {
            const { clause: olderClause, params: olderParams } = buildOlderThanSqlClause(
              statsCols,
              cutoffMs
            );
            const res = db
              .prepare(
                `UPDATE stats SET ${setSql} WHERE ${QODER_AGENT_FILTER} AND (${hasTextSql}) AND ${olderClause}`
              )
              .run(...QODER_AGENT_IDS, ...olderParams);
            affectedRows = Number(res?.changes || 0);
          } else {
            const res = db
              .prepare(`UPDATE stats SET ${setSql} WHERE ${QODER_AGENT_FILTER} AND (${hasTextSql})`)
              .run(...QODER_AGENT_IDS);
            affectedRows = Number(res?.changes || 0);
          }
        }
      }
      db.exec("COMMIT;");
      inTx = false;

      // Best-effort space reclamation after commit; contention with live hooks degrades cleanly.
      try {
        db.exec("PRAGMA busy_timeout = 500;");
        const jmRow = db.prepare("PRAGMA journal_mode;").get();
        const isWal = String(jmRow?.journal_mode || "").toLowerCase() === "wal";
        const flRow = db.prepare("PRAGMA freelist_count;").get();
        const freelistCount = Number(flRow?.freelist_count || 0);
        const walBeforeReclaim = inspectSqliteFileBytes(dbPath).walBytes;

        const shouldCompact = affectedRows > 0 || freelistCount > 0;
        const shouldCheckpoint = isWal && (shouldCompact || walBeforeReclaim > 0);
        let busyHit = false;

        if (shouldCheckpoint) {
          try {
            const ck = db.prepare("PRAGMA wal_checkpoint(TRUNCATE);").get();
            if (Number(ck?.busy || 0) === 0) {
              walCheckpointed = true;
            } else {
              busyHit = true;
            }
          } catch {
            busyHit = true;
          }
        }

        if (shouldCompact) {
          try {
            db.exec("VACUUM;");
            vacuumed = true;
            if (isWal) {
              try {
                const ckAfter = db.prepare("PRAGMA wal_checkpoint(TRUNCATE);").get();
                if (Number(ckAfter?.busy || 0) === 0) {
                  walCheckpointed = true;
                } else {
                  busyHit = true;
                }
              } catch {
                busyHit = true;
              }
            }
          } catch {
            busyHit = true;
          }
        }

        if (!shouldCompact && !shouldCheckpoint) {
          reclaimStatus = "skipped";
        } else if (!busyHit) {
          reclaimStatus = "ok";
        } else if (vacuumed || walCheckpointed) {
          reclaimStatus = "partial";
        } else {
          reclaimStatus = "busy";
        }
      } catch {
        reclaimStatus = "busy";
      }
    }
  } catch (error) {
    if (inTx) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure.
      }
    }
    throw error;
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
  }

  const sizeAfter = inspectSqliteFileBytes(dbPath);
  const snapshot = await queryDashboard({ window: windowKey });
  return {
    ...snapshot,
    cleared: true,
    maintenance: {
      mode,
      olderThanDays,
      affectedRows,
      walCheckpointed,
      vacuumed,
      reclaimStatus,
      sizeBeforeBytes: sizeBefore.totalBytes,
      sizeAfterBytes: sizeAfter.totalBytes,
      reclaimedBytes: Math.max(0, sizeBefore.totalBytes - sizeAfter.totalBytes),
    },
  };
}

function hasOnlyKeys(obj, allowedKeys) {
  return Object.keys(obj).every(k => allowedKeys.includes(k));
}

function dashboardTextSummary(dash) {
  const s = dash.summary;
  if (!s) {
    return `Tokenless (${dash.window}): loaded ${dash.sessions.length} sessions (offset ${dash.offset}).`;
  }
  if (s.calls === 0) {
    return `Tokenless (${dash.window}): no recorded savings yet.`;
  }
  return `Tokenless (${dash.window}): saved ${s.savedTokens} est. tokens (${s.ratioPct.toFixed(
    1
  )}%) across ${s.calls} calls and ${dash.totalSessionCount} sessions.`;
}

function validateDashboardArgs(args) {
  if (!hasOnlyKeys(args, ["window", "bucket", "query", "sort", "limit", "offset", "maxId", "sessionsOnly"])) {
    return "Unknown argument in get_tokenless_dashboard.";
  }
  if (args.window !== undefined && !["today", "7d", "all"].includes(args.window)) {
    return "Invalid window argument; expected today, 7d, or all.";
  }
  if (args.bucket !== undefined && (typeof args.bucket !== "string" || args.bucket.length > 64)) {
    return "Invalid bucket argument.";
  }
  if (args.query !== undefined && (typeof args.query !== "string" || args.query.length > 128)) {
    return "Invalid query argument.";
  }
  if (args.sort !== undefined && !["recent", "saved"].includes(args.sort)) {
    return "Invalid sort argument; expected recent or saved.";
  }
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) {
    return "Invalid limit argument; expected integer 1..100.";
  }
  if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0 || args.offset > 100_000)) {
    return "Invalid offset argument; expected integer 0..100000.";
  }
  if (args.maxId !== undefined && (!Number.isInteger(args.maxId) || args.maxId < 1)) {
    return "Invalid maxId argument; expected integer >= 1.";
  }
  if (args.sessionsOnly !== undefined && typeof args.sessionsOnly !== "boolean") {
    return "Invalid sessionsOnly argument.";
  }
  return null;
}

function validateSessionItemsArgs(args) {
  if (!hasOnlyKeys(args, ["sessionId", "window", "bucket", "query", "limit", "beforeId", "maxId"])) {
    return "Unknown argument in get_tokenless_session_items.";
  }
  if (typeof args.sessionId !== "string" || args.sessionId.length < 1 || args.sessionId.length > 256) {
    return "Invalid sessionId argument.";
  }
  if (args.window !== undefined && !["today", "7d", "all"].includes(args.window)) {
    return "Invalid window argument; expected today, 7d, or all.";
  }
  if (args.bucket !== undefined && (typeof args.bucket !== "string" || args.bucket.length > 64)) {
    return "Invalid bucket argument.";
  }
  if (args.query !== undefined && (typeof args.query !== "string" || args.query.length > 128)) {
    return "Invalid query argument.";
  }
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) {
    return "Invalid limit argument; expected integer 1..100.";
  }
  if (args.beforeId !== undefined && (!Number.isInteger(args.beforeId) || args.beforeId < 1)) {
    return "Invalid beforeId argument.";
  }
  if (args.maxId !== undefined && (!Number.isInteger(args.maxId) || args.maxId < 1)) {
    return "Invalid maxId argument; expected integer >= 1.";
  }
  return null;
}

function validateClearArgs(args) {
  if (!hasOnlyKeys(args, ["confirm", "mode", "olderThanDays", "window"])) {
    return "Unknown argument in clear_tokenless_stats.";
  }
  if (args.confirm !== true) {
    return "clear_tokenless_stats requires confirm: true.";
  }
  const mode = args.mode ?? "all";
  if (!["all", "older_than", "trim_text"].includes(mode)) {
    return "Invalid mode argument; expected all, older_than, or trim_text.";
  }
  if (args.olderThanDays !== undefined) {
    if (
      !Number.isInteger(args.olderThanDays) ||
      args.olderThanDays < 1 ||
      args.olderThanDays > MAX_CLEAR_OLDER_THAN_DAYS
    ) {
      return `Invalid olderThanDays argument; expected integer 1..${MAX_CLEAR_OLDER_THAN_DAYS}.`;
    }
  }
  if (mode === "all" && args.olderThanDays !== undefined) {
    return "olderThanDays is not allowed when mode is 'all'.";
  }
  if (mode === "older_than" && args.olderThanDays === undefined) {
    return "olderThanDays is required when mode is 'older_than'.";
  }
  if (args.window !== undefined && !["today", "7d", "all"].includes(args.window)) {
    return "Invalid window argument; expected today, 7d, or all.";
  }
  return null;
}

// Keep writes and dependent reads ordered without blocking independent MCP requests.
let bridgeQueue = Promise.resolve();
function runMemoryCli(mode, payload) {
  const task = bridgeQueue.then(() => executeMemoryCli(mode, payload));
  bridgeQueue = task.catch(() => {});
  return task;
}

async function executeMemoryCli(mode, payload) {
  const pluginRootRes = resolvePluginRoot();
  if (pluginRootRes.error || !pluginRootRes.path) {
    throw new Error(pluginRootRes.error || "Cannot resolve Tokenless plugin root.");
  }
  const scriptPath = path.join(pluginRootRes.path, "hooks", "shared", "memory_cli.py");
  if (!existsSync(scriptPath)) {
    throw new Error(`memory_cli.py not found: ${scriptPath}`);
  }
  const python = await probePython3Runtime();
  if (!python.path) {
    throw new Error(
      `No usable Python 3 runtime for memory bridge: ${python.failures.join("; ")}`
    );
  }
  const env = {
    ...process.env,
    TOKENLESS_DATA_DIR: resolveDataDir(),
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
  };
  const run = executeFile(python.path, [...python.args, "-S", "-B", "-X", "utf8", scriptPath, mode], {
    encoding: "utf8", timeout: 20000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env,
  });
  // Early process exit can also close stdin. Report it once via the child result.
  run.child.stdin?.on("error", () => {});
  run.child.stdin?.end(JSON.stringify(payload));
  let stdout;
  try {
    ({ stdout } = await run);
  } catch (error) {
    if (pythonCache?.runtime === python) pythonCache = null;
    throw new Error(`memory bridge ${mode} failed (${error.code ?? error.signal ?? "unknown"})`);
  }
  const trimmed = stdout.trimEnd();
  try {
    const parsed = JSON.parse(trimmed.slice(trimmed.lastIndexOf("\n") + 1));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // Do not include potentially sensitive output in the error response.
  }
  throw new Error(`memory bridge ${mode} returned invalid JSON`);
}

async function expandForModel({ includeDetails, ...payload }) {
  const result = await runMemoryCli("expand", payload);
  const block = result.blocks?.[0];
  let structuredContent = result;
  let text;
  if (result.blocks?.length === 1 && !result.items.length && !result.missing.length &&
      !result.missingBlocks.length && block.sources.length === 1 &&
      (payload.query || block.metadata?.engine === "acp-kernel" || block.metadata?.engine === "extractive")) {
    try {
      const { renderRetrieval } = await import("./ccr.mjs");
      text = renderRetrieval(block);
    } catch {
      // A targeted lookup must stay small even without the optional kernel.
      const source = block.sources[0];
      text = `[acp-retrieved #${block.blockId} offset=${source.offset} nextOffset=${source.nextOffset}]\n${source.content}`;
    }
    // Desktop can forward structuredContent instead of the shorter text.
    // Do not pay for the same command in the topic, block and source again.
    if (!includeDetails && !block.missingSources?.length && !block.invalidSources?.length &&
        (payload.query || (block.metadata?.origin === "post_tool" && !block.children?.length))) {
      const { id, offset, nextOffset, chars, truncated, content } = block.sources[0];
      const source = { id, offset, nextOffset, chars, truncated, content };
      const page = { blockId: block.blockId, sources: [source] };
      // A Bash preview has already been sent beside the command. Preserve
      // file-preview metadata for existing readers and segment bookkeeping.
      if (!payload.query && block.toolName !== "Bash") {
        const { engine, counter, tokens, summaryTokens, segmentCount } = block.metadata;
        page.summary = block.summary;
        page.metadata = { engine, counter, tokens, summaryTokens, segmentCount };
      }
      structuredContent = { ok: true, blocks: [page] };
    }
  }
  return {
    isError: result.ok === false,
    content: [{ type: "text", text: text ?? JSON.stringify(result) }],
    structuredContent,
  };
}

function callModelTool(name, args) {
  if (!modelTools.some((tool) => tool.name === name)) return null;
  const invalid = (message) => ({
    isError: true,
    content: [{ type: "text", text: message }],
  });
  const wrap = task => task.then(result => ({
    isError: result.ok === false,
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  }));

  if (name === "tokenless_search_memory") {
    if (!hasOnlyKeys(args, ["query", "kind", "tags", "limit"])) {
      return invalid("Invalid arguments for tokenless_search_memory.");
    }
    if (args.query !== undefined && typeof args.query !== "string") {
      return invalid("query must be a string.");
    }
    if (args.kind !== undefined && !["auto", "manual"].includes(args.kind)) {
      return invalid("kind must be 'auto' or 'manual'.");
    }
    if (
      args.tags !== undefined &&
      (!Array.isArray(args.tags) || args.tags.some((tag) => typeof tag !== "string"))
    ) {
      return invalid("tags must be an array of strings.");
    }
    if (
      args.limit !== undefined &&
      (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)
    ) {
      return invalid("limit must be an integer between 1 and 50.");
    }
    return wrap(
      runMemoryCli("search", {
        query: args.query ?? "",
        kind: args.kind ?? null,
        tags: args.tags ?? null,
        limit: args.limit ?? 10,
      })
    );
  }
  if (name === "tokenless_expand_memory") {
    if (!hasOnlyKeys(args, ["memoryId", "memoryIds", "maxChars", "offset", "query", "includeDetails"]) ||
        (args.includeDetails !== undefined && typeof args.includeDetails !== "boolean")) {
      return invalid("Invalid arguments for tokenless_expand_memory.");
    }
    const hasSingle = typeof args.memoryId === "string" && args.memoryId.trim().length > 0;
    const hasMany = Array.isArray(args.memoryIds) && args.memoryIds.length > 0;
    if (!hasSingle && !hasMany) {
      return invalid("memoryId or non-empty memoryIds is required.");
    }
    if (hasMany && (args.memoryIds.length > 5 || args.memoryIds.some((v) => typeof v !== "string"))) {
      return invalid("memoryIds must contain 1-5 strings.");
    }
    if (
      args.maxChars !== undefined &&
      (!Number.isInteger(args.maxChars) || args.maxChars < 1 || args.maxChars > 20000)
    ) {
      return invalid("maxChars must be an integer between 1 and 20000.");
    }
    if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0)) {
      return invalid("offset must be a non-negative integer.");
    }
    if (args.query !== undefined && (
      typeof args.query !== "string" || !args.query.trim() || [...args.query].length > 256 ||
      !hasSingle || hasMany || !/^(?:t[a-f0-9]{24}|f[A-Za-z0-9_-]{4,48})$/.test(args.memoryId.trim())
    )) {
      return invalid("query requires one fold or conversation reference and 1-256 characters.");
    }
    // Match the bridge's trimmed, deduplicated input. A one-element batch
    // must not implicitly expand the full archive instead of the first page.
    const refs = new Set([...(hasSingle ? [args.memoryId] : []), ...(hasMany ? args.memoryIds : [])]
      .map(value => value.trim()).filter(Boolean));
    const firstPage = !args.includeDetails && refs.size === 1 && [...refs][0].startsWith("f");
    return expandForModel({
      memoryId: args.memoryId ?? null,
      memoryIds: args.memoryIds ?? null,
      query: args.query,
      includeDetails: args.includeDetails,
      maxChars: args.maxChars ?? (firstPage ? 1200 : null),
      offset: args.offset ?? 0,
    });
  }
  if (name === "tokenless_remember_memory") {
    if (!hasOnlyKeys(args, ["content", "title", "tags"])) {
      return invalid("Invalid arguments for tokenless_remember_memory.");
    }
    if (typeof args.content !== "string" || args.content.trim().length === 0) {
      return invalid("content must be a non-empty string.");
    }
    if (args.title !== undefined && typeof args.title !== "string") {
      return invalid("title must be a string.");
    }
    if (
      args.tags !== undefined &&
      (!Array.isArray(args.tags) || args.tags.some((tag) => typeof tag !== "string"))
    ) {
      return invalid("tags must be an array of strings.");
    }
    return wrap(
      runMemoryCli("remember", {
        content: args.content,
        title: args.title ?? null,
        tags: args.tags ?? null,
      })
    );
  }
  if (name === "tokenless_delete_memory") {
    if (!hasOnlyKeys(args, ["memoryId"]) || typeof args.memoryId !== "string" || !args.memoryId.trim()) {
      return invalid("memoryId must be a non-empty string.");
    }
    return wrap(runMemoryCli("delete", { memoryId: args.memoryId.trim() }));
  }
  if (name === "tokenless_redact_text") {
    if (!hasOnlyKeys(args, ["text"]) || typeof args.text !== "string") {
      return invalid("text must be a string.");
    }
    return wrap(runMemoryCli("redact", { text: args.text }));
  }
  if (name === "tokenless_memory_status") {
    if (Object.keys(args).length !== 0) {
      return invalid("tokenless_memory_status takes no arguments.");
    }
    return wrap(runMemoryCli("status", {}));
  }
  if (name === "tokenless_context_status") {
    if (!hasOnlyKeys(args, ["sessionId", "includeBlocks"])) {
      return invalid("Invalid arguments for tokenless_context_status.");
    }
    if (args.sessionId !== undefined && (typeof args.sessionId !== "string" || args.sessionId.length > 128)) {
      return invalid("sessionId must be a string of at most 128 characters.");
    }
    if (args.includeBlocks !== undefined && typeof args.includeBlocks !== "boolean") {
      return invalid("includeBlocks must be a boolean.");
    }
    return wrap(
      runMemoryCli("context", {
        sessionId: args.sessionId ?? null,
        includeBlocks: args.includeBlocks === true,
      })
    );
  }
  if (name === "tokenless_compress_memory") {
    if (!hasOnlyKeys(args, ["memoryIds", "summary", "topic", "tier"])) {
      return invalid("Invalid arguments for tokenless_compress_memory.");
    }
    if (
      !Array.isArray(args.memoryIds) ||
      args.memoryIds.length < 1 ||
      args.memoryIds.length > 10 ||
      args.memoryIds.some((item) => typeof item !== "string" || !item.trim())
    ) {
      return invalid("memoryIds must contain 1-10 non-empty strings.");
    }
    if (typeof args.summary !== "string" || !args.summary.trim() || args.summary.length > 8000) {
      return invalid("summary must be a non-empty string of at most 8000 characters.");
    }
    if (args.topic !== undefined && typeof args.topic !== "string") {
      return invalid("topic must be a string.");
    }
    if (args.tier !== undefined && (!Number.isInteger(args.tier) || args.tier < 1 || args.tier > 2)) {
      return invalid("tier must be an integer between 1 and 2.");
    }
    return wrap(
      runMemoryCli("compress-memory", {
        memoryIds: args.memoryIds,
        summary: args.summary,
        topic: args.topic ?? null,
        tier: args.tier ?? 1,
      })
    );
  }
  return null;
}

let offersApps = false;
const reply = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

async function handle(request) {
  if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    reply({ id: null, error: { code: -32600, message: "Invalid request" } });
    return;
  }
  if (request.id === undefined) return;
  if (typeof request.id !== "string" && typeof request.id !== "number") {
    reply({ id: null, error: { code: -32600, message: "Invalid request identifier" } });
    return;
  }

  const { id, method, params = {} } = request;
  const fail = (code, message) => reply({ id, error: { code, message } });
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return fail(-32602, "Parameters must be an object");
  }

  switch (method) {
    case "initialize": {
      try { period(); } catch { /* statistics calls report the error; keep retrieval available */ }
      const mimeTypes = params.capabilities?.extensions?.["io.modelcontextprotocol/ui"]?.mimeTypes;
      offersApps = Array.isArray(mimeTypes) && mimeTypes.includes("text/html;profile=mcp-app");
      return reply({
        id,
        result: {
          protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion)
            ? params.protocolVersion
            : "2025-11-25",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "qoder-tokenless", version: SERVER_VERSION },
        },
      });
    }
    case "ping":
      return reply({ id, result: {} });
    case "tools/list":
      return reply({
        id,
        result: { tools: offersApps ? [...tools, ...modelTools] : modelTools },
      });
    case "resources/list":
      return reply({
        id,
        result: {
          resources: [
            {
              uri: RESOURCE_URI,
              name: "Tokenless Global Dashboard",
              mimeType: "text/html;profile=mcp-app",
            },
          ],
        },
      });
    case "resources/read": {
      if (params.uri !== RESOURCE_URI) {
        return fail(-32602, "Resource not found");
      }
      return reply({
        id,
        result: {
          contents: [
            {
              uri: RESOURCE_URI,
              mimeType: "text/html;profile=mcp-app",
              text: dashboardHtml,
              _meta: {
                "qoder/ui": {
                  availableDisplayModes: ["fullscreen"],
                  preferredDisplayMode: "fullscreen",
                },
              },
            },
          ],
        },
      });
    }
    case "tools/call": {
      const args = params.arguments ?? {};
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        return fail(-32602, "Tool arguments must be an object");
      }
      try {
        if (typeof params.name === "string" && params.name.startsWith("tokenless_")) {
          const modelResult = await callModelTool(params.name, args);
          if (modelResult) {
            return reply({ id, result: modelResult });
          }
        }
        if (!offersApps) {
          return reply({
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: "Tokenless UI tools require an MCP Apps host." }],
            },
          });
        }
        if (params.name === "open_tokenless_global" && Object.keys(args).length === 0) {
          const dash = await queryDashboard({ window: "today" });
          return reply({
            id,
            result: {
              content: [{ type: "text", text: dashboardTextSummary(dash) }],
              structuredContent: dash,
            },
          });
        }
        if (params.name === "get_tokenless_dashboard") {
          const errMsg = validateDashboardArgs(args);
          if (errMsg) {
            return reply({ id, result: { isError: true, content: [{ type: "text", text: errMsg }] } });
          }
          const dash = await queryDashboard(args);
          return reply({
            id,
            result: {
              content: [{ type: "text", text: dashboardTextSummary(dash) }],
              structuredContent: dash,
            },
          });
        }
        if (params.name === "get_tokenless_session_items") {
          const errMsg = validateSessionItemsArgs(args);
          if (errMsg) {
            return reply({ id, result: { isError: true, content: [{ type: "text", text: errMsg }] } });
          }
          const page = querySessionItems(args);
          return reply({
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: `Session ${page.sessionId}: loaded ${page.items.length} items.`,
                },
              ],
              structuredContent: page,
            },
          });
        }
        if (
          params.name === "get_tokenless_record_diff" &&
          hasOnlyKeys(args, ["id"]) &&
          Number.isInteger(args.id) &&
          args.id >= 1
        ) {
          const diff = queryRecordDiff(args.id);
          return reply({
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: `Record #${diff.id} (${diff.op}): ${diff.beforeTokens} -> ${diff.afterTokens} est. tokens`,
                },
              ],
              structuredContent: diff,
            },
          });
        }
        if (params.name === "get_tokenless_diagnostics" && Object.keys(args).length === 0) {
          const diag = await collectDiagnostics();
          return reply({
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: `Tokenless diagnostics (${diag.overallStatus}): ${diag.checks.length} checks completed.`,
                },
              ],
              structuredContent: diag,
            },
          });
        }
        if (params.name === "get_tokenless_feature_panels") {
          const errMsg = validateFeaturePanelsArgs(args);
          if (errMsg) {
            return reply({ id, result: { isError: true, content: [{ type: "text", text: errMsg }] } });
          }
          const payload = await queryFeaturePanels(args);
          return reply({
            id,
            result: {
              content: [{ type: "text", text: featurePanelsTextSummary(payload) }],
              structuredContent: payload,
            },
          });
        }
        if (params.name === "get_tokenless_config" && Object.keys(args).length === 0) {
          const payload = await runMemoryCli("config-get", {});
          return reply({
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: `Tokenless config: ${payload.exists ? "loaded from config.json" : "using defaults (config.json not found)"}.`,
                },
              ],
              structuredContent: payload,
            },
          });
        }
        if (params.name === "save_tokenless_config") {
          if (
            !hasOnlyKeys(args, ["config", "expectedRevision"]) ||
            (args.expectedRevision !== undefined && (typeof args.expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(args.expectedRevision))) ||
            !args.config ||
            typeof args.config !== "object" ||
            Array.isArray(args.config)
          ) {
            return reply({
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: "Invalid config argument; expected a JSON object." }],
              },
            });
          }
          const result = await runMemoryCli("config-save", args);
          const ok = Boolean(result && result.ok === true);
          const errorPaths = ok
            ? []
            : (Array.isArray(result && result.errors) ? result.errors : []).map((item) => item && item.path).filter(Boolean);
          return reply({
            id,
            result: {
              isError: false,
              content: [
                {
                  type: "text",
                  text: ok
                    ? `Tokenless config saved (${Array.isArray(result.changed) ? result.changed.length : 0} changes).`
                    : `Tokenless config rejected: ${errorPaths.join(", ") || "validation failed"}.`,
                },
              ],
              structuredContent: result,
            },
          });
        }
        if (params.name === "clear_tokenless_stats") {
          const errMsg = validateClearArgs(args);
          if (errMsg) {
            return reply({ id, result: { isError: true, content: [{ type: "text", text: errMsg }] } });
          }
          const res = await clearStats(args);
          const m = res.maintenance;
          const summaryMsg =
            m.mode === "trim_text"
              ? `Trimmed ${m.affectedRows} historical Qoder diff payload(s) (reclaimed ${formatDiagBytes(
                  m.reclaimedBytes
                )}).`
              : m.mode === "older_than"
                ? `Removed ${m.affectedRows} Qoder record(s) older than ${m.olderThanDays} day(s) (reclaimed ${formatDiagBytes(
                    m.reclaimedBytes
                  )}).`
                : `Cleared ${m.affectedRows} local Qoder Tokenless record(s) (reclaimed ${formatDiagBytes(
                    m.reclaimedBytes
                  )}).`;
          return reply({
            id,
            result: {
              content: [{ type: "text", text: summaryMsg }],
              structuredContent: res,
            },
          });
        }
      } catch (error) {
        return reply({
          id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: error instanceof Error ? error.message : String(error),
              },
            ],
          },
        });
      }
      return reply({
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: "Invalid tool name or arguments." }],
        },
      });
    }
    default:
      return fail(-32601, "Method not supported");
  }
}

let buffer = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  let end;
  while ((end = buffer.indexOf(10)) !== -1) {
    const line = buffer.subarray(0, end);
    buffer = buffer.subarray(end + 1);
    if (line.length > MAX_LINE_BYTES) {
      process.stderr.write("Request exceeds line budget\n");
      process.exit(1);
    }
    const text = line.toString("utf8").trim();
    if (!text) continue;
    try {
      const request = JSON.parse(text);
      handle(request).catch(() => reply({ id: request?.id ?? null, error: { code: -32603, message: "Internal error" } }));
    } catch {
      reply({ id: null, error: { code: -32700, message: "Invalid JSON" } });
    }
  }
  if (buffer.length > MAX_LINE_BYTES) {
    process.stderr.write("Request exceeds line budget\n");
    process.exit(1);
  }
});
