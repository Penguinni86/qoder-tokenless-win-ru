"""Shared configuration helpers for the Windows Tokenless hooks and MCP CLI."""

from __future__ import annotations

import copy
import hashlib
import json
import math
import os
import re
import time
from pathlib import Path
from typing import Any

DEFAULT_CONFIG: dict[str, Any] = {
    "redaction": {
        "enabled": True,
        "credentials": True,
        "pii": True,
        "internalIp": True,
        "allowValues": [],
        "allowPatterns": [],
        "customRules": [],
        "maxMappings": 5000,
    },
    "memory": {
        "enabled": True,
        "archiveCompressedOutput": True,
        "retentionDays": 30,
        "manualRetentionDays": 180,
        "maxEntries": 2000,
        "maxContentChars": 20000,
        "maxManualChars": 8000,
        "maxTotalBytes": 64 * 1024 * 1024,
    },
    "context": {
        "enabled": True,
        "adaptiveFold": True,
        "autoClearContext": False,
        "autoRecall": True,
        "budgetTokens": 100000,
        "lowerBoundRatio": 0.45,
        "nudgeGrowthTokens": 25000,
        "minBenefitTokens": 5000,
        "cooldownTurns": 3,
        "pressureRatio": 0.75,
        "emergencyRatio": 0.95,
        "sessionFoldEnabled": True,
        "injectPhilosophyOnStart": True,
        "philosophyMaxChars": 600,
        "stateMaxSessions": 50,
        "biliUrl": "http://127.0.0.1:8787",
    },
    "fold": {
        "enabled": True,
        "ccrEnabled": True,
        "foldReadResults": True,
        "segmentLargeResults": True,
        "ccrMinTokens": 1000,
        "minChars": 1600,
        "chunkChars": 4000,
        "maxDigestChars": 2400,
        "maxTier": 2,
        "minSavingsRatio": 0.15,
        "dedupeRepeatedLines": True,
        "keepErrorLines": True,
        "maxLinesPerChunk": 20,
    },
}


def resolve_data_dir() -> Path:
    try:
        from hook_utils import resolve_data_directory

        return Path(resolve_data_directory())
    except Exception:
        configured = os.environ.get("TOKENLESS_DATA_DIR", "").strip()
        if configured:
            return Path(configured)
        return Path.home() / ".tokenless"


def config_path(data_dir: Path | None = None) -> Path:
    return (data_dir or resolve_data_dir()) / "config.json"


def _merge(defaults: dict[str, Any], loaded: dict[str, Any]) -> dict[str, Any]:
    merged = copy.deepcopy(defaults)
    for key, value in loaded.items():
        if key in merged and isinstance(merged[key], dict) and isinstance(value, dict):
            merged[key] = _merge(merged[key], value)
        else:
            merged[key] = value
    return merged


def load_config(data_dir: Path | None = None) -> dict[str, Any]:
    target = config_path(data_dir)
    try:
        raw = json.loads(target.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return copy.deepcopy(DEFAULT_CONFIG)
    if not isinstance(raw, dict):
        return copy.deepcopy(DEFAULT_CONFIG)
    # Merge adapter defaults while preserving unrelated config.json keys
    # (compression_enabled / stats_enabled are read elsewhere).
    return _merge(DEFAULT_CONFIG, raw)


def _int_setting(value: object, default: int, minimum: int, maximum: int) -> int:
    if isinstance(value, bool):
        return default
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(minimum, min(maximum, number))


def _ratio_setting(value: object, default: float, minimum: float, maximum: float) -> float:
    if isinstance(value, bool):
        return default
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if number != number:  # NaN
        return default
    return max(minimum, min(maximum, number))


def redaction_settings(config: dict[str, Any]) -> dict[str, Any]:
    section = config.get("redaction")
    if not isinstance(section, dict):
        section = DEFAULT_CONFIG["redaction"]
    defaults = DEFAULT_CONFIG["redaction"]

    def as_bool(name: str) -> bool:
        return section.get(name, defaults[name]) is True

    return {
        "enabled": as_bool("enabled"),
        "credentials": as_bool("credentials"),
        "pii": as_bool("pii"),
        "internalIp": as_bool("internalIp"),
        "allowValues": [str(v) for v in section.get("allowValues", []) if isinstance(v, str)]
        if isinstance(section.get("allowValues"), list)
        else [],
        "allowPatterns": [str(v) for v in section.get("allowPatterns", []) if isinstance(v, str)]
        if isinstance(section.get("allowPatterns"), list)
        else [],
        "customRules": section.get("customRules", [])
        if isinstance(section.get("customRules"), list)
        else [],
        "maxMappings": _int_setting(section.get("maxMappings"), 5000, 100, 100000),
    }


def memory_settings(config: dict[str, Any]) -> dict[str, Any]:
    section = config.get("memory")
    if not isinstance(section, dict):
        section = DEFAULT_CONFIG["memory"]
    defaults = DEFAULT_CONFIG["memory"]

    def as_bool(name: str) -> bool:
        return section.get(name, defaults[name]) is True

    return {
        "enabled": as_bool("enabled"),
        "archiveCompressedOutput": as_bool("archiveCompressedOutput"),
        "retentionDays": _int_setting(section.get("retentionDays"), 30, 1, 3650),
        "manualRetentionDays": _int_setting(section.get("manualRetentionDays"), 180, 1, 3650),
        "maxEntries": _int_setting(section.get("maxEntries"), 2000, 1, 100000),
        "maxContentChars": _int_setting(section.get("maxContentChars"), 20000, 256, 500000),
        "maxManualChars": _int_setting(section.get("maxManualChars"), 8000, 64, 200000),
        "maxTotalBytes": _int_setting(
            section.get("maxTotalBytes"), 64 * 1024 * 1024, 1024 * 1024, 4 * 1024 * 1024 * 1024
        ),
    }


def context_settings(config: dict[str, Any]) -> dict[str, Any]:
    section = config.get("context")
    if not isinstance(section, dict):
        section = {}
    defaults = DEFAULT_CONFIG["context"]

    def as_bool(name: str) -> bool:
        value = section.get(name, defaults[name])
        return value is True

    bili_url = section.get("biliUrl", defaults["biliUrl"])
    if not isinstance(bili_url, str) or not bili_url.strip().startswith(("http://", "https://")):
        bili_url = defaults["biliUrl"]
    return {
        "enabled": as_bool("enabled"),
        "adaptiveFold": as_bool("adaptiveFold"),
        "autoClearContext": as_bool("autoClearContext"),
        "autoRecall": as_bool("autoRecall"),
        "budgetTokens": _int_setting(section.get("budgetTokens"), 100000, 10000, 2000000),
        "lowerBoundRatio": _ratio_setting(section.get("lowerBoundRatio"), 0.45, 0.05, 1.0),
        "nudgeGrowthTokens": _int_setting(section.get("nudgeGrowthTokens"), 25000, 1000, 1000000),
        "minBenefitTokens": _int_setting(section.get("minBenefitTokens"), 5000, 100, 500000),
        "cooldownTurns": _int_setting(section.get("cooldownTurns"), 3, 0, 100),
        "pressureRatio": _ratio_setting(section.get("pressureRatio"), 0.75, 0.05, 1.0),
        "emergencyRatio": _ratio_setting(section.get("emergencyRatio"), 0.95, 0.05, 1.0),
        "sessionFoldEnabled": as_bool("sessionFoldEnabled"),
        "injectPhilosophyOnStart": as_bool("injectPhilosophyOnStart"),
        "philosophyMaxChars": _int_setting(section.get("philosophyMaxChars"), 600, 120, 4000),
        "stateMaxSessions": _int_setting(section.get("stateMaxSessions"), 50, 1, 500),
        "biliUrl": bili_url.strip().rstrip("/"),
    }


def fold_settings(config: dict[str, Any]) -> dict[str, Any]:
    section = config.get("fold")
    if not isinstance(section, dict):
        section = {}
    defaults = DEFAULT_CONFIG["fold"]

    def as_bool(name: str) -> bool:
        value = section.get(name, defaults[name])
        return value is True

    return {
        "enabled": as_bool("enabled"),
        "ccrEnabled": as_bool("ccrEnabled"),
        "foldReadResults": as_bool("foldReadResults"),
        "segmentLargeResults": as_bool("segmentLargeResults"),
        "ccrMinTokens": _int_setting(section.get("ccrMinTokens"), defaults["ccrMinTokens"], 500, 200000),
        "minChars": _int_setting(section.get("minChars"), defaults["minChars"], 500, 200000),
        "chunkChars": _int_setting(section.get("chunkChars"), 4000, 500, 50000),
        "maxDigestChars": _int_setting(section.get("maxDigestChars"), 2400, 300, 20000),
        "maxTier": _int_setting(section.get("maxTier"), 2, 1, 3),
        "minSavingsRatio": _ratio_setting(section.get("minSavingsRatio"), 0.15, 0.0, 0.9),
        "dedupeRepeatedLines": as_bool("dedupeRepeatedLines"),
        "keepErrorLines": as_bool("keepErrorLines"),
        "maxLinesPerChunk": _int_setting(section.get("maxLinesPerChunk"), 20, 3, 100),
    }


_CONFIG_TOP_KEYS = ("compression_enabled", "stats_enabled")
_CONFIG_SECTION_IDS = ("redaction", "memory", "context", "fold")


def _field(key: str, label: str, kind: str, default: Any, hint: str, **extra: Any) -> dict[str, Any]:
    return {"key": key, "label": label, "type": kind, "default": default, "hint": hint, **extra}


_CONFIG_SCHEMA_SOURCES: list[dict[str, Any]] = [
    {
        "id": "general",
        "title": "Основные переключатели",
        "tag": "Верхнеуровневые переключатели · приоритет у переменных окружения",
        "description": "Общие переключатели сжатия и статистики. При отключении сжатия включается dry-run (только наблюдение, вывод не изменяется); если не уверены, оставьте оба включёнными.",
        "fields": [
            _field(
                "compression_enabled",
                "Сжатие вывода инструментов (общий переключатель)",
                "bool",
                True,
                "При отключении работает dry-run, вывод не сжимается; переменная окружения TOKENLESS_COMPRESSION_ENABLED может переопределить значение.",
                effect="Вступит в силу при следующем вызове инструмента",
            ),
            _field(
                "stats_enabled",
                "Записывать статистику экономии (stats.db)",
                "bool",
                True,
                "При отключении записи экономии больше не учитываются на панели; переменная окружения TOKENLESS_STATS_ENABLED может переопределить значение.",
                effect="Вступит в силу при следующем вызове инструмента",
            ),
        ],
    },
    {
        "id": "redaction",
        "title": "Обратимое маскирование",
        "tag": "Учётные данные / персональные данные / внутренние IP",
        "description": "Чувствительные значения в выводе инструментов и командах заменяются плейсхолдерами {{REDACT_...}}; оригиналы хранятся в локальном хранилище соответствий, зашифрованном через DPAPI, и автоматически восстанавливаются перед выполнением команд.",
        "fields": [
            _field("enabled", "Включить обратимое маскирование", "bool", True, "Общий переключатель; при отключении чувствительные значения не заменяются, вывод остаётся как есть."),
            _field("credentials", "Учётные данные", "bool", True, "Защита API-ключей, токенов, паролей, приватных ключей и других учётных данных."),
            _field("pii", "Персональные данные", "bool", True, "Защита email, телефонов, номеров документов и других личных данных."),
            _field("internalIp", "Внутренние IP-адреса", "bool", True, "Защита внутренних адресов 10.x / 172.16-31.x / 192.168.x и подобных."),
            _field(
                "maxMappings",
                "Лимит хранилища соответствий",
                "int",
                5000,
                "Сколько записей плейсхолдеров максимум хранится локально в зашифрованном виде; при превышении удаляются самые старые.",
                min=100,
                max=100000,
                step=100,
                unit="записей",
            ),
            _field(
                "allowValues",
                "Точный белый список",
                "stringList",
                [],
                "Точные исходные строки, которые никогда не маскируются, по одной на строку; подходит для тестовых аккаунтов и публичных примеров.",
                maxItems=200,
                itemMaxChars=500,
                advanced=True,
            ),
            _field(
                "allowPatterns",
                "Белый список по регулярным выражениям",
                "stringList",
                [],
                "Целые совпадения регулярных выражений, которые никогда не маскируются, по одному на строку; некорректное выражение не даст сохранить настройки.",
                maxItems=100,
                itemMaxChars=300,
                itemKind="regex",
                advanced=True,
            ),
            _field(
                "customRules",
                "Пользовательские правила (JSON-массив)",
                "json",
                [],
                "Каждый элемент: {\"kind\":\"UPPER_NAME\",\"pattern\":\"регулярное выражение\",\"group\":0}; kind — 2–25 символов: заглавные латинские буквы, цифры и подчёркивание; pattern — до 300 символов; не более 32 правил.",
                maxItems=32,
                advanced=True,
            ),
        ],
    },
    {
        "id": "memory",
        "title": "Локальный кэш с поиском",
        "tag": "MEMORY.DB · автоархив и ручная память",
        "description": "Сохранять исходный текст до сжатия в локальный кэш с поиском, чтобы модель или человек могли найти его по запросу; политика хранения определяет, когда очистка удалит старые записи.",
        "fields": [
            _field("enabled", "Включить локальную память", "bool", True, "Общий переключатель; при отключении поиск, запись и архивирование локальной памяти не выполняются."),
            _field("archiveCompressedOutput", "Автоархив сжатого вывода", "bool", True, "При сжатии вывода инструмента сохранять оригинал в кэш, чтобы потом искать и разворачивать его."),
            _field(
                "retentionDays",
                "Срок хранения автоархива, дней",
                "int",
                30,
                "Через сколько дней записи автоархива считаются устаревшими и удаляются очисткой.",
                min=1,
                max=3650,
                unit="дней",
            ),
            _field(
                "manualRetentionDays",
                "Срок хранения ручной памяти, дней",
                "int",
                180,
                "Сколько дней хранятся записи, которые модель или вы сохранили вручную.",
                min=1,
                max=3650,
                unit="дней",
            ),
            _field(
                "maxEntries",
                "Лимит числа записей",
                "int",
                2000,
                "При превышении лимита в первую очередь удаляются самые старые автоматические записи.",
                min=1,
                max=100000,
                unit="записей",
            ),
            _field(
                "maxContentChars",
                "Лимит одной автоматической записи",
                "int",
                20000,
                "Обычный кэш обрезается при превышении. При включённом сегментном архиве каждая часть соблюдает этот лимит и сворачивается только после полного сохранения.",
                min=256,
                max=500000,
                unit="символов",
            ),
            _field(
                "maxManualChars",
                "Лимит одной ручной записи",
                "int",
                8000,
                "Максимальное число символов при ручной записи в память.",
                min=64,
                max=200000,
                unit="символов",
            ),
            _field(
                "maxTotalBytes",
                "Общий лимит объёма кэша",
                "int",
                67108864,
                "Максимальный общий объём кэша (в байтах); по умолчанию 67108864 = 64 МБ.",
                min=1048576,
                max=4294967296,
                step=1048576,
                unit="байт",
            ),
        ],
    },
    {
        "id": "context",
        "title": "Бюджет контекста",
        "tag": "Напоминания о бюджете и продолжение в той же сессии",
        "description": "По умолчанию только напоминает и сокращает новые результаты. Автопродолжение в той же сессии включается отдельно; работает в Qoder Desktop и CLI с поддержкой Stop.clearContext.",
        "fields": [
            _field("enabled", "Включить напоминания о бюджете и контрольные точки", "bool", True, "При отключении прекращаются подсказки сессии, напоминания об использовании и запись перед сжатием."),
            _field("autoClearContext", "Автопродолжение в той же сессии", "bool", False,
                   "При достижении 60% окна, локальной линии давления или более ранней расчётной линии после ответа запрашивает очистку основного контекста сессии с сохранением переписки. Подтверждённые независимые фоновые агенты не блокируют продолжение. Добавляется один дополнительный ответ, возможна оплата. При высоком давлении может приостановить инструменты и сверхлимитный ввод; гарантировать обход нативного сжатия нельзя. Требуются напоминания о бюджете, получение истории, локальная память и маскирование."),
            _field("adaptiveFold", "Динамически сокращать вывод инструментов по заполнению", "bool", True,
                   "Срабатывает раньше по локальному бюджету или заполнению окна Qoder и постепенно сокращает новые результаты. Также требуются сжатие, память, архив и свёртка."),
            _field("autoRecall", "Автоматически дополнять оригинал при уточняющем вопросе", "bool", True,
                   "Ищет явные идентификаторы или ключевые слова в кавычках среди последних 4 свёрнутых результатов текущей ветки сессии. Дополняет только один совпавший короткий фрагмент; уже показанное пропускается."),
            _field(
                "budgetTokens",
                "Целевой бюджет, токенов",
                "int",
                100000,
                "По умолчанию 100 000. При включённом динамическом сокращении рассчитывается максимум до 200 000. Значение служит для раннего контроля нового содержимого; у хоста свои правила автосжатия.",
                min=10000,
                max=2000000,
                step=1000,
                unit="tokens",
            ),
            _field(
                "lowerBoundRatio",
                "Нижний порог напоминания (доля)",
                "float",
                0.45,
                "Напоминание возможно только после достижения этой доли бюджета; 0.45 означает 45%.",
                min=0.05,
                max=1.0,
                step=0.01,
            ),
            _field(
                "nudgeGrowthTokens",
                "Минимальный прирост",
                "int",
                25000,
                "Напоминать, только если со времени последнего напоминания/базовой точки прирост составил не меньше стольких токенов, чтобы не мешать.",
                min=1000,
                max=1000000,
                step=1000,
                unit="tokens",
            ),
            _field(
                "minBenefitTokens",
                "Минимальная выгода сжатия",
                "int",
                5000,
                "Напоминать, только если кандидаты в памяти могут сэкономить не меньше стольких оценочных токенов.",
                min=100,
                max=500000,
                step=100,
                unit="tokens",
            ),
            _field(
                "cooldownTurns",
                "Охлаждение напоминаний, раундов",
                "int",
                3,
                "Минимальное число раундов пользователя между двумя обычными напоминаниями; в экстренных случаях охлаждение можно обойти.",
                min=0,
                max=100,
                unit="раундов",
            ),
            _field(
                "pressureRatio",
                "Линия напоминания о давлении",
                "float",
                0.75,
                "При достижении этой доли бюджета разрешено напоминать даже при меньшем приросте; 0.75 означает 75%.",
                min=0.05,
                max=1.0,
                step=0.01,
            ),
            _field(
                "emergencyRatio",
                "Аварийная линия напоминания",
                "float",
                0.95,
                "При достижении этой доли бюджета и продолжающемся росте напоминает немедленно (игнорируя охлаждение); 0.95 означает 95%.",
                min=0.05,
                max=1.0,
                step=0.01,
            ),
            _field("sessionFoldEnabled", "Получение истории сессии", "bool", True, "После подтверждённого сжатия можно искать диалог до последних трёх сжатий. В первом сообщении новой сессии введите «продолжить прошлую» или «продолжить сессию ID», чтобы продолжить сессию того же проекта. Требуется включённая локальная память."),
            _field("injectPhilosophyOnStart", "Показывать бюджет в начале сессии", "bool", True, "Один раз за сессию показывать бюджет и принципы отбора содержимого. При включённой памяти добавляется способ получить детали по запросу."),
            _field(
                "philosophyMaxChars",
                "Макс. символов наставления",
                "int",
                600,
                "Ограничение длины наставления, показываемого в начале сессии.",
                min=120,
                max=4000,
                unit="символов",
            ),
            _field(
                "stateMaxSessions",
                "Число сохраняемых состояний сессий",
                "int",
                50,
                "Сколько файлов состояния бюджета сессий максимум хранить в hook-state/context.",
                min=1,
                max=500,
                unit="шт.",
            ),
            _field(
                "biliUrl",
                "Адрес прокси billion-context",
                "string",
                "http://127.0.0.1:8787",
                "Необязательный адрес только для чтения (http/https); переменная окружения TOKENLESS_BILI_URL может переопределить. Полезен только для пользовательских каналов BYOK или bili-лаунчера Qoder CLI; официальный трафик подписки перехватить нельзя.",
                maxLength=500,
                format="url",
            ),
        ],
    },
    {
        "id": "fold",
        "title": "Многоуровневая свёртка",
        "tag": "Детерминированная выдержка · восстанавливаемые блоки свёртки",
        "description": "Когда вывод инструмента всё ещё велик, по правилам извлекаются ключевые строки — ошибки, пути, кадры стека, коды выхода, решения, URL — и формируется блок; оригинал сохраняется для tokenless_expand_memory.",
        "fields": [
            _field("enabled", "Включить многоуровневую свёртку", "bool", True, "При отключении остаётся только исходное сжатие Tokenless, блоки свёртки не создаются."),
            _field("ccrEnabled", "Получение длинных логов billion-context по запросу", "bool", True,
                   "Включает локальный acp-kernel через хуки инструментов Qoder. Сохраняет строки ошибок, поддерживает сегментное получение замаскированных логов. Требует локальную память и автоархив."),
            _field("foldReadResults", "Сворачивать длинный текст Read и Grep", "bool", True,
                   "Длинный текст, возвращённый чтением и поиском, после маскирования сохраняется в локальную память. Модель сначала видит фрагмент, а при необходимости получает детали по ключевым словам или позиции."),
            _field("segmentLargeResults", "Сегментный архив сверхдлинного вывода", "bool", True,
                   "До 16 сегментов за раз, всего до 500 тыс. символов. При ошибке архивации сохраняется текущий вывод. Поиск по ключевым словам возможен между сегментами."),
            _field("ccrMinTokens", "Порог получения по запросу", "int", DEFAULT_CONFIG["fold"]["ccrMinTokens"],
                   "Вывод инструмента передаётся ядру только при достижении этого оценочного размера. При росте заполнения адаптивная свёртка может снизить порог до 500.",
                   min=500, max=200000, step=500, unit="tokens"),
            _field(
                "minChars",
                "Минимальный порог свёртки",
                "int",
                DEFAULT_CONFIG["fold"]["minChars"],
                "Свёртка пробуется, только если вывод после сжатия/маскирования достигает стольких символов.",
                min=500,
                max=200000,
                step=100,
                unit="символов",
            ),
            _field(
                "chunkChars",
                "Размер части",
                "int",
                4000,
                "Максимум символов, обрабатываемых в одной части; чем меньше, тем короче и детальнее выдержка.",
                min=500,
                max=50000,
                step=500,
                unit="символов",
            ),
            _field(
                "maxDigestChars",
                "Макс. символов выдержки",
                "int",
                2400,
                "Верхний предел полного свёрнутого результата, включая номер, подсказку возврата и текст.",
                min=300,
                max=20000,
                step=100,
                unit="символов",
            ),
            _field(
                "maxTier",
                "Макс. уровень свёртки",
                "int",
                2,
                "1 = только один уровень; 2 = обычное повторное объединение (рекомендуется); 3 = агрессивнее экономит токены, но информации меньше — включайте по необходимости.",
                min=1,
                max=3,
                unit="уровней",
            ),
            _field(
                "minSavingsRatio",
                "Минимальная доля чистой выгоды",
                "float",
                0.15,
                "И число символов, и оценочные офлайн-токены должны сократиться и достичь этой доли (с учётом заголовка выдержки и подсказки); 0.15 означает 15%.",
                min=0.0,
                max=0.9,
                step=0.01,
            ),
            _field("dedupeRepeatedLines", "Удаление повторов строк", "bool", True, "Повторяющиеся строки объединяются в (xN), экономя место."),
            _field("keepErrorLines", "Приоритетно сохранять строки ошибок", "bool", True, "Ошибки, исключения, кадры стека и другие ключевые строки всегда сохраняются в приоритете."),
            _field(
                "maxLinesPerChunk",
                "Ключевых строк на часть",
                "int",
                20,
                "Сколько ключевых строк максимум сохранять в каждой части; больше — точнее, но выдержка длиннее.",
                min=3,
                max=100,
                unit="строк",
            ),
        ],
    },
]


def config_schema() -> dict[str, Any]:
    sections: list[dict[str, Any]] = []
    for section in _CONFIG_SCHEMA_SOURCES:
        fields = []
        for field in section["fields"]:
            path = field["key"] if section["id"] == "general" else f"{section['id']}.{field['key']}"
            fields.append({**copy.deepcopy(field), "path": path})
        sections.append({**copy.deepcopy({k: v for k, v in section.items() if k != "fields"}), "fields": fields})
    return {"version": 1, "sections": sections}


_CONFIG_GUIDE = {
    "title": "Как менять настройки и когда они вступают в силу",
    "steps": [
        "Изменяйте ниже по группам; под каждым пунктом есть простое пояснение о назначении и рекомендуемом значении. Запись в config.json произойдёт только после нажатия «Сохранить изменения».",
        "Перед сохранением типы и диапазоны проверяются автоматически; при ошибке запись не выполняется и указывается конкретное поле. Существующий config.json сначала сохраняется в config.json.bak.",
        "После сохранения хуки читают новые значения при следующем событии; кнопка «Обновить» вверху обновляет показания страниц вроде «Свёртка контекста». Если значение переопределено переменной окружения, действует она.",
        "Если не уверены — оставьте по умолчанию; чтобы сэкономить токены, можно поднять «Макс. уровень свёртки» до 3 (агрессивнее), а при проблемах нажать «Заполнить значениями по умолчанию» и сохранить или восстановить из config.json.bak.",
    ],
}


def _parse_env_bool(name: str) -> bool | None:
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return None
    value = str(raw).strip().lower()
    return value in ("1", "true", "yes")


def compression_enabled(config: dict[str, Any]) -> bool:
    override = _parse_env_bool("TOKENLESS_COMPRESSION_ENABLED")
    return override if override is not None else config.get("compression_enabled") is not False


def _env_overrides() -> dict[str, Any]:
    env_bili = os.environ.get("TOKENLESS_BILI_URL", "").strip()
    return {
        "compression_enabled": _parse_env_bool("TOKENLESS_COMPRESSION_ENABLED"),
        "stats_enabled": _parse_env_bool("TOKENLESS_STATS_ENABLED"),
        "biliUrl": env_bili or None,
    }


def _effective_config_values(raw: dict[str, Any]) -> dict[str, Any]:
    merged = _merge(DEFAULT_CONFIG, raw if isinstance(raw, dict) else {})

    def top_bool(key: str) -> bool:
        value = raw.get(key, True) if isinstance(raw, dict) else True
        return value if isinstance(value, bool) else True

    values = {
        "compression_enabled": top_bool("compression_enabled"),
        "stats_enabled": top_bool("stats_enabled"),
        "redaction": copy.deepcopy(redaction_settings(merged)),
        "memory": copy.deepcopy(memory_settings(merged)),
        "context": copy.deepcopy(context_settings(merged)),
        "fold": copy.deepcopy(fold_settings(merged)),
    }
    return values


def _read_raw_config(path: Path) -> tuple[dict[str, Any], str | None, bool]:
    if not path.exists():
        return {}, None, False
    try:
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as error:
        return {}, f"Не удалось разобрать config.json: {type(error).__name__}: {str(error)[:200]}", True
    if not isinstance(raw, dict):
        return {}, "config.json не является JSON-объектом", True
    return raw, None, True


def _revision(raw: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(raw, sort_keys=True).encode("utf-8")).hexdigest()


def config_snapshot(data_dir: Path | None = None) -> dict[str, Any]:
    directory = Path(data_dir) if data_dir is not None else resolve_data_dir()
    target = config_path(directory)
    backup = directory / "config.json.bak"
    raw, parse_error, exists = _read_raw_config(target)
    known_top = set(_CONFIG_TOP_KEYS) | {f"redaction", "memory", "context", "fold"}
    unknown_keys = sorted(k for k in raw if k not in known_top)
    updated_at_ms = None
    if exists:
        try:
            updated_at_ms = int(target.stat().st_mtime * 1000)
        except OSError:
            updated_at_ms = None
    return {
        "ok": True,
        "configPath": str(target),
        "dataDir": str(directory),
        "exists": exists,
        "parseError": parse_error,
        "revision": _revision(raw),
        "updatedAtMs": updated_at_ms,
        "backupPath": str(backup),
        "backupExists": backup.exists(),
        "unknownKeys": unknown_keys,
        "schema": config_schema(),
        "values": _effective_config_values(raw),
        "defaults": _effective_config_values({}),
        "envOverrides": _env_overrides(),
        "guide": _CONFIG_GUIDE,
    }


def _validate_field(section_id: str, field: dict[str, Any], value: Any, errors: list[dict[str, str]]) -> Any:
    path = field["key"] if section_id == "general" else f"{section_id}.{field['key']}"
    kind = field["type"]
    if kind == "bool":
        if not isinstance(value, bool):
            errors.append({"path": path, "message": "Требуется true или false"})
            return None
        return value
    if kind == "int":
        if isinstance(value, bool) or not isinstance(value, int):
            errors.append({"path": path, "message": "Требуется целое число"})
            return None
        if value < field["min"] or value > field["max"]:
            errors.append({"path": path, "message": f"Должно быть от {field['min']} до {field['max']} включительно"})
            return None
        return value
    if kind == "float":
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
            errors.append({"path": path, "message": "Требуется число"})
            return None
        number = float(value)
        if number < field["min"] or number > field["max"]:
            errors.append({"path": path, "message": f"Должно быть от {field['min']} до {field['max']} включительно"})
            return None
        return number
    if kind == "string":
        if not isinstance(value, str):
            errors.append({"path": path, "message": "Требуется текст"})
            return None
        text = value.strip()
        if not text:
            errors.append({"path": path, "message": "Не может быть пустым"})
            return None
        if len(text) > int(field.get("maxLength", 500)):
            errors.append({"path": path, "message": f"Длина не может превышать {field.get('maxLength', 500)}"})
            return None
        if field.get("format") == "url" and not re.match(r"^https?://[^\s]+$", text):
            errors.append({"path": path, "message": "Требуется адрес, начинающийся с http:// или https://"})
            return None
        return text.rstrip("/") if field.get("format") == "url" else text
    if kind == "stringList":
        if not isinstance(value, list):
            errors.append({"path": path, "message": "Требуется список строк"})
            return None
        if len(value) > int(field.get("maxItems", 200)):
            errors.append({"path": path, "message": f"Не более {field.get('maxItems', 200)} элементов"})
            return None
        result: list[str] = []
        for index, item in enumerate(value):
            if not isinstance(item, str):
                errors.append({"path": f"{path}[{index}]", "message": "Требуется текст"})
                continue
            if not item:
                errors.append({"path": f"{path}[{index}]", "message": "Строка не может быть пустой"})
                continue
            if len(item) > int(field.get("itemMaxChars", 500)):
                errors.append({"path": f"{path}[{index}]", "message": f"Одна запись не может превышать {field.get('itemMaxChars', 500)} символов"})
                continue
            if field.get("itemKind") == "regex":
                try:
                    re.compile(item)
                except re.error:
                    errors.append({"path": f"{path}[{index}]", "message": "Некорректное регулярное выражение"})
                    continue
            result.append(item)
        return result
    if kind == "json":
        if not isinstance(value, list):
            errors.append({"path": path, "message": "Требуется JSON-массив"})
            return None
        if len(value) > int(field.get("maxItems", 32)):
            errors.append({"path": path, "message": f"Не более {field.get('maxItems', 32)} элементов"})
            return None
        rules: list[dict[str, Any]] = []
        for index, entry in enumerate(value):
            item_path = f"{path}[{index}]"
            if not isinstance(entry, dict):
                errors.append({"path": item_path, "message": "Каждый элемент должен быть объектом"})
                continue
            label = entry.get("kind") or entry.get("label")
            pattern = entry.get("pattern") or entry.get("regex")
            group = entry.get("group", 0)
            if not isinstance(label, str) or not re.fullmatch(r"[A-Z][A-Z0-9_]{1,24}", label):
                errors.append({"path": item_path, "message": "kind должен состоять из 2–25 заглавных латинских букв, цифр или подчёркиваний"})
                continue
            if not isinstance(pattern, str) or not (1 <= len(pattern) <= 300):
                errors.append({"path": item_path, "message": "Длина pattern должна быть от 1 до 300"})
                continue
            try:
                compiled = re.compile(pattern)
            except re.error:
                errors.append({"path": item_path, "message": "pattern не является корректным регулярным выражением"})
                continue
            if isinstance(group, bool) or not isinstance(group, int) or group < 0 or group > compiled.groups:
                errors.append({"path": item_path, "message": "group выходит за пределы групп регулярного выражения"})
                continue
            rules.append({"kind": label, "pattern": pattern, "group": group})
        return rules
    errors.append({"path": path, "message": "Неподдерживаемый тип поля"})
    return None


def _validate_config_payload(payload: Any) -> tuple[dict[str, Any], list[dict[str, str]]]:
    if not isinstance(payload, dict):
        return {}, [{"path": "config", "message": "Конфигурация должна быть JSON-объектом"}]
    errors: list[dict[str, str]] = []
    validated: dict[str, Any] = {}
    sections = {s["id"]: s for s in config_schema()["sections"]}
    for key, value in payload.items():
        if key in _CONFIG_TOP_KEYS:
            field = next((f for f in sections["general"]["fields"] if f["key"] == key), None)
            if field:
                checked = _validate_field("general", field, value, errors)
                if not any(e["path"] == key for e in errors):
                    validated[key] = checked
            continue
        if key not in _CONFIG_SECTION_IDS:
            errors.append({"path": str(key), "message": "Неизвестный параметр конфигурации"})
            continue
        if not isinstance(value, dict):
            errors.append({"path": key, "message": "Требуется JSON-объект"})
            continue
        section = sections.get(key)
        by_key = {f["key"]: f for f in (section["fields"] if section else [])}
        section_values: dict[str, Any] = {}
        for subkey, subvalue in value.items():
            field = by_key.get(subkey)
            if not field:
                errors.append({"path": f"{key}.{subkey}", "message": "Неизвестный параметр конфигурации"})
                continue
            checked = _validate_field(key, field, subvalue, errors)
            if not any(e["path"] == f"{key}.{subkey}" for e in errors):
                section_values[subkey] = checked
        if section_values:
            validated[key] = section_values
    return validated, errors


def _diff_values(before: Any, after: Any, prefix: str = "") -> list[str]:
    changed: list[str] = []
    if isinstance(before, dict) and isinstance(after, dict):
        for key in sorted(set(before) | set(after)):
            child = f"{prefix}.{key}" if prefix else str(key)
            changed.extend(_diff_values(before.get(key), after.get(key), child))
        return changed
    if before != after:
        changed.append(prefix or "config")
    return changed


def save_config(
    payload: Any, data_dir: Path | None = None, *, expected_revision: str | None = None
) -> dict[str, Any]:
    directory = Path(data_dir) if data_dir is not None else resolve_data_dir()
    target = config_path(directory)
    validated, errors = _validate_config_payload(payload)
    if errors:
        return {"ok": False, "errors": errors, "configPath": str(target)}
    try:
        directory.mkdir(parents=True, exist_ok=True)
        # Lock a stable sibling because replacing config.json changes its file identity.
        with (directory / ".config.lock").open("a+b") as guard:
            if os.name == "nt":
                import msvcrt

                guard.seek(0)
                msvcrt.locking(guard.fileno(), msvcrt.LK_LOCK, 1)
            else:
                import fcntl

                fcntl.flock(guard, fcntl.LOCK_EX)
            return _save_locked(directory, validated, expected_revision)
    except OSError as error:
        return {"ok": False, "errors": [{"path": "config.json", "message": f"Ошибка сохранения: {error}"}], "configPath": str(target)}


def _save_locked(directory: Path, validated: dict[str, Any], expected_revision: str | None) -> dict[str, Any]:
    import shutil
    import tempfile

    target = config_path(directory)
    backup = directory / "config.json.bak"
    raw, parse_error, exists = _read_raw_config(target)
    if parse_error:
        return {"ok": False, "errors": [{"path": "config.json", "message": parse_error}], "configPath": str(target)}
    if expected_revision is not None and expected_revision != _revision(raw):
        return {"ok": False, "conflict": True, "configPath": str(target),
                "errors": [{"path": "config.json", "message": "Конфигурация уже изменена в другом окне; перечитайте её и сохраните снова."}]}
    before_values = _effective_config_values(raw)
    new_raw = copy.deepcopy(raw) if isinstance(raw, dict) else {}
    for key, value in validated.items():
        if key in _CONFIG_TOP_KEYS:
            new_raw[key] = value
            continue
        existing_section = new_raw.get(key)
        merged_section = copy.deepcopy(existing_section) if isinstance(existing_section, dict) else {}
        merged_section.update(value)
        new_raw[key] = merged_section
    thresholds = {"lowerBoundRatio", "pressureRatio", "emergencyRatio"}
    if thresholds.intersection(validated.get("context", {})):
        ctx = context_settings(new_raw)
        if not ctx["lowerBoundRatio"] <= ctx["pressureRatio"] <= ctx["emergencyRatio"]:
            return {"ok": False, "configPath": str(target), "errors": [
                {"path": "context.pressureRatio", "message": "Линия давления должна находиться между нижним порогом напоминания и аварийной линией."}
            ]}
    backup_created = False
    if target.exists():
        try:
            shutil.copy2(target, backup)
            backup_created = True
        except OSError as error:
            return {"ok": False, "errors": [{"path": "config.json", "message": f"Ошибка резервного копирования: {error}"}], "configPath": str(target)}
    temp_name = None
    try:
        fd, temp_name = tempfile.mkstemp(prefix=".config-", suffix=".tmp", dir=str(directory))
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(json.dumps(new_raw, ensure_ascii=False, indent=2) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_name, target)
        temp_name = None
    except OSError as error:
        return {"ok": False, "errors": [{"path": "config.json", "message": f"Ошибка сохранения: {error}"}], "configPath": str(target)}
    finally:
        if temp_name:
            try:
                os.unlink(temp_name)
            except OSError:
                pass
    snapshot = config_snapshot(directory)
    snapshot.update(
        {
            "ok": True,
            "savedAtMs": int(time.time() * 1000),
            "backupCreated": backup_created,
            "previousParseError": parse_error,
            "replacedInvalidFile": bool(parse_error and exists),
            "changed": _diff_values(before_values, snapshot["values"]),
        }
    )
    return snapshot
