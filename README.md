# Tokenless (Windows) RU 0.1.0

Русская сборка плагина **Tokenless (Windows) 0.0.11** для Qoder. Плагин сокращает и сворачивает длинный вывод инструментов `Bash`, `Read` и `Grep`, сохраняет оригиналы в локальной памяти с поиском, выполняет обратимое маскирование чувствительных данных и показывает статистику экономии в панели Tokenless.

Версия `0.1.0` — это форк исходного пакета `qoder-tokenless-win` `0.0.11` с русским интерфейсом. Алгоритмы сжатия, встроенные бинарники и вендорный `acp-kernel` не изменялись.

- Исходники и релизы: https://github.com/Penguinni86/qoder-tokenless-win-ru
- Готовый архив для установки/публикации: [`release/qoder-tokenless-win-ru-0.1.0.zip`](release/qoder-tokenless-win-ru-0.1.0.zip)

## Что переведено

- Панель Tokenless (`dashboard.html`, `dashboard.js`, `dashboard.css`): вкладки, кнопки, подсказки, таблицы, формы и сообщения.
- Диагностика и описания MCP-инструментов (`mcp/server.mjs`).
- Вкладка настроек и ошибки валидации (`hooks/shared/plugin_config.py`).
- Подсказки хуков: свёртка, выдержки, напоминания о бюджете, статусы, guard-сообщения.
- Русские триггеры продолжения сессии: `продолжить прошлую` и `продолжить сессию <ID>`.

Подробный список изменённых файлов — в [CHANGES.md](CHANGES.md). Исходная китайская документация сохранена в [README.zh.md](README.zh.md).

## Требования

- Windows x64.
- Qoder с поддержкой локальных плагинов, хуков и MCP Apps.
- Node.js 24 LTS (требуется встроенный модуль `node:sqlite`).
- Python 3.10 или новее (3.x), доступный как `python` / `python3` / `py -3` или через `TOKENLESS_PYTHON`.
- Для переписанных Bash-команд — Bash из Git for Windows.

## Установка

1. Если ранее был установлен оригинальный плагин `Tokenless (Windows)`, отключите или удалите его в менеджере расширений Qoder: форк использует те же хуки, MCP-инструменты и локальные данные, поэтому одновременно должен работать только один вариант.
2. Установите русскую сборку одним из способов:
   - **Qoder Marketplace**: найдите плагин `Tokenless (Windows) RU` и нажмите «Установить» (после публикации в маркетплейсе).
   - **Локальная установка**: скачайте ZIP из [`release/`](release/) и в Qoder IDE выберите `Settings → Plugins → Project → Import`, указав архив или папку плагина.
   - **Qoder CLI** (если установлен):
     ```powershell
     qodercli plugins validate . --strict --json
     qodercli plugins install . --scope user --json
     qodercli plugins list --json
     ```
3. Перезапустите Qoder и откройте новую сессию.
4. В Qoder Desktop откройте панель через «Ещё → Tokenless» и проверьте статус/диагностику: версию, Python, встроенный бинарник, хуки и CCR.

## Сборка релиза

ZIP-архив плагина собирается из корня репозитория (без `.git`, `.github`, `scripts` и `release`):

```powershell
python scripts/build_release.py
```

Скрипт читает версию из `.qoder-plugin/plugin.json` и создаёт `release/qoder-tokenless-win-ru-<version>.zip` с манифестом в корне архива — этот файл можно загружать в Qoder Marketplace или устанавливать через Import.

## Обновление при выходе новой версии оригинала

Словари локализации и драйвер применения лежат в [`scripts/localize/`](scripts/localize/), пошаговый чек-лист — в [UPSTREAM.md](UPSTREAM.md). Кратко:

```powershell
python -X utf8 scripts/localize/apply_ru.py C:\temp\tokenless-upstream-new
python -X utf8 scripts/validate_plugin.py
python -X utf8 scripts/build_release.py
```

## Конфигурация и данные

Настройки хранятся в `~/.tokenless/config.json` и меняются во вкладке настроек панели Tokenless. Статистика, архив и память остаются в локальных файлах данных; пароли и другие чувствительные значения в выводе инструментов заменяются обратимыми плейсхолдерами `{{REDACT_...}}`.

## Лицензия и происхождение

Форк распространяется на условиях Apache-2.0; компоненты Tokenless и сторонние зависимости сохраняют свои лицензии. Сохранены [LICENSE](LICENSE), [LICENSE.TOKEN-LESS](LICENSE.TOKEN-LESS), [NOTICE](NOTICE) и [THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt).

Исходный проект: [Tokenless (Windows) 0.0.11](https://github.com/agentic-os-org/ANOLISA) (Apache-2.0), с встроенным `acp-kernel 0.0.101` из [billion-context](https://github.com/ranxianglei/billion-context).
