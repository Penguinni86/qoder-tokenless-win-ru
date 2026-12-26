# Изменения русской сборки `qoder-tokenless-win-ru` 0.1.0

Базовая версия: `qoder-tokenless-win` `0.0.11` (Windows, Apache-2.0).

## Идентификаторы и упаковка

- `.qoder-plugin/plugin.json`: `name` → `qoder-tokenless-win-ru`, `displayName` → `Tokenless (Windows) RU`, версия → `0.1.0`, русское описание, автор форка и ключевые слова.
- `mcp/install-period.mjs`: имя плагина для поиска в реестре установки изменено на `qoder-tokenless-win-ru`.
- `mcp/server.mjs`: запасная версия плагина изменена на `0.1.0`.
- Удалён сгенерированный метафайл `.qoder/marketplace.json` (его создаёт установщик/маркетплейс Qoder).
- `README.md` заменён русским описанием; исходный китайский README сохранён как `README.zh.md`.
- В `NOTICE` добавлено уведомление о форке и характере изменений; исходные уведомления и лицензии сохранены.

## Русская локализация

- `mcp/dashboard.js`, `mcp/dashboard.html`, `mcp/dashboard.css`: интерфейс панели Tokenless.
- `mcp/server.mjs`: диагностика, статусы и описания MCP-инструментов.
- `mcp/credits.mjs`: русские сообщения и регулярные выражения для русских маркеров выдержек.
- `mcp/install-period.mjs`, `mcp/python-runtime.mjs`, `hooks/run-hook.mjs`: сообщения об ошибках и статусах.
- `guard/patch.mjs`, `guard/qoder.mjs`, `guard/window.mjs`: сообщения guard-скриптов.
- `hooks/shared/context_budget.py`: напоминания о бюджете и подсказки.
- `hooks/shared/fold.py`: подсказки свёрнутых блоков (маркеры `[Tokenless fold f...]` и `[acp-stored f...]` сохранены для совместимости).
- `hooks/shared/hook_runtime.py`: сообщения о маскировании и архиве.
- `hooks/shared/memory_store.py`: маркеры выдержек и сообщения поиска.
- `hooks/shared/native_context.py`: сообщения продолжения в той же сессии.
- `hooks/shared/plugin_config.py`: названия и описания настроек, ошибки валидации.
- `hooks/shared/rolling_chat.py`: сообщения скользящего продолжения.
- `hooks/shared/session_handoff.py`: сообщения продолжения и триггеры `продолжить прошлую` / `продолжить сессию <ID>` (китайские триггеры сохранены для совместимости).

## Что не менялось

- Алгоритмы сжатия, свёртки, оценки токенов, маскирования и расчёта статистики.
- Бинарные файлы `bin/`, вендорный `mcp/vendor/acp-kernel/`, словари `mcp/o200k.*`.
- Служебные regex-эвристики в `fold.py`, `context_budget.py` и `redact.py` (они распознают ключевые слова в логах/запросах и не отображаются пользователю).
